import { createHmac, timingSafeEqual } from "node:crypto";
import { inventory } from "../../../../server/inventory";
import { WEBHOOK_MAX_SKEW_SECONDS, WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（参考解，PostgreSQL 持久化）。
 * 四道闸门按顺序：
 * 1) X-ERP-Timestamp 是 Unix 秒；X-ERP-Signature 对 `${timestamp}.${rawBody}`
 *    重算 HMAC-SHA256 并用 timingSafeEqual 比较，时间戳参与签名原文；
 * 2) 与服务器当前时间相差超过 300 秒拒绝（窗口内重放靠 event_id 幂等吞掉）；
 * 3) event_id 幂等：ledger.event_id 唯一索引 + 事务内 INSERT ... ON CONFLICT DO NOTHING，
 *    串行与并发重放都只有一个事务拿到幂等位（多进程同样成立）；
 * 4) stock_set 走条件 upsert：version <= 当前版本判 stale，只记台账不动库存。
 * 验签/时间窗在幂等之前——失败尝试不得占用 event_id 的幂等位。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^SKU-\d{4,6}$/;
const SIG_RE = /^sha256=[0-9a-f]{64}$/;
const SIG_PREFIX = "sha256=";

/** 返回 null 表示请求头和签名合法，否则返回 401 族错误码。 */
function checkSignature(
  raw: string,
  sig: string | null,
  timestampHeader: string | null
): string | null {
  if (!sig) return "missing_signature";
  if (!timestampHeader) return "missing_timestamp";
  if (!/^\d+$/.test(timestampHeader)) return "invalid_timestamp";
  const timestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return "invalid_timestamp";
  if (!SIG_RE.test(sig)) return "invalid_signature";
  const expected = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestampHeader}.${raw}`)
    .digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sig.slice(SIG_PREFIX.length), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return "invalid_signature";
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > WEBHOOK_MAX_SKEW_SECONDS) return "timestamp_out_of_window";
  return null;
}

const SIG_ERROR_MESSAGES: Record<string, string> = {
  missing_signature: "缺少 X-ERP-Signature 头",
  missing_timestamp: "缺少 X-ERP-Timestamp 头",
  invalid_timestamp: "X-ERP-Timestamp 必须是正的 Unix 秒整数",
  invalid_signature: "签名校验失败",
  timestamp_out_of_window: "请求时间戳超出 5 分钟窗口",
};

export async function POST(req: Request) {
  const raw = await req.text();

  const sigErr = checkSignature(
    raw,
    req.headers.get("x-erp-signature"),
    req.headers.get("x-erp-timestamp")
  );
  if (sigErr) return err(401, sigErr, SIG_ERROR_MESSAGES[sigErr] ?? "签名校验失败");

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
