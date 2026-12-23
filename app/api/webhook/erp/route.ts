import { inventory } from "../../../../server/inventory";
import { WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（alt-ref，第二正确实现）。
 * 与主实现的两处路线差异（判定口径一致）：
 * - 验签走 Web Crypto subtle.verify 而非 node:crypto —— 证明协议不绑死
 *   某一家的 HMAC 实现；密钥 importKey 一次后复用。
 * - 幂等不另设集合：事件日志就是台账，logHasEvent 查 event_id 是否已有
 *   处理记录。少维护一份状态，代价是 O(n) 扫描（demo 量级可接受，
 *   生产要在 event_id 上建唯一索引）。
 * 幂等检查仍在全部 await 之后的同步段里完成——验签虽是异步，但「查日志+
 * 记日志+落库」之间无 await，并发同事件仍只有一个请求进写入分支。
 */

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^W-\d{3,6}$/;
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

  const at = new Date().toISOString();

  // 日志即台账：这个 event_id 处理过就是处理过，duplicate 优先于版本比较
  if (inventory.logHasEvent(eventId)) {
    inventory.record(eventId, typeof ev.type === "string" ? ev.type : "unknown", "duplicate", at);
    return Response.json({ status: "duplicate", applied: false, event_id: eventId });
  }

  const sku = typeof ev.sku === "string" ? ev.sku : "";

  if (ev.type === "stock_delta") {
    if (!SKU_RE.test(sku)) return err(422, "invalid_sku", "sku 必须形如 W-001");
    const delta = Number(ev.delta);
    if (!Number.isInteger(delta) || delta === 0)
      return err(422, "invalid_delta", "delta 必须是非零整数");
    inventory.applyDelta(sku, delta, at);
    inventory.record(eventId, "stock_delta", "applied", at);
    return Response.json({ status: "applied", applied: true, event_id: eventId });
  }

  if (ev.type === "stock_set") {
    if (!SKU_RE.test(sku)) return err(422, "invalid_sku", "sku 必须形如 W-001");
    const qty = Number(ev.qty);
    const version = Number(ev.version);
    if (!Number.isInteger(qty) || qty < 0)
      return err(422, "invalid_qty", "qty 必须是非负整数");
    if (!Number.isInteger(version) || version < 1)
      return err(422, "invalid_version", "version 必须是正整数");
    const outcome = inventory.applySet(sku, qty, version, at);
    inventory.record(eventId, "stock_set", outcome, at);
    return Response.json({ status: outcome, applied: outcome === "applied", event_id: eventId });
  }

  return err(422, "unknown_event_type", "未知事件类型");
}
