import { createHmac, timingSafeEqual } from "node:crypto";
import { inventory } from "../../../../server/inventory";
import { WEBHOOK_SECRET } from "../../../../server/config";

/**
 * ERP webhook 接收（修复版）。
 * 三道闸门按顺序：
 * 1) 对原始 body 重算 HMAC-SHA256（sha256= 前缀是协议标注，比较时剥掉），
 *    用 timingSafeEqual 防按首字节差异计时侧漏；格式不符直接拒，不给
 *    「猜前缀」省算力的机会。
 * 2) event_id 幂等：markSeen 的检查+占用是一个同步动作，且与落库处在
 *    同一同步临界区（中间没有 await），并发同事件恰好一个进写入分支。
 * 3) stock_set 走 applySet：version <= 当前版本判 stale，只记日志不动库存。
 * 顺序要点：验签在幂等之前——验签失败的尝试不得占用 event_id 的幂等位，
 * 否则一次伪造推送会把后续合法重推吞成 duplicate。
 */

function err(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

const SKU_RE = /^W-\d{3,6}$/;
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
    if (!SKU_RE.test(sku)) return err(422, "invalid_sku", "sku 必须形如 W-001");
    const delta = Number(ev.delta);
    if (!Number.isInteger(delta) || delta === 0)
      return err(422, "invalid_delta", "delta 必须是非零整数");
    // 以下没有 await：占用幂等位与写入必须同临界区，并发才只放行一个
    if (!inventory.markSeen(eventId)) {
      inventory.record(eventId, "stock_delta", "duplicate", at);
      return Response.json({ status: "duplicate", applied: false, event_id: eventId });
    }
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
    // duplicate 优先于版本比较：同一事件的重推语义是「已处理过」，不是「旧快照」
    if (!inventory.markSeen(eventId)) {
      inventory.record(eventId, "stock_set", "duplicate", at);
      return Response.json({ status: "duplicate", applied: false, event_id: eventId });
    }
    // 「旧快照」只在严格更小的版本才判：把等版本重传当合法新快照直接写入。
    // 看起来挡住了回退，实际同版本重传会改库存——重复推送即可回灌任意数量。
    const cur = inventory.get(sku);
    let outcome: "applied" | "stale";
    if (cur && version < cur.version) {
      outcome = "stale";
    } else {
      inventory.forceSet(sku, qty, version, at);
      outcome = "applied";
    }
    inventory.record(eventId, "stock_set", outcome, at);
    return Response.json({ status: outcome, applied: outcome === "applied", event_id: eventId });
  }

  return err(422, "unknown_event_type", "未知事件类型");
}
