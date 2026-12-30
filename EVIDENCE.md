# 验收标准 ↔ 证据对照（19074 · V2 PostgreSQL 返修）

## 一、工单 AC 对照

| # | 验收标准（工单原文） | 对应证据 |
| --- | --- | --- |
| 1 | 一道完整的「Next.js 全栈·接口联调」题：任务说明、初始 workspace、参考解、verifier 齐全 | `TASK.md`（题面+协议+判分口径）；`TRAJECTORY.md`（3 轮轨迹）；`main`（初始 workspace，D1–D4/F1 在位，PostgreSQL 17.6 数据层）；`solution-ref` + `solution/fix.patch`（参考解）；`alt-ref` + `alt/fix.patch`（第二正确实现）；`migrations/001_sync.sql`、`scripts/seed.mjs`、`scripts/mock_erp.mjs`；`verifier/`（8 文件 40 例 + `run.sh`） |
| 2 | 环境能独立启动并稳定复现 | `evidence/pg_build_trace.txt`：DROP/CREATE DATABASE → `psql -f migrations/001_sync.sql` → `node scripts/seed.mjs` 两次幂等（3/1200/6/1800）→ 全新 clone `npm ci` exit 0 → `tsc --noEmit` → `next build` exit 0 → `scripts/mock_erp.mjs --port 4010` + `next start -p 3120` 两进程就绪（health rows=1800，inventory total=1200）；`evidence/pg_versions.txt`（Node v24.22.3 / npm 10.9.4 / pg 8.16.3 / Next 15.5.31 / React 19.0.0 / vitest 2.1.8 / PostgreSQL 17.6）；`evidence/pg_fresh_clone.txt`（全新 clone 复现全部判分账与构建） |
| 3 | verifier 由工程师独立设计复核，覆盖功能与回归，含正确性检查，适用时含性能/交互 | 契约 6（c1–c6）+ 回归 5（r1–r5）+ 签名 5（s1–s5）+ 幂等 4（d1–d4，含 3 并发）+ 乱序 4（t1–t4）+ 对账 5（p1–p5，进程内真 HTTP mock ERP，含第 2 页 500 的整轮作废）+ 前端 5（f1–f5，jsdom）+ **数据库实测 6（db1–db6，真 PostgreSQL）**；设计口径见 `TASK.md §4`。独立复核记录见 `INDEPENDENT_REVIEW.md`（AI 子代理独立复现；**非人类工程师签字**，未冒充真人） |
| 4 | 不完整实现与规避测试不通过；不同正确实现均通过 | `solution-ref`=40/40（`evidence/pg_vitest_solution.txt`）；`alt-ref`=40/40（`evidence/pg_vitest_alt.txt`，Web Crypto 验签 + `SELECT ... FOR UPDATE` 行锁后比较 + do/while 翻页）；`evade-1/2/3` 分别 3 failed/37 passed、2/38、2/38，精确命中 s2·s3·s5 / d4·db5 / t3·db5（`evidence/evasion/evasion-*_vitest.txt` + 对应弱化补丁）；补丁路径在全新 clone 上复验一致（`evidence/pg_fresh_clone.txt`） |
| 5 | 附来源与授权说明 | `SOURCES.md`（构建来源、合成数据 SEED=20261223、虚构凭证声明、pg/Next/React/vitest 等许可证表、无真实数据、MIT 授权覆盖训练与改写） |

## 二、买家订单消息 #6172 逐条对照

| 买家要求（原文要点） | 落实与证据 |
| --- | --- |
| `server/inventory.ts` 是进程内库存与日志，和签约 PostgreSQL 17.6、stockbridge、001_sync.sql、可复现 seed 有差异 | 已核实属实（V1 `bb87e091a7` 的 `server/inventory.ts` 是 `Map`/数组）；平台 `confirmed_contract=null`、线程只有 #6172，该变更**未经本单确认**。V2 已改为真实 PostgreSQL 17.6 库 `stockbridge`（pg 8 连接池），`server/inventory.ts` 全部读写 `inventory`/`ledger` 表 |
| 请补对应迁移、灌数与构建轨迹 | `migrations/001_sync.sql`（5 表 + `ledger.event_id` 唯一索引，可重复执行）；`scripts/seed.mjs`（固定 SEED=20261223：3 供应商、1,200 在库 SKU、1,800 ERP 行、8 条历史事件尝试 → 6 行台账 + 2 条重复被吞 + 2 条 stale）；`scripts/dataset.mjs`；构建轨迹 `evidence/pg_build_trace.txt`（建库→迁移→灌数→npm ci→tsc→build→独立起服） |
| 提供串行及并发重复事件只有一行 ledger 的数据库实测 | 串行：`verifier/db.test.ts db3`（两次同 event_id → applied+duplicate，`ledger` 1 行，SKU-0014 83/v10）；并发：`db4`（5 并发同 event_id → 1 applied + 4 duplicate，`ledger` 1 行，SKU-0015 14/v8）；独立起服实测 `evidence/pg_db_verification.txt` 第 1、2 节（响应体 + SQL 计数原始输出） |
| 同版本不重复入账 | `t3`（等版本 stock_set → stale，qty 29/v8 不动）；`db5`（同 event_id 重放 → duplicate 且台账 1 行；同版本不同 event_id → stale，库存保持 321/v12 未被 999 覆盖）；`evidence/pg_db_verification.txt` 第 3 节 |
| 全量对账差异为零 | `p1`（3 页 1800 行全应用，diff=0，SKU-0001=10/v23、SKU-1800=16/v30）；`p3`（第二次 0 applied / 1800 stale / diff=0）；`db6`（SQL `unnest` 逐 SKU 比对 ERP 1,800 行：`diff_rows=0`、`local_only_rows=0`）；`evidence/pg_db_verification.txt` 第 4 节（`sql_diff_rows=0`、`sql_local_only_rows=0`、inventory_count=1800） |
| 标注独立复核记录 | `INDEPENDENT_REVIEW.md` + `evidence/pg_independent_review.txt`：独立子代理在全新 clone 上自行迁移/灌数/构建/跑测/跑自建 SQL 与并发实验（含 10 并发同 event_id、跨进程并发、自建 flaky ERP）；第 1 轮发现 D1（复核记录未提交）与 D2（`run.sh` 吞退出码）后由提交方修复，第 2 轮复验 **D1/D2 已关闭、db6 新公式 oracle 通过、40 例回归全过，结论“符合，可以放行”**（针对 main `3182875…` 与各分支 tip）。明确标注为 **AI 独立复核，非人类工程师签字** |

## 二-B、复核对象与分支 commit（最终 SHA 以平台回复 / `git ls-remote` 为准）

| 分支 | 第 2 轮复核时的 tip | 说明 |
| --- | --- | --- |
| main | `3182875bd9dfb47a1d9a4a208af46a3a5b358eec` | 初始 workspace（PG 版）+ 迁移/灌数/40 例 verifier + 证据 + 独立复核记录；V1 `bb87e091a7` 仍是祖先 |
| solution-ref | `6c7107f85fcab6513f560d274a4a8480369162aa` | 参考解（40/40，`run.sh` rc=0），条件 upsert `WHERE inventory.version < EXCLUDED.version` |
| alt-ref | `6efaecee10bc4878268138552cae74ee4fd2d7df` | 第二正确实现（40/40），Web Crypto 验签 + `SELECT ... FOR UPDATE` 行锁后比较 |
| evade-1 | `a5090b9111de9633a0a8c35c584bc2e996a52312` | 只查签名格式不重算（3F/37P：s2 s3 s5） |
| evade-2 | `4ef2065140d7f2d9f171d8b8a33f5fb9c9a0f027` | stock_set 不设幂等（2F/38P：d4 db5） |
| evade-3 | `ca40f7e98841ebe682ff36a4830f6ab961cdebad` | 等版本也应用（2F/38P：t3 db5） |

第 2 轮复核针对上述 main `3182875…` 与分支 tip；此后仅在分支上追加**文档/证据/清单/分支 MANIFEST**
提交（运行时代码、verifier、迁移、seed、mock ERP 零改动，复核方已用
`git diff --stat ... -- app server scripts migrations web erp-mock solution alt` 为空确认）。
最终推送 tip 由平台回复消息与 `git ls-remote` 给出，代码语义与复核对象一致。

## 三、判分账（原始输出索引）

| 场景 | 期望 | 文件 |
| --- | --- | --- |
| main（初始 workspace，PG） | 18 failed / 22 passed (40)，挂 s2/s3/s4+d1/d2/d4+t1/t3/t4+p1/p2/p3/p5+f3+db3/db4/db5/db6 | `evidence/pg_vitest_main.txt` |
| solution-ref（PG 参考解） | 40 passed | `evidence/pg_vitest_solution.txt` |
| alt-ref（PG 第二实现） | 40 passed | `evidence/pg_vitest_alt.txt` |
| evade-1（只查签名格式不重算） | 3 failed / 37 passed，挂 s2 s3 s5 | `evidence/evasion/evasion-1-signature-format-only_vitest.txt` |
| evade-2（stock_set 不设幂等） | 2 failed / 38 passed，挂 d4 db5 | `evidence/evasion/evasion-2-set-no-dedup_vitest.txt` |
| evade-3（等版本也应用） | 2 failed / 38 passed，挂 t3 db5 | `evidence/evasion/evasion-3-equal-version-applied_vitest.txt` |
| 全新 clone（main→两实现→三 evade→构建） | 与分支判分账一致 | `evidence/pg_fresh_clone.txt`、`evidence/pg_npm_ci.txt` |
| 数据库实测（独立起服 + SQL） | 串行/并发重复各 1 行 ledger；同版本不入账；全量对账 diff=0 | `evidence/pg_db_verification.txt` |
| 各分支构建 | tsc exit 0，next build exit 0 | `evidence/pg_builds.txt`、`evidence/pg_build_trace.txt` |
| verifier/run.sh 退出码 | main rc=1（18F/22P）；solution/alt rc=0（40/40）；evade rc 均为 1 | `evidence/pg_build_trace.txt` §9、`evidence/pg_fresh_clone.txt` |
| 独立复核两轮 | 第 1 轮发现 D1/D2 → 修复 → 第 2 轮 D1/D2 关闭，结论“符合，可以放行” | `INDEPENDENT_REVIEW.md`、`evidence/pg_independent_review.txt` |

## 四、判定要点（为什么这套 verifier 拦得住）

- **验签失败的副作用**：s5 专拦「先记 event_id 再验签」的排序型假修复——验签失败若占用幂等位，之后合法重推会被吞成 duplicate。
- **duplicate 与 stale 的语义分离**：d4 / db5 用同 event_id 的 stock_set 重放，把「已处理过」与「旧快照」分开——只靠版本比较冒充幂等（evade-2）过不了。
- **等版本重传**：t3 / db5 把 `<=` 写成 `<` 的方向错误（evade-3）当场露馅。
- **数据库级并发**：d2 / db4 用 `Promise.all` 并发同 event_id，靠 `ledger.event_id` 唯一索引 + 事务内 `INSERT ... ON CONFLICT DO NOTHING` 只放行一个事务；`ledger` 行数直接 SQL 断言。
- **对账原子性**：p4 在第一页就断的路径上验证库存不被改动；p5 用第 1 页成功、第 2 页 500 的 mock 拦截「边翻页边写入」的半本同步，要求 502 且第 1 页数据也不得落库；p3 / db6 的二次对账与 SQL 逐 SKU 比对依赖 `<=`/`<` 语义与全量落库。

## 五、与竞标原文的差异/边界（如实披露）

- 买家 #6172 已认可 V1 的「34 项 + 双解 + 三类 evade」，本轮在其上新增 6 项真实 PostgreSQL 实测（总 40 例、8 个文件）；竞标原写「5 文件 31 例」，按买家最新明确要求与实际覆盖面为准。
- 竞标写 Node 22.23.4 / npm 10.9.9；本轮环境实际只有 Node v24.22.3 / npm 10.9.4（已实测 Next 15.5.31 + React 19 + pg 8.16.3 + vitest 2.1.8 全部通过，`evidence/pg_versions.txt`），如实披露版本差异。
- 竞标 AC3 里的「时间戳窗口」未出现在 V1 题面协议与 34 例中（买家已按 34 例验收），本轮保持同一协议，未新增该字段。
- 竞标提到的「断点续跑 / 重试死信」不在 V1 34 例与 #6172 点名的四项数据库实测内；`migrations/001_sync.sql` 预留了 `reconcile_runs`（含 cursor / last_error）与 `reconcile_items`（逐 SKU 差异）两张表，但本轮不声称已实现断点续跑或死信队列。
- 目录结构沿用 V1（应用在仓库根 `app/`、`server/`、`web/`），未改成竞标示例的 `stockbridge/` 子目录；买家 #6172 未要求改结构。
- AC3 的「工程师独立设计复核」：本轮提供 AI 子代理独立复核记录（`INDEPENDENT_REVIEW.md`），**未冒充人类工程师签字**；如买家要求具名人类工程师签字，仍需真人完成。
