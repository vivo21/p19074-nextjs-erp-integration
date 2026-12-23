import { beforeEach, describe, expect, it } from "vitest";
import { deltaEvent, inventoryGET, jsonOf, logGET, resetAll, sign, webhookPOST, webhookSigned } from "./helpers";

beforeEach(() => resetAll());

describe("接口契约", () => {
  it("c1 库存回显：35 行、按 sku 升序、字段齐全", async () => {
    const body = await jsonOf(await inventoryGET());
    expect(body.total).toBe(35);
    expect(body.items).toHaveLength(35);
    expect(body.items[0].sku).toBe("W-001");
    expect(Object.keys(body.items[0]).sort()).toEqual(["qty", "sku", "updated_at", "version"]);
    for (let i = 1; i < body.items.length; i++)
      expect(body.items[i - 1].sku < body.items[i].sku).toBe(true);
  });

  it("c2 缺 event_id → 422 invalid_event_id", async () => {
    const raw = JSON.stringify({ type: "stock_delta", sku: "W-001", delta: 1 });
    const res = await webhookPOST(raw, sign(raw));
    expect(res.status).toBe(422);
    expect((await jsonOf(res)).error.code).toBe("invalid_event_id");
  });

  it("c3 未知事件类型 → 422 unknown_event_type", async () => {
    const raw = JSON.stringify({ event_id: "evt-c3", type: "party_trick", sku: "W-001" });
    const res = await webhookPOST(raw, sign(raw));
    expect(res.status).toBe(422);
    expect((await jsonOf(res)).error.code).toBe("unknown_event_type");
  });

  it("c4 字段级校验：delta=0 → invalid_delta；qty=-3 → invalid_qty", async () => {
    const rawA = deltaEvent("evt-c4a", "W-001", 0);
    const resA = await webhookPOST(rawA, sign(rawA));
    expect(resA.status).toBe(422);
    expect((await jsonOf(resA)).error.code).toBe("invalid_delta");

    const rawB = JSON.stringify({ event_id: "evt-c4b", type: "stock_set", sku: "W-001", qty: -3, version: 12 });
    const resB = await webhookPOST(rawB, sign(rawB));
    expect(resB.status).toBe(422);
    expect((await jsonOf(resB)).error.code).toBe("invalid_qty");
  });

  it("c5 无签名头 → 401 missing_signature（且库存不变）", async () => {
    const raw = deltaEvent("evt-c5", "W-001", 7);
    const res = await webhookPOST(raw);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error.code).toBe("missing_signature");
    const body = await jsonOf(await inventoryGET());
    expect(body.items.find((r: any) => r.sku === "W-001").qty).toBe(29);
  });

  it("c6 事件日志：初始为空；成功事件后可见且带 event_id/type/outcome", async () => {
    expect((await jsonOf(await logGET())).events).toEqual([]);
    await webhookSigned(deltaEvent("evt-c6", "W-001", 5));
    const events = (await jsonOf(await logGET())).events;
    expect(events).toHaveLength(1);
    expect(events[0].event_id).toBe("evt-c6");
    expect(events[0].type).toBe("stock_delta");
    expect(events[0].outcome).toBeTruthy();
    expect(typeof events[0].at).toBe("string");
  });
});
