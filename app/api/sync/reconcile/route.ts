import { inventory } from "../../../../server/inventory";
import { erpBaseUrl, RECONCILE_MAX_PAGES, RECONCILE_PAGE_SIZE } from "../../../../server/config";

/**
 * 全量对账（alt-ref，第二正确实现）。
 * 与参考解同一口径、不同写法：
 * - 翻页用 do/while，把整页对象攒进 pagesList，最后 flatMap 出行；
 * - cursor 走 encodeURIComponent 显式转义（游标是不可信外部字符串）；
 * - 落库走逐行 SELECT ... FOR UPDATE 行锁后比较版本（不是条件 UPDATE）。
 * 语义不变：跟 next_cursor 到尽头；先攒齐再一次写入，任何一页失败整轮作废。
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
  const pagesList: ErpPage[] = [];
  let cursor: string | null = null;
  do {
    const qs =
      cursor === null
        ? `limit=${RECONCILE_PAGE_SIZE}`
        : `limit=${RECONCILE_PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`;
    let res: Response;
    try {
      res = await fetch(`${base}/erp/v1/stock?${qs}`, { cache: "no-store" });
    } catch {
      return err(502, "erp_unreachable", "无法连接 ERP 服务");
    }
    if (!res.ok) return err(502, "erp_error", "ERP 返回了异常状态");
    const page = (await res.json()) as ErpPage;
    pagesList.push(page);
    cursor = page.next_cursor;
  } while (cursor !== null && pagesList.length < RECONCILE_MAX_PAGES);

  const rows = pagesList.flatMap((p) => p.rows);
  const at = new Date().toISOString();
  const r = await inventory.reconcileApplyLocked(rows, at);

  return Response.json({
    pages: pagesList.length,
    rows: rows.length,
    applied: r.applied,
    skipped_stale: r.stale,
    missing: r.missing,
    diff: r.diff,
  });
}
