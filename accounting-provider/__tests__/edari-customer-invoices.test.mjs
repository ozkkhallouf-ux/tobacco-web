import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariCustomerInvoices } = require("../adapters/edari-odbc/customer-invoices.js");
const idmap = require("../lib/identity-map.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

// نفس شكل تجهيزات edari-print-price.test.mjs، مع قسم print مثبت افتراضياً للاختبار فقط.
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD", 2: "SYP" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: { pattern: "سعر\\s*([\\d,]+)", min: 5000, max: 50000 } };
const PMAP = { books: mappingFile.books, print: PRINT };
const REF = {
  items_raw: [
    { Seq: 10, Num: "0005", Name1: "ماستر سليم ازرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
    { Seq: 11, Num: "0004", Name1: "ماستر سليم فضي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
  ],
  accounts_raw: [
    { Seq: 700, Num: "2210258", Name1: "زبون تجريبي", SubCount: 0, Tot1: 1500, Tot2: 1000 },
    { Seq: 701, Num: "2210900", Name1: "زبون جديد في الإداري", SubCount: 0, Tot1: 0, Tot2: 0 },
  ],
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
  assert.deepEqual(out.summary, {
    payloadVersion: 2, provider: "edari", currency: "USD", fromDate: "2026-11-01", periodDays: 31, customers: 1, bills: 3,
    excludedNonUsd: 0, excludedNonCustomer: 0, unmappedParties: [], unmappedItemLines: 0, balancesProven: 0,
    complete: true, refusedCount: 0, refusedDocuments: [], syncedAt: "2026-12-02T12:00:00.000Z",
  });
  const [g] = out.items;
  assert.equal(g.customerGuid, "cust-guid-1");
  assert.deepEqual(g.invoices.map((i) => [i.number, i.date, i.isReturn, i.currency, i.total, i.guid]), [
    ["42", "2026-12-02", false, "USD", 620, "edari:1"], ["7", "2026-12-02", false, "USD", 31, "edari:2"], ["8", "2026-12-01", true, "USD", 310, "edari:3"],
  ]);
  assert.equal(g.identity, "ameen_mapped");
  assert.deepEqual([g.invoices[0].provider, g.invoices[0].balanceProof, "prevBalance" in g.invoices[0]], ["edari", "unproven", false], "no ledger in the snapshot ⇒ no balance number");
  assert.deepEqual(g.invoices[0].lines[0], { itemGuid: "item-guid-10", material: "ماستر سليم أزرق", qty: 100, qtyUnits: 2, price: 310, lineTotal: 620, lineTotalSource: "derived", unit1: "كروز", unit2: "كرتونة", unit2Fact: 50, unit3: "", unit3Fact: 0, inputUnit: 2 });
  assert.deepEqual(g.invoices[1].lines.map((l) => [l.material, l.qty, l.price, l.lineTotal, l.inputUnit]), [["ماستر سليم فضي", 5, 6.2, 31, 1]]);
});

test("customer invoices: an unmapped party gets its own edari-party key (never another customer's GUID); an unmapped item keeps the Edari name", () => {
  const snap = { invoice_heads_changed: [head(), head({ Seq: 2, Num: 43, Two: 701, Total: 310 })], invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Mat: 11, Quant: 1 })] };
  const out = buildEdariCustomerInvoices({ ...base, snap, mapResult: idmap.validateMap([approved("party", "cust-guid-1", "700"), approved("item", "item-guid-10", "10")]) });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  const by = Object.fromEntries(out.items.map((g) => [g.customerGuid, g]));
  assert.deepEqual(Object.keys(by).sort(), ["cust-guid-1", "edari-party:701"]);
  assert.equal(by["edari-party:701"].identity, "edari_only");
  assert.equal(by["edari-party:701"].name, "زبون جديد في الإداري");
  assert.deepEqual(by["edari-party:701"].invoices.map((i) => [i.number, i.customerGuid]), [["43", "edari-party:701"]]);
  assert.deepEqual(out.summary.unmappedParties, [{ edariSeq: "701", name: "زبون جديد في الإداري", bills: 1 }]);
  const l = by["edari-party:701"].invoices[0].lines[0];
  assert.deepEqual([l.itemGuid, l.edariItemId, l.material, l.price, l.lineTotal], ["", "11", "ماستر سليم فضي", 310, 310]);
  assert.equal(out.summary.unmappedItemLines, 1);
});

test("customer invoices: a merged party (two Ameen ids → one Edari account) is never resolved to either Ameen id", () => {
  const snap = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
  const merged = idmap.validateMap([
    { ...approved("party", "cust-guid-1", "700"), cardinality: "many_to_one", evidence: [{ kind: "code", ref: "x" }, { kind: "owner_decision", ref: "y" }] }, { ...approved("party", "cust-guid-2", "700"), cardinality: "many_to_one", evidence: [{ kind: "code", ref: "x" }, { kind: "owner_decision", ref: "y" }] }, approved("item", "item-guid-10", "10"),
  ]);
  assert.equal(merged.ok, true, JSON.stringify(merged.errors));
  const out = buildEdariCustomerInvoices({ ...base, snap, mapResult: merged });
  assert.deepEqual(out.items.map((g) => g.customerGuid), ["edari-party:700"]);
});

test("customer invoices: USD only — an invoice in another currency is excluded and counted", () => {
  const snap = {
    invoice_heads_changed: [head(), head({ Seq: 2, Num: 7206, Book: 0, curr: 2, Equa: 1 / 15500, Total: 833590 })],
    invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Book: 0, Mat: 11, OUnt: 0, Quant: 5, Price: 166718 })],
  };
  const out = buildEdariCustomerInvoices({ ...base, snap });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.deepEqual(out.items[0].invoices.map((i) => [i.number, i.currency]), [["42", "USD"]]);
  assert.equal(out.summary.excludedNonUsd, 1);
});

test("customer invoices: a listed non-customer party (cash sales box) is not a customer group; its refused document does not mark the report incomplete", () => {
  const ref = { ...REF, accounts_raw: [...REF.accounts_raw, { Seq: 90, Num: "135", Name1: "صندوق مبيعات المركز ل.س", SubCount: 0, Tot1: 0, Tot2: 0 }] };
  const snap = {
    invoice_heads_changed: [head(), head({ Seq: 2, Num: 43, Two: 90, Total: 310 }), head({ Seq: 3, Num: 44, Two: 90, Equa: 0 })],
    invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Quant: 1 }), line({ Seq: 3, BillSeq: 3 })],
  };
  const NC = { nonCustomerParties: [{ seq: "90", reason: "cash sales box", decision: "owner 2026-12-12" }] };
  const out = buildEdariCustomerInvoices({ ...base, ref, snap, mapping: { ...PMAP, customerInvoices: NC } });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.deepEqual(out.items.map((g) => g.customerGuid), ["cust-guid-1"]);
  assert.deepEqual([out.summary.customers, out.summary.bills, out.summary.excludedNonCustomer], [1, 1, 1]);
  assert.deepEqual(out.summary.unmappedParties, []);
  assert.deepEqual([out.summary.complete, out.summary.refusedCount], [true, 0]);
  // بلا القائمة: الصندوق يظهر كزبون مستقل (السلوك السابق)، فالقائمة هي ما يغيّره.
  const before = buildEdariCustomerInvoices({ ...base, ref, snap });
  assert.ok(before.items.some((g) => g.customerGuid === "edari-party:90"));
  assert.equal(before.summary.excludedNonCustomer, 0);
});

test("customer invoices: a damaged nonCustomerParties list stops the report (BAD_MAPPING) instead of leaking a box into customers", () => {
  const snap = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
  for (const list of ["90", [{ seq: "x", reason: "r", decision: "d" }], [{ seq: "90" }], [{ seq: "90", reason: "r", decision: "d" }, { seq: "90", reason: "r", decision: "d" }]]) {
    assert.throws(() => buildEdariCustomerInvoices({ ...base, snap, mapping: { ...PMAP, customerInvoices: { nonCustomerParties: list } } }), (e) => e.code === "BAD_MAPPING", JSON.stringify(list));
  }
});

test("customer invoices: the shipped mapping lists Edari seq 90 (SYP sales box) as not a customer, by owner decision", () => {
  const list = mappingFile.customerInvoices.nonCustomerParties;
  assert.deepEqual(list.map((p) => p.seq), ["90"]);
  assert.ok(list.every((p) => p.reason && /owner 2026-12-12/.test(p.decision)));
});

test("customer invoices: balance before/after from the Edari ledger at that invoice, not the card balance now", () => {
  const led = (o) => ({ Seq: 1, Num: 1, Date: "2026-12-02T00:00:00+03:00", Acc: 700, Two: 4100, Dept: true, Am: 620, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 1, BillNum: 42, UnPosted: false, DtCreated: "2026-12-02T10:00:00+03:00", ...o });
  // الرصيد الرسمي الآن 500 = … + الفاتورة 620 ثم دفعة 300 بعدها ⇒ عند الفاتورة: 180 → 800.
  const ref = { ...REF, ledger_raw: [led(), led({ Seq: 2, Dept: false, Am: 300, BillKind: 0, BillSeq: null, BillNum: null, Date: "2026-12-03T00:00:00+03:00" })] };
  const snap = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
  const out = buildEdariCustomerInvoices({ ...base, ref, mapping: { ...PMAP, ledgerIncludesUnposted: true }, snap });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  const inv = out.items[0].invoices[0];
  assert.deepEqual([inv.balanceProof, inv.prevBalance, inv.newBalance], ["edari_ledger", 180, 800]);
  assert.equal(out.summary.balancesProven, 1);
  const bad = buildEdariCustomerInvoices({ ...base, ref: { ...ref, ledger_raw: [led({ Am: 600 })] }, mapping: { ...PMAP, ledgerIncludesUnposted: true }, snap });
  assert.deepEqual([bad.items[0].invoices[0].balanceProof, "prevBalance" in bad.items[0].invoices[0]], ["unproven", false]);
});

test("customer invoices: migrated invoices carry the old Ameen number", () => {
  const snap = { invoice_heads_changed: [head({ remarks: "أمين مبيعات 6969" })], invoice_lines_changed: [line()] };
  const out = buildEdariCustomerInvoices({ ...base, snap });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  const inv = out.items[0].invoices[0];
  assert.equal(inv.migratedFromAmeen, true);
  assert.ok(String(inv.ameenRef || "").includes("6969"), JSON.stringify(inv));
});

test("customer invoices: a refused document is isolated — the rest publish, the report is marked incomplete with the reason", () => {
  // فاتورة سليمة (1) + فاتورة بدفتر غير مربوط (2) لنفس الزبون + فاتورة بسعر صرف تالف (3) لزبون آخر.
  const snap = {
    invoice_heads_changed: [head(), head({ Seq: 2, Num: 43, Book: 99 }), head({ Seq: 3, Num: 44, Two: 701, Equa: 0 })],
    invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Book: 99 }), line({ Seq: 3, BillSeq: 3 })],
  };
  const out = buildEdariCustomerInvoices({ ...base, snap });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(out.summary.bills, 1);
  assert.equal(out.summary.complete, false);
  assert.equal(out.summary.refusedCount, 2);
  const byNum = Object.fromEntries(out.summary.refusedDocuments.map((d) => [d.number, d]));
  assert.equal(byNum["43"].code, "BOOK_UNMAPPED");
  assert.equal(byNum["43"].date, "2026-12-02");
  assert.equal(byNum["43"].customerGuid, "cust-guid-1");
  assert.match(byNum["44"].reason, /Equa/);
  assert.equal(byNum["44"].customerGuid, "edari-party:701");
  // لا رقم مختلق: المرفوض لا يدخل قائمة الفواتير، ومجموعته معلَّمة غير مكتملة.
  const g1 = out.items.find((g) => g.customerGuid === "cust-guid-1");
  assert.equal(g1.invoices.length, 1); assert.equal(g1.invoices[0].number, "42");
  assert.equal(g1.incomplete, true); assert.equal(g1.refusedBills, 1);
  const g2 = out.items.find((g) => g.customerGuid === "edari-party:701");
  assert.deepEqual(g2.invoices, []); assert.equal(g2.incomplete, true); assert.equal(g2.refusedBills, 1);
  assert.equal(out.problems.length, 2);
  assert.ok(out.problems.every((p) => p.kind === "REFUSED"));
});

test("customer invoices: a clean report is complete; refused documents before the window do not count; invalid map refused", () => {
  const snap = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
  const clean = buildEdariCustomerInvoices({ ...base, snap });
  assert.equal(clean.summary.complete, true); assert.equal(clean.summary.refusedCount, 0); assert.deepEqual(clean.summary.refusedDocuments, []);
  assert.equal(clean.items[0].incomplete, undefined);
  const oldRefused = buildEdariCustomerInvoices({ ...base, snap: { invoice_heads_changed: [head(), head({ Seq: 2, Num: 43, Book: 99, Date: "2026-10-01T00:00:00+03:00" })], invoice_lines_changed: [line(), line({ Seq: 2, BillSeq: 2, Book: 99 })] } });
  assert.equal(oldRefused.summary.complete, true);
  const old = buildEdariCustomerInvoices({ ...base, snap, fromDate: "2026-12-03" });
  assert.equal(old.ok, true); assert.equal(old.summary.bills, 0);
  assert.equal(buildEdariCustomerInvoices({ ...base, snap, mapResult: idmap.validateMap([{ entity: "x" }]) }).problems[0].kind, "MAP_INVALID");
});

test("customer invoices: the phone is the one on the card of the account written on the invoice; address text is not a phone", () => {
  const snap = { invoice_heads_changed: [head(), head({ Seq: 2, Num: 43, Two: 701 }), head({ Seq: 3, Num: 44, Two: 702 })], invoice_lines_changed: [1, 2, 3].map((i) => line({ Seq: i, BillSeq: i })) };
  const [a, b] = REF.accounts_raw;
  // الاسم نفسه لحسابين: الرقم يتبع الحساب لا الاسم. وتغيير اسم البطاقة لا يغيّره.
  const ref = { ...REF, accounts_raw: [{ ...a, Address: " 0900 000  001 " }, { ...b, Name1: a.Name1, Address: "+963 900 000 002" }, { ...b, Seq: 702, Num: "2210901", Name1: "ثالث", Address: "دمشق، شارع 12" }] };
  const phones = (r) => Object.fromEntries(buildEdariCustomerInvoices({ ...base, ref: r, snap }).items.flatMap((g) => g.invoices.map((i) => [i.number, i.customerPhone])));
  assert.deepEqual(phones(ref), { 42: "0900 000 001", 43: "+963 900 000 002", 44: undefined });
  assert.equal(phones({ ...ref, accounts_raw: ref.accounts_raw.map((r) => ({ ...r, Name1: `${r.Name1} (معدّل)` })) })[42], "0900 000 001");
});
