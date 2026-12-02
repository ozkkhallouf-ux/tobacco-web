"use strict";
// صفوف المخزون من الإداري بشكل استعلام الأمين نفسه (tools/ameen-stock-query.sql)، لتمرّ على
// Build-InventoryReport في ameen-sync-agent.ps1 كما هي: قاعدة «قارب النفاد» واحدة، ومفاتيح الموقع
// (الاسم المطبَّع وitem_guid) لا تتغيّر.
//
// المصادر:
//   edariStock  صفوف getStock() من المحوّل { itemId (File13n.Seq), storeId (Mst), qty }
//   ameenItems  عناصر آخر تقرير مخزون من الأمين { itemGuid, itemCode, name, groupName, unit1Name, unit2Name, unit2Factor }
//               — منها الاسم والمجموعة والوحدات فقط، كي لا يتغيّر مفتاح أي مادة على الموقع.
//   mapResult   ناتج identity-map.validateMap؛ يُستعمل المعتمَد (approved) وحده.
//   excludedStores  مستودعات تُحسب صفراً (مستودع الأمانة، قرار المالك 2026-09-30) من edari-odbc.mapping.json.
//
// لا تقرير ناقص: أي مادة أمين بلا ربط معتمد، أو بطاقة إداري برصيد غير صفري لا تعود لمادة أمين، توقف
// البناء كله (ok=false بلا صفوف). تقرير ناقص كان سيُظهر مواد متوفرة على أنها نافدة ويطلق تنبيهات خاطئة.

const { resolve } = require("./identity-map");
const { QTY_TOLERANCE } = require("./comparator");

const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;

// صافي كل بطاقة إداري بعد تصفير المستودعات المستثناة (كما يفعل استعلام الأمين بسطر الأمانة).
function edariNetByItem(edariStock, excludedStores) {
  if (!Array.isArray(excludedStores)) throw new Error("excludedStores must be an explicit array (even if empty)");
  const excluded = new Set(excludedStores.map((x) => s(x).toLowerCase()));
  const perItem = new Map();
  for (const r of edariStock || []) {
    const id = s(r.itemId).toLowerCase();
    const store = s(r.storeId).toLowerCase();
    const qty = Number(r.qty);
    if (!Number.isFinite(qty)) throw new Error(`edari stock ${id}|${store}: bad qty`);
    const a = perItem.get(id) || { net: 0, positive: 0 };
    if (!excluded.has(store)) { a.net += qty; if (qty > 0) a.positive += qty; }
    perItem.set(id, a);
  }
  return perItem;
}

function buildEdariStockRows({ edariStock, ameenItems, mapResult, excludedStores } = {}) {
  const perItem = edariNetByItem(edariStock, excludedStores);
  if (!mapResult || !mapResult.ok) return { ok: false, rows: [], problems: [{ kind: "MAP_INVALID", errors: (mapResult && mapResult.errors) || [] }] };
  const problems = [];
  const rows = [];
  const used = new Set();
  for (const it of ameenItems || []) {
    const guid = s(it.itemGuid).toLowerCase();
    if (!guid) { problems.push({ kind: "NO_AMEEN_GUID", name: s(it.name) }); continue; }
    let edariId;
    try {
      edariId = resolve(mapResult, "item", guid).toLowerCase();
    } catch (err) {
      problems.push({ kind: err.code || "UNMAPPED", itemGuid: guid, name: s(it.name) });
      continue;
    }
    used.add(edariId);
    const a = perItem.get(edariId) || { net: 0, positive: 0 };
    rows.push({
      item_name: s(it.name),
      item_guid: guid,
      item_code: s(it.itemCode),
      group_name: s(it.groupName) || null,
      stock_qty: r3(a.net),
      stock_qty_net: r3(a.net),
      stock_qty_positive: r3(a.positive),
      unit1_name: s(it.unit1Name) || null,
      unit2_name: s(it.unit2Name) || null,
      unit2_factor: Number(it.unit2Factor) > 0 ? r3(it.unit2Factor) : 1,
    });
  }
  for (const [id, a] of perItem) {
    if (!used.has(id) && Math.abs(a.net) > QTY_TOLERANCE) problems.push({ kind: "EDARI_STOCK_UNCLAIMED", edariItemId: id, qty: r3(a.net) });
  }
  if (!rows.length && !problems.length) problems.push({ kind: "NO_ITEMS" });
  return problems.length ? { ok: false, rows: [], problems } : { ok: true, rows, problems: [] };
}

module.exports = { buildEdariStockRows, edariNetByItem };
