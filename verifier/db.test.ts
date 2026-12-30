import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ERP_ROWS,
  SEED,
  closeDb,
  deltaEvent,
  jsonOf,
  pool,
  reconcilePOST,
  resetAll,
  setEvent,
  startErp,
  webhookSigned,
} from "./helpers";

afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetAll();
});

/**
 * 数据库实测（真实 PostgreSQL 17.6 / 库名 stockbridge）：对应买家 #6172 明确点名的
 * 串行与并发重复事件仅一行 ledger、同版本不重复入账、全量对账差异为零。
 */
describe("PostgreSQL 实测（迁移 / 灌数 / 并发幂等 / 同版本 / 全量对账）", () => {
  it("db1 迁移可重复执行且 ledger.event_id 唯一约束存在，五张表齐全", async () => {
    const sql = readFileSync(new URL("../migrations/001_sync.sql", import.meta.url), "utf8");
    await pool.query(sql);
    await pool.query(sql); // 第二次执行必须无错（幂等）
    const db = await pool.query("SELECT current_database() AS db");
    expect(db.rows[0].db).toBe(process.env.PGDATABASE ?? "stockbridge");
    const idx = await pool.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ledger' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%event_id%'"
    );
    expect(idx.rowCount).toBeGreaterThan(0);
    const tables = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[]) ORDER BY tablename",
      [["inventory", "ledger", "reconcile_items", "reconcile_runs", "suppliers"]]
    );
    expect(tables.rows.map((r: any) => r.tablename)).toEqual([
      "inventory",
      "ledger",
      "reconcile_items",
      "reconcile_runs",
      "suppliers",
    ]);
  });

  it("db2 灌数可复现：两次 reset 后 3 供应商 / 1200 库存 / 6 台账 / 2 stale，行哈希一致", async () => {
    const snapshot = async () => {
      const inv = await pool.query(
        "SELECT md5(string_agg(sku || ':' || supplier_id || ':' || qty || ':' || version, ',' ORDER BY sku)) AS h FROM inventory"
      );
      const led = await pool.query(
        "SELECT md5(string_agg(event_id || ':' || type || ':' || sku || ':' || outcome || ':' || at::text, ',' ORDER BY seq)) AS h FROM ledger"
      );
      const counts = await pool.query(
        "SELECT (SELECT count(*)::int FROM suppliers) AS suppliers, (SELECT count(*)::int FROM inventory) AS inventory, (SELECT count(*)::int FROM ledger) AS ledger, (SELECT count(*)::int FROM ledger WHERE outcome = 'stale') AS stale"
      );
      return { inv: inv.rows[0].h, led: led.rows[0].h, counts: counts.rows[0] };
    };
    const a = await snapshot();
    await resetAll();
    const b = await snapshot();
    expect(b).toEqual(a);
    expect(a.counts).toEqual({ suppliers: 3, inventory: 1200, ledger: 6, stale: 2 });
    expect(SEED.stats.history_attempts).toBe(8);
    expect(SEED.stats.history_duplicate_attempts).toBe(2);
    expect(SEED.stats.history_stale_rows).toBe(2);
    expect(ERP_ROWS.length).toBe(1800);
  });

  it("db3 串行重复事件：两次同 event_id 只有一行 ledger，库存只入账一次", async () => {
    const raw = deltaEvent("evt-db-serial", "SKU-0014", 7);
    const r1 = await jsonOf(await webhookSigned(raw));
    const r2 = await jsonOf(await webhookSigned(raw));
    expect(r1).toMatchObject({ status: "applied", applied: true, event_id: "evt-db-serial" });
    expect(r2).toMatchObject({ status: "duplicate", applied: false, event_id: "evt-db-serial" });
    const ledger = await pool.query(
      "SELECT count(*)::int AS n FROM ledger WHERE event_id = 'evt-db-serial'"
    );
    expect(ledger.rows[0].n).toBe(1);
    const inv = await pool.query("SELECT qty, version FROM inventory WHERE sku = 'SKU-0014'");
    expect(inv.rows[0]).toEqual({ qty: 83, version: 10 }); // 76+7、9+1，仅一次
  });

  it("db4 并发重复事件（5 并发同 event_id）：恰好一行 ledger，恰好一次 applied", async () => {
    const raw = deltaEvent("evt-db-concurrent", "SKU-0015", 9);
    const results = await Promise.all([0, 1, 2, 3, 4].map(() => webhookSigned(raw)));
    const bodies = await Promise.all(results.map((r) => jsonOf(r)));
    const statuses = bodies.map((b: any) => b.status);
    expect(statuses.filter((s) => s === "applied")).toHaveLength(1);
    expect(statuses.filter((s) => s === "duplicate")).toHaveLength(4);
    const ledger = await pool.query(
      "SELECT count(*)::int AS n FROM ledger WHERE event_id = 'evt-db-concurrent'"
    );
    expect(ledger.rows[0].n).toBe(1);
    const inv = await pool.query("SELECT qty, version FROM inventory WHERE sku = 'SKU-0015'");
    expect(inv.rows[0]).toEqual({ qty: 14, version: 8 }); // 5+9、7+1，仅一次
  });

  it("db5 同版本不重复入账：同 event_id 重放 duplicate；同版本不同 event_id stale 不改库存", async () => {
    const raw = setEvent("evt-db-same", "SKU-0014", 321, 12);
    const first = await jsonOf(await webhookSigned(raw));
    expect(first).toMatchObject({ status: "applied", applied: true });
    const replay = await jsonOf(await webhookSigned(raw));
    expect(replay).toMatchObject({ status: "duplicate", applied: false });
    const sameVer = setEvent("evt-db-same2", "SKU-0014", 999, 12);
    const third = await jsonOf(await webhookSigned(sameVer));
    expect(third).toMatchObject({ status: "stale", applied: false });
    const inv = await pool.query("SELECT qty, version FROM inventory WHERE sku = 'SKU-0014'");
    expect(inv.rows[0]).toEqual({ qty: 321, version: 12 });
    const outcomes = await pool.query(
      "SELECT event_id, outcome FROM ledger WHERE event_id IN ('evt-db-same', 'evt-db-same2') ORDER BY event_id"
    );
    expect(outcomes.rows).toEqual([
      { event_id: "evt-db-same", outcome: "applied" },
      { event_id: "evt-db-same2", outcome: "stale" },
    ]);
  });

  it("db6 全量对账差异为零：3 页 1800 行全部应用，SQL 逐 SKU 比对 diff=0、missing=[]", async () => {
    const erp = await startErp();
    try {
      const report = await jsonOf(await reconcilePOST());
      expect(report).toMatchObject({
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        missing: [],
        diff: 0,
      });
      const count = await pool.query("SELECT count(*)::int AS n FROM inventory");
      expect(count.rows[0].n).toBe(1800);
      const skus = ERP_ROWS.map((r) => r.sku);
      const qtys = ERP_ROWS.map((r) => r.qty);
      const vers = ERP_ROWS.map((r) => r.version);
      const diff = await pool.query(
        `SELECT count(*)::int AS n
           FROM unnest($1::text[], $2::int[], $3::int[]) AS e(sku, qty, version)
           LEFT JOIN inventory i USING (sku)
          WHERE i.sku IS NULL OR i.qty <> e.qty OR i.version <> e.version`,
        [skus, qtys, vers]
      );
      expect(diff.rows[0].n).toBe(0);
      const localOnly = await pool.query(
        `SELECT count(*)::int AS n
           FROM inventory i
           LEFT JOIN unnest($1::text[]) AS e(sku) USING (sku)
          WHERE e.sku IS NULL`,
        [skus]
      );
      expect(localOnly.rows[0].n).toBe(0);
      // 独立 oracle：不经过 scripts/dataset.mjs，直接用 TASK.md §1 的公开公式在 SQL 里
      // 从 generate_series(1,1800) 生成期望行，与 inventory 逐 SKU 比对（防同源自证）。
      const formulaDiff = await pool.query(
        `WITH expected AS (
           SELECT 'SKU-' || lpad(i::text, 4, '0') AS sku,
                  ((i * 2141) % 89) + 5 AS qty,
                  ((i * 3) % 11) + 20 AS version
             FROM generate_series(1, 1800) AS i
         )
         SELECT count(*)::int AS n
           FROM expected e
           LEFT JOIN inventory i USING (sku)
          WHERE i.sku IS NULL OR i.qty <> e.qty OR i.version <> e.version`
      );
      expect(formulaDiff.rows[0].n).toBe(0);
      const formulaLocalOnly = await pool.query(
        `SELECT count(*)::int AS n
           FROM inventory i
          WHERE NOT EXISTS (
            SELECT 1 FROM generate_series(1, 1800) AS g(i)
             WHERE 'SKU-' || lpad(g.i::text, 4, '0') = i.sku
          )`
      );
      expect(formulaLocalOnly.rows[0].n).toBe(0);
      const ledgerCount = await pool.query("SELECT count(*)::int AS n FROM ledger");
      expect(ledgerCount.rows[0].n).toBe(6); // 对账只动 inventory，不伪造事件台账
    } finally {
      await erp.close();
    }
  });

  it("db7 对账运行与差异表真实落库：done 1 行、1800 条 match、diff_count=0、cursor=null", async () => {
    const erp = await startErp();
    try {
      await jsonOf(await reconcilePOST());
      const runs = (await pool.query("SELECT * FROM reconcile_runs ORDER BY id DESC")).rows;
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: "done",
        pages: 3,
        rows: 1800,
        applied: 1800,
        skipped_stale: 0,
        diff_count: 0,
        missing: [],
        cursor: null,
        attempts: 0,
      });
      expect(runs[0].finished_at).not.toBeNull();
      const items = await pool.query(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE diff_kind = 'match')::int AS matched, count(DISTINCT sku)::int AS unique_skus, count(*) FILTER (WHERE diff_kind = 'pending')::int AS pending FROM reconcile_items WHERE run_id = $1",
        [runs[0].id]
      );
      expect(items.rows[0]).toEqual({ total: 1800, matched: 1800, unique_skus: 1800, pending: 0 });
      const sample = await pool.query(
        "SELECT erp_qty, erp_version, local_qty, local_version, diff_kind FROM reconcile_items WHERE run_id = $1 AND sku = 'SKU-0001'",
        [runs[0].id]
      );
      expect(sample.rows[0]).toEqual({
        erp_qty: 10,
        erp_version: 23,
        local_qty: 10,
        local_version: 23,
        diff_kind: "match",
      });
    } finally {
      await erp.close();
    }
  });
});
