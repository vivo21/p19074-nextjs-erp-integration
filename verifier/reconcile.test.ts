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

interface RetryErp {
  base: string;
  close: () => Promise<void>;
  hits: string[];
}

/**
 * 进程内真 HTTP ERP：cursor=o600 的第 failTimes 次请求返回 500，之后成功。
 * hits 按请求顺序记录 cursor（首页记为 start），用于证明恢复时没有重拉已完成页。
 */
async function startRetryErp(failTimes: number): Promise<RetryErp> {
  const hits: string[] = [];
  let o600Calls = 0;
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://erp.local");
    res.setHeader("content-type", "application/json");
    if (url.pathname !== "/erp/v1/stock") {
      res.writeHead(404);
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    const cursor = url.searchParams.get("cursor");
    hits.push(cursor ?? "start");
    if (cursor === "o600") {
      o600Calls++;
      if (o600Calls <= failTimes) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { code: "unstable_page" } }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ rows: ERP_ROWS.slice(600, 1200), next_cursor: "o1200", total: 1800 }));
      return;
    }
    if (cursor === "o1200") {
      res.writeHead(200);
      res.end(JSON.stringify({ rows: ERP_ROWS.slice(1200, 1800), next_cursor: null, total: 1800 }));
      return;
    }
    if (cursor === null) {
      res.writeHead(200);
      res.end(JSON.stringify({ rows: ERP_ROWS.slice(0, 600), next_cursor: "o600", total: 1800 }));
      return;
    }
    res.writeHead(400);
    res.end(JSON.stringify({ error: { code: "invalid_cursor" } }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  process.env.ERP_BASE_URL = base;
  return {
    base,
    hits,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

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

  it("p5 台账第 2 页失败：库存不动，已取回的首页只留 pending 断点", async () => {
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
      const run = (await pool.query("SELECT * FROM reconcile_runs ORDER BY id DESC LIMIT 1")).rows[0];
      expect(run).toMatchObject({ status: "failed", pages: 1, rows: 1, cursor: "o600", attempts: 1 });
      const items = await pool.query(
        "SELECT sku, diff_kind FROM reconcile_items WHERE run_id = $1",
        [run.id]
      );
      expect(items.rows).toEqual([{ sku: "SKU-0001", diff_kind: "pending" }]);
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

  it("p6 第 2 页中断：游标、页与 600 条待判定行已落库，状态 failed/attempts=1，库存不动", async () => {
    await erp?.close();
    erp = null;
    const retryErp = await startRetryErp(1);
    try {
      const res = await reconcilePOST();
      expect(res.status).toBe(502);
      expect((await jsonOf(res)).error.code).toBe("erp_error");

      const run = (await pool.query("SELECT * FROM reconcile_runs ORDER BY id DESC LIMIT 1")).rows[0];
      expect(run).toMatchObject({
        status: "failed",
        pages: 1,
        rows: 600,
        attempts: 1,
        max_attempts: 3,
        cursor: "o600",
      });
      expect(run.last_error).toBeTruthy();
      const items = await pool.query(
        "SELECT diff_kind, count(*)::int AS n FROM reconcile_items WHERE run_id = $1 GROUP BY diff_kind",
        [run.id]
      );
      expect(items.rows).toEqual([{ diff_kind: "pending", n: 600 }]);
      const inv = await pool.query("SELECT count(*)::int AS n FROM inventory");
      expect(inv.rows[0].n).toBe(1200);
      const sku = await pool.query("SELECT qty, version FROM inventory WHERE sku = 'SKU-0001'");
      expect(sku.rows[0]).toEqual({ qty: 29, version: 8 });
      expect(retryErp.hits).toEqual(["start", "o600"]);
    } finally {
      await retryErp.close();
    }
  });

  it("p7 第二页中断后恢复：从 cursor=o600 继续、不重拉首页，1800 行只入账一次", async () => {
    await erp?.close();
    erp = null;
    const retryErp = await startRetryErp(1);
    try {
      expect((await reconcilePOST()).status).toBe(502);
      const before = (await pool.query("SELECT id, status, cursor FROM reconcile_runs ORDER BY id DESC LIMIT 1")).rows[0];
      const runId = Number(before.id);
      expect(before).toMatchObject({ status: "failed", cursor: "o600" });

      const report = await jsonOf(await reconcilePOST());
      expect(report).toMatchObject({
        run_id: runId,
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        missing: [],
        diff: 0,
      });
      // 首页、o600、o1200 均只成功拉取一次；o600 的首次 500 是唯一失败。
      expect(retryErp.hits).toEqual(["start", "o600", "o600", "o1200"]);
      expect(retryErp.hits.filter((h) => h === "start")).toHaveLength(1);

      const run = (await pool.query("SELECT * FROM reconcile_runs WHERE id = $1", [runId])).rows[0];
      expect(run).toMatchObject({
        status: "done",
        attempts: 1,
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        diff_count: 0,
        cursor: null,
      });
      const items = await pool.query(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE diff_kind = 'match')::int AS matched, count(DISTINCT sku)::int AS unique_skus FROM reconcile_items WHERE run_id = $1",
        [runId]
      );
      expect(items.rows[0]).toEqual({ total: 1800, matched: 1800, unique_skus: 1800 });
      const inv = await pool.query("SELECT count(*)::int AS n FROM inventory");
      expect(inv.rows[0].n).toBe(1800);
      const sku = await pool.query("SELECT qty, version FROM inventory WHERE sku = 'SKU-0001'");
      expect(sku.rows[0]).toEqual({ qty: 10, version: 23 });
    } finally {
      await retryErp.close();
    }
  });

  it("p8 重试耗尽：连续 3 次失败转 dead_letter，游标/错误/明细留档；普通对账返回 409", async () => {
    await erp?.close();
    erp = null;
    const retryErp = await startRetryErp(3);
    try {
      for (let i = 0; i < 3; i++) {
        const res = await reconcilePOST();
        expect(res.status).toBe(502);
        expect((await jsonOf(res)).error.code).toBe("erp_error");
      }
      const run = (await pool.query("SELECT * FROM reconcile_runs ORDER BY id DESC LIMIT 1")).rows[0];
      expect(run).toMatchObject({
        status: "dead_letter",
        attempts: 3,
        max_attempts: 3,
        pages: 1,
        rows: 600,
        cursor: "o600",
      });
      expect(run.last_error).toBeTruthy();
      expect(run.dead_lettered_at).not.toBeNull();
      const items = await pool.query(
        "SELECT count(*)::int AS n FROM reconcile_items WHERE run_id = $1 AND diff_kind = 'pending'",
        [run.id]
      );
      expect(items.rows[0].n).toBe(600);
      const inv = await pool.query("SELECT count(*)::int AS n FROM inventory");
      expect(inv.rows[0].n).toBe(1200);

      const blocked = await reconcilePOST();
      expect(blocked.status).toBe(409);
      const body = await jsonOf(blocked);
      expect(body.error.code).toBe("reconcile_dead_letter");
      expect(body.run_id).toBe(Number(run.id));
      // 死信状态下普通 POST 不发任何 ERP 请求，也不再累计 attempts。
      expect(retryErp.hits).toEqual(["start", "o600", "o600", "o600"]);
      const unchanged = await pool.query("SELECT attempts, status FROM reconcile_runs WHERE id = $1", [run.id]);
      expect(unchanged.rows[0]).toEqual({ attempts: 3, status: "dead_letter" });
    } finally {
      await retryErp.close();
    }
  });

  it("p9 死信再处理：requeue 复用同一 run 从断点完成，1800 行差异表全部 match、无重复入账", async () => {
    await erp?.close();
    erp = null;
    const retryErp = await startRetryErp(3);
    try {
      for (let i = 0; i < 3; i++) expect((await reconcilePOST()).status).toBe(502);
      const runId = Number(
        (await pool.query("SELECT id FROM reconcile_runs ORDER BY id DESC LIMIT 1")).rows[0].id
      );

      const report = await jsonOf(await reconcilePOST({ action: "requeue", run_id: runId }));
      expect(report).toMatchObject({
        run_id: runId,
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        missing: [],
        diff: 0,
      });
      expect(retryErp.hits).toEqual(["start", "o600", "o600", "o600", "o600", "o1200"]);

      const run = (await pool.query("SELECT * FROM reconcile_runs WHERE id = $1", [runId])).rows[0];
      expect(run).toMatchObject({
        status: "done",
        attempts: 0,
        requeue_count: 1,
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        diff_count: 0,
        cursor: null,
      });
      expect(run.dead_lettered_at).not.toBeNull();
      expect(run.finished_at).not.toBeNull();
      const items = await pool.query(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE diff_kind = 'match')::int AS matched, count(DISTINCT sku)::int AS unique_skus FROM reconcile_items WHERE run_id = $1",
        [runId]
      );
      expect(items.rows[0]).toEqual({ total: 1800, matched: 1800, unique_skus: 1800 });
      const inv = await pool.query("SELECT count(*)::int AS n FROM inventory");
      expect(inv.rows[0].n).toBe(1800);
      const runs = await pool.query("SELECT count(*)::int AS n FROM reconcile_runs");
      expect(runs.rows[0].n).toBe(1);
    } finally {
      await retryErp.close();
    }
  });

  it("p10 差异表真实写入：version / qty / missing 三类逐 SKU 落 reconcile_items 并随报表返回", async () => {
    // SKU-0001：本地 qty 与 ERP 同为 10，但本地 version 更高（999）→ 本次 stale，差异 kind=version。
    await pool.query("UPDATE inventory SET qty = 10, version = 999 WHERE sku = 'SKU-0001'");
    // SKU-0002：本地 version 与 ERP 同为 26、qty 为 1（ERP 为 15）→ 等版本 stale，差异 kind=qty。
    await pool.query("UPDATE inventory SET qty = 1, version = 26 WHERE sku = 'SKU-0002'");
    // 本地多出的 SKU-9001：ERP 台账没有 → missing（只上报不删行）。
    await pool.query(
      "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) VALUES ('SKU-9001', 'SUP-01', 42, 7, '2026-12-23T00:00:00.000Z')"
    );

    const report = await jsonOf(await reconcilePOST());
    expect(report).toMatchObject({
      pages: 3,
      rows: 1800,
      applied: 1798,
      skipped_stale: 2,
      missing: ["SKU-9001"],
      diff: 2,
    });
    const diffItems = report.diff_items as any[];
    expect(diffItems).toHaveLength(3);
    expect(
      diffItems
        .map((r) => ({ sku: r.sku, kind: r.diff_kind }))
        .sort((a, b) => a.sku.localeCompare(b.sku))
    ).toEqual([
      { sku: "SKU-0001", kind: "version" },
      { sku: "SKU-0002", kind: "qty" },
      { sku: "SKU-9001", kind: "missing" },
    ]);

    const rows = (
      await pool.query(
        `SELECT sku, erp_qty, erp_version, local_qty, local_version, diff_kind
           FROM reconcile_items
          WHERE sku IN ('SKU-0001', 'SKU-0002', 'SKU-9001')
          ORDER BY sku`
      )
    ).rows;
    expect(rows).toEqual([
      {
        sku: "SKU-0001",
        erp_qty: 10,
        erp_version: 23,
        local_qty: 10,
        local_version: 999,
        diff_kind: "version",
      },
      {
        sku: "SKU-0002",
        erp_qty: 15,
        erp_version: 26,
        local_qty: 1,
        local_version: 26,
        diff_kind: "qty",
      },
      {
        sku: "SKU-9001",
        erp_qty: null,
        erp_version: null,
        local_qty: 42,
        local_version: 7,
        diff_kind: "missing",
      },
    ]);
    const counts = await pool.query(
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE diff_kind = 'match')::int AS matched FROM reconcile_items"
    );
    expect(counts.rows[0]).toEqual({ total: 1801, matched: 1798 });
    const inv = await pool.query("SELECT count(*)::int AS n FROM inventory");
    expect(inv.rows[0].n).toBe(1801);
    // 对账写差异表不伪造事件台账。
    expect((await pool.query("SELECT count(*)::int AS n FROM ledger")).rows[0].n).toBe(6);
  });
});
