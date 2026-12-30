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
// قرار المالك (2026-12-02): إجماليات الفاتورة تُعرض بمنزلتين كما يطبعها الأمين (9,120.01 لا 9,120.006).
// عرض فقط: القيمة المحاسبية في الفاتورة الموحّدة وفي الإداري لا تتغيّر، وأسعار الأسطر وإجمالياتها
// تبقى كما هي (أرشيف الأمين يطبع 12.083 و144.996).
const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

// الكمية المعروضة لسطر A4 (طلب عمر 2026-12-30): بالكرتونة ولو كسرية حين تحمل البطاقة كرتونة (displayCarton)، ومعها
// سعر الكرتونة. إجمالي السطر لا يُحسب من هذه القيم إطلاقاً بل من السطر المحاسبي، فلا يتغيّر أي مبلغ.
// qtyDigits: أقل عدد منازل (3 إلى 6) يعيد فيه «الكمية المطبوعة × سعر الكرتونة» إجمالي السطر نفسه، فلا يقرأ الزبون
// ضرباً لا يطابق (7 من 12 = 0.58333 لا 0.583). الأصفار الزائدة لا تُطبع أصلاً. الكمية نفسها بلا تقريب مؤثر كي يصحّ المجموع.
function displayLine(l, currency) {
  const c = l.displayCarton;
  if (!c || l.bonus) return { unit: l.unit, qty: round3(l.qty), unitPrice: l.price };
  const qty = Math.round((l.qty / c.factor) * 1e9) / 1e9;
  const unitPrice = Math.round(l.price * c.factor * 1e6) / 1e6;
  const tol = String(currency || "").trim().toUpperCase() === "USD" ? 0.005 : 0.5;
  let qtyDigits = 3;
  while (qtyDigits < 6 && Math.abs(Number(qty.toFixed(qtyDigits)) - qty) * unitPrice >= tol) qtyDigits++;
  return { unit: c.unit, qty, unitPrice, qtyDigits };
}

// «إجمالي الكمية بالكرتونة» أسفل فاتورة الجملة (طلب عمر 2026-12-30): سطر الكرتونة بعدد كراتينه (بمعامل بطاقته)، وكل
// كروز متبقٍّ على الكرتونة المعيارية 50 كروز. بكامل الدقة؛ التقريب مرة واحدة عند الرسم (invoice-html.js).
// وحدة لا كروز فيها ولا كرتونة (علبة، كف، قطعة) لا معامل معتمد لها ⇒ null، فتُذكر بوحدتها بدل إسقاطها أو تخمينها.
const STANDARD_CARTON = 50;
const isCarton = (u) => /^كرتون[ةه]?$/.test(String(u || "").trim());
function cartonQty(l) {
  if (l.displayCarton) return l.qty / l.displayCarton.factor;
  if (isCarton(l.unit)) return l.qty;
  if (String(l.unitFactor > 1 ? l.baseUnit || "" : l.unit).trim() === "كروز") return (l.qty * l.unitFactor) / STANDARD_CARTON;
  return null;
}

// canonical: ناتج toCanonical. opts: { itemName(itemId) → string, partyName?, partyPhone?, balance? {found, value} }
// partyPhone: هاتف بطاقة الزبون كنص كما هو (الصفر البادئ محفوظ)؛ القالب يرسمه تحت الاسم أو لا يرسم شيئاً.
function toPrintModel(canonical, { itemName, partyName = null, partyPhone = null, balance = null } = {}) {
  if (!canonical || canonical.schema !== "ozk.canonical-invoice.v1") throw printError("canonical invoice v1 required");
  // فاتورة المشتريات (طلب عمر 2026-12-19) تُرسم لأرشيف تيليغرام وحده بقالبها؛ الطباعة الورقية لا تبني مشتريات أصلاً.
  if (!["sale", "sale_return", "purchase", "purchase_return"].includes(canonical.kind)) throw printError(`kind ${canonical.kind} is not printed`);
  if (typeof itemName !== "function") throw printError("itemName resolver required");
  if (!canonical.number) throw printError("invoice number required to print");
  const items = canonical.lines.map((l) => {
    const name = String(itemName(l.itemId) || "").trim();
    if (!name) throw printError(`no name for item ${l.itemId} (line ${l.lineNo})`);
    const cartons = canonical.channel === "wholesale" && (canonical.kind === "sale" || canonical.kind === "sale_return") ? cartonQty(l) : null;
    // سعر الوحدة وإجمالي السطر لنسخة الأرشيف ذات أعمدة الأسعار (buildInvoiceHtml بـlinePrices)؛
    // القالب العادي لا يطبعهما، فالورقة الحالية لا تتغيّر.
    // سطر الهدية (مشتريات): اسم المادة مع «(هدية)»، سعره وإجماليه صفر.
    return { name: l.bonus ? `${name} (هدية)` : name, ...displayLine(l, canonical.currency), ...(cartons === null ? {} : { cartonQty: cartons }), lineTotal: Math.round((l.qty * l.price - l.discount + l.extra) * 1e6) / 1e6 };
  });
  const model = {
    guid: canonical.key,
    number: canonical.number,
    date: canonical.date,
    customer: String(partyName ?? canonical.partyName ?? "").trim(),
    customerPhone: typeof partyPhone === "string" && partyPhone.trim() ? partyPhone.trim() : null,
    total: round2(canonical.total),
    discount: round2(canonical.discount),
    firstPay: round2(canonical.paid),
    extra: round2(canonical.extra),
    currencyIso: String(canonical.currency || "").trim().toUpperCase(),
    ...(canonical.kind === "purchase" || canonical.kind === "purchase_return" || canonical.kind === "sale_return" ? { docKind: canonical.kind } : {}),
    items,
  };
  // نفس سلوك المراقب: رصيد غير موجود ⇒ «غير متاح» بدل رقم.
  const found = !!(balance && balance.found === true && Number.isFinite(balance.value));
  model.customerBalanceFound = found;
  model.customerBalance = found ? round2(balance.value) : null;
  // الحسابات النقدية (قرار المالك 2026-12-03): لا سطر رصيد إطلاقاً، لا «غير متاح».
  if (balance && balance.hidden === true) model.customerBalanceHidden = true;
  return model;
}

module.exports = { toPrintModel, displayLine };
