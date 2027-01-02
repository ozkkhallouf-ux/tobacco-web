"use strict";
// «فاتورة طريق» بالليرة السورية في أداة A4 اليدوية (طلب عمر 2026-12-03).
//
// سعر الصرف: «سعر فاتورة الطريق» مستقل (قرار عمر 18:04Z): ملف على الجهاز يحدده المدير وحده بـ
// set-road-invoice-rate.ps1 (تشغيل كمسؤول، والملف للقراءة فقط لبقية المستخدمين). لا يقرأ سعر الأمين
// المحاسبي ولا يغيّره. ملف مفقود أو تالف ⇒ رفض صريح، لا سعر احتياطي.
//
// للعرض والطباعة فقط: لا يكتب شيئاً، ولا يغيّر الفاتورة ولا أسعارها محاسبياً.
// كل التحويل هنا على الخادم؛ الواجهة لا تستلم أي سعر بالدولار ولا سعر الصرف (يحملها PDF الليرة وحده
// بعد التحويل). لا رصيد زبون ولا مدفوع ولا متبقٍّ ولا كلفة ولا ربح.
//
// التحويل:
//   • فاتورة بالليرة (CurrencyISO = SYP): مبالغها بالليرة أصلاً كما قيدها الأمين، فتُطبع كما هي.
//   • فاتورة بعملة الأساس (CurrencyVal = 1، الدولار): × سعر فاتورة الطريق (ليرة لكل دولار).
//   • غير ذلك ⇒ رفض صريح بلا تخمين.
// أسعار الأسطر من القاعدة المعتمدة نفسها لنسخة الأرشيف (lib/line-prices.js): مجموع الأسطر يجب أن
// يطابق إجمالي الفاتورة، وإلا يُرفض ولا يُطبع سعر غير مثبت.

const model = require("./invoice-model");
const { priceInvoiceItems } = require("./line-prices");

function sypError(message) {
  const e = new Error(message);
  e.code = "SYP_REFUSED"; // رسالة عربية آمنة للعرض: بلا مبالغ ولا سعر صرف
  return e;
}

const ROAD_RATE_SCHEMA = "ozk.road-invoice-rate.v1";
// حدود معقولية فقط (لا تحكم على السعر): رقم مكتوب خطأً بخانات ناقصة أو زائدة يُرفض بدل طباعته.
const ROAD_RATE_MIN = 1000;
const ROAD_RATE_MAX = 1000000;

// السعر الافتراضي (قرار المالك 2026-12-03 19:52): 12,000 ل.س للدولار، سعر عرض لمستند غير محاسبي. يعدّله المدير
// بملف road-invoice-rate.json (set-road-invoice-rate.ps1)؛ غياب الملف ⇒ الافتراضي، وملف تالف ⇒ رفض لا تخمين.
const ROAD_RATE_DEFAULT = 12000;

// نص ملف سعر فاتورة الطريق ⇒ ليرة لكل دولار، أو رفض. null (لا ملف) ⇒ السعر الافتراضي.
function roadRateFromText(text) {
  if (text === null || text === undefined) return ROAD_RATE_DEFAULT;
  let doc;
  try { doc = JSON.parse(String(text).replace(/^\uFEFF/, "")); } catch { doc = null; }
  const rate = doc && doc.schema === ROAD_RATE_SCHEMA ? Number(doc.sypPerUsd) : NaN;
  if (!Number.isFinite(rate) || rate < ROAD_RATE_MIN || rate > ROAD_RATE_MAX) {
    throw sypError("ملف سعر فاتورة الطريق غير صالح — يصححه المدير على هذا الجهاز قبل الطباعة.");
  }
  return rate;
}

// تقريب العرض لخانتين، بعيداً عن الصفر كبقية مبالغ الأداة.
function round2(n) {
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7) / 100;
}

// معامل التحويل إلى الليرة: فاتورة بالليرة ⇒ 1 (مبالغها كما هي)، بعملة الأساس (الدولار) ⇒ سعر فاتورة الطريق،
// وغير ذلك رفض صريح. مشترك بين مصدر الأمين ومصدر الإداري (lib/edari-source.js).
function sypFactor(currencyIso, currencyVal, sypPerUsd) {
  const iso = String(currencyIso || "").toUpperCase();
  let k;
  if (iso === "SYP") k = 1;
  else if (Math.abs(Number(currencyVal) - 1) < 1e-9) k = Number(sypPerUsd);
  else throw sypError("عملة الفاتورة غير مدعومة في الطباعة بالليرة.");
  if (!Number.isFinite(k) || k <= 0) throw sypError("سعر فاتورة الطريق غير صالح — لا يمكن الطباعة بالليرة.");
  return k;
}

// سعر الوحدة بالليرة من فاتورة دولار: ليرة صحيحة إن أعاد «الكمية × السعر» إجمالي السطر المطبوع، وإلا بأقل منازل (حتى 3)
// تعيده. لازم منذ الليرة الجديدة ووحدة الإدخال الأصلية: 5 كروز × 1,250 = 6,250 بينما السطر 6,249 (السعر 1,249.82).
// إجمالي السطر وإجمالي الفاتورة لا يُحسبان من هذا السعر، فلا يتغيّران. سطر الأمين (بلا cartons) كما كان.
function unitPriceSyp(it, lineTotal, k, conv) {
  const whole = conv(it.unitPrice);
  if (k === 1 || it.cartons === undefined) return whole;
  for (let d = 0; d < 3; d++) {
    const v = Number((Number(it.unitPrice) * k).toFixed(d));
    if (Math.round(v * Number(it.qty)) === lineTotal) return v;
  }
  return Number((Number(it.unitPrice) * k).toFixed(3));
}

// head: { guid, number, date, customer, total, discount, extra } بعملة الفاتورة. pricedItems: أسطر مثبتة الأسعار
// ({ name, unit, qty, unitPrice, lineTotal }) بعملة الفاتورة. k: sypFactor. يُرجع كائن القالب بالليرة وحدها.
function sypFromPricedItems(head, pricedItems, k, customerPhone) {
  // فاتورة بالليرة: مبالغها كما هي (k = 1، خانتان كالأمين). فاتورة بالدولار: كل مبلغ يُقرَّب لليرة صحيحة،
  // وإجمالي البضاعة = مجموع أسطر الليرة المطبوعة لا «إجمالي الرأس × السعر»: الرأس مقرّب لخانتين بالدولار،
  // وضربه بالسعر يُظهر فرقاً عن مجموع الأسطر (36 ل.س على فاتورة حقيقية) فلا تتطابق الفاتورة مع نفسها.
  const conv = k === 1 ? (x) => round2(Number(x)) : (x) => Math.round(Number(x) * k);
  const items = pricedItems.map((it) => {
    const lineTotal = conv(it.lineTotal);
    return { name: it.name, unit: it.unit, qty: it.qty, ...(it.qtyDigits ? { qtyDigits: it.qtyDigits } : {}), ...(it.cartons !== undefined ? { cartons: it.cartons } : {}), unitPrice: unitPriceSyp(it, lineTotal, k, conv), lineTotal };
  });
  const total = k === 1 ? conv(head.total) : items.reduce((sum, it) => sum + it.lineTotal, 0);
  return {
    guid: head.guid,
    number: head.number,
    date: head.date,
    customer: head.customer,
    customerPhone,
    total,
    discount: conv(head.discount),
    extra: conv(head.extra),
    firstPay: 0,
    currencyIso: "SYP",
    items,
    customerBalanceFound: false,
    customerBalance: null,
  };
}

// header: model.headerFromRow. pricedLineRows: صفوف priced-lines-query.sql. sypPerUsd: roadRateFromText.
// يُرجع كائن فاتورة للقالب بالليرة وحدها، بلا currencyVal ولا رصيد.
function buildSypInvoice(header, pricedLineRows, sypPerUsd, { customerPhone = null } = {}) {
  const k = sypFactor(header.currencyIso, header.currencyVal, sypPerUsd);
  const inv = model.buildInvoice(header, pricedLineRows, null);
  const priced = priceInvoiceItems(inv, pricedLineRows);
  if (!priced.ok) throw sypError("تعذّر إثبات أسعار الأسطر من الأمين (مجموعها لا يطابق إجمالي الفاتورة) — لا تُطبع بالليرة.");
  return sypFromPricedItems(header, priced.inv.items, k, customerPhone);
}

module.exports = { ROAD_RATE_SCHEMA, ROAD_RATE_DEFAULT, roadRateFromText, buildSypInvoice, sypFactor, sypFromPricedItems, sypError };
