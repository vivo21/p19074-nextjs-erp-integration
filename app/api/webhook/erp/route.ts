import { inventory } from "../../../../server/inventory";

/**
 * ERP webhook 接收（初始 workspace，PostgreSQL 持久化）。
 * 联调缺陷：
 * D1 签名只检查“有没有”，不重算 HMAC —— 错签名照样进；
 * D2 没有 event_id 幂等，重复推送会重复入账；
 * D3 stock_set 不比 version，旧快照会把新库存覆盖回去。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^SKU-\d{4,6}$/;

export async function POST(req: Request) {
  const raw = await req.text();

  const sig = req.headers.get("x-erp-signature");
  if (!sig) return err(401, "missing_signature", "缺少 X-ERP-Signature 头");

  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return err(422, "invalid_json", "请求体不是合法 JSON");
  }

  const eventId =
    typeof ev.event_id === "string" && ev.event_id.length >= 1 && ev.event_id.length <= 64
      ? ev.event_id
      : null;
  if (!eventId) return err(422, "invalid_event_id", "event_id 必须是 1..64 个字符");

  const sku = typeof ev.sku === "string" ? ev.sku : "";
  const at = new Date().toISOString();

  if (ev.type === "stock_delta") {
    if (!SKU_RE.test(sku)) return err(422, "invalid_sku", "sku 必须形如 SKU-0001");
    const delta = Number(ev.delta);
    if (!Number.isInteger(delta) || delta === 0)
      return err(422, "invalid_delta", "delta 必须是非零整数");
    await inventory.applyDelta(sku, delta, at);
    await inventory.record(eventId, "stock_delta", sku, "applied", at, { sku, delta });
    return Response.json({ status: "applied", applied: true, event_id: eventId });
  }

  if (ev.type === "stock_set") {
    if (!SKU_RE.test(sku)) return err(422, "invalid_sku", "sku 必须形如 SKU-0001");
    const qty = Number(ev.qty);
    const version = Number(ev.version);
    if (!Number.isInteger(qty) || qty < 0)
      return err(422, "invalid_qty", "qty 必须是非负整数");
    if (!Number.isInteger(version) || version < 1)
      return err(422, "invalid_version", "version 必须是正整数");
    await inventory.forceSet(sku, qty, version, at);
    await inventory.record(eventId, "stock_set", sku, "applied", at, { sku, qty, version });
    return Response.json({ status: "applied", applied: true, event_id: eventId });
  }

  return err(422, "unknown_event_type", "未知事件类型");
}
