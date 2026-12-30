import { inventory } from "../../../../server/inventory";
import {
  erpBaseUrl,
  RECONCILE_MAX_ATTEMPTS,
  RECONCILE_MAX_PAGES,
  RECONCILE_PAGE_SIZE,
} from "../../../../server/config";

/**
 * 全量对账（alt-ref，PostgreSQL 落库，可断点续跑 + 失败重试 + 死信再处理）。
 * - 每次成功拉回一页，就把该页写入 reconcile_items（pending）并与 cursor 同事务推进；
 * - 所有页到 next_cursor=null 后，才在一个事务里应用库存并生成逐 SKU 差异表；
 * - 失败 attempts+1，保留游标/暂存页；达到 3 次转 dead_letter；
 * - 普通 POST 遇到死信返回 409；body `{action:"requeue", run_id}` 重新入队并立即从断点处理；
 * - 与参考解不同：收尾逐行 SELECT ... FOR UPDATE 行锁后比较版本（见 inventory.finishReconcileRun）。
 * - GET 返回最新一轮报表（含差异明细），没有运行时返回 null。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return Response.json({ error: { code, message }, ...extra }, { status });
}

async function readAction(req?: Request): Promise<{
  action?: string;
  run_id?: number;
  invalid?: boolean;
}> {
  if (!req) return {};
  const text = await req.text();
  if (!text.trim()) return {};
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return { invalid: true };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { invalid: true };
  return {
    action: typeof body.action === "string" ? body.action : undefined,
    run_id: body.run_id === undefined ? undefined : body.run_id,
  };
}

async function failRun(runId: number, code: string, message: string): Promise<Response> {
  try {
    const state = await inventory.failReconcileRun(runId, code, message);
    return err(502, code, message, {
      run_id: runId,
      attempts: Number(state.attempts),
      status: state.status,
    });
  } catch {
    return err(500, "server_error", "对账失败状态写入异常");
  }
}

export async function GET(): Promise<Response> {
  return Response.json(await inventory.getLatestReconcileReport());
}

export async function POST(req: Request): Promise<Response> {
  let parsed: { action?: string; run_id?: number; invalid?: boolean };
  try {
    parsed = await readAction(req);
  } catch {
    return err(400, "invalid_json", "请求体不是合法 JSON");
  }
  if (parsed.invalid) return err(400, "invalid_json", "请求体不是合法 JSON");

  let open = await inventory.getOpenRun();
  let runId: number;
  if (parsed.action === "requeue") {
    if (!Number.isInteger(parsed.run_id) || Number(parsed.run_id) <= 0) {
      return err(422, "invalid_run_id", "run_id 必须是正整数");
    }
    const target = Number(parsed.run_id);
    if (!open || Number(open.id) !== target || open.status !== "dead_letter") {
      return err(409, "reconcile_not_dead_letter", "只有当前 dead_letter 运行可以再处理");
    }
    const ok = await inventory.requeueRun(target);
    if (!ok) return err(409, "reconcile_not_dead_letter", "该运行不在 dead_letter 状态");
    runId = target;
  } else if (parsed.action !== undefined) {
    return err(400, "unknown_action", "对账只支持 action=requeue");
  } else {
    if (open?.status === "dead_letter") {
      return err(409, "reconcile_dead_letter", "重试已耗尽并留档，请显式 requeue 再处理", {
        run_id: Number(open.id),
        attempts: Number(open.attempts),
        status: open.status,
      });
    }
    if (open) runId = Number(open.id);
    else runId = await inventory.createRun(RECONCILE_MAX_ATTEMPTS);
  }

  let cursor: string | null = open?.cursor ?? null;
  // 所有页已成功暂存但上一轮收尾失败（cursor=null 且 pages>0）时，直接重试收尾，
  // 不重新拉取任何页，因此不会重复入账也不会重复累计 pages。
  if (open && cursor === null && Number(open.pages) > 0) {
    try {
      return Response.json(await inventory.finishReconcileRun(runId));
    } catch {
      return failRun(runId, "server_error", "对账收尾写入异常，可从断点继续");
    }
  }
  const base = erpBaseUrl();
  for (;;) {
    const q = new URLSearchParams({ limit: String(RECONCILE_PAGE_SIZE) });
    if (cursor !== null) q.set("cursor", cursor);
    let res: Response;
    try {
      res = await fetch(`${base}/erp/v1/stock?${q.toString()}`, { cache: "no-store" });
    } catch {
      return failRun(runId, "erp_unreachable", "无法连接 ERP 服务");
    }
    if (!res.ok) return failRun(runId, "erp_error", "ERP 返回了异常状态");

    let page: {
      rows?: { sku: string; qty: number; version: number }[];
      next_cursor?: string | null;
    };
    try {
      page = (await res.json()) as typeof page;
    } catch {
      return failRun(runId, "erp_error", "ERP 返回的不是合法 JSON");
    }
    const rows = Array.isArray(page.rows) ? page.rows : [];
    const nextCursor =
      typeof page.next_cursor === "string" && page.next_cursor.length > 0
        ? page.next_cursor
        : null;
    let staged;
    try {
      staged = await inventory.stageReconcilePage(runId, rows, nextCursor);
    } catch {
      return failRun(runId, "server_error", "对账游标或暂存页写入异常");
    }
    if (nextCursor === null) {
      try {
        return Response.json(await inventory.finishReconcileRun(runId));
      } catch {
        return failRun(runId, "server_error", "对账收尾写入异常，可从断点继续");
      }
    }
    if (Number(staged.pages) >= RECONCILE_MAX_PAGES) {
      return failRun(runId, "reconcile_page_limit", "ERP 游标超过最大页数仍未结束");
    }
    cursor = nextCursor;
  }
}
