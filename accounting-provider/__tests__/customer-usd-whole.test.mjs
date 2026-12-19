// مبالغ الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19) في أرشيف الإداري: ما يتوقعه فحص المحتوى (edari-archive-check)
// هو حرفياً ما يطبعه القالب الرسمي — وإلا رُفض كل مستند دولار قبل الإرسال. بيانات وهمية بالكامل.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { invoiceExpectations, voucherExpectations, checkRenderedText, flat } = require("../workers/edari-archive-check.js");
const { buildInvoiceHtml } = require("../../tools/ameen-autoprint/invoice-html.js");
const { buildVoucherHtml } = require("../../tools/manual-a4-print/lib/voucher-html.js");

// نص الصفحة كما يقرؤه المتصفح (تقريب innerText: بلا وسوم ولا أنماط).
const visible = (html) => flat(html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&"));
const OPTIONS = { usdDetail: true, flowPages: true };

function invoicePair({ currencyIso = "USD", discount = 0.75, firstPay = 300.5, prev = 6050.748 } = {}) {
  const lines = [{ qty: 2, price: 775.375 }];
  const total = 1550.75;
  const net = total - discount;
  const model = {
    number: 9201, date: "2026-12-19", customer: "زبون تجريبي", currencyIso,
    total, discount, extra: 0, firstPay,
    customerBalanceFound: true, customerPreviousBalance: prev, customerBalance: prev + net - firstPay,
    items: lines.map((l) => ({ name: "صنف تجريبي", unit: "كرتونة", qty: l.qty, unitPrice: l.price, lineTotal: l.qty * l.price }))
  };
  const canonical = { total, discount, extra: 0, paid: firstPay, lines };
  return { model, canonical };
}

test("فاتورة دولار: كل ما يتوقعه الفحص موجود في الصفحة المطبوعة، والإجماليات بلا كسور", () => {
  const { model, canonical } = invoicePair();
  const expected = invoiceExpectations(model, canonical);
  const text = visible(buildInvoiceHtml(model, OPTIONS));
  assert.doesNotThrow(() => checkRenderedText(text, expected));
  assert.ok(expected.includes("1,550"), "الإجمالي بلا كسور");
  assert.ok(expected.includes("7,300"), "الرصيد الجديد 7300.998 ⇒ 7,300 (حذف لا تقريب)");
  assert.ok(!expected.some((s) => /^(4,501|7,300\.\d+|1,249\.\d+|300\.5)$/.test(s)), "لا كسور ولا تقريب لأعلى في الإجماليات والأرصدة");
  assert.match(text, /1,550\.75/, "إجمالي السطر يبقى بمنزلتيه (ليس من القاعدة)");
});

test("فاتورة دولار بحسم ظاهر: الصافي متوقع ومطبوع", () => {
  const { model, canonical } = invoicePair({ discount: 50.5 });
  const expected = invoiceExpectations(model, canonical);
  assert.doesNotThrow(() => checkRenderedText(visible(buildInvoiceHtml(model, OPTIONS)), expected));
  assert.ok(expected.includes("1,500"));
});

test("فاتورة ليرة: التوقعات والصفحة بمنزلتين كما كانت", () => {
  const { model, canonical } = invoicePair({ currencyIso: "SYP" });
  const expected = invoiceExpectations(model, canonical);
  assert.doesNotThrow(() => checkRenderedText(visible(buildInvoiceHtml(model, OPTIONS)), expected));
  assert.ok(expected.includes("1,550.75"));
});

test("سند قبض زبون دولار: المبلغ والأرصدة بلا كسور، متطابقة مع الصفحة", () => {
  const v = {
    kind: "receipt", number: 88, date: "2026-12-19", currencyIso: "USD", partyCurrencyIso: "USD",
    amount: 250.75, partyAmount: 250.75, amountUsd: 250.75, remarks: "",
    party: { name: "زبون تجريبي", code: "1211999", currency: "USD", kind: "customer" }, box: { name: "صندوق", code: "132" }
  };
  const balance = { found: true, previous: 1000.4, current: 749.65, effect: -250.75 };
  const expected = voucherExpectations(v, balance);
  assert.deepEqual(expected.slice(2), ["250", "1,000", "749"]);
  assert.doesNotThrow(() => checkRenderedText(visible(buildVoucherHtml(v, balance)), expected));
});

test("سند مورد بالدولار: كما كان بمنزلتين", () => {
  const v = {
    kind: "payment", number: 89, date: "2026-12-19", currencyIso: "USD", partyCurrencyIso: "USD",
    amount: 250.75, partyAmount: 250.75, amountUsd: 250.75, remarks: "",
    party: { name: "مورد تجريبي", code: "2211999", currency: "USD", kind: "supplier" }, box: { name: "صندوق", code: "132" }
  };
  const expected = voucherExpectations(v, null);
  assert.ok(expected.includes("250.75"));
  assert.doesNotThrow(() => checkRenderedText(visible(buildVoucherHtml(v, null)), expected));
});

test("فاتورة دولار بتدوير دون الدولار: «فرق الكسور» والصافي متوقعان ومطبوعان", () => {
  const lines = [{ qty: 1, price: 3000.98 }];
  const model = {
    number: 9202, date: "2026-12-19", customer: "زبون تجريبي", currencyIso: "USD", total: 3000.98, discount: 0, extra: 0.02, firstPay: 0,
    customerBalanceFound: true, customerPreviousBalance: 10, customerBalance: 3011,
    items: [{ name: "صنف تجريبي", unit: "كرتونة", qty: 1, unitPrice: 3000.98, lineTotal: 3000.98 }]
  };
  const expected = invoiceExpectations(model, { total: 3000.98, discount: 0, extra: 0.02, paid: 0, lines });
  const text = visible(buildInvoiceHtml(model, OPTIONS));
  assert.ok(expected.includes("3,001"), "الصافي");
  assert.match(text, /فرق الكسور \+ \$ 1/);
  assert.doesNotThrow(() => checkRenderedText(text, expected));
});
