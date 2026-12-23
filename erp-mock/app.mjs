// mock ERP 服务的行为层：纯 http handler，可被独立进程（server.mjs）
// 或 verifier 进程内（http.createServer）复用。
// 数据来自 data/erp_stock.json，游标语义：cursor = "o<offset>"，opaque 但对本地 mock 可解。
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const stock = JSON.parse(readFileSync(join(here, "../data/erp_stock.json"), "utf8")).rows;

export const ERP_SECRET_DEFAULT = "whsec_synthetic_20261226_4f2c";

export function makeErpHandler(secret = ERP_SECRET_DEFAULT) {
  return async function handle(req, res) {
    const url = new URL(req.url, "http://erp.local");

    if (req.method === "GET" && url.pathname === "/erp/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, rows: stock.length }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/erp/v1/stock") {
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? "25")));
      const cursor = url.searchParams.get("cursor");
      let offset = 0;
      if (cursor !== null && cursor !== "") {
        const m = /^o(\d+)$/.exec(cursor);
        if (!m || Number(m[1]) >= stock.length) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "invalid_cursor", message: "游标无效" } }));
          return;
        }
        offset = Number(m[1]);
      }
      const rows = stock.slice(offset, offset + limit);
      const hasMore = offset + limit < stock.length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          rows,
          next_cursor: hasMore ? `o${offset + limit}` : null,
          total: stock.length,
        })
      );
      return;
    }

    // 演示/联调辅助：让 mock 用自己的密钥给任意 JSON 签名，方便起服后 curl 回放。
    if (req.method === "POST" && url.pathname === "/erp/v1/sign") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const sig = createHmac("sha256", secret).update(body).digest("hex");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ signature: `sha256=${sig}` }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "mock ERP 无此路由" } }));
  };
}
