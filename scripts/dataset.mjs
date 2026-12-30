// 确定性合成数据集（SEED=20261223）：
//   3 个供应商、1,200 个在库 SKU、1,800 条 ERP 远端库存、8 条历史事件尝试
//   （其中 2 条重复事件被唯一台账吞掉、2 条乱序旧版本被记为 stale）。
// 全部由整式公式生成，无任何真实商品 / 供应商 / 价格数据；可离线逐字节复算。
export const SEED = 20261223;
export const LOCAL_COUNT = 1200;
export const ERP_COUNT = 1800;
export const HISTORY_ATTEMPT_COUNT = 8;

export const SUPPLIERS = [
  { id: "SUP-01", name: "北辰日用（合成）", region: "华东" },
  { id: "SUP-02", name: "青禾家居（合成）", region: "华南" },
  { id: "SUP-03", name: "云帆百货（合成）", region: "华北" },
];

export function skuOf(i) {
  return `SKU-${String(i).padStart(4, "0")}`;
}

export function supplierIdOfSku(sku) {
  const m = /^SKU-(\d+)$/.exec(String(sku));
  const i = m ? Number(m[1]) : 1;
  const n = Math.max(1, i);
  return SUPPLIERS[(n - 1) % SUPPLIERS.length].id;
}

// 在库种子公式：qty=((i*4391) mod 97)+3，version=((i*7) mod 9)+1
export function localBase(i) {
  return {
    sku: skuOf(i),
    supplier_id: SUPPLIERS[(i - 1) % SUPPLIERS.length].id,
    qty: ((i * 4391) % 97) + 3,
    version: ((i * 7) % 9) + 1,
    updated_at: "2026-12-23T00:00:00.000Z",
  };
}

// ERP 台账公式：qty=((i*2141) mod 89)+5，version=((i*3) mod 11)+20
// i=1..1800：前 1,200 个覆盖全部在库 SKU，后 600 个是 ERP 新增 SKU。
export function erpRow(i) {
  return {
    sku: skuOf(i),
    supplier_id: SUPPLIERS[(i - 1) % SUPPLIERS.length].id,
    qty: ((i * 2141) % 89) + 5,
    version: ((i * 3) % 11) + 20,
  };
}

// 8 条历史事件尝试（按发生顺序）：
//   1 applied delta SKU-0007 +11    2 applied set SKU-0008 500 v15
//   3 stale   set SKU-0010 1 v3     4 duplicate（evt-hist-001 重投）
//   5 applied delta SKU-0011 -2     6 stale set SKU-0012 777 v4
//   7 duplicate（evt-hist-002 重投） 8 applied delta SKU-0013 +6
export const HISTORY_ATTEMPTS = [
  { event_id: "evt-hist-001", type: "stock_delta", sku: "SKU-0007", delta: 11 },
  { event_id: "evt-hist-002", type: "stock_set", sku: "SKU-0008", qty: 500, version: 15 },
  { event_id: "evt-hist-003", type: "stock_set", sku: "SKU-0010", qty: 1, version: 3 },
  { event_id: "evt-hist-001", type: "stock_delta", sku: "SKU-0007", delta: 11 },
  { event_id: "evt-hist-004", type: "stock_delta", sku: "SKU-0011", delta: -2 },
  { event_id: "evt-hist-005", type: "stock_set", sku: "SKU-0012", qty: 777, version: 4 },
  { event_id: "evt-hist-002", type: "stock_set", sku: "SKU-0008", qty: 500, version: 15 },
  { event_id: "evt-hist-006", type: "stock_delta", sku: "SKU-0013", delta: 6 },
];

/**
 * 纯函数生成整份种子（不触网、不读文件）。
 * 返回的 inventory 是应用完历史事件后的终态；ledger 只保留每个 event_id 的一行。
 */
export function buildSeed() {
  const inventory = new Map();
  for (let i = 1; i <= LOCAL_COUNT; i++) {
    const r = localBase(i);
    inventory.set(r.sku, r);
  }

  const erpRows = [];
  for (let i = 1; i <= ERP_COUNT; i++) erpRows.push(erpRow(i));

  const ledger = [];
  const attempts = [];
  const seen = new Set();
  const t0 = Date.parse("2026-12-23T08:00:00.000Z");

  for (let k = 0; k < HISTORY_ATTEMPTS.length; k++) {
    const a = HISTORY_ATTEMPTS[k];
    const at = new Date(t0 + k * 60000).toISOString();
    if (seen.has(a.event_id)) {
      attempts.push({ ...a, seq: k + 1, outcome: "duplicate", ledger_row: false, at });
      continue;
    }
    const cur = inventory.get(a.sku);
    let outcome = "applied";
    let payload;
    if (a.type === "stock_delta") {
      payload = { sku: a.sku, delta: a.delta };
      const base = cur ?? {
        sku: a.sku,
        supplier_id: supplierIdOfSku(a.sku),
        qty: 0,
        version: 0,
      };
      inventory.set(a.sku, {
        sku: a.sku,
        supplier_id: base.supplier_id,
        qty: base.qty + a.delta,
        version: base.version + 1,
        updated_at: at,
      });
    } else {
      payload = { sku: a.sku, qty: a.qty, version: a.version };
      if (cur && a.version <= cur.version) {
        outcome = "stale";
      } else {
        inventory.set(a.sku, {
          sku: a.sku,
          supplier_id: cur?.supplier_id ?? supplierIdOfSku(a.sku),
          qty: a.qty,
          version: a.version,
          updated_at: at,
        });
      }
    }
    seen.add(a.event_id);
    const row = {
      event_id: a.event_id,
      type: a.type,
      sku: a.sku,
      outcome,
      payload,
      at,
    };
    ledger.push(row);
    attempts.push({ ...a, seq: k + 1, outcome, ledger_row: true, at });
  }

  const stats = {
    seed: SEED,
    suppliers: SUPPLIERS.length,
    inventory: inventory.size,
    ledger: ledger.length,
    history_attempts: attempts.length,
    history_duplicate_attempts: attempts.filter((a) => a.outcome === "duplicate").length,
    history_stale_rows: ledger.filter((l) => l.outcome === "stale").length,
    erp_rows: erpRows.length,
    erp_pages_600: Math.ceil(erpRows.length / 600),
  };

  return {
    seed: SEED,
    suppliers: SUPPLIERS.map((s) => ({ ...s })),
    inventory: [...inventory.values()].sort((a, b) => a.sku.localeCompare(b.sku)),
    ledger,
    attempts,
    erpRows,
    stats,
  };
}
