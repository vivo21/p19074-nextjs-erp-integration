import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeDb,
  deltaEvent,
  inventoryGET,
  jsonOf,
  logGET,
  resetAll,
  setEvent,
  webhookSigned,
} from "./helpers";

afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetAll();
});

async function stockOf(sku: string) {
  const body = await jsonOf(await inventoryGET());
  return body.items.find((r: any) => r.sku === sku);
}

describe("既有功能回归（PostgreSQL）", () => {
  it("r1 种子数据与公式一致：SKU-0001=29/v8、SKU-0059=82/v9、SKU-1200=66/v4", async () => {
    expect({ ...(await stockOf("SKU-0001")), updated_at: undefined }).toMatchObject({
      sku: "SKU-0001",
      qty: 29,
      version: 8,
    });
    expect({ ...(await stockOf("SKU-0059")), updated_at: undefined }).toMatchObject({
      sku: "SKU-0059",
      qty: 82,
      version: 9,
    });
    expect({ ...(await stockOf("SKU-1200")), updated_at: undefined }).toMatchObject({
      sku: "SKU-1200",
      qty: 66,
      version: 4,
    });
  });

  it("r2 stock_delta 生效：SKU-0001 +5 → qty 34，版本 +1", async () => {
    const res = await webhookSigned(deltaEvent("evt-r2", "SKU-0001", 5));
    expect(res.status).toBe(200);
    const row = await stockOf("SKU-0001");
    expect(row.qty).toBe(34);
    expect(row.version).toBe(9);
  });

  it("r3 stock_set 更新版本生效：SKU-0001 v12 → qty/版本都落库", async () => {
    const res = await webhookSigned(setEvent("evt-r3", "SKU-0001", 100, 12));
    expect(res.status).toBe(200);
    const row = await stockOf("SKU-0001");
    expect(row.qty).toBe(100);
    expect(row.version).toBe(12);
  });

  it("r4 事件只动目标 sku：改 SKU-0005 不影响 SKU-0003", async () => {
    const before = await stockOf("SKU-0003");
    await webhookSigned(deltaEvent("evt-r4", "SKU-0005", -4));
    const after = await stockOf("SKU-0003");
    expect(after).toEqual(before);
  });

  it("r5 台账顺序：按 seq 最新在前", async () => {
    await webhookSigned(deltaEvent("evt-r5a", "SKU-0001", 1));
    await webhookSigned(deltaEvent("evt-r5b", "SKU-0001", 2));
    const events = (await jsonOf(await logGET())).events;
    expect(events[0].event_id).toBe("evt-r5b");
    expect(events[1].event_id).toBe("evt-r5a");
  });
});
