"use strict";
// الرصيد المتحرك لحساب طرف في الإداري من دفتر File12n نفسه (normalize.ledger)، لرصيد الفاتورة المطبوعة آلياً
// والمؤرشفة (invoiceBalanceProof): الرصيد «عند الفاتورة» لا «الآن». رصيد البطاقة الحالي ناقص أثر الفاتورة وحدها
// يخطئ حين تتبعها حركة أخرى للحساب نفسه (فاتورة أو دفعة بين دورتين)، فيُسلَّم الزبون رقماً محاسبياً خاطئاً
// (مراجعة Codex على f135f85f). دفتر حركات الموقع (lib/edari-movement-rows.js) يتبع القواعد نفسها.
//
// القواعد (fail closed، لا تخمين):
//   * يُحتسب كل سطر مرة واحدة: المرحّل، وغير المرحّل إن كان الميزان الرسمي يحتسبه (ledgerIncludesUnposted).
//   * الرصيد الرسمي (Tot1 − Tot2) = الافتتاحي + مجموع الأسطر، فالافتتاحي يُشتق منه ولا يُفترض صفراً.
//   * الترتيب الزمني: التاريخ ثم رقم السطر (Seq، تصاعدي بترتيب الإنشاء).
//   * سطر بلا تاريخ على الحساب ⇒ لا يمكن وضعه في الزمن ⇒ الرصيد غير مثبت.
//   * أسطر الفاتورة (BillKind ≠ 0 وBillSeq = رقم رأسها) يجب أن يساوي مجموعها أثر الفاتورة نفسها، وأن تتتالى
//     دون سطر غريب بينها؛ وإلا فالربط غير مثبت والرصيد «غير متاح» بدل رقم خاطئ.

const { ledger: normalizeLedger } = require("./normalize");

const s = (v) => String(v == null ? "" : v).trim();
const EFFECT_TOLERANCE_USD = 0.02;
const effectOf = (e) => (e.debit ? 1 : -1) * Number(e.amount_usd);
const chrono = (a, b) => (s(a.date) < s(b.date) ? -1 : s(a.date) > s(b.date) ? 1 : Number(a.entry_id) - Number(b.entry_id));

// ledgerRaw: صفوف File12n الخام (ledger_raw). يرجع Map(accountSeq → أسطر محتسبة مرتبة زمنياً).
function ledgerByAccount(ledgerRaw, { includesUnposted }) {
  const by = new Map();
  for (const e of normalizeLedger({ ledger_raw: ledgerRaw })) {
    if (!(e.posted || includesUnposted === true)) continue;
    const k = s(e.account_id);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(e);
  }
  for (const list of by.values()) list.sort(chrono);
  return by;
}

// رصيد الحساب عند فاتورة بعينها (بعملة الحساب الأساسية، الدولار). effectUsd = أثر الفاتورة على الحساب كما تبنيه
// الفاتورة الموحّدة (الإجمالي − الحسم + الإضافة − المدفوع، سالب للمرتجع). officialBase = Tot1 − Tot2 الآن.
function invoiceBalanceProof(lines, { docId, effectUsd, officialBase }) {
  const list = lines || [];
  if (list.some((e) => !e.date)) return { proven: false, reason: "undated_ledger_line" };
  const own = (e) => e.bill_kind !== 0 && s(e.bill_seq) === s(docId);
  const first = list.findIndex(own);
  if (first < 0) return { proven: false, reason: "invoice_not_in_ledger" };
  let last = first;
  for (let i = first; i < list.length; i++) if (own(list[i])) last = i;
  const block = list.slice(first, last + 1);
  if (block.some((e) => !own(e))) return { proven: false, reason: "interleaved_ledger_lines" };
  const ownSum = block.reduce((a, e) => a + effectOf(e), 0);
  if (!Number.isFinite(effectUsd) || Math.abs(ownSum - effectUsd) > EFFECT_TOLERANCE_USD) return { proven: false, reason: "ledger_effect_mismatch" };
  const after = list.slice(last + 1).reduce((a, e) => a + effectOf(e), 0);
  const current = Number(officialBase) - after;
  return { proven: true, currentBase: current, previousBase: current - ownSum };
}

// ─── الرصيد بعملة الحساب الأصلية (طلب عمر 2026-12-15، تحقيق رصيد حساب ليرة) ──────────────────────────────
// حساب الليرة في الإداري: رصيده الرسمي بعملته CTot1 − CTot2، وكل سطر بعملة الليرة أثره Am نفسه. أما Tot1 − Tot2
// فدولار، وضربه بسعر الفاتورة يعطي رقماً لا يطابق كشف الليرة (فرق بمئات آلاف الليرات على حساب حقيقي).
// سطر بعملة أخرى على حساب ليرة لا أثر مثبتاً له بالليرة (الإداري يقيّمه بسعر ثابت في CTot)، فوجوده:
//   * داخل كتلة الفاتورة أو بعدها ⇒ الرصيد غير مثبت؛
//   * قبلها (تاريخ الحساب المنقول بأسطر دولار) ⇒ الرصيد الرسمي نفسه غير موثوق إلا بخط أساس معتمد من المالك
//     (رصيد الأمين بعملة الحساب عند التجميد) يطابقه بعد طرح حركات ما بعد التحويل بالليرة.
// حساب الدولار: كما كان تماماً (invoiceBalanceProof بالدولار).
const EFFECT_TOLERANCE_SYP = 1;
const { verifySypBaseline, BASELINE_TOLERANCE_SYP } = require("../../lib/syp-balance-baseline");
const NATIVE = Object.freeze(["USD", "SYP"]);
const lineCcy = (e, currencyByCurr) => {
  const c = (currencyByCurr || {})[s(e.currency) || "0"];
  return c ? String(c).toUpperCase() : null;
};
const nativeEffectOf = (e) => (e.debit ? 1 : -1) * Number(e.amount);

// lines: أسطر الحساب المحتسبة المرتبة (ledgerByAccount). accountCurrency: "USD"|"SYP" (File11n.Acur).
// effectNative: أثر الفاتورة بعملة الحساب. officialNative: الرصيد الرسمي بعملة الحساب الآن.
// يرجع { proven, currency, current, previous, reason? } — current/previous بعملة الحساب.
// تاريخ بعملة أخرى على حساب الليرة ⇒ proven مع needsBaseline: الرقم لا يُطبع إلا بعد verifySypBaseline بخط الأساس
// المعتمد (lib/invoice-balance.js يتحقق لحظة الطباعة، حيث يُمرَّر خط الأساس مع قائمة الكاش).
function invoiceBalanceProofNative(lines, { docId, accountCurrency, currencyByCurr, effectNative, officialNative }) {
  const ccy = String(accountCurrency || "").toUpperCase();
  if (!NATIVE.includes(ccy)) return { proven: false, reason: "account_currency_unknown" };
  if (!Number.isFinite(Number(officialNative))) return { proven: false, reason: "account_balance_unreadable" };
  if (ccy === "USD") {
    const p = invoiceBalanceProof(lines, { docId, effectUsd: effectNative, officialBase: officialNative });
    return p.proven ? { proven: true, currency: "USD", current: p.currentBase, previous: p.previousBase } : { ...p, currency: "USD" };
  }
  const list = lines || [];
  const no = (reason, extra = {}) => ({ proven: false, currency: "SYP", reason, ...extra });
  if (list.some((e) => !e.date)) return no("undated_ledger_line");
  const own = (e) => e.bill_kind !== 0 && s(e.bill_seq) === s(docId);
  const first = list.findIndex(own);
  if (first < 0) return no("invoice_not_in_ledger");
  let last = first;
  for (let i = first; i < list.length; i++) if (own(list[i])) last = i;
  const block = list.slice(first, last + 1);
  if (block.some((e) => !own(e))) return no("interleaved_ledger_lines");
  const after = list.slice(last + 1);
  if (block.some((e) => lineCcy(e, currencyByCurr) !== "SYP")) return no("invoice_not_in_account_currency");
  if (after.some((e) => lineCcy(e, currencyByCurr) !== "SYP")) return no("foreign_currency_after_invoice");
  const ownSum = block.reduce((a, e) => a + nativeEffectOf(e), 0);
  if (!Number.isFinite(effectNative) || Math.abs(ownSum - effectNative) > EFFECT_TOLERANCE_SYP) return no("ledger_effect_mismatch");
  const current = Number(officialNative) - after.reduce((a, e) => a + nativeEffectOf(e), 0);
  const proof = { proven: true, currency: "SYP", current, previous: current - ownSum };
  // تاريخ بأسطر بعملة أخرى ⇒ الرسمي بالليرة يحتاج خط أساس معتمداً يطابقه؛ حساب بأسطر ليرة وحدها رسميُّه مثبت بذاته.
  if (list.some((e) => lineCcy(e, currencyByCurr) !== "SYP")) {
    Object.defineProperty(proof, "history", { value: { lines: list, currencyByCurr, officialNative: Number(officialNative) }, enumerable: false });
    proof.needsBaseline = true;
  }
  return proof;
}

module.exports = {
  ledgerByAccount, invoiceBalanceProof, invoiceBalanceProofNative, verifySypBaseline, effectOf, nativeEffectOf, chrono,
  EFFECT_TOLERANCE_USD, EFFECT_TOLERANCE_SYP, BASELINE_TOLERANCE_SYP,
};
