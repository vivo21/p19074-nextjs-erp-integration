# 验收标准 ↔ 证据对照（19074）

| # | 验收标准（工单原文） | 对应证据 |
| --- | --- | --- |
| 1 | 任务说明、初始 workspace、参考解、verifier 齐全 | `TASK.md`（题面+协议+判分口径）；`main`（初始 workspace，D1–D4/F1 在位）；`solution-ref` 分支与 `solution/fix.patch`（参考解）；`verifier/`（7 文件 33 例 + `run.sh`） |
| 2 | 环境能独立启动并稳定复现 | `evidence/7_npm_ci.txt`（npm ci exit 0）；`evidence/9_build_types{,_solution,_alt}.txt`（三分支 next build exit 0，含类型检查）；`evidence/8_independent_boot.txt`（erp-mock :3131 + next start :3125 两进程，main 症状链与 solution 修复链各 9 步 curl 实测回显）；`evidence/10_fresh_clone.txt`（全新空目录 clone 复现全部判分账）；`evidence/versions.txt` |
| 3 | verifier 由工程师独立设计复核，覆盖功能与回归，含正确性检查，适用时含性能/交互 | 契约 6 例（c1–c6：回显结构、状态码、错误码、日志可见性）+ 回归 5 例（r1–r5：种子公式回算、delta/set 生效、事件隔离、日志顺序）+ 正确性 13 例（s1–s5 签名、d1–d4 幂等含并发三发、t1–t4 版本乱序）+ 对账 4 例（p1–p4：连 mock ERP 的进程内真 HTTP，游标翻页、missing 集合、二次对账、故障原子性）+ 前端交互 5 例（f1–f5：jsdom，报表/缺失清单/日志徽章/错误映射）；设计口径见 TASK.md §4 |
| 4 | 不完整实现与规避测试不通过；不同正确实现均通过 | `solution-ref`=33/33（`evidence/2_solution_vitest.txt`）；`alt-ref`=33/33（`evidence/3_alt_vitest.txt`，Web Crypto 验签 + 「事件日志即幂等账本」另一路线）；`evade-1/2/3` 分别 3 failed/30 passed、1/32、1/32 且精确命中 s2·s3·s5 / d4 / t3（`evidence/evasion/evasion-*_vitest.txt` + 对应弱化补丁）；补丁路径复验：main 打 `solution/fix.patch`（或 alt）判分账与分支一致，`solution + evasion-N` 链复现反例账（`evidence/10_fresh_clone.txt`） |
| 5 | 附来源与授权说明 | `SOURCES.md`（构建来源、虚构凭证声明、许可证表当场回读、无真实数据） |

## 判分账（原始输出索引）

| 场景 | 期望 | 文件 |
| --- | --- | --- |
| main（初始 workspace） | 13 failed / 20 passed (33)，挂 s2/s3/s4+d1/d2/d4+t1/t3/t4+p1/p2/p3+f3 | `evidence/1_baseline_vitest.txt` |
| solution-ref | 33 passed | `evidence/2_solution_vitest.txt` |
| alt-ref | 33 passed | `evidence/3_alt_vitest.txt` |
| evade-1（只查签名格式不重算） | 3 failed / 30 passed，挂 s2 s3 s5 | `evidence/evasion/evasion-1-signature-format-only_vitest.txt` |
| evade-2（stock_set 不设幂等） | 1 failed / 32 passed，挂 d4 | `evidence/evasion/evasion-2-set-no-dedup_vitest.txt` |
| evade-3（版本比较写成 `<`） | 1 failed / 32 passed，挂 t3 | `evidence/evasion/evasion-3-equal-version-applied_vitest.txt` |

## 判定要点（为什么这套 verifier 拦得住）

- **签名失败的副作用**：s5 专拦「先记 event_id 再验签」的排序型假修复——
  验签失败若占用幂等位，之后的合法重推会被吞成 duplicate。
- **duplicate 与 stale 的语义分离**：d4 用同 event_id 的 stock_set 重放，
  把「已处理过」与「旧快照」分开——只靠版本比较冒充幂等（evade-2）过不了。
- **等版本重传**：t3 把 `<=` 写成 `<` 的偷换（evade-3）当场露馅。
- **对账原子性**：p4 在“第一页就断”的路径上验证库存不被改动；
  p3 的二次对账 0 applied / 65 stale 依赖 `<=` 语义，与 t3 呼应。

## verifier 稳定性说明（如实记录）

- `vitest.config.ts` 自脚手架起即用 `pool: "threads"`：姊妹单 18954 在
  Windows 上实测 `pool:"forks"` 偶发 EPERM（写系统临时目录被拒）导致整个
  测试文件不被收集，本单沿用已验证的配置。本仓库基线连跑、solution/alt
  双跑、三 evade 各跑，判分账全部稳定复现。
- 期望值不取自实现：种子与台账数值按 TASK §1 公式手算 + 脚本独立回算；
  `missing` 集合由两份 JSON 的程序化集合差验证；pages=3 由 65÷25 上取整独立推出。
