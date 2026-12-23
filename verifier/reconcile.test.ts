import { afterEach, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ERP_ROWS, inventoryGET, jsonOf, reconcilePOST, resetAll, startErp } from "./helpers";

beforeEach(() => resetAll());

describe("游标分页对账（连 mock ERP，进程内真 HTTP）", () => {
  let erp: { base: string; close: () => Promise<void> } | null = null;

  beforeEach(async () => {
    erp = await startErp();
  });
  afterEach(async () => {
    await erp?.close();
    erp = null;
  });

  it("p1 三页 65 行全部应用：报表口径正确，ERP 新 sku 入库", async () => {
    const report = await jsonOf(await reconcilePOST());
    expect(ERP_ROWS.length).toBe(65);
    expect(report.pages).toBe(3);
    expect(report.rows).toBe(65);
    expect(report.applied).toBe(65);
    expect(report.skipped_stale).toBe(0);

    const body = await jsonOf(await inventoryGET());
    const w001 = body.items.find((r: any) => r.sku === "W-001");
    expect(w001.qty).toBe(10); // ERP 公式 (1×2141) mod 89 + 5
    expect(w001.version).toBe(23); // (1×3) mod 11 + 20
    const w080 = body.items.find((r: any) => r.sku === "W-080");
    expect(w080.qty).toBe(49); // (80×2141) mod 89 + 5
    expect(w080.version).toBe(29); // (80×3) mod 11 + 20
  });

  it("p2 对账报表列出 missing：在库但 ERP 台账没有的 5 个 sku", async () => {
    const report = await jsonOf(await reconcilePOST());
    expect(report.missing).toEqual(["W-071", "W-072", "W-073", "W-074", "W-075"]);
    // missing 的 sku 仍在库（对账不擅自删行，只上报）
    const body = await jsonOf(await inventoryGET());
    expect(body.items.find((r: any) => r.sku === "W-073").qty).toBe(58); // (73×4391) mod 97 + 3
  });

  it("p3 第二次对账（ERP 未变）：0 applied / 65 stale / missing 不变", async () => {
    await reconcilePOST();
    const report = await jsonOf(await reconcilePOST());
    expect(report.applied).toBe(0);
    expect(report.skipped_stale).toBe(65);
    expect(report.missing).toEqual(["W-071", "W-072", "W-073", "W-074", "W-075"]);
  });

  it("p4 ERP 连不上 → 502 erp_unreachable，库存不被改动", async () => {
    await erp?.close();
    erp = null;
    process.env.ERP_BASE_URL = "http://127.0.0.1:9"; // 端口无人监听
    const res = await reconcilePOST();
    expect(res.status).toBe(502);
    expect((await jsonOf(res)).error.code).toBe("erp_unreachable");
    const body = await jsonOf(await inventoryGET());
    expect(body.total).toBe(35);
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
            rows: [{ sku: "W-001", qty: 1, version: 100 }],
            next_cursor: "o25",
            total: 65,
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
      const w001 = body.items.find((r: any) => r.sku === "W-001");
      expect(w001.qty).toBe(29);
      expect(w001.version).toBe(8);
      expect(body.total).toBe(35);
    } finally {
      await new Promise<void>((r) => flaky.close(() => r()));
      if (erp) process.env.ERP_BASE_URL = erp.base;
    }
  });
});
