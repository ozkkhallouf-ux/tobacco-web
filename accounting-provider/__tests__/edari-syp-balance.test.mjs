// رصيد الزبون بعملة حسابه على إيصال الإداري (طلب عمر 2026-12-15، تحقيق رصيد حساب ليرة) — بيانات وهمية فقط.
// المسارات الثلاثة (الطباعة الآلية، إعادة طباعة الكاشير، A4) تأخذ الرصيد من مصدر واحد: lib/invoice-balance.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { invoiceBalanceProofNative } = require("../adapters/edari-odbc/ledger-running.js");
const { renderDocuments } = require("../workers/edari-print-preview.js");
const ER = require("../workers/edari-reprint.js");
const { invoiceBalanceAt, balanceForPrint, UNVERIFIED_NOTICE } = require("../lib/invoice-balance.js");
const { parseSypBaseline, readSypBaseline, loadSypBaseline, sypBaselineSha256, proposeSypBaseline, verifySypBaseline, SCHEMA } = require("../lib/syp-balance-baseline.js");
const { edariOriginalInvoice } = require("../../tools/manual-a4-print/lib/edari-source.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const PRINT = {
  unitByOUnt: { 0: "unit1", 1: "unit1", 2: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 0: "USD", 2: "SYP" },
  amountsIn: "invoice", paidField: "none", extraField: "none",
  retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 }, displayCarton: true,
};
const MAPPING = { books: mappingFile.books, print: PRINT, ledgerIncludesUnposted: true };
const CUTOVER_DAY = "2026-12-10";
const RATE = 16000; // ليرة لكل دولار في رأس الفاتورة (Equa = 1/16000)
const CASH = new Set(["219", "222", "147", "86"]);

const ITEMS = [{ Seq: 10, Num: "0005", Name1: "صنف تجريبي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }];
// زبون ليرة وهمي (Acur=2): رصيده الرسمي بالليرة CTot1 − CTot2، وبالدولار Tot1 − Tot2 (يُتجاهل للإيصال).
const sypAccount = (ctot, o = {}) => ({ Seq: 500, Num: "1219999", Name1: "زبون ليرة تجريبي", Acur: 2, SubCount: 0, Tot1: 999, Tot2: 0, CTot1: ctot, CTot2: 0, ...o });
const usdAccount = (tot, o = {}) => ({ Seq: 600, Num: "1218888", Name1: "زبون دولار تجريبي", Acur: 0, SubCount: 0, Tot1: tot, Tot2: 0, ...o });
const cashAccount = { Seq: 219, Num: "1210001", Name1: "حساب كاش تجريبي", Acur: 2, SubCount: 0, Tot1: 0, Tot2: 0, CTot1: 0, CTot2: 0 };

// فاتورة مفرق بالليرة (curr=2) كما تُحفظ بعد التحويل.
const head = (o) => ({ Seq: 1, Num: 9101, Kind: 4, Book: 0, Date: "2026-12-12T00:00:00+03:00", Two: 500, curr: 2, Equa: 1 / RATE, DisCnt: 0, Discnt2: 0, Total: 300000, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 10, BillSeq: 1, Kind: 4, Book: 0, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 150000, OUnt: 0, OCurAvrg: 8, DtCreated: "2026-12-12T10:00:00+03:00", DtModified: null, Version: 1, ...o });
const sale = (seq, num, party, total, o = {}) => [head({ Seq: seq, Num: num, Two: party, Total: total, ...o }), [line({ Seq: seq * 10, BillSeq: seq, Price: total / 2, ...(o.line || {}) })]];

let entry = 1000;
// سطر دفتر: Curr 2 = ليرة (Am بالليرة، Equal = دولار لكل ليرة)، Curr 0 = دولار.
const L = (o) => ({ Seq: ++entry, Num: entry, Date: "2026-12-12T00:00:00+03:00", Acc: 500, Two: 4100, Dept: true, Am: 0, Equal: 1 / RATE, Curr: 2, BillKind: 0, BillSeq: null, BillNum: null, UnPosted: false, ...o });
const invLines = (seq, num, acc, amount, o = {}) => [L({ Acc: acc, Am: amount, BillKind: 4, BillSeq: seq, BillNum: num, ...o })];

function raw(sales, accounts, ledger) {
  return {
    items_raw: ITEMS, accounts_raw: accounts, ledger_raw: ledger,
    invoice_heads_changed: sales.map(([h]) => h), invoice_lines_changed: sales.flatMap(([, ls]) => ls),
  };
}
function built(sales, accounts, ledger) {
  const r = raw(sales, accounts, ledger);
  const b = buildCanonicalInvoices(r, r, MAPPING);
  assert.deepEqual(b.refused, []);
  return new Map(b.printable.map((x) => [x.canonical.number, x]));
}
const receiptOf = (item, opts = {}) => renderDocuments(item, { itemName: () => "صنف", requireProof: true, noBalance: CASH, ...opts }).receipt;
const bal = (r) => [r.BalanceFound, r.PreviousBalance, r.CurrentBalance];

// ─── حساب ليرة بدفتر ليرة صافٍ ───────────────────────────────────────────────
// افتتاحي 2,000,000 + فاتورة 300,000 + دفعة لاحقة −1,000,000 + فاتورة 500,000 = 1,800,000 (CTot الآن).
const pureSyp = () => {
  const ledger = [
    L({ Date: "2026-12-11T00:00:00+03:00", Am: 2000000 }),
    ...invLines(1, 9101, 500, 300000),
    L({ Date: "2026-12-13T00:00:00+03:00", Dept: false, Am: 1000000 }),
    ...invLines(2, 9102, 500, 500000, { Date: "2026-12-14T00:00:00+03:00" }),
  ];
  return { ledger, accounts: [sypAccount(1800000), cashAccount, usdAccount(0)] };
};
const pureSales = () => [sale(1, 9101, 500, 300000), sale(2, 9102, 500, 500000, { Date: "2026-12-14T00:00:00+03:00" })];

test("SYP account: previous/new balance in SYP from the ledger, never USD × today's rate", () => {
  const { ledger, accounts } = pureSyp();
  const items = built(pureSales(), accounts, ledger);
  const a = receiptOf(items.get("9101"));
  assert.equal(a.CurrencyIso, "SYP");
  assert.deepEqual(bal(a), [true, 2000000, 2300000]);
  assert.equal(a.Description, "-");
  assert.deepEqual(bal(receiptOf(items.get("9102"))), [true, 1300000, 1800000]);
  // Tot1 − Tot2 (999$) لا يدخل الحساب أبداً: 999 × 16000 كان سيُطبع 15,984,000.
  assert.notEqual(a.CurrentBalance, 999 * RATE);
});

test("autoprint = reprint: the same invoice gives the same balances later, after more movements and a new rate", () => {
  const { ledger, accounts } = pureSyp();
  const atPrint = built([pureSales()[0]], accounts.map((a) => (a.Seq === 500 ? sypAccount(2300000) : a)), ledger.slice(0, 2));
  const auto = receiptOf(atPrint.get("9101"));
  // لاحقاً: دفعة وفاتورة جديدة بسعر صرف آخر في رأسها.
  const later = built(pureSales().map((s, i) => (i === 1 ? sale(2, 9102, 500, 500000, { Date: "2026-12-14T00:00:00+03:00", Equa: 1 / 17500 }) : s)), accounts, ledger);
  const reprint = ER.reprintBalance(later.get("9101"), CASH, null);
  assert.deepEqual([reprint.found, reprint.previous, reprint.current], [true, auto.PreviousBalance, auto.CurrentBalance]);
  assert.deepEqual(bal(auto), [true, 2000000, 2300000]);
});

test("reprint end to end (prepareReceipt): SYP balance printed, identical to the automatic receipt", async () => {
  const { ledger, accounts } = pureSyp();
  const r = raw(pureSales(), accounts, ledger);
  const m = modesLib.defaultModes();
  const ed = { primary: "edari", shadow: null, cutoverAt: "2026-12-10T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-09T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "archive", "reprint"]) m.domains[d] = { ...ed };
  const loaded = { state: "ok", modes: modesLib.validateModes(m, { read: { verified: true, method: "test-only", evidence: "fixture" } }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syp-reprint-"));
  const out = await ER.prepareReceipt({
    snap: r, ref: r, mapping: MAPPING, number: 9101, now: Date.parse("2026-12-15T12:00:00Z"), loaded, noBalance: CASH,
    requestId: "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a11", outFile: path.join(dir, "r.json"), ledgerMode: "off",
  });
  assert.equal(out.Status, "ready");
  assert.equal(out.BalanceUnverified, undefined);
  const receipt = JSON.parse(fs.readFileSync(out.ReceiptPath, "utf8"));
  assert.deepEqual(bal(receipt), [true, 2000000, 2300000]);
});

test("zero balance is printed as zero for a real customer", () => {
  const ledger = [L({ Date: "2026-12-11T00:00:00+03:00", Am: 0 }), ...invLines(1, 9101, 500, 300000), L({ Dept: false, Am: 300000, Date: "2026-12-12T00:00:00+03:00", Num: 77 })];
  const items = built([sale(1, 9101, 500, 300000)], [sypAccount(0), cashAccount], ledger);
  assert.deepEqual(bal(receiptOf(items.get("9101"))), [true, 0, 300000]);
  const zeroBoth = built([sale(1, 9101, 500, 0, { line: { Price: 0 } })], [sypAccount(0), cashAccount], [...invLines(1, 9101, 500, 0)]);
  assert.deepEqual(bal(receiptOf(zeroBoth.get("9101"))), [true, 0, 0]);
});

test("cash accounts (Edari Seq 219/222/147/86) never print a balance and never raise «unverified»", () => {
  const ledger = [...invLines(1, 9201, 219, 300000)];
  const items = built([sale(1, 9201, 219, 300000)], [cashAccount, sypAccount(0)], ledger);
  const r = receiptOf(items.get("9201"));
  assert.equal(r.BalanceFound, false);
  assert.equal(r.Description, "-");
  assert.deepEqual(ER.reprintBalance(items.get("9201"), CASH), { found: false, hidden: true });
  // الاستثناء بالمعرّف وحده: الاسم نفسه على Seq آخر يطبع رصيده.
  const sameName = built([sale(1, 9201, 500, 300000)], [sypAccount(300000, { Name1: cashAccount.Name1 }), cashAccount], [...invLines(1, 9201, 500, 300000)]);
  assert.equal(receiptOf(sameName.get("9201")).BalanceFound, true);
});

// ─── حساب ليرة بتاريخ منقول بأسطر دولار (حالة التحويل) ───────────────────────
// التاريخ المنقول: أسطر دولار (Curr 0) يقيّمها الإداري بسعر ثابت، فيصير CTot عند التحويل 3,200,000 بينما الأمين 3,000,000.
// قيد تصحيح بالليرة (رقمه 7777) −200,000 يعيده إلى 3,000,000. بعد التحويل: فاتورة 300,000 ثم دفعة −1,000,000.
const migrated = ({ withCorrection = true } = {}) => {
  const ledger = [
    L({ Date: "2026-11-30T00:00:00+03:00", Am: 206.4516, Equal: 1, Curr: 0 }), // 206.45$ × 15,500 = 3,200,000 في CTot
    ...(withCorrection ? [L({ Date: "2026-12-10T00:00:00+03:00", Num: 7777, Dept: false, Am: 200000, Two: 4113 })] : []),
    ...invLines(1, 9101, 500, 300000),
    L({ Date: "2026-12-13T00:00:00+03:00", Dept: false, Am: 1000000 }),
  ];
  const ctot = 3200000 - (withCorrection ? 200000 : 0) + 300000 - 1000000;
  return { ledger, accounts: [sypAccount(ctot), cashAccount] };
};
const BASE_DOC = (corrections = ["7777"], ameenNative = 3000000) => ({
  schema: SCHEMA, cutoverDate: CUTOVER_DAY, approvedBy: "owner-test", approvedAt: "2026-12-15T00:00:00Z",
  accounts: [{ seq: "500", name: "زبون ليرة تجريبي", ameenNative, corrections }],
});

test("migrated SYP history without an approved baseline ⇒ no number, the «unverified» notice and an alert", () => {
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  assert.equal(item.partyAccount.atInvoiceNative.needsBaseline, true);
  const docs = renderDocuments(item, { itemName: () => "صنف", requireProof: true, noBalance: CASH });
  assert.equal(docs.receipt.BalanceFound, false);
  assert.equal(docs.receipt.PreviousBalance, 0);
  assert.equal(docs.receipt.Description, UNVERIFIED_NOTICE);
  assert.equal(docs.balance.reason, "syp_history_unverified_no_baseline");
  assert.match(docs.a4Html, /غير متاح/);
});

test("migrated SYP history + approved baseline with the owner's correction ⇒ the SYP balance prints", () => {
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  const baseline = parseSypBaseline(BASE_DOC());
  const r = receiptOf(item, { sypBaseline: baseline });
  // عند الفاتورة: 3,000,000 (الأمين بعد التصحيح) → 3,300,000؛ الدفعة اللاحقة لا تغيّرهما.
  assert.deepEqual(bal(r), [true, 3000000, 3300000]);
  assert.equal(r.Description, "-");
});

test("baseline does not reconcile (correction not approved, or a different Ameen balance) ⇒ unverified, never a guess", () => {
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  for (const [why, doc, reason] of [
    ["correction entry not approved by the owner", BASE_DOC([]), "syp_baseline_mismatch"],
    ["Ameen balance differs", BASE_DOC(["7777"], 2500000), "syp_baseline_mismatch"],
    ["account not in the baseline", { ...BASE_DOC(), accounts: [] }, "syp_history_unverified_no_baseline"],
  ]) {
    const b = invoiceBalanceAt(item, CASH, parseSypBaseline(doc));
    assert.deepEqual([b.found, b.unverified, b.reason], [false, true, reason], why);
  }
  // بلا قيد التصحيح أصلاً: رصيد الإداري الرسمي يحمل فرق النقل كاملاً ⇒ لا يطابق الأمين.
  const raw2 = migrated({ withCorrection: false });
  const item2 = built([sale(1, 9101, 500, 300000)], raw2.accounts, raw2.ledger).get("9101");
  assert.equal(invoiceBalanceAt(item2, CASH, parseSypBaseline(BASE_DOC([]))).reason, "syp_baseline_mismatch");
});

test("SYP account: a USD line after the invoice or a USD invoice ⇒ unverified (no rate is guessed)", () => {
  const ledger = [...invLines(1, 9101, 500, 300000), L({ Date: "2026-12-13T00:00:00+03:00", Dept: false, Am: 10, Equal: 1, Curr: 0 })];
  const item = built([sale(1, 9101, 500, 300000)], [sypAccount(140000), cashAccount], ledger).get("9101");
  assert.equal(invoiceBalanceAt(item, CASH).reason, "foreign_currency_after_invoice");
  // فاتورة دولار (جملة) على حساب ليرة: أسطرها بالدولار.
  const usdInv = built([sale(1, 9301, 500, 20, { Book: 1, curr: 0, Equa: 1, line: { Price: 10 } })], [sypAccount(320000), cashAccount], [L({ Acc: 500, Am: 20, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 1, BillNum: 9301 })]).get("9301");
  assert.equal(invoiceBalanceAt(usdInv, CASH).reason, "invoice_not_in_account_currency");
});

test("USD account on an SYP receipt: USD balance × the invoice's own rate (stable on reprint); USD invoice in USD", () => {
  // زبون دولار: 100$ قبل الفاتورة، فاتورة مفرق 320,000 ل.س بسعر 16,000 = 20$ ⇒ 120$.
  const ledger = [L({ Acc: 600, Date: "2026-12-11T00:00:00+03:00", Am: 100, Equal: 1, Curr: 0 }), L({ Acc: 600, Am: 320000, BillKind: 4, BillSeq: 1, BillNum: 9401 })];
  const items = built([sale(1, 9401, 600, 320000)], [usdAccount(120), cashAccount], ledger);
  assert.deepEqual(bal(receiptOf(items.get("9401"))), [true, 1600000, 1920000]);
  // دفعة لاحقة بالدولار وسعر يوم مختلف لا يغيّران إعادة الطباعة.
  const later = built([sale(1, 9401, 600, 320000)], [usdAccount(70), cashAccount], [...ledger, L({ Acc: 600, Date: "2026-12-14T00:00:00+03:00", Dept: false, Am: 50, Equal: 1, Curr: 0 })]);
  const re = ER.reprintBalance(later.get("9401"), CASH);
  assert.deepEqual([re.previous, re.current], [1600000, 1920000]);
  // فاتورة دولار لزبون دولار: بالدولار كما هي.
  const usd = built([sale(1, 9402, 600, 20, { Book: 1, curr: 0, Equa: 1, line: { Price: 10 } })], [usdAccount(120), cashAccount], [L({ Acc: 600, Date: "2026-12-11T00:00:00+03:00", Am: 100, Equal: 1, Curr: 0 }), L({ Acc: 600, Am: 20, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 1, BillNum: 9402 })]).get("9402");
  const b = invoiceBalanceAt(usd, CASH);
  assert.deepEqual([b.found, b.previous, b.current], [true, 100, 120]);
});

test("reprint of an unverified balance prints the notice and reports it to the cashier tool", async () => {
  const { ledger, accounts } = migrated();
  const r = raw([sale(1, 9101, 500, 300000)], accounts, ledger);
  const m = modesLib.defaultModes();
  const ed = { primary: "edari", shadow: null, cutoverAt: "2026-12-10T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-09T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "archive", "reprint"]) m.domains[d] = { ...ed };
  const loaded = { state: "ok", modes: modesLib.validateModes(m, { read: { verified: true, method: "test-only", evidence: "fixture" } }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syp-reprint-"));
  const out = await ER.prepareReceipt({
    snap: r, ref: r, mapping: MAPPING, number: 9101, now: Date.parse("2026-12-15T12:00:00Z"), loaded, noBalance: CASH,
    requestId: "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a12", outFile: path.join(dir, "r.json"), ledgerMode: "off",
  });
  assert.equal(out.Status, "ready");
  assert.equal(out.BalanceUnverified.reason, "syp_history_unverified_no_baseline");
  assert.equal(out.BalanceUnverified.partySeq, "500");
  const receipt = JSON.parse(fs.readFileSync(out.ReceiptPath, "utf8"));
  assert.equal(receipt.BalanceFound, false);
  assert.equal(receipt.Description, UNVERIFIED_NOTICE);
  // مع خط الأساس المعتمد: الرقم نفسه الذي تطبعه الطباعة الآلية.
  const ok = await ER.prepareReceipt({
    snap: r, ref: r, mapping: MAPPING, number: 9101, now: Date.parse("2026-12-15T12:00:00Z"), loaded, noBalance: CASH, sypBaseline: parseSypBaseline(BASE_DOC()),
    requestId: "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a13", outFile: path.join(dir, "r2.json"), ledgerMode: "off",
  });
  assert.deepEqual(bal(JSON.parse(fs.readFileSync(ok.ReceiptPath, "utf8"))), [true, 3000000, 3300000]);
});

test("A4 original invoice uses the same balance (SYP invoice in SYP, unverified ⇒ «غير متاح»)", () => {
  const { ledger, accounts } = pureSyp();
  const item = built(pureSales(), accounts, ledger).get("9101");
  const pm = edariOriginalInvoice({ edari: { canonical: item.canonical, partyAccount: item.partyAccount, itemName: () => "صنف" } }, { noBalance: CASH });
  assert.equal(pm.customerBalanceFound, true);
  assert.equal(pm.customerBalance, 2300000);
  assert.equal(pm.customerPreviousBalance, 2000000);
  const mig = migrated();
  const item2 = built([sale(1, 9101, 500, 300000)], mig.accounts, mig.ledger).get("9101");
  const pm2 = edariOriginalInvoice({ edari: { canonical: item2.canonical, partyAccount: item2.partyAccount, itemName: () => "صنف" } }, { noBalance: CASH });
  assert.equal(pm2.customerBalanceFound, false);
});

test("baseline file: owner approval required, Seq only, no duplicates; proposal holds non-SYP and mixed Ameen accounts", () => {
  assert.throws(() => parseSypBaseline({ ...BASE_DOC(), approvedBy: null }), /owner approval/);
  assert.throws(() => parseSypBaseline({ ...BASE_DOC(), accounts: [{ seq: "x", ameenNative: 1 }] }), /Seq numbers only/);
  assert.throws(() => parseSypBaseline({ ...BASE_DOC(), accounts: [{ seq: "1", ameenNative: 1 }, { seq: "1", ameenNative: 2 }] }), /duplicate/);
  assert.throws(() => parseSypBaseline({ ...BASE_DOC(), accounts: [{ seq: "1", ameenNative: null }] }), /must be a number/);
  const p = proposeSypBaseline({
    cutoverDate: CUTOVER_DAY, corrections: new Map([["500", ["7777"]]]),
    accountsRaw: [sypAccount(0), { ...sypAccount(0), Seq: 501 }, { ...sypAccount(0), Seq: 502 }, usdAccount(0)],
    identityRows: [
      { entity: "party", status: "approved", edariId: "500", ameenId: "A-1" },
      { entity: "party", status: "approved", edariId: "501", ameenId: "A-2" },
      { entity: "party", status: "approved", edariId: "502", ameenId: "A-3" },
      { entity: "party", status: "approved", edariId: "600", ameenId: "A-4" },
    ],
    ameenFreeze: [
      { customer_guid: "a-1", code: "1", currency_code: "ل.س.", bal_native: 3000000, other_ccy_lines: 0 },
      { customer_guid: "a-2", code: "2", currency_code: "$", bal_native: 5, other_ccy_lines: 0 },
      { customer_guid: "a-3", code: "3", currency_code: "ل.س.", bal_native: 7, other_ccy_lines: 2 },
    ],
  });
  assert.deepEqual(p.doc.accounts.map((a) => [a.seq, a.ameenNative, a.corrections]), [["500", 3000000, ["7777"]]]);
  assert.deepEqual(p.held.map((h) => [h.seq, h.reason]), [["501", "ameen_account_not_syp"], ["502", "ameen_other_currency_lines"]]);
  assert.throws(() => parseSypBaseline(p.doc), /owner approval/, "a proposal is never usable before approval");
  // حسابات الكاش لا تدخل خط الأساس أصلاً (بالمعرّف).
  const noCash = proposeSypBaseline({
    cutoverDate: CUTOVER_DAY, excludeSeqs: new Set(["500"]), accountsRaw: [sypAccount(0)],
    identityRows: [{ entity: "party", status: "approved", edariId: "500", ameenId: "A-1" }],
    ameenFreeze: [{ customer_guid: "a-1", code: "1", currency_code: "ل.س.", bal_native: 3000000.0000004, other_ccy_lines: 0 }],
  });
  assert.equal(noCash.doc.accounts.length, 0);
  assert.equal(p.doc.accounts[0].ameenCurrency, "SYP");
});

test("ledger proof unit: verifySypBaseline counts post-cutover SYP lines only and refuses foreign ones", () => {
  const lines = [
    { date: "2026-12-09", voucher_no: "1", debit: true, amount: 10, currency: "0" },
    { date: "2026-12-10", voucher_no: "2", debit: true, amount: 500, currency: "2" },
  ];
  const ccy = { 0: "USD", 2: "SYP" };
  assert.deepEqual(verifySypBaseline(lines, { officialNative: 1500, baseline: { cutoverDate: CUTOVER_DAY, ameenNative: 1000, corrections: [] }, currencyByCurr: ccy }), { ok: true, claimedAtCutover: 1000 });
  assert.equal(verifySypBaseline([...lines, { date: "2026-12-11", voucher_no: "3", debit: false, amount: 1, currency: "0" }], { officialNative: 1500, baseline: { cutoverDate: CUTOVER_DAY, ameenNative: 1000, corrections: [] }, currencyByCurr: ccy }).reason, "foreign_currency_after_cutover");
  assert.equal(invoiceBalanceProofNative([], { docId: "1", accountCurrency: "EUR", officialNative: 0 }).reason, "account_currency_unknown");
});

// ─── قرارات عمر 2026-12-15 (الجولة الثانية) ───────────────────────────────────

const reprintLoaded = () => {
  const m = modesLib.defaultModes();
  const ed = { primary: "edari", shadow: null, cutoverAt: "2026-12-10T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-09T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "archive", "reprint"]) m.domains[d] = { ...ed };
  return { state: "ok", modes: modesLib.validateModes(m, { read: { verified: true, method: "test-only", evidence: "fixture" } }) };
};

test("SYP balance is rounded to the nearest lira on paper only; autoprint, reprint and A4 print the same numbers; internal value keeps full precision", async () => {
  // افتتاحي بكسر (كما في تقييم الإداري .76): 2,000,000.76 ⇒ السابق 2,000,001 والجديد 2,300,001 على الورق.
  const { ledger, accounts } = pureSyp();
  ledger[0] = { ...ledger[0], Am: 2000000.76 };
  const acc = accounts.map((a) => (a.Seq === 500 ? sypAccount(1800000.76) : a));
  const items = built(pureSales(), acc, ledger);
  const item = items.get("9101");
  const internal = invoiceBalanceAt(item, CASH);
  assert.ok(Math.abs(internal.previous - 2000000.76) < 1e-6 && Math.abs(internal.current - 2300000.76) < 1e-6, "internal precision lost");
  const auto = receiptOf(item);
  assert.deepEqual(bal(auto), [true, 2000001, 2300001]);
  const r = raw(pureSales(), acc, ledger);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syp-round-"));
  const out = await ER.prepareReceipt({
    snap: r, ref: r, mapping: MAPPING, number: 9101, now: Date.parse("2026-12-15T12:00:00Z"), loaded: reprintLoaded(), noBalance: CASH,
    requestId: "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a21", outFile: path.join(dir, "r.json"), ledgerMode: "off",
  });
  assert.deepEqual(bal(JSON.parse(fs.readFileSync(out.ReceiptPath, "utf8"))), bal(auto), "reprint differs from autoprint");
  const pm = edariOriginalInvoice({ edari: { canonical: item.canonical, partyAccount: item.partyAccount, itemName: () => "صنف" } }, { noBalance: CASH });
  assert.deepEqual([pm.customerBalanceFound, pm.customerPreviousBalance, pm.customerBalance], [true, 2000001, 2300001], "A4 differs from autoprint");
  // الدولار لا يُقرَّب لأقرب وحدة.
  const usdBal = { found: true, value: 120.37, current: 120.37, previous: 100.37 };
  assert.deepEqual(balanceForPrint(usdBal, { currency: "USD" }), usdBal);
  assert.equal(balanceForPrint({ found: false, unverified: true }, { currency: "SYP" }).found, false);
});

test("baseline file is protected: pinned SHA-256 required, any edit rejects the whole file (explicit reason, printing continues)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syp-base-"));
  const file = path.join(dir, "syp-balance-baseline.json");
  fs.writeFileSync(file, JSON.stringify(BASE_DOC()));
  const pin = sypBaselineSha256(fs.readFileSync(file));
  assert.equal(readSypBaseline(""), null);
  assert.throws(() => readSypBaseline(file), /pinned sha256 required/);
  assert.equal(readSypBaseline(file, { sha256: pin }).get("500").ameenNative, 3000000);
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  assert.deepEqual(bal(receiptOf(item, { sypBaseline: loadSypBaseline(file, { sha256: pin }) })), [true, 3000000, 3300000]);
  // تعديل غير مصرح به (رفع رصيد الأمين): البصمة لا تطابق ⇒ الملف كله مرفوض.
  fs.writeFileSync(file, JSON.stringify(BASE_DOC(["7777"], 3100000)));
  assert.throws(() => readSypBaseline(file, { sha256: pin }), /sha256 mismatch/);
  const logs = [];
  const rejected = loadSypBaseline(file, { sha256: pin, log: (m) => logs.push(m) });
  assert.match(logs[0], /syp baseline rejected: .*sha256 mismatch/);
  const b = invoiceBalanceAt(item, CASH, rejected);
  assert.deepEqual([b.found, b.unverified, b.reason], [false, true, "syp_baseline_file_rejected"]);
  // حساب ليرة بدفتر ليرة صافٍ وحساب دولار لا يتأثران بملف مرفوض.
  const p = pureSyp();
  assert.deepEqual(bal(receiptOf(built(pureSales(), p.accounts, p.ledger).get("9101"), { sypBaseline: rejected })), [true, 2000000, 2300000]);
});

test("approved correction is counted once: it must exist on the account, in SYP, dated on/after cutover; pre-cutover lines are never added twice", () => {
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  const reasonWith = (doc) => invoiceBalanceAt(item, CASH, parseSypBaseline(doc)).reason;
  assert.equal(reasonWith(BASE_DOC(["7777", "8888"])), "syp_baseline_correction_missing", "a correction that is not in the ledger");
  // التصحيح نفسه مؤرخاً قبل التحويل أو بالدولار ⇒ مرفوض.
  for (const [why, patch] of [["dated before cutover", { Date: "2026-12-09T00:00:00+03:00" }], ["not in SYP", { Curr: 0, Equal: 1, Am: 12.9 }]]) {
    const led = ledger.map((e) => (e.Num === 7777 ? { ...e, ...patch } : e));
    const it = built([sale(1, 9101, 500, 300000)], accounts, led).get("9101");
    assert.equal(invoiceBalanceAt(it, CASH, parseSypBaseline(BASE_DOC())).reason, "syp_baseline_correction_invalid", why);
  }
  // سطر ليرة قبل يوم التحويل (من التاريخ المنقول) داخل الرسمي والأمين معاً: لا يُجمع مرة ثانية.
  const extra = L({ Date: "2026-12-05T00:00:00+03:00", Am: 50000 });
  const acc2 = accounts.map((a) => (a.Seq === 500 ? sypAccount(a.CTot1 + 50000) : a));
  const it2 = built([sale(1, 9101, 500, 300000)], acc2, [extra, ...ledger]).get("9101");
  assert.deepEqual(bal(receiptOf(it2, { sypBaseline: parseSypBaseline(BASE_DOC(["7777"], 3050000)) })), [true, 3050000, 3350000]);
  assert.equal(invoiceBalanceAt(it2, CASH, parseSypBaseline(BASE_DOC())).reason, "syp_baseline_mismatch", "Ameen without the pre-cutover line");
});

test("USD accounts and invoice totals are unaffected by the SYP baseline (none, approved, or rejected)", () => {
  const ledger = [L({ Acc: 600, Date: "2026-12-11T00:00:00+03:00", Am: 100, Equal: 1, Curr: 0 }), L({ Acc: 600, Am: 320000, BillKind: 4, BillSeq: 1, BillNum: 9401 })];
  const item = built([sale(1, 9401, 600, 320000)], [usdAccount(120), cashAccount], ledger).get("9401");
  const rejected = new Map(); rejected.rejected = "test";
  const outs = [null, parseSypBaseline(BASE_DOC()), rejected].map((b) => receiptOf(item, { sypBaseline: b }));
  for (const r of outs) assert.deepEqual(bal(r), [true, 1600000, 1920000]);
  assert.equal(new Set(outs.map((r) => JSON.stringify({ ...r, Description: r.Description }))).size, 1, "receipt (totals, lines) changed with the baseline");
});
