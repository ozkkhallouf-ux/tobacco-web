// الطباعة من الفاتورة الموحّدة: نفس HTML الذي يطبعه مراقب الأمين اليوم حرفياً.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { toCanonical } = require("../lib/canonical-invoice.js");
const { toPrintModel } = require("../lib/print-model.js");
const { buildInvoiceHtml } = require("../../tools/ameen-autoprint/invoice-html.js");

const NAMES = { "item-a": "مالبورو أحمر", "item-b": "<b>ونستون</b> & سلفر" };
const itemName = (id) => NAMES[id];
// «إجمالي الكمية بالكرتونة» (طلب عمر 2026-12-30) هو الفرق الوحيد المقصود عن ورقة الأمين؛ بدونه تبقى مطابقة حرفياً.
const plain = (m) => ({ ...m, items: m.items.map(({ cartonQty, ...it }) => it) });

// فاتورة جملة بالليرة مع تدوير (extra) ودفعة أولى ووحدتين مختلفتين، كما يبنيها groupIntoInvoices.
const ameenObject = {
  guid: "g-1", number: 1400, date: "2026-11-30", customer: "زبون تجريبي",
  total: 3000.98, discount: 0, firstPay: 1000, extra: 0.02, currencyVal: 0.00007547, currencyIso: "SYP",
  items: [{ name: "مالبورو أحمر", unit: "كرتونة", qty: 2 }, { name: "<b>ونستون</b> & سلفر", unit: "كروز", qty: 0.3 }],
  customerBalanceFound: true, customerBalance: 12500.5,
};
const canonical = toCanonical("edari", {
  docId: "E-77", number: "1400", kind: "sale", channel: "wholesale", date: "2026-11-30",
  partyId: "p-1", partyName: "زبون تجريبي", currency: "syp", total: 3000.98, discount: 0, extra: 0.02, paid: 1000,
  lines: [
    { itemId: "item-a", unit: "كرتونة", unitFactor: 50, qty: 2, price: 1200 },
    { itemId: "item-b", unit: "كروز", unitFactor: 1, qty: 0.30000000000000004, price: 2002.2 },
  ],
});

test("print model: canonical (any provider) renders byte-identical HTML to today's Ameen auto-print", () => {
  const model = toPrintModel(canonical, { itemName, balance: { found: true, value: 12500.5 } });
  assert.equal(buildInvoiceHtml(plain(model)), buildInvoiceHtml(ameenObject));
  assert.match(buildInvoiceHtml(model), /إجمالي الكمية بالكرتونة: 2\.006 كرتونة/);
  assert.equal(model.firstPay, 1000);
  assert.equal(model.items[1].qty, 0.3);
});

test("print model: missing balance prints «غير متاح», exactly like the watcher", () => {
  const model = toPrintModel(canonical, { itemName });
  const html = buildInvoiceHtml(plain(model));
  assert.equal(html, buildInvoiceHtml({ ...ameenObject, customerBalanceFound: false, customerBalance: null }));
  assert.ok(html.includes("غير متاح"));
});

test("print model: refuses instead of guessing (no item name, no number, unsupported kind, not canonical)", () => {
  assert.throws(() => toPrintModel(canonical, { itemName: () => "" }), /no name for item item-a/);
  assert.throws(() => toPrintModel(canonical, {}), /itemName resolver required/);
  assert.throws(() => toPrintModel({ ...canonical, number: null }, { itemName }), /invoice number required/);
  assert.throws(() => toPrintModel({ ...canonical, kind: "other" }, { itemName }), /not printed/);
  // فاتورة المشتريات تُرسم لأرشيف تيليغرام وحده (2026-12-19) وتحمل نوعها؛ الطباعة الورقية لا تبنيها أصلاً
  // (print-source يقتصر افتراضياً على sale/sale_return — edari-archive-purchases.test.mjs).
  assert.equal(toPrintModel({ ...canonical, kind: "purchase" }, { itemName }).docKind, "purchase");
  assert.equal(toPrintModel(canonical, { itemName }).docKind, undefined);
  assert.throws(() => toPrintModel({ ...canonical, schema: "x" }, { itemName }), /canonical invoice v1/);
});

test("print model: customer phone from the party card under the name, leading zero kept; none ⇒ same HTML", () => {
  const withPhone = buildInvoiceHtml(toPrintModel(canonical, { itemName, partyPhone: " 0944123456 " }));
  assert.match(withPhone, /<div class="ph">الهاتف: <bdi dir="ltr">0944123456<\/bdi><\/div>/);
  assert.ok(withPhone.indexOf('class="ph"') > withPhone.indexOf("زبون تجريبي"));
  for (const partyPhone of [null, "", "   "]) {
    const model = toPrintModel(canonical, { itemName, partyPhone });
    assert.equal(model.customerPhone, null);
    assert.equal(buildInvoiceHtml(model), buildInvoiceHtml(toPrintModel(canonical, { itemName })));
    assert.doesNotMatch(buildInvoiceHtml(model), /class="ph"/);
  }
});
