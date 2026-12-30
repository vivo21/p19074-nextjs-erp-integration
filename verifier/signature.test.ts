import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeDb,
  deltaEvent,
  inventoryGET,
  jsonOf,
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

describe("HMAC 签名（拦伪造推送）", () => {
  it("s1 合法签名被接受", async () => {
    const raw = deltaEvent("evt-s1", "SKU-0001", 3);
    const res = await webhookPOST(raw, sign(raw));
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
  });

  it("s2 错误密钥签名 → 401 invalid_signature，库存不变", async () => {
    const raw = deltaEvent("evt-s2", "SKU-0001", 9);
    const res = await webhookPOST(raw, sign(raw, "whsec_wrong_secret"));
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_signature");
    const body = await jsonOf(await inventoryGET());
    expect(body.items.find((r: any) => r.sku === "SKU-0001").qty).toBe(29);
  });

  it("s3 签名后偷改 body（qty 变化）→ 401，库存不变", async () => {
    const original = setEvent("evt-s3", "SKU-0005", 40, 30);
    const signature = sign(original);
    const tampered = setEvent("evt-s3", "SKU-0005", 999, 30);
    const res = await webhookPOST(tampered, signature);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("invalid_signature");
    const body = await jsonOf(await inventoryGET());
    // SKU-0005 种子 qty 36（(5×4391) mod 97 + 3），不能被篡改事件改成 999
    expect(body.items.find((r: any) => r.sku === "SKU-0005").qty).toBe(36);
  });

  it("s4 签名格式伪造（换前缀 / 截断）→ 401", async () => {
    const raw = deltaEvent("evt-s4", "SKU-0001", 2);
    const good = sign(raw);
    const resA = await webhookPOST(raw, `v1=${good.slice(7)}`);
    expect(resA.status).toBe(401);
    expect((await jsonOf(resA)).error.code).toBe("invalid_signature");

    const resB = await webhookPOST(raw, good.slice(0, 24));
    expect(resB.status).toBe(401);
    expect((await jsonOf(resB)).error.code).toBe("invalid_signature");
  });

  it("s5 验签在幂等之前：签名失败不留台账副作用，之后正确签名可正常入账", async () => {
    const raw = deltaEvent("evt-s5", "SKU-0001", 4);
    await webhookPOST(raw, sign(raw, "whsec_wrong_secret"));
    // 之后用正确签名重发同一 event_id：必须能正常入账（失败的尝试不得占用幂等位）
    const res = await webhookSigned(raw);
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).applied).toBe(true);
  });
});
