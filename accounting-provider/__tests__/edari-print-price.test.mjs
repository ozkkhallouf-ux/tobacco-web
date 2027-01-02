// الإداري: كتابة الأسعار برقم المادة، والطباعة من فاتورة الإداري بالتصميم الحالي.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createEdariPriceTarget } = require("../adapters/edari-odbc/price-target.js");
const { buildCanonicalInvoices, assertPrintMapping } = require("../adapters/edari-odbc/print-source.js");
const { toPrintModel } = require("../lib/print-model.js");
const { toReceiptModel } = require("../lib/receipt-model.js");
const { emissionDecision, printDecision } = require("../lib/canonical-invoice.js");
const { runPriceWrite } = require("../lib/price-write-runner.js");
const { buildInvoiceHtml } = require("../../tools/invoice-print/invoice-html.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

// ---- price target ----------------------------------------------------------------------------
function fakeIo(cards) {
  const db = new Map(cards.map((c) => [c.Num, { ...c }]));
  const calls = [];
  return {
    db, calls,
    async readCards(nums) { return nums.filter((n) => db.has(n)).map((n) => ({ ...db.get(n) })); },
    async writeCards(plan) {
      calls.push(plan);
      for (const p of plan) if (db.get(p.num)[`SellPr${p.level}`] !== p.expectedOld) return { status: "failed_rolled_back", error: "CONFLICT", allVerified: true };
      for (const p of plan) db.get(p.num)[`SellPr${p.level}`] = p.new;
      return { status: "committed", allVerified: true, lines: plan };
    },
  };
}
const MAP = { priceLevels: { wholesale: 1, retail: null }, priceCurrency: "1" };
const CARD = { Num: "0005", UFactor2: 50, SellCurr: "1", SellPr1: 5.76, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0 };

test("price target: reads SellPr1 per unit1 (no stored carton price)", async () => {
  const t = createEdariPriceTarget({ io: fakeIo([CARD]), mapping: MAP });
  assert.deepEqual(await t.readPrices(["0005"]), [{ itemId: "0005", level: "wholesale", unit1: 5.76, unit2: null }]);
});

test("price target: writes the unit1 price by item number with the value it read as expectedOld", async () => {
  const io = fakeIo([CARD]);
  const t = createEdariPriceTarget({ io, mapping: MAP });
  await t.writePrices([{ itemId: "0005", level: "wholesale", unit1: 6.2, unit2: 310 }]);
  assert.deepEqual(io.calls[0], [{ num: "0005", level: 1, expectedOld: 5.76, new: 6.2 }]);
  assert.equal(io.db.get("0005").SellPr1, 6.2);
});

test("price target: refuses (not applied) on factor mismatch, other currency, unknown item, unmapped retail", async () => {
  const t = createEdariPriceTarget({ io: fakeIo([CARD, { ...CARD, Num: "0006", SellCurr: "2" }]), mapping: MAP });
  const refused = async (e, code) => assert.rejects(t.writePrices([e]), (err) => err.code === code && err.notApplied === true);
  await refused({ itemId: "0005", level: "wholesale", unit1: 3.4, unit2: 170 * 1.47 }, "FACTOR_MISMATCH");
  await refused({ itemId: "0006", level: "wholesale", unit1: 6.2, unit2: 310 }, "CURRENCY_MISMATCH");
  await refused({ itemId: "9999", level: "wholesale", unit1: 6.2, unit2: 310 }, "ITEM_NOT_FOUND");
  await refused({ itemId: "0005", level: "retail", unit1: 6.2, unit2: 310 }, "LEVEL_UNMAPPED");
  assert.throws(() => createEdariPriceTarget({ io: fakeIo([]), mapping: { priceLevels: {} } }), (e) => e.code === "LEVEL_UNMAPPED");
});

test("price target: a conflict inside the batch rolls back and is reported as not applied", async () => {
  const io = fakeIo([CARD]);
  io.readCards = async () => [{ ...CARD }];
  io.db.get("0005").SellPr1 = 5.9; // someone changed the card between read and write
  const t = createEdariPriceTarget({ io, mapping: MAP });
  await assert.rejects(t.writePrices([{ itemId: "0005", level: "wholesale", unit1: 6.2, unit2: 310 }]), (e) => e.code === "WRITE_FAILED" && e.notApplied === true);
  assert.equal(io.db.get("0005").SellPr1, 5.9);
});

function memLease() {
  let held = null, fence = 0;
  return {
    async acquire(d, h, token) { if (held) return { granted: false, reason: "held" }; held = token; return { granted: true, fence: ++fence }; },
    async assertValid() {}, async beginBatch() { return "b1"; }, async finishBatch(_r, _t, st) { return st; },
    async release() { held = null; },
  };
}
const approved = (ameenId, edariId) => ({ entity: "item", ameenId, edariId, status: "approved", evidence: [{ kind: "code", ref: "x" }, { kind: "owner_decision", ref: "y" }], approvedBy: "t", approvedAt: "t" });

test("runner + Edari target: idle by default, dry run, write, re-read verify, second run writes nothing", async () => {
  const { validateMap } = require("../lib/identity-map.js");
  const io = fakeIo([CARD]);
  const target = createEdariPriceTarget({ io, mapping: MAP });
  const mapResult = validateMap([approved("guid-0005", "0005")]);
  const rows = [{ item_guid: "guid-0005", item_name: "x", sale_price: 6.2, unit2_price: 310, retail_carton_usd: 0 }];
  const modesLib = require("../lib/domain-modes.js");
  const m = modesLib.defaultModes();
  m.domains.prices_write = { primary: "edari", shadow: null, cutoverAt: "2026-12-05T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z" };
  const RW = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: true, method: "test-only", evidence: "fixture", domains: ["prices_write"] } };
  const modes = modesLib.validateModes(m, RW);
  // repository default: Ameen stays the price target, so the Edari target is idle
  const idle = await runPriceWrite({ modes: modesLib.validateModes(modesLib.defaultModes(), null), target, lease: memLease(), rows, mapResult, token: "t0", apply: true });
  assert.equal(idle.status, "idle_not_active_target");
  const dry = await runPriceWrite({ modes, target, lease: memLease(), rows, mapResult, token: "t1" });
  assert.equal(dry.status, "dry_run");
  assert.equal(io.calls.length, 0);
  const done = await runPriceWrite({ modes, target, lease: memLease(), rows, mapResult, token: "t2", apply: true });
  assert.equal(done.status, "written_verified");
  assert.deepEqual(done.rollback, [{ itemId: "0005", level: "wholesale", unit1: 5.76, unit2: null }]);
  const again = await runPriceWrite({ modes, target, lease: memLease(), rows, mapResult, token: "t3", apply: true });
  assert.equal(again.status, "nothing_to_write");
});

// ---- printing --------------------------------------------------------------------------------
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const PMAP = { books: mappingFile.books, print: PRINT };
const REF = {
  items_raw: [
    { Seq: 10, Num: "0005", Name1: "ماستر سليم أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
    { Seq: 11, Num: "0004", Name1: "ماستر سليم فضي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
  ],
  accounts_raw: [{ Seq: 700, Num: "2210258", Name1: "زبون تجريبي", SubCount: 0, Acur: 0, Tot1: 1500, Tot2: 1000 }],
};
const head = (o) => ({ Seq: 1, Num: 42, Kind: 4, Book: 1, Date: "2026-12-02T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-02T09:15:00+03:00", DtModified: null, Version: 1, ...o });
const SNAP = { invoice_heads_changed: [head()], invoice_lines_changed: [line()] };
const itemName = (id) => (REF.items_raw.find((r) => String(r.Seq) === id) || {}).Name1;

test("print source: refuses to build anything while a print field is unproven", () => {
  assert.throws(() => buildCanonicalInvoices(SNAP, REF, { ...mappingFile, print: { ...mappingFile.print, paidField: null } }), (e) => e.code === "PRINT_UNMAPPED" && e.missing.includes("paidField"));
  assert.throws(() => assertPrintMapping({ print: { ...PRINT, qtyIn: "carton" } }), (e) => e.code === "PRINT_UNMAPPED");
});

test("print source: Edari sale → canonical with entry unit names, party name and zoned createdAt", () => {
  const { printable, refused } = buildCanonicalInvoices(SNAP, REF, PMAP);
  assert.deepEqual(refused, []);
  const { canonical, partyAccount } = printable[0];
  assert.equal(canonical.key, "edari:1");
  assert.equal(canonical.channel, "wholesale");
  assert.equal(canonical.partyName, "زبون تجريبي");
  assert.equal(canonical.createdAt, "2026-12-02T09:15:00+03:00");
  assert.deepEqual(canonical.lines.map((l) => [l.unit, l.unitFactor, l.qty, l.price]), [["كرتونة", 50, 2, 310]]);
  assert.equal(partyAccount.balanceBase, 500);
});

test("print source: base quantities convert to the entry unit; bonus, unknown unit and missing party are refused", () => {
  const base = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ Quant: 100, Price: 6.2 })] }, REF, { ...PMAP, print: { ...PRINT, qtyIn: "base" } });
  assert.deepEqual(base.printable[0].canonical.lines.map((l) => [l.qty, l.price]), [[2, 310]]);
  const bad = (snap) => buildCanonicalInvoices(snap, REF, PMAP).refused.map((r) => r.reason).join();
  assert.match(bad({ ...SNAP, invoice_lines_changed: [line({ OBonus: 1 })] }), /bonus/);
  assert.match(bad({ ...SNAP, invoice_lines_changed: [line({ OUnt: 2 })] }), /OUnt 2 unmapped/);
  assert.match(bad({ ...SNAP, invoice_heads_changed: [head({ Two: 999 })] }), /party account 999/);
  // purchases are not printed at all
  assert.equal(buildCanonicalInvoices({ invoice_heads_changed: [head({ Kind: 1, Book: 0 })], invoice_lines_changed: [line({ Kind: 1 })] }, REF, PMAP).printable.length, 0);
});

test("print: A4 and 80mm models come from the same canonical invoice with the current layouts", () => {
  const { canonical } = buildCanonicalInvoices(SNAP, REF, PMAP).printable[0];
  const a4 = buildInvoiceHtml(toPrintModel(canonical, { itemName, balance: { found: true, value: 500 } }));
  assert.ok(a4.includes("ماستر سليم أزرق") && a4.includes("كرتونة"));
  const r = toReceiptModel(canonical, { itemName, balance: { found: true, previous: 120, current: 740 } });
  assert.equal(r.InvoiceNumber, 42);
  assert.equal(r.Time, "9:15 AM");
  assert.equal(r.Date, "2026/12/2");
  assert.equal(r.NetTotal, 620);
  assert.deepEqual(r.Lines, [{ Name: "ماستر سليم أزرق (كرتونة)", Quantity: 2, UnitPrice: 310, Total: 620 }]);
  assert.throws(() => toReceiptModel({ ...canonical, createdAt: "2026-12-02T09:15:00" }, { itemName }), /explicit offset/);
});

test("receipt: date and time both come from the entry moment; mixed units get a per-unit quantity", () => {
  const { canonical } = buildCanonicalInvoices(SNAP, REF, PMAP).printable[0];
  // فاتورة بتاريخ 12/1 أُدخلت 12/2 الساعة 1:10 بعد منتصف الليل (2926): لا «2026/12/1 1:10 AM».
  const late = toReceiptModel({ ...canonical, date: "2026-12-01", createdAt: "2026-12-02T01:10:58+03:00" }, { itemName });
  assert.equal(late.Date, "2026/12/2");
  assert.equal(late.Time, "1:10 AM");
  assert.equal("QuantityByUnit" in late, false, "one unit: the single «الكمية:» line stays");
  const l0 = canonical.lines[0];
  const mixed = { ...canonical, lines: [l0, { ...l0, unit: "شرحة", unitFactor: 1, qty: 2 }, { ...l0, qty: 4 }, { ...l0, unit: "علبة", unitFactor: 1, qty: 0.5 }] };
  const r = toReceiptModel(mixed, { itemName });
  assert.deepEqual(r.QuantityByUnit, [{ Unit: l0.unit, Quantity: l0.qty + 4 }, { Unit: "شرحة", Quantity: 2 }, { Unit: "علبة", Quantity: 0.5 }]);
  assert.equal(r.TotalQuantity, l0.qty + 2 + 4 + 0.5);
  assert.equal("QuantityByUnit" in toReceiptModel({ ...mixed, lines: [l0, { ...l0, unit: " ", qty: 1 }] }, { itemName }), false, "a nameless unit is never guessed");
});

test("cash customer: a listed Edari Seq never prints a balance (A4 or 80mm)", async () => {
  const { balanceFor, readNoBalanceParties } = require("../workers/edari-print-preview.js");
  const item = buildCanonicalInvoices(SNAP, REF, PMAP).printable[0];
  assert.equal(balanceFor(item).found, true);
  const list = new Set([String(item.partyAccount.seq)]);
  assert.deepEqual(balanceFor(item, list), { found: false, hidden: true });
  const a4 = buildInvoiceHtml(toPrintModel(item.canonical, { itemName, balance: balanceFor(item, list) }));
  assert.doesNotMatch(a4, /الرصيد الحالي للزبون|غير متاح/, "A4: no balance row at all for a cash account");
  assert.match(buildInvoiceHtml(toPrintModel(item.canonical, { itemName, balance: balanceFor(item) })), /الرصيد الحالي للزبون/);
  const r = toReceiptModel(item.canonical, { itemName, balance: balanceFor(item, list) });
  assert.equal(r.BalanceFound, false);
  assert.equal(r.PreviousBalance, 0);
  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nobal-"));
  const f = path.join(dir, "p.json");
  fs.writeFileSync(f, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: [12, "34"] }));
  assert.deepEqual([...readNoBalanceParties(f)], ["12", "34"]);
  fs.writeFileSync(f, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: ["زبون سوري"] }));
  assert.throws(() => readNoBalanceParties(f), /Seq numbers only/);
  fs.writeFileSync(f, JSON.stringify({ parties: [] }));
  assert.throws(() => readNoBalanceParties(f), /required/);
  assert.equal(readNoBalanceParties(null), null);
});

test("print: historical, pre-cutover, zone-less and duplicate invoices are never printed", () => {
  const { canonical } = buildCanonicalInvoices(SNAP, REF, PMAP).printable[0];
  const ctx = { activeProvider: "edari", cutoverAt: "2026-12-02T06:00:00Z" };
  assert.equal(emissionDecision(canonical, ctx), "emit"); // 09:15+03 = 06:15Z
  assert.equal(emissionDecision(canonical, { ...ctx, cutoverAt: "2026-12-02T06:30:00Z" }), "suppress_before_cutover");
  assert.equal(emissionDecision({ ...canonical, createdAt: null }, ctx), "suppress_unknown_created_at");
  assert.equal(emissionDecision(canonical, { ...ctx, activeProvider: "ameen" }), "suppress_inactive_provider");
  const seen = new Map();
  const first = printDecision(seen, canonical);
  seen.set(canonical.key, first.fingerprint);
  assert.equal(first.decision, "new");
  assert.equal(printDecision(seen, canonical).decision, "duplicate");
  // the Edari empty-date sentinel never counts as a creation time
  const sentinel = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ DtCreated: "1899-12-30T00:00:00+02:00" })] }, REF, PMAP).printable[0].canonical;
  assert.equal(emissionDecision(sentinel, ctx), "suppress_unknown_created_at");
});

test("print source: invoices migrated from Ameen (renumbered by Edari) are tagged from the remarks and never emit", () => {
  const SYP = { ...PMAP, print: { ...PRINT, retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 } } };
  const snap = (remarks) => ({ invoice_heads_changed: [head({ Book: 0, Total: 15.6, remarks })], invoice_lines_changed: [line({ Book: 0, Quant: 2, Price: 7.8, OUnt: 0 })] });
  const migrated = buildCanonicalInvoices(snap("أمين مبيعات مركز 518 | ل.س. سعر 16000 | أمين2 5"), REF, SYP).printable[0];
  assert.equal(migrated.canonical.migratedFromAmeen, true);
  assert.equal(migrated.canonical.ameenRef, "ameen:main:مبيعات مركز:518");
  assert.equal(migrated.canonical.total, 249600, "the SYP rate later in the same remarks still applies");
  assert.equal(emissionDecision(migrated.canonical, { activeProvider: "edari", cutoverAt: "2026-12-01T00:00:00Z" }), "suppress_migrated");
  const fresh = buildCanonicalInvoices(snap("ل.س. سعر 16000"), REF, SYP).printable[0];
  assert.equal(fresh.canonical.migratedFromAmeen, false);
  assert.equal(fresh.review, undefined, "no review key in the JSON output");
  const odd = buildCanonicalInvoices(snap("تصحيح أمين 12 ل.س. سعر 16000"), REF, SYP).printable[0];
  assert.equal(odd.canonical.migratedFromAmeen, false, "a mention outside the tag shape is never claimed");
  assert.equal(odd.review, "AMEEN_MENTION_UNTAGGED");
});

test("print source: retail invoices print in SYP at the rate written in the remarks; no valid rate = refused", () => {
  const SYP = { ...PMAP, print: { ...PRINT, retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 } } };
  const retail = { invoice_heads_changed: [head({ Book: 0, Total: 15.6, remarks: "ل.س. سعر 16000" })], invoice_lines_changed: [line({ Book: 0, Quant: 2, Price: 7.8, OUnt: 0 })] };
  const c = buildCanonicalInvoices(retail, REF, SYP).printable[0].canonical;
  assert.equal(c.channel, "retail");
  assert.equal(c.currency, "SYP");
  assert.equal(c.total, 249600);
  assert.deepEqual(c.lines.map((l) => [l.unit, l.qty, l.price]), [["كروز", 2, 124800]]);
  const noRate = { ...retail, invoice_heads_changed: [head({ Book: 0, Total: 15.6, remarks: "" })] };
  assert.match(buildCanonicalInvoices(noRate, REF, SYP).refused[0].reason, /SYP rate/);
  // wholesale stays in USD
  assert.equal(buildCanonicalInvoices(SNAP, REF, SYP).printable[0].canonical.currency, "USD");
  assert.throws(() => assertPrintMapping({ print: { ...PRINT, retailSypRate: null } }), (e) => e.code === "PRINT_UNMAPPED");
});

test("price target: a card without a carton unit (UFactor2 = 0) gets the unit1 price and is idempotent", async () => {
  const io = fakeIo([{ ...CARD, Num: "0001", UFactor2: 0, SellPr1: 7.06 }]);
  const t = createEdariPriceTarget({ io, mapping: MAP });
  assert.deepEqual(await t.readPrices(["0001"]), [{ itemId: "0001", level: "wholesale", unit1: 7.06, unit2: null }]);
  await t.writePrices([{ itemId: "0001", level: "wholesale", unit1: 7.8, unit2: 390 }]);
  assert.equal(io.db.get("0001").SellPr1, 7.8);
  const { diffAgainstCurrent } = require("../lib/price-write-plan.js");
  assert.deepEqual(diffAgainstCurrent([{ itemId: "0001", level: "wholesale", unit1: 7.8, unit2: 390 }], await t.readPrices(["0001"])), []);
});

test("price target: a rounded unit price (12.083 × 12 = 144.996 vs carton 145) is written once and then idempotent", async () => {
  const { diffAgainstCurrent, verifyReadBack } = require("../lib/price-write-plan.js");
  let card = { Num: "25000", UFactor2: 12, SellCurr: "1", SellPr1: 0, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0 };
  const io = { async readCards() { return [card]; }, async writeCards(plan) { card = { ...card, SellPr1: plan[0].new }; return { status: "committed", allVerified: true }; } };
  const t = createEdariPriceTarget({ io, mapping: MAP });
  const e = [{ itemId: "25000", level: "wholesale", unit1: 12.083, unit2: 145 }];
  assert.equal(diffAgainstCurrent(e, await t.readPrices(["25000"])).length, 1);
  await t.writePrices(e);
  assert.equal(verifyReadBack(e, await t.readPrices(["25000"])).ok, true);
  assert.deepEqual(diffAgainstCurrent(e, await t.readPrices(["25000"])), []);
});

test("print model: line unit price and line total are carried for the archive layout with price columns", () => {
  const { canonical } = buildCanonicalInvoices(SNAP, REF, PMAP).printable[0];
  const m = toPrintModel(canonical, { itemName });
  assert.deepEqual(m.items, [{ name: "ماستر سليم أزرق", unit: "كرتونة", qty: 2, unitPrice: 310, total: { unit: "كرتونة", qty: 2 }, lineTotal: 620 }]);
  assert.ok(buildInvoiceHtml(m, { linePrices: true }).includes("620"));
});

test("print source: whole cartons display as cartons with the carton price; partial quantities stay in unit1; line total unchanged", () => {
  const DC = { ...PMAP, print: { ...PRINT, qtyIn: "base", displayCarton: true } };
  const whole = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 250, Price: 8.06 })], invoice_heads_changed: [head({ Total: 2015 })] }, REF, DC).printable[0].canonical;
  assert.deepEqual(whole.lines.map((l) => [l.unit, l.qty, l.price]), [["كرتونة", 5, 403]]);
  const part = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 30, Price: 6.2 })], invoice_heads_changed: [head({ Total: 186 })] }, REF, DC).printable[0].canonical;
  assert.deepEqual(part.lines.map((l) => [l.unit, l.qty, l.price]), [["كروز", 30, 6.2]]);
  const off = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 250, Price: 8.06 })] }, REF, { ...PMAP, print: { ...PRINT, qtyIn: "base" } }).printable[0].canonical;
  assert.equal(off.lines[0].unit, "كروز");
});

test("print model: invoice totals display with two decimals; the canonical (accounting) value is untouched", () => {
  const c = buildCanonicalInvoices({ ...SNAP, invoice_heads_changed: [head({ Total: 9120.006 })] }, REF, PMAP).printable[0].canonical;
  assert.equal(c.total, 9120.006);
  const m = toPrintModel(c, { itemName, balance: { found: true, value: 60668.1584 } });
  assert.equal(m.total, 9120.01);
  assert.equal(m.customerBalance, 60668.16);
});

test("rounding: SYP carton price and balance are rounded once, after the rate (no half-cent drift)", () => {
  const RET = { ...PMAP, print: { ...PRINT, qtyIn: "base", displayCarton: true } };
  const c = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 50, Price: 2.875 })], invoice_heads_changed: [head({ Total: 143.75 })] }, REF, RET).printable[0];
  assert.equal(c.partyAccount.balanceBase, Number(c.partyAccount.balanceBase));
  const r = toReceiptModel({ ...c.canonical, total: 143.755, discount: 0.004 }, { itemName, balance: { found: true, previous: 7.6875 * 16000 + 0.0049, current: 1.005 } });
  assert.equal(r.GrossTotal, 143.76);
  assert.equal(r.Discount, 0);
  assert.equal(r.CurrentBalance, 1.01);
  assert.equal(r.Lines[0].Total, Math.round(c.canonical.lines[0].qty * c.canonical.lines[0].price * 100) / 100);
});

test("receipt: a line shown in cartons carries the unit name next to the item name; unit-1 lines are unchanged", () => {
  const DC = { ...PMAP, print: { ...PRINT, qtyIn: "base", displayCarton: true } };
  const whole = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 250, Price: 8.06 })], invoice_heads_changed: [head({ Total: 2015 })] }, REF, DC).printable[0].canonical;
  assert.equal(toReceiptModel(whole, { itemName }).Lines[0].Name, "ماستر سليم أزرق (كرتونة)");
  const part = buildCanonicalInvoices({ ...SNAP, invoice_lines_changed: [line({ OUnt: 0, Quant: 30, Price: 6.2 })], invoice_heads_changed: [head({ Total: 186 })] }, REF, DC).printable[0].canonical;
  assert.equal(toReceiptModel(part, { itemName }).Lines[0].Name, "ماستر سليم أزرق");
});

test("live probe guard: one item, level 1, two modes only, rollback-probe never commits", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../tools/edari-write/edari-price-write.ps1", import.meta.url), "utf8");
  assert.match(src, /\[ValidateSet\('rollback-probe', 'same-price', 'change'\)\]/);
  assert.match(src, /\|new - old\| must be <= 0\.05/);
  assert.match(src, /edari live change: CONFLICT/);
  assert.match(src, /level = 1; expectedOld = \$null/);
  assert.match(src, /if \(\$live -and \$LiveTestMode -eq 'rollback-probe'\) \{ \$tx\.Rollback\(\)/);
  assert.match(src, /sandbox\/plan\/AllowZero options are not allowed with a live probe/);
  assert.equal((src.match(/-Port 16000 /g) || []).length, 3, "only the live-probe, live-plan and live-read branches may name the live port");
  assert.match(src, /edari live read: read-only mode refuses sandbox\/plan\/AllowZero\/Apply options/);
  assert.match(src, /edari live plan: expectedOld required on every line/);
  assert.match(src, /level \$lv not allowed \(1 wholesale, 2 half-wholesale = site retail; 3-5 never written\)/);
  assert.match(src, /-MaxBatch above 200 refused/);
});

test("customer phone: File11n.Address of the party card under the name (A4 + 80mm), leading zero kept; none ⇒ nothing", () => {
  const { cardPhone } = require("../adapters/edari-odbc/print-source.js");
  assert.equal(cardPhone(" 0944123456 "), "0944123456");
  assert.equal(cardPhone("0944 123 456"), "0944 123 456");
  for (const v of [null, undefined, "", "   ", "دوما ساحة الغنم", "12-3"]) assert.equal(cardPhone(v), null);
  const withPhone = { ...REF, accounts_raw: [{ ...REF.accounts_raw[0], Address: "0944123456" }] };
  const [p1] = buildCanonicalInvoices(SNAP, withPhone, PMAP).printable;
  assert.equal(p1.partyAccount.phone, "0944123456");
  const r1 = toReceiptModel(p1.canonical, { itemName, partyPhone: p1.partyAccount.phone });
  assert.equal(r1.CustomerPhone, "0944123456");
  const [p0] = buildCanonicalInvoices(SNAP, REF, PMAP).printable;
  assert.equal(p0.partyAccount.phone, null);
  const r0 = toReceiptModel(p0.canonical, { itemName, partyPhone: p0.partyAccount.phone });
  assert.equal("CustomerPhone" in r0, false, "no phone ⇒ no field, the 80mm renderer draws no line");
  const { CustomerPhone, ...rest } = r1;
  assert.deepEqual(rest, r0, "the phone changes nothing else on the receipt");
});
