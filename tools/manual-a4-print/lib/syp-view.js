"use strict";
// خيار «طباعة بالليرة السورية» في أداة A4 اليدوية (طلب عمر 2026-12-03؛ مصدر سعر الصرف بقراره:
// سعر الليرة المسجّل في الأمين my000).
//
// للعرض والطباعة فقط: لا يكتب شيئاً، ولا يغيّر الفاتورة ولا أسعارها محاسبياً.
// كل التحويل هنا على الخادم؛ الواجهة لا تستلم أي سعر بالدولار ولا سعر الصرف (يحملها PDF الليرة وحده
// بعد التحويل). لا رصيد زبون ولا مدفوع ولا متبقٍّ ولا كلفة ولا ربح في هذا الخيار.
//
// التحويل:
//   • فاتورة بالليرة (CurrencyISO = SYP): مبالغها بالليرة أصلاً بسعر يومها في الأمين، فتُطبع كما هي
//     (لا تحويل ثانٍ بسعر اليوم يُخرجها عن قيدها).
//   • فاتورة بعملة الأساس (CurrencyVal = 1، الدولار): × (1 ÷ CurrencyVal الليرة في my000).
//   • غير ذلك ⇒ رفض صريح بلا تخمين.
// أسعار الأسطر من القاعدة المعتمدة نفسها لنسخة الأرشيف (lib/line-prices.js): مجموع الأسطر يجب أن
// يطابق إجمالي الفاتورة، وإلا يُرفض الخيار ولا يُطبع سعر غير مثبت.

const model = require("./invoice-model");
const { priceInvoiceItems } = require("./line-prices");

function sypError(message) {
  const e = new Error(message);
  e.code = "SYP_REFUSED"; // رسالة عربية آمنة للعرض: بلا مبالغ ولا سعر صرف
  return e;
}

// صفوف syp-rate-query.sql ⇒ CurrencyVal الليرة (دولار لكل ليرة)، موجب أصغر من 1، وإلا رفض.
// في AmnDb002 عملتان بالرمز SYP («ليرة سورية» و«ل.س جديدة»، مثبت قراءةً 2026-12-03)؛ تُقبلان ما دامتا
// بالسعر نفسه، وإن اختلفتا يُرفض الخيار ولا يُختار سعر بالتخمين.
function sypRateFromRows(rows) {
  const list = (rows || []).filter((r) => String(r.currency_iso || "").trim().toUpperCase() === "SYP");
  const values = [...new Set(list.map((r) => Number(r.currency_val)))];
  if (list.length === 0 || values.length !== 1) throw sypError("سعر الليرة غير محدد في الأمين — لا يمكن الطباعة بالليرة.");
  const cv = values[0];
  if (!Number.isFinite(cv) || cv <= 0 || cv >= 1) throw sypError("سعر الليرة في الأمين غير صالح — لا يمكن الطباعة بالليرة.");
  return cv;
}

// تقريب العرض لخانتين، بعيداً عن الصفر كبقية مبالغ الأداة.
function round2(n) {
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7) / 100;
}

// header: model.headerFromRow. pricedLineRows: صفوف priced-lines-query.sql. sypCurrencyVal: sypRateFromRows.
// يُرجع كائن فاتورة للقالب بالليرة وحدها، بلا currencyVal ولا رصيد.
function buildSypInvoice(header, pricedLineRows, sypCurrencyVal, { customerPhone = null } = {}) {
  const iso = String(header.currencyIso || "").toUpperCase();
  let k;
  if (iso === "SYP") k = 1;
  else if (Math.abs(Number(header.currencyVal) - 1) < 1e-9) k = 1 / sypCurrencyVal;
  else throw sypError("عملة الفاتورة غير مدعومة في الطباعة بالليرة.");
  if (!Number.isFinite(k) || k <= 0) throw sypError("سعر الليرة في الأمين غير صالح — لا يمكن الطباعة بالليرة.");

  const inv = model.buildInvoice(header, pricedLineRows, null);
  const priced = priceInvoiceItems(inv, pricedLineRows);
  if (!priced.ok) throw sypError("تعذّر إثبات أسعار الأسطر من الأمين (مجموعها لا يطابق إجمالي الفاتورة) — لا تُطبع بالليرة.");
  // فاتورة بالليرة: مبالغها كما هي (k = 1، خانتان كالأمين). فاتورة بالدولار: كل مبلغ يُقرَّب لليرة صحيحة،
  // وإجمالي البضاعة = مجموع أسطر الليرة المطبوعة لا «إجمالي الرأس × السعر»: الرأس مقرّب لخانتين بالدولار،
  // وضربه بالسعر يُظهر فرقاً عن مجموع الأسطر (36 ل.س على فاتورة حقيقية) فلا تتطابق الفاتورة مع نفسها.
  const conv = k === 1 ? (x) => round2(Number(x)) : (x) => Math.round(Number(x) * k);
  const items = priced.inv.items.map((it) => ({ name: it.name, unit: it.unit, qty: it.qty, unitPrice: conv(it.unitPrice), lineTotal: conv(it.lineTotal) }));
  const total = k === 1 ? conv(header.total) : items.reduce((sum, it) => sum + it.lineTotal, 0);
  return {
    guid: header.guid,
    number: header.number,
    date: header.date,
    customer: header.customer,
    customerPhone,
    total,
    discount: conv(header.discount),
    extra: conv(header.extra),
    firstPay: 0,
    currencyIso: "SYP",
    items,
    customerBalanceFound: false,
    customerBalance: null,
  };
}

module.exports = { sypRateFromRows, buildSypInvoice };
