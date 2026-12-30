import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { makeErpHandler } from "../erp-mock/app.mjs";
import { inventory } from "../server/inventory";
import { WEBHOOK_SECRET } from "../server/config";
import { buildSeed } from "../scripts/dataset.mjs";
import { getPool, closePool } from "../server/db";
import { GET as inventoryGETHandler } from "../app/api/inventory/route";
import { GET as logGETHandler } from "../app/api/webhook-log/route";
import { POST as webhookHandler } from "../app/api/webhook/erp/route";
import { POST as reconcileHandler } from "../app/api/sync/reconcile/route";

export const SEED = buildSeed();
export const SEED_ITEMS = SEED.inventory as {
  sku: string;
  supplier_id: string;
  qty: number;
  version: number;
  updated_at: string;
}[];
export const ERP_ROWS = SEED.erpRows as {
  sku: string;
  supplier_id: string;
  qty: number;
  version: number;
}[];
export const HISTORY_LEDGER = SEED.ledger as {
  event_id: string;
  type: string;
  sku: string;
  outcome: string;
  payload: unknown;
  at: string;
}[];

/** 真实的 PostgreSQL 连接池（stockbridge），供 db 实测用例直接跑 SQL。 */
export const pool = getPool();
export const closeDb = closePool;

export async function resetAll(): Promise<void> {
  await inventory.reset();
}

/** 当前 Unix 秒（可加偏移），用于构造窗口内/外的时间戳。 */
export function nowSeconds(offsetSeconds = 0): string {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}

/**
 * 与 ERP 客户端一致的签名法：签名原文是 `${timestamp}.${原始 body}`，
 * HMAC-SHA256 后加 `sha256=` 前缀。timestamp 默认取当前 Unix 秒。
 */
export function sign(
  body: string,
  secret: string = WEBHOOK_SECRET,
  timestamp: string = nowSeconds()
): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function deltaEvent(eventId: string, sku: string, delta: number): string {
  return JSON.stringify({ event_id: eventId, type: "stock_delta", sku, delta });
}

export function setEvent(eventId: string, sku: string, qty: number, version: number): string {
  return JSON.stringify({ event_id: eventId, type: "stock_set", sku, qty, version });
}

export function webhookPOST(
  rawBody: string,
  signature?: string,
  timestamp?: string
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-erp-signature"] = signature;
  if (timestamp !== undefined) headers["x-erp-timestamp"] = timestamp;
  return webhookHandler(
    new Request("http://shop.local/api/webhook/erp", { method: "POST", body: rawBody, headers })
  );
}

/** 便捷：带合法签名与当前时间戳发一份事件。 */
export function webhookSigned(rawBody: string): Promise<Response> {
  const timestamp = nowSeconds();
  return webhookPOST(rawBody, sign(rawBody, WEBHOOK_SECRET, timestamp), timestamp);
}

export function inventoryGET(): Promise<Response> {
  return inventoryGETHandler();
}

export function logGET(): Promise<Response> {
  return logGETHandler();
}

export function reconcilePOST(body?: unknown): Promise<Response> {
  const init: RequestInit =
    body === undefined
      ? { method: "POST" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  return reconcileHandler(new Request("http://shop.local/api/sync/reconcile", init));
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
