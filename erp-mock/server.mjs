// 独立启动 mock ERP：node erp-mock/server.mjs [port]
import { createServer } from "node:http";
import { makeErpHandler } from "./app.mjs";

const port = Number(process.argv[2] ?? process.env.ERP_MOCK_PORT ?? 3131);
createServer(makeErpHandler()).listen(port, "127.0.0.1", () => {
  console.log(`erp-mock listening on http://127.0.0.1:${port}`);
});
