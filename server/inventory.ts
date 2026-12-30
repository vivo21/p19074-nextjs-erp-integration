/**
 * 库存数据层（PostgreSQL 17.6 / stockbridge，pg 8 连接池）。
 * 初始版本由 scripts/seed.mjs（SEED=20261223）完全确定；
 * 库存真相在 inventory 表，事件台账在 ledger 表（event_id 唯一），
 * 前端与 verifier 都读这两份真相。
 */
import { getPool, withTransaction } from "./db";
import { buildSeed, supplierIdOfSku } from "../scripts/dataset.mjs";

export interface StockRow {
  sku: string;
  supplier_id: string;
  qty: number;
  version: number;
  updated_at: string;
}

export type EventOutcome = "applied" | "stale";

export interface LogEntry {
  event_id: string;
  type: string;
  outcome: EventOutcome;
  at: string;
}

export interface ReconcileDiffItem {
  sku: string;
  erp_qty: number | null;
  erp_version: number | null;
  local_qty: number | null;
  local_version: number | null;
  diff_kind: "pending" | "match" | "qty" | "version" | "qty_version" | "missing";
}

export interface ReconcileReport {
  run_id: number;
  status: "running" | "failed" | "done" | "dead_letter";
  attempts: number;
  requeue_count: number;
  pages: number;
  rows: number;
  applied: number;
  skipped_stale: number;
  missing: string[];
  diff: number;
  diff_items: ReconcileDiffItem[];
}

interface ErpRow {
  sku: string;
  qty: number;
  version: number;
}

function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function mapStock(r: any): StockRow {
  return {
    sku: r.sku,
    supplier_id: r.supplier_id,
    qty: Number(r.qty),
    version: Number(r.version),
    updated_at: iso(r.updated_at),
  };
}

class Inventory {
  /** 测试夹具：清空全部业务表并重灌确定性种子（3 供应商 / 1200 库存 / 6 台账）。 */
  async reset(): Promise<void> {
    const seed = buildSeed();
    await withTransaction(async (c) => {
      await c.query(
        "TRUNCATE reconcile_items, reconcile_runs, ledger, inventory, suppliers RESTART IDENTITY CASCADE"
      );
      await c.query(
        "INSERT INTO suppliers (id, name, region) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])",
        [seed.suppliers.map((s: any) => s.id), seed.suppliers.map((s: any) => s.name), seed.suppliers.map((s: any) => s.region)]
      );
      await c.query(
        "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::timestamptz[])",
        [
          seed.inventory.map((r: any) => r.sku),
          seed.inventory.map((r: any) => r.supplier_id),
          seed.inventory.map((r: any) => r.qty),
          seed.inventory.map((r: any) => r.version),
          seed.inventory.map((r: any) => r.updated_at),
        ]
      );
      await c.query(
        "INSERT INTO ledger (event_id, type, sku, outcome, payload, at) SELECT * FROM unnest($1::varchar[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::timestamptz[])",
        [
          seed.ledger.map((r: any) => r.event_id),
          seed.ledger.map((r: any) => r.type),
          seed.ledger.map((r: any) => r.sku),
          seed.ledger.map((r: any) => r.outcome),
          seed.ledger.map((r: any) => JSON.stringify(r.payload)),
          seed.ledger.map((r: any) => r.at),
        ]
      );
    });
  }

  /** 全部库存，按 sku 升序（接口的稳定顺序）。 */
  async list(): Promise<StockRow[]> {
    const res = await getPool().query(
      "SELECT sku, supplier_id, qty, version, updated_at FROM inventory ORDER BY sku"
    );
    return res.rows.map(mapStock);
  }

  async get(sku: string): Promise<StockRow | undefined> {
    const res = await getPool().query(
      "SELECT sku, supplier_id, qty, version, updated_at FROM inventory WHERE sku = $1",
      [sku]
    );
    return res.rowCount ? mapStock(res.rows[0]) : undefined;
  }

  /**
   * 绝对快照写入：仅当 version 严格大于当前值才生效。
   * 返回 applied（已写入）或 stale（旧/等版本快照）。
   */
  async applySet(sku: string, qty: number, version: number, at: string): Promise<"applied" | "stale"> {
    const res = await getPool().query(
      `INSERT INTO inventory (sku, supplier_id, qty, version, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sku) DO UPDATE
         SET qty = EXCLUDED.qty, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at
         WHERE inventory.version < EXCLUDED.version
       RETURNING sku`,
      [sku, supplierIdOfSku(sku), qty, version, at]
    );
    return res.rowCount ? "applied" : "stale";
  }

  /** 相对增量写入（没有版本概念，幂等完全靠 event_id 去重）。 */
  async applyDelta(sku: string, delta: number, at: string): Promise<void> {
    await getPool().query(
      `INSERT INTO inventory (sku, supplier_id, qty, version, updated_at)
       VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (sku) DO UPDATE
         SET qty = inventory.qty + EXCLUDED.qty,
             version = inventory.version + 1,
             updated_at = EXCLUDED.updated_at`,
      [sku, supplierIdOfSku(sku), delta, at]
    );
  }

  /** 初始 workspace 的事件记录（无幂等检查，同 event_id 直接覆盖台账）。 */
  async record(
    eventId: string,
    type: string,
    sku: string,
    outcome: EventOutcome,
    at: string,
    payload: unknown
  ): Promise<void> {
    await getPool().query(
      `INSERT INTO ledger (event_id, type, sku, outcome, payload, at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (event_id) DO UPDATE
         SET outcome = EXCLUDED.outcome, at = EXCLUDED.at, payload = EXCLUDED.payload`,
      [eventId, type, sku, outcome, JSON.stringify(payload), at]
    );
  }

  /** 事件台账，最新的在前，最多 50 条。 */
  async logList(): Promise<LogEntry[]> {
    const res = await getPool().query(
      "SELECT event_id, type, outcome, at FROM ledger ORDER BY seq DESC LIMIT 50"
    );
    return res.rows.map((r: any) => ({
      event_id: r.event_id,
      type: r.type,
      outcome: r.outcome as EventOutcome,
      at: iso(r.at),
    }));
  }

  /** 参考解：找到尚未结束的对账运行（running / failed / dead_letter），没有则 null。 */
  async getOpenRun(): Promise<Record<string, any> | null> {
    const res = await getPool().query(
      `SELECT id, status, attempts, max_attempts, pages, rows, cursor, last_error,
              dead_lettered_at, requeue_count
         FROM reconcile_runs
        WHERE status IN ('running', 'failed', 'dead_letter')
        ORDER BY id DESC
        LIMIT 1`
    );
    return res.rowCount ? res.rows[0] : null;
  }

  /** 新开一轮对账；max_attempts 来自 server/config.ts 的 RECONCILE_MAX_ATTEMPTS。 */
  async createRun(maxAttempts: number): Promise<number> {
    const res = await getPool().query(
      "INSERT INTO reconcile_runs (max_attempts) VALUES ($1) RETURNING id",
      [maxAttempts]
    );
    return Number(res.rows[0].id);
  }

  /**
   * 死信再处理：只有 dead_letter 状态可入队；attempts 归零开启新周期，
   * requeue_count 累加，dead_lettered_at 保留作为曾进入死信的审计痕迹。
   */
  async requeueRun(runId: number): Promise<boolean> {
    const res = await getPool().query(
      `UPDATE reconcile_runs
          SET status = 'failed',
              attempts = 0,
              requeue_count = requeue_count + 1,
              updated_at = now()
        WHERE id = $1 AND status = 'dead_letter'
        RETURNING id`,
      [runId]
    );
    return Boolean(res.rowCount);
  }

  /**
   * 把一页成功拉回的 ERP 行写入差异表暂存（diff_kind=pending），并与游标在同一事务提交。
   * rows 用 distinct SKU 计数，分页重复不会把同一 SKU 记成两行。
   */
  async stageReconcilePage(
    runId: number,
    rows: ErpRow[],
    nextCursor: string | null
  ): Promise<Record<string, any>> {
    return withTransaction(async (c) => {
      const run = await c.query(
        "SELECT status FROM reconcile_runs WHERE id = $1 FOR UPDATE",
        [runId]
      );
      if (!run.rowCount || !["running", "failed"].includes(run.rows[0].status)) {
        throw new Error("reconcile run is not resumable");
      }
      for (const r of rows) {
        await c.query(
          `INSERT INTO reconcile_items (run_id, sku, erp_qty, erp_version, diff_kind)
           VALUES ($1, $2, $3, $4, 'pending')
           ON CONFLICT (run_id, sku) DO UPDATE
             SET erp_qty = EXCLUDED.erp_qty,
                 erp_version = EXCLUDED.erp_version,
                 diff_kind = 'pending'`,
          [runId, r.sku, r.qty, r.version]
        );
      }
      const updated = await c.query(
        `UPDATE reconcile_runs r
            SET pages = r.pages + 1,
                rows = (SELECT count(*)::int FROM reconcile_items i
                         WHERE i.run_id = r.id AND i.erp_qty IS NOT NULL),
                cursor = $2,
                updated_at = now()
          WHERE r.id = $1
          RETURNING id, status, pages, rows, cursor, attempts, max_attempts`,
        [runId, nextCursor]
      );
      return updated.rows[0];
    });
  }

  /**
   * 一次失败尝试：attempts+1；达到 max_attempts 转 dead_letter 并记录 dead_lettered_at。
   * 游标与已暂存页保持不动，下一次从 cursor 继续。
   */
  async failReconcileRun(
    runId: number,
    code: string,
    message: string
  ): Promise<Record<string, any>> {
    return withTransaction(async (c) => {
      const cur = await c.query(
        "SELECT attempts, max_attempts FROM reconcile_runs WHERE id = $1 FOR UPDATE",
        [runId]
      );
      if (!cur.rowCount) throw new Error("reconcile run not found");
      const attempts = Number(cur.rows[0].attempts) + 1;
      const maxAttempts = Number(cur.rows[0].max_attempts);
      const dead = attempts >= maxAttempts;
      const updated = await c.query(
        `UPDATE reconcile_runs
            SET attempts = $2,
                status = $3,
                dead_lettered_at = CASE WHEN $3 = 'dead_letter' THEN now() ELSE dead_lettered_at END,
                last_error = $4,
                updated_at = now()
          WHERE id = $1
          RETURNING id, status, attempts, max_attempts, pages, rows, cursor, last_error`,
        [runId, attempts, dead ? "dead_letter" : "failed", `${code}: ${message}`]
      );
      return updated.rows[0];
    });
  }

  /**
   * 收尾：所有页已暂存于 reconcile_items，此时才在一个 PostgreSQL 事务里应用库存，
   * 并把暂存行结算为 match / qty / version / qty_version / missing 的最终差异表。
   * 任何一步失败整体回滚，游标和暂存页仍在，重新 POST 可继续收尾。
   */
  async finishReconcileRun(runId: number): Promise<ReconcileReport> {
    return withTransaction(async (c) => {
      const runRes = await c.query(
        "SELECT * FROM reconcile_runs WHERE id = $1 FOR UPDATE",
        [runId]
      );
      if (!runRes.rowCount) throw new Error("reconcile run not found");
      const run = runRes.rows[0];
      if (!["running", "failed"].includes(run.status)) {
        throw new Error("reconcile run is not finishable");
      }
      const staged = await c.query(
        `SELECT sku, erp_qty, erp_version
           FROM reconcile_items
          WHERE run_id = $1 AND erp_qty IS NOT NULL
          ORDER BY sku`,
        [runId]
      );
      let applied = 0;
      let stale = 0;
      for (const r of staged.rows) {
        // alt-ref：事务内行锁后比较版本，而不是条件 UPDATE ... WHERE version < EXCLUDED.version。
        const cur = await c.query(
          "SELECT version FROM inventory WHERE sku = $1 FOR UPDATE",
          [r.sku]
        );
        if (!cur.rowCount) {
          await c.query(
            "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) VALUES ($1, $2, $3, $4, now())",
            [r.sku, supplierIdOfSku(r.sku), Number(r.erp_qty), Number(r.erp_version)]
          );
          applied++;
        } else if (Number(cur.rows[0].version) < Number(r.erp_version)) {
          await c.query(
            "UPDATE inventory SET qty = $2, version = $3, updated_at = now() WHERE sku = $1",
            [r.sku, Number(r.erp_qty), Number(r.erp_version)]
          );
          applied++;
        } else {
          stale++;
        }
      }

      await c.query(
        `UPDATE reconcile_items ri
            SET local_qty = i.qty,
                local_version = i.version,
                diff_kind = CASE
                  WHEN i.qty = ri.erp_qty AND i.version = ri.erp_version THEN 'match'
                  WHEN i.qty <> ri.erp_qty AND i.version <> ri.erp_version THEN 'qty_version'
                  WHEN i.qty <> ri.erp_qty THEN 'qty'
                  ELSE 'version'
                END
           FROM inventory i
          WHERE ri.run_id = $1 AND ri.erp_qty IS NOT NULL AND i.sku = ri.sku`,
        [runId]
      );
      await c.query("DELETE FROM reconcile_items WHERE run_id = $1 AND diff_kind = 'missing'", [
        runId,
      ]);
      await c.query(
        `INSERT INTO reconcile_items
           (run_id, sku, erp_qty, erp_version, local_qty, local_version, diff_kind)
         SELECT $1, i.sku, NULL, NULL, i.qty, i.version, 'missing'
           FROM inventory i
          WHERE NOT EXISTS (
            SELECT 1 FROM reconcile_items ri
             WHERE ri.run_id = $1 AND ri.erp_qty IS NOT NULL AND ri.sku = i.sku
          )
         ON CONFLICT (run_id, sku) DO UPDATE
           SET erp_qty = NULL, erp_version = NULL,
               local_qty = EXCLUDED.local_qty, local_version = EXCLUDED.local_version,
               diff_kind = 'missing'`,
        [runId]
      );
      const missingRes = await c.query(
        "SELECT sku FROM reconcile_items WHERE run_id = $1 AND diff_kind = 'missing' ORDER BY sku",
        [runId]
      );
      const diffRes = await c.query(
        `SELECT count(*)::int AS n
           FROM reconcile_items
          WHERE run_id = $1 AND erp_qty IS NOT NULL AND diff_kind <> 'match'`,
        [runId]
      );
      const done = await c.query(
        `UPDATE reconcile_runs
            SET status = 'done',
                finished_at = now(),
                updated_at = now(),
                applied = $2,
                skipped_stale = $3,
                diff_count = $4,
                missing = $5::jsonb,
                cursor = NULL,
                last_error = NULL
          WHERE id = $1
          RETURNING *`,
        [
          runId,
          applied,
          stale,
          Number(diffRes.rows[0].n),
          JSON.stringify(missingRes.rows.map((r: any) => r.sku)),
        ]
      );
      return this.reportFromRun(done.rows[0], c);
    });
  }

  /** 最新一轮对账报表（供页面加载时恢复报表/差异表/死信状态）；没有运行时 return null。 */
  async getLatestReconcileReport(): Promise<ReconcileReport | null> {
    const res = await getPool().query(
      "SELECT * FROM reconcile_runs ORDER BY id DESC LIMIT 1"
    );
    if (!res.rowCount) return null;
    return this.reportFromRun(res.rows[0]);
  }

  private async reportFromRun(run: Record<string, any>, client?: any): Promise<ReconcileReport> {
    const q = client ?? getPool();
    const items = await q.query(
      `SELECT sku, erp_qty, erp_version, local_qty, local_version, diff_kind
         FROM reconcile_items
        WHERE run_id = $1 AND diff_kind <> 'match'
        ORDER BY sku`,
      [run.id]
    );
    return {
      run_id: Number(run.id),
      status: run.status,
      attempts: Number(run.attempts),
      requeue_count: Number(run.requeue_count),
      pages: Number(run.pages),
      rows: Number(run.rows),
      applied: Number(run.applied),
      skipped_stale: Number(run.skipped_stale),
      missing: Array.isArray(run.missing) ? run.missing : [],
      diff: Number(run.diff_count ?? 0),
      diff_items: items.rows.map((r: any) => ({
        sku: r.sku,
        erp_qty: r.erp_qty === null ? null : Number(r.erp_qty),
        erp_version: r.erp_version === null ? null : Number(r.erp_version),
        local_qty: r.local_qty === null ? null : Number(r.local_qty),
        local_version: r.local_version === null ? null : Number(r.local_version),
        diff_kind: r.diff_kind,
      })),
    };
  }

  /**
   * 第二套正确实现（alt-ref）：行锁后比较/更新，而不是条件 upsert。
   * 幂等仍由 ledger.event_id 唯一索引兜底：INSERT ... ON CONFLICT DO NOTHING 占位。
   */
  async ingestDeltaLocked(
    eventId: string,
    sku: string,
    delta: number,
    at: string
  ): Promise<"applied" | "duplicate"> {
    return withTransaction(async (c) => {
      const ins = await c.query(
        `INSERT INTO ledger (event_id, type, sku, outcome, payload, at)
         VALUES ($1, 'stock_delta', $2, 'applied', $3::jsonb, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING seq`,
        [eventId, sku, JSON.stringify({ sku, delta }), at]
      );
      if (!ins.rowCount) return "duplicate";
      const cur = await c.query("SELECT qty, version FROM inventory WHERE sku = $1 FOR UPDATE", [sku]);
      if (cur.rowCount) {
        await c.query(
          "UPDATE inventory SET qty = qty + $2, version = version + 1, updated_at = $3 WHERE sku = $1",
          [sku, delta, at]
        );
      } else {
        await c.query(
          `INSERT INTO inventory (sku, supplier_id, qty, version, updated_at)
           VALUES ($1, $2, $3, 1, $4)
           ON CONFLICT (sku) DO UPDATE
             SET qty = inventory.qty + EXCLUDED.qty,
                 version = inventory.version + 1,
                 updated_at = EXCLUDED.updated_at`,
          [sku, supplierIdOfSku(sku), delta, at]
        );
      }
      return "applied";
    });
  }

  /**
   * alt-ref：duplicate 判定优先于版本比较；拿到行锁后判断当前版本是否小于事件版本。
   */
  async ingestSetLocked(
    eventId: string,
    sku: string,
    qty: number,
    version: number,
    at: string
  ): Promise<"applied" | "duplicate" | "stale"> {
    return withTransaction(async (c) => {
      const ins = await c.query(
        `INSERT INTO ledger (event_id, type, sku, outcome, payload, at)
         VALUES ($1, 'stock_set', $2, 'applied', $3::jsonb, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING seq`,
        [eventId, sku, JSON.stringify({ sku, qty, version }), at]
      );
      if (!ins.rowCount) return "duplicate";
      const cur = await c.query("SELECT version FROM inventory WHERE sku = $1 FOR UPDATE", [sku]);
      if (cur.rowCount && Number(cur.rows[0].version) >= version) {
        await c.query("UPDATE ledger SET outcome = 'stale' WHERE event_id = $1", [eventId]);
        return "stale";
      }
      if (cur.rowCount) {
        await c.query(
          "UPDATE inventory SET qty = $2, version = $3, updated_at = $4 WHERE sku = $1",
          [sku, qty, version, at]
        );
      } else {
        await c.query(
          "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) VALUES ($1, $2, $3, $4, $5)",
          [sku, supplierIdOfSku(sku), qty, version, at]
        );
      }
      return "applied";
    });
  }

  /**
   * 绝对快照写入（不做版本比较的旧原语）。
   * 保留它是为了还原初始 workspace 的历史行为：快照到即覆盖。
   */
  async forceSet(sku: string, qty: number, version: number, at: string): Promise<void> {
    await getPool().query(
      `INSERT INTO inventory (sku, supplier_id, qty, version, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sku) DO UPDATE
         SET qty = EXCLUDED.qty, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at`,
      [sku, supplierIdOfSku(sku), qty, version, at]
    );
  }

  /**
   * 对账写入：应用 ERP 权威快照（逐行 applySet），
   * 返回本次报表：applied/stale 行数、missing 与差异行数。
   */
  async reconcileApply(
    rows: ErpRow[],
    at: string
  ): Promise<{ applied: number; stale: number; missing: string[]; diff: number }> {
    return withTransaction(async (c) => {
      let applied = 0;
      let stale = 0;
      for (const r of rows) {
        const res = await c.query(
          `INSERT INTO inventory (sku, supplier_id, qty, version, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (sku) DO UPDATE
             SET qty = EXCLUDED.qty, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at
             WHERE inventory.version < EXCLUDED.version
           RETURNING sku`,
          [r.sku, supplierIdOfSku(r.sku), r.qty, r.version, at]
        );
        if (res.rowCount) applied++;
        else stale++;
      }
      const skus = rows.map((r) => r.sku);
      const miss = await c.query(
        "SELECT sku FROM inventory WHERE NOT (sku = ANY($1::text[])) ORDER BY sku",
        [skus]
      );
      const diff = await c.query(
        `SELECT count(*)::int AS n
           FROM unnest($1::text[], $2::int[], $3::int[]) AS e(sku, qty, version)
           JOIN inventory i USING (sku)
          WHERE i.qty <> e.qty OR i.version <> e.version`,
        [skus, rows.map((r) => r.qty), rows.map((r) => r.version)]
      );
      return {
        applied,
        stale,
        missing: miss.rows.map((r: any) => r.sku),
        diff: Number(diff.rows[0].n),
      };
    });
  }
}

export const inventory = new Inventory();
