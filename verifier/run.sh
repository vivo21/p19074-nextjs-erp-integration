#!/usr/bin/env bash
# 一键判分：仓库根执行（需要可连的 PostgreSQL 17.6 与 stockbridge 库）。
# 准备：
#   createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
#   psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
#   node scripts/seed.mjs
#   # 通过 PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 提供连接（或 DATABASE_URL 风格的 PG* 环境变量）
# 初始 workspace 期望 18 failed / 22 passed（40 例）；
# 打上 solution/fix.patch 或 alt/fix.patch 后期望 40 passed。
set -uo pipefail
cd "$(dirname "$0")/.."
npx vitest run --reporter=verbose
echo "exit=$?"
