// الإداري المصدر الوحيد (قرار المالك 2026-12-13): بناة المخزون والأرصدة وكشوف الحساب بمعرّفات الإداري الأصلية. بيانات وهمية.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { validateMap } = require("../lib/identity-map.js");
const { buildEdariNativeStockRows } = require("../lib/edari-stock-rows.js");
const { buildEdariBalanceRows } = require("../lib/edari-balance-rows.js");
const { buildEdariMovementRows } = require("../lib/edari-movement-rows.js");

const ev = [{ kind: "code", ref: "same code" }, { kind: "fingerprint", ref: "same balance" }];
const approved = (entity, ameenId, edariId) => ({ entity, ameenId, edariId, status: "approved", cardinality: "one_to_one", evidence: ev, approvedBy: "owner", approvedAt: "2026-12-02T20:00:00Z" });
const NOW = Date.parse("2026-12-13T10:00:00Z");

test("native stock: mapped item keeps the Ameen key; unmapped item gets edari-item:<id> with Edari name and units", () => {
  const map = validateMap([approved("item", "g-1", "10")]);
  const r = buildEdariNativeStockRows({
    edariItems: [
      { itemId: "10", code: "0005", name: "ماستر إداري", units: [{ unit: "كروز", factor: 1 }, { unit: "كرتونة", factor: 50 }] },
      { itemId: "11", code: "0006", name: "مادة جديدة", units: [{ unit: "علبة", factor: 1 }] },
    ],
    edariStock: [{ itemId: "10", storeId: "1", qty: 120 }, { itemId: "11", storeId: "1", qty: -3 }],
    ameenItems: [{ itemGuid: "g-1", itemCode: "0005", name: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50 }, { itemGuid: "g-old", name: "قديمة" }],
    mapResult: map,
    excludedStores: [],
  });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const byKey = Object.fromEntries(r.rows.map((x) => [x.item_guid, x]));
  assert.equal(byKey["g-1"].stock_qty, 120);
  assert.equal(byKey["edari-item:11"].stock_qty, -3, "الكمية كما في الإداري، حتى السالبة");
  assert.equal(byKey["edari-item:11"].item_name, "مادة جديدة");
  assert.ok(r.warnings.some((w) => w.kind === "AMEEN_ONLY_ITEM"));
});

test("native stock: group from Edari (Group1 → FileAGrp), Ameen reference group only as fallback", () => {
  const { items } = require("../adapters/edari-odbc/normalize.js");
  const raw = {
    items_raw: [
      { Seq: 10, Num: "23000", Name1: "اليغانس طويل فضي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, Group1: 3 },
      { Seq: 11, Num: "15005", Name1: "بارسا", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, Group1: 7 },
      { Seq: 12, Num: "9999", Name1: "بلا مجموعة معروفة", Unt1: "كروز", Unt2: "", UFactor2: 0, Group1: 99 },
    ],
    item_groups_raw: [{ G_seq: 3, G_name: "اليغانس", G_cnt: 0 }, { G_seq: 7, G_name: "بارسا", G_cnt: 0 }],
  };
  const norm = items(raw);
  assert.deepEqual(norm.map((x) => x.group_name), ["اليغانس", "بارسا", ""]);
  assert.deepEqual(items({ items_raw: raw.items_raw }).map((x) => x.group_name), ["", "", ""], "لقطة بلا FileAGrp: لا تخمين");
  const map = validateMap([approved("item", "g-23000", "10"), approved("item", "g-15005", "11"), approved("item", "g-9999", "12")]);
  const r = buildEdariNativeStockRows({
    edariItems: norm.map((x) => ({ itemId: x.item_id, code: x.code, name: x.name, groupName: x.group_name, units: [{ unit: x.unit1_name, factor: 1 }] })),
    edariStock: [],
    ameenItems: [
      { itemGuid: "g-23000", name: "اليغانس طويل فضي", groupName: "قديمة" },
      { itemGuid: "g-15005", name: "بارسا", groupName: "وطني" },
      { itemGuid: "g-9999", name: "بلا مجموعة معروفة", groupName: "من الأمين" },
    ],
    mapResult: map,
    excludedStores: [],
  });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(Object.fromEntries(r.rows.map((x) => [x.item_guid, x.group_name])),
    { "g-23000": "اليغانس", "g-15005": "بارسا", "g-9999": "من الأمين" }, "الإداري أولاً، ثم المرجع حين لا يعرف الإداري المجموعة");
});

const parties = [
  { partyId: "8201", name: "زبون مربوط", kind: "customer" },
  { partyId: "8202", name: "زبون جديد", kind: "customer" },
  { partyId: "90", name: "صندوق مبيعات", kind: "customer" },
  { partyId: "8203", name: "بلا رصيد", kind: "customer" },
];
const balances = [{ accountId: "8201", balance: 500 }, { accountId: "8202", balance: -20 }, { accountId: "90", balance: 7 }];
const ledger = [{ accountId: "8202", entryId: 1, date: "2026-12-12", debit: false, amountUsd: 20, billKind: 0, voucherNo: "5", remarks: "دفعة" }];
const ameenParties = [{ customerGuid: "c-1", customerAccountGuid: "a-1", name: "اسم الأمين", creditLimit: 1000 }];

test("native balances: Edari names and balances, Ameen key + limit only when linked, box 90 excluded, no refusal", () => {
  const map = validateMap([approved("party", "c-1", "8201")]);
  const r = buildEdariBalanceRows({ parties, balances, ledger, cashAccountIds: [], ameenParties, mapResult: map, now: NOW, native: true, excludedPartyIds: ["90"] });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(r.rows.map((x) => [x.customer_guid, x.customer_name, x.balance, x.credit_limit, x.customer_account_guid]),
    [["c-1", "زبون مربوط", 500, 1000, "a-1"], ["edari-party:8202", "زبون جديد", -20, 0, "edari-party:8202"]]);
  assert.ok(r.warnings.some((w) => w.kind === "EDARI_BALANCE_MISSING" && w.edariId === "8203"));
  const strict = buildEdariBalanceRows({ parties, balances, ledger, cashAccountIds: [], ameenParties, mapResult: map, now: NOW });
  assert.equal(strict.ok, false, "الوضع القديم ما زال يرفض الحساب غير المربوط");
});

test("native movements: same keys as balances, statement closes on the Edari balance", () => {
  const map = validateMap([approved("party", "c-1", "8201")]);
  const r = buildEdariMovementRows({ parties, balances, ledger, ameenParties, mapResult: map, now: NOW, native: true, excludedPartyIds: ["90"] });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(r.items.map((x) => [x.customerGuid, x.closingBalance, x.movements.length]), [["c-1", 500, 0], ["edari-party:8202", -20, 1]]);
  assert.equal(r.items[1].openingBalance, 0);
});
