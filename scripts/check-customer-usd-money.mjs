#!/usr/bin/env node
// ============================================================================
// فحص «مبالغ الزبائن بالدولار بلا كسور» (طلب عمر 2026-12-19).
//
// القاعدة: حذف الكسر باتجاه الصفر (لا تقريب لأعلى) مديناً أو دائناً، بلا «.00»، بفواصل الآلاف، وما دون الدولار «0».
// عرض وطباعة فقط — القيم المحاسبية لا تُمسّ. لا تنطبق على أسعار المواد ولا الكلفة ولا الموردين ولا الصناديق ولا
// حسابات الليرة.
//
// يغطي: المحرك المركزي (متجهات ذهبية)، تطابق نسخة Deno بايتاً ببايت، محمّل Node، دوال src/app.js الحقيقية داخل vm
// (كشف الحساب، الذمم، المستندات وسطر «فرق الكسور»)، قالب فاتورة A4، سند A4، فحص محتوى الأرشيف، وبوت تيليغرام.
// كل البيانات وهمية.
// ============================================================================
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${String(e && e.message).split("\n").slice(0, 8).join("\n     ")}`); }
};

const SRC = "src/customer-usd-money.js";
const engineSource = readFileSync(SRC, "utf8");

// تحميل المحرك كما في المتصفح (globalThis) داخل سياق معزول.
function browserEngine() {
  const box = { Intl, Number, Math, String, Object };
  vm.createContext(box);
  vm.runInContext(engineSource, box);
  return box.ozkCustomerUsdMoney;
}
const money = browserEngine();

// ── المتجهات الذهبية (مشتركة مع scripts/check-customer-usd-money-sql.mjs) ──────────────────────────
const VECTORS = [
  [0, "0"], [0.98, "0"], [-0.5, "0"], [-0.999, "0"], [1, "1"], [1.999, "1"], [-1.999, "-1"],
  [1234.99, "1,234"], [-1234.99, "-1,234"], [7300.998, "7,300"], [204817.99, "204,817"],
  [99.99999999997, "100"], [1000000, "1,000,000"], [-12345678.5, "-12,345,678"],
  ["1,234.56", "1,234"], [" -77.9 ", "-77"]
];

test("المحرك: المتجهات الذهبية (حذف باتجاه الصفر، بلا .00، فواصل آلاف، ما دون الدولار 0)", () => {
  for (const [v, want] of VECTORS) assert.equal(money.format(v), want, String(v));
});
test("المحرك: لا «-0» ولا «.00» في أي ناتج", () => {
  for (let i = -300; i <= 300; i += 1) {
    const s = money.format(i / 97);
    assert.notEqual(s, "-0");
    assert.doesNotMatch(s, /\./);
  }
});
test("المحرك: قيمة غير صالحة ⇒ البديل لا صفر صامت", () => {
  for (const v of [null, undefined, "", "abc", Infinity, NaN]) {
    assert.equal(money.format(v), "—");
    assert.equal(money.truncate(v), null);
  }
  assert.equal(money.format(null, "0"), "0");
});
test("المحرك: truncate وfraction متكاملان (القيمة = المطبوع + الكسر)", () => {
  for (const v of [1234.99, -44.72, 0.984, 7300.998, -0.5, 100, 99.99999999997]) {
    const sum = Math.round((money.truncate(v) + money.fraction(v)) * 1e6) / 1e6;
    assert.equal(sum, Math.round(v * 1e6) / 1e6, String(v));
    assert.ok(Math.abs(money.fraction(v)) < 1);
  }
  assert.equal(money.fraction(-44.72), -0.72);
});
test("المحرك: isUsd يعرف الدولار فقط، والفارغ ليس دولاراً", () => {
  for (const c of ["$", "USD", "usd", "US$", "دولار", "$ USD"]) assert.equal(money.isUsd(c), true, c);
  for (const c of ["", null, "ل.س", "SYP", "ليرة"]) assert.equal(money.isUsd(c), false, String(c));
});
test("المحرك: printedDrift يقيس فرق الأرقام المطبوعة", () => {
  assert.equal(money.printedDrift({ previous: 10.6, amount: 10.6, next: 21.2 }), 1);
  assert.equal(money.printedDrift({ previous: 100, amount: 50, next: 150 }), 0);
  assert.equal(money.printedDrift({ previous: 100.9, amount: 50.9, discount: 0.8, next: 151 }), 1);
});
test("المحرك: واجهة مجمّدة بإصدار", () => {
  assert.equal(money.VERSION, 1);
  assert.ok(Object.isFrozen(money));
});

// ── النسخ والمحمّل ──────────────────────────────────────────────────────────────────────────────
test("نسخة Deno (_shared) مطابقة للمصدر بايتاً ببايت", () => {
  assert.equal(readFileSync("supabase/functions/_shared/customer-usd-money.js", "utf8"), engineSource);
});
test("محمّل Node للطباعة يعطي النتائج نفسها", () => {
  const loaded = require("../tools/ameen-autoprint/customer-usd-money.js").load();
  for (const [v, want] of VECTORS) assert.equal(loaded.format(v), want, String(v));
});
test("الموقع يحمّل المحرك قبل app.js وبمعامل نسخة، والكاش يضمّه، وحزمة A4 اليدوية تحمله", () => {
  const html = readFileSync("index.html", "utf8");
  const iEngine = html.indexOf('src="src/customer-usd-money.js?v=tobacco-');
  const iApp = html.indexOf('src="src/app.js?v=tobacco-');
  assert.ok(iEngine > 0 && iApp > iEngine);
  assert.match(readFileSync("public/service-worker.js", "utf8"), /"src\/customer-usd-money\.js"/);
  assert.match(readFileSync("tools/manual-a4-print/bundle-files.json", "utf8"), /"src\/customer-usd-money\.js"/);
});

// ── src/app.js: الدوال الحقيقية داخل vm ─────────────────────────────────────────────────────────
const appJs = readFileSync("src/app.js", "utf8");
const fnSource = (name) => {
  const m = appJs.match(new RegExp(`\\nfunction ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}\\n`));
  if (!m) throw new Error(`لم أجد ${name} في src/app.js`);
  return m[0];
};
const APP_FNS = ["escapeHtml", "roundPrice", "formatMoney", "formatInvoiceMoney", "formatCustomerUsd", "customerUsdWholeApplies",
  "customerAmountText", "receivablesAccountSection", "receivablesNativeBalance", "balanceText", "voucherIsCustomerDoc", "voucherMoney",
  "pushCustomerUsdFractionDrift", "pushInvoiceRoundingDrift", "voucherInvoiceBalanceRows", "receivablesMoney", "receivablesMoneyHtml"];
function appBox({ withEngine = true } = {}) {
  const box = { Intl, Number, Math, String, Object, Array, JSON, RegExp };
  vm.createContext(box);
  vm.runInContext(appJs.match(/const RECEIVABLES_NATIVE_SETTLED_BELOW = [^;]+;/)[0].replace("const ", "var "), box);
  if (withEngine) vm.runInContext(engineSource, box);
  vm.runInContext(APP_FNS.map(fnSource).join("\n"), box);
  return box;
}
const app = appBox();
const run = (expr) => vm.runInContext(expr, app);

test("app.js: formatCustomerUsd = المحرك، وبلا المحرك يرجع للصياغة القديمة", () => {
  assert.equal(run("formatCustomerUsd(1234.99)"), "1,234");
  assert.equal(run("formatCustomerUsd(-0.98)"), "0");
  const legacy = appBox({ withEngine: false });
  assert.equal(vm.runInContext("formatCustomerUsd(1234.99)", legacy), vm.runInContext("formatMoney(1234.99)", legacy));
});
test("app.js: customerAmountText — زبون دولار بلا كسور؛ الليرة والمورد بالصياغة القديمة حرفياً", () => {
  assert.equal(run(`customerAmountText({ accountClass: "customer" }, 1234.99)`), "1,234");
  assert.equal(run(`customerAmountText({}, 0.98)`), "0");
  assert.equal(run(`customerAmountText({ accountClass: "customer", accountCurrencyIsBase: false, balanceAccountCcy: 19000000, accountCurrency: "ل.س." }, 1234.99)`), run("formatMoney(1234.99)"));
  assert.equal(run(`customerAmountText({ accountClass: "supplier" }, 1234.99)`), run("formatMoney(1234.99)"));
  assert.equal(run(`customerAmountText({ isSupplier: true }, 1234.99)`), run("formatMoney(1234.99)"));
  assert.equal(run(`customerAmountText({ accountClass: "cash" }, 1234.99)`), run("formatMoney(1234.99)"));
});
test("app.js: balanceText — دون الدولار ⇒ «مسدّد (صفر)»، والاتجاه محفوظ للدائن", () => {
  assert.equal(run(`balanceText(0.75, "$", formatCustomerUsd)`), "مسدّد (صفر)");
  assert.equal(run(`balanceText(-0.4, "$", formatCustomerUsd)`), "مسدّد (صفر)");
  assert.equal(run(`balanceText(1250.9, "$", formatCustomerUsd)`), "1,250 $ (عليكم)");
  assert.equal(run(`balanceText(-1250.9, "$", formatCustomerUsd)`), "1,250 $ (لكم)");
  assert.equal(run(`balanceText(1250.9, "$")`), `${run("formatMoney(1250.9)")} $ (عليكم)`, "الصياغة القديمة بلا تغيير");
});
test("app.js: voucherMoney — مستند زبون بالدولار فقط", () => {
  assert.equal(run(`voucherMoney({ type: "invoice" }, "$", formatInvoiceMoney) === formatCustomerUsd`), true);
  assert.equal(run(`voucherMoney({ type: "receipt" }, "USD", formatMoney) === formatCustomerUsd`), true);
  assert.equal(run(`voucherMoney({ type: "invoice" }, "ل.س", formatInvoiceMoney) === formatInvoiceMoney`), true);
  assert.equal(run(`voucherMoney({ type: "payment" }, "$", formatMoney) === formatMoney`), true, "سند صرف عام (مورد/مصروف) كما كان");
  assert.equal(run(`voucherMoney({ type: "payment", customerLedger: true }, "$", formatMoney) === formatCustomerUsd`), true);
});
// المدخلات تمرّ عبر السياق لا عبر نص الكود.
const rowsOf = (v, cur, balCur, isRet) => {
  app.__rowsArgs = [v, cur, balCur, isRet];
  return run("(() => { const rows = []; const [v, c, b, r] = __rowsArgs; voucherInvoiceBalanceRows(rows, v, c, b, r); return JSON.stringify(rows); })()");
};
test("app.js: فاتورة دولار — كل المبالغ بلا كسور وسطر «فرق الكسور» يغلق المعادلة المطبوعة", () => {
  const rows = JSON.parse(rowsOf({ type: "invoice", prevBalance: 10.6, amount: 10.6, newBalance: 21.2 }, "$", "$", false));
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.value]));
  assert.equal(byLabel["الرصيد السابق"], "10 $ (عليكم)");
  assert.equal(byLabel["قيمة هذه الفاتورة"], "10 $");
  assert.equal(byLabel["فرق الكسور"], "+ 1 $");
  assert.equal(byLabel["الرصيد الجديد"], "21 $ (عليكم)");
  for (const r of rows) assert.doesNotMatch(r.value, /\.\d/, r.label);
});
test("app.js: فاتورة دولار متطابقة ⇒ لا سطر فرق؛ حسم ودفعة بلا كسور", () => {
  const rows = JSON.parse(rowsOf({ type: "invoice", prevBalance: 1000, amount: 500.75, discount: 0.75, payment: 200, newBalance: 1300 }, "$", "$", false));
  assert.ok(!rows.some((r) => r.label === "فرق الكسور"));
  assert.ok(rows.some((r) => r.label === "الحسم" && r.value === "− 0 $"));
  assert.equal(rows.at(-1).value, "1,300 $ (عليكم)");
});
test("app.js: مرتجع دولار — فرق الكسور بإشارة المرتجع", () => {
  const rows = JSON.parse(rowsOf({ type: "return", prevBalance: 100.5, amount: 20.6, newBalance: 79.9 }, "$", "$", true));
  const map = Object.fromEntries(rows.map((r) => [r.label, r.value]));
  assert.equal(map["قيمة هذا المرتجع"], "20 $");
  // 100 − 20 = 80 ≠ 79 ⇒ فرق −1
  assert.equal(map["فرق الكسور"], "− 1 $");
  assert.equal(map["الرصيد الجديد"], "79 $ (عليكم)");
});
test("app.js: فاتورة ليرة — صياغتها القديمة بلا تغيير ولا سطر «فرق الكسور»", () => {
  const rows = JSON.parse(rowsOf({ type: "invoice", prevBalance: 1500000.4, amount: 250000.6, newBalance: 1750001 }, "ل.س", "ل.س", false));
  assert.ok(!rows.some((r) => r.label === "فرق الكسور"));
  assert.equal(rows[0].value, `${run("formatInvoiceMoney(1500000.4)")} ل.س (عليكم)`);
});
test("app.js: تقرير الذمم — زبون دولار بلا كسور، والمورد والليرة كما كانت", () => {
  assert.equal(run(`receivablesMoney(-1234.99, "$", { whole: true })`), "-$1,234");
  assert.equal(run(`receivablesMoney(0.98, "$", { whole: true })`), "$0");
  assert.equal(run(`receivablesMoney(1234.5, "$")`), "$1,234.50");
  assert.equal(run(`receivablesMoney(2000, "ل.س", { whole: true })`), run(`receivablesMoney(2000, "ل.س")`));
  assert.match(run(`receivablesMoneyHtml(1234.99, "$", "", { whole: true })`), />\$1,234</);
});
test("app.js: المواضع المعدّلة تمرّ بالدالة المركزية، وأسعار المواد والكلفة لا تمرّ بها", () => {
  const priceFns = ["invoiceLinePrice", "priceItemCard", "costText"].filter((n) => new RegExp(`\\nfunction ${n}\\(`).test(appJs));
  for (const n of priceFns) assert.doesNotMatch(fnSource(n), /formatCustomerUsd|customerAmountText/, n);
  for (const n of ["customerStatementPdfMarkup", "customerBalanceRow", "customerBalanceDisplay"]) assert.match(fnSource(n), /customerAmountText/, n);
  assert.equal((appJs.match(/ozkCustomerUsdMoney/g) || []).length, 4, "مداخل المحرك محصورة: formatCustomerUsd وvoucherMoney وفرق الكسور وتقرير الذمم");
});

// ── قالب فاتورة A4 (الطباعة التلقائية واليدوية والأرشيف) ──────────────────────────────────────
const { buildInvoiceHtml } = require("../tools/ameen-autoprint/invoice-html.js");
const invoice = (over = {}) => ({
  number: 9101, date: "2026-12-19", customer: "زبون اختبار", currencyIso: "USD",
  total: 1550.75, discount: 0.75, extra: 0, firstPay: 300.5, customerBalanceFound: true, customerBalance: 7300.998, customerPreviousBalance: 6050.748,
  items: [{ name: "صنف تجريبي", unit: "كرتونة", qty: 2, unitPrice: 775.375, lineTotal: 1550.75 }],
  ...over
});
const { visibleText } = require("./lib/visible-text.cjs");
const textOf = (html) => visibleText(html).replace(/\s+/g, " ");
test("A4 دولار: الإجمالي والمدفوع والمتبقي والرصيد بلا كسور، وحسم دون الدولار مخفي", () => {
  const t = textOf(buildInvoiceHtml(invoice()));
  assert.match(t, /إجمالي الفاتورة \$ 1,550 /);
  assert.match(t, /المدفوع \$ 300 /);
  assert.match(t, /المتبقي من هذه الفاتورة \$ 1,249 /);
  assert.match(t, /الرصيد الحالي للزبون \$ 7,300 /);
  assert.doesNotMatch(t, /الحسم/);
  assert.doesNotMatch(t, /1,550\.75|7,300\.998|4,501/);
});
test("A4 دولار تفصيلي (usdDetail): أسعار الأسطر بمنازلها كما هي، والإجماليات بلا كسور مع «فرق الكسور»", () => {
  const t = textOf(buildInvoiceHtml(invoice({ discount: 0 , total: 10.6, firstPay: 0, customerPreviousBalance: 10.6, customerBalance: 21.2,
    items: [{ name: "صنف تجريبي", unit: "كرتونة", qty: 1, unitPrice: 10.6, lineTotal: 10.6 }] }), { usdDetail: true }));
  assert.match(t, /10\.60/, "سعر الوحدة وإجمالي السطر بمنزلتين كما كانا");
  assert.match(t, /الرصيد السابق للزبون \$ 10 /);
  assert.match(t, /فرق الكسور \+ \$ 1 /);
  assert.match(t, /الرصيد الجديد للزبون \$ 21 /);
});
test("A4 دولار: حذف كسر تدوير/حسم يُظهر «فرق الكسور» فتبقى معادلة الصافي المطبوعة صحيحة", () => {
  const t = textOf(buildInvoiceHtml(invoice({ total: 3000.98, discount: 0, extra: 0.02, firstPay: 0, items: [] })));
  assert.match(t, /إجمالي الفاتورة \$ 3,000 .*فرق الكسور \+ \$ 1 الصافي \$ 3,001 /);
  const t2 = textOf(buildInvoiceHtml(invoice({ total: 100, discount: 1.83, firstPay: 0, items: [] })));
  assert.match(t2, /الحسم \$ 1 فرق الكسور − \$ 1 الصافي \$ 98 /);
});
test("A4 ليرة: لا تغيير إطلاقاً", () => {
  const syp = invoice({ currencyIso: "SYP", total: 1550000.75, discount: 0, firstPay: 0, customerBalance: 4500000.5 });
  const html = buildInvoiceHtml(syp);
  assert.match(textOf(html), /1,550,000\.75/);
});
test("A4: فاتورة الطريق خارج القاعدة", () => {
  const t = textOf(buildInvoiceHtml(invoice({ currencyIso: "USD" }), { roadInvoice: true, accountRows: false }));
  assert.match(t, /1,550\.75/);
});

// ── سند A4 (الطباعة اليدوية) ────────────────────────────────────────────────────────────────────
const { buildVoucherHtml } = require("../tools/manual-a4-print/lib/voucher-html.js");
const voucher = (kind, partyCurrency, over = {}) => ({
  kind: "receipt", number: 77, date: "2026-12-19", currencyIso: "USD", partyCurrencyIso: partyCurrency,
  amount: 250.75, partyAmount: 250.75, amountUsd: 250.75, remarks: "",
  party: { name: "طرف تجريبي", code: "1211999", currency: partyCurrency, kind },
  box: { name: "صندوق تجريبي", code: "132" }, ...over
});
test("سند قبض زبون دولار: المبلغ والكتابة والأرصدة بلا كسور", () => {
  const t = textOf(buildVoucherHtml(voucher("customer", "USD"), { found: true, previous: 1000.4, current: 749.65 }));
  assert.match(t, /\$ 250 /);
  assert.doesNotMatch(t, /250\.75|1,000\.40|749\.65/);
  assert.match(t, /\$ 749 عليه \(مدين\)/);
  assert.doesNotMatch(t, /سنت/);
});
test("سند مورد بالدولار: الصياغة القديمة كما هي", () => {
  const t = textOf(buildVoucherHtml(voucher("supplier", "USD", { kind: "payment" }), { found: true, previous: 1000.4, current: 749.65 }));
  assert.match(t, /250\.75/);
});

// فحص محتوى أرشيف الإداري مقابل الصفحة المطبوعة: __tests__/customer-usd-whole.test.mjs في مجلد المزوّد.

// ── بوت تيليغرام: الدوال الحقيقية بعد نزع الأنواع ───────────────────────────────────────────────
const ts = (await import("typescript")).default;
const bot = readFileSync("supabase/functions/telegram-webhook/index.ts", "utf8");
const tsFn = (name) => {
  const m = bot.match(new RegExp(`\\nfunction ${name}\\([^\\n]*\\n[\\s\\S]*?\\n\\}\\n`));
  if (!m) throw new Error(`لم أجد ${name} في telegram-webhook`);
  return m[0];
};
const botBox = { Intl, Number, Math, String, Object, isFinite };
vm.createContext(botBox);
vm.runInContext(engineSource, botBox);
const botSrc = [
  bot.match(/\nconst customerUsd = [^\n]*\n/)[0],
  ...["fmtUSD", "fmtCustomerUSD", "customerUsdApplies", "fmtPartyUSD", "balanceLine"].map(tsFn)
].join("\n");
vm.runInContext(ts.transpileModule(botSrc, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, botBox);
const botRun = (expr) => vm.runInContext(expr, botBox);
test("تيليغرام: يستورد النسخة المشتركة من المحرك", () => assert.match(bot, /import "\.\.\/_shared\/customer-usd-money\.js";/));
test("تيليغرام: رصيد زبون دولار بلا كسور، ودون الدولار «صفر ✅»، والليرة والمورد كما كانا", () => {
  assert.equal(botRun("fmtCustomerUSD(1234.99)"), "1,234 $");
  assert.equal(botRun(`balanceLine(1234.99, { accountClass: "customer" })`), "1,234 $ — عليه (مدين) 🔴");
  assert.equal(botRun(`balanceLine(-44.72, {})`), "44 $ — له (دائن) 🟢");
  assert.equal(botRun(`balanceLine(0.98, {})`), "صفر ✅");
  assert.equal(botRun(`fmtPartyUSD({ accountCurrencyIsBase: false }, 1234.99)`), botRun("fmtUSD(1234.99)"));
  assert.equal(botRun(`fmtPartyUSD({ isSupplier: true }, 1234.99)`), botRun("fmtUSD(1234.99)"));
});
test("تيليغرام: المبيعات والأرباح والأسعار لا تمرّ بالقاعدة", () => {
  for (const name of ["handleSalesQuery", "handlePriceQuery", "handleProfitQuery"]) {
    const m = bot.match(new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}\\n`));
    if (m) assert.doesNotMatch(m[0], /fmtCustomerUSD|fmtPartyUSD/, name);
  }
});

// ── وصف أرشيف المستندات في تيليغرام (document-archive-notify) ────────────────────────────────────
await import("../supabase/functions/_shared/telegram-format.js");
const archive = await import("../supabase/functions/_shared/document-archive.js");
const captionAmountLine = (doc_type, amount, currency = "USD") => archive.buildNotifyCaption({
  doc_type, amount, currency, version: 1, doc_date: "2026-12-19", customer_name: "زبون تجريبي", doc_number: "1",
  drive_link: "https://drive.google.com/file/d/abcdefghijkl/view"
}).caption.split("\n").find((l) => l.includes("المبلغ")).replace(/[\u2066-\u2069\u200f]/g, "");
test("وصف الأرشيف: فاتورة الجملة وسند القبض بالدولار بلا كسور؛ سند الدفع والليرة كما كانا", () => {
  assert.equal(captionAmountLine("wholesale_invoice", 1250.75), "المبلغ: 1,250 $");
  assert.equal(captionAmountLine("receipt", 0.98, "$"), "المبلغ المستلم: 0 $");
  assert.equal(captionAmountLine("payment_voucher", 1250.75), "المبلغ المدفوع: 1,250.75 $");
  assert.match(captionAmountLine("wholesale_invoice", 1250000.5, "SYP"), /1,250,000\.5/);
});

// ── معاينة التسوية (قراءة فقط) ──────────────────────────────────────────────────────────────────
const preview = await import("../tools/customer-usd-fractions/settlement-preview.mjs");
const FAKE_ITEMS = [
  { name: "زبون أ", accountClass: "customer", balance: 100.75 },
  { name: "زبون ب", accountClass: "customer", balance: -44.72 },
  { name: "زبون ج", accountClass: "customer", balance: 0.984 },
  { name: "زبون د", accountClass: "customer", balance: 7300.998 },
  { name: "زبون هـ", accountClass: "customer", balance: 250 },
  { name: "زبون ليرة", accountClass: "customer", accountCurrencyIsBase: false, balance: 12.5 },
  { name: "مورد", accountClass: "supplier", balance: 77.7 },
  { name: "بلا رصيد", accountClass: "customer", balance: null }
];
test("معاينة التسوية: كسر كل زبون دولار، القيد المعاكس، والاستثناءات", () => {
  const { summary, rows } = preview.previewSettlement(FAKE_ITEMS, { asOf: "2026-12-19T15:00:00Z" });
  assert.equal(summary.usdCustomers, 5);
  assert.equal(summary.skippedNonUsd, 2, "المورد وحساب الليرة مستثنيان");
  assert.equal(summary.invalid, 1);
  assert.equal(summary.withFraction, 4);
  assert.equal(summary.debitFractionTotal, 2.732);
  assert.equal(summary.creditFractionTotal, -0.72);
  assert.equal(summary.netFraction, 2.012);
  assert.equal(summary.becomesZero, 1);
  assert.equal(summary.nearNextDollar, 1, "7300.998 يحتاج قرار عمر");
  assert.equal(summary.roundingAccountDebit, 2.732);
  assert.equal(summary.roundingAccountCredit, 0.72);
  const a = rows.find((r) => r.name === "زبون أ");
  assert.deepEqual([a.customerDebit, a.customerCredit, a.printed], [0, 0.75, 100]);
  const b = rows.find((r) => r.name === "زبون ب");
  assert.deepEqual([b.customerDebit, b.customerCredit, b.printed], [0.72, 0, -44]);
  assert.ok(!rows.some((r) => r.name === "زبون هـ"), "رصيد صحيح بلا قيد");
});
test("معاينة التسوية: إعادة الحساب بعد التسوية = صفر قيود (لا تكرار)", () => {
  const settled = FAKE_ITEMS.map((e) => (typeof e.balance === "number" && preview.isUsdCustomer(e) ? { ...e, balance: Math.trunc(e.balance) } : e));
  assert.equal(preview.previewSettlement(settled).summary.withFraction, 0);
});
test("معاينة التسوية: أداة قراءة فقط — لا شبكة ولا قاعدة بيانات ولا كتابة خارج مجلد المخرجات", () => {
  const src = readFileSync("tools/customer-usd-fractions/settlement-preview.mjs", "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /fetch\(|https?:|child_process|mssql|odbc|supabase|createClient|net\b|\bhttp\b/i);
  assert.match(preview.toCsv(preview.previewSettlement(FAKE_ITEMS).rows), /^\ufeffname,code,key,balance,printed,fraction/);
});

console.log("check-customer-usd-money:");
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ كل فحوص «مبالغ الزبائن بالدولار بلا كسور» نجحت");
