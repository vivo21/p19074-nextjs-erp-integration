import { beforeEach, describe, expect, it } from "vitest";
import { deltaEvent, inventoryGET, jsonOf, logGET, resetAll, setEvent, webhookSigned } from "./helpers";

beforeEach(() => resetAll());

async function stockOf(sku: string) {
  const body = await jsonOf(await inventoryGET());
  return body.items.find((r: any) => r.sku === sku);
}

describe("既有功能回归", () => {
  it("r1 种子数据与公式一致：W-001=29/8、W-059=82/9、W-075=13/4", async () => {
    expect({ ...(await stockOf("W-001")) , updated_at: undefined }).toMatchObject({ sku: "W-001", qty: 29, version: 8 });
    expect({ ...(await stockOf("W-059")), updated_at: undefined }).toMatchObject({ sku: "W-059", qty: 82, version: 9 });
    expect({ ...(await stockOf("W-075")), updated_at: undefined }).toMatchObject({ sku: "W-075", qty: 13, version: 4 });
  });

  it("r2 stock_delta 生效：W-001 +5 → 34，版本 +1", async () => {
    const res = await webhookSigned(deltaEvent("evt-r2", "W-001", 5));
    expect(res.status).toBe(200);
    const row = await stockOf("W-001");
    expect(row.qty).toBe(34);
    expect(row.version).toBe(9);
  });

  it("r3 stock_set 更新版本生效：W-001 v12 → qty/版本都落", async () => {
    const res = await webhookSigned(setEvent("evt-r3", "W-001", 100, 12));
    expect(res.status).toBe(200);
    const row = await stockOf("W-001");
    expect(row.qty).toBe(100);
    expect(row.version).toBe(12);
  });

  it("r4 事件只动目标 sku：改 W-005 不影响 W-003", async () => {
    const before = await stockOf("W-003");
    await webhookSigned(deltaEvent("evt-r4", "W-005", -4));
    const after = await stockOf("W-003");
    expect(after).toEqual(before);
  });

  it("r5 日志顺序：最新在前", async () => {
    await webhookSigned(deltaEvent("evt-r5a", "W-001", 1));
    await webhookSigned(deltaEvent("evt-r5b", "W-001", 2));
    const events = (await jsonOf(await logGET())).events;
    expect(events[0].event_id).toBe("evt-r5b");
    expect(events[1].event_id).toBe("evt-r5a");
  });
});
