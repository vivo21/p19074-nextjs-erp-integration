/**
 * PostgreSQL 17.6 连接（node-postgres / pg 8）。
 * 连接参数只从环境变量读取（PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE），
 * 默认库名 stockbridge；密码不写进源码与仓库。
 */
import { Pool, type PoolClient } from "pg";

let pool: Pool | null = null;

export function dbConfig() {
  return {
    host: process.env.PGHOST ?? "127.0.0.1",
    port: Number(process.env.PGPORT ?? 5433),
    user: process.env.PGUSER ?? "postgres",
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE ?? "stockbridge",
    max: Number(process.env.PGPOOL_MAX ?? 10),
  };
}

export function getPool(): Pool {
  if (!pool) pool = new Pool(dbConfig());
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback failure, rethrow original error
    }
    throw e;
  } finally {
    client.release();
  }
}
