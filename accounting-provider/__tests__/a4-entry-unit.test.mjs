// فاتورة الجملة A4 (طلب عمر 2027-01-02): الكمية والوحدة والسعر كما أُدخلت في الإداري، والإجمالي وحده بالكرتونة. بيانات وهمية كلها.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { fingerprint, toCanonical } = require("../lib/canonical-invoice.js");
const { toPrintModel } = require("../lib/print-model.js");
const { toReceiptModel } = require("../lib/receipt-model.js");
const { invoiceExpectations, checkRenderedText } = require("../workers/edari-archive-check.js");
const { buildInvoiceHtml, qtyText, cartonTotal } = require("../../tools/invoice-print/invoice-html.js");
const { sypFromPricedItems } = require("../../tools/manual-a4-print/lib/syp-view.js");
const mapping = require("../config/edari-odbc.mapping.json");
const mapping2027 = require("../config/edari-odbc.mapping-2027.json");

const PRINT = { unitByOUnt: mapping.print.unitByOUnt, entryUnitByOUnt: mapping.print.entryUnitByOUnt, qtyIn: "base", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false, displayCarton: true };
const CARDS = { 50: ["كروز", "كرتونة", 50], 70: ["كروز", "كرتونة", 70], 12: ["كروز", "كرتونة", 12], 120: ["علبة", "كرتونة", 120], 25: ["كروز", "شرحة", 25], 20: ["علبة", "طرد", 20], 6: ["قطعة ", "كرتونة", 6], 40: ["كف", "شرحة", 40], 24: ["دزينة", "طرد", 24], 9: ["علبة", "", 0], 8: ["أجندة", "صندوق خشبي", 8], 0: ["كروز", "", 0], 1: ["كروز", "كرتونة", 1] };
const REF = {
  items_raw: Object.entries(CARDS).map(([k, [Unt1, Unt2, UFactor2]]) => ({ Seq: 1000 + Number(k), Name1: `مادة ${k}`, Unt1, Unt2, UFactor2 })),
  accounts_raw: [{ Seq: 700, Name1: "زبون تجريبي", SubCount: 0, Acur: 0, Tot1: 0, Tot2: 0, Address: "0900000000" }],
};
const build = (rows, { book = 1, print = PRINT } = {}) => {
  const total = Math.round(rows.reduce((a, [, q, p]) => a + q * p, 0) * 1e6) / 1e6;
  const heads = [{ Seq: 1, Num: 1, Kind: 4, Book: book, Date: "2027-01-02T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: total, UnPosted: false, remarks: "" }];
  const lines = rows.map(([f, Quant, Price, OUnt = 0], i) => ({ Seq: i + 1, BillSeq: 1, Kind: 4, Book: book, Mat: 1000 + f, Mst: 1, Quant, OBonus: 0, Price, OUnt, OCurAvrg: 1, DtCreated: "2027-01-02T09:15:00+03:00", DtModified: null, Version: 1 }));
  const r = buildCanonicalInvoices({ invoice_heads_changed: heads, invoice_lines_changed: lines }, REF, { books: mapping.books, print });
  assert.deepEqual(r.refused, []);
  return r.printable[0];
};
const itemName = (id) => `مادة ${Number(id) - 1000}`;
const model = (rows, o) => { const p = build(rows, o); return { p, m: toPrintModel(p.canonical, { itemName, partyPhone: p.partyAccount.phone }) }; };
const shown = (m) => m.items.map((it) => `${qtyText(it)} ${it.unit} @${it.unitPrice}`);
const textOf = (html) => html.slice(html.indexOf("<body")).split(/<[^>]*>/).join(" ").replaceAll("&nbsp;", " ");

const oneLine = (html) => textOf(html).replace(/\s+/g, " ");
const toSyp = (m, k) => sypFromPricedItems({ number: 1, total: m.total, discount: 0, extra: 0 }, m.items, k, null);

test("owner example: 1 carton + 25 كروز + 5 كروز stay as entered, total 1.6 cartons", () => {
  const { m, p } = model([[50, 50, 6, 1], [50, 25, 6], [50, 5, 6]]);
  assert.deepEqual(shown(m), ["1 كرتونة @300", "25 كروز @6", "5 كروز @6"]);
  assert.deepEqual(m.items.map((i) => i.lineTotal), [300, 150, 30]);
  assert.equal(m.total, 480);
  assert.deepEqual(cartonTotal(m.items), { label: "إجمالي الكمية", text: "1.6 كرتونة", missing: [] });
  for (const o of [{ usdDetail: true, flowPages: true }, { linePrices: true }, {}]) {
    assert.match(oneLine(buildInvoiceHtml(m, o)), /إجمالي الكمية: 1\.6 كرتونة /);
  }
  invoiceExpectations(m, p.canonical);
});

test("no automatic conversion: whole second units typed in the first unit stay in the first unit", () => {
  const { m } = model([[50, 50, 6], [50, 250, 8.06], [24, 48, 0.354], [12, 36, 12.1]]);
  assert.deepEqual(shown(m), ["50 كروز @6", "250 كروز @8.06", "48 دزينة @0.354", "36 كروز @12.1"]);
  assert.equal(cartonTotal(m.items).text, "11 كرتونة");
});

test("OUnt 1 is the second unit of the card, whatever its name, with the price the user typed", () => {
  const { m } = model([[50, 25, 6, 1], [20, 40, 3, 1], [25, 50, 4, 1], [12, 24, 12.0833333333333, 1], [24, 480, 0.354166666666667, 1]]);
  assert.deepEqual(shown(m), ["0.5 كرتونة @300", "2 طرد @60", "2 شرحة @100", "2 كرتونة @145", "20 طرد @8.5"]);
  assert.deepEqual(mapping2027.print.entryUnitByOUnt, mapping.print.entryUnitByOUnt);
});

test("the total converts each line by its own card factor, then adds, then rounds once to one decimal", () => {
  const tot = (rows) => cartonTotal(model(rows).m.items).text;
  assert.equal(tot([[70, 35, 1], [12, 6, 1], [120, 60, 1]]), "1.5 كرتونة");
  assert.equal(tot([[12, 4, 1], [12, 4, 1], [12, 4, 1]]), "1 كرتونة");
  assert.equal(tot([[50, 2, 1], [50, 2, 1], [50, 1, 1]]), "0.1 كرتونة"); // كل سطر وحده يُقرَّب إلى صفر
  assert.equal(tot([[20, 30, 3], [25, 30, 4], [50, 5, 1]]), "2.8 كرتونة");
  assert.equal(tot([[50, 2, 5]]), "0.04 كرتونة"); // موجبة لا تُطبع صفراً
});

test("a card without a carton factor: no invented factor, the total is not available and the item is named", () => {
  const { m, p } = model([[50, 50, 6], [0, 39, 5], [1, 9, 5], [9, 5, 1], [9, 2, 1]]);
  assert.deepEqual(cartonTotal(m.items), { label: "إجمالي الكمية", text: "غير متاح", missing: ["مادة 0", "مادة 1", "مادة 9"] });
  assert.deepEqual(shown(m).slice(1, 4), ["39 كروز @5", "9 كروز @5", "5 علبة @1"]);
  const html = oneLine(buildInvoiceHtml(m, { usdDetail: true, flowPages: true }));
  assert.match(html, /إجمالي الكمية: غير متاح/);
  checkRenderedText(html, invoiceExpectations(m, p.canonical).filter((x) => x === "غير متاح"));
});

test("property: every factor, quantity and entry unit keeps line totals, invoice total and archive check", () => {
  for (const f of [6, 8, 12, 20, 24, 25, 40, 50, 70, 120]) for (let q = 1; q <= f * 3; q++) for (const u of [0, 1]) {
    const price = 1 + (q % 17) * 0.37;
    const { p, m } = model([[f, q, price, u], [50, 75, 6]]);
    assert.ok(Math.abs(m.items[0].lineTotal - q * price) < 1e-4);
    assert.ok(Math.abs(Number(qtyText(m.items[0]).replace(/,/g, "")) * m.items[0].unitPrice - m.items[0].lineTotal) < 0.0051, `${f}/${q}/${u}`);
    assert.ok(Math.abs(m.items[0].cartons - q / f) < 1e-9);
    invoiceExpectations(m, p.canonical);
  }
});

test("archive check still refuses a wrong quantity, unit factor or price", () => {
  const { p, m } = model([[50, 75, 6], [50, 50, 6, 1]]);
  const bad = (i, o) => invoiceExpectations({ ...m, items: m.items.map((it, n) => (n === i ? { ...it, ...o } : it)) }, p.canonical);
  assert.throws(() => bad(0, { qty: 76 }), /line_vs_source/);
  assert.throws(() => bad(0, { unitPrice: 300 }), /line_vs_source/);
  assert.throws(() => bad(1, { qty: 50 }), /line_vs_source/);
});

test("lira copy: same units and total quantity, money rounded per line exactly as before", () => {
  const { m } = model([[50, 5, 8.74], [24, 48, 0.354], [50, 50, 6, 1]]);
  const syp = toSyp(m, 143);
  assert.deepEqual(syp.items.map((i) => [qtyText(i), i.unit, i.unitPrice, i.lineTotal]),
    [["5", "كروز", 1249.8, 6249], ["48", "دزينة", 50.62, 2430], ["1", "كرتونة", 42900, 42900]]);
  assert.equal(syp.total, 6249 + 2430 + 42900);
  assert.equal(cartonTotal(syp.items).text, "3.1 كرتونة");
  assert.match(oneLine(buildInvoiceHtml(syp, { linePrices: true, accountRows: false, flowPages: true })), /إجمالي الكمية: 3\.1 كرتونة/);
});

test("wholesale sale returns follow the same rule", () => {
  const line = { itemId: "1", unit: "كرتونة", unitFactor: 50, qty: 1, price: 300, sheet: { unit: "كروز", factor: 1, qty: 50, price: 6, cartons: 1 } };
  const c = toCanonical("edari", { docId: "1", number: "1", kind: "sale_return", channel: "wholesale", date: "2027-01-02", partyId: "1", partyName: "ز", currency: "USD", total: 300, lines: [line] });
  const m = toPrintModel(c, { itemName: () => "م" });
  assert.deepEqual(shown(m), ["50 كروز @6"]);
  assert.equal(m.items[0].lineTotal, 300);
  invoiceExpectations(m, c);
});

test("the accounting fingerprint does not change, so archived invoices are not re-issued as modified", () => {
  const { canonical } = build([[50, 75, 6]]);
  const before = { ...canonical, lines: canonical.lines.map(({ sheet, ...l }) => l) };
  assert.ok(canonical.lines[0].sheet);
  assert.equal(fingerprint(canonical), fingerprint(before));
});

test("retail and the 80mm receipt are untouched", () => {
  const retail = build([[50, 75, 6]], { book: 0 });
  assert.equal(retail.canonical.lines[0].sheet, undefined);
  assert.equal(cartonTotal(toPrintModel(retail.canonical, { itemName }).items), null);
  const r = toReceiptModel(retail.canonical, { itemName });
  assert.equal(r.Lines[0].Name, "مادة 50");
  assert.equal(r.Lines[0].Quantity ?? r.Lines[0].Qty, 75);
  assert.equal(build([[50, 75, 6]], { print: { ...PRINT, displayCarton: false } }).canonical.lines[0].sheet, undefined);
});
