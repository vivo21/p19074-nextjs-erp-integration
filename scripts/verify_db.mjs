// 数据库实测脚本（买家 #6172 点名的四项 + #6484 的断点/死信/差异表）：
//   node scripts/verify_db.mjs [--base http://127.0.0.1:3120]
// 前置：先迁移，再 `npm ci`，再 `node scripts/seed.mjs --reset`，Next 服务已启动（solution-ref / alt-ref）。
// 连接参数只读 PG* 环境变量；不打印口令。输出为原始可复现实验记录。
import pg from "pg";
import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { buildSeed } from "./dataset.mjs";

const require = createRequire(import.meta.url);
const pgVersion = require("pg/package.json").version;

const { Client } = pg;
const baseArgIdx = process.argv.indexOf("--base");
const BASE = baseArgIdx >= 0 ? process.argv[baseArgIdx + 1] : "http://127.0.0.1:3120";
const SECRET = process.env.ERP_WEBHOOK_SECRET ?? "whsec_synthetic_20261223_7a1e";

function sign(raw, timestamp) {
  return "sha256=" + createHmac("sha256", SECRET).update(`${timestamp}.${raw}`).digest("hex");
}

async function post(path, raw) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-erp-signature": sign(raw, timestamp),
      "x-erp-timestamp": timestamp,
    },
    body: raw,
  });
  const text = await res.text();
  return { status: res.status, body: text };
}

const client = new Client({
  host: process.env.PGHOST ?? "127.0.0.1",
  port: Number(process.env.PGPORT ?? 5433),
  user: process.env.PGUSER ?? "postgres",
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE ?? "stockbridge",
});

const line = (s) => console.log(s);
const row = async (sql, params = []) => (await client.query(sql, params)).rows;

async function main() {
  await client.connect();
  line("=== environment ===");
  line(`node=${process.version} pg=${pgVersion}`);
  line(`base=${BASE}`);
  const ver = await row("SELECT version() AS v, current_database() AS db, current_user AS u");
  line(`server=${ver[0].v}`);
  line(`database=${ver[0].db} user=${ver[0].u}`);

  line("\n=== baseline counts (after seed --reset) ===");
  line(JSON.stringify((await row(
    "SELECT (SELECT count(*)::int FROM suppliers) AS suppliers, (SELECT count(*)::int FROM inventory) AS inventory, (SELECT count(*)::int FROM ledger) AS ledger, (SELECT count(*)::int FROM ledger WHERE outcome='stale') AS stale"
  ))[0]));

  line("\n=== 1) serial duplicate event: two POSTs same event_id ===");
  const serial = JSON.stringify({ event_id: "evt-verify-serial", type: "stock_delta", sku: "SKU-0014", delta: 7 });
  const s1 = await post("/api/webhook/erp", serial);
  const s2 = await post("/api/webhook/erp", serial);
  line(`POST#1 status=${s1.status} body=${s1.body}`);
  line(`POST#2 status=${s2.status} body=${s2.body}`);
  line(`ledger_rows(event_id=evt-verify-serial)=${JSON.stringify((await row("SELECT count(*)::int AS n FROM ledger WHERE event_id=$1", ["evt-verify-serial"]))[0].n)}`);
  line(`inventory(SKU-0014)=${JSON.stringify((await row("SELECT sku, qty, version FROM inventory WHERE sku='SKU-0014'"))[0])} (seed 76/v9；期望 83/v10)`);

  line("\n=== 2) concurrent duplicate event: 5 parallel POSTs same event_id ===");
  const conc = JSON.stringify({ event_id: "evt-verify-concurrent", type: "stock_delta", sku: "SKU-0015", delta: 9 });
  const results = await Promise.all([0, 1, 2, 3, 4].map(() => post("/api/webhook/erp", conc)));
  for (let i = 0; i < results.length; i++) line(`POST#${i + 1} status=${results[i].status} body=${results[i].body}`);
  line(`ledger_rows(event_id=evt-verify-concurrent)=${JSON.stringify((await row("SELECT count(*)::int AS n FROM ledger WHERE event_id=$1", ["evt-verify-concurrent"]))[0].n)}`);
  line(`inventory(SKU-0015)=${JSON.stringify((await row("SELECT sku, qty, version FROM inventory WHERE sku='SKU-0015'"))[0])} (seed 5/v7；期望 14/v8)`);

  line("\n=== 3) same version not double-posted ===");
  const set1 = JSON.stringify({ event_id: "evt-verify-set", type: "stock_set", sku: "SKU-0016", qty: 321, version: 12 });
  const set2 = JSON.stringify({ event_id: "evt-verify-set2", type: "stock_set", sku: "SKU-0016", qty: 999, version: 12 });
  const p1 = await post("/api/webhook/erp", set1);
  const p2 = await post("/api/webhook/erp", set1);
  const p3 = await post("/api/webhook/erp", set2);
  line(`applied_event status=${p1.status} body=${p1.body}`);
  line(`replay_same_event_id status=${p2.status} body=${p2.body}`);
  line(`same_version_new_event_id status=${p3.status} body=${p3.body}`);
  line(`inventory(SKU-0016)=${JSON.stringify((await row("SELECT sku, qty, version FROM inventory WHERE sku='SKU-0016'"))[0])} (期望 321/v12，未被 999 覆盖)`);
  line(`ledger(evt-verify-set)=${JSON.stringify(await row("SELECT event_id, outcome FROM ledger WHERE event_id='evt-verify-set'"))}`);
  line(`ledger_rows(evt-verify-set)=${JSON.stringify((await row("SELECT count(*)::int AS n FROM ledger WHERE event_id='evt-verify-set'"))[0].n)}`);
  line(`ledger(evt-verify-set2)=${JSON.stringify(await row("SELECT event_id, outcome FROM ledger WHERE event_id='evt-verify-set2'"))}`);

  line("\n=== 4) full reconciliation: diff must be zero ===");
  const rec = await fetch(BASE + "/api/sync/reconcile", { method: "POST" });
  line(`POST /api/sync/reconcile status=${rec.status} body=${await rec.text()}`);
  const erp = buildSeed().erpRows;
  const skus = erp.map((r) => r.sku);
  const qtys = erp.map((r) => r.qty);
  const vers = erp.map((r) => r.version);
  const diff = await row(
    `SELECT count(*)::int AS n FROM unnest($1::text[], $2::int[], $3::int[]) AS e(sku, qty, version) LEFT JOIN inventory i USING (sku) WHERE i.sku IS NULL OR i.qty <> e.qty OR i.version <> e.version`,
    [skus, qtys, vers]
  );
  const localOnly = await row(
    `SELECT count(*)::int AS n FROM inventory i LEFT JOIN unnest($1::text[]) AS e(sku) USING (sku) WHERE e.sku IS NULL`,
    [skus]
  );
  line(`inventory_count=${JSON.stringify((await row("SELECT count(*)::int AS n FROM inventory"))[0].n)}`);
  line(`sql_diff_rows(erp_1800_vs_inventory)=${diff[0].n}`);
  line(`sql_local_only_rows=${localOnly[0].n}`);
  line(`sample(SKU-0001)=${JSON.stringify((await row("SELECT sku, qty, version FROM inventory WHERE sku='SKU-0001'"))[0])} (ERP 10/v23)`);
  line(`sample(SKU-1800)=${JSON.stringify((await row("SELECT sku, qty, version FROM inventory WHERE sku='SKU-1800'"))[0])} (ERP 16/v30)`);
  line(`ledger_total=${JSON.stringify((await row("SELECT count(*)::int AS n FROM ledger"))[0].n)} (对账不伪造事件台账)`);

  const tag = randomUUID();
  line(`\nverify_run=${tag}`);
  await client.end();
}

main().catch((e) => {
  console.error("[verify_db] failed:", e.message);
  process.exit(1);
});
