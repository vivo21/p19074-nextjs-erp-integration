# 题面 19074 · ERP 接口联调五缺陷：签名不重算 / 无幂等 / 快照不比版本 / 对账不跟游标 / 前端不展示 missing（Next.js 全栈 + PostgreSQL 17.6）

## 1. 背景

某电商的库存中心从 ERP 同步库存：ERP 会推送 webhook 事件（相对增量
`stock_delta` / 绝对快照 `stock_set`），同时提供分页台账接口供定时对账。
上线后账越来越乱：伪造签名能入账、同一事件重复入账、旧快照把新库存覆盖
回去、1,800 行台账只同步了第一页。Next.js 15（App Router route handlers）+
React 19 + pg 8；数据层 `server/inventory.ts` 落在 **PostgreSQL 17.6** 的
`stockbridge` 库（`inventory` 库存表 + `ledger` 事件台账，`event_id` 唯一），
mock ERP 服务 `scripts/mock_erp.mjs` / `erp-mock/` 是**真 HTTP 服务**
（纯 handler，可独立进程启动、也可被 verifier 进程内起在随机端口）。

初始 workspace 已可运行：先建库与表、灌数，再 `npm ci && npm run build && npm run start`：

```bash
createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
node scripts/seed.mjs
node scripts/mock_erp.mjs --port 4010
npm run build && npm run start -- --port 3120
```

连接参数只从环境变量读取：`PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`
（默认 `127.0.0.1:5433`、用户 `postgres`、库 `stockbridge`；口令请通过
`PGPASSWORD` 或连接配置注入，仓库不含任何口令）。页面在 `/`；mock ERP 默认
`127.0.0.1:4010`，应用侧用环境变量 `ERP_BASE_URL` 指向它。

数据由 `SEED=20261223` 完全确定（`scripts/dataset.mjs`，全部整式取模）：

- 3 个合成供应商：`SUP-01 / SUP-02 / SUP-03`（`suppliers` 表）；
- 在库 1,200 行：`SKU-0001…SKU-1200`，按序号轮转供应商；
  `qty=((i×4391) mod 97)+3`、`version=((i×7) mod 9)+1`；
- ERP 台账 1,800 行：`SKU-0001…SKU-1800`（前 1,200 覆盖全部在库 SKU，
  后 600 个是 ERP 新增），`qty=((i×2141) mod 89)+5`、
  `version=((i×3) mod 11)+20`（台账版本 20–30，远高于在库 1–9）；
- 8 条历史事件尝试（`evt-hist-001…006`，含重复与乱序各 2 条）：
  4 条 applied、2 条 stale（乱序旧版本）、2 条重复被唯一台账吞掉；
  最终 `ledger` 表 6 行、`inventory` 表 1,200 行。

例：SKU-0001 在库 29/v8、ERP 侧 10/v23；SKU-0008 被历史事件 `stock_set`
置为 500/v15；SKU-0010 / SKU-0012 的旧版本事件记为 stale。全部当场可复算。

## 2. 接口契约（不得破坏）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/inventory` | 库存回显 `{items,total}`，按 sku 升序，字段 `sku/qty/version/supplier_id/updated_at` |
| POST | `/api/webhook/erp` | 接收 ERP 事件（见签名与事件协议） |
| GET | `/api/webhook-log` | 事件台账 `{events}`，最新在前，最多 50 条（一行一个 event_id） |
| POST | `/api/sync/reconcile` | 全量对账，回报表 `{pages,rows,applied,skipped_stale,missing,diff}` |

**签名协议**：请求头 `X-ERP-Signature: sha256=<hex>`，值为对**原始请求体
字节**的 HMAC-SHA256（`WEBHOOK_SECRET`，默认合成值见 `server/config.ts`），
`sha256=` 是协议标注、比较时剥离。缺头 → `401 missing_signature`；
验不过/格式不符 → `401 invalid_signature`。

**事件协议**：JSON `{event_id, type, …}`；`event_id` 1..64 字符；
`stock_delta`：`{sku, delta}`（delta 非零整数）；`stock_set`：
`{sku, qty, version}`（qty ≥0、version ≥1 整数）；`sku` 形如 `SKU-0001`。
校验失败统一 `422 {error:{code,message}}`：`invalid_json /
invalid_event_id / unknown_event_type / invalid_sku / invalid_delta /
invalid_qty / invalid_version`。响应 `200 {status,applied,event_id}`，
status ∈ `applied / duplicate / stale`。

**对账协议**：ERP 台账接口 `GET {ERP_BASE_URL}/erp/v1/stock?limit=600&cursor=`，
游标 opaque（mock 用 `o<offset>`），`next_cursor=null` 为止；翻页上限
`RECONCILE_MAX_PAGES=20`；mock 对 `limit` 上限 1,000（一次拉全量会被截断）。
ERP 连不上 → `502 erp_unreachable`，非 2xx → `502 erp_error`。

**持久化契约**：`migrations/001_sync.sql` 建 `suppliers / inventory / ledger /
reconcile_runs / reconcile_items` 五张表；`ledger.event_id` 有唯一索引；
`scripts/seed.mjs` 必须先于服务启动执行。`ledger` 只保留真正入账/判 stale
的事件（同一 event_id 永远只有一行）；重复事件返回 `duplicate` 但不新增台账行。

**页面契约**（verifier 前端用例依赖）：库存行 `div[data-row]`；总数
`[data-total]`；对账报表 `[data-report]`（页数/行数/更新/跳过）；
缺失清单 `[data-missing]`（数量 + sku）；日志行 `[data-log-row]`，
结果徽章 `[data-outcome]`（applied/stale → 已应用/旧快照）；对账按钮名
「立即对账」（POST `/api/sync/reconcile`）；错误提示 `role="alert"`
按 code 映射中文（`erp_unreachable/erp_error/server_error`）。

## 3. 客户报障（要修的五处）

**D1 签名只查“有没有”。** 不重算 HMAC：任何非空签名头都放行。
要求：错误密钥、签名后篡改 body、换前缀/截断签名都必须 `401
invalid_signature` 且库存不动；验签失败的尝试**不得占用 event_id 幂等位**
（否则伪造推送会把之后的合法重推吞成 duplicate）。

**D2 没有 event_id 幂等。** 同一事件推两次就入两次账。要求：同一 `event_id`
再推（delta 或 set）一律 `duplicate`——`duplicate` 判定优先于版本比较；
并发重放也恰好一次入账（数据库口径：`ledger.event_id` 唯一索引 + 事务内
`INSERT ... ON CONFLICT DO NOTHING`，串行、并发、多进程都只有一行 ledger）。
响应 200，体 `{status:"duplicate",applied:false,event_id}`。

**D3 stock_set 不比版本。** 旧快照把新库存覆盖回去。要求：`version <=`
当前版本判 `stale`（**等版本重传也算旧快照**），不改库存；`stock_set`
得用条件更新或事务内行锁后比较，不能先读后写丢并发。

**D4 对账只拉第一页。** `next_cursor` 被无视，1,800 行台账只同步 600 行，
missing 恒报空、diff 虚报 0。要求：跟游标到尽头（1,800 行 = 3 页 × 600）；
先攒齐再一次写入（单事务），任何一页失败整轮作废（库存不落进半本同步的
中间态）；`missing` = 在库但台账未出现的 sku（**只上报不删行**）；同一时刻
全量应用后逐 SKU 比对 `qty/version`，`diff` 必须为 0；ERP 未变时第二次
对账应 0 applied / 1,800 stale。

**F1 前端不展示 missing。** 报表只有数量。要求：`[data-missing]` 里能看到
缺失数量与每个 sku。

## 4. 判分口径

`verifier/` 共 **40 例**（8 个文件）：契约 6（c1–c6）+ 回归 5（r1–r5）
+ 签名 5（s1–s5）+ 幂等 4（d1–d4）+ 版本乱序 4（t1–t4）
+ 对账 5（p1–p5，连 mock ERP 的**进程内真 HTTP**，随机端口 + 真 fetch；
p5 用第 2 页返回 500 的 mock 验证「任何一页失败整轮作废」）
+ 前端 5（f1–f5，jsdom）+ **数据库实测 6（db1–db6，真实 PostgreSQL）**：
db1 迁移幂等与唯一索引；db2 灌数可复现（两次 reset 行哈希一致）；
db3 串行重复事件一行 ledger；db4 5 并发重复事件一行 ledger；
db5 同版本不重复入账；db6 全量对账 diff=0 / missing=[]（SQL 逐 SKU 比对）。

- 初始 workspace：恰好 **18 failed / 22 passed**（挂 s2/s3/s4 + d1/d2/d4
  + t1/t3/t4 + p1/p2/p3/p5 + f3 + db3/db4/db5/db6，正是五处报障对应案例）。
- 修复后：**40/40**。
- verifier 只依赖 route handler 签名、`inventory.reset()` 测试夹具、真实
  PostgreSQL（`PGDATABASE`，默认 `stockbridge`）、mock ERP handler 与
  `ERP_BASE_URL` 运行时读取、页面契约属性；不依赖任何特定修复结构。
  **不得修改 `verifier/`、`erp-mock/` 与 `scripts/dataset.mjs` 的数据语义。**
- 反例口径：三类「假修复」各挂对应案例——只查签名格式不重算
  （挂 s2/s3/s5，3 例）；stock_set 不设幂等只靠版本比较（挂 d4/db5，2 例）；
  版本比较写成 `<=`（挂 t3/db5，2 例）。见 `evidence/evasion/`。
- 状态码与账目口径为准，毫秒与时延不参与判分。

## 5. 交付物与分支模型见 README.md；证据清单见 EVIDENCE.md；独立复核见 INDEPENDENT_REVIEW.md。
