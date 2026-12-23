import { beforeEach, describe, expect, it } from "vitest";
import { deltaEvent, inventoryGET, jsonOf, logGET, resetAll, setEvent, webhookSigned } from "./helpers";

beforeEach(() => resetAll());

async function qtyOf(sku: string): Promise<number> {
  const body = await jsonOf(await inventoryGET());
  return body.items.find((r: any) => r.sku === sku).qty;
}

describe("event_id 幂等（拦重复入账）", () => {
  it("d1 同一 stock_delta 先后推两次：第二次 duplicate，库存只加一次", async () => {
    const raw = deltaEvent("evt-d1", "W-001", 10);
    const first = await webhookSigned(raw);
    expect((await jsonOf(first)).applied).toBe(true);
    const second = await webhookSigned(raw);
    const body = await jsonOf(second);
    expect(body.applied).toBe(false);
    expect(body.status).toBe("duplicate");
    expect(body.event_id).toBe("evt-d1");
    expect(await qtyOf("W-001")).toBe(39); // 29 + 10，一次
  });

  it("d2 同一事件并发三次：恰好一次 applied，库存只加一次", async () => {
    const raw = deltaEvent("evt-d2", "W-005", 6);
    const results = await Promise.all([webhookSigned(raw), webhookSigned(raw), webhookSigned(raw)]);
    const bodies = await Promise.all(results.map((r) => r.json()));
    const statuses = bodies.map((b: any) => (b.status === "applied" ? "applied" : b.status));
    expect(statuses.filter((s) => s === "applied")).toHaveLength(1);
    expect(statuses.filter((s) => s === "duplicate")).toHaveLength(2);
    expect(await qtyOf("W-005")).toBe(42); // 36 + 6，一次
  });

  it("d3 不同 event_id 是两个事实：都入账", async () => {
    await webhookSigned(deltaEvent("evt-d3a", "W-001", 4));
    await webhookSigned(deltaEvent("evt-d3b", "W-001", 4));
    expect(await qtyOf("W-001")).toBe(37); // 29 + 4 + 4
  });

  it("d4 stock_set 同 event_id 重放：duplicate 优先于版本比较，日志 outcome 依次 applied→duplicate", async () => {
    const raw = setEvent("evt-d4", "W-003", 66, 999);
    const first = await jsonOf(await webhookSigned(raw));
    expect(first.applied).toBe(true);
    const second = await jsonOf(await webhookSigned(raw));
    expect(second.status).toBe("duplicate");
    expect(second.applied).toBe(false);
    const events = (await jsonOf(await logGET())).events;
    const outcomes = events.filter((e: any) => e.event_id === "evt-d4").map((e: any) => e.outcome);
    // 日志最新在前：先 duplicate，再 applied
    expect(outcomes).toEqual(["duplicate", "applied"]);
  });
});
