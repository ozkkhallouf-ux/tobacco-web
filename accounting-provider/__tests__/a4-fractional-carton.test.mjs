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
const { buildInvoiceHtml, quantityTotals, qtyText, cartonTotalText } = require("../../tools/ameen-autoprint/invoice-html.js");
const { sypFromPricedItems } = require("../../tools/manual-a4-print/lib/syp-view.js");
const mapping = require("../config/edari-odbc.mapping.json");

const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false, displayCarton: true };
const CARDS = { 50: ["كروز", "كرتونة", 50], 70: ["كروز", "كرتونة", 70], 12: ["كروز", "كرتونة", 12], 120: ["علبة", "كرتونة", 120], 25: ["كروز", "شرحة", 25], 20: ["علبة", "طرد", 20], 0: ["كروز", "", 0], 1: ["كروز", "كرتونة", 1] };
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
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");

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

test("each item uses its own card factor; no approved carton keeps the stored unit", () => {
  const { m } = model([[70, 105, 2], [12, 18, 10], [120, 30, 1.5], [25, 30, 4], [20, 7, 3], [0, 9, 5], [1, 9, 5]]);
  assert.deepEqual(shown(m), ["1.5 كرتونة @140", "1.5 كرتونة @120", "0.25 كرتونة @180", "30 كروز @4", "7 علبة @3", "9 كروز @5", "9 كروز @5"]);
});

test("a repeating fraction prints enough digits to reproduce the line total, and sums exactly", () => {
  const { m } = model([[12, 7, 10], [12, 4, 10], [12, 4, 10], [12, 4, 10], [12, 5, 10]]);
  assert.equal(qtyText(m.items[0]), "0.5833");
  for (const it of m.items) assert.ok(Math.abs(Number(qtyText(it)) * it.unitPrice - it.lineTotal) < 0.005);
  assert.deepEqual(quantityTotals(m.items).map((t) => qtyText(t)), ["2"]);
});

test("property: every factor and quantity keeps line totals, invoice total and archive check", () => {
  for (const f of [12, 50, 70, 120]) for (let q = 1; q <= f * 3; q++) {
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
  assert.match(html, /<td>30 كروز<\/td>/);
  assert.match(buildInvoiceHtml(m, {}), /1\.5 كرتونة/);
  checkRenderedText(textOf(html).replace(/\s+/g, " "), [qtyText(m.items[0]), qtyText(m.items[1])]);
  assert.throws(() => invoiceExpectations({ ...m, items: m.items.map((it, i) => (i ? it : { ...it, qty: 1.6 })) }, p.canonical), /line_vs_source/);
  const syp = sypFromPricedItems({ number: 1, total: m.total, discount: 0, extra: 0 }, m.items, 150, null);
  assert.deepEqual(syp.items.map((i) => [qtyText(i), i.unit, i.unitPrice, i.lineTotal]), [["1.5", "كرتونة", 45000, 67500], ["0.5833", "كرتونة", 18000, 10500], ["30", "كروز", 600, 18000]]);
});

test("one carton total: leftover كروز on the standard 50, item factors stay in the lines, full precision then 4 digits", () => {
  // نموذج عمر: 11.8333… + 39 ÷ 50 = 12.6133
  const { m } = model([[50, 50, 6], [50, 75, 6], [50, 125, 6], [50, 150, 6], [12, 18, 10], [12, 7, 10], [70, 105, 2], [120, 30, 1.5], [25, 30, 4], [0, 9, 5]]);
  assert.equal(cartonTotalText(m.items), "12.6133 كرتونة");
  for (const o of [{ usdDetail: true, flowPages: true }, {}]) {
    const t = textOf(buildInvoiceHtml(m, o)).replace(/\s+/g, " ");
    assert.match(t, /إجمالي الكمية بالكرتونة: 12\.6133 كرتونة/);
    assert.doesNotMatch(t, /39 كروز/);
  }
  assert.equal(cartonTotalText(model([[25, 50, 4]]).m.items), "1 كرتونة", "شرحتان من 25 كروز = 50 كروز");
  assert.equal(cartonTotalText(model([[12, 4, 1], [12, 4, 1], [12, 4, 1]]).m.items), "1 كرتونة");
  assert.equal(cartonTotalText(model([[50, 75, 6], [20, 7, 3]]).m.items), "1.5 كرتونة + 7 علبة", "علبة بلا معامل معتمد لا تُسقط");
  assert.equal(cartonTotalText(model([[20, 7, 3]]).m.items), null);
  const syp = sypFromPricedItems({ number: 1, total: m.total, discount: 0, extra: 0 }, m.items, 150, null);
  assert.equal(cartonTotalText(syp.items), "12.6133 كرتونة");
});

test("the accounting fingerprint does not change, so archived invoices are not re-issued as modified", () => {
  const { canonical } = build([[50, 75, 6]]);
  const before = { ...canonical, lines: canonical.lines.map(({ displayCarton, baseUnit, ...l }) => l) };
  assert.ok(canonical.lines[0].displayCarton);
  assert.equal(fingerprint(canonical), fingerprint(before));
});

test("retail and the 80mm receipt are untouched", () => {
  const retail = build([[50, 75, 6]], { book: 0 });
  assert.equal(retail.canonical.lines[0].displayCarton, undefined);
  assert.equal(retail.canonical.lines[0].baseUnit, undefined);
  assert.equal(cartonTotalText(toPrintModel(retail.canonical, { itemName }).items), null);
  const r = toReceiptModel(retail.canonical, { itemName });
  assert.equal(r.Lines[0].Name, "مادة 50");
  assert.equal(r.Lines[0].Quantity ?? r.Lines[0].Qty, 75);
  assert.equal(build([[50, 75, 6]], { print: { ...PRINT, displayCarton: false } }).canonical.lines[0].displayCarton, undefined);
});
