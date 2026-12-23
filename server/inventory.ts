/**
 * 库存数据层（进程内单例，模拟 inventory 表 + webhook 事件日志）。
 * 初始版本由 data/seed_inventory.json 完全确定；
 * webhook-log 记录每个入站事件的处理结果（applied / duplicate / stale / rejected），
 * 前端与 verifier 都读这份日志。
 */
import seedFile from "../data/seed_inventory.json";

export interface StockRow {
  sku: string;
  qty: number;
  version: number;
  updated_at: string;
}

export type EventOutcome = "applied" | "duplicate" | "stale" | "rejected";

export interface LogEntry {
  event_id: string;
  type: string;
  outcome: EventOutcome;
  at: string;
}

class Inventory {
  private stock = new Map<string, StockRow>();
  private log: LogEntry[] = [];
  private seen = new Set<string>();

  constructor() {
    this.reset();
  }

  /** 测试夹具：回到刚启动的状态（种子数据 + 空日志）。 */
  reset(): void {
    this.stock = new Map(
      (seedFile.items as Omit<StockRow, "updated_at">[]).map((r) => [
        r.sku,
        { ...r, updated_at: seedFile.updated_at },
      ])
    );
    this.log = [];
    this.seen = new Set();
  }

  /**
   * 幂等位：首次见到的 event_id 返回 true（同时占用），重放返回 false。
   * 检查与占用做成一步，路由端才能把「占用+写入」放进同一同步临界区，
   * 并发推送同一事件时恰好一个请求进入写入分支。
   */
  markSeen(eventId: string): boolean {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    return true;
  }

  /** 全部库存，按 sku 升序（接口的稳定顺序）。 */
  list(): StockRow[] {
    return [...this.stock.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  }

  get(sku: string): StockRow | undefined {
    return this.stock.get(sku);
  }

  /**
   * 绝对快照写入：仅当 version 严格大于当前值才生效。
   * 返回 applied（已写入）或 stale（旧/等版本快照）。
   */
  applySet(sku: string, qty: number, version: number, at: string): "applied" | "stale" {
    const cur = this.stock.get(sku);
    if (cur && version <= cur.version) return "stale";
    this.stock.set(sku, { sku, qty, version, updated_at: at });
    return "applied";
  }

  /** 相对增量写入（没有版本概念，幂等完全靠 event_id 去重）。 */
  applyDelta(sku: string, delta: number, at: string): void {
    const cur = this.stock.get(sku);
    const qty = (cur?.qty ?? 0) + delta;
    const version = (cur?.version ?? 0) + 1;
    this.stock.set(sku, { sku, qty, version, updated_at: at });
  }

  record(eventId: string, type: string, outcome: EventOutcome, at: string): void {
    this.log.push({ event_id: eventId, type, outcome, at });
  }

  /** 事件日志，最新的在前。 */
  logList(): LogEntry[] {
    return [...this.log].reverse();
  }

  /**
   * 绝对快照写入（不做版本比较的旧原语）。
   * 保留它是为了还原初始 workspace 的历史行为：快照到即覆盖。
   */
  forceSet(sku: string, qty: number, version: number, at: string): void {
    this.stock.set(sku, { sku, qty, version, updated_at: at });
  }

  /**
   * 对账写入：应用 ERP 权威快照（逐行 applySet），
   * 返回本次报表：applied/stale 行数与 missing（我方有、ERP 没有的 sku）。
   */
  reconcileApply(rows: { sku: string; qty: number; version: number }[], at: string) {
    let applied = 0;
    let stale = 0;
    const erpSkus = new Set<string>();
    for (const r of rows) {
      erpSkus.add(r.sku);
      const res = this.applySet(r.sku, r.qty, r.version, at);
      if (res === "applied") applied++;
      else stale++;
    }
    const missing = [...this.stock.keys()].filter((sku) => !erpSkus.has(sku)).sort();
    return { applied, stale, missing };
  }
}

export const inventory = new Inventory();
