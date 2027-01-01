// مبيعات الأصناف وتوزيع المستودعات من الإداري (حمولتا ameen_item_sales وameen_item_details). بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariItemSales, buildEdariItemDetails, normalizeItemName } = require("../lib/edari-item-reports.js");
const { buildEdariNativeStockRows } = require("../lib/edari-stock-rows.js");
const { validateMap } = require("../lib/identity-map.js");
const { buildArgs } = require("../workers/edari-report-publisher.js");

const DATE = "2026-12-13";
const NOW = Date.parse("2026-12-13T10:00:00Z");
const items = [
  { itemId: "5", code: "0005", name: "ماستر سليم أزرق", units: [{ unit: "كروز", factor: 1 }, { unit: "كرتونة", factor: 50 }] },
  { itemId: "6", code: "0006", name: "كابتن بلاك كوين ازرق", units: [{ unit: "كروز", factor: 1 }] },
];
const edariStock = [
  { itemId: "5", storeId: "1", qty: 100 },
  { itemId: "5", storeId: "3", qty: 40 },
  { itemId: "5", storeId: "4", qty: 999 }, // مستودع الأمانة: مستبعد
  { itemId: "6", storeId: "1", qty: 0 },
  { itemId: "6", storeId: "9", qty: 3 }, // مستودع بلا اسم في الخريطة
];
const stock = buildEdariNativeStockRows({ edariItems: items, edariStock, ameenItems: [], mapResult: validateMap([]), excludedStores: ["4"] });

const inv = (docId, kind, date, lines) => ({ docId, kind, date, lines: lines.map(([itemId, qty]) => ({ itemId, qty })) });

test("stock rows expose the published key of every Edari item", () => {
  assert.equal(stock.ok, true);
  assert.deepEqual(stock.keyByItemId, { 5: "edari-item:5", 6: "edari-item:6" });
});

test("item sales: 30-day window ending on the report date, sale minus return, distinct bills, all channels", () => {
  const invoices = [
    inv("1", "sale", "2026-12-13", [["5", 10], ["5", 5]]), // سطران للمادة نفسها = فاتورة واحدة
    inv("2", "sale", "2026-11-14", [["5", 20]]), // أول يوم في النافذة
    inv("3", "sale", "2026-11-13", [["5", 1000]]), // قبل النافذة
    inv("4", "sale_return", "2026-12-12", [["5", 2]]),
    inv("5", "purchase", "2026-12-12", [["5", 500]]), // ليست بيعاً
    inv("6", "sale", "2026-12-14", [["5", 7]]), // بعد يوم التقرير
    inv("7", "sale", "2026-12-10", [["6", 3], ["77", 1]]), // 77 ليست في المخزون
  ];
  const r = buildEdariItemSales({ invoices, undatedSaleBills: 1, stock, date: DATE, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.summary, {
    payloadVersion: 1, provider: "edari", windowDays: 30, fromDate: "2026-11-14", toDate: DATE, billTypes: [1, 3], includesAnonymous: true,
    itemCount: 2, bills: 4, undatedSaleBills: 1, syncedAt: new Date(NOW).toISOString(),
  });
  const m = r.items.find((x) => x.itemGuid === "edari-item:5");
  assert.deepEqual(m, { itemGuid: "edari-item:5", name: "ماستر سليم أزرق", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, saleQty: 35, returnQty: 2, saleInvoiceCount: 2, returnInvoiceCount: 1 });
  assert.equal(r.items[0].itemGuid, "edari-item:5", "sorted by sold quantity");
  assert.deepEqual(r.warnings, [{ kind: "LINE_ITEM_NOT_IN_STOCK", edariItemId: "77" }]);
  // يمرّ بفحص الناشر كما هو.
  const args = buildArgs("item_sales", r, { date: DATE, nowIso: new Date(NOW).toISOString() });
  assert.equal(args.p_domain, "stock");
  assert.equal(args.p_payload.report_date, DATE);
});

test("item sales: fail closed without the stock keys of the same snapshot", () => {
  assert.throws(() => buildEdariItemSales({ invoices: [], stock: { ok: false }, date: DATE }), /keyByItemId/);
  assert.throws(() => buildEdariItemSales({ invoices: [], stock, date: "13/12/2026" }), /date/);
});

test("item details: stores by name, trust store excluded, zero rows dropped, same keys as stock, no cost", () => {
  const r = buildEdariItemDetails({ edariStock, stock, storeNames: { 1: "مركز", 3: "دوما الأساسي", 4: "مستودع الامانة" }, excludedStores: ["4"], now: NOW });
  assert.equal(r.ok, true);
  const m = r.items.find((x) => x.itemGuid === "edari-item:5");
  assert.deepEqual(m.stores, [{ name: "دوما الأساسي", qty: 40 }, { name: "مركز", qty: 100 }]);
  assert.equal(m.key, "ماستر سليم ازرق");
  assert.equal(m.num, "0005");
  const c = r.items.find((x) => x.itemGuid === "edari-item:6");
  assert.equal(c.key, "كابتن بلاك كور ازرق جديد", "same aliases as push-item-details.ps1");
  assert.deepEqual(c.stores, [{ name: "مستودع الإداري 9", qty: 3 }]);
  assert.deepEqual(r.warnings, [{ kind: "STORE_WITHOUT_NAME", storeId: "9" }]);
  assert.equal(r.summary.source, "ameen_item_details");
  assert.equal(r.summary.with_stores, 2);
  assert.deepEqual(r.summary.storeNames, ["دوما الأساسي", "مركز"], "every open store of the company, without the excluded one");
  assert.deepEqual(r.summary.separateStores, [{ name: "مستودع الامانة", items: [{ itemGuid: "edari-item:5", qty: 999 }] }], "excluded store only in its own section");
  assert.ok(!/"[^"]*cost[^"]*":/i.test(JSON.stringify(r)), "no cost field");
  assert.throws(() => buildEdariItemDetails({ edariStock, stock, storeNames: {} }), /excludedStores/);
  const args = buildArgs("item_details", r, { date: DATE, nowIso: new Date(NOW).toISOString() });
  assert.equal(args.p_domain, "stock");
});

test("publisher refuses malformed item payloads before any rpc", () => {
  const opts = { date: DATE, nowIso: new Date(NOW).toISOString() };
  const sm = { payloadVersion: 1, windowDays: 30, fromDate: "2026-11-14", toDate: DATE };
  assert.throws(() => buildArgs("item_sales", { summary: { ...sm, toDate: "2026-12-12" }, items: [] }, opts), /toDate = date/);
  assert.throws(() => buildArgs("item_sales", { summary: sm, items: [{ itemGuid: "g", saleQty: -1, returnQty: 0, saleInvoiceCount: 1 }] }, opts), /saleQty >= 0/);
  assert.throws(() => buildArgs("item_sales", { summary: sm, items: [{ saleQty: 1, returnQty: 0, saleInvoiceCount: 1 }] }, opts), /itemGuid/);
  assert.throws(() => buildArgs("item_details", { summary: { source: "x" }, items: [{ name: "a", stores: [] }] }, opts), /summary\.source/);
  assert.throws(() => buildArgs("item_details", { summary: { source: "ameen_item_details" }, items: [] }, opts), /items required/);
  assert.throws(() => buildArgs("item_details", { summary: { source: "ameen_item_details" }, items: [{ name: "a" }] }, opts), /stores/);
});

test("normalizeItemName mirrors push-item-details.ps1", () => {
  assert.equal(normalizeItemName("12 - مارلبورو  أحمر!"), "مارلبورو احمر");
  assert.equal(normalizeItemName("علبة"), "علبه");
});

test("migration 49 and its rollback touch only the two kinds, Ameen scripts stand down when stock is on Edari", () => {
  const apply = fs.readFileSync(new URL("../../supabase/proposed/49-edari-item-reports.sql", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const back = fs.readFileSync(new URL("../../supabase/proposed/49-edari-item-reports-rollback.sql", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  for (const t of [apply, back]) {
    assert.match(t, /'20261213150000'/);
    assert.match(t, /grant execute on function public\.accounting_edari_publish_report\(text, text, jsonb\) to authenticated;/);
    assert.doesNotMatch(t, /\b(drop|truncate|delete from public\.)/i);
  }
  const pairs = (t) => t.slice(t.indexOf("c_pairs constant"), t.indexOf("  ];\n", t.indexOf("c_pairs constant")));
  assert.equal(pairs(apply), pairs(back), "rollback reverses exactly the same anchors");
  for (const [file, flag] of [["push-item-sales.ps1", "Discover"], ["push-item-details.ps1", "WhatIf"]]) {
    const ps = fs.readFileSync(new URL(`../../tools/${file}`, import.meta.url), "utf8");
    assert.match(ps, new RegExp(`if \\(-not \\$${flag} -and -not \\(Test-OzkAmeenDomainActive -Domain "stock"`), `${file} gated on stock`);
    assert.ok(ps.indexOf("Test-OzkAmeenDomainActive") < ps.indexOf("AMEEN_SQL_CONNECTION_STRING"), `${file}: gate before any Ameen connection`);
  }
});

test("stock bot knows every open store name of every Edari company year", async () => {
  const { WAREHOUSES } = await import("../../supabase/functions/_shared/stock-bot-text.js");
  const config = (f) => require(`../config/${f}`);
  const known = new Set(WAREHOUSES.flatMap((w) => w.names));
  for (const [year, y] of Object.entries(config("fiscal-years.json").years)) {
    const map = config(y.mapping);
    for (const [id, name] of Object.entries(map.stores)) if (!map.stockExcludedStores.includes(id)) assert.ok(known.has(name), `${year}: ${name}`);
  }
});
