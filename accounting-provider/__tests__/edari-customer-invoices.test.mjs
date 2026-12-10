import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariCustomerInvoices } = require("../adapters/edari-odbc/customer-invoices.js");
const idmap = require("../lib/identity-map.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

// نفس شكل تجهيزات edari-print-price.test.mjs، مع قسم print مثبت افتراضياً للاختبار فقط.
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: { pattern: "سعر\\s*([\\d,]+)", min: 5000, max: 50000 } };
const PMAP = { books: mappingFile.books, print: PRINT };
const REF = {
  items_raw: [
    { Seq: 10, Num: "0005", Name1: "ماستر سليم ازرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
    { Seq: 11, Num: "0004", Name1: "ماستر سليم فضي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
  ],
  accounts_raw: [{ Seq: 700, Num: "2210258", Name1: "زبون تجريبي", SubCount: 0, Tot1: 1500, Tot2: 1000 }],
};
const head = (o) => ({ Seq: 1, Num: 42, Kind: 4, Book: 1, Date: "2026-12-02T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-02T09:15:00+03:00", DtModified: null, Version: 1, ...o });
const approved = (entity, ameenId, edariId) => ({ entity, ameenId, edariId, status: "approved", approvedBy: "owner", approvedAt: "2026-12-02T15:00:00Z", evidence: [{ kind: "code", ref: "x" }, { kind: "balance_match", ref: "y" }] });
const MAP = idmap.validateMap([approved("party", "cust-guid-1", "700"), approved("item", "item-guid-10", "10"), approved("item", "item-guid-11", "11")]);
const base = { ref: REF, mapping: PMAP, mapResult: MAP, fromDate: "2026-11-01", now: new Date("2026-12-02T12:00:00Z") };

test("customer invoices: refused while any print field is unproven", () => {
  assert.throws(() => buildEdariCustomerInvoices({ ...base, mapping: { ...mappingFile, print: { ...mappingFile.print, currencyByCurr: null, paidField: null } }, snap: { invoice_heads_changed: [head()], invoice_lines_changed: [line()] } }), (e) => e.code === "PRINT_UNMAPPED");
});

test("customer invoices: Ameen v2 shape with Ameen ids; retail stays in the invoice currency (no SYP conversion)", () => {
  const snap = {
    invoice_heads_changed: [head(), head({ Seq: 2, Num: 7, Book: 0, Total: 31, remarks: "ل.س. سعر 16000" }), head({ Seq: 3, Num: 8, Kind: 5, Book: 1, Total: 310, Date: "2026-12-01T00:00:00+03:00" })],
    invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Book: 0, Mat: 11, OUnt: 0, Quant: 5, Price: 6.2 }), line({ Seq: 3, BillSeq: 3, Kind: 5, Quant: 1 })],
  };
  const out = buildEdariCustomerInvoices({ ...base, snap, itemNames: new Map([["item-guid-10", "ماستر سليم أزرق"]]) });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.deepEqual(out.summary, { payloadVersion: 2, provider: "edari", fromDate: "2026-11-01", customers: 1, bills: 3, syncedAt: "2026-12-02T12:00:00.000Z" });
  const [g] = out.items;
  assert.equal(g.customerGuid, "cust-guid-1");
  assert.deepEqual(g.invoices.map((i) => [i.number, i.date, i.isReturn, i.currency, i.total, i.guid]), [
    ["42", "2026-12-02", false, "USD", 620, "edari:1"], ["7", "2026-12-02", false, "USD", 31, "edari:2"], ["8", "2026-12-01", true, "USD", 310, "edari:3"],
  ]);
  assert.deepEqual(g.invoices[0].lines[0], { itemGuid: "item-guid-10", material: "ماستر سليم أزرق", qty: 100, qtyUnits: 2, price: 310, lineTotal: 620, lineTotalSource: "derived", unit1: "كروز", unit2: "كرتونة", unit2Fact: 50, unit3: "", unit3Fact: 0, inputUnit: 2 });
  assert.deepEqual(g.invoices[1].lines.map((l) => [l.material, l.qty, l.price, l.lineTotal, l.inputUnit]), [["ماستر سليم فضي", 5, 6.2, 31, 1]]);
});

test("customer invoices: no partial report — an unmapped party or item stops everything; old invoices are skipped", () => {
  const snap = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
  const noParty = buildEdariCustomerInvoices({ ...base, snap, mapResult: idmap.validateMap([approved("item", "item-guid-10", "10")]) });
  assert.equal(noParty.ok, false); assert.deepEqual(noParty.items, []);
  assert.equal(noParty.problems[0].kind, "UNMAPPED");
  const noItem = buildEdariCustomerInvoices({ ...base, snap, mapResult: idmap.validateMap([approved("party", "cust-guid-1", "700")]) });
  assert.equal(noItem.ok, false);
  const old = buildEdariCustomerInvoices({ ...base, snap, fromDate: "2026-12-03" });
  assert.equal(old.ok, true); assert.equal(old.summary.bills, 0);
  assert.equal(buildEdariCustomerInvoices({ ...base, snap, mapResult: idmap.validateMap([{ entity: "x" }]) }).problems[0].kind, "MAP_INVALID");
});
