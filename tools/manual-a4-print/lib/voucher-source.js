"use strict";
// سندات القبض والدفع من الإداري لأداة A4 اليدوية (طلب المالك 2026-12-10) — قراءة فقط، طباعة يدوية وحدها.
//
// حقيقة مثبتة بقراءة على OZK2026 (2026-12-10، C:\OZK-MIG\a4-tool-20261210\probe): الإداري لا يحفظ «نوع سند»؛ السند
// قيد يومية في File12n بلا فاتورة (BillKind = 0)، رقمه File12n.Num من تسلسل القيود العام نفسه (قيود الفواتير تأخذ
// أرقاماً من التسلسل ذاته، فلا يتكرر رقم بين قيدين في سنة واحدة). RecType وNumKind وSanadRNum صفر في كل الأسطر.
// لذلك يُستنتج النوع من جهة الصندوق، بقاعدة مغلقة لا تخمين فيها:
//   • سند قبض: حساب صندوق/مصرف واحد مدين، وحساب واحد آخر دائن.
//   • سند دفع: حساب صندوق/مصرف واحد دائن، وحساب واحد آخر مدين.
//   • غير ذلك (مناقلة بين صندوقين، صرافة، قيد بلا صندوق، قيد متعدد الحسابات، قيد فاتورة) ⇒ لا يُطبع سنداً.
// والطباعة لا تتم إلا إذا طابق النوع المستنتج النوع الذي اختاره المستخدم، فلا يُطبع سند دفع باسم سند قبض.
//
// الرصيد السابق والجديد: من دفتر الإداري نفسه عند السند (قاعدة invoiceBalanceProof في ledger-running.js): الرصيد الرسمي
// الآن (Tot1 − Tot2، بالدولار، يشمل غير المرحّل كما في ميزان الإداري) ناقص أثر ما بعد السند، ثم ناقص أثر السند نفسه.
// حساب بالليرة (Acur = 2): رصيده بعملته غير مثبت بعد ⇒ «غير متاح» بدل رقم بالدولار قد يُفهم بالليرة.
// الحسابات النقدية (no-balance-parties) بلا أي سطر رصيد.

const { ledger: normalizeLedger } = require("../../../accounting-provider/adapters/edari-odbc/normalize");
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

// بوابات الرأس بالترتيب: قيد فاتورة، منقول من الأمين، بلا تاريخ، سنة أخرى، قبل التحويل. القيد المرفوض ⇒ [النوع، السبب].
function headerGate(own, lines, base, { cutoverAt, fiscalYear }) {
  if (lines.some((l) => l.bill_kind !== 0)) return ["invoice", MSG.invoiceEntry];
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

// لقطة voucher_by_number ⇒ قرار لكل قيد بهذا الرقم (قيد واحد في السنة، لكن الكود لا يفترض ذلك).
// opts: { number, cutoverAt, fiscalYear, mapping, ledgerIncludesUnposted }
function classifyVouchers(snap, { number, cutoverAt = null, fiscalYear = null, mapping = COMMITTED_MAPPING } = {}) {
  for (const k of ["voucher_lines_by_number", "ledger_raw", "accounts_raw"]) {
    if (!Array.isArray(snap && snap[k])) throw new Error(`edari voucher lookup: ${k} missing`);
  }
  const own = snap.voucher_lines_by_number.filter((r) => str(r.Num) === String(number));
  if (!own.length) return [];
  const accounts = new Map(snap.accounts_raw.map((a) => [str(a.Seq), a]));
  const cash = cashCodes(mapping);
  const lines = normalizeLedger({ ledger_raw: own });
  const raws = new Map(own.map((r) => [str(r.Seq), r]));
  const remarksOf = (l) => str((raws.get(l.entry_id) || {}).Remarks) || str((raws.get(l.entry_id) || {}).Exp1);
  const base = {
    number: Number(number),
    date: str(lines[0].date).slice(0, 10),
    isPosted: lines.every((l) => l.posted),
    lineCount: lines.length,
  };
  const refuse = (kind, reason) => [{ ...base, kind, printable: false, blockReason: reason }];
  const gate = headerGate(own, lines, base, { cutoverAt, fiscalYear });
  if (gate) return refuse(gate[0], gate[1]);
  const acc = (l) => accounts.get(str(l.account_id));
  const sides = voucherSides(lines, acc, cash);
  if (sides.reason) return refuse(sides.kind, sides.reason);

  const { kind, boxLines, partyLines } = sides;
  const box = acc(boxLines[0]);
  const party = acc(partyLines[0]);
  return [{
    ...base,
    kind,
    printable: true,
    blockReason: "",
    voucher: {
      kind,
      title: VOUCHER_TYPES[kind],
      number: Number(number),
      date: base.date,
      fiscalYear: base.date.slice(0, 4),
      posted: base.isPosted,
      amount: round6(sumOf(boxLines, (l) => l.amount)),
      currencyIso: sides.currencyIso,
      partyAmount: round6(sumOf(partyLines, (l) => l.amount)),
      partyCurrencyIso: sides.partyCurrencyIso,
      amountUsd: round6(sides.partyUsd),
      box: { seq: str(box.Seq), code: str(box.Num), name: str(box.Name1) },
      party: { seq: str(party.Seq), code: str(party.Num), name: str(party.Name1), currency: accountCurrency(party) },
      remarks: [...new Set(lines.map(remarksOf).filter(Boolean))].join(" — "),
    },
    // للخادم وحده: لا يصل الواجهة.
    proofInput: { partySeq: str(party.Seq), officialBase: Number(party.Tot1 || 0) - Number(party.Tot2 || 0), number: String(number) },
  }];
}

// رصيد الحساب المقابل قبل السند وبعده، بالدولار، من دفتر الإداري (fail closed).
function voucherBalance(snap, item, { noBalance = null, includesUnposted = true } = {}) {
  const v = item.voucher;
  if (noBalance && noBalance.has(v.party.seq)) return { hidden: true };
  if (v.party.currency !== "USD") return { found: false, reason: "party_account_not_usd" };
  const list = ledgerByAccount(snap.ledger_raw, { includesUnposted }).get(v.party.seq) || [];
  if (list.some((e) => !e.date)) return { found: false, reason: "undated_ledger_line" };
  const mine = (e) => e.bill_kind === 0 && str(e.voucher_no) === String(v.number);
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

module.exports = { VOUCHER_TYPES, VOUCHER_ID_RE, MSG, cashCodes, classifyVouchers, voucherBalance, damascusDay };
