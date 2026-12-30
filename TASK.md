# 题面 19074 · ERP 接口联调五缺陷：签名不重算 / 无幂等 / 快照不比版本 / 对账不跟游标 / 前端不展示 missing（Next.js 全栈 + PostgreSQL 17.6）

## 1. 背景与初始 workspace

某电商的库存中心从 ERP 同步库存：ERP 会推送 webhook 事件（相对增量
`stock_delta` / 绝对快照 `stock_set`），同时提供分页台账接口供定时对账。
上线后账越来越乱：伪造签名能入账、同一事件重复入账、旧快照把新库存覆盖
回去、1,800 行台账只同步了第一页、失败后没有断点与死信留档。Next.js 15
（App Router route handlers）+ React 19 + pg 8；数据层 `server/inventory.ts`
落在 **PostgreSQL 17.6** 的 `stockbridge` 库（`inventory` 库存表 + `ledger`
事件台账，`event_id` 唯一，加 `reconcile_runs` / `reconcile_items` 对账状态
与差异表），mock ERP 服务 `scripts/mock_erp.mjs` / `erp-mock/` 是**真 HTTP
服务**（纯 handler，可独立进程启动、也可被 verifier 进程内起在随机端口）。

初始 workspace 已可运行。**干净检出的顺序固定为：建库与表 → `npm ci` →
灌数 → 构建 → 判分**（`scripts/seed.mjs` 依赖 `pg`，所以 `npm ci` 必须在
`seed` 之前）：

```bash
createdb -h 127.0.0.1 -p 5433 -U postgres stockbridge
psql -h 127.0.0.1 -p 5433 -U postgres -d stockbridge -f migrations/001_sync.sql
npm ci
PGDATABASE=stockbridge node scripts/seed.mjs
PGDATABASE=stockbridge node scripts/mock_erp.mjs --port 4010
npm run build && PGDATABASE=stockbridge ERP_BASE_URL=http://127.0.0.1:4010 npm run start -- --port 3120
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
| POST | `/api/sync/reconcile` | 全量对账（可带 `{action:"requeue", run_id}`），回报或恢复运行 |
| GET | `/api/sync/reconcile` | 最新一轮对账报表（无运行记录时返回 `null`），含差异明细 |

### 2.1 Webhook 签名与 5 分钟时间窗

请求头：

- `X-ERP-Timestamp`：正的 Unix 秒整数（十进制字符串）；
- `X-ERP-Signature`：`sha256=<64 位小写 hex>`，值为对
  **`${X-ERP-Timestamp}.${原始请求体字符串}`** 的 HMAC-SHA256（`WEBHOOK_SECRET`，
  默认合成值见 `server/config.ts`）；`sha256=` 是协议标注，比较时剥离。

时间窗：`|服务器当前 Unix 秒 - timestamp| <= 300` 接受（边界 ±300 秒算窗口内），
`> 300` 返回 `401 timestamp_out_of_window`。**验签与时间窗都在 JSON 解析、
字段校验和 `event_id` 幂等之前**；任何 401 都不得写 `ledger`、不得占
`event_id` 幂等位、不得改 `inventory`（失败的尝试不消耗 `event_id`，之后用
正确签名重发同一事件必须能正常入账）。

401 错误码与优先级：

1. 缺 `X-ERP-Signature` → `401 missing_signature`；
2. 缺 `X-ERP-Timestamp` → `401 missing_timestamp`；
3. 时间戳不是正的 Unix 秒整数（或超出安全整数）→ `401 invalid_timestamp`；
4. 签名前缀/hex 格式不符，或按上述原文重算 HMAC 不匹配 → `401 invalid_signature`；
5. 签名本身正确但时间戳在 ±300 秒之外 → `401 timestamp_out_of_window`。

错误体统一 `{error:{code,message}}`。`X-ERP-Timestamp` 参与签名原文，
所以改时间戳但沿用旧签名得到 `invalid_signature`。

### 2.2 事件协议

JSON `{event_id, type, …}`；`event_id` 1..64 字符；`stock_delta`：
`{sku, delta}`（delta 非零整数）；`stock_set`：`{sku, qty, version}`
（qty ≥0、version ≥1 整数）；`sku` 形如 `SKU-0001`。校验失败统一
`422 {error:{code,message}}`：`invalid_json / invalid_event_id /
unknown_event_type / invalid_sku / invalid_delta / invalid_qty /
invalid_version`。响应 `200 {status,applied,event_id}`，
status ∈ `applied / duplicate / stale`。

同一 `event_id` 重投（delta 或 set）一律 `duplicate`，`duplicate` 判定优先于
版本比较；串行、并发、多进程都只在 `ledger` 留一行（唯一索引 + 事务内
`INSERT ... ON CONFLICT DO NOTHING`）。`stock_set` 的 `version <=` 当前版本判
`stale`，库存不动。

### 2.3 全量对账、断点续跑、差异表与死信再处理

ERP 台账接口 `GET {ERP_BASE_URL}/erp/v1/stock?limit=600&cursor=`，游标 opaque
（mock 用 `o<offset>`），`next_cursor=null` 为止；翻页上限
`RECONCILE_MAX_PAGES=20`；mock 对 `limit` 上限 1,000（一次拉全量会被截断）。
ERP 连不上 → `502 erp_unreachable`，非 2xx/非法 JSON → `502 erp_error`。

普通 `POST /api/sync/reconcile`（无 body 或空 body）：

- 没有未完成运行时新建 `reconcile_runs`（`max_attempts=3`）；已有
  `running / failed` 运行时复用同一 `run_id` 从其 `cursor` 继续；
- **每成功拉回一页**，就把该页 SKU 以 `diff_kind='pending'` 写入
  `reconcile_items`，并在**同一个数据库事务**里推进 `cursor`、累计 `pages`、
  重算 `rows`（按 distinct SKU 且 `erp_qty IS NOT NULL`）。因此第 2 页中断时，
  第 1 页已取回的 600 条待判定行和 `cursor=o600` 已留档，`inventory` 不因
  这一页而改变；
- 任何一页失败：返回 `502` 对应错误码，`attempts+1`，状态
  `failed`，写 `last_error`，保留 `cursor` 与已暂存的 `pending` 行；再次普通
  POST 从该 `cursor` 继续，**不重拉已完成页**；
- 全部页到 `next_cursor=null` 后，才在**一个 PostgreSQL 事务**里应用库存：
  逐 SKU 版本比较并更新 `inventory`，把 `reconcile_items` 结算为
  `match / qty / version / qty_version / missing`，并写 `reconcile_runs` 的
  `status=done / applied / skipped_stale / diff_count / missing / finished_at`；
  收尾失败同样 `attempts+1`、保留暂存页，下一次直接重试收尾、不重拉任何页；
- 失败达到 `max_attempts=3` → `status=dead_letter`，写 `dead_lettered_at`，
  保留 `cursor / last_error / attempts=3 / pending 明细`；此后再发普通 POST
  返回 `409 reconcile_dead_letter`（体含 `run_id/attempts/status`），且不再
  请求 ERP、不再累计 attempts；
- 死信再处理：`POST {action:"requeue", run_id}`（只能是当前 `dead_letter`
  运行）→ 复用同一 run，`status=failed`、`attempts=0`、`requeue_count+1`，
  保留 `dead_lettered_at` 作为审计痕迹，立即从原 `cursor` 继续；完成后
  `status=done`，`requeue_count` 与 `dead_lettered_at` 保留。非死信/非当前
  run 返回 `409 reconcile_not_dead_letter`，`run_id` 非正整数返回
  `422 invalid_run_id`，未知 action 返回 `400 unknown_action`。

对账响应（成功、失败、恢复）与 `GET` 的报表字段：

`{run_id, status, attempts, requeue_count, pages, rows, applied, skipped_stale,
missing, diff, diff_items}`。`diff_items` 只列非 `match` 行（含 `pending`、
`missing` 等）；`diff` 计 `erp_qty IS NOT NULL AND diff_kind <> 'match'` 的
ERP 行数，`missing` 另列（在库但 ERP 台账未出现的 sku，只上报不删行）；
全量应用后逐 SKU 比对 `qty/version`，`diff` 必须为 0，`missing` 为空时
差异表全部 `match`。ERP 未变时第二次对账应 0 applied / 1,800 stale。

### 2.4 持久化契约

`migrations/001_sync.sql` 建 `suppliers / inventory / ledger /
reconcile_runs / reconcile_items` 五张表；`ledger.event_id` 有唯一索引；
`reconcile_runs / reconcile_items` 不是预留表，必须被实际写入（状态、游标、
重试/死信、逐 SKU 差异）。`scripts/seed.mjs` 必须先于服务启动执行，
且在 `npm ci` 之后执行。`ledger` 只保留真正入账/判 stale 的事件（同一
event_id 永远只有一行）；重复事件返回 `duplicate` 但不新增台账行；对账只
写库存与差异表，不伪造 `ledger` 事件。

### 2.5 页面契约（verifier 前端用例依赖）

库存行 `div[data-row]`；总数 `[data-total]`；对账报表 `[data-report]`
（页数/行数/更新/跳过/差异数）；缺失清单 `[data-missing]`（数量 + sku）；
差异表 `[data-diff]` 与逐 SKU 行 `[data-diff-row]`（中文差异标签，含 missing
“本地多出”）；死信状态 `[data-dead-letter]` 与按钮「重新处理死信」
（只提交一次 `{action:"requeue", run_id}`，成功后刷新为 `done`）；
日志行 `[data-log-row]`，结果徽章 `[data-outcome]`（applied/stale → 已应用/
旧快照）；对账按钮名「立即对账」（POST `/api/sync/reconcile`）；错误提示
`role="alert"` 按 code 映射中文（`erp_unreachable/erp_error/server_error/
reconcile_dead_letter` 等）。

## 3. 客户报障（要修的五处）

**D1 签名只查“有没有”。** 不重算 HMAC：任何非空签名头都放行。要求按
§2.1 实现 HMAC + 5 分钟时间窗；错误密钥、签名后篡改 body、换前缀/截断
签名、缺/坏时间戳都必须 401 且库存不动；验签失败的尝试不得占用 event_id
幂等位。

**D2 没有 event_id 幂等。** 同一事件推两次就入两次账。要求：同一 `event_id`
再推（delta 或 set）一律 `duplicate`——`duplicate` 判定优先于版本比较；
并发重放也恰好一次入账（数据库口径：`ledger.event_id` 唯一索引 + 事务内
`INSERT ... ON CONFLICT DO NOTHING`，串行、并发、多进程都只有一行 ledger）。
响应 200，体 `{status:"duplicate",applied:false,event_id}`。

**D3 stock_set 不比版本。** 旧快照把新库存覆盖回去。要求：`version <=`
当前版本判 `stale`（**等版本重传也算旧快照**），不改库存；`stock_set`
得用条件更新或事务内行锁后比较，不能先读后写丢并发。

**D4 对账只拉第一页，失败后整轮重来。** `next_cursor` 被无视，1,800 行台账
只同步 600 行，missing 恒报空、diff 虚报 0；并且失败不保留断点、重试多次
也不进死信。要求按 §2.3：跟游标到尽头（1,800 行 = 3 页 × 600）；逐页把
成功页暂存进 `reconcile_items` 并推进 `cursor`，库存只在全部页到齐后单事务
应用；失败保留断点、普通重试从断点继续且不重复入账；3 次失败转死信留档，
`{action:"requeue", run_id}` 从断点再处理；`missing` 只上报不删行；完整
应用后写入逐 SKU 差异表且 `diff` 为 0。

**F1 前端不展示 missing/差异/死信。** 报表只有数量。要求：`[data-missing]`
里能看到缺失数量与每个 sku；`[data-diff]` 展示差异数与逐 SKU 差异行；
死信时 `[data-dead-letter]` 展示并允许「重新处理死信」一次 requeue。

## 4. 判分口径

`verifier/` 共 **55 例**（8 个文件）：契约 6（c1–c6）+ 回归 5（r1–r5）
+ 签名 12（s1–s12：合法、错误密钥、篡改 body、格式伪造、验签顺序、
窗口内过去/未来、窗口外过去/未来、缺/坏/篡改时间戳）
+ 幂等 4（d1–d4）+ 版本乱序 4（t1–t4）
+ 对账 10（p1–p10，连 mock ERP 的**进程内真 HTTP**，随机端口 + 真 fetch）：
p1–p3 全量/缺失/二次对账，p4 ERP 不可达，p5 第 2 页失败时库存不动、
p6 第 2 页中断后游标/600 条 pending 留档，p7 从 cursor=o600 恢复且首页只
拉一次、1800 行只入账一次，p8 连续 3 次失败转 dead_letter 且普通 POST 409，
p9 requeue 复用同一 run 完成且无重复入账，p10 差异表真实写入 `version /
qty / missing` 三类；
+ 前端 7（f1–f7，jsdom：含差异表、missing、死信重试按钮只提交一次）
+ **数据库实测 7（db1–db7，真实 PostgreSQL）**：db1 迁移幂等/唯一索引/五表；
db2 灌数可复现（两次 reset 行哈希一致）；db3 串行重复一行 ledger；
db4 5 并发重复一行 ledger；db5 同版本不重复入账；db6 全量对账 diff=0 /
missing=[]（SQL 逐 SKU 比对）；db7 `reconcile_runs` 有 done 行、
`reconcile_items` 有 1800 条 match、`diff_count=0`、`cursor=null`。

- 初始 workspace：恰好 **31 failed / 24 passed**（挂 s2/s3/s4/s8/s9/s10/
  s11/s12、d1/d2/d4、t1/t3/t4、p1/p2/p3/p5–p10、f3/f6/f7、db3/db4/db5/
  db6/db7，正是五处报障与 V3 新增行为对应案例）。
- 修复后：**55/55**（solution-ref 与 alt-ref 各自）。
- verifier 只依赖路由签名、`inventory.reset()` 测试夹具、真实 PostgreSQL
  （`PGDATABASE`，默认 `stockbridge`）、mock ERP handler 与 `ERP_BASE_URL`
  运行时读取、页面契约属性；不依赖任何特定修复结构。
  **不得修改 `verifier/`、`erp-mock/` 与 `scripts/dataset.mjs` 的数据语义。**
- 反例口径：三类「假修复」各挂对应案例——只查签名格式不重算
  （挂 s2/s3/s5/s12，4 例）；stock_set 不设幂等只靠版本比较（挂 d4/db5，
  2 例）；版本比较写成 `<=`（挂 t3/db5，2 例）。见 `evidence/evasion/`。
- 状态码、库存/台账/对账行数与响应账目口径为准；毫秒与时延不参与判分。

## 5. 交付物与入口清单

`TASK.md`；`TRAJECTORY.md`；`stockbridge` 工程（本仓库沿用 V1 根目录
`app/ server/ web/` 结构）；`migrations/001_sync.sql`；`scripts/seed.mjs`；
`scripts/dataset.mjs`；`scripts/mock_erp.mjs`；`solution/fix.patch`；
`alt/fix.patch`；`verifier/` 8 文件 55 例；`run.sh`；`SOURCES.md`；
`EVIDENCE.md`；`SELF-CHECK.md`；`INDEPENDENT_REVIEW.md`（V2 历史 AI 复核，
不等同于 AC3 的工程师复核）；`MANIFEST.sha256`。

所有入口（本文件、README、TRAJECTORY、EVIDENCE、SELF-CHECK、`verifier/run.sh`
及全新 clone 复验步骤）统一采用 **建库 → 迁移 → `npm ci` → `seed` → 构建 →
判分** 的顺序。AC3 所需的真人工程师独立设计复核记录须由实际工程师在最终
候选提交上完成并填写角色、日期、受审提交、范围、发现与结论；AI 复核不得
冒充，本仓库当前未伪造该记录。
