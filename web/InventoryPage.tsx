"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * 库存同步台（初始 workspace）。
 * 契约（TASK.md §4）：库存行 div[data-row]；总数 [data-total]；
 * 对账报表 [data-report]；事件日志行 [data-log-row]，结果徽章 [data-outcome]；
 * 错误提示 role="alert"。
 * 联调缺陷 F1：对账报表只渲染数量，不展示 missing（ERP 台账缺失的在库 sku）。
 */

export interface StockRowView {
  sku: string;
  qty: number;
  version: number;
  updated_at: string;
}

export interface ReconcileReport {
  run_id: number;
  status: "running" | "failed" | "done" | "dead_letter";
  attempts: number;
  requeue_count: number;
  pages: number;
  rows: number;
  applied: number;
  skipped_stale: number;
  missing: string[];
  diff: number;
  diff_items: DiffItem[];
}

export interface DiffItem {
  sku: string;
  erp_qty: number | null;
  erp_version: number | null;
  local_qty: number | null;
  local_version: number | null;
  diff_kind: "pending" | "match" | "qty" | "version" | "qty_version" | "missing";
}

export interface LogRow {
  event_id: string;
  type: string;
  outcome: "applied" | "duplicate" | "stale" | "rejected";
  at: string;
}

type FetchLike = (
  input: string,
  init?: {
    method?: string;
    signal?: AbortSignal;
    headers?: Record<string, string>;
    body?: string;
  }
) => Promise<Response>;

const ERROR_MESSAGES: Record<string, string> = {
  erp_unreachable: "无法连接 ERP，请稍后重试",
  erp_error: "ERP 返回异常，请稍后重试",
  reconcile_dead_letter: "对账重试已耗尽，请先再处理死信",
  reconcile_not_dead_letter: "当前对账不在死信状态",
  reconcile_page_limit: "ERP 分页超过上限，已留档",
  server_error: "服务异常，请稍后重试",
};

const DIFF_LABELS: Record<DiffItem["diff_kind"], string> = {
  pending: "待判定",
  match: "一致",
  qty: "数量差异",
  version: "版本差异",
  qty_version: "数量与版本差异",
  missing: "本地多出",
};

const OUTCOME_LABELS: Record<LogRow["outcome"], string> = {
  applied: "已应用",
  duplicate: "重复事件",
  stale: "旧快照",
  rejected: "被拒绝",
};

export function InventoryPage({ fetchImpl }: { fetchImpl?: FetchLike }) {
  const doFetch = fetchImpl ?? ((u, init) => fetch(u, init));
  const [items, setItems] = useState<StockRowView[]>([]);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [report, setReport] = useState<ReconcileReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [inv, log, rec] = await Promise.all([
        doFetch("/api/inventory").then((r) => r.json()),
        doFetch("/api/webhook-log").then((r) => r.json()),
        doFetch("/api/sync/reconcile").then((r) => r.json()),
      ]);
      setItems(inv.items as StockRowView[]);
      setLogs(log.events as LogRow[]);
      setReport(rec && typeof rec === "object" && "run_id" in rec ? (rec as ReconcileReport) : null);
      setError(null);
    } catch {
      setError(ERROR_MESSAGES.server_error);
    }
  }, [doFetch]);

  useEffect(() => {
    void load();
  }, [load]);

  const reconcile = useCallback(async () => {
    try {
      const res = await doFetch("/api/sync/reconcile", { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        const code = body?.error?.code ?? "server_error";
      setError(ERROR_MESSAGES[code] ?? ERROR_MESSAGES.server_error);
        return;
      }
      setError(null);
      setReport((await res.json()) as ReconcileReport);
    } catch {
      setError(ERROR_MESSAGES.server_error);
    }
  }, [doFetch]);

  const retryDeadLetter = useCallback(async () => {
    if (!report || report.status !== "dead_letter") return;
    try {
      const res = await doFetch("/api/sync/reconcile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "requeue", run_id: report.run_id }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        const code = body?.error?.code ?? "server_error";
        setError(ERROR_MESSAGES[code] ?? ERROR_MESSAGES.server_error);
        return;
      }
      setError(null);
      setReport((await res.json()) as ReconcileReport);
    } catch {
      setError(ERROR_MESSAGES.server_error);
    }
  }, [doFetch, report]);

  return (
    <main>
      <h1>库存同步台</h1>
      {error ? <div role="alert">{error}</div> : null}
      <button type="button" onClick={() => void reconcile()}>
        立即对账
      </button>
      {report ? (
        <div data-report>
          对账 {report.pages} 页 {report.rows} 行：{report.applied} 行更新 /{" "}
          {report.skipped_stale} 行跳过 / 差异 {report.diff}
        </div>
      ) : null}
      {report && report.status === "dead_letter" ? (
        <div data-dead-letter>
          对账连续失败 {report.attempts} 次，已进入死信留档。
          <button type="button" onClick={() => void retryDeadLetter()}>
            重新处理死信
          </button>
        </div>
      ) : null}
      {report ? (
        <div data-missing>
          ERP 台账缺失 {report.missing.length} 个在库 sku：
          {report.missing.join("、")}
        </div>
      ) : null}
      {report ? (
        <div data-diff>
          差异数 {report.diff}
          {report.diff_items.map((it) => (
            <div key={`${it.sku}-${it.diff_kind}`} data-diff-row>
              {it.diff_kind === "missing"
                ? `${it.sku} · ${DIFF_LABELS[it.diff_kind]}（本地 ${it.local_qty} / v${it.local_version}）`
                : `${it.sku} · ${DIFF_LABELS[it.diff_kind]}（本地 ${it.local_qty} / v${it.local_version} → ERP ${it.erp_qty} / v${it.erp_version}）`}
            </div>
          ))}
        </div>
      ) : null}
      <div data-total>{items.length}</div>
      <div data-inventory>
        {items.map((it) => (
          <div key={it.sku} data-row>
            {it.sku} · 库存 {it.qty} · v{it.version}
          </div>
        ))}
      </div>
      <div data-log>
        {logs.map((l, i) => (
          <div key={`${l.event_id}-${i}`} data-log-row>
            <span data-outcome>{OUTCOME_LABELS[l.outcome]}</span> {l.event_id}
          </div>
        ))}
      </div>
    </main>
  );
}
