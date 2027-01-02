"use strict";
// فحص محتوى المستند قبل رفعه أو إرساله (طلب المالك 2026-12-12: «التحقق من صحة الأسعار والكميات والأرصدة داخل ملفات PDF»).
//
// طبقتان، وأي فشل يوقف المستند نفسه (لا رفع ولا إرسال) ويُسجَّل، بدل إرسال PDF بأرقام خاطئة:
//   1. اتساق النموذج مع مصدر الإداري: مجموع أسطر الفاتورة = إجماليها، الصافي = الإجمالي − الحسم + التدوير، المدفوع
//      كما في الإداري، والرصيد الجديد = السابق + المتبقي من الفاتورة. وللسند: المبلغ ورصيداه كما في الدفتر.
//   2. النص الظاهر في الصفحة التي طُبع منها الـPDF نفسه (document.body.innerText من المتصفح نفسه بعد الرسم): رقم
//      المستند واسم الزبون، ولكل سطر اسم الصنف وكميته وسعر وحدته وإجماليه، والصافي والمدفوع والمتبقي والرصيدان، بالتنسيق
//      نفسه الذي يستعمله القالب الرسمي. سطر ناقص أو مبلغ مقصوص أو قيمة مختلفة ⇒ رفض.

const fs = require("fs");
const path = require("path");
const { money2, unitPrice2, qtyText, cartonTotal, balanceSide, customerUsdMoney } = require(path.join(__dirname, "..", "..", "tools", "invoice-print", "invoice-html"));

const TOL = 0.01;
const close = (a, b, tol = TOL) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) <= tol;
// النص كما يقرؤه المستخدم: بلا محارف الاتجاه، والمسافات مطويّة.
const flat = (s) => String(s == null ? "" : s).replace(/[‎‏‪-‮⁦-⁩ ]/g, " ").replace(/\s+/g, " ").trim();

function fail(code, detail) {
  const e = new Error(`content check failed: ${code}${detail ? ` (${detail})` : ""}`);
  e.code = "VERIFY";
  e.check = code;
  return e;
}

// model: ناتج edariOriginalInvoice (نموذج القالب). canonical: فاتورة الإداري الموحّدة.
function invoiceExpectations(model, canonical) {
  const items = Array.isArray(model.items) ? model.items : [];
  if (!items.length) throw fail("no_lines");
  if (items.length !== (canonical.lines || []).length) throw fail("line_count", `${items.length}≠${(canonical.lines || []).length}`);
  const sum = items.reduce((a, it) => a + Number(it.lineTotal), 0);
  if (!close(sum, canonical.total)) throw fail("lines_vs_total");
  // كل سطر مقابل سطره في الإداري بالترتيب نفسه: الكمية والسعر كما خُزّنا (لا أسعار الموقع ولا أسعار اليوم).
  canonical.lines.forEach((l, i) => {
    // وحدة الإدخال (2027-01-02) قد تختلف عن وحدة السطر الموحّد: تُطابق الكميتان والسعران بعد إعادتهما إلى الوحدة الأولى.
    const shownF = l.sheet ? l.sheet.factor : 1, lineF = l.sheet ? l.unitFactor : 1;
    if (!close(items[i].qty * shownF, l.qty * lineF, 0.0005) || !close(items[i].unitPrice / shownF, l.price / lineF, 1e-6)) throw fail("line_vs_source", String(i + 1));
    // سطر الهدية (مشتريات): بلا قيمة، واسمه يحمل «(هدية)» فلا يُقرأ كبضاعة مسعّرة بصفر.
    if (l.bonus && (Number(l.price) !== 0 || !String(items[i].name).endsWith("(هدية)"))) throw fail("bonus_line", String(i + 1));
  });
  const extra = Number(model.extra) || 0;
  const net = Number(model.total) - Number(model.discount || 0) + extra;
  const canonNet = Number(canonical.total) - Number(canonical.discount || 0) + Number(canonical.extra || 0);
  // النموذج يقرّب الإجماليات لمنزلتين للعرض (print-model.js)، فالفرق المسموح منزلتان لكل حد.
  if (!close(net, canonNet, 0.02)) throw fail("net");
  if (!close(model.firstPay || 0, canonical.paid || 0)) throw fail("paid");
  const remaining = net - Number(model.firstPay || 0);
  // فاتورة المشتريات (2026-12-19): أثرها على حساب الطرف سالب، فالقيد السابق − المتبقي = الجديد، والرصيدان يُطبعان
  // بقيمتهما المطلقة مع حالتهما (مدين/دائن/صفري) — balanceSide في القالب نفسه.
  const purchase = canonical.kind === "purchase" || canonical.kind === "purchase_return";
  // مرتجع المبيعات (2026-12-20): أثره سالب كالمشتريات، ورصيداه بحالتهما (مدين/دائن)، لكن بقاعدة «بلا كسور» لزبون الدولار.
  const saleReturn = canonical.kind === "sale_return";
  const sign = canonical.kind === "purchase" || saleReturn ? -1 : 1;
  const shown = model.customerBalanceHidden !== true && model.customerBalanceFound === true && Number.isFinite(model.customerPreviousBalance);
  // رصيد مستند الليرة يُطبع مقرَّباً لأقرب ليرة (balanceForPrint، قرار عمر 2026-12-15): السابق والجديد يُقرَّبان كلٌّ وحده
  // فقد يبتعد القيد عن المتبقي بكسوره حتى ليرة واحدة (نصف ليرة من كلٍّ). الدولار بسنتين كما كان.
  const chainTol = String(model.currencyIso || "").trim().toUpperCase() === "SYP" ? 1.02 : 0.02;
  if (shown && !close(Number(model.customerPreviousBalance) + sign * remaining, model.customerBalance, chainTol)) throw fail("balance_chain");

  const expect = [String(model.number)];
  if (flat(model.customer)) expect.push(flat(model.customer));
  for (const it of items) expect.push(flat(it.name), qtyText(it), unitPrice2(it.unitPrice), money2(it.lineTotal));
  const totals = cartonTotal(items); // إجمالي كمية فاتورة الجملة
  if (totals) expect.push(totals.text);
  // فاتورة الدولار: إجمالياتها وأرصدتها بلا كسور كما يطبعها القالب (invoice-html.js، طلب عمر 2026-12-19)، بالدالة نفسها.
  // فاتورة المشتريات خارج قاعدة «بلا كسور» (كما في القالب): بسنتين.
  const whole = !purchase && String(model.currencyIso || "").trim().toUpperCase() === "USD" ? customerUsdMoney() : null;
  const T = whole ? (v) => whole.format(v, "0") : money2;
  const printed = (v) => (whole ? whole.truncate(v) !== 0 : Number(v) !== 0);
  // الإجمالي دائماً، والصافي حين يُطبع (حسم أو تدوير)، ثم المدفوع والمتبقي (صفوف الحساب في قالب الدولار).
  expect.push(T(model.total), T(model.firstPay || 0), T(remaining));
  // الصافي يُطبع مع حسم أو تدوير ظاهر، أو مع سطر «فرق الكسور» حين يُخفى حسم/تدوير دون الدولار ويختل الحساب المطبوع.
  const showDisc = Number(model.discount) > 0 && printed(model.discount);
  const showExtra = extra !== 0 && printed(extra);
  const drift = whole && (Number(model.discount) > 0 || extra !== 0)
    ? whole.printedDrift({ previous: model.total, discount: showDisc ? model.discount : 0, adjust: showExtra ? -extra : 0, next: net })
    : 0;
  if (showDisc || showExtra || drift !== 0) expect.push(T(net));
  const sided = purchase || saleReturn;
  if (shown && !sided) expect.push(T(model.customerPreviousBalance), T(model.customerBalance));
  if (shown && sided) {
    for (const v of [model.customerPreviousBalance, model.customerBalance]) {
      const b = balanceSide(v);
      // القالب: «$ 500.00 · دائن (له)» للدولار و«500.00 ل.س · …» لليرة (amtWith).
      const syp = String(model.currencyIso || "").trim().toUpperCase() !== "USD";
      expect.push(`${T(b.abs)}${syp ? " ل.س" : ""} · ${b.label}`);
    }
  }
  return expect;
}

// voucher/balance: من classifyVouchers وvoucherBalance (أداة A4).
// docNo: الرقم المطبوع في نسخة الزبون (بلا رقم القيد)؛ بلا تمريره رقم القيد كما كان.
function voucherExpectations(voucher, balance, { docNo = String(voucher.number) } = {}) {
  if (!(Number(voucher.amount) > 0)) throw fail("voucher_amount");
  // سند زبون بالدولار بلا كسور كما يطبعه القالب (voucher-html.js)، والليرة والمورد والمصروف بمنزلتين كما كانت.
  const whole = voucher.party && voucher.party.kind === "customer" && voucher.party.currency === "USD" ? customerUsdMoney() : null;
  const M = (v, iso) => (whole && iso === "USD" ? whole.format(v, "0") : money2(v));
  const expect = [docNo, flat(voucher.party && voucher.party.name), M(voucher.amount, voucher.currencyIso)];
  if (voucher.partyCurrencyIso !== voucher.currencyIso) expect.push(M(voucher.partyAmount, voucher.partyCurrencyIso));
  if (balance && balance.found === true) {
    if (!close(Number(balance.current) - Number(balance.previous), balance.effect, 0.02)) throw fail("voucher_balance_chain");
    expect.push(M(Math.abs(balance.previous), "USD"), M(Math.abs(balance.current), "USD"));
  }
  return expect.filter(Boolean);
}

// text: document.body.innerText من صفحة الرسم نفسها. غيابه (محوّل قديم) ⇒ رفض، لا تجاوز صامت.
function checkRenderedText(text, expected) {
  if (typeof text !== "string" || !text.trim()) throw fail("no_rendered_text");
  const t = flat(text);
  const missing = expected.filter((s) => s && !t.includes(flat(s)));
  if (missing.length) throw fail("missing_in_pdf", `${missing.length}: ${missing.slice(0, 3).join(" | ").slice(0, 120)}`);
  return { checked: expected.length };
}

// الرسم ثم الفحص (مشترك بين عامل الأرشيف وعامل بوت الموظفين): فشل أي شرط يحذف الملف ويرمي.
async function renderAndCheck({ renderer, paper, requireOfficialFont }, html, expected, outPath) {
  const fontEmbedded = /@font-face\{font-family:"Cairo"/.test(html);
  const result = await renderer.render(html, paper, outPath);
  try {
    if (requireOfficialFont && !(fontEmbedded && result.fontOk)) { const e = new Error("خط Cairo لم يُضمَّن"); e.code = "FONT"; throw e; }
    if (!(result.pages > 0)) { const e = new Error("PDF بلا صفحات"); e.code = "RENDER"; throw e; }
    return { ...checkRenderedText(result.text, expected), text: result.text };
  } catch (err) {
    try { fs.unlinkSync(outPath); } catch { /* لا ملف */ }
    throw err;
  }
}

module.exports = { invoiceExpectations, voucherExpectations, checkRenderedText, renderAndCheck, flat };
