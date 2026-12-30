import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  ERP_ROWS,
  closeDb,
  inventoryGET,
  jsonOf,
  pool,
  reconcilePOST,
  resetAll,
  startErp,
} from "./helpers";

afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetAll();
});

describe("游标分页对账（连 mock ERP，进程内真 HTTP；PostgreSQL 落库）", () => {
  let erp: { base: string; close: () => Promise<void> } | null = null;

  beforeEach(async () => {
    erp = await startErp();
  });
  afterEach(async () => {
    await erp?.close();
    erp = null;
  });

  it("p1 三页 1800 行全部应用：报表口径正确，ERP 新 sku 入库，差异为零", async () => {
    const report = await jsonOf(await reconcilePOST());
    expect(ERP_ROWS.length).toBe(1800);
    expect(report.pages).toBe(3);
    expect(report.rows).toBe(1800);
    expect(report.applied).toBe(1800);
    expect(report.skipped_stale).toBe(0);
    expect(report.missing).toEqual([]);
    expect(report.diff).toBe(0);

    const body = await jsonOf(await inventoryGET());
    expect(body.total).toBe(1800);
    const r1 = body.items.find((r: any) => r.sku === "SKU-0001");
    expect(r1.qty).toBe(10); // ERP 公式 (1×2141) mod 89 + 5
    expect(r1.version).toBe(23); // (1×3) mod 11 + 20
    const r1800 = body.items.find((r: any) => r.sku === "SKU-1800");
    expect(r1800.qty).toBe(16); // (1800×2141) mod 89 + 5
    expect(r1800.version).toBe(30); // (1800×3) mod 11 + 20
  });

  it("p2 对账报表列出 missing：在库但 ERP 台账没有的 sku 只上报不删行", async () => {
    await pool.query(
      "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) VALUES ('SKU-9001', 'SUP-01', 42, 7, '2026-12-23T00:00:00.000Z')"
    );
    const report = await jsonOf(await reconcilePOST());
    expect(report.missing).toEqual(["SKU-9001"]);
    // missing 的 sku 仍在库（对账不擅自删行，只上报）
    const body = await jsonOf(await inventoryGET());
    expect(body.items.find((r: any) => r.sku === "SKU-9001").qty).toBe(42);
    expect(body.total).toBe(1801);
  });

  it("p3 第二次对账（ERP 未变）：0 applied / 1800 stale / missing 不变 / 差异为零", async () => {
    await reconcilePOST();
    const report = await jsonOf(await reconcilePOST());
    expect(report.applied).toBe(0);
    expect(report.skipped_stale).toBe(1800);
    expect(report.missing).toEqual([]);
    expect(report.diff).toBe(0);
  });

  it("p4 ERP 连不上 → 502 erp_unreachable，库存不被改动", async () => {
    await erp?.close();
    erp = null;
    process.env.ERP_BASE_URL = "http://127.0.0.1:9"; // 端口无人监听
    const res = await reconcilePOST();
    expect(res.status).toBe(502);
    expect((await jsonOf(res)).error.code).toBe("erp_unreachable");
    const body = await jsonOf(await inventoryGET());
    expect(body.total).toBe(1200);
  });

  it("p5 台账第 2 页失败：整轮作废，第 1 页的数据也不得写入库存", async () => {
    let hits = 0;
    const flaky = http.createServer((req, res) => {
      hits++;
      const url = new URL(req.url ?? "/", "http://erp.local");
      res.setHeader("content-type", "application/json");
      if (url.pathname !== "/erp/v1/stock") {
        res.writeHead(404);
        res.end(JSON.stringify({ error: { code: "not_found" } }));
        return;
      }
      if (!url.searchParams.get("cursor")) {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            rows: [{ sku: "SKU-0001", qty: 1, version: 100 }],
            next_cursor: "o600",
            total: 1800,
          })
        );
        return;
      }
      res.writeHead(500);
      res.end(JSON.stringify({ error: { code: "boom" } }));
    });
    await new Promise<void>((r) => flaky.listen(0, "127.0.0.1", r));
    const port = (flaky.address() as AddressInfo).port;
    process.env.ERP_BASE_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await reconcilePOST();
      expect(res.status).toBe(502);
      expect((await jsonOf(res)).error.code).toBe("erp_error");
      expect(hits).toBeGreaterThanOrEqual(2);
      const body = await jsonOf(await inventoryGET());
      const r1 = body.items.find((r: any) => r.sku === "SKU-0001");
      expect(r1.qty).toBe(29);
      expect(r1.version).toBe(8);
      expect(body.total).toBe(1200);
    } finally {
      await new Promise<void>((r) => flaky.close(() => r()));
      if (erp) process.env.ERP_BASE_URL = erp.base;
    }
  });
});
