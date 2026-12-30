/**
 * 联调配置。
 * ERP_BASE_URL：mock ERP 服务地址（本地起服或 verifier 进程内随机端口都靠它）。
 * WEBHOOK_SECRET：ERP 推 webhook 的 HMAC 共享密钥。这是练习题为合成场景虚构的值，
 * 不是任何真实系统凭证（见 SOURCES.md）；生产形态会从环境变量注入。
 */
/** 运行时读取：verifier 会先起进程内 ERP 再改这个环境变量。 */
export function erpBaseUrl(): string {
  return process.env.ERP_BASE_URL ?? "http://127.0.0.1:4010";
}

export const WEBHOOK_SECRET =
  process.env.ERP_WEBHOOK_SECRET ?? "whsec_synthetic_20261223_7a1e";

/**
 * Webhook 签名时间窗（秒）：X-ERP-Timestamp 为 Unix 秒，签名原文是 `${timestamp}.${rawBody}`；
 * 与服务器当前时间相差超过 300 秒即拒绝（窗口含边界，±300 秒内接受）。
 */
export const WEBHOOK_MAX_SKEW_SECONDS = 300;

/** 对账分页参数：1800 行 / 每页 600 = 3 页；最多 20 页兜底防死循环。 */
export const RECONCILE_PAGE_SIZE = 600;
export const RECONCILE_MAX_PAGES = 20;

/** 同一个对账运行连续失败达到该次数后进入 dead_letter，需显式 requeue 再处理。 */
export const RECONCILE_MAX_ATTEMPTS = 3;
