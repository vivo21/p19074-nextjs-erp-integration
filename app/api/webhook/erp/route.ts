import { inventory } from "../../../../server/inventory";
import { WEBHOOK_MAX_SKEW_SECONDS, WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（alt-ref，第二正确实现，PostgreSQL 持久化）。
 * 与参考解的路线差异（判定口径一致）：
 * - 验签走 Web Crypto subtle.verify 而非 node:crypto；签名原文仍是 `${timestamp}.${rawBody}`，
 *   时间戳头 X-ERP-Timestamp 必须存在、是正的 Unix 秒整数且与当前时间相差不超过 300 秒；
 * - 版本比较走事务内 SELECT ... FOR UPDATE 行锁后比较，而不是条件 UPDATE；
 * - 幂等仍由 ledger.event_id 唯一索引 + ON CONFLICT DO NOTHING 兜底，且验签/时间窗在幂等之前。
 */

export const dynamic = "force-dynamic";

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^SKU-\d{4,6}$/;
const SIG_PREFIX = "sha256=";
const HEX64_RE = /^[0-9a-f]{64}$/;

let hmacKeyPromise: Promise<CryptoKey> | null = null;
function hmacKey(): Promise<CryptoKey> {
  if (!hmacKeyPromise) {
    hmacKeyPromise = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
  }
  return hmacKeyPromise;
}

/** 返回 null 表示请求合法，否则返回 401 族错误码。 */
async function checkRequest(
  raw: string,
  sig: string | null,
  timestampHeader: string | null
): Promise<string | null> {
  if (!sig) return "missing_signature";
  if (!timestampHeader) return "missing_timestamp";
  if (!/^\d+$/.test(timestampHeader)) return "invalid_timestamp";
  const timestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return "invalid_timestamp";
  if (!sig.startsWith(SIG_PREFIX)) return "invalid_signature";
  const hex = sig.slice(SIG_PREFIX.length);
  if (!HEX64_RE.test(hex)) return "invalid_signature";
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) sigBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let verified = false;
  try {
    verified = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(),
      sigBytes,
      new TextEncoder().encode(`${timestampHeader}.${raw}`)
    );
  } catch {
    verified = false;
  }
  if (!verified) return "invalid_signature";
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

  const sigErr = await checkRequest(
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
    const outcome = await inventory.ingestDeltaLocked(eventId, sku, delta, at);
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
    const outcome = await inventory.ingestSetLocked(eventId, sku, qty, version, at);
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
