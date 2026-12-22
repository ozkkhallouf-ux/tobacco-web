"use strict";
// قالب سند القبض / سند الدفع A4 (طلب المالك 2026-12-10): الهوية البصرية نفسها لفاتورة A4 (الشعار، «OZK TOBACCO —
// مركز أبو زياد»، السجل التجاري، الخط الرسمي Cairo مضمَّناً، الختم والتذييل)، بتصميم رسمي بالحبر الأسود يصلح للطباعة
// بالأبيض والأسود: لا خلفيات ملوّنة ولا نص فاتح، والذهبي للخط تحت الرأس وحده. ورقة واحدة دائماً.
//
// المبالغ للعرض بمنزلتين (القيمة المحاسبية لا تتغيّر). المبلغ بعملة الصندوق كما قُيّد، والمبلغ كتابةً بعملته، والمعادل
// على الحساب حين تختلف العملتان. الرصيد السابق والجديد بالدولار من دفتر الإداري عند السند، أو «غير متاح»، ولا سطر رصيد
// للحسابات النقدية.

const { officialFont, brandImages, money2, customerUsdMoney } = require("../../ameen-autoprint/invoice-html");
const { amountInWords } = require("./arabic-words");

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// whole: سند زبون بالدولار بلا كسور (طلب عمر 2026-12-19) — المبلغ والرصيدان بالدولار وحدها؛ مبلغ الليرة كما هو.
function amt(value, iso, whole = null) {
  const text = whole && iso === "USD" ? whole.format(value, "0") : money2(value);
  if (iso === "USD") return `<span dir="ltr">$ ${text}</span>`;
  if (iso === "SYP") return `<span dir="ltr">${text}</span> ل.س`;
  return `<span dir="ltr">${text} ${esc(iso)}</span>`;
}
const CURRENCY_NAME = Object.freeze({ USD: "دولار أمريكي", SYP: "ليرة سورية" });

// رصيد بإشارة مفهومة: موجب = على الحساب (مدين)، سالب = له (دائن).
function balanceText(value, whole = null) {
  const v = Number(value);
  if (Math.abs(v) < 0.005 || (whole && whole.truncate(v) === 0)) return `${amt(0, "USD", whole)}`;
  return `${amt(Math.abs(v), "USD", whole)} <span class="side">${v > 0 ? "عليه (مدين)" : "له (دائن)"}</span>`;
}

// قاعدة «بلا كسور» تخص حساب زبون بالدولار (party.kind من دليل الإداري)؛ المورد والمصروف وحساب الليرة كما كانت.
function voucherWhole(v) {
  return v && v.party && v.party.kind === "customer" && v.party.currency === "USD" ? customerUsdMoney() : null;
}

// رقم السند الرسمي (قرار المالك 2026-12-13): سند «وحدة السندات» في الإداري يُطبع برقمه في الوحدة (R.V للقبض، P.V للدفع)
// رقماً رئيسياً، ورقم القيد المحاسبي (File12n.Num) ثانوياً تحته. تسلسلا القبض والدفع مستقلان في الإداري (R.V 1–4 وP.V 1–4
// معاً)، فالبادئة جزء من الرقم. قيد اليومية بلا رقم وحدة ⇒ رقم القيد كما كان (#492)، بلا سطر ثانوي.
function voucherNumber(v, isReceipt) {
  if (!(Number.isInteger(v.voucherNo) && v.voucherNo > 0)) return { docNo: String(v.number), entryLine: "" };
  return {
    docNo: `${isReceipt ? "R.V" : "P.V"} ${v.voucherNo}`,
    entryLine: `<small class="entry" style="display:block;margin-top:2px;font-size:11.5px;font-weight:700;color:var(--muted)">رقم القيد المحاسبي <span dir="ltr">${esc(v.number)}</span></small>`,
  };
}

// voucher: من classifyVouchers؛ balance: من voucherBalance.
// customerCopy (بوت الموظفين، طلب المالك 2026-12-22): نسخة تُحوَّل إلى الزبون بالتصميم نفسه بلا معلومات داخلية: لا صندوق،
// ولا رمز حساب، ولا رقم قيد ثانوي، ولا بيان المحاسب الحر، ولا جدول رصيد غير مثبت. بلا الخيار الناتج كما كان بايتاً ببايت.
function buildVoucherHtml(voucher, balance, { customerCopy = false } = {}) {
  const v = voucher;
  const isReceipt = v.kind === "receipt";
  const brand = brandImages();
  const font = officialFont();
  const partyLabel = isReceipt ? "استلمنا من السيد / السادة" : "دفعنا إلى السيد / السادة";
  const boxLabel = isReceipt ? "إلى الصندوق" : "من الصندوق";
  const showEquivalent = v.partyCurrencyIso !== v.currencyIso;
  const whole = voucherWhole(v);
  // المبلغ كتابةً يطابق المبلغ المطبوع رقماً (بلا كسور حين تنطبق القاعدة على مبلغ بالدولار).
  const words = amountInWords(whole && v.currencyIso === "USD" ? whole.truncate(v.amount) : v.amount, v.currencyIso);
  const found = balance && balance.found === true;
  const hidden = (balance && balance.hidden === true) || (customerCopy && !found);
  const na = `<span class="na">غير متاح</span>`;
  const signatures = isReceipt
    ? ["توقيع المحاسب (المستلم)", "توقيع الدافع", "اعتماد الإدارة"]
    : ["توقيع المحاسب (الدافع)", "توقيع المستلم", "اعتماد الإدارة"];

  const { docNo, entryLine } = voucherNumber(v, isReceipt);
  const internalRows = customerCopy ? "" : `
    <tr><th>${boxLabel}</th><td>${esc(v.box.name)}<span class="code">(${esc(v.box.code)})</span></td></tr>
    <tr class="rem"><th>البيان</th><td>${v.remarks ? esc(v.remarks) : "—"}</td></tr>`;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>${esc(v.title)} رقم ${esc(docNo)}</title>
<style>${font.css}</style>
<style>
  /* ألوان الفاتورة المعتمدة نفسها (invoice-html.js): ذهبي، كريمي، أحمر للمبلغ، أزرق للختم (طلب المالك 2026-12-10). */
  :root { --gold:#b8892a; --ink:#221808; --muted:#6b5535; --line:#c8b890; --cream:#faf6ec; --card:#ece6d4;
          --red:#c0271f; --blue:#16357a; }
  * { box-sizing:border-box; }
  html,body { margin:0; padding:0; background:#fff; color:var(--ink); font-family:${font.stack}; line-height:${font.lineHeight}; }
  .wrap { max-width:720px; margin:0 auto; padding:14px; }
  .head { display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid var(--gold);
          padding-bottom:12px; margin-bottom:10px; gap:10px; }
  .logo { height:46px; width:auto; display:block; }
  .brand { font-weight:900; font-size:20px; }
  .brand small { display:block; font-weight:400; font-size:11px; color:var(--muted); }
  .reg-line { text-align:center; font-size:12px; font-weight:700; color:var(--muted); margin-bottom:12px; }
  .title { text-align:center; margin:4px 0 14px; }
  .title h1 { display:inline-block; margin:0; font-size:24px; font-weight:900; border:2px solid var(--gold); color:var(--gold);
              border-radius:10px; padding:4px 26px; letter-spacing:.5px; }
  .meta { display:grid; grid-template-columns:repeat(3,1fr); border:1.5px solid var(--line); border-radius:8px; background:var(--cream);
          margin-bottom:14px; }
  .meta div { padding:8px 10px; font-size:13px; text-align:center; }
  .meta div + div { border-right:1px solid var(--line); }
  .meta b { font-size:15px; }
  table.f { width:100%; border-collapse:collapse; font-size:14px; margin-bottom:14px; }
  table.f th { width:30%; text-align:right; padding:9px 10px; border:1px solid var(--line); font-weight:700; background:var(--card); }
  table.f td { padding:9px 10px; border:1px solid var(--line); }
  td.amount { font-size:20px; font-weight:900; color:var(--red); }
  td.words { font-weight:700; }
  .code { color:var(--muted); font-size:12px; margin-right:6px; }
  .bal { width:100%; border-collapse:collapse; font-size:13.5px; margin-bottom:6px; }
  .bal th, .bal td { border:1px solid var(--line); padding:8px 10px; text-align:center; }
  .bal th { font-weight:700; background:var(--card); }
  .bal td { font-weight:900; }
  .side { font-weight:700; font-size:12px; }
  .na { color:var(--muted); font-weight:700; }
  .note { font-size:11px; color:var(--muted); margin-bottom:16px; }
  .sign { display:grid; grid-template-columns:repeat(3,1fr); gap:18px; margin-top:34px; }
  .sign div { text-align:center; font-size:13px; font-weight:700; }
  .sign div span { display:block; border-top:1.5px dotted var(--ink); margin-top:44px; padding-top:6px; }
  .bottom { display:flex; justify-content:space-between; align-items:flex-end; margin-top:24px; gap:12px; }
  .seal { border:2.5px solid var(--blue); outline:1.5px solid var(--blue); outline-offset:3px; border-radius:12px; color:var(--blue); opacity:.9;
          padding:9px 20px; text-align:center; transform:rotate(-5deg); line-height:1.45; display:inline-block; }
  .seal .s-name { font-size:15px; font-weight:900; } .seal .s-sub { font-size:12px; font-weight:700; }
  .seal .s-logo { font-size:18px; font-weight:900; letter-spacing:1px; margin:2px 0; }
  .seal .s-info { font-size:10.5px; font-weight:700; }
  .seal .s-addr { font-size:11px; font-weight:700; border-top:1px solid var(--blue); margin-top:4px; padding-top:3px; }
  .foot { margin-top:18px; border-top:1px solid var(--line); padding-top:8px; display:flex; justify-content:space-between;
          font-size:11px; color:var(--muted); flex-wrap:wrap; gap:6px; }
  .wm { display:none; }
  @media print { .wm { display:block; position:fixed; left:50%; top:50%; width:58%; height:auto; transform:translate(-50%,-50%);
                       pointer-events:none; z-index:3; } .wrap { padding-top:0; padding-bottom:0; } }
  @page { size:A4 portrait; margin:12mm; }
  /* توزيع الصفحات بالارتفاع الفعلي (طلب المالك 2026-12-10): لا يُحجز السند كتلة واحدة؛ كل صف وجدول الرصيد لا يُشطر،
     والتواقيع والختم والتذييل كتلة واحدة في النهاية. صف البيان وحده يُكمل على الورقة التالية إن طال، كي لا يترك فراغاً. سند عادي ورقة واحدة؛ بيان طويل جداً يكمل في ورقة تالية
     ومعه التواقيع والختم، لا ورقة فارغة ولا قص. */
  table.f tr:not(.rem), .meta, .bal, .note, .end { break-inside:avoid; }
  .bal { break-after:avoid; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div style="display:flex;align-items:center;gap:10px">
      ${brand.logo ? `<img class="logo" src="${brand.logo}" alt="OZK TOBACCO">` : ""}
      <div class="brand">OZK TOBACCO<small>مركز أبو زياد — لتجارة الدخان</small></div>
    </div>
    <div style="text-align:left;font-size:12px;color:var(--muted)">السنة المحاسبية ${esc(v.fiscalYear)}</div>
  </div>
  <div class="reg-line">رقم السجل التجاري: 0310109105</div>

  <div class="title"><h1>${esc(v.title)}</h1></div>

  <div class="meta">
    <div>رقم السند<br><b dir="ltr">${esc(docNo)}</b>${customerCopy ? "" : entryLine}</div>
    <div>التاريخ<br><b dir="ltr">${esc(v.date)}</b></div>
    <div>العملة<br><b>${esc(CURRENCY_NAME[v.currencyIso] || v.currencyIso)}</b></div>
  </div>

  <table class="f">
    <tr><th>${partyLabel}</th><td><b>${esc(v.party.name)}</b>${customerCopy ? "" : `<span class="code">(${esc(v.party.code)})</span>`}</td></tr>
    <tr><th>المبلغ</th><td class="amount">${amt(v.amount, v.currencyIso, whole)}</td></tr>
    <tr><th>المبلغ كتابةً</th><td class="words">${esc(words)}</td></tr>${showEquivalent ? `
    <tr><th>يعادل على الحساب</th><td><b>${amt(v.partyAmount, v.partyCurrencyIso, whole)}</b></td></tr>` : ""}${internalRows}
  </table>
${hidden ? "" : `
  <table class="bal">
    <tr><th>الرصيد السابق للحساب</th><th>${isReceipt ? "قيمة السند (دائن)" : "قيمة السند (مدين)"}</th><th>الرصيد الجديد بعد السند</th></tr>
    <tr><td>${found ? balanceText(balance.previous, whole) : na}</td><td>${amt(v.amountUsd, "USD", whole)}</td><td>${found ? balanceText(balance.current, whole) : na}</td></tr>
  </table>
  <div class="note">الأرصدة بالدولار من دفتر الإداري عند هذا السند.</div>`}

  <div class="end">
  <div class="sign">${signatures.map((s) => `<div><span>${s}</span></div>`).join("")}</div>

  <div class="bottom">
    <div></div>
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
</div>
${brand.watermark ? `<img class="wm" src="${brand.watermark}" alt="">` : ""}
</body>
</html>`;
}

module.exports = { buildVoucherHtml, voucherNumber, balanceText };
