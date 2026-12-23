/**
 * 联调配置。
 * ERP_BASE_URL：mock ERP 服务地址（本地起服或 verifier 进程内随机端口都靠它）。
 * WEBHOOK_SECRET：ERP 推 webhook 的 HMAC 共享密钥。这是练习题为合成场景虚构的值，
 * 不是任何真实系统凭证（见 SOURCES.md）；生产形态会从环境变量注入。
 */
/** 运行时读取：verifier 会先起进程内 ERP 再改这个环境变量。 */
export function erpBaseUrl(): string {
  return process.env.ERP_BASE_URL ?? "http://127.0.0.1:3131";
}

export const WEBHOOK_SECRET =
  process.env.ERP_WEBHOOK_SECRET ?? "whsec_synthetic_20261226_4f2c";

/** 对账分页参数：跟随 ERP 的 next_cursor 直到取完，最多 maxPages 页兜底。 */
export const RECONCILE_PAGE_SIZE = 25;
export const RECONCILE_MAX_PAGES = 20;
