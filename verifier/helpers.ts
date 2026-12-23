import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { makeErpHandler } from "../erp-mock/app";
import { inventory } from "../server/inventory";
import { WEBHOOK_SECRET } from "../server/config";
import seedFile from "../data/seed_inventory.json";
import erpFile from "../data/erp_stock.json";
import { GET as inventoryGETHandler } from "../app/api/inventory/route";
import { GET as logGETHandler } from "../app/api/webhook-log/route";
import { POST as webhookHandler } from "../app/api/webhook/erp/route";
import { POST as reconcileHandler } from "../app/api/sync/reconcile/route";

export const SEED_ITEMS = seedFile.items as { sku: string; qty: number; version: number }[];
export const ERP_ROWS = erpFile.rows as { sku: string; qty: number; version: number }[];

export function resetAll(): void {
  inventory.reset();
}

/** 与 ERP 客户端一致的签名法：HMAC-SHA256 over 原始 body，前缀 sha256=。 */
export function sign(body: string, secret: string = WEBHOOK_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function deltaEvent(eventId: string, sku: string, delta: number): string {
  return JSON.stringify({ event_id: eventId, type: "stock_delta", sku, delta });
}

export function setEvent(eventId: string, sku: string, qty: number, version: number): string {
  return JSON.stringify({ event_id: eventId, type: "stock_set", sku, qty, version });
}

export function webhookPOST(rawBody: string, signature?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-erp-signature"] = signature;
  return webhookHandler(
    new Request("http://shop.local/api/webhook/erp", { method: "POST", body: rawBody, headers })
  );
}

/** 便捷：带合法签名发一份事件。 */
export function webhookSigned(rawBody: string): Promise<Response> {
  return webhookPOST(rawBody, sign(rawBody));
}

export function inventoryGET(): Promise<Response> {
  return inventoryGETHandler();
}

export function logGET(): Promise<Response> {
  return logGETHandler();
}

export function reconcilePOST(): Promise<Response> {
  return reconcileHandler();
}

/** 进程内起 mock ERP（随机端口），并把 ERP_BASE_URL 指过去。 */
export async function startErp(): Promise<{ base: string; close: () => Promise<void> }> {
  const srv = http.createServer(makeErpHandler());
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  process.env.ERP_BASE_URL = base;
  return { base, close: () => new Promise((r) => srv.close(() => r())) };
}

export async function jsonOf<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}
