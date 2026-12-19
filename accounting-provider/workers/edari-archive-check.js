"use strict";
// فحص محتوى المستند قبل رفعه أو إرساله (طلب المالك 2026-12-12: «التحقق من صحة الأسعار والكميات والأرصدة داخل ملفات PDF»).
//
// طبقتان، وأي فشل يوقف المستند نفسه (لا رفع ولا إرسال) ويُسجَّل، بدل إرسال PDF بأرقام خاطئة:
//   1. اتساق النموذج مع مصدر الإداري: مجموع أسطر الفاتورة = إجماليها، الصافي = الإجمالي − الحسم + التدوير، المدفوع
//      كما في الإداري، والرصيد الجديد = السابق + المتبقي من الفاتورة. وللسند: المبلغ ورصيداه كما في الدفتر.
//   2. النص الظاهر في الصفحة التي طُبع منها الـPDF نفسه (document.body.innerText من المتصفح نفسه بعد الرسم): رقم
//      المستند واسم الزبون، ولكل سطر اسم الصنف وكميته وسعر وحدته وإجماليه، والصافي والمدفوع والمتبقي والرصيدان، بالتنسيق
//      نفسه الذي يستعمله القالب الرسمي. سطر ناقص أو مبلغ مقصوص أو قيمة مختلفة ⇒ رفض.

const path = require("path");
const { money2, unitPrice2, balanceSide } = require(path.join(__dirname, "..", "..", "tools", "ameen-autoprint", "invoice-html"));

const TOL = 0.01;
const money = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 3 }); // كمية القالب (money)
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
    if (!close(items[i].qty, l.qty, 0.0005) || !close(items[i].unitPrice, l.price, 1e-6)) throw fail("line_vs_source", String(i + 1));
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
  const purchase = canonical.kind === "purchase";
  const sign = purchase ? -1 : 1;
  const shown = model.customerBalanceHidden !== true && model.customerBalanceFound === true && Number.isFinite(model.customerPreviousBalance);
  if (shown && !close(Number(model.customerPreviousBalance) + sign * remaining, model.customerBalance, 0.02)) throw fail("balance_chain");

  const expect = [String(model.number)];
  if (flat(model.customer)) expect.push(flat(model.customer));
  for (const it of items) expect.push(flat(it.name), money(it.qty), unitPrice2(it.unitPrice), money2(it.lineTotal));
  // الإجمالي دائماً، والصافي حين يُطبع (حسم أو تدوير)، ثم المدفوع والمتبقي (صفوف الحساب في قالب الدولار).
  expect.push(money2(model.total), money2(model.firstPay || 0), money2(remaining));
  if (Number(model.discount) > 0 || extra !== 0) expect.push(money2(net));
  if (shown && !purchase) expect.push(money2(model.customerPreviousBalance), money2(model.customerBalance));
  if (shown && purchase) {
    for (const v of [model.customerPreviousBalance, model.customerBalance]) {
      const b = balanceSide(v);
      // القالب: «$ 500.00 · دائن (له)» للدولار و«500.00 ل.س · …» لليرة (amtWith).
      const syp = String(model.currencyIso || "").trim().toUpperCase() !== "USD";
      expect.push(`${money2(b.abs)}${syp ? " ل.س" : ""} · ${b.label}`);
    }
  }
  return expect;
}

// voucher/balance: من classifyVouchers وvoucherBalance (أداة A4).
function voucherExpectations(voucher, balance) {
  if (!(Number(voucher.amount) > 0)) throw fail("voucher_amount");
  const expect = [String(voucher.number), flat(voucher.party && voucher.party.name), money2(voucher.amount)];
  if (voucher.partyCurrencyIso !== voucher.currencyIso) expect.push(money2(voucher.partyAmount));
  if (balance && balance.found === true) {
    if (!close(Number(balance.current) - Number(balance.previous), balance.effect, 0.02)) throw fail("voucher_balance_chain");
    expect.push(money2(Math.abs(balance.previous)), money2(Math.abs(balance.current)));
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

module.exports = { invoiceExpectations, voucherExpectations, checkRenderedText, flat };
