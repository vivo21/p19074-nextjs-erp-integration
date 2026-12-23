# 自查记录（19074 · 交付前）

## 1. 判分账自洽性

基线 14 failed 与四处接口联调缺陷一一对应：

| 缺陷 | 基线失败例 | 说明 |
| --- | --- | --- |
| D1 签名不重算 | s2 s3 s4 | c5（无签名 401）基线过：骨架查了“存在”；重算缺失只在错签/篡改/格式伪造上露馅 |
| D2 无 event_id 去重 | d1 d2 d4 | d3（不同 event_id 都入账）基线过：本来就不去重 |
| D3 快照不比 version | t1 t3 t4 | t2（新版本被接受）基线过：无脑覆盖在新版本时表现正确 |
| D4 对账只拉一页、missing 恒空 | p1 p2 p3 p5 | p4（ERP 不可达 502）基线过：try/catch 骨架在；p5 挂：基线只拉第一页就写入并返回 200 |
| F1 前端不渲染 missing | f3 | f1/f2/f4/f5 基线过：页面其余行为是“不得破坏”项 |

通过 20 = 契约 6 + 回归 5 + s1 s5 + d3 + t2 + p4 + f1/f2/f4/f5。
初始 workspace 设计上把“看起来对”的部分（存在性验签、新版本入账、第一页对账、
页面骨架）都做出来了——这正是联调题的日常形态：缺陷藏在边界序列里。

## 2. 期望值不由实现自证

- 种子与 ERP 数值全部由 TASK §1 公开公式手算：W-001=29/8、W-005=36/9、
  W-059=82/9、W-075=13/4、W-073=58、ERP W-001=10/23、W-080=49/29；
  写测试前先手算，再用脚本独立回算核对（两处曾纠错：p18954 的 591 与
  本单 p2 的 58，均以公式回算为准）。
- missing=[W-071..W-075] 由两份 JSON 的集合差当场程序化验证（5 个），
  与断言一致。
- 对账 expected pages=3：65 行 ÷ limit 25 向上取整，独立于路由实现。
- d2 并发断言用 statuses 计数（一次 applied、两次 duplicate），
  不是“看起来没重复”的宽松断言。

## 3. 反例（假修复）口径

- evade-1（验签只查格式：前缀+长度）→ s2、s3、s5 挂（3 例）。
  s5 是实测发现比设计预期多抓的一例：假签名先占了幂等位，
  真签名重发反被吞成 duplicate——判分网比设计更紧，如实入账。
- evade-2（幂等只对 stock_delta 记账，stock_set 不设防）→ d4 挂（1 例）。
- evade-3（版本比较写成 `<`，同版本重传被应用）→ t3 挂（1 例）。
三个 evade 均基于 solution-ref 只改一处，其余 31/33/33 例全过。
另外基线本身就是“evade-0”：s5（验签失败不得占用幂等位）专门拦
“先记 event_id 再验签”的排序型假修复。

## 4. 分支与补丁两条路径等价

- 分支：solution-ref 34/34、alt-ref 34/34、evade-1/2/3 挂 3/1/1 例
  （31/33/33 passed）。
- 补丁：main 上 `git apply solution/fix.patch` → 34/34；alt 同；
  `solution/fix.patch + evasion-N.patch`（干净副本连跑）→
  3 failed/31、1/33、1/33，与分支判分账逐例一致。
- 全新空目录 clone：npm ci → 基线 → 两实现 → 三 evade → 补丁链全部复现
  （`evidence/10_fresh_clone.txt`，含 clone HEAD）。

## 5. 交付期修复记录

1. webhook 校验顺序初稿把 sku 校验放在类型分支之前，
   unknown type + 缺 sku 会先报 invalid_sku —— 调整为分支内校验（c3 语义准确）。
2. FetchLike 类型初版只有 signal，对账 POST 报 TS2353 —— 加 method 可选字段。
3. package.json name 从 18954 拷贝时 sed 没匹配上，改为本单名。
4. p2 的 W-073 期望初写 20，按公式回算应为 58 —— 期望值以当场回算为准。
5. vitest 池沿用 threads（p18954 已实证 forks 在 Windows 偶发 EPERM 丢测试文件）。
6. verifier 初稿 s3/d2/r4 引用了 W-002——在库种子只有奇数 sku + W-071..75，
   W-002 不在库，d2/s3 的失败形态失真（行不存在/被凭空创建）。
   三例改用 W-005（qty 36/v9，当场从种子 JSON 回读核对），
   基线判分账不受影响（当时 33 例口径仍 13 failed / 20 passed，失败名单逐例一致）。
7. 基线提交曾因缺 .gitignore 把 node_modules（13155 个文件）add 入库——
   补 .gitignore（node_modules/、.next/、*.log）后 amend 重做基线，
   最终基线仅 32 个跟踪文件。
8. 复核轮：新增 p5（第 2 页 500 的 mock）补上「任何一页失败整轮作废」的覆盖，
   例数 33→34，基线 14F/20P，evade 通过数 31/33/33；证据与文档同步重跑。

## 6. 诚实边界（如实声明）

- 对账用例连的是**进程内真 HTTP 的 mock ERP**（随机端口 + 真 fetch），
  不是打桩函数；独立进程启动方式在 boot 演示里单独验证（`evidence/8_independent_boot.txt`）。
- WEBHOOK_SECRET 是本题虚构的合成值（SOURCES.md 声明），不代表任何真实凭证；
  签名算法 HMAC-SHA256 over 原始字节 + `sha256=` 前缀，验证用常数时间比较。
- 幂等并发用例依赖 Node 单线程事件循环下“检查→记账”无 await 间隙的实现；
  真多进程部署需要库级唯一约束（TASK §4 已注明该口径）。
- 前端用例跑在 jsdom；对账按钮走注入 fetch，不依赖真实网络。
