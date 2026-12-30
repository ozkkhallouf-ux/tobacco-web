// عزل هويات السنوات: رقم 2026 لا يعطي بطاقة 2027 زبوناً أو سعراً ليس لها. بيانات وهمية.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const Y = require("../lib/year-identity.js");
const { validateMap, reverse } = require("../lib/identity-map.js");
const { buildEdariBalanceRows } = require("../lib/edari-balance-rows.js");
const { buildEdariNativeStockRows } = require("../lib/edari-stock-rows.js");

const ev = [{ kind: "code", ref: "x" }, { kind: "owner_decision", ref: "y" }];
const map = (entity, ameenId, edariId) => ({ entity, ameenId, edariId, status: "approved", evidence: ev, approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z" });
const G = "aaaaaaaa-0000-0000-0000-000000000001", I = "bbbbbbbb-0000-0000-0000-000000000001";
const identityRows = [map("party", G, "100"), map("item", I, "5")];
const link = (entity, from, to, to_code, y = [2026, 2027]) => ({ entity, relation: "one_to_one", from_year: y[0], to_year: y[1], from: [from], to: [to], to_code });
const file = (...links) => ({ schema: Y.SCHEMA, links });
const id = (links, year = 2027) => Y.createYearIdentity({ year, identityRows, links });

test("2026 and unregistered companies keep today's keys exactly", () => {
  assert.equal(Y.yearIdentityRows({ identityRows, year: 2026, raw: {} }), identityRows);
  assert.equal(Y.yearIdentityRows({ identityRows, year: null, raw: {} }), identityRows);
});

test("the same internal number in 2027 is another card: new key, no inherited limit, price or history", () => {
  const x = id(file());
  assert.equal(x.keyOf("party", "100"), "edari-party:2027000100");
  assert.equal(x.keyOf("item", 5), "edari-item:2027000005");
  assert.match(x.keyOf("item", 5), /^edari-item:[0-9]+$/); // شكل المفتاح الذي تقبله دوال النشر
  assert.equal(x.cardOf("item", I), null);
  const raw = { items_raw: [{ Seq: 5 }], accounts_raw: [{ Seq: 100 }] };
  const mapResult = validateMap(Y.yearIdentityRows({ identityRows, links: file(), year: 2027, raw }));
  assert.ok(mapResult.ok, mapResult.errors.join());
  const r = buildEdariBalanceRows({ native: true, mapResult, cashAccountIds: [], ledger: [], parties: [{ partyId: "100", name: "زبون آخر", kind: "customer" }], balances: [{ accountId: "100", balance: 0 }],
    ameenParties: [{ customerGuid: G, name: "الزبون القديم", creditLimit: 9000 }] });
  assert.deepEqual([r.rows[0].customer_guid, r.rows[0].credit_limit, r.rows[0].customer_name], ["edari-party:2027000100", 0, "زبون آخر"]);
});

test("an approved link keeps the site key across years, also for cards that never had an Ameen id, and through 2028", () => {
  const x = id(file(link("party", "100", "7"), link("party", "900", "100"), link("item", "5", "33", "0101")));
  assert.equal(x.keyOf("party", "7"), G);
  assert.equal(x.keyOf("party", "100"), "edari-party:900");
  assert.deepEqual(x.cardOf("item", I.toUpperCase()), { seq: "33", code: "0101" });
  const y = id(file(link("party", "100", "7"), link("party", "7", "3", "", [2027, 2028]), link("party", "50", "4", "", [2027, 2028])), 2028);
  assert.deepEqual([y.keyOf("party", "3"), y.keyOf("party", "4"), y.keyOf("party", "7")], [G, "edari-party:2027000050", "edari-party:2028000007"]);
});

test("missing, foreign or contradictory links stop the year instead of guessing", () => {
  for (const bad of [undefined, null, {}, { schema: "x", links: [] }]) assert.throws(() => id(bad), { code: "FISCAL_LINKS_MISSING" });
  assert.throws(() => id(file(link("item", "5", "33"), link("item", "6", "33"))), { code: "FISCAL_LINKS_INVALID" });
  assert.throws(() => id(file(link("item", "5", "33"), link("item", "5", "34"))), { code: "FISCAL_LINKS_INVALID" });
  assert.throws(() => id(file()).keyOf("item", "x"), { code: "YEAR_SEQ_INVALID" });
});

test("stock rows of 2027 take name, code and units from the new card under the old site key", () => {
  const links = file(link("item", "5", "33", "0101"));
  const mapResult = validateMap(Y.yearIdentityRows({ identityRows, links, year: 2027, raw: { items_raw: [{ Seq: 33 }, { Seq: 5 }] } }));
  const card = (itemId, name, code) => ({ itemId, name, code, units: [{ unit: "كروز" }, { unit: "كرتونة", factor: 25 }] });
  const r = buildEdariNativeStockRows({ edariItems: [card("33", "الاسم الجديد", "0101"), card("5", "مادة أخرى", "0500")], edariStock: [], excludedStores: [], mapResult });
  assert.deepEqual(r.rows.map((x) => [x.item_guid, x.item_name, x.item_code, x.unit2_factor]), [[I, "الاسم الجديد", "0101", 25], ["edari-item:2027000005", "مادة أخرى", "0500", 25]]);
});

test("price writer: the linked card only; a reused code or an unlinked item is never written", async () => {
  const feed = [
    { item_guid: I, item_code: "0500", item_name: "أ", sale_price: 2, unit2_price: 100, unit2_factor: 50 },           // رمزه القديم صار لمادة أخرى
    { item_guid: "cccccccc-0000-0000-0000-000000000001", item_code: "0700", item_name: "ب", sale_price: 3, unit2_price: 150, unit2_factor: 50 }, // غير مرتبطة
  ];
  const asked = [];
  const cards = [{ Seq: 33, Num: "0101", UFactor2: 50, SellCurr: 0, SellPr1: 2 }, { Seq: 5, Num: "0500", UFactor2: 50, SellCurr: 0, SellPr1: 9 }, { Seq: 8, Num: "0700", UFactor2: 50, SellCurr: 0, SellPr1: 9 }];
  const io = { readCards: async (n) => { asked.push(...n); return cards.filter((c) => n.includes(c.Num)); }, writeCards: async () => assert.fail("no write") };
  const s = Y.yearPriceScope({ identity: id(file(link("item", "5", "33", "0101"))), io, rpc: async () => feed });
  assert.deepEqual((await s.rpc("accounting_edari_price_feed")).map((r) => [r.item_guid, r.item_code]), [[I, "0101"]]);
  assert.deepEqual((await s.io.readCards(["0101", "0500", "0700"])).map((c) => c.Seq), [33]);
  // بطاقة أخرى أخذت الرمز بعد الربط: Seq لا يطابق ⇒ لا بطاقة.
  cards[0].Seq = 99;
  assert.deepEqual(await s.io.readCards(["0101"]), []);
});
