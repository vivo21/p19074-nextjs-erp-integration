import { createHmac, timingSafeEqual } from "node:crypto";
import { inventory } from "../../../../server/inventory";
import { WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（参考解，PostgreSQL 持久化）。
 * 三道闸门按顺序：
 * 1) 对原始 body 重算 HMAC-SHA256（sha256= 前缀是协议标注，比较时剥掉），
 *    用 timingSafeEqual 防按首字节差异计时侧漏；格式不符直接拒。
 * 2) event_id 幂等：ledger.event_id 唯一索引 + 事务内 INSERT ... ON CONFLICT DO NOTHING，
 *    串行与并发重放都只有一个事务拿到幂等位（多进程同样成立）。
 * 3) stock_set 走条件 upsert：version <= 当前版本判 stale，只记台账不动库存。
 * 验签在幂等之前——验签失败的尝试不得占用 event_id 的幂等位。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^SKU-\d{4,6}$/;
const SIG_RE = /^sha256=[0-9a-f]{64}$/;
const SIG_PREFIX = "sha256=";

/** 返回 null 表示签名合法，否则返回错误码（401 族）。 */
function checkSignature(raw: string, sig: string | null): string | null {
  if (!sig) return "missing_signature";
  if (!SIG_RE.test(sig)) return "invalid_signature";
  const expected = createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sig.slice(SIG_PREFIX.length), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return "invalid_signature";
  return null;
}

export async function POST(req: Request) {
  const raw = await req.text();

  const sigErr = checkSignature(raw, req.headers.get("x-erp-signature"));
  if (sigErr)
    return err(401, sigErr, sigErr === "missing_signature" ? "缺少 X-ERP-Signature 头" : "签名校验失败");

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
    const outcome = await inventory.ingestDelta(eventId, sku, delta, at);
    if (outcome === "duplicate")
      return Response.json({ status: "duplicate", applied: false, event_id: eventId });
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
    const outcome = await inventory.ingestSet(eventId, sku, qty, version, at);
    if (outcome === "duplicate")
      return Response.json({ status: "duplicate", applied: false, event_id: eventId });
    return Response.json({
      status: outcome,
      applied: outcome === "applied",
      event_id: eventId,
    });
  }

  return err(422, "unknown_event_type", "未知事件类型");
}
