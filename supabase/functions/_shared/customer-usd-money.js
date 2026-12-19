// ============================================================================
// المبالغ المالية للزبائن بالدولار — دالة مركزية واحدة للموقع والطباعة والتقارير وتيليغرام.
//
// القرار (طلب عمر 2026-12-19): أرصدة الزبائن بالدولار وقيم فواتيرهم ودفعاتهم والمبالغ المتبقية
// تُعرض بلا كسور عشرية:
//   • حذف الكسر باتجاه الصفر (Math.trunc) — لا تقريب للأعلى، مديناً كان الرصيد أو دائناً.
//   • لا «.00» إطلاقاً، مع فواصل الآلاف (1,234).
//   • أي مبلغ قيمته المطلقة أقل من دولار واحد يظهر «0» (ولا «-0»).
//
// عرض فقط: القيم المحاسبية في الإداري والفاتورة الموحّدة وSupabase لا تتغيّر هنا. لا تُستعمل هذه
// الدالة لأسعار المواد ولا للكلفة الوسطية ولا للكميات ولا لحسابات الموردين والصناديق ولا لأي
// حساب بالليرة السورية.
//
// نظافة الفاصلة العائمة: دفتر الإداري يخزّن الأرصدة double، فرصيد حقيقته 100 قد يصل 99.99999999997.
// الحذف المباشر يطبعه 99. لذلك تُقرَّب القيمة أولاً إلى 6 منازل (أدنى بألف مرة من أصغر وحدة محاسبية
// يحملها الإداري، 0.001) ثم يُحذف الكسر. هذا يزيل ضجيج التمثيل الثنائي وحده ولا يقرّب أي مبلغ حقيقي.
//
// النسخ: هذا الملف هو المصدر. supabase/functions/_shared/customer-usd-money.js نسخة مطابقة بايتاً
// ببايت (Deno)، وtools/ameen-autoprint/customer-usd-money.js يحمّله للطباعة (Node)، ونسخة SQL في الهجرة
// المقترحة 59؛ تُختبر كلها على المتجهات الذهبية نفسها (scripts/check-customer-usd-money*.mjs). إيصال الكاشير
// 80mm (ozk-print-bridge) لا يستعمله: المفرق بالليرة وحدها (قرار عمر 2026-12-10).
// ============================================================================
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.ozkCustomerUsdMoney = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VERSION = 1;
  const NOISE_DECIMALS = 1e6;
  const GROUPED = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0, useGrouping: true });

  // قيمة رقمية صالحة أو null (نص فارغ/غير رقمي/لانهائي ⇒ null، لا صفر صامت).
  function toNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, "").trim());
    return Number.isFinite(n) ? n : null;
  }

  // المبلغ بعد حذف الكسر باتجاه الصفر: 100.99 ⇒ 100، ‎-44.72 ⇒ ‎-44، 0.98 ⇒ 0. غير صالح ⇒ null.
  function truncate(value) {
    const n = toNumber(value);
    if (n === null) return null;
    const clean = Math.round(n * NOISE_DECIMALS) / NOISE_DECIMALS;
    const t = Math.trunc(clean);
    return t === 0 ? 0 : t;
  }

  // الكسر الذي يُحذف (بإشارة الرصيد): 100.99 ⇒ 0.99، ‎-44.72 ⇒ ‎-0.72. للتقارير ومعاينة التسوية.
  function fraction(value) {
    const n = toNumber(value);
    if (n === null) return null;
    const clean = Math.round(n * NOISE_DECIMALS) / NOISE_DECIMALS;
    const f = Math.round((clean - Math.trunc(clean)) * NOISE_DECIMALS) / NOISE_DECIMALS;
    return f === 0 ? 0 : f;
  }

  // «1,234» / «-1,234» / «0». غير صالح ⇒ fallback (افتراضياً «—»).
  function format(value, fallback = "—") {
    const t = truncate(value);
    if (t === null) return fallback;
    return (t < 0 ? "-" : "") + GROUPED.format(Math.abs(t));
  }

  // القيمة المطلقة منسّقة (لصياغة «عليكم/لكم» حيث الاتجاه نصّ مستقل).
  function formatAbs(value, fallback = "—") {
    const t = truncate(value);
    if (t === null) return fallback;
    return GROUPED.format(Math.abs(t));
  }

  // هل رمز العملة دولار؟ ($، USD، دولار). الفارغ ليس دولاراً: من لا يعرف عملته لا يُطبَّق عليه الحذف.
  function isUsd(code) {
    const c = String(code == null ? "" : code).trim().toUpperCase();
    return c === "$" || c === "USD" || c === "US$" || c === "دولار" || c === "$ USD";
  }

  // فرق الكسور المطبوع في معادلة الفاتورة: السابق + القيمة − الحسم − الدفعة − التسوية = الجديد.
  // كل حدّ يُحذف كسره وحده، فقد يخالف مجموعُ المطبوع الرصيدَ الجديد المطبوع بدولارات قليلة
  // (10.6 + 10.6 = 21.2 ⇒ «10 + 10 = 21»). يُرجع الفرق بالدولار الصحيح (0 ⇒ متطابق).
  function printedDrift({ previous = 0, amount = 0, discount = 0, payment = 0, adjust = 0, next = 0 } = {}) {
    const t = (v) => truncate(v) || 0;
    return t(next) - (t(previous) + t(amount) - t(discount) - t(payment) - t(adjust));
  }

  return Object.freeze({ VERSION, truncate, fraction, format, formatAbs, isUsd, printedDrift });
});
