#!/usr/bin/env bash
# 一键判分：仓库根执行（需要可连的 PostgreSQL 17.6 与 stockbridge 库，且 node 在 PATH 中）。
# 准备：
#   createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
#   psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
#   node scripts/seed.mjs
#   # 通过 PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 提供连接（默认库 stockbridge）
# 初始 workspace 期望 18 failed / 22 passed（40 例），脚本退出码 1；
# 打上 solution/fix.patch 或 alt/fix.patch 后期望 40 passed，脚本退出码 0。
set -uo pipefail
cd "$(dirname "$0")/.."
node node_modules/vitest/vitest.mjs run --reporter=verbose
rc=$?
echo "exit=$rc"
exit $rc
