# 来源与授权（19074）

## 1. 题目与全部代码的出处

- 题包（题面、初始 workspace、参考解、第二实现、verifier、证据、PostgreSQL 迁移与灌数脚本）
  由本单中标者从零构建，不取自任何真实生产系统，不含真实业务数据、凭证或个人信息。
- 种子数据为确定性合成：`SEED=20261223`，公式见 TASK.md §1 与 `scripts/dataset.mjs`
  （3 个合成供应商、1,200 个在库 SKU、1,800 条 ERP 远端库存、8 条历史事件尝试：
  2 条重复事件被唯一台账吞掉、2 条乱序旧版本记为 stale，均为整式取模生成），
  全部可离线复算，无任何真实商品、价格或供应商含义。
- `WEBHOOK_SECRET` 默认值为**本题虚构的合成串**
  （`whsec_synthetic_20261223_7a1e`，见 `server/config.ts`），
  不代表任何真实系统的凭证；生产系统应经环境变量注入。
- 数据库连接口令不写进仓库：`server/db.ts`、`scripts/seed.mjs`、`verifier/helpers.ts`
  只读 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` 环境变量；
  PostgreSQL 17.6 是本机共享测试实例，库名 `stockbridge`，不引入任何外部数据服务。
- mock ERP 的签名代签接口（`/erp/v1/sign`）仅为联调演示辅助，
  真实 ERP 不会提供该接口；本题用它演示端到端签名链，不引入任何第三方签名服务。
- 授权：交付物整体按 MIT 授权交付给平台与客户，允许改写加工，
  覆盖 AI 模型训练与评测用途。

## 2. 第三方依赖（node_modules，许可证当场回读 package.json）

| 包 | 版本 | 许可证 |
| --- | --- | --- |
| next | 15.5.31 | MIT |
| react / react-dom | 19.0.0 | MIT |
| pg | 8.16.3 | MIT |
| @types/pg | 8.23.1 | MIT |
| vitest | 2.1.8 | MIT |
| typescript | 5.7.2 | Apache-2.0 |
| jsdom | 26.0.0 | MIT |
| @testing-library/react | 16.1.0 | MIT |
| @testing-library/dom | 10.4.0 | MIT |
| @vitejs/plugin-react | 4.3.4 | MIT |
| @types/react | 19.0.2 | MIT |
| @types/react-dom | 19.0.2 | MIT |
| @types/node | 22.10.2 | MIT |

全部为 OSI 许可的公开 npm 包，版本由 `package.json` 精确钉死，
`npm ci` 依 `package-lock.json` 复现（见 evidence/pg_npm_ci.txt）。

PostgreSQL 本体（17.6，PostgreSQL License，OSI 认可）由客户/平台环境提供，
不作为代码随包分发，本仓库只含建表 SQL 与连接代码。

## 3. 参考协议

HMAC 签名头（`X-ERP-Signature: sha256=<hex>` 对原始 body 签名 + 常数时间
比较）、游标分页（opaque cursor + next_cursor）、事件幂等（`event_id` 唯一
索引 + `ON CONFLICT DO NOTHING`）与版本条件 upsert（`WHERE version <
EXCLUDED.version`）是 Stripe Webhooks / GitHub Webhooks / PostgreSQL 文档中
的通用工程惯例，本题按其**概念**自行实现，未复制任何第三方代码。
