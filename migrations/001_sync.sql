-- 001_sync.sql — stockbridge 初始库结构（PostgreSQL 17.6）
-- 契约：库存真相 = inventory；事件台账 = ledger（event_id 全局唯一，一行代表一个事件）；
-- 对账运行记录 = reconcile_runs / reconcile_items（断点与差异报告）。
-- 可重复执行（IF NOT EXISTS / IF EXISTS），迁移只建结构，不灌数据。
BEGIN;

CREATE TABLE IF NOT EXISTS suppliers (
  id text PRIMARY KEY,
  name text NOT NULL,
  region text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory (
  sku text PRIMARY KEY,
  supplier_id text NOT NULL REFERENCES suppliers(id),
  qty integer NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 事件账本：同一 event_id 只能有一行（串行与并发重复事件都靠这条唯一索引兜底）。
CREATE TABLE IF NOT EXISTS ledger (
  seq bigserial PRIMARY KEY,
  event_id varchar(64) NOT NULL,
  type text NOT NULL CHECK (type IN ('stock_delta', 'stock_set')),
  sku text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'stale')),
  payload jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_event_id_uidx ON ledger (event_id);

-- 对账运行：status=running 时 cursor 保存已拉取到的游标，失败后下一次可断点续跑。
CREATE TABLE IF NOT EXISTS reconcile_runs (
  id bigserial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  pages integer NOT NULL DEFAULT 0,
  rows integer NOT NULL DEFAULT 0,
  applied integer NOT NULL DEFAULT 0,
  skipped_stale integer NOT NULL DEFAULT 0,
  diff_count integer,
  missing jsonb NOT NULL DEFAULT '[]'::jsonb,
  cursor text,
  last_error text
);

-- 对账明细：每轮逐 SKU 的差异报告（match / qty / version / missing）。
CREATE TABLE IF NOT EXISTS reconcile_items (
  run_id bigint NOT NULL REFERENCES reconcile_runs(id) ON DELETE CASCADE,
  sku text NOT NULL,
  erp_qty integer NOT NULL,
  erp_version integer NOT NULL,
  local_qty integer,
  local_version integer,
  diff_kind text NOT NULL CHECK (diff_kind IN ('match', 'qty', 'version', 'missing')),
  PRIMARY KEY (run_id, sku)
);

COMMIT;
