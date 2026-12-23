// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { InventoryPage } from "../web/InventoryPage";
import { resetAll } from "./helpers";

beforeEach(() => resetAll());

const INV_BODY = {
  items: [
    { sku: "W-001", qty: 29, version: 8, updated_at: "2026-12-20T09:00:00Z" },
    { sku: "W-002", qty: 55, version: 2, updated_at: "2026-12-20T09:00:00Z" },
  ],
  total: 2,
};

const LOG_BODY = {
  events: [
    { event_id: "evt-w-a", type: "stock_delta", outcome: "duplicate", at: "2026-12-21T10:00:00Z" },
    { event_id: "evt-w-b", type: "stock_set", outcome: "stale", at: "2026-12-21T09:30:00Z" },
    { event_id: "evt-w-c", type: "stock_delta", outcome: "applied", at: "2026-12-21T09:00:00Z" },
  ],
};

const REPORT_BODY = {
  pages: 3,
  rows: 65,
  applied: 40,
  skipped_stale: 25,
  missing: ["W-071", "W-072", "W-073", "W-074", "W-075"],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFetch(opts: { failInventory?: boolean } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/inventory") {
      if (opts.failInventory) throw new TypeError("fetch failed");
      return jsonResponse(INV_BODY);
    }
    if (url === "/api/webhook-log") return jsonResponse(LOG_BODY);
    if (url === "/api/sync/reconcile") return jsonResponse(REPORT_BODY);
    return jsonResponse({ error: { code: "server_error" } }, 500);
  };
  return { calls, fetchImpl };
}

function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const rows = () => Array.from(document.querySelectorAll("[data-row]"));
const outcomeLabels = () =>
  Array.from(document.querySelectorAll("[data-outcome]")).map((e) => e.textContent);

describe("同步台页面", () => {
  it("f1 初始加载：库存行数与 [data-total] 一致", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    expect(rows()).toHaveLength(2);
    expect(document.querySelector("[data-total]")?.textContent).toBe("2");
    expect(rows()[0].textContent).toContain("W-001");
  });

  it("f2 点击对账：报表行显示页数/更新/跳过数量", async () => {
    const { calls, fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "立即对账" }));
    await flush();
    expect(calls.some((c) => c.url === "/api/sync/reconcile" && c.init?.method === "POST")).toBe(true);
    const report = document.querySelector("[data-report]")?.textContent ?? "";
    expect(report).toContain("3");
    expect(report).toContain("40");
    expect(report).toContain("25");
  });

  it("f3 报表必须列出 missing：缺失数量与 sku 都在页面上", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "立即对账" }));
    await flush();
    const missing = document.querySelector("[data-missing]");
    expect(missing).not.toBeNull();
    expect(missing?.textContent).toContain("5");
    expect(missing?.textContent).toContain("W-071");
    expect(missing?.textContent).toContain("W-075");
  });

  it("f4 事件日志按结果渲染中文徽章", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    expect(outcomeLabels()).toEqual(["重复事件", "旧快照", "已应用"]);
  });

  it("f5 库存接口故障 → role=alert 中文提示", async () => {
    const { fetchImpl } = makeFetch({ failInventory: true });
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("服务异常，请稍后重试");
  });
});
