"use strict";
// قالب فاتورة A4 — نفس تصميم receipt.html (renderInvoice) المستخدم على الموقع

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// الخط الرسمي Cairo مضمَّناً base64: puppeteer يرسم عبر setContent بلا أصل
// ولا شبكة مضمونة، فلا يصل إلى عنوان woff2. أسماء الملفات والأوزان ونطاقات
// المحارف تُقرأ من المصدر الوحيد src/ozk-font.js (يُشغَّل في vm معزول)، والملفات
// من public/fonts/cairo في المستودع نفسه. أي فشل (ملف ناقص في نسخة منشورة
// جزئياً) ⇒ لا أوجه، فيُطبع بالاحتياطي Tahoma كما كان تماماً — لا يتوقف الطباعة.
const REPO_ROOT = path.resolve(__dirname, "..", "..");
let officialFontCache = null;
function officialFont() {
  if (officialFontCache) return officialFontCache;
  let result = { css: "", stack: "Tahoma,Arial,sans-serif", lineHeight: "normal" };
  try {
    const sandbox = {};
    vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, "src", "ozk-font.js"), "utf8"), sandbox, { timeout: 1000 });
    const font = sandbox.OZK_FONT;
    const css = font.WEIGHTS.flatMap((weight) => Object.keys(font.RANGES).map((subset) => {
      const data = fs.readFileSync(path.join(REPO_ROOT, ...font.FILE(subset, weight).split("/"))).toString("base64");
      return `@font-face{font-family:"${font.FAMILY}";font-style:normal;font-weight:${weight};`
        + `src:url(data:font/woff2;base64,${data}) format("woff2");unicode-range:${font.RANGES[subset]}}`;
    })).join("");
    result = { css, stack: font.STACK, lineHeight: font.DOC_LINE_HEIGHT };
  } catch {
    // الاحتياط أعلاه.
  }
  officialFontCache = result;
  return result;
}

// شعار OZK 2026 والعلامة المائية الذهبية، مضمَّنان data URI للسبب نفسه (setContent بلا أصل).
// ملف ناقص في نسخة منشورة جزئياً ⇒ نص فارغ، فتُطبع الفاتورة بلا شعار كما كانت — لا تتوقف الطباعة.
// الشعار بارتفاع 46px لا يتجاوز عمود العنوان (≈47px) فلا يزيد ارتفاع الرأس، والعلامة المائية
// position:fixed خارج التخطيط فلا تغيّر عدد الأوراق (scripts/check-brand-logo-2026.mjs).
const BRAND_FILES = Object.freeze({
  logo: "public/icons/ozk-logo-2026-lockup.png",
  watermark: "public/icons/ozk-watermark-2026.png",
});
let brandImagesCache = null;
function brandImages() {
  if (brandImagesCache) return brandImagesCache;
  const read = (rel) => {
    try {
      return "data:image/png;base64," + fs.readFileSync(path.join(REPO_ROOT, ...rel.split("/"))).toString("base64");
    } catch {
      return "";
    }
  };
  brandImagesCache = { logo: read(BRAND_FILES.logo), watermark: read(BRAND_FILES.watermark) };
  return brandImagesCache;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
  );
}

function money(n) {
  const x = Number(n || 0);
  return x.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

// مبالغ الزبون بالدولار بلا كسور (طلب عمر 2026-12-19): المصدر الوحيد src/customer-usd-money.js، نفسه في الموقع
// وتيليغرام، محمَّلاً عبر ./customer-usd-money.js. حزمة منشورة جزئياً بلا الملف ⇒ null، فتبقى
// الصياغة القديمة كما كانت (لا تتوقف الطباعة).
let customerUsdCache;
function customerUsdMoney() {
  if (customerUsdCache !== undefined) return customerUsdCache;
  try {
    customerUsdCache = require("./customer-usd-money.js").load();
  } catch {
    customerUsdCache = null;
  }
  return customerUsdCache;
}

// فاتورة بالدولار ⇒ إجمالياتها وأرصدتها ودفعاتها بلا كسور. أسعار الأسطر وإجمالياتها، والليرة، لا تتغيّر.
function usdWholeEngine(inv) {
  if (String(inv && inv.currencyIso || "").trim().toUpperCase() !== "USD") return null;
  return customerUsdMoney();
}

// تسمية العملة الفعلية للفاتورة (my000.CurrencyISO) — لا نص «ل.س» ثابت.
// USD → «$ 1,350»  ·  SYP أو مجهول → «1,350 ل.س»  ·  غيرهما → الرمز ISO.
function amt(inv, value) {
  const iso = String(inv && inv.currencyIso || "").trim().toUpperCase();
  // dir="ltr" يثبّت ترتيب الرمز والرقم داخل صفحة RTL، فلا يقفز «$» بين
  // بداية النص ونهايته حسب سياق الخلية.
  if (iso === "USD") return `<span dir="ltr">$ ${money(value)}</span>`;
  if (iso === "SYP" || iso === "") return `<span dir="ltr">${money(value)}</span> ل.س`;
  return `<span dir="ltr">${money(value)} ${iso}</span>`;
}

// فاتورة الدولار التفصيلية (usdDetail، أداة A4 اليدوية، طلب المالك 2026-12-10): المبالغ بمنزلتين عشريتين للعرض فقط
// (القيمة المحاسبية لا تتغيّر). سعر الوحدة بمنزلتين أيضاً، إلا إن كانت له منزلة ثالثة غير صفرية فتظهر كي لا يُخفى سعر
// الإداري (12.083 يبقى 12.083، و7.1 يظهر 7.10).
function money2(n) {
  const x = Number(n || 0);
  return x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function unitPrice2(n) {
  const x = Number(n || 0);
  const third = Math.round(Math.abs(x) * 1000) % 10 !== 0;
  return x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: third ? 3 : 2 });
}
function amtWith(inv, text) {
  const iso = String(inv && inv.currencyIso || "").trim().toUpperCase();
  if (iso === "USD") return `<span dir="ltr">$ ${text}</span>`;
  if (iso === "SYP" || iso === "") return `<span dir="ltr">${text}</span> ل.س`;
  return `<span dir="ltr">${text} ${iso}</span>`;
}

// ملخص الفاتورة كما يقيّده الأمين (مثبت على AmnDb002 بقيود 68/68 فاتورة جملة):
// أثرها على الحساب = Total − TotalDisc + TotalExtra − FirstPay. TotalExtra هو «تدوير»
// الإجمالي لإلغاء الكسور (3000.98 + 0.02 = 3001)، يُرحَّل دائناً على «الحسم الممنوح».
// إجمالي البضاعة Total وأسعار الأسطر لا تتغيّر؛ inv.extra غائب أو صفر ⇒ الصافي كما كان.
function invoiceSummary(inv) {
  const extra = Number(inv.extra) || 0;
  const net = inv.total - inv.discount + extra;
  return { extra, net, remaining: net - inv.firstPay };
}

// عمودا «سعر الوحدة» و«الإجمالي» اختياريان: يطلبهما عامل أرشفة Drive وحده بعد مطابقة
// مجموع الأسطر مع إجمالي الفاتورة (lib/line-prices.js في مجلد عامل الأرشفة).
// بلا الخيار يبقى الناتج حرفياً كما هو للطباعة التلقائية واليدوية A4.
const PRICE_CSS = `<style>
  td.num, th.num { white-space:nowrap; }
  td.num { text-align:left; }
</style>`;

function pricedItems(items) {
  return items.length > 0 && items.every((it) => Number.isFinite(it.unitPrice) && Number.isFinite(it.lineTotal));
}

// كمية السطر كما تُطبع: ثلاث منازل كحد أقصى كما كانت، وأكثر (حتى ست) لوحدة ثانية كسرية تحمل qtyDigits من نموذج الطباعة
// (print-model.js، طلب عمر 2026-12-30). بلا أصفار زائدة. يستعملها فحص الأرشيف أيضاً.
function qtyDigits(it) {
  const d = Number(it && it.qtyDigits);
  return Number.isInteger(d) && d > 3 && d <= 6 ? d : 3;
}
function qtyText(it) {
  return Number(it.qty || 0).toLocaleString("en-US", { maximumFractionDigits: qtyDigits(it) });
}

// إجمالي الكميات لسطر «إجمالي الفاتورة»: مجموع الكميات المطبوعة في عمود الكمية، لا عدد
// الأسطر. الجمع بأجزاء المليار صحيحةً كي لا يظهر 0.30000000000000004، ثم التقريب مرة واحدة
// لأدق منازل طُبعت في أسطر الوحدة نفسها (3 كروز من 12 أربع مرات = 1 كرتونة، لا 0.999).
// لا تُجمع وحدتان مختلفتان: لكل وحدة مجموعها بترتيب أول ظهور. وكمية غير رقمية في أي سطر
// ⇐ لا مجموع إطلاقاً بدل مجموع ناقص. لا يمسّ أي مبلغ.
function quantityTotals(items) {
  const totals = new Map();
  for (const it of items) {
    const qty = Number(it.qty);
    if (it.qty === null || it.qty === undefined || it.qty === "" || !Number.isFinite(qty)) return [];
    const unit = String(it.unit == null ? "" : it.unit).trim();
    const t = totals.get(unit) || { nano: 0, digits: 3 };
    totals.set(unit, { nano: t.nano + Math.round(qty * 1e9), digits: Math.max(t.digits, qtyDigits(it)) });
  }
  return [...totals].map(([unit, t]) => ({ qty: Number((t.nano / 1e9).toFixed(t.digits)), unit, ...(t.digits > 3 ? { qtyDigits: t.digits } : {}) }));
}

// الوحدات على سطر واحد بـ« + »: سطر ثانٍ يطيل خانة الإجمالي فيدفع الملخص إلى ورقة ثانية (فاتورة 12 سطراً).
function quantityTotalHtml(items) {
  return quantityTotals(items).map((t) => `${qtyText(t)} ${esc(t.unit)}`.trim()).join(" + ");
}

// منزلة عشرية واحدة كحد أقصى؛ كمية موجبة كانت ستُطبع صفراً تأخذ أول منزلة تُظهرها، وحدها (0.04 لا «0»).
function totalText(qty) {
  const q = Math.round(qty * 1e9) / 1e9;
  for (let d = 1; ; d++) {
    const v = Math.round((q + Number.EPSILON) * 10 ** d) / 10 ** d;
    if (v !== 0 || q === 0 || d === 6) return v.toLocaleString("en-US", { maximumFractionDigits: d });
  }
}

// إجمالي كمية فاتورة الجملة A4 (طلب عمر 2027-01-02): كل سطر يحمل cartons (ما تعادله كميته بالكرتونة بمعامل بطاقة مادته، بكامل
// الدقة)، فيُجمع بعد التحويل ويُطبع بالكرتونة وحدها، بمنزلة عشرية واحدة كحد أقصى تُقرَّب مرة واحدة عند العرض.
// مادة بلا معامل (cartons = null) ⇒ «غير متاح» بدل مجموع ناقص أو معامل مختلق، وأسماؤها في missing للتنبيه.
// سطر بلا الحقل أصلاً (الأمين، المشتريات، المفرق) ⇒ null، فالسطر القديم كما كان.
function cartonTotal(items) {
  if (!items.length || !items.every((it) => it.cartons === null || Number.isFinite(it.cartons))) return null;
  const missing = [...new Set(items.filter((it) => it.cartons === null).map((it) => it.name))];
  const label = "إجمالي الكمية";
  if (missing.length) return { label, text: "غير متاح", missing };
  return { label, text: `${totalText(items.reduce((a, it) => a + it.cartons, 0))} كرتونة`, missing };
}

// أسماء مواد الفاتورة التي لا معامل كرتونة في بطاقتها، للتنبيه (معاينة الأداة وسجل الأرشيف).
function missingCartonItems(items) {
  const t = cartonTotal(items);
  return t ? t.missing : [];
}

// فاصل tbody الذيل: ما بعده (آخر سطر من الجدول + الإجمالي + الخاتمة) كتلة واحدة في الطباعة.
const TAIL_OPEN = `</tbody><tbody class="tail">`;

// رقم هاتف الزبون من بطاقته (طلب عمر 2026-12-03): نص كما هو بلا تحويل رقمي كي يبقى الصفر الأول، تُطوى
// المسافات فقط. لا رقم (أو نص بلا أرقام كافية) ⇒ null، فلا يُطبع سطر ولا عبارة ولا فراغ.
function customerPhoneText(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!/^[0-9+()\/ -]+$/.test(text) || (text.match(/[0-9]/g) || []).length < 6) return null;
  return text;
}

// accountRows=false (خيار «بالليرة السورية» في الطباعة اليدوية): لا «المدفوع» ولا «المتبقي» ولا «الرصيد
// الحالي للزبون» — الفاتورة وحدها. الافتراضي true فيبقى الناتج حرفياً كما هو لكل المسارات الأخرى.
// وسم فاتورة الطريق يُضاف إلى الناتج حين يُطلب وحده، فيبقى ناتج كل المسارات الأخرى بايتاً ببايت كما كان.
const ROAD_MARK_CSS = `
  .road-mark { text-align:center; font-size:12.5px; font-weight:700; color:var(--ink); border:1.5px dashed var(--ink);
               border-radius:8px; padding:5px 10px; margin:-6px 0 12px; }`;
const ROAD_MARK_HTML = `
    <div class="road-mark">مستند غير محاسبي — للتسليم فقط، بسعر صرف تقريبي للعرض، ولا يغني عن الفاتورة الأصلية</div>`;
// roadInvoice=true (فاتورة الطريق في الأداة اليدوية، قرار المالك 2026-12-03 18:46): العنوان «فاتورة طريق» وسطر
// «مستند غير محاسبي» تحت السجل التجاري، لأن مبالغها بسعر صرف مستقل للعرض فقط. الافتراضي false: لا تغيير.
// صفوف الحساب لفاتورة الدولار التفصيلية (طلب المالك 2026-12-10): الرصيد السابق، المدفوع، المتبقي من هذه الفاتورة،
// الرصيد الجديد. الرصيدان من دفتر الإداري عند الفاتورة وحده (customerPreviousBalance/customerBalance)، وإلا «غير متاح».
// الحساب النقدي (customerBalanceHidden) بلا أي سطر رصيد، والمدفوع والمتبقي يبقيان.
// whole (فاتورة دولار بلا كسور): كل مبلغ يُحذف كسره وحده، فقد يخالف «السابق + المتبقي» المطبوعان «الجديد» المطبوع
// بدولار؛ الرصيد الجديد يبقى رصيد الدفتر، والفرق سطر صريح «فرق الكسور» كما على الموقع.
function detailAccountRows(inv, A, remaining, whole = null) {
  const na = `<b style="color:var(--muted)">غير متاح</b>`;
  const row = (label, value) => `<div class="row"><span>${label}</span>${value}</div>`;
  const prevOk = inv.customerBalanceFound === true && Number.isFinite(inv.customerPreviousBalance);
  const parts = [];
  if (inv.customerBalanceHidden !== true) parts.push(row("الرصيد السابق للزبون", prevOk ? `<b>${A(inv.customerPreviousBalance)}</b>` : na));
  parts.push(row("المدفوع من هذه الفاتورة", `<b>${A(inv.firstPay)}</b>`));
  parts.push(row("المتبقي من هذه الفاتورة", `<b>${A(remaining)}</b>`));
  if (whole && prevOk && inv.customerBalanceHidden !== true) {
    const drift = whole.printedDrift({ previous: inv.customerPreviousBalance, amount: remaining, next: inv.customerBalance });
    if (drift !== 0 && Math.abs(drift) <= 3) parts.push(row("فرق الكسور", `<b>${drift > 0 ? "+ " : "− "}${A(Math.abs(drift))}</b>`));
  }
  if (inv.customerBalanceHidden !== true) parts.push(row("الرصيد الجديد للزبون", prevOk ? `<b>${A(inv.customerBalance)}</b>` : na));
  return parts.join("\n      ");
}

// ─── فاتورة المشتريات (أرشيف تيليغرام وحده، طلب عمر 2026-12-19) ─────────────────────────────────────────────
// حالة الرصيد صريحة بدل الإشارة: Tot1 − Tot2 موجب = مدين (عليه)، سالب = دائن (له)، والصفر يُطبع صفراً للحساب الفعلي.
// العرض فقط: القيمة المحاسبية لا تتغيّر، والإثبات (الدفتر) قبل الرسم.
function balanceSide(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  if (Math.abs(v) < 0.005) return { abs: 0, label: "رصيد صفري" };
  return v > 0 ? { abs: v, label: "مدين (عليه)" } : { abs: -v, label: "دائن (له)" };
}
// أثر فاتورة المشتريات على حساب الطرف سالب: الرصيد الجديد = السابق − المتبقي (قيمة الفاتورة الصافية ناقص المدفوع منها).
// مرتجع المبيعات (طلب عمر 2026-12-20) أثره سالب كذلك: يُنقص ما على الزبون (أو يزيد ما له)، والمسترد نقداً يُطرح منه.
// T: منسّق المبالغ (بسنتين للمشتريات ومرتجعها؛ بلا كسور لمرتجع زبون الدولار كبقية فواتير الزبائن).
const ACCOUNT_LABELS = Object.freeze({
  purchase: { doc: "الفاتورة", paid: "المدفوع من قيمة الفاتورة", remaining: "المتبقي لحسابه من الفاتورة" },
  // مرتجع المشتريات: المقبوض من الطرف نقداً، والباقي يُنقص ما له (أو يزيد ما عليه).
  purchase_return: { doc: "المرتجع", paid: "المقبوض من قيمة المرتجع", remaining: "المتبقي على حسابه من المرتجع" },
  sale_return: { doc: "المرتجع", paid: "المسترد نقداً من قيمة المرتجع", remaining: "المتبقي لحسابه من المرتجع" },
});
function purchaseAccountRows(inv, A, remaining, T = A) {
  const na = `<b style="color:var(--muted)">غير متاح</b>`;
  const row = (label, value) => `<div class="row"><span>${label}</span>${value}</div>`;
  const ok = inv.customerBalanceFound === true && Number.isFinite(inv.customerPreviousBalance) && Number.isFinite(inv.customerBalance);
  const shown = (v) => { const b = balanceSide(v); return `<b>${T(b.abs)} · ${b.label}</b>`; };
  const parts = [];
  const L = ACCOUNT_LABELS[inv.docKind] || ACCOUNT_LABELS.purchase;
  if (inv.customerBalanceHidden !== true) parts.push(row(`الرصيد السابق قبل ${L.doc}`, ok ? shown(inv.customerPreviousBalance) : na));
  parts.push(row(L.paid, `<b>${T(inv.firstPay)}</b>`));
  parts.push(row(L.remaining, `<b>${T(remaining)}</b>`));
  if (inv.customerBalanceHidden !== true) parts.push(row(`الرصيد الجديد بعد ${L.doc}`, ok ? shown(inv.customerBalance) : na));
  return parts.join("\n      ");
}

// saleReturn=true (أرشيف تيليغرام وحده، طلب عمر 2026-12-20): «فاتورة مرتجع مبيعات» بصفوف حساب الزبون وحالة رصيده، وبلا
// «صفة البيع». قاعدة «بلا كسور» لزبون الدولار تبقى كما في فاتورة البيع. بلا الخيار الناتج كما كان بايتاً ببايت.
function buildInvoiceHtml(inv, { linePrices = false, accountRows = true, roadInvoice = false, usdDetail = false, flowPages = false, purchase = false, saleReturn = false } = {}) {
  const items = Array.isArray(inv.items) ? inv.items : [];
  const detail = usdDetail === true;
  const flow = flowPages === true;
  // المبالغ: بلا usdDetail حرفياً كما كانت (amt)؛ معه بمنزلتين للعرض فقط.
  const A = detail ? (v) => amtWith(inv, money2(v)) : (v) => amt(inv, v);
  const U = detail ? (v) => amtWith(inv, unitPrice2(v)) : (v) => amt(inv, v);
  // T: إجماليات الفاتورة وأرصدة الزبون ودفعته — بلا كسور لفاتورة الدولار (فاتورة الطريق مستند عرض بالليرة فلا تدخل).
  // A يبقى لإجمالي كل سطر وU لسعر الوحدة: أسعار المواد لا تمسّها القاعدة.
  // فاتورة المشتريات (2026-12-19) خارج قاعدة «بلا كسور» (للزبائن في فواتير البيع وحدها): تُطبع بسنتين كما هي في الإداري.
  const whole = roadInvoice === true || purchase === true ? null : usdWholeEngine(inv);
  const T = whole ? (v) => amtWith(inv, whole.format(v, "0")) : A;
  // في وضع «بلا كسور» يُخفى سطر حسم/تدوير قيمته دون الدولار (يُطبع 0) كما يُخفى الصفر أصلاً.
  const shows = (v) => (whole ? whole.truncate(v) !== 0 : Number(v) !== 0);
  const { extra, net, remaining } = invoiceSummary(inv);
  const priced = (linePrices === true || detail) && pricedItems(items);
  // بلا أعمدة أسعار (الطباعة اليدوية والتلقائية): مبلغ الفاتورة في آخر خانة كما كان قبل #455،
  // ومجموع الكميات بجانب عبارة «إجمالي الفاتورة» (طلب المالك 2026-11-30، فاتورة 1400).
  const totals = cartonTotal(items);
  const qtyTotal = totals ? `${totals.label}: ${esc(totals.text)}` : quantityTotalHtml(items);
  const brand = brandImages();
  const phone = customerPhoneText(inv.customerPhone);

  const rowHtml = items.length
    ? items.map((it, i) =>
        `<tr${(i + 1) % 2 === 0 ? ` class="z"` : ""}><td>${i + 1}</td><td>${esc(it.name)}</td>`
        + `<td>${qtyText(it)} ${esc(it.unit)}</td>`
        + (priced ? `<td class="num">${U(it.unitPrice)}</td><td class="num">${A(it.lineTotal)}</td>` : "")
        + `</tr>`
      )
    : [`<tr><td colspan="3" style="color:var(--muted)">لا توجد أصناف</td></tr>`];
  // آخر سطر وحده يرافق الخاتمة في tbody.tail (قرار عمر 2026-12-03): الورقة الأولى تمتلئ حتى آخر سطر يتسع.
  // تناوب الألوان بصنف صريح (z) لا بـnth-child، لأن الفاصل بين tbody يعيد عدّ nth-child.
  // flowPages (أداة A4 اليدوية: فاتورة الدولار والطريق، قرار عمر 2026-12-10 14:59Z يلغي قاعدة 12-02/12-03 لها وحدها):
  // لا ذيل؛ الأسطر تملأ كل ورقة حتى آخر سطر يتسع، والخاتمة بعد الجدول تتوزع بحسب المساحة المتبقية.
  const rows = flow ? rowHtml.join("") : rowHtml.slice(0, -1).join("") + TAIL_OPEN + rowHtml[rowHtml.length - 1];
  // سطر الإجمالي يأخذ لون التناوب حين يقع في موضع زوجي من الجدول، كما كان بـnth-child.
  const totZ = (rowHtml.length + 1) % 2 === 0 ? " z" : "";

  const showDisc = inv.discount > 0 && shows(inv.discount);
  const showExtra = extra !== 0 && shows(extra);
  // فاتورة الدولار بلا كسور: كل حدّ يُحذف كسره وحده، فقد لا يساوي «الإجمالي − الحسم + التدوير» المطبوعة «الصافي» المطبوع
  // (3,000.98 + تدوير 0.02 ⇒ «3,000» و«3,001»). الفرق سطر صريح «فرق الكسور» ثم «الصافي»، كي لا تناقض الورقة نفسها.
  const sumDrift = whole && (inv.discount > 0 || extra !== 0)
    ? whole.printedDrift({ previous: inv.total, discount: showDisc ? inv.discount : 0, adjust: showExtra ? -extra : 0, next: net })
    : 0;
  const driftRow = sumDrift !== 0 ? `<div class="row"><span>فرق الكسور</span><b>${sumDrift > 0 ? "+ " : "− "}${T(Math.abs(sumDrift))}</b></div>` : "";
  const earlyA = `${showDisc ? `<div class="row"><span>الحسم</span><b>${T(inv.discount)}</b></div>` : ""}${showExtra ? `<div class="row"><span>تدوير</span><b>${T(extra)}</b></div>` : ""}${driftRow}`;
  const earlyB = `${showDisc || showExtra || driftRow ? `<div class="row"><span>الصافي</span><b>${T(net)}</b></div>` : ""}`;
  const acctHtml = `${detail ? detailAccountRows(inv, T, remaining, whole) : accountRows ? `<div class="row"><span>المدفوع</span><b>${T(inv.firstPay)}</b></div>
      <div class="row"><span>المتبقي من هذه الفاتورة</span><b>${T(remaining)}</b></div>
      ${inv.customerBalanceHidden === true ? "" : inv.customerBalanceFound
        ? `<div class="row"><span>الرصيد الحالي للزبون</span><b>${T(inv.customerBalance)}</b></div>`
        : `<div class="row"><span>الرصيد الحالي للزبون</span><b style="color:var(--muted)">غير متاح</b></div>`
      }` : ""}`;
  const saleDescHtml = `    <div class="sale-desc">صفة البيع: من تاجر جملة الجملة إلى تاجر جملة ومفرق</div>`;
  const stampHtml = `    <div class="stamp-wrap">
      <div class="seal">
        <div class="s-name">مركز أبو زياد</div>
        <div class="s-sub">لتجارة الدخان</div>
        <div class="s-logo">OZK TOBACCO</div>
        <div class="s-info" dir="ltr">0985000771 - 0984000662 · رقم المركز: 0994092038</div>
        <div class="s-addr">دوما — ساحة الغنم</div>
      </div>
    </div>`;
  const footHtml = `    <div class="foot">
      <span>صادر آليًا عن نظام OZK TOBACCO · رقم المركز: 0994092038</span>
      <span dir="ltr">0985000771 — 0984000662</span>
    </div>`;
  // الختم (~140px بهوامشه) لا يقف إلا بجانب أسطر لا تقل عن ارتفاعه، وإلا طالت الخاتمة عن قاعدة الذيل: الحسم/التدوير/الصافي
  // تسبق الكتلة إن كان فيها ثلاثة أسطر رصيد على الأقل، وإلا دخلت الكتلة معها (فاتورة الطريق والحساب النقدي).
  // فاتورة المشتريات: صفوف حساب الطرف بحالة الرصيد، وبلا «صفة البيع». بلا الخيار الناتج كما كان بايتاً ببايت.
  const isSaleReturn = saleReturn === true && purchase !== true;
  const isPurchase = purchase === true || isSaleReturn;
  const purchaseTitle = isSaleReturn ? "فاتورة مرتجع مبيعات" : inv.docKind === "purchase_return" ? "فاتورة مرتجع مشتريات" : "فاتورة مشتريات";
  const acctRows = isSaleReturn ? purchaseAccountRows({ ...inv, docKind: "sale_return" }, A, remaining, T)
    : isPurchase ? purchaseAccountRows(inv, A, remaining) : acctHtml;
  const descHtml = isPurchase ? "" : saleDescHtml;
  const splitEarly = flow && (acctRows.match(/<div class="row">/g) || []).length >= 3;
  const closingHtml = flow ? `
    <div class="closing">${splitEarly ? `${earlyA}${earlyB}` : ""}
    <div class="band">
    <div class="rows">
      ${splitEarly ? "" : `${earlyA}${earlyB}`}${acctRows}
    </div>
${descHtml}
${stampHtml}
${footHtml}
    </div>
    </div>` : `
    <div class="closing">
    <div class="rows">
      ${earlyA}
      ${earlyB}
      ${acctRows}
    </div>

${descHtml}

${stampHtml}

${footHtml}
    </div>`;

  // flowPages: كل سطر من الملخص صف مستقل في شبكة الخاتمة (rows بلا صندوق)، فتنقسم الخاتمة بين الأسطر إن لم تتسع كاملة،
  // والختم في العمود الجانبي يمتد بجوار الأسطر وصفة البيع كما في التصميم المعتمد. لا تغيير في أي خط أو هامش أو ارتفاع.
  // flowPages: الخاتمة تتوزع بحسب المساحة المتبقية. الحسم/التدوير/الصافي أسطر مستقلة تلي الجدول مباشرة (splitEarly)؛ ثم كتلة واحدة لا
  // تُشطر (band) بأعمدة الخاتمة نفسها (subgrid): أسطر الرصيد معاً (السابق/المدفوع/المتبقي/الجديد) وصفة البيع، والختم
  // بجانبها ملتصقاً بأسفلها، والتذييل — فلا يتفرّق الرصيد ولا يبقى التذييل وحده. التصميم والخط والهوامش كما هي.
  const flowCss = flow ? `
  .closing-flow .closing { margin:0; }
  .closing-flow .closing > .row { grid-column:1; }
  .closing-flow .closing > .row ~ .band .rows { margin-top:0; }
  .closing-flow .closing > .row:first-child { margin-top:10px; }
  .closing-flow .band { grid-column:1 / -1; display:grid; grid-template-columns:subgrid; align-items:center; break-inside:avoid; }` : "";

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>${isPurchase ? purchaseTitle : "فاتورة"} رقم ${esc(inv.number)}</title>
<style>${officialFont().css}</style>
<style>
  :root {
    --gold:#b8892a; --ink:#221808; --muted:#6b5535;
    --line:#c8b890; --cream:#faf6ec; --card:#ece6d4;
    --red:#c0271f; --blue:#16357a;
  }
  * { box-sizing:border-box; }
  html,body { margin:0; padding:0; background:#fff; color:var(--ink);
              font-family:${officialFont().stack}; line-height:${officialFont().lineHeight}; }
  .wrap { max-width:720px; margin:0 auto; padding:14px; }
  .doc { background:#fff; border:1px solid var(--line); border-radius:12px;
         padding:22px 22px 16px; }
  .head { display:flex; justify-content:space-between; align-items:center;
          border-bottom:2px solid var(--gold); padding-bottom:12px;
          margin-bottom:16px; gap:10px; }
  .brand { font-weight:900; font-size:20px; }
  .logo { height:46px; width:auto; display:block; }
  /* العلامة المائية: ذهبية بشفافية مدمجة في الملف، في وسط كل ورقة مطبوعة (fixed يتكرر). */
  .wm { display:none; }
  @media print { .wm { display:block; position:fixed; left:50%; top:50%; width:58%; height:auto;
                       transform:translate(-50%,-50%); pointer-events:none; z-index:3; } }
  .brand small { display:block; font-weight:400; font-size:11px; color:var(--muted); }
  .reg-line { text-align:center; font-size:12px; font-weight:700; color:var(--muted);
              margin-bottom:14px; }
  .sale-desc { text-align:center; font-size:12.5px; font-weight:700; color:var(--ink);
               background:var(--cream); border:1px solid var(--line); border-radius:8px;
               padding:8px 10px; margin:10px 0; }
  .title { text-align:left; }${roadInvoice === true ? ROAD_MARK_CSS : ""}
  .title h1 { margin:0; font-size:19px; color:var(--gold); white-space:nowrap; }
  .title span { font-size:11px; color:var(--muted); }
  .cust { background:var(--cream); border:1px solid var(--line); border-radius:10px;
          padding:12px 14px; display:flex; justify-content:space-between;
          align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
  .cust .nm { font-weight:900; font-size:16px; }
  .cust .meta { font-size:12px; color:var(--muted); }
  .cust .ph { font-size:14px; font-weight:700; color:var(--muted); text-align:right; margin-top:2px; }
  .amount-box { text-align:left; }
  .amount-box .lbl { font-size:12px; color:var(--muted); }
  .amount-box .big { font-size:26px; font-weight:900; color:var(--red); direction:ltr; }
  table { width:100%; border-collapse:collapse; font-size:13px; margin:8px 0; }
  th { background:var(--card); padding:8px; text-align:right;
       border:1px solid var(--line); font-size:12px; }
  td { padding:7px 8px; border:1px solid var(--line); }
  tr.z td { background:var(--cream); }
  .totrow td { background:var(--card); font-weight:900; }
  .totrow .tot-amt { float:left; }
  .rows { margin:10px 0; }
  .row { display:flex; justify-content:space-between; padding:9px 4px;
         border-bottom:1px dashed var(--line); font-size:14px; }
  .row b { direction:ltr; }
  .foot { margin-top:16px; border-top:1px solid var(--line); padding-top:10px;
          display:flex; justify-content:space-between; font-size:11px;
          color:var(--muted); flex-wrap:wrap; gap:6px; }
  .stamp-wrap { margin-top:16px; display:flex; justify-content:flex-start; }
  .seal { border:2.5px solid #16357a; outline:1.5px solid #16357a;
          outline-offset:3px; border-radius:12px; color:#16357a;
          padding:9px 20px; text-align:center; transform:rotate(-5deg);
          opacity:.9; line-height:1.45; display:inline-block; }
  .seal .s-name { font-size:15px; font-weight:900; }
  .seal .s-sub  { font-size:12px; font-weight:700; }
  .seal .s-logo { font-size:18px; font-weight:900; letter-spacing:1px; margin:2px 0; }
  .seal .s-info { font-size:10.5px; font-weight:700; }
  .seal .s-addr { font-size:11px; font-weight:700; border-top:1px solid #16357a;
                  margin-top:4px; padding-top:3px; }
  /* فاصل الصفحات ديناميكي حسب المساحة الفعلية: سطر الجدول لا يُشطر، ورأس الجدول يتكرر
     في كل صفحة، وكل عنصر من الخاتمة كتلة مستقلة لا تُشطر: كل سطر من ملخص الدفع، ثم صفة
     البيع، ثم الختم ملتصقاً بالتذييل. ما يتسع يبقى بعد الجدول مباشرة، وما لا يتسع ينتقل
     وحده دون قص. كانت الخاتمة كلها كتلة واحدة، فإن لم تتسع كاملة انتقلت كلها إلى ورقة
     ثانية وتركت فراغاً كبيراً تحت الجدول (فاتورة 1400، 2026-11-30). */
  tr { break-inside:avoid; }
  .row, .sale-desc, .stamp-wrap, .foot { break-inside:avoid; }
  .stamp-wrap { break-after:avoid; }
  /* الختم والتذييل لا ينتقلان أبداً إلى ورقة بلا أسطر من الجدول (قرار عمر 2026-12-02، الفاتورتان 1415 و2926):
     آخر سطر من الجدول وسطر الإجمالي والخاتمة كلها في tbody واحد لا يُشطر، فينتقل معاً إن لم يتسع في آخر الورقة،
     وتمتلئ الورقة قبلها حتى آخر سطر يتسع، بلا أي تصغير للخط (قرار عمر 2026-12-03).
     قواعد break-after:avoid عبر حدود الجدول لا يطبّقها Chromium. */
  tbody.tail { break-inside:avoid; }
  .closing-row .closing-cell { padding:0; border:none; background:transparent; }
  /* الخلية بلا حدود تفقد نصف بكسل من كل جانب في نموذج الحدود المدمجة: الخاتمة تبقى بعرض الجدول وموضعها السابق. */
  .closing-cell .closing { margin:0 -0.5px; }
  /* الخاتمة مضغوطة بلا تصغير خط (طلب عمر 2026-12-03، فاتورة 2917): الختم بجانب ملخص الدفع لا تحته، فيُسترد
     ارتفاع الختم كاملاً (~115px) وتتسع ورقة واحدة لأسطر أكثر. الترتيب البصري: الملخص يميناً والختم يساراً،
     والتذييل بعرض الجدول. لا تغيير في أي نص أو خط أو لون. */
  .closing { display:grid; grid-template-columns:1fr auto; column-gap:28px; align-items:center; }
  /* ترتيب عمر (18:04Z): صفة البيع قبل الختم، والختم في النهاية — تحت ملخص الدفع صفة البيع، والختم في عمود
     جانبي يمتد بجوارهما وينزل إلى آخرهما. */
  .closing .rows { grid-column:1; grid-row:1; }
  .closing .sale-desc { grid-column:1; grid-row:2; margin:2px 0 4px; padding:6px 8px; }
  .closing .stamp-wrap { grid-column:2; grid-row:1 / 3; align-self:end; margin:12px 14px 6px 10px; }
  .closing .foot { grid-column:1 / -1; grid-row:3; margin-top:10px; }
  @page { size:A4 portrait; margin:12mm; }${flowCss}
  /* إطار المستند مخفي في الطباعة، فحشوته الرأسية فراغ أبيض يدفع آخر المحتوى إلى
     صفحة ثانية (فاتورة 11 سطراً). الحشوة الأفقية تبقى كي لا يتغيّر عرض الجدول. */
  @media print {
    .doc { border:none; box-shadow:none; border-radius:0; padding-top:0; padding-bottom:0; }
    .wrap { padding-top:0; padding-bottom:0; }
  }
</style>
${priced ? PRICE_CSS : ""}</head>
<body>
<div class="wrap">
  <div class="doc">
    <div class="head">
      <div style="display:flex;align-items:center;gap:10px">
        ${brand.logo ? `<img class="logo" src="${brand.logo}" alt="OZK TOBACCO">` : ""}
        <div class="brand">OZK TOBACCO
          <small>مركز أبو زياد — لتجارة الدخان</small>
        </div>
      </div>
      <div class="title">
        <h1>${roadInvoice === true ? "فاتورة طريق" : isPurchase ? purchaseTitle : "فاتورة"}</h1>
        <span>رقم: ${esc(inv.number)} · ${esc(inv.date)}</span>
      </div>
    </div>

    <div class="reg-line">رقم السجل التجاري: 0310109105</div>${roadInvoice === true ? ROAD_MARK_HTML : ""}

    <div class="cust">
      <div>
        <div class="nm">${esc(inv.customer || "—")}</div>${phone ? `
        <div class="ph">الهاتف: <bdi dir="ltr">${esc(phone)}</bdi></div>` : ""}
      </div>
      <div class="amount-box">
        <div class="lbl">إجمالي الفاتورة</div>
        <div class="big">${T(inv.total)}</div>
      </div>
    </div>

    <table>
      <thead><tr><th>#</th><th>الصنف</th><th>الكمية</th>${priced ? `<th class="num">سعر الوحدة</th><th class="num">الإجمالي</th>` : ""}</tr></thead>
      <tbody>
      ${rows}
      <tr class="totrow${totZ}">${priced
        ? `
        <td colspan="2">إجمالي الفاتورة</td>
        ${totals ? `<td colspan="2">${qtyTotal}</td>` : `<td>${qtyTotal}</td>
        <td class="num"></td>`}
        <td class="num">${T(inv.total)}</td>`
        : `
        <td colspan="2">إجمالي الفاتورة${qtyTotal ? `<span class="tot-amt">${qtyTotal}</span>` : ""}</td>
        <td>${T(inv.total)}</td>`}
      </tr>
${flow ? "" : `      <tr class="closing-row"><td colspan="${priced ? 5 : 3}" class="closing-cell">${closingHtml}
      </td></tr>`}
      </tbody>
    </table>${flow ? `
    <div class="closing-flow">${closingHtml}
    </div>` : ""}
  </div>
</div>
${brand.watermark ? `<img class="wm" src="${brand.watermark}" alt="">` : ""}
</body>
</html>`;
}

module.exports = { balanceSide, buildInvoiceHtml, invoiceSummary, officialFont, brandImages, quantityTotals, qtyText, cartonTotal, missingCartonItems, customerPhoneText, money2, unitPrice2, customerUsdMoney, TAIL_OPEN };
