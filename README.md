【单号 19074 · Next.js ERP webhook 对账题包（签名不重算 / 无幂等 / 快照不比版本 / 对账不跟游标）】delivering / 2026-12-24

一道完整的「Next.js 全栈·困难·接口联调」题：库存中心与 ERP 之间五处联调缺陷
（webhook 只查签名存在不重算 HMAC / 无 event_id 幂等 / stock_set 不比 version
旧快照回灌 / 对账只拉第一页且 missing 恒空 / 前端不渲染缺失清单），
修复方案与 34 例 verifier 齐全，mock ERP 为真 HTTP 分页服务。

## 目录结构

```
TASK.md                     题面：五处缺陷、签名/事件/对账协议、判分口径
server/inventory.ts         数据层：库存表 + 事件日志（进程内单例）
server/config.ts            WEBHOOK_SECRET / ERP_BASE_URL / 分页参数
erp-mock/                   mock ERP：真 HTTP handler（health/stock 游标分页/sign 代签）
app/                        Next 15 App Router：4 个 API route + 页面
web/InventoryPage.tsx       前端同步台（fetch + 契约属性）
verifier/                   判分器：vitest 7 文件 34 例（run.sh 一键跑）
solution/fix.patch          参考解补丁：重算 HMAC + 幂等位 + applySet + 游标翻页 + missing 渲染
alt/fix.patch               第二正确实现补丁：Web Crypto 验签 + 日志即幂等账本 + do/while 翻页
evidence/                   原始输出：判分账 + npm ci + build + 独立起服 curl 全链路
evidence/evasion/           三类“假修复”反证（挂 3/1/1 例）+ 弱化补丁
```

## 分支模型

- `main`：初始 workspace（五处缺陷都在），verifier 判分 **14 failed / 20 passed**，
  挂的正是 D1-D4/F1 对应案例（s2/s3/s4 + d1/d2/d4 + t1/t3/t4 + p1/p2/p3/p5 + f3）。
- `solution-ref`：参考解，**34 passed**。
- `alt-ref`：第二正确实现，**34 passed**（验签换 Web Crypto subtle、幂等换
  「事件日志即台账」、翻页换 do/while，与参考解完全不同的代码路径）。
- `evade-1/2/3`：三个弱化实现，分别 **3 failed / 31 passed**（挂 s2/s3/s5）、
  **1 failed / 33 passed**（挂 d4）、**1 failed / 33 passed**（挂 t3），
  证明 verifier 拦得住假修复。

补丁存放在 `main`：`solution/fix.patch`、`alt/fix.patch`、
`evidence/evasion/evasion-*.patch`（以 solution-ref 为基线），
在 main 上 `git apply solution/fix.patch` 即可复现参考解判分账。

## 快速跑通（本机，无外网依赖）

```bash
npm ci
bash verifier/run.sh                             # 期望 14 failed / 20 passed
git apply solution/fix.patch && npx vitest run   # 期望 34 passed
git checkout -- app server web
git apply alt/fix.patch && npx vitest run        # 期望 34 passed
git checkout -- app server web
git apply solution/fix.patch evidence/evasion/evasion-3-equal-version-applied.patch
npx vitest run                                   # 期望 1 failed / 33 passed（挂 t3）
```

独立起服演示（两个进程）：

```bash
node erp-mock/server.mjs &                       # :3131
ERP_BASE_URL=http://127.0.0.1:3131 npm start     # :3000
# curl 链见 evidence/8_independent_boot.txt
```
