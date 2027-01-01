"use strict";
// تقريرا المواد اللذان ما زالا يُقرآن من الأمين المجمّد، يُبنيان من لقطة الإداري نفسها (قرار المالك 2026-12-13: الإداري
// المصدر الوحيد، ولا اعتماد تشغيلي على الأمين بعد الانتقال). الشكل نفسه الذي يقرؤه الموقع والتنبيه اليوم، فلا يتغيّر مستهلك:
//
//   item_sales   ← inventory_reports / ameen_item_sales (كان tools/push-item-sales.ps1)
//     صافي مبيع كل مادة في آخر 30 يوماً من كل فواتير البيع والمرتجع، ومنها المفرق بلا زبون. يقرؤه ترتيب تنبيه النفاد
//     (src/stock-alert-priority.js): saleQty، returnQty، saleInvoiceCount بالوحدة الأولى (Quant في الإداري بالوحدة الأولى).
//   item_details ← inventory_reports / ameen_item_details (كان tools/push-item-details.ps1)
//     توزيع رصيد كل مادة على المستودعات لزر معلومات الصنف في شاشة البيع. مستودع الأمانة مستبعد كما في تقرير المخزون
//     (mapping.stockExcludedStores)، والكمية بتعريف تقرير المخزون نفسه (stock_by_store). لا تكلفة هنا إطلاقاً.
//
// الهوية: مفتاح المادة هو item_guid نفسه في تقرير المخزون المنشور معهما (keyByItemId من buildEdariNativeStockRows):
// مربوطة ⇒ معرّف الأمين، وإلا edari-item:<Seq>. لا ربط بالاسم ولا تخمين.
// قراءة فقط: لا كتابة على الإداري ولا على الأمين.

const s = (v) => (v == null ? "" : String(v).trim());
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SALE = new Set(["sale", "sale_return"]);

// نفس Normalize-ItemName في tools/push-item-details.ps1 (المفتاح المطبّع بالاسم، والموقع يطبّع الاسم بنفسه أيضاً).
const NAME_ALIASES = Object.freeze({
  "كابتن بلاك كوين ازرق": "كابتن بلاك كور ازرق جديد",
  "كابتن بلاك كوين اسود": "كابتن بلاك كور اسود جديد",
});
function normalizeItemName(value) {
  let t = s(value).replace(/^\d{2,}\s*-\s*/u, "");
  t = t.replace(/[أإآ]/gu, "ا").replace(/ى/gu, "ي").replace(/ة/gu, "ه");
  t = t.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase();
  return NAME_ALIASES[t] || t;
}

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function rowsByKey(stock) {
  const byKey = new Map();
  for (const r of (stock && stock.rows) || []) byKey.set(s(r.item_guid), r);
  return byKey;
}

function needStock(stock) {
  if (!stock || !stock.ok || !stock.keyByItemId || !Array.isArray(stock.rows)) {
    const e = new Error("native stock rows with keyByItemId are required (same snapshot)");
    e.code = "NO_STOCK_KEYS";
    throw e;
  }
}

// invoices: عناصر adapter.getInvoicesChangedSince(null).items (كل الفواتير المؤرَّخة بأسطرها)؛ undated: عدد رؤوس البيع بلا تاريخ.
function buildEdariItemSales({ invoices, undatedSaleBills = 0, stock, date, windowDays = 30, now = Date.now() } = {}) {
  needStock(stock);
  if (!DAY.test(s(date))) throw new Error("date must be YYYY-MM-DD");
  if (!Number.isInteger(windowDays) || windowDays < 1) throw new Error("windowDays must be a positive integer");
  const fromDate = addDays(date, -(windowDays - 1));
  const byKey = rowsByKey(stock);
  const agg = new Map();
  const unknownItems = new Set();
  let bills = 0;
  for (const inv of invoices || []) {
    if (!SALE.has(inv.kind) || !DAY.test(s(inv.date)) || inv.date < fromDate || inv.date > date) continue;
    bills++;
    const isSale = inv.kind === "sale";
    for (const l of inv.lines || []) {
      const id = s(l.itemId).toLowerCase();
      const key = stock.keyByItemId[id];
      if (!key) { unknownItems.add(id); continue; }
      const qty = Number(l.qty);
      if (!Number.isFinite(qty)) throw new Error(`invoice ${s(inv.docId)}: bad qty`);
      const a = agg.get(key) || { saleQty: 0, returnQty: 0, sale: new Set(), ret: new Set() };
      if (isSale) { a.saleQty += qty; a.sale.add(s(inv.docId)); } else { a.returnQty += qty; a.ret.add(s(inv.docId)); }
      agg.set(key, a);
    }
  }
  const items = [];
  for (const [key, a] of agg) {
    const row = byKey.get(key) || {};
    items.push({
      itemGuid: key,
      name: s(row.item_name),
      unit1Name: s(row.unit1_name),
      unit2Name: s(row.unit2_name),
      unit2Factor: Number(row.unit2_factor) > 0 ? r3(row.unit2_factor) : 1,
      saleQty: r3(a.saleQty),
      returnQty: r3(a.returnQty),
      saleInvoiceCount: a.sale.size,
      returnInvoiceCount: a.ret.size,
    });
  }
  items.sort((x, y) => y.saleQty - x.saleQty || (x.itemGuid < y.itemGuid ? -1 : x.itemGuid > y.itemGuid ? 1 : 0));
  return {
    ok: true,
    problems: [],
    warnings: [...unknownItems].map((id) => ({ kind: "LINE_ITEM_NOT_IN_STOCK", edariItemId: id })),
    items,
    summary: {
      payloadVersion: 1,
      provider: "edari",
      windowDays,
      fromDate,
      toDate: date,
      billTypes: [1, 3],
      includesAnonymous: true,
      itemCount: items.length,
      bills,
      undatedSaleBills: Number(undatedSaleBills) || 0,
      syncedAt: new Date(now).toISOString(),
    },
  };
}

// المستودع المستبعد (مستودع الامانة) لا يدخل items إطلاقاً؛ يُرفع وحده في summary.separateStores لصفحته المستقلة.
function buildSeparateStores({ edariStock, stock, storeNames, excluded }) {
  return [...excluded].filter((id) => s(storeNames[id])).map((id) => {
    const totals = new Map();
    for (const r of edariStock || []) {
      if (s(r.storeId).toLowerCase() !== id) continue;
      const qty = Number(r.qty);
      if (!Number.isFinite(qty)) throw new Error(`edari stock ${s(r.itemId)}|${id}: bad qty`);
      const key = stock.keyByItemId[s(r.itemId).toLowerCase()];
      if (key) totals.set(key, (totals.get(key) || 0) + qty);
    }
    const items = [...totals].map(([itemGuid, qty]) => ({ itemGuid, qty: r3(qty) })).filter((x) => x.qty !== 0);
    return { name: s(storeNames[id]), items: items.sort((a, b) => (a.itemGuid < b.itemGuid ? -1 : 1)) };
  });
}

// edariStock: adapter.getStock() ({ itemId, storeId, qty })؛ storeNames: mapping.stores.
function buildEdariItemDetails({ edariStock, stock, storeNames = {}, excludedStores, now = Date.now() } = {}) {
  needStock(stock);
  if (!Array.isArray(excludedStores)) throw new Error("excludedStores must be an explicit array (even if empty)");
  const excluded = new Set(excludedStores.map((x) => s(x).toLowerCase()));
  const perKey = new Map();
  const unknownStores = new Set();
  for (const r of edariStock || []) {
    const store = s(r.storeId).toLowerCase();
    if (excluded.has(store)) continue;
    const qty = Number(r.qty);
    if (!Number.isFinite(qty)) throw new Error(`edari stock ${s(r.itemId)}|${store}: bad qty`);
    if (qty === 0) continue;
    const key = stock.keyByItemId[s(r.itemId).toLowerCase()];
    if (!key) continue;
    const name = s(storeNames[store]);
    if (!name) unknownStores.add(store);
    const m = perKey.get(key) || new Map();
    const label = name || `مستودع الإداري ${store}`;
    m.set(label, (m.get(label) || 0) + qty);
    perKey.set(key, m);
  }
  const items = [];
  for (const row of stock.rows) {
    const key = s(row.item_guid);
    const stores = [...(perKey.get(key) || new Map())]
      .map(([name, qty]) => ({ name, qty: r3(qty) }))
      .filter((x) => x.qty !== 0)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    items.push({
      key: normalizeItemName(row.item_name),
      itemGuid: key,
      num: s(row.item_code),
      name: s(row.item_name),
      unit2Factor: Number(row.unit2_factor) > 0 ? r3(row.unit2_factor) : 1,
      stores,
    });
  }
  if (!items.length) return { ok: false, problems: [{ kind: "NO_ITEMS" }], items: [] };
  return {
    ok: true,
    problems: [],
    warnings: [...unknownStores].map((id) => ({ kind: "STORE_WITHOUT_NAME", storeId: id })),
    items,
    summary: {
      source: "ameen_item_details",
      provider: "edari",
      item_count: items.length,
      with_stores: items.filter((x) => x.stores.length > 0).length,
      note: "stores_only_no_cost",
      // مستودعات شركة السنة النشطة (بلا المستبعدة): منها يعرف الموقع والبوت أي مستودع قائم وأيها يخص سنة مقفلة.
      storeNames: Object.entries(storeNames).filter(([id]) => !excluded.has(id)).map(([, name]) => s(name)).sort(),
      separateStores: buildSeparateStores({ edariStock, stock, storeNames, excluded }),
      generated_at: new Date(now).toISOString(),
    },
  };
}

module.exports = { buildEdariItemSales, buildEdariItemDetails, normalizeItemName };
