import { inventory } from "../../../../server/inventory";
import { erpBaseUrl, RECONCILE_MAX_PAGES, RECONCILE_PAGE_SIZE } from "../../../../server/config";

/**
 * 全量对账（参考解，PostgreSQL 落库）。
 * 跟 next_cursor 翻到台账尽头（上限 RECONCILE_MAX_PAGES 页，防对方游标 bug 死循环）。
 * 先攒齐全部行再一次写入（单个数据库事务）——任何一页失败整轮作废，
 * 库存不会停在半本同步的中间态。
 * missing = 在库但本轮 ERP 台账未出现的 sku：只上报、不擅自删行。
 * diff = 写入后逐 SKU 比较 inventory 与 ERP 台账（qty/version）的差异行数。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

interface ErpRow {
  sku: string;
  qty: number;
  version: number;
}

interface ErpPage {
  rows: ErpRow[];
  next_cursor: string | null;
}

export async function POST() {
  const base = erpBaseUrl();
  const rows: ErpRow[] = [];
  let pages = 0;
  let cursor: string | null = null;
  for (;;) {
    const q = new URLSearchParams({ limit: String(RECONCILE_PAGE_SIZE) });
    if (cursor !== null) q.set("cursor", cursor);
    let res: Response;
    try {
      res = await fetch(`${base}/erp/v1/stock?${q.toString()}`, { cache: "no-store" });
    } catch {
      return err(502, "erp_unreachable", "无法连接 ERP 服务");
    }
    if (!res.ok) return err(502, "erp_error", "ERP 返回了异常状态");
    const page = (await res.json()) as ErpPage;
    pages++;
    rows.push(...page.rows);
    if (!page.next_cursor || pages >= RECONCILE_MAX_PAGES) break;
    cursor = page.next_cursor;
  }

  const at = new Date().toISOString();
  const r = await inventory.reconcileApply(rows, at);

  return Response.json({
    pages,
    rows: rows.length,
    applied: r.applied,
    skipped_stale: r.stale,
    missing: r.missing,
    diff: r.diff,
  });
}
