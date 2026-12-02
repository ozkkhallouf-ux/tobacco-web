"use strict";
// من الفاتورة الموحّدة (canonical-invoice v1) إلى نموذج الطباعة الذي يرسمه
// tools/ameen-autoprint/invoice-html.js — نفس القالب ونفس الورقة لأي مزوّد.
//
// لماذا: حين تنتقل الفواتير إلى الإداري يجب أن تخرج الفاتورة مطابقة حرفياً لفاتورة
// الأمين اليوم (التدوير، العملة، إجمالي الكميات، الرصيد). هذا المحوّل نقي وبلا وصول:
// لا يقرأ أي برنامج ولا يطبع؛ مسار الأمين القائم (groupIntoInvoices في watcher.js) لا يتغيّر.
//
// عقد المبالغ: مبالغ الفاتورة الموحّدة بعملة الفاتورة نفسها (currency)، كما يطبعها
// الأمين بعد القسمة على CurrencyVal. الكمية بوحدة الإدخال (unit) كما في عمود الكمية.
// أسماء الأصناف لا تأتي في الفاتورة الموحّدة (itemId فقط): تُمرَّر دالة itemName، وصنف
// بلا اسم يرفض الطباعة بدل طباعة معرّف أو سطر فارغ.

function printError(msg) {
  const e = new Error(`print model: ${msg}`);
  e.code = "PRINT_MODEL_INVALID";
  return e;
}

const round3 = (x) => Math.round(x * 1000) / 1000;

// canonical: ناتج toCanonical. opts: { itemName(itemId) → string, partyName?, balance? {found, value} }
function toPrintModel(canonical, { itemName, partyName = null, balance = null } = {}) {
  if (!canonical || canonical.schema !== "ozk.canonical-invoice.v1") throw printError("canonical invoice v1 required");
  if (canonical.kind !== "sale" && canonical.kind !== "sale_return") throw printError(`kind ${canonical.kind} is not printed`);
  if (typeof itemName !== "function") throw printError("itemName resolver required");
  if (!canonical.number) throw printError("invoice number required to print");
  const items = canonical.lines.map((l) => {
    const name = String(itemName(l.itemId) || "").trim();
    if (!name) throw printError(`no name for item ${l.itemId} (line ${l.lineNo})`);
    // سعر الوحدة وإجمالي السطر لنسخة الأرشيف ذات أعمدة الأسعار (buildInvoiceHtml بـlinePrices)؛
    // القالب العادي لا يطبعهما، فالورقة الحالية لا تتغيّر.
    return { name, unit: l.unit, qty: round3(l.qty), unitPrice: l.price, lineTotal: Math.round((l.qty * l.price - l.discount + l.extra) * 1e6) / 1e6 };
  });
  const model = {
    guid: canonical.key,
    number: canonical.number,
    date: canonical.date,
    customer: String(partyName ?? canonical.partyName ?? "").trim(),
    total: canonical.total,
    discount: canonical.discount,
    firstPay: canonical.paid,
    extra: canonical.extra,
    currencyIso: String(canonical.currency || "").trim().toUpperCase(),
    items,
  };
  // نفس سلوك المراقب: رصيد غير موجود ⇒ «غير متاح» بدل رقم.
  const found = !!(balance && balance.found === true && Number.isFinite(balance.value));
  model.customerBalanceFound = found;
  model.customerBalance = found ? balance.value : null;
  return model;
}

module.exports = { toPrintModel };
