# 自查记录（19074 · V3，响应订单消息 #6484）

## 0. 消息核实与原状态

- 买家 #6484（bobo，2026-12-30T08:29:13Z）确认：留言 #6482 的 9f131b0d 等 6 个提交
  在 Node 22.23.4 / PostgreSQL 17.6 下两套实现各 40/40、重复事件/同版本/全量对账通过，
  基线 22/40、反例 37/38/38。买家指出三项未完成：
  ① 干净检出按 README 先 seed 会因 `pg` 未安装报 `ERR_MODULE_NOT_FOUND`，要求
  `npm ci` 移到 seed 前并同步所有入口/复验步骤/清单；
  ② 竞标承诺的 5 分钟时间窗、断点续跑、差异表、失败重试死信未实现（失败后整轮重来、
  两张表未实际写入），要求补题面、两套实现、判分用例，覆盖窗口内外、第二页中断后
  恢复不重复入账、耗尽重试后留档及再处理；若已书面确认缩减范围请给位置；
  ③ 现有独立审查是 AI，AC3 要工程师实际独立设计复核记录（角色/日期/受审提交/范围/
  发现/结论，可脱敏）。
- 平台复核：`GET /api/v1/problems/19074` 仍 `status=submitted`、`confirmed_contract=null`、
  `rework_count=0`、`latest_delivery_version=1`（V1 2878）；消息线程只有 #6172/#6482/#6484。
  未找到任何买家确认缩减范围的记录，本轮不以「上次技术测试」或旧 AC 为缩减依据；
  三项按 #6484 落实，③ 的真人工程师复核未伪造。

## 1. 本轮改动（对应 #6484）

1. **入口顺序**：所有文档/脚本头部统一为
   `createdb → psql 迁移 → npm ci → node scripts/seed.mjs → build → 判分`。
   修改 `README.md`、`TASK.md`、`TRAJECTORY.md`、`SELF-CHECK.md`、`EVIDENCE.md`，
   并核对 `verifier/run.sh` 与 `scripts/verify_db.mjs` 头部已为 `npm ci` 在 seed 前。
   `evidence/v3_fresh_clone.txt` 用干净 clone 实跑验证。
2. **5 分钟时间窗**：`server/config.ts` 增 `WEBHOOK_MAX_SKEW_SECONDS=300`；
   solution-ref 用 `node:crypto`、alt-ref 用 Web Crypto，均要求
   `X-ERP-Timestamp` 且对 `${timestamp}.${rawBody}` 验 HMAC；
   `|now-ts| <= 300` 接受，>300 返回 `401 timestamp_out_of_window`；
   缺/坏时间戳、缺/坏签名分别在业务前拒绝。题面 §2.1/§2.2 已写全错误码与优先级。
3. **断点续跑**：`migrations/001_sync.sql` 给 `reconcile_runs` 增加
   `cursor/last_error/attempts/max_attempts/dead_lettered_at/requeue_count`
   及状态约束，`reconcile_items` 支持 `pending` 与可空 ERP 字段；两套实现的
   `server/inventory.ts` 新增 `stageReconcilePage` 等实际写入方法，`route.ts`
   逐页暂存、从 cursor 继续。第 2 页 500 时首页只留 600 条 pending、库存不动，
   重试从 o600 继续、首页不重拉（p6/p7）。
4. **死信与再处理**：失败 `attempts+1`；3 次耗尽转 `dead_letter`，保留
   cursor/last_error/pending/dead_lettered_at，普通 POST 返回 409 且不再请求 ERP；
   `{action:"requeue",run_id}` 复用同一 run，`attempts=0/requeue_count+1`，
   从断点完成到 `done`，不重复入账（p8/p9）。
5. **差异表真实写入**：全部页到齐后单事务应用库存并结算 `reconcile_items`
   为 match/qty/version/qty_version/missing；`reconcile_runs.diff_count/missing/
   applied/skipped_stale/finished_at` 落库；GET 报表带 `diff_items`；页面展示
   `[data-diff]/[data-diff-row]`、`[data-dead-letter]` 与「重新处理死信」按钮
   （只 POST 一次 requeue）。p10/db7 直接 SQL 断言写入。
6. **verifier**：从 40 例扩到 **55 例 / 8 文件**：signature 12、reconcile 10、
   web 7、db 7，其余契约 6/回归 5/幂等 4/乱序 4 不变；p5 改为断言失败时
   库存不动且首页只留 pending 断点；`vitest.config.ts` 超时放宽到 120s
   （共享实例繁忙时 1800 行真库对账可能超过 30 秒，仅等待，不改断言/口径）。
7. **补丁**：`solution/fix.patch`、`alt/fix.patch`、三个 `evidence/evasion/*.patch`
   按 V3 代码重新生成；保留 `solution-ref`、`alt-ref`、三个 `evade-*` 分支与历史，
   未 force push、未改写旧提交。

## 2. 最终实测（Node 22.23.4 / npm 10.9.9 / PostgreSQL 17.6）

| 分支 | 实测 | 退出码 | 证据 |
| --- | --- | --- | --- |
| main 基线 | 31 failed / 24 passed (55) | 1 | `evidence/v3_vitest_main.txt` |
| solution-ref | 55 passed (55) | 0 | `evidence/v3_vitest_solution.txt` |
| alt-ref | 55 passed (55) | 0 | `evidence/v3_vitest_alt.txt` |
| evade-1 | 4 failed / 51 passed（s2/s3/s5/s12） | 1 | `evidence/v3_evasion_1.txt` |
| evade-2 | 2 failed / 53 passed（d4/db5） | 1 | `evidence/v3_evasion_2.txt` |
| evade-3 | 2 failed / 53 passed（t3/db5） | 1 | `evidence/v3_evasion_3.txt` |

- 实测代码提交：main `8733aa3ca9f58afd39f32661a016a4c15705a795`、
  solution-ref `e468076b66bcec4ab9beeb154de2f10fa3f4b719`、
  alt-ref `e1cc09bd54fc2db1d8878d65af154e14d9ce91b3`、
  evade-1 `1491908f1ad42ff93646d7b41b2a8dd6ab3b6b18`、
  evade-2 `9e129b539c9d8193867d4a2bb121c4114bc78330`、
  evade-3 `254a66a3eeb296f2e763e70dc6778af3d7e39d31`。
- 针对性：`evidence/v3_targeted_reconcile.txt` 中 signature 12/12、
  reconcile 10/10 全过；窗口内/外、s10–s12、p6–p10 原始输出在其中。
- 构建：`evidence/v3_builds.txt` 六分支 `tsc --noEmit` 与 `next build` 均 exit 0。
- 独立起服数据库实测：`evidence/v3_db_verification.txt`（seed → 串行/5 并发重复、
  同版本、全量对账；node=v22.23.4 pg=8.16.3 server=PostgreSQL 17.6）。
- 干净 clone 复验：`evidence/v3_fresh_clone.txt`（clone → psql 迁移 → npm ci →
  seed → 判分；不依赖本机 node_modules 缓存）。

## 3. 期望值/反例/数据库口径

- 种子与 ERP 数值由 TASK §1 公开公式直接得出：SKU-0001=29/v8、SKU-0005=36/v9、
  SKU-0059=82/v9、SKU-1200=66/v4、SKU-0008 历史后 500/v15、SKU-0010 69/v8、
  SKU-0012 24/v4；ERP SKU-0001=10/v23、SKU-1800=16/v30。db2 两次 reset 行哈希
  一致；db6 用 SQL `unnest` 与 TASK 公式 `generate_series` 独立比对，不依赖
  dataset 生成期望；p10 手工改库存构造 version/qty/missing 三类差异后直接 SQL 断言。
- 反例：evade-1 只查签名格式/不重算 HMAC（4F：s2/s3/s5/s12）；evade-2 去掉
  stock_set 的 event_id 幂等（2F：d4/db5）；evade-3 等版本也应用（2F：t3/db5）。
- 数据库实测：串行 applied→duplicate、ledger 1 行、SKU-0014 83/v10；
  5 并发 1 applied+4 duplicate、ledger 1 行、SKU-0015 14/v8；
  同 event_id duplicate、同版本新 event_id stale；全量对账 3 页/1800 行、
  diff=0、SQL diff=0/local_only=0、inventory=1800。

## 4. 来源、授权与边界

- `SOURCES.md` 保留：合成 3 供应商/1200 在库/1800 ERP、SEED=20261223、
  WEBHOOK_SECRET 为虚构合成值、依赖许可证、MIT 授权覆盖训练与改写。
- 仓库不含 PostgreSQL 口令/连接串/API key；连接只读 PG* 环境变量。
- `INDEPENDENT_REVIEW.md` 是 V2 的 AI 子代理历史复核（明确非人类签字），
  **不能替代 AC3 的工程师实际独立设计复核**。本轮没有实际工程师参与，
  因此没有伪造角色/日期/受审提交/发现/结论；AC3 仍待真人工程师在最终提交上复核。
- 其余边界：目录沿用 V1 根结构；`npm audit` 仍报 10 个依赖漏洞（未升级锁定版本）；
  verifier 放宽超时仅用于共享实例繁忙时的等待，不改变通过条件。
