import { inventory } from "../../../../server/inventory";
import { WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（alt-ref，第二正确实现，PostgreSQL 持久化）。
 * 与参考解的两处路线差异（判定口径一致）：
 * - 验签走 Web Crypto subtle.verify 而非 node:crypto —— 证明协议不绑死
 *   某一家的 HMAC 实现；密钥 importKey 一次后复用。
 * - 版本比较走事务内 SELECT ... FOR UPDATE 行锁后比较，而不是条件 UPDATE；
 *   幂等仍由 ledger.event_id 唯一索引 + ON CONFLICT DO NOTHING 兜底。
 * 验签仍在幂等之前——失败的尝试不得占用 event_id 的幂等位。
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

async function signatureOk(raw: string, sig: string): Promise<boolean> {
  if (!sig.startsWith(SIG_PREFIX)) return false;
  const hex = sig.slice(SIG_PREFIX.length);
  if (!HEX64_RE.test(hex)) return false;
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) sigBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify("HMAC", await hmacKey(), sigBytes, new TextEncoder().encode(raw));
}

export async function POST(req: Request) {
  const raw = await req.text();

  const sig = req.headers.get("x-erp-signature");
  if (!sig) return err(401, "missing_signature", "缺少 X-ERP-Signature 头");
  let verified = false;
  try {
    verified = await signatureOk(raw, sig);
  } catch {
    verified = false;
  }
  if (!verified) return err(401, "invalid_signature", "签名校验失败");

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
