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

// إجمالي الكميات لسطر «إجمالي الفاتورة»: مجموع الكميات المطبوعة في عمود الكمية، لا عدد
// الأسطر. الجمع بأجزاء الألف صحيحةً كي لا يظهر 0.30000000000000004، والكمية تصل أصلاً
// مقرّبة لثلاث منازل (round3 في lib/invoice-model.js) وتُطبع بها، فالمجموع = مجموع المطبوع.
// لا تُجمع وحدتان مختلفتان: لكل وحدة مجموعها بترتيب أول ظهور. وكمية غير رقمية في أي سطر
// ⇐ لا مجموع إطلاقاً بدل مجموع ناقص. لا يمسّ أي مبلغ.
function quantityTotals(items) {
  const totals = new Map();
  for (const it of items) {
    const qty = Number(it.qty);
    if (it.qty === null || it.qty === undefined || it.qty === "" || !Number.isFinite(qty)) return [];
    const unit = String(it.unit == null ? "" : it.unit).trim();
    totals.set(unit, (totals.get(unit) || 0) + Math.round(qty * 1000));
  }
  return [...totals].map(([unit, milli]) => ({ qty: milli / 1000, unit }));
}

// الوحدات على سطر واحد بـ« + »: سطر ثانٍ يطيل خانة الإجمالي فيدفع الملخص إلى ورقة ثانية (فاتورة 12 سطراً).
function quantityTotalHtml(items) {
  return quantityTotals(items).map((t) => `${money(t.qty)} ${esc(t.unit)}`.trim()).join(" + ");
}

// ملاءمة الورقة الواحدة (قرار عمر 2026-12-02): فاتورة تزيد على ورقة بقليل كانت تنقل الختم والتذييل وحدهما
// إلى ورقة ثانية. نقيس ارتفاع المستند بقواعد الطباعة نفسها (عرض الصفحة وبلا حشوة الإطار الرأسية)، فإن زاد
// على الورقة بما لا يتجاوز 10% صغّرناه بـzoom في الطباعة وحدها ليتسع ورقة واحدة. أكثر من ذلك يبقى بلا تصغير
// وتتوزع الخاتمة على الصفحات (انظر قواعد break أدناه). الحد الأدنى 0.9 كفاتورة الموقع (#388).
// يُضمَّن في الصفحة، ويستدعيه عامل الأرشفة بـpage.evaluate لأنه يعطّل سكربتات الصفحة. تشغيله مرتين لا يغيّر شيئاً.
// فاصل tbody الذيل: ما بعده (آخر أسطر الجدول + الإجمالي + الخاتمة) كتلة واحدة في الطباعة.
const TAIL_OPEN = `</tbody><tbody class="tail">`;
const FIT_TO_PAGE_JS = `(function () {
  try {
    var wrap = document.querySelector(".wrap");
    if (!wrap || !document.querySelector(".closing") || wrap.getAttribute("data-ozk-fit")) return;
    var root = document.documentElement;
    var probe = document.createElement("div");
    probe.style.cssText = "position:absolute;left:0;top:0;width:1px;height:var(--ozk-page-h);visibility:hidden";
    document.body.appendChild(probe);
    var pageH = probe.getBoundingClientRect().height;
    probe.remove();
    root.classList.add("ozk-measure-print");
    var h = wrap.getBoundingClientRect().height;
    root.classList.remove("ozk-measure-print");
    var z = 1;
    if (pageH > 0 && h > pageH && pageH / h >= ${0.9}) z = Math.floor((pageH / h) * 1000) / 1000 - 0.005;
    wrap.setAttribute("data-ozk-fit", String(z));
    if (z < 1) root.style.setProperty("--ozk-fit", String(z));
  } catch (e) { /* القياس اختياري: بلا قياس تُطبع الفاتورة كما كانت */ }
})();`;

function buildInvoiceHtml(inv, { linePrices = false } = {}) {
  const items = Array.isArray(inv.items) ? inv.items : [];
  const { extra, net, remaining } = invoiceSummary(inv);
  const priced = linePrices === true && pricedItems(items);
  // بلا أعمدة أسعار (الطباعة اليدوية والتلقائية): مبلغ الفاتورة في آخر خانة كما كان قبل #455،
  // ومجموع الكميات بجانب عبارة «إجمالي الفاتورة» (طلب المالك 2026-11-30، فاتورة 1400).
  const qtyTotal = quantityTotalHtml(items);
  const brand = brandImages();

  const rowHtml = items.length
    ? items.map((it, i) =>
        `<tr><td>${i + 1}</td><td>${esc(it.name)}</td>`
        + `<td>${money(it.qty)} ${esc(it.unit)}</td>`
        + (priced ? `<td class="num">${amt(inv, it.unitPrice)}</td><td class="num">${amt(inv, it.lineTotal)}</td>` : "")
        + `</tr>`
      )
    : [`<tr><td colspan="3" style="color:var(--muted)">لا توجد أصناف</td></tr>`];
  // آخر سطرين (أو ثلاثة، كي يبقى عدد ما قبلها زوجياً فلا يتغيّر تناوب الألوان) يرافقان الخاتمة في tbody.tail.
  const tailCount = Math.min(rowHtml.length, rowHtml.length % 2 === 0 ? 2 : 3);
  const rows = rowHtml.slice(0, rowHtml.length - tailCount).join("") + TAIL_OPEN + rowHtml.slice(rowHtml.length - tailCount).join("");

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>فاتورة رقم ${esc(inv.number)}</title>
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
  .title { text-align:left; }
  .title h1 { margin:0; font-size:19px; color:var(--gold); white-space:nowrap; }
  .title span { font-size:11px; color:var(--muted); }
  .cust { background:var(--cream); border:1px solid var(--line); border-radius:10px;
          padding:12px 14px; display:flex; justify-content:space-between;
          align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
  .cust .nm { font-weight:900; font-size:16px; }
  .cust .meta { font-size:12px; color:var(--muted); }
  .amount-box { text-align:left; }
  .amount-box .lbl { font-size:12px; color:var(--muted); }
  .amount-box .big { font-size:26px; font-weight:900; color:var(--red); direction:ltr; }
  table { width:100%; border-collapse:collapse; font-size:13px; margin:8px 0; }
  th { background:var(--card); padding:8px; text-align:right;
       border:1px solid var(--line); font-size:12px; }
  td { padding:7px 8px; border:1px solid var(--line); }
  tr:nth-child(even) td { background:var(--cream); }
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
     آخر سطرين أو ثلاثة من الجدول (العدد يحفظ تناوب ألوان الأسطر) وسطر الإجمالي والخاتمة كلها في tbody واحد
     لا يُشطر، فينتقل معاً إن لم يتسع في آخر الورقة. قواعد break-after:avoid عبر حدود الجدول لا يطبّقها Chromium. */
  tbody.tail { break-inside:avoid; }
  .closing-row .closing-cell { padding:0; border:none; background:transparent; }
  /* الخلية بلا حدود تفقد نصف بكسل من كل جانب في نموذج الحدود المدمجة: الخاتمة تبقى بعرض الجدول وموضعها السابق. */
  .closing-cell .closing { margin:0 -0.5px; }
  /* أبعاد مساحة الطباعة لملاءمة الورقة الواحدة (A4 بهامش 12mm). ورق A5 يعيد تعريفها. */
  :root { --ozk-page-h:273mm; --ozk-page-w:186mm; }
  .ozk-measure-print .wrap { width:min(720px, var(--ozk-page-w)); max-width:none; margin:0;
                             padding-top:0; padding-bottom:0; }
  .ozk-measure-print .doc { border:none; padding-top:0; padding-bottom:0; }
  @media print { .wrap { zoom:var(--ozk-fit, 1); } }
  @page { size:A4 portrait; margin:12mm; }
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
        <h1>فاتورة</h1>
        <span>رقم: ${esc(inv.number)} · ${esc(inv.date)}</span>
      </div>
    </div>

    <div class="reg-line">رقم السجل التجاري: 0310109105</div>

    <div class="cust">
      <div>
        <div class="nm">${esc(inv.customer || "—")}</div>
      </div>
      <div class="amount-box">
        <div class="lbl">إجمالي الفاتورة</div>
        <div class="big">${amt(inv, inv.total)}</div>
      </div>
    </div>

    <table>
      <thead><tr><th>#</th><th>الصنف</th><th>الكمية</th>${priced ? `<th class="num">سعر الوحدة</th><th class="num">الإجمالي</th>` : ""}</tr></thead>
      <tbody>
      ${rows}
      <tr class="totrow">${priced
        ? `
        <td colspan="2">إجمالي الفاتورة</td>
        <td>${qtyTotal}</td>
        <td class="num"></td>
        <td class="num">${amt(inv, inv.total)}</td>`
        : `
        <td colspan="2">إجمالي الفاتورة${qtyTotal ? `<span class="tot-amt">${qtyTotal}</span>` : ""}</td>
        <td>${amt(inv, inv.total)}</td>`}
      </tr>
      <tr class="closing-row"><td colspan="${priced ? 5 : 3}" class="closing-cell">
    <div class="closing">
    <div class="rows">
      ${inv.discount > 0 ? `<div class="row"><span>الحسم</span><b>${amt(inv, inv.discount)}</b></div>` : ""}${extra !== 0 ? `<div class="row"><span>تدوير</span><b>${amt(inv, extra)}</b></div>` : ""}
      ${inv.discount > 0 || extra !== 0 ? `<div class="row"><span>الصافي</span><b>${amt(inv, net)}</b></div>` : ""}
      <div class="row"><span>المدفوع</span><b>${amt(inv, inv.firstPay)}</b></div>
      <div class="row"><span>المتبقي من هذه الفاتورة</span><b>${amt(inv, remaining)}</b></div>
      ${inv.customerBalanceFound
        ? `<div class="row"><span>الرصيد الحالي للزبون</span><b>${amt(inv, inv.customerBalance)}</b></div>`
        : `<div class="row"><span>الرصيد الحالي للزبون</span><b style="color:var(--muted)">غير متاح</b></div>`
      }
    </div>

    <div class="sale-desc">صفة البيع: من تاجر جملة الجملة إلى تاجر جملة ومفرق</div>

    <div class="stamp-wrap">
      <div class="seal">
        <div class="s-name">مركز أبو زياد</div>
        <div class="s-sub">لتجارة الدخان</div>
        <div class="s-logo">OZK TOBACCO</div>
        <div class="s-info" dir="ltr">0985000771 - 0984000662 · رقم المركز: 0994092038</div>
        <div class="s-addr">دوما — ساحة الغنم</div>
      </div>
    </div>

    <div class="foot">
      <span>صادر آليًا عن نظام OZK TOBACCO · رقم المركز: 0994092038</span>
      <span dir="ltr">0985000771 — 0984000662</span>
    </div>
    </div>
      </td></tr>
      </tbody>
    </table>
  </div>
</div>
${brand.watermark ? `<img class="wm" src="${brand.watermark}" alt="">` : ""}
<script>${FIT_TO_PAGE_JS}</script>
</body>
</html>`;
}

module.exports = { buildInvoiceHtml, invoiceSummary, officialFont, quantityTotals, FIT_TO_PAGE_JS, TAIL_OPEN };
