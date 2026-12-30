【单号 19074 · Next.js ERP webhook 对账题包（PostgreSQL 17.6 · stockbridge · 签名/幂等/乱序/游标分页）】delivering / 2026-12-24，V2 PostgreSQL 返修 2026-12-30，V3 订单消息 #6484 2026-12-30

一道完整的「Next.js 全栈·困难·接口联调」题：库存中心与 ERP 之间五处联调缺陷
（webhook 不重算 HMAC / 无 event_id 幂等 / stock_set 不比 version
旧快照回灌 / 对账只拉第一页且 missing 恒空 / 前端不渲染缺失清单），
**数据层落 PostgreSQL 17.6（库 `stockbridge`，pg 8 连接池）**，修复方案与
**55 例 verifier** 齐全，mock ERP 为真 HTTP 分页服务（1,800 行 / 3 页）。

V3（响应订单消息 #6484）补回竞标承诺的三项行为：5 分钟签名时间窗、
对账逐页断点暂存与恢复、逐 SKU 差异表与失败重试死信/再处理；两套正确实现、
三个弱化实现与题面/判分口径同步更新。既有 V1/V2 commit 与 evidence 全部保留。

## 目录结构

```
TASK.md                     题面：五处缺陷、签名/事件/对账协议、判分口径
TRAJECTORY.md               3 轮任务轨迹（签名与字段映射 → 幂等与乱序 → 游标对账、断点与死信）
migrations/001_sync.sql     建库结构：suppliers / inventory / ledger（event_id 唯一） / reconcile_runs / reconcile_items
scripts/dataset.mjs         SEED=20261223 确定性合成数据（3 供应商 / 1,200 在库 / 1,800 ERP / 8 条历史事件尝试）
scripts/seed.mjs            灌数脚本：node scripts/seed.mjs [--reset]
scripts/mock_erp.mjs        mock ERP 独立进程：node scripts/mock_erp.mjs --port 4010
scripts/verify_db.mjs       独立起服后的数据库实测脚本（串行/并发/同版本/全量对账）
server/db.ts                PostgreSQL 连接池（PG* 环境变量，默认库 stockbridge）
server/inventory.ts         数据层：inventory / ledger / reconcile_runs / reconcile_items
server/config.ts            WEBHOOK_SECRET / 5 分钟时间窗 / ERP_BASE_URL / 分页与重试参数
erp-mock/                   mock ERP：真 HTTP handler（health/stock 游标分页/sign 代签）
app/                        Next 15 App Router：4 个 API route + 页面
web/InventoryPage.tsx       前端同步台（差异表、missing、死信再处理按钮）
verifier/                   判分器：vitest 8 文件 55 例（run.sh 一键跑）
solution/fix.patch          参考解补丁：HMAC 时间窗 + 事务内 ON CONFLICT 幂等位 + 条件 upsert
                            + 逐页断点暂存 + 死信再处理 + 差异表 + 前端差异/重试
alt/fix.patch               第二正确实现补丁：Web Crypto 验签 + 行锁后版本比较
                            + 同一断点/死信/差异表契约（不同代码路径）
evidence/                   原始输出：V3 判分账、构建、全新 clone、针对性断点用例与数据库实测
evidence/v1-inmemory/       V1（bb87e091a7，进程内库存版）历史证据与文档备份，未删除
evidence/pg_*                V2（9f131b0d…，40 例）历史原始输出，未改写
SOURCES.md                  来源与授权（含 pg 许可证与合成数据声明）
EVIDENCE.md                 验收标准 ↔ 证据对照（含 #6484 逐条响应）
SELF-CHECK.md               自查记录与诚实边界
INDEPENDENT_REVIEW.md       V2 的 AI 子代理独立复核历史记录（非人类工程师签字，不能当作 AC3 已完成）
MANIFEST.sha256             跟踪文件 sha256 清单
```

## 分支模型

- `main`：初始 workspace（五处缺陷都在），verifier 判分 **31 failed / 24 passed (55)**，
  挂 s2/s3/s4/s8/s9/s10/s11/s12、d1/d2/d4、t1/t3/t4、p1/p2/p3/p5–p10、f3/f6/f7、
  db3/db4/db5/db6/db7。
- `solution-ref`：参考解，**55 passed / 55**。
- `alt-ref`：第二正确实现，**55 passed / 55**（验签换 Web Crypto subtle、版本比较换
  `SELECT ... FOR UPDATE` 行锁后比较、收尾也走行锁，与参考解不同代码路径）。
- `evade-1/2/3`：三个弱化实现，分别 **4 failed / 51 passed**（挂 s2/s3/s5/s12）、
  **2 failed / 53 passed**（挂 d4/db5）、**2 failed / 53 passed**（挂 t3/db5），
  证明 verifier 拦得住假修复。

补丁存放在 `main`：`solution/fix.patch`、`alt/fix.patch`、
`evidence/evasion/evasion-*.patch`（相对 solution-ref 的增量），
在 main 上 `git apply solution/fix.patch` 即可复现参考解判分账。

> V1（`bb87e091a7`，进程内 `server/inventory.ts` + 34 例 + 3 类 evade）保留在
> git 历史与 `evidence/v1-inmemory/`；订单消息 #6172 指出其与签约 PostgreSQL 17.6、
> `stockbridge`、`001_sync.sql`、可复现 seed 不一致后，V2 已改为真实数据库。
> V2 历史证据保留在 `evidence/pg_*`；V3 只在其上补齐 #6484 要求的范围，未改写旧提交。

## 环境与启动（干净检出，顺序不可颠倒）

依赖：Node **22.23.4**、npm **10.9.9**、PostgreSQL **17.6**（端口 5433）、
pg 8.16.3、Next.js 15.5.31、React 19.0.0、vitest 2.1.8、TypeScript 5.7.2。

**干净检出后先 `npm ci` 安装依赖，再执行 `node scripts/seed.mjs`。**
本仓库不含任何口令、连接串或密钥；连接只读 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`。

```bash
# 1) 建库与迁移（连接参数走 PG* 环境变量；口令不进仓库）
createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
# 2) 先安装依赖（seed 需要 pg；干净检出在 npm ci 之前没有 node_modules）
npm ci
# 3) 灌数（固定 SEED=20261223；重跑幂等，--reset 清掉测试期额外行）
PGDATABASE=stockbridge node scripts/seed.mjs
# 4) 构建
npm run build
# 5) 判分（需要可连的 PostgreSQL；验证器会 truncate + 重灌 stockbridge）
PGDATABASE=stockbridge bash verifier/run.sh      # main 期望 31 failed / 24 passed
git apply solution/fix.patch && PGDATABASE=stockbridge npx vitest run   # 期望 55 passed
git checkout -- app server web
git apply alt/fix.patch && PGDATABASE=stockbridge npx vitest run        # 期望 55 passed
git checkout -- app server web
git apply solution/fix.patch evidence/evasion/evasion-1-signature-format-only.patch
PGDATABASE=stockbridge npx vitest run                                   # 期望 4 failed / 51 passed
```

其他两个反例（在 `solution/fix.patch` 之上叠加）：
`evidence/evasion/evasion-2-set-no-dedup.patch` → 2 failed / 53 passed（d4/db5）；
`evidence/evasion/evasion-3-equal-version-applied.patch` → 2 failed / 53 passed（t3/db5）。

### 连接与口令

`server/db.ts`、`scripts/seed.mjs`、`verifier/helpers.ts` 只读环境变量
`PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`（默认 `127.0.0.1:5433` /
`postgres` / `stockbridge`）。仓库不含任何口令、连接串或密钥；
`PGPASSWORD` 由运行环境注入即可（node-postgres 不读 pgpass）。

## 独立起服演示（两个进程）

先完成上面的建库、迁移、`npm ci`、灌数、构建：

```bash
PGDATABASE=stockbridge node scripts/mock_erp.mjs --port 4010 &
PGDATABASE=stockbridge ERP_BASE_URL=http://127.0.0.1:4010 npm start -- --port 3120
# 数据库实测（另开终端，环境中仍需 PG*）：
PGDATABASE=stockbridge node scripts/verify_db.mjs --base http://127.0.0.1:3120
```

V3 的断点恢复、重试耗尽死信与差异表实测见 `evidence/v3_targeted_reconcile.txt`；
完整裸跑记录见 `evidence/v3_db_verification.txt`。

## V3 新增行为（对应 #6484）

1. **5 分钟时间窗**：`X-ERP-Timestamp` 必填，签名原文为
   `${timestamp}.${rawBody}`；`|now - timestamp| <= 300` 接受，超过 300 返回
   `401 timestamp_out_of_window`。缺/非法时间戳、缺签名、坏签名分别返回
   `missing_timestamp / invalid_timestamp / missing_signature / invalid_signature`，
   401 不写 `ledger`、不占 `event_id`。
2. **断点续跑**：每成功拉回一页，就在与 `cursor` 同一事务内写
   `reconcile_items(diff_kind='pending')`；第 2 页中断时已取到的第 1 页留档、
   库存不动，下一次普通 POST 从 `cursor=o600` 继续，不重拉首页。
3. **差异表真实写入**：全部页到齐后在单事务内应用库存并结算
   `reconcile_items`，逐 SKU 写入 `match / qty / version / qty_version / missing`；
   报表同时返回 `diff_items` 与 `diff`（只计 ERP 行；missing 另列且不删行）。
4. **失败重试死信**：每次失败 `attempts+1`，失败与中间态写入 `reconcile_runs`
   （`cursor / last_error / attempts / dead_lettered_at`）；3 次耗尽转
   `dead_letter`，普通 POST 返回 `409 reconcile_dead_letter` 且不再请求 ERP。
   `POST {action:"requeue", run_id}` 复用同一 run 从断点完成，`requeue_count+1`、
   `attempts` 归零并保留 `dead_lettered_at`。
5. **前端**：展示 `[data-diff]` 逐 SKU 差异行与 `[data-dead-letter]` 重试按钮
   「重新处理死信」；按钮只 POST 一次 `requeue`。
