import { inventory } from "../../../../server/inventory";
import { erpBaseUrl, RECONCILE_PAGE_SIZE } from "../../../../server/config";

/**
 * 全量对账（初始 workspace）。
 * 联调缺陷 D4：只拉第一页就收工（next_cursor 被无视），
 * 后半本 ERP 台账永远不同步；missing（我方有、ERP 没有）恒报空。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

export async function POST(_req?: Request) {
  const url = `${erpBaseUrl()}/erp/v1/stock?limit=${RECONCILE_PAGE_SIZE}`;
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store" });
  } catch {
    return err(502, "erp_unreachable", "无法连接 ERP 服务");
  }
  if (!res.ok) return err(502, "erp_error", "ERP 返回了异常状态");

  const page = (await res.json()) as {
    rows: { sku: string; qty: number; version: number }[];
  };
  const at = new Date().toISOString();
  const r = await inventory.reconcileApply(page.rows, at);

  return Response.json({
    pages: 1,
    rows: page.rows.length,
    applied: r.applied,
    skipped_stale: r.stale,
    missing: [] as string[],
    diff: r.diff,
  });
}
