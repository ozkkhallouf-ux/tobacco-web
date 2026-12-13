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
