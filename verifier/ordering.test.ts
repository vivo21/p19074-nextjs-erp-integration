import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb, inventoryGET, jsonOf, resetAll, setEvent, webhookSigned } from "./helpers";

afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetAll();
});

async function rowOf(sku: string) {
  const body = await jsonOf(await inventoryGET());
  return body.items.find((r: any) => r.sku === sku);
}

describe("快照版本乱序（拦库存回退）", () => {
  it("t1 旧版本快照 → stale，库存不动（SKU-0001 当前 v8，推 v3）", async () => {
    const res = await webhookSigned(setEvent("evt-t1", "SKU-0001", 7, 3));
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.status).toBe("stale");
    expect(body.applied).toBe(false);
    const row = await rowOf("SKU-0001");
    expect(row.qty).toBe(29);
    expect(row.version).toBe(8);
  });

  it("t2 更新版本快照 → applied", async () => {
    const body = await jsonOf(await webhookSigned(setEvent("evt-t2", "SKU-0001", 55, 9)));
    expect(body.status).toBe("applied");
    expect((await rowOf("SKU-0001")).version).toBe(9);
  });

  it("t3 同版本快照（重传）→ stale，不改库存", async () => {
    const body = await jsonOf(await webhookSigned(setEvent("evt-t3", "SKU-0001", 111, 8)));
    expect(body.status).toBe("stale");
    const row = await rowOf("SKU-0001");
    expect(row.qty).toBe(29);
    expect(row.version).toBe(8);
  });

  it("t4 乱序到达（先 v9 后 v7）：终态保持 v9", async () => {
    await webhookSigned(setEvent("evt-t4a", "SKU-0001", 500, 9));
    await webhookSigned(setEvent("evt-t4b", "SKU-0001", 1, 7));
    const row = await rowOf("SKU-0001");
    expect(row.qty).toBe(500);
    expect(row.version).toBe(9);
  });
});
