-- 001_sync.sql — stockbridge 初始库结构（PostgreSQL 17.6）
-- 契约：库存真相 = inventory；事件台账 = ledger（event_id 全局唯一，一行代表一个事件）；
-- 对账运行记录 = reconcile_runs（游标/重试/死信/再处理）；对账明细 = reconcile_items
-- （运行中是已抓取页的待判定行，完成后是逐 SKU 差异表）。
-- 可重复执行（IF NOT EXISTS / IF EXISTS / ADD COLUMN IF NOT EXISTS），迁移只建结构，不灌数据。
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

-- 对账运行：status 取值 running / done / failed / dead_letter。
-- cursor 是「最后一页已完整落 reconcile_items 的 next_cursor」，失败/死信后从该游标续跑；
-- attempts 为当前周期失败次数，达到 max_attempts 转 dead_letter；requeue_count 记录人工再处理次数。
CREATE TABLE IF NOT EXISTS reconcile_runs (
  id bigserial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  pages integer NOT NULL DEFAULT 0,
  rows integer NOT NULL DEFAULT 0,
  applied integer NOT NULL DEFAULT 0,
  skipped_stale integer NOT NULL DEFAULT 0,
  diff_count integer,
  missing jsonb NOT NULL DEFAULT '[]'::jsonb,
  cursor text,
  last_error text,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  dead_lettered_at timestamptz,
  requeue_count integer NOT NULL DEFAULT 0
);

-- 兼容从 V2 结构升级：CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，这里逐列补齐。
ALTER TABLE reconcile_runs ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE reconcile_runs ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE reconcile_runs ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 3;
ALTER TABLE reconcile_runs ADD COLUMN IF NOT EXISTS dead_lettered_at timestamptz;
ALTER TABLE reconcile_runs ADD COLUMN IF NOT EXISTS requeue_count integer NOT NULL DEFAULT 0;
ALTER TABLE reconcile_runs DROP CONSTRAINT IF EXISTS reconcile_runs_status_check;
ALTER TABLE reconcile_runs ADD CONSTRAINT reconcile_runs_status_check
  CHECK (status IN ('running', 'done', 'failed', 'dead_letter'));
CREATE INDEX IF NOT EXISTS reconcile_runs_status_idx ON reconcile_runs (status, id DESC);

-- 对账明细 / 差异表：每轮每 SKU 一行。
-- 运行中 erp_qty/erp_version 已写入、local_qty/local_version 为空、diff_kind='pending'；
-- 完成后 diff_kind ∈ match / qty / version / qty_version / missing；
-- missing 表示本地在库但本轮 ERP 台账没有该 SKU（erp_* 为空，只上报不删行）。
CREATE TABLE IF NOT EXISTS reconcile_items (
  run_id bigint NOT NULL REFERENCES reconcile_runs(id) ON DELETE CASCADE,
  sku text NOT NULL,
  erp_qty integer,
  erp_version integer,
  local_qty integer,
  local_version integer,
  diff_kind text NOT NULL,
  PRIMARY KEY (run_id, sku)
);

-- 兼容从 V2 结构升级：missing 行没有 ERP qty/version，需允许为空。
ALTER TABLE reconcile_items ALTER COLUMN erp_qty DROP NOT NULL;
ALTER TABLE reconcile_items ALTER COLUMN erp_version DROP NOT NULL;
ALTER TABLE reconcile_items DROP CONSTRAINT IF EXISTS reconcile_items_diff_kind_check;
ALTER TABLE reconcile_items ADD CONSTRAINT reconcile_items_diff_kind_check
  CHECK (diff_kind IN ('pending', 'match', 'qty', 'version', 'qty_version', 'missing'));

COMMIT;
