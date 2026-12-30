# 验收标准 ↔ 证据对照（19074 · V3，响应订单消息 #6484）

## 一、工单 AC 对照

| # | 验收标准（工单原文） | 对应证据 |
| --- | --- | --- |
| 1 | 一道完整的「Next.js 全栈·接口联调」题：任务说明、初始 workspace、参考解、verifier 齐全 | `TASK.md`（题面+签名时间窗/断点/死信/差异表协议+判分口径）；`TRAJECTORY.md`（3 轮轨迹，V3 为 55 例）；`main`（初始 workspace，D1–D4/F1 在位，PostgreSQL 17.6）；`solution-ref` + `solution/fix.patch`；`alt-ref` + `alt/fix.patch`；`migrations/001_sync.sql`、`scripts/seed.mjs`、`scripts/mock_erp.mjs`；`verifier/`（8 文件 55 例 + `run.sh`） |
| 2 | 环境能独立启动并稳定复现 | `evidence/v3_versions.txt`（Node 22.23.4 / npm 10.9.9 / PostgreSQL 17.6 / pg 8.16.3 / Next 15.5.31 / React 19.0.0）；`evidence/v3_fresh_clone.txt`（干净检出先 `npm ci` 再 `seed`，跑出判分账）；`evidence/v3_db_verification.txt`（独立起服 + SQL）；`evidence/v3_builds.txt`（六分支 tsc/build 全部 exit 0） |
| 3 | verifier 由工程师独立设计复核，覆盖功能与回归，含正确性检查，适用时含性能/交互 | 55 例覆盖契约/回归/签名窗口/幂等/乱序/对账断点/死信/差异表/前端，见 `evidence/v3_vitest_solution.txt` 与 `evidence/v3_targeted_reconcile.txt`。**AC3 的真人工程师独立设计复核记录尚未完成**：`INDEPENDENT_REVIEW.md` 仅是 V2 的 AI 子代理历史复核，不是实际工程师，不能作为本项完成证据。V3 所需角色/日期/受审提交/范围/发现/结论须由实际工程师在最终候选提交上填写；本轮未伪造，见 §三 |
| 4 | 不完整实现与规避测试不通过；不同正确实现均通过 | solution-ref **55/55**，alt-ref **55/55**；evade-1 **4F/51P**（s2/s3/s5/s12）、evade-2 **2F/53P**（d4/db5）、evade-3 **2F/53P**（t3/db5）；见 `evidence/v3_vitest_*.txt`、`evidence/v3_evasion_*.txt` 与 `evidence/evasion/*.patch` |
| 5 | 附来源与授权说明 | `SOURCES.md`（合成数据 SEED=20261223、依赖许可证、无真实数据、授权覆盖训练/改写） |

## 二、买家消息 #6484 逐条落实

| 买家要求（原文要点） | 落实与证据 |
| --- | --- |
| ① 干净检出照 README 先灌数会找不到 pg（ERR_MODULE_NOT_FOUND）；把 `npm ci` 放在 `seed` 前，并同步所有入口、复验步骤和清单 | 已改正并统一为 **建库 → 迁移 → `npm ci` → `seed` → 构建 → 判分**：`README.md`、`TASK.md`、`TRAJECTORY.md`、`SELF-CHECK.md`、`verifier/run.sh` 头部、`scripts/verify_db.mjs` 头部全部同步；干净 clone 复验 `evidence/v3_fresh_clone.txt`。仓库仍不含口令 |
| ② 中标方案列了 5 分钟时间窗、断点续跑、差异表和失败重试死信；补题面、两套实现和判分用例，含窗口内外、第二页中断后恢复不重复入账、耗尽重试后留档及再处理；若已确认缩减范围请给位置 | 已按约定补齐，未主张任何缩减范围确认（平台 `confirmed_contract=null`、本轮之前线程无此确认）。题面 `TASK.md §2.1/§2.3/§2.5` 与 `TRAJECTORY.md` 第 1/3 轮写清协议；solution-ref 与 alt-ref 均实现：时间戳参与 HMAC 与 ±300 秒窗口；逐页 `reconcile_items(pending)` + `cursor` 事务落库；第 2 页中断后从 `o600` 恢复；3 次失败 `dead_letter` 留档、普通 POST 409、`requeue` 再处理；`reconcile_items` 真实写入 `match/qty/version/qty_version/missing` 并随报表返回。证据：`verifier/signature.test.ts` s1–s12（s6/s7 窗口内，s8/s9 窗口外，s10–s12 头/时间戳篡改）、`verifier/reconcile.test.ts` p5–p10、`verifier/db.test.ts` db7、`evidence/v3_targeted_reconcile.txt`、`evidence/v3_vitest_solution.txt`、`evidence/v3_vitest_alt.txt`、`evidence/v3_db_verification.txt` |
| ③ 现有独立审查为 AI，AC3 要工程师实际独立设计复核记录，含角色、日期、受审提交、范围、发现和结论，可脱敏 | **尚未完成，属人工复核阻塞。** `INDEPENDENT_REVIEW.md` 已明确标注是 V2 的 AI 子代理历史记录、非人类签字；V3 没有实际工程师复核记录，不能填写虚构角色/日期/结论。候选提交与复验范围见本文件、`README.md` 和任务交接文件；需真人工程师在最终固定提交上完成独立复核后补记录 |

## 三、AC3 工程师复核状态（不得混淆）

- 现有 `INDEPENDENT_REVIEW.md` 是 V2（40 例）的 AI 子代理两轮复核历史，
  **不是工程师，不是本轮 V3 的 AC3 证据**。
- 本轮对 V3 的判分、边界、构建与数据库行为由 AI 执行程序化检查并给出原始输出，
  但 AC3 明确要求「工程师实际独立设计复核记录」。这不等于 AI 自审，也不能由
  实现方代签；角色、日期、受审提交、范围、发现、结论必须由实际独立工程师填写。
- 当前结论：**AC3 未满足，needs_user**；缺真实独立工程师复核。除此之外，
  #6484 的 ①② 已落实并推送，平台仍为 V1（2878）、未发起正式返工。

## 四、V3 判分账（原始输出索引）

| 场景 | 实测结果 | 文件 |
| --- | --- | --- |
| main（初始 workspace） | **31 failed / 24 passed (55)**，退出码 1 | `evidence/v3_vitest_main.txt` |
| solution-ref（参考解） | **55 passed (55)**，退出码 0 | `evidence/v3_vitest_solution.txt` |
| alt-ref（第二正确实现） | **55 passed (55)**，退出码 0 | `evidence/v3_vitest_alt.txt` |
| evade-1（只查签名格式/不重算 HMAC） | **4 failed / 51 passed**：s2/s3/s5/s12，退出码 1 | `evidence/v3_evasion_1.txt` |
| evade-2（stock_set 不设 event_id 幂等） | **2 failed / 53 passed**：d4/db5，退出码 1 | `evidence/v3_evasion_2.txt` |
| evade-3（等版本也应用） | **2 failed / 53 passed**：t3/db5，退出码 1 | `evidence/v3_evasion_3.txt` |
| 针对性窗口/断点/死信/差异表 | signature 12/12、reconcile 10/10，退出码 0 | `evidence/v3_targeted_reconcile.txt` |
| 六分支类型检查/构建 | `tsc --noEmit` exit 0、`next build` exit 0（main/solution/alt/evade-1/2/3） | `evidence/v3_builds.txt` |
| 独立起服 + 数据库实测 | 串行/5 并发重复各 ledger 1 行；同版本 stale；全量对账 diff=0、SQL diff=0/local_only=0 | `evidence/v3_db_verification.txt` |
| 干净 clone 复验 | 先 `npm ci` 再 seed，main 31F/24P、solution/alt 各 55P、evade 4F/2F/2F | `evidence/v3_fresh_clone.txt` |

**实测代码提交**（最终分支 tip 在其后只追加本文档/证据/清单，见订单回复与 `git ls-remote`）：

- main `8733aa3ca9f58afd39f32661a016a4c15705a795`
- solution-ref `e468076b66bcec4ab9beeb154de2f10fa3f4b719`
- alt-ref `e1cc09bd54fc2db1d8878d65af154e14d9ce91b3`
- evade-1 `1491908f1ad42ff93646d7b41b2a8dd6ab3b6b18`
- evade-2 `9e129b539c9d8193867d4a2bb121c4114bc78330`
- evade-3 `254a66a3eeb296f2e763e70dc6778af3d7e39d31`

## 五、V3 关键行为实测点

- **时间窗**（`verifier/signature.test.ts`）：s6 过去 60 秒、s7 未来 60 秒均 200；
  s8 过去 301 秒、s9 未来 301 秒均 401 `timestamp_out_of_window` 且库存不变
  且不写 ledger；s10 缺时间戳、s11 非整数时间戳、s12 改时间戳沿用旧签名分别
  401；s2/s3/s4 错密钥、篡改 body、格式伪造均 401；s5 证明验签失败不占幂等位。
- **第二页中断**（p6/p7）：第 2 页 500 → 502，run 为 `failed/attempts=1/pages=1/
  rows=600/cursor=o600`，`reconcile_items` 600 条 `pending`，库存仍 1,200 行且
  SKU-0001=29/v8；再次 POST 从 `cursor=o600` 继续，mock ERP 命中序列为
  `start,o600,o600,o1200`（首页只成功拉一次），终态 3 页/1800 行/1800 applied/
  diff=0，1800 条 `match` 且 distinct sku=1800、库存 1800 行。
- **耗尽重试与再处理**（p8/p9）：连续 3 次失败 → `dead_letter/attempts=3/
  pages=1/rows=600/cursor=o600/last_error 非空/dead_lettered_at 非空`，
  仍保留 600 条 pending，库存 1200；普通 POST 返回 409
  `reconcile_dead_letter` 且不再请求 ERP；`{action:"requeue",run_id}` 复用同一
  run，`requeue_count=1`、最终 `done` 且 1800 条 match、`dead_lettered_at` 保留、
  仅 1 个 run、库存 1800。
- **差异表**（p10/db7）：构造 `version/qty/missing` 三类后，`reconcile_items`
  逐 SKU 写入 `SKU-0001 version`、`SKU-0002 qty`、`SKU-9001 missing`；
  报表 `diff=2/missing=["SKU-9001"]`，总 1801 行/1798 match，库存 1801 行；
  db7 正常全量后 `reconcile_runs` 1 行 done、`reconcile_items` 1800 条 match、
  `cursor=null`。
- **数据库幂等/全量**（`evidence/v3_db_verification.txt`）：独立起服 solution-ref，
  串行两次 applied→duplicate，ledger 1 行，SKU-0014=83/v10；5 并发 1 applied+4
  duplicate，ledger 1 行，SKU-0015=14/v8；同 event_id 重放 duplicate，同版本
  新 event_id stale；全量对账 `pages=3/rows=1800/applied=1800/diff=0`，
  SQL `diff=0/local_only=0/inventory_count=1800`。

## 六、与竞标原文的对照（V3）

- 竞标 AC3 写「5 分钟时间窗」「断点续跑」、AC4 写「第二套正确实现」，
  竞标执行路径写「生成差异表并支持断点续跑」「失败重试死信」；V3 已补齐，
  且两套实现各 55 例全过。
- 竞标环境写 Node 22.23.4 / npm 10.9.9；V3 实际在 **Node 22.23.4 / npm 10.9.9**
  下复验，`evidence/v3_versions.txt`。
- 题包目录沿用 V1 的仓库根 `app/ server/ web/`（竞标示例写 `stockbridge/` 子目录）；
  这是历史交付结构，未改变题目/技术栈；本轮 #6484 未要求迁移目录。
- 用例数：竞标原写 31 例；V2 经买家技术测试认可 34 例并追加 db 实测到 40 例；
  V3 在买家 #6484 点名缺项上扩到 55 例。数量增加不缩减范围。
