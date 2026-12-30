# 自查记录（19074 · V2 PostgreSQL 返修，响应订单消息 #6172）

## 0. 买家消息核实

- 消息 #6172（bobo，2026-12-29T14:10:38Z）：V1 `bb87e091a7` 双解通过 34 项、三类不完整实现被拦；
  但 `server/inventory.ts` 是进程内库存与日志，与签约 PostgreSQL 17.6 / stockbridge /
  `001_sync.sql` / 可复现 seed 有差异；要求补迁移、灌数、构建轨迹、数据库实测（串行与并发重复
  事件只有一行 ledger、同版本不重复入账、全量对账差异为零）并标注独立复核记录；若该变更已在本单
  确认请指明位置。
- 平台 `GET /api/v1/problems/19074`：`confirmed_contract=null`、`rework_count=0`；
  `GET /api/v1/problems/19074/messages`：`total=1`，线程只有 #6172 本条。**V1 把 PostgreSQL 改成
  进程内库存的变更未经本单确认**（原提交正文与历史消息均无买家确认记录），因此按买家要求改为真实
  PostgreSQL 实现，并在回复中明确说明"未确认"。
- V1 的 34 项判分、双解、三类 evade 已由买家认可；本轮保留其语义并迁到真实 PostgreSQL，
  另新增 6 项数据库实测（db1–db6），总 40 例。V1 的历史证据与文档完整保留在
  `evidence/v1-inmemory/`，V1 commit `bb87e091a7` 仍在各分支祖先链上（未 force push）。

## 1. 判分账自洽性（V2）

基线 18 failed 与缺陷一一对应：

| 缺陷 | 基线失败例 | 说明 |
| --- | --- | --- |
| D1 签名不重算 | s2 s3 s4 | c5（无签名 401）基线过：骨架查了存在性；重算缺失在错签/篡改/格式伪造上露馅 |
| D2 无 event_id 去重 | d1 d2 d4 + db3 db4 db5 | d3（不同 event_id 都入账）基线过 |
| D3 快照不比 version | t1 t3 t4 + db5 | t2（新版本被接受）基线过 |
| D4 对账只拉一页、missing 恒空 | p1 p2 p3 p5 + db6 | p4（ERP 不可达 502）基线过 |
| F1 前端不渲染 missing | f3 | f1/f2/f4/f5 基线过 |

通过 22 = 契约 6 + 回归 5 + s1 s5 + d3 + t2 + p4 + f1/f2/f4/f5 + db1 db2。
`evidence/pg_vitest_main.txt`：Tests 18 failed | 22 passed (40)。

修复后：solution-ref 40/40（`evidence/pg_vitest_solution.txt`）、alt-ref 40/40
（`evidence/pg_vitest_alt.txt`）。
反例：evade-1 3 failed/37（s2 s3 s5）、evade-2 2 failed/38（d4 db5）、
evade-3 2 failed/38（t3 db5），见 `evidence/evasion/`。

## 2. 数据库实测（买家点名四项）

| 项 | 测试 | 独立起服实测（`evidence/pg_db_verification.txt`） |
| --- | --- | --- |
| 串行重复事件只有一行 ledger | db3：两次同 event_id → applied + duplicate；`SELECT count(*) WHERE event_id=...` = 1；SKU-0014 83/v10（只加一次） | POST#1 applied / POST#2 duplicate；ledger_rows=1；SKU-0014 83/v10 |
| 并发重复事件只有一行 ledger | db4：5 并发同 event_id → 1 applied + 4 duplicate；ledger 1 行；SKU-0015 14/v8 | 5 并发：1 applied + 4 duplicate；ledger_rows=1；SKU-0015 14/v8 |
| 同版本不重复入账 | t3（等版本 stale，不动库存）；db5（同 event_id 重放 duplicate、台账 1 行；同版本不同 event_id stale，库存保持 321/v12） | applied → duplicate（同 event_id，台账 1 行）；同版本新 event_id → stale；SKU-0016 321/v12 |
| 全量对账差异为零 | p1（3 页 1800 行、diff=0）；p3（第二次 0 applied/1800 stale/diff=0）；db6（SQL unnest 逐 SKU 比对 diff=0、local_only=0） | reconcile 返回 `{"pages":3,"rows":1800,"applied":1800,"skipped_stale":0,"missing":[],"diff":0}`；SQL diff_rows=0、local_only=0、inventory_count=1800、SKU-0001 10/v23、SKU-1800 16/v30 |

持久化机制：`ledger.event_id` 唯一索引 + 事务内 `INSERT ... ON CONFLICT (event_id) DO NOTHING
RETURNING seq` 占幂等位；并发 5 请求只有一个事务拿到 seq，其余返回 duplicate；
`stock_set` 参考解用条件 upsert（`WHERE inventory.version < EXCLUDED.version`），
alt-ref 用 `SELECT ... FOR UPDATE` 行锁后比较；对账先攒齐 3 页再单事务写入。

## 3. 期望值不由实现自证

- 种子与 ERP 数值全部由 TASK §1 公开公式手算并由 `scripts/dataset.mjs` 独立生成：
  SKU-0001=29/v8、SKU-0005=36/v9、SKU-0059=82/v9、SKU-1200=66/v4、
  SKU-0008 历史事件后 500/v15、SKU-0010 69/v8、SKU-0012 24/v4；
  ERP SKU-0001=10/v23、ERP SKU-1800=16/v30。
- `db2` 用两次 reset 后 inventory/ledger 的 md5 聚合哈希相等验证灌数可复现；
  `db6` 用 SQL `unnest` 把 1,800 条 ERP 期望值与 `inventory` 逐 SKU 比对。
- `p2` 的 missing 由测试单独插入 `SKU-9001` 再对账验证（只上报不删行），
  不依赖种子数据里凑出来的差值。

## 4. 反例（假修复）口径

- evade-1（验签只查格式：前缀+长度）→ s2、s3、s5 挂（3 例）。s5 再次实证"假签名先占幂等位，
  真签名重发被吞成 duplicate"。
- evade-2（stock_set 不设幂等，只靠版本比较）→ d4、db5 挂（2 例）。
- evade-3（stock_set 等版本也应用，`<=` 写反）→ t3、db5 挂（2 例）。
- 三个 evade 均基于 solution-ref 只改一处，其余 37/38/38 例全过。

## 5. 分支与补丁两条路径等价

- 分支：solution-ref 40/40、alt-ref 40/40、evade-1/2/3 挂 3/2/2 例。
- 补丁：main 上 `git apply solution/fix.patch` → 40/40；alt 同；
  `solution/fix.patch + evasion-N.patch` → 3/2/2 failed，与分支判分账逐例一致
  （全新 clone：`evidence/pg_fresh_clone.txt`）。
- 全新空目录 clone：`npm ci` exit 0 → 基线 18F/22P → 两实现 40/40 → 三 evade 3/2/2 failed；
  solution/alt 上 `tsc --noEmit` 与 `next build` 均 exit 0（`evidence/pg_build_trace.txt`）。

## 6. 交付期修复记录（本轮）

1. V1 的 `data/seed_inventory.json`、`data/erp_stock.json` 删除，改为 `scripts/dataset.mjs`
   确定性公式生成（3 供应商 / 1,200 在库 / 1,800 ERP / 8 条历史事件尝试）。
2. vitest 改为 `fileParallelism: false`：所有用例共享同一个真实库 `stockbridge`，
   并行文件会互相 truncate/seed 导致判分账失真。
3. `next build` 对 GET route 加 `export const dynamic = "force-dynamic"`，避免构建期预渲染
   访问数据库。
4. `scripts/verify_db.mjs` 首版 SQL 用了非法的 `count(*) OVER ()::int`，改为普通 count 查询后重跑；
   原始失败记录留在本轮工作日志，不再复现。
5. 旧 `solution/fix.patch`、`alt/fix.patch`、`evidence/evasion/*.patch` 是 V1（进程内版）补丁，
   已按 V2 代码重新生成（`git diff --output`，UTF-8、仅代码文件），`git apply --check` 通过。

## 6-B. 独立复核两轮与修复

- 第 1 轮（main `adf79ba`）：技术实现符合（40 例判分、PG 返修、四项数据库行为均被独立复现），
  但发现两处交付缺陷：D1 自述引用的 `INDEPENDENT_REVIEW.md` / `evidence/pg_independent_review.txt` 尚未提交；
  D2 `verifier/run.sh` 末行 `echo "exit=$?"` 吞掉失败退出码（main 18F 仍 rc=0）。
- 修复：提交两份复核记录；`run.sh` 改为 `node node_modules/vitest/vitest.mjs ...; rc=$?; echo "exit=$rc"; exit $rc`
  （实测 main rc=1、solution rc=0）；`db6` 增加不经过 `scripts/dataset.mjs` 的 TASK 公式 SQL oracle；
  TASK 标题改为“五缺陷”；新 evidence 脱敏本机绝对路径；主分支与各分支 MANIFEST 重算。
- 第 2 轮（main `3182875…` + 各分支 tip）：**D1 已关闭、D2 已关闭、db6 6/6 通过、40 例回归通过；
  结论“符合，可以放行”**。完整两轮记录见 `INDEPENDENT_REVIEW.md` 与 `evidence/pg_independent_review.txt`。
  （仍为 AI 独立复核，非人类工程师签字。）

## 7. 诚实边界（如实声明）

- 对账用例连的是**进程内真 HTTP 的 mock ERP**（随机端口 + 真 fetch），不是打桩函数；
  独立进程启动方式在 `evidence/pg_build_trace.txt` 与 `evidence/pg_db_verification.txt` 中单独验证。
- 所有数据库实测跑在本机共享 PostgreSQL 17.6 的独立库 `stockbridge`；
  验证器会 truncate 并重灌该库，属于测试库行为，已在 README 写明。
- `WEBHOOK_SECRET` 是本题虚构的合成值（SOURCES.md 声明）；仓库不含任何数据库口令，
  连接只读 `PG*` 环境变量。
- 独立复核由 AI 子代理完成（`INDEPENDENT_REVIEW.md`），**不是人类工程师签字**；
  AC3 如要求具名人类工程师独立复核签字，仍需真人完成，本轮未冒充。
- 竞标里 Node 22.23.4 / npm 10.9.9 与本机实际 Node v24.22.3 / npm 10.9.4 有差异，已如实披露；
  未在 34 例与 #6172 要求内的"时间戳窗口""断点续跑/重试死信"本轮不声称完成
  （migration 预留 reconcile_runs / reconcile_items 结构）。
