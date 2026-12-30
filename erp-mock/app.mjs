// mock ERP 服务的行为层：纯 http handler，可被独立进程（scripts/mock_erp.mjs）
// 或 verifier 进程内（http.createServer）复用。
// 数据来自 scripts/dataset.mjs 的确定性公式（1,800 条远端库存，SEED=20261223）；
// 游标语义：cursor = "o<offset>"，opaque 但对本地 mock 可解。
// limit 上限 1000：客户端若想一次拉全量（>1000），会被截到 1,000 行并拿到 next_cursor，
// 不翻页的实现必然漏掉后 800 行。
import { createHmac } from "node:crypto";
import { buildSeed } from "../scripts/dataset.mjs";

const stock = buildSeed().erpRows;

export const ERP_SECRET_DEFAULT = "whsec_synthetic_20261223_7a1e";
export const ERP_MAX_LIMIT = 1000;

export function makeErpHandler(secret = ERP_SECRET_DEFAULT) {
  return async function handle(req, res) {
    const url = new URL(req.url, "http://erp.local");

    if (req.method === "GET" && url.pathname === "/erp/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, rows: stock.length }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/erp/v1/stock") {
      const limit = Math.max(
        1,
        Math.min(ERP_MAX_LIMIT, Number(url.searchParams.get("limit") ?? "600"))
      );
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

    // 演示/联调辅助：让 mock 用当前 Unix 秒和密钥给任意 JSON 签名，方便起服后 curl 回放。
    // 客户端需把 timestamp 放进 X-ERP-Timestamp，并原样发送 body；签名为 HMAC(`${timestamp}.${body}`)。
    if (req.method === "POST" && url.pathname === "/erp/v1/sign") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const sig = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ timestamp, signature: `sha256=${sig}` }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "mock ERP 无此路由" } }));
  };
}
