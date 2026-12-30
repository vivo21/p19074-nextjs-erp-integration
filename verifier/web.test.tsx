// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InventoryPage } from "../web/InventoryPage";

const INV_BODY = {
  items: [
    { sku: "SKU-0001", qty: 29, version: 8, updated_at: "2026-12-23T00:00:00.000Z" },
    { sku: "SKU-0002", qty: 55, version: 2, updated_at: "2026-12-23T00:00:00.000Z" },
  ],
  total: 2,
};

const LOG_BODY = {
  events: [
    { event_id: "evt-w-b", type: "stock_set", outcome: "stale", at: "2026-12-23T08:05:00.000Z" },
    { event_id: "evt-w-c", type: "stock_delta", outcome: "applied", at: "2026-12-23T08:00:00.000Z" },
  ],
};

const DONE_REPORT = {
  run_id: 12,
  status: "done",
  attempts: 0,
  requeue_count: 0,
  pages: 3,
  rows: 1800,
  applied: 1795,
  skipped_stale: 5,
  missing: ["SKU-9001", "SKU-9002"],
  diff: 1,
  diff_items: [
    {
      sku: "SKU-0001",
      erp_qty: 10,
      erp_version: 23,
      local_qty: 10,
      local_version: 999,
      diff_kind: "version",
    },
    {
      sku: "SKU-9001",
      erp_qty: null,
      erp_version: null,
      local_qty: 42,
      local_version: 7,
      diff_kind: "missing",
    },
  ],
};

const DEAD_REPORT = {
  run_id: 9,
  status: "dead_letter",
  attempts: 3,
  requeue_count: 0,
  pages: 1,
  rows: 600,
  applied: 0,
  skipped_stale: 0,
  missing: [],
  diff: 0,
  diff_items: [],
};

const DONE_AFTER_RETRY = {
  ...DONE_REPORT,
  run_id: 9,
  status: "done",
  attempts: 0,
  requeue_count: 1,
  missing: [],
  diff: 0,
  diff_items: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFetch(
  opts: { failInventory?: boolean; latest?: unknown; postResult?: unknown } = {}
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/inventory") {
      if (opts.failInventory) throw new TypeError("fetch failed");
      return jsonResponse(INV_BODY);
    }
    if (url === "/api/webhook-log") return jsonResponse(LOG_BODY);
    if (url === "/api/sync/reconcile") {
      if (init?.method === "POST") return jsonResponse(opts.postResult ?? DONE_REPORT);
      return jsonResponse(opts.latest ?? null);
    }
    return jsonResponse({ error: { code: "server_error" } }, 500);
  };
  return { calls, fetchImpl };
}

function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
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
    expect(rows()[0].textContent).toContain("SKU-0001");
  });

  it("f2 点击对账：报表显示页数/行数/更新/跳过数量", async () => {
    const { calls, fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "立即对账" }));
    await flush();
    expect(
      calls.some(
        (c) => c.url === "/api/sync/reconcile" && c.init?.method === "POST" && !c.init?.body
      )
    ).toBe(true);
    const report = document.querySelector("[data-report]")?.textContent ?? "";
    expect(report).toContain("3");
    expect(report).toContain("1800");
    expect(report).toContain("1795");
    expect(report).toContain("5");
  });

  it("f3 报表必须列出 missing：缺失数量与 sku 都在页面上", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "立即对账" }));
    await flush();
    const missing = document.querySelector("[data-missing]");
    expect(missing).not.toBeNull();
    expect(missing?.textContent).toContain("2");
    expect(missing?.textContent).toContain("SKU-9001");
    expect(missing?.textContent).toContain("SKU-9002");
  });

  it("f4 事件台账按结果渲染中文徽章", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    expect(outcomeLabels()).toEqual(["旧快照", "已应用"]);
  });

  it("f5 库存接口故障 → role=alert 中文提示", async () => {
    const { fetchImpl } = makeFetch({ failInventory: true });
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("服务异常，请稍后重试");
  });

  it("f6 差异表渲染：展示差异数与逐 SKU 差异行（含 missing）", async () => {
    const { fetchImpl } = makeFetch();
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "立即对账" }));
    await flush();
    const diff = document.querySelector("[data-diff]");
    expect(diff).not.toBeNull();
    expect(diff?.textContent).toContain("差异数 1");
    const diffRows = Array.from(document.querySelectorAll("[data-diff-row]")).map(
      (el) => el.textContent ?? ""
    );
    expect(diffRows).toHaveLength(2);
    expect(diffRows[0]).toContain("SKU-0001");
    expect(diffRows[0]).toContain("版本差异");
    expect(diffRows[1]).toContain("SKU-9001");
    expect(diffRows[1]).toContain("本地多出");
  });

  it("f7 死信重试按钮：展示并仅提交一次 requeue，成功后刷新为 done", async () => {
    const { calls, fetchImpl } = makeFetch({
      latest: DEAD_REPORT,
      postResult: DONE_AFTER_RETRY,
    });
    render(<InventoryPage fetchImpl={fetchImpl} />);
    await flush();
    const retry = screen.getByRole("button", { name: "重新处理死信" });
    expect(document.querySelector("[data-dead-letter]")?.textContent).toContain("3");

    fireEvent.click(retry);
    await flush();
    const posts = calls.filter(
      (c) => c.url === "/api/sync/reconcile" && c.init?.method === "POST"
    );
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0].init?.body))).toEqual({ action: "requeue", run_id: 9 });
    expect(document.querySelector("[data-dead-letter]")).toBeNull();
    const report = document.querySelector("[data-report]")?.textContent ?? "";
    expect(report).toContain("1800");
  });
});
