// كرتونة كسرية في فاتورة الجملة A4 (طلب عمر 2026-12-30): عرض فقط، بمعامل بطاقة كل مادة. بيانات وهمية كلها.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { fingerprint } = require("../lib/canonical-invoice.js");
const { toPrintModel } = require("../lib/print-model.js");
const { toReceiptModel } = require("../lib/receipt-model.js");
const { invoiceExpectations, checkRenderedText } = require("../workers/edari-archive-check.js");
const { buildInvoiceHtml, quantityTotals, qtyText, unitTotals } = require("../../tools/ameen-autoprint/invoice-html.js");
const { sypFromPricedItems } = require("../../tools/manual-a4-print/lib/syp-view.js");
const mapping = require("../config/edari-odbc.mapping.json");

const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false, displayCarton: true };
const CARDS = { 50: ["كروز", "كرتونة", 50], 70: ["كروز", "كرتونة", 70], 12: ["كروز", "كرتونة", 12], 120: ["علبة", "كرتونة", 120], 25: ["كروز", "شرحة", 25], 20: ["علبة", "طرد", 20], 6: ["قطعة ", "كرتونة", 6], 40: ["كف", "شرحة", 40], 24: ["دزينة", "طرد", 24], 9: ["علبة", "", 0], 8: ["أجندة", "صندوق خشبي", 8], 0: ["كروز", "", 0], 1: ["كروز", "كرتونة", 1] };
const REF = {
  items_raw: Object.entries(CARDS).map(([k, [Unt1, Unt2, UFactor2]]) => ({ Seq: 1000 + Number(k), Name1: `مادة ${k}`, Unt1, Unt2, UFactor2 })),
  accounts_raw: [{ Seq: 700, Name1: "زبون تجريبي", SubCount: 0, Acur: 0, Tot1: 0, Tot2: 0, Address: "0900000000" }],
};
const build = (rows, { book = 1, print = PRINT } = {}) => {
  const total = Math.round(rows.reduce((a, [, q, p]) => a + q * p, 0) * 1e6) / 1e6;
  const heads = [{ Seq: 1, Num: 1, Kind: 4, Book: book, Date: "2027-01-02T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: total, UnPosted: false, remarks: "" }];
  const lines = rows.map(([f, Quant, Price], i) => ({ Seq: i + 1, BillSeq: 1, Kind: 4, Book: book, Mat: 1000 + f, Mst: 1, Quant, OBonus: 0, Price, OUnt: 0, OCurAvrg: 1, DtCreated: "2027-01-02T09:15:00+03:00", DtModified: null, Version: 1 }));
  const r = buildCanonicalInvoices({ invoice_heads_changed: heads, invoice_lines_changed: lines }, REF, { books: mapping.books, print });
  assert.deepEqual(r.refused, []);
  return r.printable[0];
};
const itemName = (id) => `مادة ${Number(id) - 1000}`;
const model = (rows, o) => { const p = build(rows, o); return { p, m: toPrintModel(p.canonical, { itemName, partyPhone: p.partyAccount.phone }) }; };
const shown = (m) => m.items.map((it) => `${qtyText(it)} ${it.unit} @${it.unitPrice}`);
const textOf = (html) => html.slice(html.indexOf("<body")).split(/<[^>]*>/).join(" ").replaceAll("&nbsp;", " ");

test("factor 50: 50/75/125/150 → 1, 1.5, 2.5, 3 cartons at the carton price", () => {
  const { m, p } = model([[50, 50, 6], [50, 75, 6], [50, 125, 6], [50, 150, 6]]);
  assert.deepEqual(shown(m), ["1 كرتونة @300", "1.5 كرتونة @300", "2.5 كرتونة @300", "3 كرتونة @300"]);
  assert.deepEqual(m.items.map((i) => i.lineTotal), [300, 450, 750, 900]);
  assert.equal(m.total, 2400);
  assert.deepEqual(quantityTotals(m.items), [{ qty: 8, unit: "كرتونة" }]);
  assert.equal(p.canonical.lines[1].unit, "كروز");
  assert.equal(p.canonical.lines[1].qty, 75);
  assert.equal(p.canonical.lines[1].price, 6);
});

test("each item uses its own card factor; any second unit name is used, none keeps the stored unit", () => {
  const { m } = model([[70, 105, 2], [12, 18, 10], [120, 30, 1.5], [25, 30, 4], [20, 7, 3], [6, 9, 2], [40, 60, 1], [24, 36, 1], [8, 4, 1], [9, 5, 1], [0, 9, 5], [1, 9, 5]]);
  assert.deepEqual(shown(m), ["1.5 كرتونة @140", "1.5 كرتونة @120", "0.25 كرتونة @180", "1.2 شرحة @100", "0.35 طرد @60", "1.5 كرتونة @12", "1.5 شرحة @40", "1.5 طرد @24", "0.5 صندوق خشبي @8", "5 علبة @1", "9 كروز @5", "9 كروز @5"]);
});

test("a repeating fraction prints enough digits to reproduce the line total, and sums exactly", () => {
  const { m } = model([[12, 7, 10], [12, 4, 10], [12, 4, 10], [12, 4, 10], [12, 5, 10]]);
  assert.equal(qtyText(m.items[0]), "0.5833");
  for (const it of m.items) assert.ok(Math.abs(Number(qtyText(it)) * it.unitPrice - it.lineTotal) < 0.005);
  assert.deepEqual(quantityTotals(m.items).map((t) => qtyText(t)), ["2"]);
});

test("property: every factor and quantity keeps line totals, invoice total and archive check", () => {
  for (const f of [6, 8, 12, 20, 24, 25, 40, 50, 70, 120]) for (let q = 1; q <= f * 3; q++) {
    const price = 1 + (q % 17) * 0.37;
    const { p, m } = model([[f, q, price], [50, 75, 6]]);
    assert.equal(m.items[0].lineTotal, Math.round(q * price * 1e6) / 1e6);
    assert.ok(Math.abs(Number(qtyText(m.items[0]).replace(/,/g, "")) * m.items[0].unitPrice - m.items[0].lineTotal) < 0.0051, `${f}/${q}`);
    invoiceExpectations(m, p.canonical);
  }
});

test("rendered A4 (priced and unpriced), archive text check and the lira copy show the carton", () => {
  const { p, m } = model([[50, 75, 6], [12, 7, 10], [25, 30, 4]]);
  const html = buildInvoiceHtml(m, { linePrices: true });
  assert.match(html, /<td>1\.5 كرتونة<\/td>/);
  assert.match(html, /<td>0\.5833 كرتونة<\/td>/);
  assert.match(html, /<td>1\.2 شرحة<\/td>/);
  assert.match(buildInvoiceHtml(m, {}), /1\.5 كرتونة/);
  checkRenderedText(textOf(html).replace(/\s+/g, " "), [qtyText(m.items[0]), qtyText(m.items[1])]);
  assert.throws(() => invoiceExpectations({ ...m, items: m.items.map((it, i) => (i ? it : { ...it, qty: 1.6 })) }, p.canonical), /line_vs_source/);
  const syp = sypFromPricedItems({ number: 1, total: m.total, discount: 0, extra: 0 }, m.items, 150, null);
  assert.deepEqual(syp.items.map((i) => [qtyText(i), i.unit, i.unitPrice, i.lineTotal]), [["1.5", "كرتونة", 45000, 67500], ["0.5833", "كرتونة", 18000, 10500], ["1.2", "شرحة", 15000, 18000]]);
});

test("quantity total: per second unit, leftover كروز on the standard 50, never mixing units", () => {
  const tot = (rows) => unitTotals(model(rows).m.items);
  const cartons = [[50, 50, 6], [50, 75, 6], [50, 125, 6], [50, 150, 6], [12, 18, 10], [12, 7, 10], [70, 105, 2], [120, 30, 1.5]];
  assert.deepEqual(tot([...cartons, [0, 39, 5]]), { label: "إجمالي الكمية بالكرتونة", text: "12.6 كرتونة" }); // مثال عمر
  assert.deepEqual(tot([[20, 30, 3], ...cartons, [0, 39, 5], [6, 9, 2], [25, 30, 4], [9, 5, 1], [24, 12, 1]]),
    { label: "إجمالي الكمية", text: "14.1 كرتونة + 2 طرد + 1.2 شرحة + 5 علبة" });
  assert.deepEqual(tot([[20, 40, 3], [20, 7, 3]]), { label: "إجمالي الكمية", text: "2.4 طرد" });
  assert.equal(tot([[12, 4, 1], [12, 4, 1], [12, 4, 1]]).text, "1 كرتونة");
  // موجبة صغيرة لا تظهر صفراً، والبقية بمنزلة واحدة.
  assert.equal(tot([[0, 2, 5], [20, 41, 3]]).text, "0.04 كرتونة + 2.1 طرد");
  assert.equal(tot([[120, 0.5, 5]]).text, "0.004 كرتونة");
  const { m } = model([[50, 75, 6], [20, 30, 3]]);
  for (const o of [{ usdDetail: true, flowPages: true }, {}]) assert.match(textOf(buildInvoiceHtml(m, o)).replace(/\s+/g, " "), /إجمالي الكمية: 1\.5 كرتونة \+ 1\.5 طرد/);
  assert.equal(unitTotals(sypFromPricedItems({ number: 1, total: m.total, discount: 0, extra: 0 }, m.items, 150, null).items).text, "1.5 كرتونة + 1.5 طرد");
});

test("the accounting fingerprint does not change, so archived invoices are not re-issued as modified", () => {
  const { canonical } = build([[50, 75, 6]]);
  const before = { ...canonical, lines: canonical.lines.map(({ displayUnit, ...l }) => l) };
  assert.ok(canonical.lines[0].displayUnit);
  assert.equal(fingerprint(canonical), fingerprint(before));
});

test("retail and the 80mm receipt are untouched", () => {
  const retail = build([[50, 75, 6]], { book: 0 });
  assert.equal(retail.canonical.lines[0].displayUnit, undefined);
  assert.equal(unitTotals(toPrintModel(retail.canonical, { itemName }).items), null);
  const r = toReceiptModel(retail.canonical, { itemName });
  assert.equal(r.Lines[0].Name, "مادة 50");
  assert.equal(r.Lines[0].Quantity ?? r.Lines[0].Qty, 75);
  assert.equal(build([[50, 75, 6]], { print: { ...PRINT, displayCarton: false } }).canonical.lines[0].displayUnit, undefined);
});
