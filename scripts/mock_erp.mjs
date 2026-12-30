// 独立启动 mock ERP：node scripts/mock_erp.mjs --port 4010
// 1,800 条远端库存、游标分页（limit 默认 600，最大 1,000），全程离线。
import { createServer } from "node:http";
import { makeErpHandler } from "../erp-mock/app.mjs";

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const positional = process.argv.slice(2).find((a) => /^\d+$/.test(a));
const port = Number(
  argValue("--port") ?? positional ?? process.env.ERP_MOCK_PORT ?? 4010
);

createServer(makeErpHandler()).listen(port, "127.0.0.1", () => {
  console.log(`erp-mock listening on http://127.0.0.1:${port} (rows=1800, seed=20261223)`);
});
