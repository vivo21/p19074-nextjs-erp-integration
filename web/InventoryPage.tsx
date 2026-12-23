"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * 库存同步台（初始 workspace）。
 * 契约（TASK.md §4）：库存行 div[data-row]；总数 [data-total]；
 * 对账报表 [data-report]；事件日志行 [data-log-row]，结果徽章 [data-outcome]；
 * 错误提示 role="alert"。
 * 修复版（alt-ref）：missing 用 [data-missing] 下的列表逐行展示——
 * 主实现是一行串，这里用 ul/li，同一契约两种排版都过。
 */

export interface StockRowView {
  sku: string;
  qty: number;
  version: number;
  updated_at: string;
}

export interface ReconcileReport {
  pages: number;
  rows: number;
  applied: number;
  skipped_stale: number;
  missing: string[];
}

export interface LogRow {
  event_id: string;
  type: string;
  outcome: "applied" | "duplicate" | "stale" | "rejected";
  at: string;
}

type FetchLike = (
  input: string,
  init?: { method?: string; signal?: AbortSignal }
) => Promise<Response>;

const ERROR_MESSAGES: Record<string, string> = {
  erp_unreachable: "无法连接 ERP，请稍后重试",
  erp_error: "ERP 返回异常，请稍后重试",
  server_error: "服务异常，请稍后重试",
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
      const [inv, log] = await Promise.all([
        doFetch("/api/inventory").then((r) => r.json()),
        doFetch("/api/webhook-log").then((r) => r.json()),
      ]);
      setItems(inv.items as StockRowView[]);
      setLogs(log.events as LogRow[]);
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

  return (
    <main>
      <h1>库存同步台</h1>
      {error ? <div role="alert">{error}</div> : null}
      <button type="button" onClick={() => void reconcile()}>
        立即对账
      </button>
      {report ? (
        <div data-report>
          页数 {report.pages} · 行数 {report.rows} · 更新 {report.applied} · 跳过{" "}
          {report.skipped_stale}
        </div>
      ) : null}
      {report ? (
        <div data-missing>
          缺失数量 {report.missing.length}
          <ul>
            {report.missing.map((sku) => (
              <li key={sku}>{sku}</li>
            ))}
          </ul>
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
