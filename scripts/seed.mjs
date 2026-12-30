// 确定性灌数：node scripts/seed.mjs [--reset]
// 连接参数只从环境变量读取：PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE（默认库 stockbridge）。
// 需要先执行迁移：psql -f migrations/001_sync.sql
// SEED=20261223：3 个供应商、1,200 个在库 SKU、6 行台账（8 条历史事件尝试，
// 其中 2 条重复被唯一台账吞掉、2 条乱序旧版本记为 stale）、1,800 条 ERP 远端库存。
import pg from "pg";
import { buildSeed, SEED } from "./dataset.mjs";

const { Client } = pg;
const args = new Set(process.argv.slice(2));

export function seedClientConfig() {
  return {
    host: process.env.PGHOST ?? "127.0.0.1",
    port: Number(process.env.PGPORT ?? 5433),
    user: process.env.PGUSER ?? "postgres",
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE ?? "stockbridge",
  };
}

async function main() {
  const seed = buildSeed();
  const client = new Client(seedClientConfig());
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO suppliers (id, name, region) SELECT * FROM unnest($1::text[], $2::text[], $3::text[]) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, region = EXCLUDED.region",
      [seed.suppliers.map((s) => s.id), seed.suppliers.map((s) => s.name), seed.suppliers.map((s) => s.region)]
    );
    await client.query(
      "INSERT INTO inventory (sku, supplier_id, qty, version, updated_at) SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::timestamptz[]) ON CONFLICT (sku) DO UPDATE SET supplier_id = EXCLUDED.supplier_id, qty = EXCLUDED.qty, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at",
      [
        seed.inventory.map((r) => r.sku),
        seed.inventory.map((r) => r.supplier_id),
        seed.inventory.map((r) => r.qty),
        seed.inventory.map((r) => r.version),
        seed.inventory.map((r) => r.updated_at),
      ]
    );
    await client.query(
      "INSERT INTO ledger (event_id, type, sku, outcome, payload, at) SELECT * FROM unnest($1::varchar[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::timestamptz[]) ON CONFLICT (event_id) DO NOTHING",
      [
        seed.ledger.map((r) => r.event_id),
        seed.ledger.map((r) => r.type),
        seed.ledger.map((r) => r.sku),
        seed.ledger.map((r) => r.outcome),
        seed.ledger.map((r) => JSON.stringify(r.payload)),
        seed.ledger.map((r) => r.at),
      ]
    );
    if (args.has("--reset")) {
      // 清掉测试期间产生的额外事件/库存之外的对账运行记录（在重灌种子前执行更干净）
      await client.query("TRUNCATE reconcile_items, reconcile_runs RESTART IDENTITY CASCADE");
      await client.query("DELETE FROM ledger WHERE NOT (event_id = ANY($1::varchar[]))", [
        seed.ledger.map((r) => r.event_id),
      ]);
      await client.query("DELETE FROM inventory WHERE NOT (sku = ANY($1::text[]))", [
        seed.inventory.map((r) => r.sku),
      ]);
    }
    const counts = await client.query(
      `SELECT (SELECT count(*)::int FROM suppliers) AS suppliers,
              (SELECT count(*)::int FROM inventory) AS inventory,
              (SELECT count(*)::int FROM ledger) AS ledger,
              (SELECT count(*)::int FROM ledger WHERE outcome = 'stale') AS stale_rows`
    );
    await client.query("COMMIT");
    const c = counts.rows[0];
    console.log(`seed=${SEED}`);
    console.log(
      `suppliers=${c.suppliers} inventory=${c.inventory} ledger=${c.ledger} stale_rows=${c.stale_rows}`
    );
    console.log(
      `history_attempts=${seed.stats.history_attempts} duplicate_attempts=${seed.stats.history_duplicate_attempts} erp_rows=${seed.stats.erp_rows} erp_pages_600=${seed.stats.erp_pages_600}`
    );
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error("[seed] failed:", e.message);
  process.exit(1);
});
