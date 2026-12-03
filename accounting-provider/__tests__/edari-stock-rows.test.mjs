import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { proposeItemIdentity } = require("../lib/item-identity-proposal.js");
const { buildEdariStockRows, edariNetByItem } = require("../lib/edari-stock-rows.js");
const idmap = require("../lib/identity-map.js");
const mapping = require("../config/edari-odbc.mapping.json");

const ameenItems = [
  { itemGuid: "G-1", itemCode: "0005", name: "ماستر سليم أزرق", groupName: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, stockQty: 120 },
  { itemGuid: "g-2", itemCode: "23002", name: "مادة ب", groupName: "", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, stockQty: 0 },
  { itemGuid: "g-3", itemCode: "7777", name: "فيبات", unit1Name: "قطعة", unit2Name: "", unit2Factor: 1, stockQty: 4 },
  { itemGuid: "g-4", itemCode: "", name: "بلا رمز", unit2Factor: 1, stockQty: 0 },
];
const edariStock = [
  { itemId: "10", storeId: "1", qty: 100 }, { itemId: "10", storeId: "3", qty: 20 }, { itemId: "10", storeId: "4", qty: 999 },
  { itemId: "11", storeId: "1", qty: 0 },
  { itemId: "12", storeId: "1", qty: 5 }, { itemId: "12", storeId: "2", qty: -1 },
];
const edariCards = [
  { itemId: "10", code: "0005", name: "ماستر سليم ازرق", unit2Factor: 50 },
  { itemId: "11", code: "23002", name: "مادة ب", unit2Factor: 50 },
  { itemId: "12", code: "7777", name: "فيبات", unit2Factor: 1 },
];
const withQty = () => { const net = edariNetByItem(edariStock, mapping.stockExcludedStores); return edariCards.map((c) => ({ ...c, qty: net.get(c.itemId).net })); };
// المالك يوقّع؛ الصف الضعيف (رمز فقط) يحتاج قرار المالك دليلاً ثانياً.
const sign = (rows) => rows.map((r) => ({ ...r, status: "approved", approvedBy: "owner", approvedAt: "2026-12-02T15:00:00Z", evidence: r.status === "verified" ? r.evidence : [...r.evidence, { kind: "owner_decision", ref: "checked on the card" }] }));

test("mapping: Amanat store is excluded from Edari stock like the Ameen query", () => {
  assert.deepEqual(mapping.stockExcludedStores, ["4"]);
  assert.equal(mapping.stores["4"], "مستودع الامانة");
  assert.equal(edariNetByItem(edariStock, ["4"]).get("10").net, 120);
  assert.throws(() => edariNetByItem(edariStock), /explicit array/);
});

test("item identity: code + (factor & non-zero stock) => verified; zero stock is weak; never by name", () => {
  const { rows, report } = proposeItemIdentity(ameenItems, withQty());
  assert.deepEqual(rows.map((r) => [r.ameenId, r.edariId, r.status]), [["g-1", "10", "verified"], ["g-2", "11", "proposed"], ["g-3", "12", "verified"]]);
  assert.equal(report.details.find((d) => d.itemGuid === "g-2").reason, "ZERO_STOCK_WEAK");
  assert.equal(report.unmatched, 1);
  assert.ok(rows.every((r) => r.status !== "approved"));
  const bare = rows.filter((r) => r.status === "proposed").map((r) => ({ ...r, status: "approved", approvedBy: "owner", approvedAt: "2026-12-02T15:00:00Z" }));
  assert.equal(idmap.validateMap(bare).ok, false, "code alone cannot be approved");
});

test("item identity: duplicate code is a conflict, and an unclaimed Edari card with stock is listed", () => {
  const dup = [...ameenItems, { itemGuid: "g-9", itemCode: "0005", name: "نسخة", unit2Factor: 50, stockQty: 120 }];
  const { rows, report } = proposeItemIdentity(dup, [...withQty(), { itemId: "13", code: "999", name: "جديد", unit2Factor: 1, qty: 3 }]);
  assert.ok(!rows.some((r) => r.ameenId === "g-1" || r.ameenId === "g-9"));
  assert.equal(report.conflict, 2);
  assert.deepEqual(report.edariUnclaimed.map((e) => e.code), ["0005", "999"]);
});

test("stock rows: Ameen-shaped rows, Ameen names kept, Amanat zeroed, net may be negative", () => {
  const items = ameenItems.slice(0, 3);
  const map = idmap.validateMap(sign(proposeItemIdentity(items, withQty()).rows));
  const out = buildEdariStockRows({ edariStock, ameenItems: items, mapResult: map, excludedStores: mapping.stockExcludedStores });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  const keys = ["item_name", "item_guid", "item_code", "group_name", "stock_qty", "stock_qty_net", "stock_qty_positive", "unit1_name", "unit2_name", "unit2_factor"];
  assert.deepEqual(Object.keys(out.rows[0]), keys);
  assert.deepEqual(out.rows.map((r) => [r.item_name, r.item_guid, r.stock_qty, r.stock_qty_positive]), [["ماستر سليم أزرق", "g-1", 120, 120], ["مادة ب", "g-2", 0, 0], ["فيبات", "g-3", 4, 5]]);
});

test("stock rows: no partial report — an unmapped Ameen item or unclaimed Edari stock stops the build", () => {
  const map = idmap.validateMap(sign(proposeItemIdentity(ameenItems.slice(0, 2), withQty()).rows));
  const a = buildEdariStockRows({ edariStock, ameenItems: ameenItems.slice(0, 3), mapResult: map, excludedStores: ["4"] });
  assert.equal(a.ok, false); assert.deepEqual(a.rows, []);
  assert.deepEqual(a.problems.map((p) => p.kind).sort(), ["EDARI_STOCK_UNCLAIMED", "UNMAPPED"]);
  const bad = buildEdariStockRows({ edariStock, ameenItems: ameenItems.slice(0, 3), mapResult: idmap.validateMap([{ entity: "item" }]), excludedStores: ["4"] });
  assert.equal(bad.problems[0].kind, "MAP_INVALID");
  const b = buildEdariStockRows({ edariStock: [], ameenItems: [], mapResult: idmap.validateMap([]), excludedStores: [] });
  assert.deepEqual(b.problems, [{ kind: "NO_ITEMS" }]);
});
