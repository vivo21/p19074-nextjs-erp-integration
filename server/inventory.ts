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

  /**
   * 第二套正确实现（alt-ref）：行锁后比较，而不是条件 UPDATE。
   * 幂等仍由 ledger.event_id 唯一索引兜底：INSERT ... ON CONFLICT DO NOTHING 占位；
   * 版本比较在事务内 SELECT ... FOR UPDATE 拿到行锁后再判，两条路线语义一致。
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
   * alt-ref 的对账写入：逐行 SELECT ... FOR UPDATE 行锁后比较版本再写。
   * 与参考解的 WHERE inventory.version < EXCLUDED.version 条件 upsert 等价。
   */
  async reconcileApplyLocked(
    rows: ErpRow[],
    at: string
  ): Promise<{ applied: number; stale: number; missing: string[]; diff: number }> {
    return withTransaction(async (c) => {
      let applied = 0;
      let stale = 0;
      for (const r of rows) {
        const cur = await c.query("SELECT version FROM inventory WHERE sku = $1 FOR UPDATE", [r.sku]);
        if (!cur.rowCount) {
          await c.query(
            "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) VALUES ($1, $2, $3, $4, $5)",
            [r.sku, supplierIdOfSku(r.sku), r.qty, r.version, at]
          );
          applied++;
        } else if (Number(cur.rows[0].version) < r.version) {
          await c.query(
            "UPDATE inventory SET qty = $2, version = $3, updated_at = $4 WHERE sku = $1",
            [r.sku, r.qty, r.version, at]
          );
          applied++;
        } else {
          stale++;
        }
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
