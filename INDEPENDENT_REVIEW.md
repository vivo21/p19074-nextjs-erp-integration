# 独立复核记录（19074 · V2 PostgreSQL 返修，历史）

> **V3（订单消息 #6484）状态：本文件是 V2（40 例）的 AI 复核历史记录，不是 V3 的 AC3 证据。**
> 买家 #6484 明确要求「工程师实际独立设计复核记录」；实际工程师复核尚未完成，
> 本文件不得被当作已完成，也不得冒充人类工程师签字。V3 的工程师记录须另行由
> 实际独立工程师在最终提交上填写角色、日期、受审提交、范围、发现与结论。

> **性质声明：本记录来自独立 AI 子代理（与实现者不同的会话上下文）的独立复核，不是人类工程师签字，不冒充具名工程师。**
> 完整原始记录见 `evidence/pg_independent_review.txt`（复核方自行编写，含全部命令、原始输出摘要与发现）。

## 第 1 轮复核（复核对象 main `adf79ba0e9016cf3754ff4c67f1c9ab8d7fe257a`）

- 复核方：独立 AI 子代理 `indep-reviewer`，2026-12-30 15:57–16:10（Asia/Shanghai）。
- 克隆方式：匿名 HTTPS `https://github.com/vivo21/p19074-nextjs-erp-integration.git`（未使用本地镜像，未看提交方结论作为事实）；
  首次默认 clone 因 `schannel: server closed abruptly` 失败，改用 HTTP/1.1 后 rc=0。
- 复核分支与 SHA：`solution-ref=58cd203568a9…`、`alt-ref=0c94b934ecc1…`、`evade-1=db5b4844cd0a…`、
  `evade-2=5b0b2331a63b…`、`evade-3=c12b2a519a2d…`；旧 V1 commit `bb87e091a7` 仍是 main 祖先（历史未 force push）。
- 独立测试库：`stockbridge_review_19074`（PostgreSQL 17.6），未修改 `stockbridge` / `postgres` 等库；
  Node v24.22.3、npm 10.9.4。

### 复核方自己实测的结果

| 项 | 结果 |
| --- | --- |
| 匿名 clone 可达 | 通过（HTTP/1.1 重试成功） |
| `npm ci` | rc=0，added 204 packages |
| 迁移 `001_sync.sql` ×2 | rc=0；5 表齐全、`ledger_event_id_uidx` 唯一索引存在，第二次仅 NOTICE existing |
| seed ×2 + `--reset` | 3 供应商 / 1200 inventory / 6 ledger / 2 stale；8 历史尝试、2 重复、1800 ERP、3 页 |
| main 基线 | 18 failed / 22 passed (40)，失败例 s2 s3 s4、d1 d2 d4、t1 t3 t4、p1 p2 p3 p5、f3、db3 db4 db5 db6 |
| solution/fix.patch | 40/40；`tsc --noEmit` rc=0；`next build` rc=0 |
| alt/fix.patch | 40/40；`tsc --noEmit` rc=0 |
| evasion-1 / 2 / 3 | 3F/37P（s2 s3 s5）/ 2F/38P（d4 db5）/ 2F/38P（t3 db5） |
| 串行重复 delta | applied → duplicate；ledger 1 行；SKU-0020 只加一次 |
| 10 并发同 event_id | 恰好 1 applied + 9 duplicate；ledger 1 行；SKU-0021 只加一次 |
| stock_set 重放/同版本 | 同 event_id duplicate 且 ledger 1 行；同版本不同 event_id stale，库存 4321/77 不变 |
| 全量对账 | pages=3 rows=1800 applied=1800 skipped_stale=0 missing=[] diff=0；SQL unnest 逐 SKU diff=0、local_only=0；再按 TASK 公式 `generate_series` 独立生成 1800 行比对 diff=0；第二次 0 applied/1800 stale |
| 追加并发 | 10 个不同 event_id 并发写同一 SKU 无丢更新；10 个不同 SKU 并发全部正确；两个 Next 进程并发同 event_id 仍 1 applied/9 duplicate |
| 对账失败原子性 | 自建 flaky ERP：第 2 页 500 → 502 且 DB 不变；第 2 页 version=0 触发约束错误 → 500 且事务整体回滚、DB 不变 |
| MANIFEST | main 81/81 通过；各分支 tip 各自 81/81 通过；LF 内容 |
| 敏感信息 | 口令/连接串/API key/token/私钥 0 命中（仅声明的虚构 `whsec_` 合成值） |

### 第 1 轮发现的可复现缺陷（已逐条修复）

1. **D1（中）自述引用的独立复核记录不存在**：`README.md`/`EVIDENCE.md`/`SELF-CHECK.md` 引用了
   `INDEPENDENT_REVIEW.md` 与 `evidence/pg_independent_review.txt`，但当时尚未提交。
   → 修复：本轮提交本文件与 `evidence/pg_independent_review.txt` 本体，并更新 MANIFEST。
2. **D2（低—中）`verifier/run.sh` 吞掉失败退出码**：旧脚本最后 `echo "exit=$?"` 使脚本进程退出码恒为 0，
   main 基线 18 failed 也会被自动判分误读为通过。
   → 修复：改用 `node node_modules/vitest/vitest.mjs run --reporter=verbose`，捕获 `rc=$?` 后 `exit $rc`；
   实测 main `bash verifier/run.sh` 退出码 **1**（18F/22P），`git apply solution/fix.patch` 后退出码 **0**（40/40）。
3. **观察项（不判违约）**：verifier 的期望列一部分与 mock ERP/seed 同源（`scripts/dataset.mjs`）。
   → 改进：`db6` 增加**不经过 dataset.mjs** 的独立 oracle——直接在 SQL 里按 `TASK.md §1` 公式用
   `generate_series(1,1800)` 生成 1,800 行期望值，与 `inventory` 逐 SKU 比对，同时检查本地多余行；
   复核方自己也已用 TASK 公式独立比对 diff=0。另修正 TASK 标题「四缺陷」为「五缺陷」。
4. 其他观察（不改判）：`verifier` 的 `run.sh` 依赖 PATH 中有 node（README/TASK 已写明）；
   `reconcile_runs/reconcile_items` 暂未写入（EVIDENCE §五已披露“断点续跑/重试死信”不在本轮范围）；
   `npm audit` 报 10 个依赖漏洞（未改动锁定版本以免破坏可复现性，如实记录）。

### 第 1 轮结论

- 技术实现（PostgreSQL 返修、40 例判分账、#6172 四项数据库行为）：**符合**，未发现功能缺陷。
- 交付物整体（当时 HEAD）：**不符合**，因 D1、D2 两项交付缺陷，复核方建议暂不放行。
- 修复后复验：见下节（复核方已在第 2 轮独立复验通过）。

## 第 2 轮复核（修复后，复核对象 main `3182875bd9dfb47a1d9a4a208af46a3a5b358eec`）

复核方在 `git fetch` 快进到最新提交后独立复验（各分支 tip：`solution-ref=6c7107f85fca…`、
`alt-ref=6efaecee10bc…`、`evade-1=a5090b9111de…`、`evade-2=4ef2065140d7…`、
`evade-3=ca40f7e98841…`）；复核结束再次 `ls-remote` 时本机到 github.com:443 连接超时，
远端 tip 以本轮 fetch 时确认的 SHA 为准（网络环境限制，非仓库缺陷）。

- **D1 已关闭**：`INDEPENDENT_REVIEW.md` 与 `evidence/pg_independent_review.txt` 已在 main 与 5 个分支存在并列入
  MANIFEST；`evidence/pg_independent_review.txt` 与复核方第 1 轮原始记录逐行对比 770 行 = 770 行，
  14 个差异块全部只是本机绝对路径脱敏（无实质内容改动、无伪造）。
- **D2 已关闭**：真实执行 `bash verifier/run.sh`（node 在 PATH）的进程退出码——
  main 基线 **1**（18 failed / 22 passed）、main+solution **0**（40 passed）、main+alt **0**（40 passed）、
  solution+evasion-1/2/3 分别 **1**（3F/37P、2F/38P、2F/38P）；真实分支 tip 复跑一致。
- **db6 新公式 oracle 通过**：solution patch 上 `verifier/db.test.ts` 6/6 通过（db6 492ms）；
  全量 solution `bash verifier/run.sh` 40/40 rc=0，已包含不经过 `scripts/dataset.mjs` 的
  `generate_series(1,1800)` TASK 公式 SQL 比对。
- **回归与清单**：main/solution `tsc --noEmit` rc=0、`next build` rc=0；alt tsc rc=0；
  main 与 5 个分支 tip 的 MANIFEST 均 **83/83、bad=0、missing=0、LF**；敏感信息扫描 0 命中
  （仅声明的虚构合成 `whsec_` 值）；未发现修复引入的新功能或阻断性缺陷。
- **非阻断观察（已在仓库处理/保留说明）**：旧 V1 证据保留历史路径（无凭证）；
  `reconcile_runs/reconcile_items` 未写入、DB 异常对账返回 500 空体、npm audit 10 个依赖漏洞 —
  均属第 1 轮已记录的非阻断项，详见 `EVIDENCE.md §五` 与 `SELF-CHECK.md §7`。
- **第 2 轮结论：符合，可以放行**（针对 main `3182875…` 及各分支 tip）；D1、D2 关闭，db6 通过，回归全部通过。

**边界再次声明**：以上两轮均为 AI 子代理独立复核，**不是人类工程师签字**；
AC3 若要求具名人类工程师独立复核签字，仍需真人完成。
