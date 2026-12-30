# 任务轨迹（19074 · 3 轮）

> 这是本题包配套的「真实开发场景·多轮反馈」用户轨迹：同一个 stockbridge 库存同步工程，
> 测试/验收按 TASK.md §4 的 40 例（含 6 例数据库实测）判定。每轮都保留已有功能再修新问题。

## 第 1 轮：先把签名与字段映射接通（D1 + 契约）

**用户报障**：ERP 用 webhook 推库存事件，现在只要请求头带任意一个
`X-ERP-Signature` 就会 200 入账——用错密钥签的、签完 body 被改过的、
换前缀/截断签名全都进库存；另外 `stock_delta` 的字段映射与库存扣减要确认。

**要做的**：
1. 读 `TASK.md §2` 签名与事件协议；在 `app/api/webhook/erp/route.ts` 对**原始请求体**
   重算 HMAC-SHA256 并用 `timingSafeEqual` 比较，`sha256=` 前缀剥离；
   缺头 401 `missing_signature`，格式不符/验不过 401 `invalid_signature`。
2. 验签必须在业务校验与幂等判定之前：验签失败不能写 `ledger`、不能动 `inventory`。
3. `stock_delta {sku,delta}` 映射到 `inventory` 的相对增量：qty 加 delta、version 加 1，
   没有该 sku 时新建；字段级校验按 TASK §2 返回 422（`invalid_delta` 等）。
4. 保证既有契约：`GET /api/inventory` 1200 行升序、`GET /api/webhook-log` 最新在前。

**验收**：verifier 的 c1–c6、r1–r5、s1–s5 全过；错误密钥/篡改 body/换前缀/截断
四类伪造一律 401 且库存不动。

## 第 2 轮：补幂等与乱序（D2 + D3）

**用户报障**：同一事件重投了两次，库存加了两次；ERP 的乱序事件先把 v9 推到再推 v7，
结果 v7 把 v9 覆盖回去了。并发三发同一事件时更乱。

**要做的**：
1. 在 `ledger` 上利用 `event_id` 唯一索引做幂等位：事务内先
   `INSERT INTO ledger ... ON CONFLICT (event_id) DO NOTHING RETURNING seq`，
   没拿到行就返回 `200 {status:"duplicate",applied:false,event_id}`，不动库存。
   数据库实测口径：串行重放与 5 并发重放，`ledger` 该 event_id 只有 1 行、库存只入一次。
2. `duplicate` 判定优先于版本比较：同一 `stock_set` 事件重放返回 duplicate，
   不是 stale，也不新增台账行。
3. `stock_set` 比版本：`version <= 当前版本` 判 `stale`（等版本重传也算旧快照），
   不改 qty/version；新版本才落库。实现走事务内条件 upsert
   （`WHERE inventory.version < EXCLUDED.version`）或行锁后比较均可。
4. 不同 event_id 是两个事实，都要入账；`stock_delta` 与 `stock_set` 都受幂等保护。

**验收**：verifier 的 d1–d4、t1–t4、db3–db5 全过；台账 `event_id` 永不多行。

## 第 3 轮：补游标全量对账与重试（D4 + F1）

**用户报障**：ERP 台账 1,800 行，我们只拉了第一页 600 行；missing 永远是空；
页面上只显示一个“更新/跳过”数字，看不到缺失的是哪些 SKU；对账中途 ERP 报错时
库存被写进半本同步的中间态。

**要做的**：
1. `POST /api/sync/reconcile` 按 `limit=600` 跟 `next_cursor` 翻到 `null` 为止
   （1,800 行 = 3 页），上限 `RECONCILE_MAX_PAGES=20`；连不上 502
   `erp_unreachable`，非 2xx 502 `erp_error`。
2. **先攒齐全部页再一次写入**（单个 PostgreSQL 事务）：任何一页失败整轮作废，
   第 1 页的数据也不能落库；ERP 未变时第二次对账 0 applied / 1,800 stale。
3. 对账应用 ERP 权威快照（逐行版本比较），返回 `missing` = 在库但台账未出现的
   sku（只上报不删行）；全量应用后逐 SKU 比对 `qty/version`，`diff` 必须为 0。
4. 页面 `[data-missing]` 展示缺失数量与每个 sku；`[data-report]` 展示页数/行数/
   更新/跳过；对账按钮「立即对账」仍只 POST 一次。
5. 失败重试：ERP 恢复后重新点对账即可整轮重来（先攒齐后写入保证不重复、不留中间态）。

**验收**：verifier 的 p1–p5、f1–f5、db6 全过；`bash verifier/run.sh` 在修复后
40/40，在初始 workspace 为 18 failed / 22 passed。
