import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeDb,
  deltaEvent,
  inventoryGET,
  jsonOf,
  nowSeconds,
  pool,
  resetAll,
  setEvent,
  sign,
  webhookPOST,
  webhookSigned,
} from "./helpers";

afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetAll();
});

async function qtyOf(sku: string): Promise<number> {
  const body = await jsonOf(await inventoryGET());
  return body.items.find((r: any) => r.sku === sku).qty;
}

describe("HMAC 签名与 5 分钟时间窗（拦伪造与过期重放）", () => {
  it("s1 合法签名与当前时间戳被接受", async () => {
    const raw = deltaEvent("evt-s1", "SKU-0001", 3);
    const res = await webhookSigned(raw);
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
  });

  it("s2 错误密钥签名 → 401 invalid_signature，库存不变", async () => {
    const raw = deltaEvent("evt-s2", "SKU-0001", 9);
    const ts = nowSeconds();
    const res = await webhookPOST(raw, sign(raw, "whsec_wrong_secret", ts), ts);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_signature");
    expect(await qtyOf("SKU-0001")).toBe(29);
  });

  it("s3 签名后偷改 body（qty 变化）→ 401，库存不变", async () => {
    const original = setEvent("evt-s3", "SKU-0005", 40, 30);
    const ts = nowSeconds();
    const signature = sign(original, undefined, ts);
    const tampered = setEvent("evt-s3", "SKU-0005", 999, 30);
    const res = await webhookPOST(tampered, signature, ts);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_signature");
    // SKU-0005 种子 qty 36（(5×4391) mod 97 + 3），不能被篡改事件改成 999
    expect(await qtyOf("SKU-0005")).toBe(36);
  });

  it("s4 签名格式伪造（换前缀 / 截断）→ 401", async () => {
    const raw = deltaEvent("evt-s4", "SKU-0001", 2);
    const ts = nowSeconds();
    const good = sign(raw, undefined, ts);
    const resA = await webhookPOST(raw, `v1=${good.slice(7)}`, ts);
    expect(resA.status).toBe(401);
    expect((await jsonOf(resA)).error.code).toBe("invalid_signature");

    const resB = await webhookPOST(raw, good.slice(0, 24), ts);
    expect(resB.status).toBe(401);
    expect((await jsonOf(resB)).error.code).toBe("invalid_signature");
  });

  it("s5 验签在幂等之前：签名失败不留台账副作用，之后正确签名可正常入账", async () => {
    const raw = deltaEvent("evt-s5", "SKU-0001", 4);
    const badTs = nowSeconds();
    await webhookPOST(raw, sign(raw, "whsec_wrong_secret", badTs), badTs);
    // 之后用正确签名重发同一 event_id：必须能正常入账（失败的尝试不得占用幂等位）
    const res = await webhookSigned(raw);
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
  });

  it("s6 窗口内过去 60 秒仍接受", async () => {
    const raw = deltaEvent("evt-s6", "SKU-0001", 5);
    const ts = nowSeconds(-60);
    const res = await webhookPOST(raw, sign(raw, undefined, ts), ts);
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
    expect(await qtyOf("SKU-0001")).toBe(34);
  });

  it("s7 窗口内未来 60 秒仍接受", async () => {
    const raw = deltaEvent("evt-s7", "SKU-0001", 6);
    const ts = nowSeconds(60);
    const res = await webhookPOST(raw, sign(raw, undefined, ts), ts);
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
    expect(await qtyOf("SKU-0001")).toBe(35);
  });

  it("s8 过去 301 秒（窗口外，签名本身正确）→ 401 timestamp_out_of_window，库存不变", async () => {
    const raw = deltaEvent("evt-s8", "SKU-0001", 7);
    const ts = nowSeconds(-301);
    const res = await webhookPOST(raw, sign(raw, undefined, ts), ts);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("timestamp_out_of_window");
    expect(await qtyOf("SKU-0001")).toBe(29);
    const events = await pool.query(
      "SELECT count(*)::int AS n FROM ledger WHERE event_id = 'evt-s8'"
    );
    expect(events.rows[0].n).toBe(0);
  });

  it("s9 未来 301 秒（窗口外，签名本身正确）→ 401 timestamp_out_of_window，库存不变", async () => {
    const raw = deltaEvent("evt-s9", "SKU-0001", 8);
    const ts = nowSeconds(301);
    const res = await webhookPOST(raw, sign(raw, undefined, ts), ts);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("timestamp_out_of_window");
    expect(await qtyOf("SKU-0001")).toBe(29);
  });

  it("s10 缺 X-ERP-Timestamp → 401 missing_timestamp，库存不变", async () => {
    const raw = deltaEvent("evt-s10", "SKU-0001", 9);
    const res = await webhookPOST(raw, sign(raw));
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("missing_timestamp");
    expect(await qtyOf("SKU-0001")).toBe(29);
  });

  it("s11 非整数 X-ERP-Timestamp → 401 invalid_timestamp", async () => {
    const raw = deltaEvent("evt-s11", "SKU-0001", 9);
    const ts = "not-a-unix-second";
    const res = await webhookPOST(raw, sign(raw, undefined, ts), ts);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_timestamp");
    expect(await qtyOf("SKU-0001")).toBe(29);
  });

  it("s12 篡改时间戳但沿用原签名 → 401 invalid_signature（时间戳参与 HMAC 原文）", async () => {
    const raw = deltaEvent("evt-s12", "SKU-0001", 9);
    const originalTs = nowSeconds();
    const changedTs = String(Number(originalTs) + 1);
    const res = await webhookPOST(raw, sign(raw, undefined, originalTs), changedTs);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_signature");
    expect(await qtyOf("SKU-0001")).toBe(29);
  });
});
