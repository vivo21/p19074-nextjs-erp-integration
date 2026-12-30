【单号 19074 · Next.js ERP webhook 对账题包（PostgreSQL 17.6 · stockbridge · 签名不重算 / 无幂等 / 快照不比版本 / 对账不跟游标）】delivering / 2026-12-24，V2 PostgreSQL 返修 2026-12-30

一道完整的「Next.js 全栈·困难·接口联调」题：库存中心与 ERP 之间五处联调缺陷
（webhook 只查签名存在不重算 HMAC / 无 event_id 幂等 / stock_set 不比 version
旧快照回灌 / 对账只拉第一页且 missing 恒空 / 前端不渲染缺失清单），
**数据层落 PostgreSQL 17.6（库 `stockbridge`，pg 8 连接池）**，修复方案与
40 例 verifier 齐全，mock ERP 为真 HTTP 分页服务（1,800 行 / 3 页）。

## 目录结构

```
TASK.md                     题面：五处缺陷、签名/事件/对账协议、判分口径
TRAJECTORY.md               3 轮任务轨迹（签名与字段映射 → 幂等与乱序 → 游标对账与重试死信）
migrations/001_sync.sql     建库结构：suppliers / inventory / ledger（event_id 唯一）/ reconcile_runs / reconcile_items
scripts/dataset.mjs         SEED=20261223 确定性合成数据（3 供应商 / 1,200 在库 / 1,800 ERP / 8 条历史事件尝试）
scripts/seed.mjs            灌数脚本：node scripts/seed.mjs [--reset]
scripts/mock_erp.mjs        mock ERP 独立进程：node scripts/mock_erp.mjs --port 4010
server/db.ts                PostgreSQL 连接池（PG* 环境变量，默认库 stockbridge）
server/inventory.ts         数据层：inventory 表 + ledger 表（初始版本，含五处缺陷的存储原语）
server/config.ts            WEBHOOK_SECRET / ERP_BASE_URL / 分页参数（每页 600）
erp-mock/                   mock ERP：真 HTTP handler（health/stock 游标分页/sign 代签）
app/                        Next 15 App Router：4 个 API route + 页面
web/InventoryPage.tsx       前端同步台（fetch + 契约属性）
verifier/                   判分器：vitest 8 文件 40 例（run.sh 一键跑）
solution/fix.patch          参考解补丁：事务内 ON CONFLICT 幂等位 + 条件 upsert + 游标翻页 + missing 渲染
alt/fix.patch               第二正确实现补丁：Web Crypto 验签 + 行锁后版本比较 + do/while 翻页
evidence/                   本轮 PostgreSQL 版原始输出：判分账、迁移/灌数/构建轨迹、独立起服、数据库实测
evidence/v1-inmemory/       V1（bb87e091a7，进程内库存版）历史证据与文档备份，未删除
SOURCES.md                  来源与授权（含 pg 许可证与合成数据声明）
EVIDENCE.md                 验收标准 ↔ 证据对照
SELF-CHECK.md               自查记录与诚实边界
INDEPENDENT_REVIEW.md       独立复核记录（AI 子代理独立复现，非人类工程师签字）
MANIFEST.sha256             跟踪文件 sha256 清单
```

## 分支模型

- `main`：初始 workspace（五处缺陷都在），verifier 判分 **18 failed / 22 passed**，
  挂的正是 D1-D4/F1 对应案例（s2/s3/s4 + d1/d2/d4 + t1/t3/t4 + p1/p2/p3/p5 + f3）
  + 数据库实测 db3/db4/db5/db6。
- `solution-ref`：参考解，**40 passed**。
- `alt-ref`：第二正确实现，**40 passed**（验签换 Web Crypto subtle、版本比较换
  `SELECT ... FOR UPDATE` 行锁后比较、翻页换 do/while，与参考解不同代码路径）。
- `evade-1/2/3`：三个弱化实现，分别 **3 failed / 37 passed**（挂 s2/s3/s5）、
  **2 failed / 38 passed**（挂 d4/db5）、**2 failed / 38 passed**（挂 t3/db5），
  证明 verifier 拦得住假修复。

补丁存放在 `main`：`solution/fix.patch`、`alt/fix.patch`、
`evidence/evasion/evasion-*.patch`（相对 solution-ref 的增量），
在 main 上 `git apply solution/fix.patch` 即可复现参考解判分账。

> V1（`bb87e091a7`，进程内 `server/inventory.ts` + 34 例 + 3 类 evade）保留在
> git 历史与 `evidence/v1-inmemory/`；订单消息 #6172 指出其与签约 PostgreSQL 17.6、
> `stockbridge`、`001_sync.sql`、可复现 seed 不一致后，本版按买家要求改为真实数据库。

## 环境与启动（本机，无外网依赖）

依赖：Node（本轮实跑 v24.22.3；竞标原写 22.23.4，如实披露）、npm 10.9.4、
PostgreSQL 17.6（端口 5433）、pg 8.16.3、Next.js 15.5.31、React 19.0.0、
vitest 2.1.8、TypeScript 5.7.2。

```bash
# 1) 建库与迁移（连接参数走 PG* 环境变量；口令不进仓库）
createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
# 2) 灌数（固定 SEED=20261223；重跑幂等，--reset 清掉测试期额外行）
PGDATABASE=stockbridge node scripts/seed.mjs
# 3) 依赖与构建
npm ci
npm run build
# 4) 判分（需要可连的 PostgreSQL；验证器会 truncate + 重灌 stockbridge）
PGDATABASE=stockbridge bash verifier/run.sh      # main 期望 18 failed / 22 passed
git apply solution/fix.patch && npx vitest run   # 期望 40 passed
git checkout -- app server web
git apply alt/fix.patch && npx vitest run        # 期望 40 passed
git checkout -- app server web
git apply solution/fix.patch evidence/evasion/evasion-1-signature-format-only.patch
npx vitest run                                   # 期望 3 failed / 37 passed
```

### 连接与口令

`server/db.ts`、`scripts/seed.mjs`、`verifier/helpers.ts` 只读环境变量
`PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`（默认 `127.0.0.1:5433` /
`postgres` / `stockbridge`）。仓库不含任何口令、连接串或密钥；
`PGPASSWORD` 由运行环境注入即可（node-postgres 不读 pgpass）。

## 独立起服演示（两个进程）

```bash
PGDATABASE=stockbridge node scripts/mock_erp.mjs --port 4010 &
PGDATABASE=stockbridge ERP_BASE_URL=http://127.0.0.1:4010 npm start -- --port 3120
# 迁移 → 灌数 → 构建 → 起服 → curl 链 → SQL 实测见 evidence/pg_build_trace.txt
```
