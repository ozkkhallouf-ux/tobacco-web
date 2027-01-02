// أداة A4 — سندات القبض والدفع من الإداري، وتوجيه الطابعات، وحالة الكاشير (طلب المالك 2026-12-10).
// بيانات وهمية فقط: بلا ODBC وبلا طابعة. أرقام الحسابات بنمط دليل الإداري (الصناديق 132/134 من cashboxGroups).
import "../../../accounting-provider/__tests__/helpers/as-of-2026.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = require(path.join(dir, "server.js"));
const edariLib = require(path.join(dir, "lib", "edari-source.js"));
const vs = require(path.join(dir, "lib", "voucher-source.js"));
const { buildVoucherHtml } = require(path.join(dir, "lib", "voucher-html.js"));
const { integerWords, amountInWords } = require(path.join(dir, "lib", "arabic-words.js"));
const { a4PrinterRefusal } = require(path.join(dir, "lib", "printer-route.js"));
const { readCashierStatus } = require(path.join(dir, "lib", "cashier-status.js"));
const { createPrintGuard } = require(path.join(dir, "lib", "print-guard.js"));
const { createPrintLog } = require(path.join(dir, "lib", "print-log.js"));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ozk-voucher-"));
const visible = (html) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const CUTOVER = "2026-12-10T09:00:37Z"; // 12:00:37 دمشق
const SYP = 1 / 15500;

// دليل حسابات: صندوقان (132 دولار، 134 ليرة)، زبون دولار، مورد دولار، زبون ليرة، حساب نقدي، مصروف.
const ACCOUNTS = [
  { Seq: 20, Num: "132", Name1: "صندوق عمر $", Acur: 0, Tot1: 0, Tot2: 0 },
  { Seq: 90, Num: "134", Name1: "صندوق مبيعات المركز ل.س", Acur: 2, Tot1: 0, Tot2: 0 },
  { Seq: 88, Num: "136", Name1: "صندوق مبيعات المركز $", Acur: 0, Tot1: 0, Tot2: 0 },
  { Seq: 216, Num: "55101539", Name1: "زبون مدين تجريبي", Acur: 0, Tot1: 9695, Tot2: 4650 },
  { Seq: 419, Num: "2211064", Name1: "مورد دائن تجريبي", Acur: 0, Tot1: 67090, Tot2: 100000 },
  { Seq: 199, Num: "55101520", Name1: "زبون يدفع بالليرة", Acur: 0, Tot1: 1000, Tot2: 514 },
  { Seq: 300, Num: "1212099", Name1: "زبون حسابه بالليرة", Acur: 2, Tot1: 50, Tot2: 0 },
  { Seq: 86, Num: "1212014", Name1: "بسطة", Acur: 0, Tot1: 0, Tot2: 0 },
  { Seq: 394, Num: "4124", Name1: "مصاريف سيارة", Acur: 0, Tot1: 0, Tot2: 0 },
  { Seq: 271, Num: "221003", Name1: "مورد وحدة السندات", Acur: 0, Tot1: 5610, Tot2: 0 },
];

let seq = 1000;
const UNIT = (billKind, billSeq, billNum) => ({ ForBill: 2, BillKind: billKind, BillSeq: billSeq, BillNum: billNum });
const L = (o) => ({ Seq: ++seq, Num: 0, Date: "2026-12-10T00:00:00+03:00", Acc: 0, Two: 0, Dept: false, Am: 0, Equal: 1, Curr: 0, BillKind: 0, BillSeq: 0, BillNum: 0, Exp1: "", Remarks: "", UnPosted: false, DtCreated: "2026-12-10T15:42:00+03:00", DtModified: null, ...o });
const pair = (num, box, party, receipt, am, { curr = 0, equal = 1, partyAm = am, partyCurr = 0, partyEqual = 1, ...o } = {}) => [
  L({ Num: num, Acc: box, Two: party, Dept: receipt, Am: am, Curr: curr, Equal: equal, ...o }),
  L({ Num: num, Acc: party, Two: box, Dept: !receipt, Am: partyAm, Curr: partyCurr, Equal: partyEqual, ...o }),
];

function ledger() {
  seq = 1000;
  return [
    // تاريخ سابق للزبون 216: فاتورة 9695 (قيد فاتورة BillKind 4) ثم سند القبض 11360 ثم لا شيء.
    L({ Num: 900, Date: "2026-12-01T00:00:00+03:00", Acc: 216, Dept: true, Am: 9695, BillKind: 4, BillSeq: 77, BillNum: 3001, DtCreated: "2026-12-01T10:00:00+03:00" }),
    ...pair(11360, 20, 216, true, 4650, { Remarks: "حوالة علي الراوي" }),
    // المورد 419: رصيد افتتاحي دائن، ثم سند دفع 11361 بالدولار.
    ...pair(11361, 20, 419, false, 50000, { Remarks: "حوالة تسليم باليد" }),
    ...pair(11364, 20, 419, false, 17090),
    // قبض بالليرة في صندوق الليرة، والحساب المقابل بالدولار (514 $ = 7,965,000 ل.س).
    ...pair(11375, 90, 199, true, 7965000, { curr: 2, equal: 514 / 7965000, partyAm: 514, Remarks: "بيد خليل" }),
    // دفع بالليرة من صندوق الليرة لمورد بالدولار.
    ...pair(11390, 90, 419, false, 1550000, { curr: 2, equal: SYP, partyAm: 100 }),
    // قبض من حساب بالليرة: الرصيد بعملته غير مثبت ⇒ «غير متاح».
    ...pair(11391, 90, 300, true, 155000, { curr: 2, equal: SYP, partyAm: 155000, partyCurr: 2, partyEqual: SYP }),
    // حساب نقدي (no-balance) ⇒ بلا سطر رصيد.
    ...pair(11392, 20, 86, true, 25),
    // صرافة بين صندوقين ⇒ ليست سنداً.
    ...pair(11358, 90, 88, false, 15500, { curr: 2, equal: SYP, partyAm: 1 }),
    // قيد بلا صندوق.
    ...pair(11344, 394, 216, true, 10),
    // قيد فاتورة بالرقم نفسه لسند محتمل.
    L({ Num: 11377, Acc: 216, Dept: true, Am: 5, BillKind: 4, BillSeq: 88, BillNum: 7230 }),
    // منقول من الأمين (AMN-CE) وقبل التحويل.
    ...pair(11310, 20, 216, true, 3, { Remarks: "AMN-CE-8410", Date: "2026-12-09T00:00:00+03:00", DtCreated: "2026-12-09T19:00:00+03:00" }),
    // قبل وقت التحويل بلا وسم.
    ...pair(11337, 20, 216, true, 3, { DtCreated: "2026-12-10T11:00:00+03:00" }),
    // سنة أخرى.
    ...pair(11393, 20, 216, true, 3, { Date: "2027-01-02T00:00:00+03:00", DtCreated: "2027-01-02T10:00:00+03:00" }),
    // سند بحسابين مقابلين.
    L({ Num: 11394, Acc: 20, Dept: true, Am: 30 }), L({ Num: 11394, Acc: 216, Dept: false, Am: 10 }), L({ Num: 11394, Acc: 199, Dept: false, Am: 20 }),
    // ─── «وحدة السندات» في الإداري (ForBill 2): بشكل السند 11522 الحقيقي (R.V 155، BillKind 1، BillSeq بلا رأس) ───
    ...pair(11522, 20, 216, true, 150, { ...UNIT(1, 32, 155), Exp1: "دفعة ", Remarks: "R.V 155", Date: "2026-12-13T00:00:00+03:00", DtCreated: "2026-12-13T19:20:40+03:00" }),
    // قيد فاتورة رقم قيده 155 (ForBill 1، رأس في File15n): الرقم نفسه لمستند من نوع آخر.
    L({ Num: 155, Acc: 394, Dept: true, Am: 7, ForBill: 1, BillKind: 4, BillSeq: 13, BillNum: 13 }),
    // سند دفع من الوحدة (P.V 4) ثم سند دفع رقمه في الوحدة 155 أيضاً.
    ...pair(11445, 88, 271, false, 5600, { ...UNIT(2, 25, 4), Exp1: "بيد مختار تسكير حساب", Remarks: "P.V 4", Date: "2026-12-12T00:00:00+03:00", DtCreated: "2026-12-12T20:00:00+03:00" }),
    ...pair(11530, 20, 271, false, 10, { ...UNIT(2, 40, 155), Remarks: "P.V 155", Date: "2026-12-13T00:00:00+03:00", DtCreated: "2026-12-13T20:00:00+03:00" }),
    // R.V بين صندوقين (مناقلة) ⇒ لا يُطبع، ونوعه قبض.
    ...pair(11531, 20, 88, true, 40, { ...UNIT(1, 41, 157), Remarks: "R.V 157" }),
    // R.V والصندوق دائن (يخالف نوعه) ⇒ رفض.
    ...pair(11540, 20, 394, false, 12, { ...UNIT(1, 42, 160), Remarks: "R.V 160" }),
    // أسطر وحدة سندات غير متسقة (رقمان مختلفان في الوحدة) ⇒ نوع غير معروف.
    L({ Num: 11541, Acc: 20, Two: 216, Dept: true, Am: 5, ...UNIT(1, 43, 161) }), L({ Num: 11541, Acc: 216, Two: 20, Dept: false, Am: 5, ...UNIT(1, 43, 162) }),
    // قيد فاتورة (ForBill 1) بشكل صندوق + طرف ⇒ يبقى قيد فاتورة.
    ...pair(11542, 20, 216, true, 9, { ForBill: 1, BillKind: 4, BillSeq: 501, BillNum: 7300 }),
  ];
}
// الرصيد الرسمي للمورد 419 يجب أن يطابق أثر الدفعات: أُعدّ في ACCOUNTS (67090 − 100000 = −32910) ويشمل 11390 أيضاً.
ACCOUNTS.find((a) => a.Seq === 419).Tot1 = 67090 + 100;
ACCOUNTS.find((a) => a.Seq === 199).Tot2 = 514; // 1000 − 514 = 486 بعد القبض
ACCOUNTS.find((a) => a.Seq === 216).Tot2 = 4650 + 150 + 5 + 9; // سند الوحدة 11522 (R.V 155) و11541 وقيد الفاتورة 11542 بعد 11360

function snapFor(number) {
  const all = ledger();
  // كاستعلام voucher_lines_by_number.sql: رقم القيد أو رقم السند في وحدة السندات (ForBill 2).
  const hit = (r) => String(r.Num) === String(number) || (Number(r.ForBill) === 2 && String(r.BillNum) === String(number));
  return { voucher_lines_by_number: all.filter(hit), ledger_raw: all, accounts_raw: ACCOUNTS };
}
const classify = (n, o = {}) => vs.classifyVouchers(snapFor(n), { number: n, cutoverAt: CUTOVER, fiscalYear: 2026, ...o });

test("التصنيف: قبض/دفع من جهة الصندوق، والنوع والمبالغ بعملتها كما في دفتر الإداري", () => {
  const [r] = classify(11360);
  assert.equal(r.kind, "receipt"); assert.equal(r.printable, true);
  assert.deepEqual([r.voucher.amount, r.voucher.currencyIso, r.voucher.party.code, r.voucher.box.code], [4650, "USD", "55101539", "132"]);
  const [p] = classify(11361);
  assert.equal(p.kind, "payment"); assert.equal(p.voucher.amount, 50000);
  const [s] = classify(11375);
  assert.equal(s.kind, "receipt");
  assert.deepEqual([s.voucher.amount, s.voucher.currencyIso, s.voucher.partyAmount, s.voucher.partyCurrencyIso], [7965000, "SYP", 514, "USD"]);
  const [sp] = classify(11390);
  assert.deepEqual([sp.kind, sp.voucher.amount, sp.voucher.currencyIso, sp.voucher.amountUsd], ["payment", 1550000, "SYP", 100]);
});

test("ما ليس سنداً لا يُطبع: صرافة، قيد بلا صندوق، قيد فاتورة، متعدد الحسابات، منقول، قبل التحويل، سنة أخرى، غير موجود", () => {
  const why = (n, o) => classify(n, o)[0];
  assert.match(why(11358).blockReason, /مناقلة أو صرافة/);
  assert.match(why(11344).blockReason, /بلا صندوق/);
  assert.match(why(11377).blockReason, /قيد فاتورة/);
  assert.match(why(11394).blockReason, /أكثر من حساب مقابل/);
  assert.match(why(11310).blockReason, /منقول من الأمين/);
  assert.match(why(11337).blockReason, /قبل وقت التحويل/);
  assert.match(why(11393, { fiscalYear: 2026 }).blockReason, /السنة المحاسبية/);
  assert.match(why(11360, { cutoverAt: null }).blockReason, /لم يُحدَّد وقت التحويل/);
  assert.deepEqual(classify(99999), []);
  for (const n of [11358, 11344, 11377, 11394, 11310, 11337]) assert.equal(why(n).printable, false, String(n));
});

test("الرصيد السابق والجديد من دفتر الإداري عند السند: مدين ودائن، وحساب ليرة ⇒ غير متاح، ونقدي ⇒ بلا رصيد", () => {
  const bal = (n, o) => { const s = snapFor(n); const [it] = vs.classifyVouchers(s, { number: n, cutoverAt: CUTOVER, fiscalYear: 2026 }); return vs.voucherBalance(s, it, o); };
  // زبون مدين: الرصيد الرسمي الآن 5045، وبعد السند قيود أخرى على الحساب صافيها −21 (11344، 11377، 11337، 11394، 11393)
  // ⇒ الرصيد عند السند 5066، وقبله 9716 — لا رصيد «الآن».
  assert.deepEqual(bal(11360), { found: true, previous: 9716, current: 5066, effect: -4650, currencyIso: "USD" });
  // مورد دائن: الرصيد الرسمي الآن −32810 (بعد 11361 و11364 و11390). عند 11361: قبله −100000 بعد = −50000.
  const p = bal(11361);
  assert.deepEqual([p.found, p.previous, p.current], [true, -100000, -50000]);
  const p2 = bal(11390);
  assert.deepEqual([p2.found, p2.previous, p2.current], [true, -32910, -32810]);
  // 11394 (بعده) دائن 20 على الحساب نفسه: الرصيد عند 11375 = 486 + 20 = 506، وقبله 1020 — لا رصيد «الآن».
  assert.deepEqual(bal(11375), { found: true, previous: 1020, current: 506, effect: -514, currencyIso: "USD" });
  assert.deepEqual(bal(11391), { found: false, reason: "party_account_not_usd" });
  assert.deepEqual(bal(11392, { noBalance: new Set(["86"]) }), { hidden: true });
});

test("التفقيط: العدد والعملة والكسر بصيغة «فقط ... لا غير»", () => {
  assert.equal(integerWords(4650), "أربعة آلاف وستمئة وخمسون");
  assert.equal(integerWords(17090), "سبعة عشر ألفاً وتسعون");
  assert.equal(integerWords(7965000), "سبعة ملايين وتسعمئة وخمسة وستون ألفاً");
  assert.equal(integerWords(2000000), "مليونان");
  assert.equal(integerWords(200), "مئتان");
  assert.equal(amountInWords(514, "USD"), "فقط خمسمئة وأربعة عشر دولار أمريكي لا غير");
  assert.equal(amountInWords(18.28, "USD"), "فقط ثمانية عشر دولار أمريكي وثمانية وعشرون سنت لا غير");
  assert.equal(amountInWords(1550000, "SYP"), "فقط مليون وخمسمئة وخمسون ألفاً ليرة سورية لا غير");
  assert.equal(amountInWords(0.42, "USD"), "فقط اثنان وأربعون سنت لا غير");
  assert.throws(() => amountInWords(-1, "USD"));
  assert.throws(() => amountInWords(5, "EUR"));
});

test("قالب السند: العنوان والرقم والتاريخ والحساب والمبلغ وكتابته والبيان والرصيدان والتوقيعات، بلا رصيد للنقدي", () => {
  const s = snapFor(11375); const [it] = vs.classifyVouchers(s, { number: 11375, cutoverAt: CUTOVER, fiscalYear: 2026 });
  const t = visible(buildVoucherHtml(it.voucher, vs.voucherBalance(s, it)));
  for (const re of [/سند قبض/, /رقم السند 11375/, /التاريخ 2026-12-10/, /السنة المحاسبية 2026/, /رقم السجل التجاري: 0310109105/,
    /استلمنا من السيد \/ السادة زبون يدفع بالليرة \(55101520\)/, /المبلغ 7,965,000.00 ل\.س/,
    /فقط سبعة ملايين وتسعمئة وخمسة وستون ألفاً ليرة سورية لا غير/, /يعادل على الحساب \$ 514\.00/, /إلى الصندوق صندوق مبيعات المركز ل\.س \(134\)/,
    /البيان بيد خليل/, /\$ 1,020\.00 عليه \(مدين\) \$ 514\.00 \$ 506\.00 عليه \(مدين\)/, /توقيع الدافع/, /اعتماد الإدارة/]) assert.match(t, re);
  const sp = snapFor(11361); const [pay] = vs.classifyVouchers(sp, { number: 11361, cutoverAt: CUTOVER, fiscalYear: 2026 });
  const tp = visible(buildVoucherHtml(pay.voucher, vs.voucherBalance(sp, pay)));
  assert.match(tp, /سند دفع .* دفعنا إلى السيد \/ السادة مورد دائن تجريبي/);
  assert.match(tp, /\$ 100,000\.00 له \(دائن\) \$ 50,000\.00 \$ 50,000\.00 له \(دائن\)/);
  assert.match(tp, /توقيع المستلم/);
  assert.doesNotMatch(tp, /يعادل على الحساب/, "عملة واحدة ⇒ بلا سطر معادل");
  const sn = snapFor(11392); const [cash] = vs.classifyVouchers(sn, { number: 11392, cutoverAt: CUTOVER, fiscalYear: 2026 });
  assert.doesNotMatch(visible(buildVoucherHtml(cash.voucher, { hidden: true })), /الرصيد/);
  assert.match(visible(buildVoucherHtml(cash.voucher, { found: false })), /غير متاح .* غير متاح/);
  // قيد اليومية بلا رقم وحدة: رقم القيد وحده كما كان، بلا سطر «رقم القيد المحاسبي».
  assert.doesNotMatch(t, /رقم القيد المحاسبي/);
  // سند دفع الوحدة P.V 4: البادئة من نوعه (تسلسل الدفع مستقل عن القبض)، ورقم القيد ثانوي.
  const su = snapFor(11445); const [pv] = vs.classifyVouchers(su, { number: 11445, type: "payment", cutoverAt: CUTOVER, fiscalYear: 2026 });
  const tu = visible(buildVoucherHtml(pv.voucher, vs.voucherBalance(su, pv)));
  assert.match(tu, /سند دفع رقم السند P\.V 4 رقم القيد المحاسبي 11445/);
  assert.match(tu, /البيان بيد مختار تسكير حساب /);
  assert.doesNotMatch(tu, /R\.V/);
});

// ─── «وحدة السندات» في الإداري (السبب الجذري 2026-12-13: السند 11522 = R.V 155 رُفض «قيد فاتورة») ───
test("وحدة السندات: R.V (BillKind 1) سند قبض وP.V (BillKind 2) سند دفع بنوعهما الحقيقي، لا «قيد فاتورة»", () => {
  const [r] = classify(11522, { type: "receipt" });
  assert.equal(r.printable, true, r.blockReason);
  assert.deepEqual([r.kind, r.source, r.entryNumber, r.voucherNo, r.voucher.number, r.voucher.amount, r.voucher.currencyIso], ["receipt", "voucher_unit", 11522, 155, 11522, 150, "USD"]);
  assert.equal(r.voucher.party.name, "زبون مدين تجريبي");
  assert.equal(r.voucher.remarks, "دفعة", "بيان المستخدم وحده؛ R.V 155 رقم السند الرئيسي لا يُكرَّر في البيان");
  const [p] = classify(11445, { type: "payment" });
  assert.deepEqual([p.printable, p.kind, p.voucherNo, p.voucher.amount, p.voucher.party.code], [true, "payment", 4, 5600, "221003"]);
  // بلا type (عامل الأرشفة): رقم القيد وحده، والحكم نفسه.
  assert.equal(classify(11522)[0].kind, "receipt");
  assert.equal(vs.docShape([{ ForBill: 2, BillKind: 1, BillSeq: 32, BillNum: 155 }]).source, "voucher_unit");
  assert.equal(vs.docShape([{ ForBill: 1, BillKind: 4, BillSeq: 32, BillNum: 155 }]).source, "invoice");
  assert.equal(vs.docShape([{ ForBill: 0, BillKind: 0 }]).source, "journal");
  assert.equal(vs.docShape([{ ForBill: 2, BillKind: 4, BillSeq: 1, BillNum: 1 }]).source, "unknown", "BillKind غير 1/2 في الوحدة ⇒ غير معروف");
  assert.equal(vs.docShape([{ ForBill: 2, BillKind: 1, BillSeq: 0, BillNum: 3 }]).source, "unknown", "بلا BillSeq ⇒ غير معروف");
});

test("وحدة السندات: ما يخالف نوعه أو بين صندوقين أو أسطره مختلطة لا يُطبع؛ وقيد الفاتورة (ForBill 1) يبقى مرفوضاً", () => {
  const t = classify(11531, { type: "receipt" })[0];
  assert.deepEqual([t.printable, t.kind], [false, "receipt"]); assert.match(t.blockReason, /مناقلة أو صرافة/);
  const k = classify(11540, { type: "receipt" })[0];
  assert.equal(k.printable, false); assert.match(k.blockReason, /يخالف جهة الصندوق/);
  const u = classify(11541, { type: "receipt" })[0];
  assert.equal(u.printable, false); assert.match(u.blockReason, /نوع المستند في الإداري غير معروف/);
  const inv = classify(11542, { type: "receipt" })[0];
  assert.deepEqual([inv.printable, inv.kind], [false, "invoice"]); assert.match(inv.blockReason, /قيد فاتورة/);
  assert.equal(inv.partyName, "زبون مدين تجريبي", "اسم الحساب يظهر حتى مع الرفض");
});

test("الرقم نفسه لأنواع مختلفة: قيد 155 (فاتورة) وR.V 155 وP.V 155 ثلاثة مستندات منفصلة، والنوع المختار وحده من الوحدة", () => {
  const rec = classify(155, { type: "receipt" });
  assert.deepEqual(rec.map((x) => [x.entryNumber, x.kind, x.printable]), [[155, "invoice", false], [11522, "receipt", true]]);
  const pay = classify(155, { type: "payment" });
  assert.deepEqual(pay.map((x) => [x.entryNumber, x.kind, x.printable]), [[155, "invoice", false], [11530, "payment", true]]);
  // بلا type: رقم القيد وحده (لا R.V ولا P.V).
  assert.deepEqual(classify(155).map((x) => x.entryNumber), [155]);
  // رقم قيد 11522 بحثاً كسند دفع: المستند نفسه بنوعه الحقيقي، لا يُطبع دفعاً.
  assert.deepEqual(classify(11522, { type: "payment" }).map((x) => [x.entryNumber, x.kind]), [[11522, "receipt"]]);
});

test("رصيد سند الوحدة من دفتر الإداري: أسطر القيد نفسها (BillKind 1) لا تُهمل، والزبون والمورد", () => {
  const s = snapFor(11522); const [it] = vs.classifyVouchers(s, { number: 11522, type: "receipt", cutoverAt: CUTOVER, fiscalYear: 2026 });
  // 216: الرسمي الآن 9695 − 4814 = 4881؛ بعد 11522 (13/12) قيد واحد على الحساب زمنياً (11393، 2027، −3) ⇒ عند السند 4884،
  // وقبله 4884 + 150 = 5034. القاعدة نفسها لسندات اليومية (invoiceBalanceProof).
  assert.deepEqual(vs.voucherBalance(s, it), { found: true, previous: 5034, current: 4884, effect: -150, currencyIso: "USD" });
  const sp = snapFor(11445); const [pv] = vs.classifyVouchers(sp, { number: 11445, type: "payment", cutoverAt: CUTOVER, fiscalYear: 2026 });
  // 271: الرسمي الآن 5610 مدين؛ بعد 11445 سند P.V 155 (+10) ⇒ عند السند 5600، وقبله 0.
  assert.deepEqual(vs.voucherBalance(sp, pv), { found: true, previous: 0, current: 5600, effect: 5600, currencyIso: "USD" });
});

// ─── عبر الخادم ───
function makeApp({ source = { source: "edari", state: "ok", cutoverAt: CUTOVER }, voucherLookup, over = {} } = {}) {
  const dataDir = tmp();
  const cfg = { ...server.DEFAULTS, dataDir, browserPath: "", noBalancePartiesFile: null, edariAlias: "edari2026", cashierAutoPrintDir: "", ...over };
  const log = createPrintLog(path.join(dataDir, "print-log.jsonl"));
  const box = { html: "" };
  const renderer = { browserPath: () => "", render: async (html, _p, out) => { box.html = html; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; }, close: async () => {} };
  const sent = [];
  const printer = { probe: () => ({ state: "ready" }), send: (pdf, paper, copies) => sent.push({ paper: paper.label, copies }) };
  const calls = [];
  const lookup = voucherLookup || (async (n) => { calls.push(n); return snapFor(n); });
  const edari = edariLib.createEdariFlow({ lookup: async () => { throw new Error("invoice lookup not expected"); }, voucherLookup: lookup });
  const app = server.createApp({ cfg, ameen: {}, renderer, printer, log, guard: createPrintGuard({ log }), resolveSource: () => source, edari });
  return { app, cfg, box, sent, calls, log };
}
async function find(app, type, n) {
  const m = await app.voucherSearch(type, n);
  for (const x of m) app.knownNumbers.set(x.guid, x.number); // كمسار /api/voucher/search: المعرّف برقم القيد
  return m;
}

test("الخادم: بحث السند ومعاينته وطباعته عبر حارس التكرار نفسه؛ والنوع الخطأ يُرفض بلا رسم", async () => {
  const { app, box, sent, cfg } = makeApp({ over: { dryRun: false, printerName: "Canon G3410 WiFi" } });
  const [m] = await find(app, "receipt", 11360);
  assert.equal(m.guid, "edari-voucher:receipt:11360");
  assert.equal(m.printable, true);
  for (const k of ["voucher", "proofInput"]) assert.equal(k in m, false, `البحث لا يحمل ${k}`);
  // المبلغ والعملة في نتيجة البحث (طلب المالك 2026-12-13)، ومصدر السند.
  assert.deepEqual([m.amount, m.currencyIso, m.sourceLabel, m.voucherRef, m.customer], [4650, "USD", "قيد يومية", "", "زبون مدين تجريبي"]);
  const p = await app.preview(m.guid, "A4");
  assert.equal(p.mode, "voucher"); assert.equal(p.balance, "proven");
  assert.match(visible(box.html), /سند قبض .* 4,650\.00/);
  const r = await app.print(p.token, 1, false);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(sent, [{ paper: "A4", copies: 1 }]);
  // سند القبض نفسه بحثاً كسند دفع: يظهر بنوعه الحقيقي ولا يُطبع.
  box.html = "";
  const [w] = await find(app, "payment", 11360);
  assert.equal(w.printable, false);
  assert.match(w.blockReason, /هذا سند قبض وليس سند دفع/);
  await assert.rejects(app.preview(w.guid, "A4"), (e) => e.status === 409);
  assert.equal(box.html, "");
  // معاينة بلا بحث سابق ⇒ 404.
  await assert.rejects(app.preview("edari-voucher:payment:11361", "A4"), (e) => e.status === 404);
  assert.equal(cfg.printerName, "Canon G3410 WiFi");
});

test("الخادم: تعذّر القراءة من الإداري ⇒ رسالة ثابتة؛ الأمين ⇒ رفض؛ ملف النقدي تالف ⇒ رفض؛ ورق غير A4 ⇒ رفض", async () => {
  const down = makeApp({ voucherLookup: async () => { throw new Error("ODBC timeout secret detail"); } });
  await assert.rejects(down.app.voucherSearch("receipt", 11360), (e) => e.status === 503 && /تعذّرت القراءة من الإداري/.test(e.message) && !/secret/.test(e.message));
  const am = makeApp({ source: { source: "ameen", state: "missing" } });
  await assert.rejects(am.app.voucherSearch("receipt", 11360), (e) => e.status === 409 && /الإداري وحده/.test(e.message));
  await assert.rejects(down.app.voucherSearch("transfer", 11360), (e) => e.status === 400);
  const d = tmp(); const nb = path.join(d, "nb.json"); fs.writeFileSync(nb, "{bad");
  const bad = makeApp({ over: { noBalancePartiesFile: nb, papers: ["A4", "A5"] } });
  const [m] = await find(bad.app, "receipt", 11360);
  await assert.rejects(bad.app.preview(m.guid, "A4"), (e) => e.status === 409 && /الحسابات النقدية/.test(e.message));
  await assert.rejects(bad.app.preview(m.guid, "A5"), (e) => e.status === 400 && /A4/.test(e.message));
});

test("توجيه الطابعات: Canon وحدها لمستندات A4؛ الحرارية والافتراضية والفارغة مرفوضة قبل الإرسال", async () => {
  for (const ok of ["Canon G3410 WiFi", "Canon G3010 series", "Canon G3010 series (Copy 1)", "Canon G3410 (auto)"]) assert.equal(a4PrinterRefusal(ok), null, ok);
  for (const bad of ["XPRINTER XP-T80Q 80MM", "Xprinter XP-80", "Microsoft Print to PDF", "Adobe PDF", "OneNote (Desktop)", "", "HP LaserJet"]) assert.ok(a4PrinterRefusal(bad), bad);
  const { app, sent } = makeApp({ over: { dryRun: false, printerName: "XPRINTER XP-T80Q 80MM" } });
  const [m] = await find(app, "receipt", 11360);
  const p = await app.preview(m.guid, "A4");
  const r = await app.print(p.token, 1, false);
  assert.equal(r.ok, false); assert.equal(r.code, "PRINTER_ROUTE");
  assert.deepEqual(sent, [], "لا شيء أُرسل إلى الطابعة الحرارية");
});

test("حالة الكاشير 80mm: قراءة فقط من سجل الطباعة التلقائية، ومفعّل بوجود العلم وحده", () => {
  const d = tmp();
  assert.deepEqual(readCashierStatus(""), { configured: false });
  let s = readCashierStatus(d);
  assert.equal(s.enabled, false); assert.equal(s.logFound, false);
  const doc = { entries: {
    "edari:1": { number: "7225", channel: "retail", state: "printed", printedAt: "2026-12-10T13:33:15Z", firstSeenAt: "2026-12-10T13:33:10Z" },
    "edari:2": { number: "7226", channel: "retail", state: "in_doubt", firstSeenAt: "2026-12-10T13:40:00Z" },
    "edari:3": { number: "3001", channel: "wholesale", state: "printed", printedAt: "2026-12-10T13:50:00Z" },
  }, lastFullPassAt: "2026-12-10T13:45:00Z" };
  const file = path.join(d, "print-log.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  fs.writeFileSync(path.join(d, "print-enabled.flag"), "");
  const before = fs.readFileSync(file, "utf8");
  s = readCashierStatus(d, { now: Date.parse("2026-12-10T13:55:00Z") });
  assert.equal(s.enabled, true);
  assert.equal(s.counts.printed, 1); assert.equal(s.counts.in_doubt, 1);
  assert.equal(s.lastPrintedAt, "2026-12-10T13:33:15Z", "الجملة خارج قسم الكاشير");
  assert.equal(s.ageMinutes, 10);
  assert.deepEqual(s.recent.map((r) => r.number), ["7226", "7225"]);
  assert.equal(fs.readFileSync(file, "utf8"), before, "لا كتابة على السجل");
});

test("الخادم: سند قبض من وحدة السندات برقم قيده أو برقمه R.V، والمعرّف برقم القيد، والمعاينة بالسند الصحيح وحده", async () => {
  const { app, box } = makeApp();
  const [m] = await find(app, "receipt", 11522);
  assert.deepEqual([m.guid, m.number, m.typeName, m.customer, m.voucherRef, m.sourceLabel, m.amount, m.currencyIso, m.printable],
    ["edari-voucher:receipt:11522", 11522, "سند قبض (الإداري)", "زبون مدين تجريبي", "R.V 155", "وحدة السندات", 150, "USD", true]);
  const p = await app.preview(m.guid, "A4");
  assert.equal(p.balance, "proven");
  assert.equal(p.invoice.voucherRef, "R.V 155");
  const t = visible(box.html);
  assert.match(t, /سند قبض/); assert.match(t, /زبون مدين تجريبي/); assert.match(t, /150\.00/); assert.match(t, /البيان دفعة /);
  // رقم السند الرسمي R.V 155 رئيسياً ورقم القيد 11522 ثانوياً (قرار المالك 2026-12-13).
  assert.match(t, /رقم السند R\.V 155 رقم القيد المحاسبي 11522/);
  assert.match(box.html, /<title>سند قبض رقم R\.V 155<\/title>/);
  assert.match(t, /5,034\.00/); assert.match(t, /4,884\.00/);
  // البحث بالرقم 155: قيد الفاتورة 155 مرفوضاً وR.V 155 قابلاً للطباعة، بمعرّفين مختلفين.
  const both = await find(app, "receipt", 155);
  assert.deepEqual(both.map((x) => [x.guid, x.printable, x.typeName]), [["edari-voucher:receipt:155", false, "قيد فاتورة (الإداري)"], ["edari-voucher:receipt:11522", true, "سند قبض (الإداري)"]]);
  box.html = "";
  await assert.rejects(app.preview(both[0].guid, "A4"), (e) => e.status === 409 && /قيد فاتورة/.test(e.message));
  assert.equal(box.html, "", "قيد الفاتورة لا يُرسم سنداً");
  const ok = await app.preview(both[1].guid, "A4");
  assert.equal(ok.invoice.number, 11522);
  // سند دفع P.V 155 لا يظهر في بحث القبض والعكس.
  const pay = await find(app, "payment", 155);
  assert.deepEqual(pay.map((x) => [x.guid, x.printable]), [["edari-voucher:payment:155", false], ["edari-voucher:payment:11530", true]]);
  // رقم غير موجود ⇒ لا نتائج.
  assert.deepEqual(await find(app, "receipt", 888888), []);
});

test("الواجهة: البحث بزر Enter (نموذج submit)، ورسائل بنوع السند لا «وُجدت فاتورة»، والمبلغ والعملة ورقم R.V", () => {
  const html = fs.readFileSync(path.join(dir, "ui", "index.html"), "utf8");
  assert.match(html, /<form id="searchForm"[^>]*>[\s\S]*<input id="num"[\s\S]*<button class="primary" id="searchBtn" type="submit">/);
  assert.match(html, /\$\("searchForm"\)\.addEventListener\("submit"/);
  assert.match(html, /تم العثور على \$\{esc\(doc\.noun\)\}/);
  assert.match(html, /لا يوجد \$\{esc\(doc\.noun\)\} ولا قيد بالرقم/);
  assert.match(html, /رقم السند <span dir="ltr">\$\{esc\(m\.voucherRef\)\}<\/span> · رقم القيد المحاسبي/);
  assert.match(html, /money\(m\.amount, m\.currencyIso\)/);
});

test("HTTP: /api/voucher/search يحفظ الرقم ثم تُقبل المعاينة؛ /api/cashier/status متاح بالجلسة", async () => {
  const { app } = makeApp();
  const handler = server.createHttpHandler(app, { port: 47616 }, "k".repeat(64));
  const call = (method, url, body) => new Promise((resolve) => {
    const res = { status: 0, body: "", writeHead(s) { this.status = s; }, end(b) { this.body = String(b || ""); resolve(this); } };
    const req = { method, url, headers: { host: "127.0.0.1:47616", cookie: `${server.SESSION_COOKIE}=${"k".repeat(64)}`, "x-ozk": "1" } };
    const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
    req.on = (ev, fn) => { if (ev === "data") chunks.forEach(fn); if (ev === "end") setImmediate(fn); return req; };
    handler.handle(req, res);
  });
  const s = await call("GET", "/api/voucher/search?type=payment&number=11361");
  assert.equal(s.status, 200, s.body);
  const j = JSON.parse(s.body);
  assert.equal(j.matches[0].printable, true);
  const p = await call("POST", "/api/preview", { guid: j.matches[0].guid, paper: "A4" });
  assert.equal(p.status, 200, p.body);
  assert.equal(JSON.parse(p.body).mode, "voucher");
  const bad = await call("GET", "/api/voucher/search?type=payment&number=abc");
  assert.equal(bad.status, 400);
  const c = await call("GET", "/api/cashier/status");
  assert.equal(c.status, 200);
  assert.deepEqual(JSON.parse(c.body), { configured: false });
});

// ─── جهاز المحاسب: السندات عبر أداة OZK2026 (edari-remote، TLS بشهادة مثبّتة) ───
test("جهاز المحاسب: السندات عبر OZK2026 تطابق المحلي حرفياً، والحسابات النقدية ووقت التحويل من OZK2026، وغياب القائمة ⇒ رفض", async () => {
  const remote = require(path.join(dir, "lib", "edari-remote.js"));
  const https = require("node:https");
  const { execFileSync } = require("node:child_process");
  const d = tmp();
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=OZK2026",
    "-keyout", path.join(d, "k.pem"), "-out", path.join(d, "c.pem")], { stdio: "ignore" });
  const key = fs.readFileSync(path.join(d, "k.pem"), "utf8");
  const cert = fs.readFileSync(path.join(d, "c.pem"), "utf8");
  const TOKEN = "v".repeat(40);
  const serve = async (noBalance, fn) => {
    const handle = remote.createRemoteServeHandler({
      lookup: async () => { throw new Error("invoice lookup not expected"); },
      voucherLookup: async (n) => snapFor(n), token: TOKEN, allowFrom: ["127.0.0.1"],
      resolveSource: () => ({ source: "edari", state: "ok", cutoverAt: CUTOVER }), noBalance,
    });
    const srv = https.createServer({ key, cert }, (req, res) => { handle(req, res); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try { return await fn(`https://127.0.0.1:${srv.address().port}`); } finally { await new Promise((r) => srv.close(r)); }
  };
  const remoteApp = (url) => {
    const rem = makeApp({ source: server.REMOTE_SOURCE, over: { noBalancePartiesFile: path.join(tmp(), "absent.json") } });
    const flow = remote.createRemoteEdariFlow({ url, token: TOKEN, certPem: cert, timeoutMs: 5000 });
    const app = server.createApp({ cfg: rem.cfg, ameen: {}, renderer: { browserPath: () => "", render: async (h, _p, out) => { rem.box.html = h; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; }, close: async () => {} }, printer: { probe: () => ({ state: "ready" }), send: () => {} }, log: rem.log, guard: createPrintGuard({ log: rem.log }), resolveSource: () => server.REMOTE_SOURCE, edari: flow });
    return { app, box: rem.box };
  };
  await serve(() => new Set(["86"]), async (url) => {
    const local = makeApp({ over: { noBalancePartiesFile: null } });
    const r = remoteApp(url);
    for (const [type, n] of [["receipt", 11360], ["receipt", 11392], ["payment", 11361], ["receipt", 11375], ["receipt", 11337], ["receipt", 11310]]) {
      const a = await find(local.app, type, n);
      const b = await find(r.app, type, n);
      assert.deepEqual(b, a, `${type} ${n}: نفس الحكم (منقول، قبل التحويل، نقدي)`);
      if (!a[0].printable) continue;
      const pa = await local.app.preview(a[0].guid, "A4");
      const pb = await r.app.preview(b[0].guid, "A4");
      if (n === 11392) { assert.equal(pb.balance, "hidden", "الحساب النقدي 86 بلا رصيد بقائمة OZK2026"); continue; }
      assert.equal(pb.balance, pa.balance);
      assert.equal(r.box.html, local.box.html, `${type} ${n}: السند نفسه حرفياً`);
    }
    assert.equal((await r.app.health()).vouchers, true);
  });
  await serve(() => null, async (url) => {
    const r = remoteApp(url);
    const [m] = await find(r.app, "receipt", 11360);
    await assert.rejects(r.app.preview(m.guid, "A4"), (e) => e.status === 409 && /OZK2026/.test(e.message));
  });
});
