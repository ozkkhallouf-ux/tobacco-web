"use strict";
// سندات القبض والدفع من الإداري لأداة A4 اليدوية (طلب المالك 2026-12-10) — قراءة فقط، طباعة يدوية وحدها.
//
// نوع المستند في الإداري يُقرأ من أسطر القيد نفسها (File12n)، لا من الرقم ولا من عدد الأسطر. مثبت بقراءة دفتر الإداري
// كاملاً على OZK2026 في 2026-12-13 (23,900 سطر، C:\OZK-MIG\a4-voucher-fix-20261213):
//   • ForBill = 1: قيد فاتورة. BillSeq رأس في File15n دائماً (22,926 سطراً، كلها برأس).
//   • ForBill = 2: سند من «وحدة السندات» في الإداري. BillKind 1 = سند قبض (البيان الآلي «R.V n»، 58 سطراً)،
//     BillKind 2 = سند دفع («P.V n»، 8 أسطر). BillNum = رقم السند في الوحدة (تسلسل مستقل لكل نوع)، BillSeq بلا رأس
//     فاتورة. رقم القيد File12n.Num من التسلسل العام. السند 11522 = R.V 155 (BillKind 1، ForBill 2).
//   • ForBill = 0 وBillKind = 0: قيد يومية يدوي (908 أسطر). لا يحمل نوعاً، فيُستنتج من جهة الصندوق كما في #492.
// قبل 2026-12-13 كانت الأداة تعدّ كل سطر BillKind ≠ 0 «قيد فاتورة»، فرفضت كل سندات وحدة السندات (30 سنداً منذ 10/12).
//
// القاعدة بعد الإصلاح (مغلقة، بلا تخمين):
//   • سند من وحدة السندات: كل الأسطر ForBill 2 وBillKind واحد (1/2) وBillSeq وBillNum واحدان. نوعه من BillKind،
//     ويجب أن تطابقه جهة الصندوق (قبض = صندوق مدين، دفع = صندوق دائن) وإلا رُفض. مناقلة بين صندوقين ⇒ رفض.
//   • قيد يومية (ForBill 0 وBillKind 0): يُطبع سنداً فقط بشكل صندوق واحد + حساب واحد مقابل (قاعدة #492).
//   • قيد فاتورة (ForBill 1) ⇒ رفض. أي شكل آخر أو مختلط ⇒ رفض.
// والطباعة لا تتم إلا إذا طابق النوع النوع الذي اختاره المستخدم، فلا يُطبع سند دفع باسم سند قبض.
//
// البحث: برقم القيد (File12n.Num) دائماً، وبرقم السند في وحدة السندات (BillNum) للنوع المختار وحده (R.V للقبض، P.V
// للدفع). تكرار الرقم بين قيد وسند قبض وسند دفع ⇒ كل مستند نتيجة مستقلة بمعرّف رقم قيده، لا خلط.
//
// الرصيد السابق والجديد: من دفتر الإداري نفسه عند السند (قاعدة invoiceBalanceProof في ledger-running.js): الرصيد الرسمي
// الآن (Tot1 − Tot2، بالدولار، يشمل غير المرحّل كما في ميزان الإداري) ناقص أثر ما بعد السند، ثم ناقص أثر السند نفسه.
// حساب بالليرة (Acur = 2): رصيده بعملته غير مثبت بعد ⇒ «غير متاح» بدل رقم بالدولار قد يُفهم بالليرة.
// الحسابات النقدية (no-balance-parties) بلا أي سطر رصيد.

const { ledger: normalizeLedger, PARTY_MASTER } = require("../../../accounting-provider/adapters/edari-odbc/normalize");
const { ledgerByAccount, effectOf, EFFECT_TOLERANCE_USD } = require("../../../accounting-provider/adapters/edari-odbc/ledger-running");
const { parseAmeenMigrationTag } = require("../../../accounting-provider/lib/ameen-migration-tag");
const COMMITTED_MAPPING = require("../../../accounting-provider/config/edari-odbc.mapping.json");

const VOUCHER_TYPES = Object.freeze({ receipt: "سند قبض", payment: "سند دفع" });
const VOUCHER_ID_RE = /^edari-voucher:(receipt|payment):([0-9]{1,9})$/;
const CURRENCY_BY_CURR = Object.freeze({ 0: "USD", 2: "SYP" });
const str = (v) => (v == null ? "" : String(v).trim());
const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

const MSG = Object.freeze({
  notFound: "لا يوجد قيد بهذا الرقم في الإداري.",
  invoiceEntry: "هذا الرقم قيد فاتورة في الإداري، وليس سنداً — لا يُطبع من هنا.",
  unknownDoc: "نوع المستند في الإداري غير معروف (أسطر مختلطة أو ناقصة) — لا طباعة.",
  kindMismatch: "نوع السند في الإداري يخالف جهة الصندوق في أسطره — لا طباعة.",
  migrated: "سند تاريخي منقول من الأمين — المستندات المنقولة لا تُطبع ولا تُرسل (قاعدة المالك).",
  noCutover: "لم يُحدَّد وقت التحويل إلى الإداري — لا طباعة.",
  beforeCutover: "سند قبل وقت التحويل إلى الإداري — لا يُطبع من الإداري.",
  unknownCreated: "وقت إدخال السند في الإداري غير معروف — لا طباعة.",
  undated: "السند بلا تاريخ في الإداري — لا طباعة.",
  otherYear: "السند ليس من السنة المحاسبية المفتوحة في الأداة — لا طباعة.",
  noBox: "قيد يومية بلا صندوق — ليس سند قبض ولا دفع.",
  transfer: "مناقلة أو صرافة بين صندوقين — ليست سند قبض ولا دفع.",
  multi: "سند بأكثر من حساب مقابل — غير مدعوم في هذه النسخة، لا طباعة.",
  noParty: "السند بلا حساب مقابل — لا طباعة.",
  mixedCurrency: "أسطر السند بعملات مختلفة على الجهة نفسها — لا طباعة.",
  unbalanced: "طرفا السند لا يتساويان بالدولار في دفتر الإداري — لا طباعة.",
  unknownAccount: "حساب في السند غير موجود في دليل الحسابات — لا طباعة.",
  unknownCurrency: "عملة السند غير معروفة — لا طباعة.",
  wrongType: (actual, wanted) => `هذا ${VOUCHER_TYPES[actual]} وليس ${VOUCHER_TYPES[wanted]} — اختر النوع الصحيح.`,
});

// حسابات الصناديق والمصارف: صناديق الحركة اليومية المعتمدة (cashboxGroups) + الصندوق العام والمصرف (ignoredCashCodes).
function cashCodes(mapping) {
  const dm = (mapping && mapping.dailyMovement) || {};
  const codes = new Set();
  for (const g of dm.cashboxGroups || []) for (const c of g.codes || []) codes.add(str(c));
  for (const c of dm.ignoredCashCodes || []) codes.add(str(c));
  if (!codes.size) throw new Error("voucher: cash box codes are not mapped");
  return codes;
}

function damascusDay(iso) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? new Date(t + 3 * 3600 * 1000).toISOString().slice(0, 10) : null;
}

const isMigrationRow = (r) => /^\s*AMN-/i.test(str(r.Remarks)) || /^\s*AMN-/i.test(str(r.Exp1))
  || Boolean(parseAmeenMigrationTag(r.Remarks) || parseAmeenMigrationTag(r.Exp1));

// نوع المستند الحقيقي في الإداري من أسطر قيد واحد (رقم قيد واحد). ForBill الغائب = 0 (لقطات قديمة بلا العمود).
const UNIT_KIND = Object.freeze({ 1: "receipt", 2: "payment" });
const forBillOf = (r) => (r.ForBill == null || r.ForBill === "" ? 0 : Number(r.ForBill));
function docShape(own) {
  const fb = new Set(own.map(forBillOf));
  const bk = new Set(own.map((r) => Number(r.BillKind || 0)));
  if (fb.size === 1 && fb.has(2)) {
    const seqs = new Set(own.map((r) => str(r.BillSeq)));
    const nums = new Set(own.map((r) => str(r.BillNum)));
    const kind = bk.size === 1 ? UNIT_KIND[[...bk][0]] : null;
    const voucherNo = [...nums][0];
    if (!kind || seqs.size !== 1 || nums.size !== 1 || !/^[0-9]{1,9}$/.test(voucherNo) || voucherNo === "0" || ![...seqs][0] || [...seqs][0] === "0") {
      return { source: "unknown" };
    }
    return { source: "voucher_unit", declared: kind, voucherNo: Number(voucherNo) };
  }
  if (fb.size === 1 && fb.has(0) && bk.size === 1 && bk.has(0)) return { source: "journal" };
  if ([...fb].every((x) => x === 1) || (fb.has(0) && bk.size === 1 && !bk.has(0) && !fb.has(2))) return { source: "invoice" };
  return { source: "unknown" };
}

// بوابات الرأس بالترتيب: نوع المستند، منقول من الأمين، بلا تاريخ، سنة أخرى، قبل التحويل. القيد المرفوض ⇒ [النوع، السبب].
function headerGate(own, lines, base, { cutoverAt, fiscalYear, shape }) {
  if (shape.source === "invoice") return ["invoice", MSG.invoiceEntry];
  if (shape.source === "unknown") return ["unknown", MSG.unknownDoc];
  // وسم النقل: بيان يبدأ بـ«AMN-» (سندات الأمين المعاد إدخالها ليلة التحويل) أو وسم «أمين <النوع> <رقم>».
  if (own.some(isMigrationRow)) return ["migrated", MSG.migrated];
  if (lines.some((l) => !l.date)) return ["undated", MSG.undated];
  if (fiscalYear && lines.some((l) => str(l.date).slice(0, 4) !== String(fiscalYear))) return ["other_year", MSG.otherYear];
  if (!cutoverAt) return ["no_cutover", MSG.noCutover];
  const created = lines.map((l) => Date.parse(l.created_at || ""));
  if (created.some((t) => !Number.isFinite(t))) return ["unknown_created", MSG.unknownCreated];
  if (Math.min(...created) < Date.parse(cutoverAt) || base.date < damascusDay(cutoverAt)) return ["before_cutover", MSG.beforeCutover];
  return null;
}

// جهتا القيد: الصندوق والطرف المقابل. صندوق مدين = قبض، دائن = دفع. أي شكل آخر ⇒ { kind, reason } مرفوض.
function voucherSides(lines, acc, cash) {
  if (lines.some((l) => !acc(l))) return { kind: "unknown_account", reason: MSG.unknownAccount };
  const isCash = (l) => cash.has(str(acc(l).Num));
  const boxLines = lines.filter(isCash);
  const partyLines = lines.filter((l) => !isCash(l));
  if (!boxLines.length) return { kind: "journal", reason: MSG.noBox };
  const boxDirs = new Set(boxLines.map((l) => l.debit));
  if (new Set(boxLines.map((l) => str(l.account_id))).size > 1 || boxDirs.size > 1) return { kind: "transfer", reason: MSG.transfer };
  const kind = boxDirs.has(true) ? "receipt" : "payment";
  if (!partyLines.length) return { kind, reason: MSG.noParty };
  const oneParty = new Set(partyLines.map((l) => str(l.account_id))).size === 1;
  if (!oneParty || partyLines.some((l) => l.debit === boxLines[0].debit)) return { kind, reason: MSG.multi };
  const boxCurr = new Set(boxLines.map((l) => str(l.currency)));
  const partyCurr = new Set(partyLines.map((l) => str(l.currency)));
  if (boxCurr.size > 1 || partyCurr.size > 1) return { kind, reason: MSG.mixedCurrency };
  const currencyIso = CURRENCY_BY_CURR[[...boxCurr][0]];
  const partyCurrencyIso = CURRENCY_BY_CURR[[...partyCurr][0]];
  if (!currencyIso || !partyCurrencyIso) return { kind, reason: MSG.unknownCurrency };
  const boxUsd = sumOf(boxLines, (l) => l.amount_usd);
  const partyUsd = sumOf(partyLines, (l) => l.amount_usd);
  if (Math.abs(boxUsd - partyUsd) > EFFECT_TOLERANCE_USD) return { kind, reason: MSG.unbalanced };
  return { kind, boxLines, partyLines, currencyIso, partyCurrencyIso, partyUsd };
}

const sumOf = (list, f) => list.reduce((a, l) => a + Number(f(l)), 0);
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const accountCurrency = (a) => {
  const c = Number(a.Acur);
  if (c === 2) return "SYP";
  return c === 0 ? "USD" : null;
};

// لقطة voucher_by_number ⇒ قرار لكل مستند مطابق، مستند لكل رقم قيد:
//   • القيد الذي رقمه number (File12n.Num، رقم واحد في السنة، لكن الكود لا يفترض ذلك).
//   • و(مع type) سند وحدة السندات من النوع المختار الذي رقمه في الوحدة number (R.V/P.V)، إن كان قيده رقماً آخر.
// opts: { number, type, cutoverAt, fiscalYear, mapping }. بلا type ⇒ رقم القيد وحده (عامل الأرشفة).
function classifyVouchers(snap, { number, type = null, cutoverAt = null, fiscalYear = null, mapping = COMMITTED_MAPPING } = {}) {
  for (const k of ["voucher_lines_by_number", "ledger_raw", "accounts_raw"]) {
    if (!Array.isArray(snap && snap[k])) throw new Error(`edari voucher lookup: ${k} missing`);
  }
  if (type != null && !VOUCHER_TYPES[type]) throw new Error("edari voucher lookup: unknown voucher type");
  const wantedKind = type ? Number(Object.keys(UNIT_KIND).find((k) => UNIT_KIND[k] === type)) : null;
  const byEntry = new Map();
  for (const r of snap.voucher_lines_by_number) {
    const num = str(r.Num);
    const byOwnNumber = num === String(number);
    const byUnitNumber = wantedKind != null && forBillOf(r) === 2 && Number(r.BillKind || 0) === wantedKind && str(r.BillNum) === String(number);
    if (!byOwnNumber && !byUnitNumber) continue;
    if (!byEntry.has(num)) byEntry.set(num, []);
    byEntry.get(num).push(r);
  }
  // لكل رقم قيد كل أسطره (لا أسطر النوع المطابق وحدها): سند صالح لا يُبنى من نصف قيد.
  for (const num of byEntry.keys()) byEntry.set(num, snap.voucher_lines_by_number.filter((r) => str(r.Num) === num));
  const ctx = { accounts: new Map(snap.accounts_raw.map((a) => [str(a.Seq), a])), cash: cashCodes(mapping), cutoverAt, fiscalYear };
  return [...byEntry.entries()]
    .sort((x, y) => (x[0] === String(number) ? -1 : y[0] === String(number) ? 1 : Number(x[0]) - Number(y[0])))
    .map(([num, own]) => classifyEntry(num, own, ctx));
}

// نوع الحساب المقابل من سلسلة آبائه في دليل الإداري (82/83 زبائن، 31 موردون — PARTY_MASTER نفسه في المحوّل)، أو null.
// يقرّر قاعدة «بلا كسور» في قالب السند (زبون بالدولار وحده؛ الموردون والمصاريف لا تُمسّ).
function partyKindOf(accounts, seq) {
  let cur = str((accounts.get(str(seq)) || {}).Master);
  for (let i = 0; i < 32 && cur && cur !== "0"; i++) {
    if (PARTY_MASTER[cur]) return PARTY_MASTER[cur];
    cur = str((accounts.get(cur) || {}).Master);
  }
  return null;
}

// اسم الحساب المقابل (غير الصندوق) لعرضه حتى مع الرفض: الزبون أو الحساب الذي يخصّه القيد، بلا تخمين.
function partyLabel(own, { accounts, cash }) {
  const names = [...new Set(own.map((r) => accounts.get(str(r.Acc))).filter((a) => a && !cash.has(str(a.Num))).map((a) => str(a.Name1)).filter(Boolean))];
  return names.length > 2 ? `${names.slice(0, 2).join("، ")} …` : names.join("، ");
}

function classifyEntry(num, own, ctx) {
  const { accounts, cash, cutoverAt, fiscalYear } = ctx;
  const shape = docShape(own);
  const lines = normalizeLedger({ ledger_raw: own });
  const raws = new Map(own.map((r) => [str(r.Seq), r]));
  // البيان: سند وحدة السندات ⇒ ما كتبه المستخدم (Exp1) وحده؛ بيان الإداري الآلي («R.V 155») هو رقم السند المطبوع رقماً
  // رئيسياً فلا يُكرَّر. قيد اليومية ⇒ كما كان منذ #492 (Remarks وإلا Exp1)، فلا يتغيّر نص أي سند يومية سبق طبعه أو أرشفته.
  const remarksOf = (l) => {
    const r = raws.get(l.entry_id) || {};
    if (shape.source === "voucher_unit") return [str(r.Exp1)].filter(Boolean);
    return [str(r.Remarks) || str(r.Exp1)].filter(Boolean);
  };
  const amountOf = (list) => round6(sumOf(list, (l) => l.amount));
  const base = {
    number: Number(num),
    entryNumber: Number(num),
    voucherNo: shape.source === "voucher_unit" ? shape.voucherNo : null,
    source: shape.source,
    declaredKind: shape.declared || null,
    date: str(lines[0].date).slice(0, 10),
    isPosted: lines.every((l) => l.posted),
    lineCount: lines.length,
    partyName: partyLabel(own, ctx),
  };
  const refuse = (kind, reason) => ({ ...base, kind, printable: false, blockReason: reason });
  const gate = headerGate(own, lines, base, { cutoverAt, fiscalYear, shape });
  if (gate) return refuse(shape.declared && gate[0] !== "invoice" ? shape.declared : gate[0], gate[1]);
  const acc = (l) => accounts.get(str(l.account_id));
  const sides = voucherSides(lines, acc, cash);
  if (sides.reason) return refuse(shape.declared || sides.kind, sides.reason);
  if (shape.declared && shape.declared !== sides.kind) return refuse(shape.declared, MSG.kindMismatch);

  const { kind, boxLines, partyLines } = sides;
  const box = acc(boxLines[0]);
  const party = acc(partyLines[0]);
  return {
    ...base,
    kind,
    printable: true,
    blockReason: "",
    amount: amountOf(boxLines),
    currencyIso: sides.currencyIso,
    voucher: {
      kind,
      title: VOUCHER_TYPES[kind],
      number: Number(num),
      voucherNo: base.voucherNo,
      source: shape.source,
      date: base.date,
      fiscalYear: base.date.slice(0, 4),
      posted: base.isPosted,
      amount: amountOf(boxLines),
      currencyIso: sides.currencyIso,
      partyAmount: amountOf(partyLines),
      partyCurrencyIso: sides.partyCurrencyIso,
      amountUsd: round6(sides.partyUsd),
      box: { seq: str(box.Seq), code: str(box.Num), name: str(box.Name1) },
      party: { seq: str(party.Seq), code: str(party.Num), name: str(party.Name1), currency: accountCurrency(party), kind: partyKindOf(accounts, party.Seq) },
      remarks: [...new Set(lines.flatMap(remarksOf))].join(" — "),
    },
    // للخادم وحده: لا يصل الواجهة. entryIds = أسطر القيد نفسها (File12n.Seq) لإثبات الرصيد بلا مطابقة بالرقم.
    proofInput: { partySeq: str(party.Seq), officialBase: Number(party.Tot1 || 0) - Number(party.Tot2 || 0), number: String(num), entryIds: own.map((r) => str(r.Seq)) },
  };
}

// رصيد الحساب المقابل قبل السند وبعده، بالدولار، من دفتر الإداري (fail closed).
function voucherBalance(snap, item, { noBalance = null, includesUnposted = true } = {}) {
  const v = item.voucher;
  if (noBalance && noBalance.has(v.party.seq)) return { hidden: true };
  if (v.party.currency !== "USD") return { found: false, reason: "party_account_not_usd" };
  const list = ledgerByAccount(snap.ledger_raw, { includesUnposted }).get(v.party.seq) || [];
  if (list.some((e) => !e.date)) return { found: false, reason: "undated_ledger_line" };
  // أسطر القيد نفسها (File12n.Seq) — تشمل سند وحدة السندات (BillKind 1/2) وقيد اليومية (BillKind 0) بلا خلط مع غيرهما.
  const ids = new Set(((item.proofInput && item.proofInput.entryIds) || []).map(str));
  if (!ids.size) return { found: false, reason: "voucher_not_in_ledger" };
  const mine = (e) => ids.has(str(e.entry_id)) && str(e.voucher_no) === String(v.number);
  const first = list.findIndex(mine);
  if (first < 0) return { found: false, reason: "voucher_not_in_ledger" };
  let last = first;
  for (let i = first; i < list.length; i++) if (mine(list[i])) last = i;
  const block = list.slice(first, last + 1);
  if (block.some((e) => !mine(e))) return { found: false, reason: "interleaved_ledger_lines" };
  const ownSum = block.reduce((a, e) => a + effectOf(e), 0);
  // أثر السند على الحساب المقابل: قبض ⇒ دائن (ينقص الرصيد المدين)، دفع ⇒ مدين.
  const expected = (v.kind === "receipt" ? -1 : 1) * v.amountUsd;
  if (Math.abs(ownSum - expected) > EFFECT_TOLERANCE_USD) return { found: false, reason: "ledger_effect_mismatch" };
  const after = list.slice(last + 1).reduce((a, e) => a + effectOf(e), 0);
  const current = Number(item.proofInput.officialBase) - after;
  return { found: true, previous: r2(current - ownSum), current: r2(current), effect: r2(ownSum), currencyIso: "USD" };
}

module.exports = { VOUCHER_TYPES, VOUCHER_ID_RE, MSG, cashCodes, classifyVouchers, voucherBalance, damascusDay, docShape };
