# 任务轨迹（19074 · 3 轮）

> 这是本题包配套的「真实开发场景·多轮反馈」用户轨迹：同一个 stockbridge 库存同步工程，
> 测试/验收按 TASK.md §4 的 **55 例**（含 7 例数据库实测）判定。每轮都保留已有功能再修新问题。
> 初始准备统一为：建库 → 迁移 → **`npm ci`（必须先装 `pg`）** → `seed` → 构建/判分。

## 第 1 轮：先把签名、时间窗与字段映射接通（D1 + 契约）

**用户报障**：ERP 用 webhook 推库存事件，现在只要请求头带任意一个
`X-ERP-Signature` 就会 200 入账——用错密钥签的、签完 body 被改过的、
换前缀/截断签名全都进库存；过期很久的请求也能重放；另外 `stock_delta`
的字段映射与库存扣减要确认。

**要做的**：
1. 读 `TASK.md §2.1/§2.2`：在 `app/api/webhook/erp/route.ts` 解析
   `X-ERP-Timestamp`，对 **`${timestamp}.${原始请求体}`** 重算
   HMAC-SHA256 并用 `timingSafeEqual`（或 Web Crypto `subtle.verify`）比较；
   `sha256=` 前缀剥离。缺签名/缺时间戳/坏时间戳/坏签名/窗口外分别返回
   `missing_signature / missing_timestamp / invalid_timestamp /
   invalid_signature / timestamp_out_of_window`。
2. `|now - timestamp| <= 300` 接受，> 300 拒绝。验签与时间窗必须在业务
   校验与幂等判定之前：失败不能写 `ledger`、不能占 `event_id` 幂等位、
   不能动 `inventory`。
3. `stock_delta {sku,delta}` 映射到 `inventory` 的相对增量：qty 加 delta、
   version 加 1，没有该 sku 时新建；字段级校验按 TASK §2.2 返回 422。
4. 保证既有契约：`GET /api/inventory` 1200 行升序、`GET /api/webhook-log`
   最新在前。

**验收**：verifier 的 c1–c6、r1–r5、s1–s12 全过；错误密钥/篡改 body/换前缀/
截断/坏时间戳一律 401 且库存与台账不动；窗口内过去/未来 60 秒接受，
窗口外过去/未来 301 秒拒绝。

## 第 2 轮：补幂等与乱序（D2 + D3）

**用户报障**：同一事件重投了两次，库存加了两次；ERP 的乱序事件先把 v9 推到
再推 v7，结果 v7 把 v9 覆盖回去了。并发三发同一事件时更乱。

**要做的**：
1. 在 `ledger` 上利用 `event_id` 唯一索引做幂等位：事务内先
   `INSERT INTO ledger ... ON CONFLICT (event_id) DO NOTHING RETURNING seq`，
   没拿到行就返回 `200 {status:"duplicate",applied:false,event_id}`，不动库存。
   数据库实测口径：串行重放与 5 并发重放，`ledger` 该 event_id 只有 1 行、
   库存只入一次。
2. `duplicate` 判定优先于版本比较：同一 `stock_set` 事件重放返回 duplicate，
   不是 stale，也不新增台账行。
3. `stock_set` 比版本：`version <= 当前版本` 判 `stale`（等版本重传也算旧
   快照），不改 qty/version；新版本才落库。实现走事务内条件 upsert
   （`WHERE inventory.version < EXCLUDED.version`）或行锁后比较均可。
4. 不同 event_id 是两个事实，都要入账；`stock_delta` 与 `stock_set` 都受
   幂等保护。

**验收**：verifier 的 d1–d4、t1–t4、db3–db5 全过；台账 `event_id` 永不多行。

## 第 3 轮：补游标全量对账、断点续跑、差异表与死信再处理（D4 + F1）

**用户报障**：ERP 台账 1,800 行，我们只拉了第一页 600 行；missing 永远是空；
页面上只显示一个“更新/跳过”数字，看不到缺失的是哪些 SKU，也没有逐 SKU
差异表；对账中途 ERP 报错时要么整轮重来、要么库存被写进半本同步的中间态；
连续失败后没有留档，也没有再处理入口。

**要做的**：
1. `POST /api/sync/reconcile` 按 `limit=600` 跟 `next_cursor` 翻到 `null`
   为止（1,800 行 = 3 页），上限 `RECONCILE_MAX_PAGES=20`；连不上 502
   `erp_unreachable`，非 2xx/坏 JSON 502 `erp_error`。
2. **逐页断点**：每次成功拉回一页，就在与 `cursor` 同一个 PostgreSQL 事务
   里把该页写入 `reconcile_items(diff_kind='pending')`、推进 `cursor` 与
   `pages/rows`。第 2 页中断时，第 1 页的 600 条 pending 与 `cursor=o600`
   已留档，`inventory` 不动；下一次普通 POST 从 `o600` 继续，不重拉首页。
3. **全部页到齐后单事务应用**：应用 ERP 权威快照（逐行版本比较），再把
   `reconcile_items` 结算成 `match / qty / version / qty_version / missing`，
   写 `reconcile_runs` 的 `status=done/applied/skipped_stale/diff_count/
   missing/finished_at`。`missing` 只上报不删行；`diff` 只计 ERP 行，
   全量应用后必须为 0；ERP 未变时第二次对账 0 applied / 1,800 stale。
4. **失败重试与死信**：每次失败 `attempts+1`、状态 `failed`、写
   `last_error`，保留游标与 pending 明细；普通 POST 从断点重试。连续失败
   3 次进入 `dead_letter`，写 `dead_lettered_at`，再普通 POST 返回 409
   `reconcile_dead_letter` 且不发 ERP 请求。`{action:"requeue", run_id}`
   复用同一 run：`attempts=0`、`requeue_count+1`、保留 `dead_lettered_at`，
   从游标续跑到 `done`，无重复入账。
5. 页面 `[data-missing]` 展示缺失数量与每个 sku；`[data-diff]` /
   `[data-diff-row]` 展示差异数与逐 SKU 中文差异（含“本地多出”）；
   `[data-dead-letter]` 展示并允许「重新处理死信」按钮只提交一次 requeue；
   对账按钮「立即对账」仍只 POST 一次。

**验收**：verifier 的 p1–p10、f1–f7、db6–db7 全过；`bash verifier/run.sh`
在修复后 **55/55**，在初始 workspace 为 **31 failed / 24 passed (55)**；
`solution/fix.patch` 与 `alt/fix.patch` 两条代码路径都达到 55/55，三个 evade
分别 4F/2F/2F。
