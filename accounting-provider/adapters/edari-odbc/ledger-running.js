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

module.exports = { ledgerByAccount, invoiceBalanceProof, effectOf, chrono, EFFECT_TOLERANCE_USD };
