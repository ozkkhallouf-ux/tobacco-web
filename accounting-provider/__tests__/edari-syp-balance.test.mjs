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
const { edariOriginalInvoice } = require("../../tools/manual-a4-print/lib/edari-source.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const PRINT = {
  unitByOUnt: { 0: "unit1", 1: "unit1", 2: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 0: "USD", 2: "SYP" },
  amountsIn: "invoice", paidField: "none", extraField: "none",
  retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 }, displayCarton: true,
};
const MAPPING = { books: mappingFile.books, print: PRINT, ledgerIncludesUnposted: true };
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
const sale = (seq, num, party, total, o = {}) => [head({ Seq: seq, Num: num, Two: party, Total: total, ...o }), [line({ Seq: seq * 10, BillSeq: seq, Price: total / 2, ...o.line })]];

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
  const reprint = ER.reprintBalance(later.get("9101"), CASH);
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

const reprintLoaded = () => {
  const m = modesLib.defaultModes();
  const ed = { primary: "edari", shadow: null, cutoverAt: "2026-12-10T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-09T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "archive", "reprint"]) m.domains[d] = { ...ed };
  return { state: "ok", modes: modesLib.validateModes(m, { read: { verified: true, method: "test-only", evidence: "fixture" } }) };
};

// ─── حساب ليرة بتاريخ منقول بأسطر دولار (حالة التحويل) ───────────────────────
// قرار عمر 2026-12-15 مساءً: الرصيد الرسمي بعملة الحساب في الإداري (CTot1 − CTot2) هو المرجع كما هو، ومطابقة النقل
// مع الأمين ليست شرطاً لإظهاره. التاريخ المنقول: سطر دولار يقيّمه الإداري بالسعر الأساسي الثابت (15,500) داخل CTot.
// بعد التحويل: فاتورة 300,000 ثم دفعة −1,000,000. CTot الآن = 3,200,000 + 300,000 − 1,000,000 = 2,500,000.
const migrated = () => {
  const ledger = [
    L({ Date: "2026-11-30T00:00:00+03:00", Am: 206.4516, Equal: 1, Curr: 0 }), // 206.45$ × 15,500 ≈ 3,200,000 في CTot
    ...invLines(1, 9101, 500, 300000),
    L({ Date: "2026-12-13T00:00:00+03:00", Dept: false, Am: 1000000 }),
  ];
  return { ledger, accounts: [sypAccount(2500000), cashAccount] };
};

test("migrated SYP history (USD lines before the invoice): the Edari SYP balance prints as-is, no Ameen condition, no rate", () => {
  const { ledger, accounts } = migrated();
  const item = built([sale(1, 9101, 500, 300000)], accounts, ledger).get("9101");
  const docs = renderDocuments(item, { itemName: () => "صنف", requireProof: true, noBalance: CASH });
  // عند الفاتورة: CTot الآن 2,500,000 + الدفعة اللاحقة 1,000,000 = 3,500,000 بعد الفاتورة، و3,200,000 قبلها.
  assert.deepEqual(bal(docs.receipt), [true, 3200000, 3500000]);
  assert.equal(docs.receipt.Description, "-");
  assert.equal(docs.balance.unverified, undefined);
  assert.equal(item.partyAccount.atInvoiceNative.needsBaseline, undefined);
});

test("daily exchange rate changes never move an SYP debt: same balances whatever the rates of later invoices and payments", () => {
  const { ledger, accounts } = pureSyp();
  const base = bal(receiptOf(built(pureSales(), accounts, ledger).get("9101")));
  // كل الأسطر اللاحقة بأسعار يوم مختلفة (حتى 1 كما في حادثة 15/12)، ورأس الفاتورة الثانية بسعر آخر: الدين بالليرة لا يتغيّر.
  for (const eq of [1 / 15925, 1 / 30000, 1]) {
    const led = ledger.map((e, i) => (i >= 2 ? { ...e, Equal: eq } : e));
    const sales = pureSales().map((x, i) => (i === 1 ? sale(2, 9102, 500, 500000, { Date: "2026-12-14T00:00:00+03:00", Equa: eq }) : x));
    const items = built(sales, accounts, led);
    assert.deepEqual(bal(receiptOf(items.get("9101"))), base, `rate ${eq}`);
    assert.deepEqual(bal(receiptOf(items.get("9102"))), [true, 1300000, 1800000], `rate ${eq}`);
  }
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
  // حساب ليرة بسطر دولار بعد الفاتورة: لا أثر مثبت له بالليرة ⇒ تعذّر التحقق، لا تخمين سعر.
  const ledger = [...invLines(1, 9101, 500, 300000), L({ Date: "2026-12-13T00:00:00+03:00", Dept: false, Am: 10, Equal: 1, Curr: 0 })];
  const r = raw([sale(1, 9101, 500, 300000)], [sypAccount(140000), cashAccount], ledger);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syp-reprint-"));
  const out = await ER.prepareReceipt({
    snap: r, ref: r, mapping: MAPPING, number: 9101, now: Date.parse("2026-12-15T12:00:00Z"), loaded: reprintLoaded(), noBalance: CASH,
    requestId: "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a12", outFile: path.join(dir, "r.json"), ledgerMode: "off",
  });
  assert.equal(out.Status, "ready");
  assert.equal(out.BalanceUnverified.reason, "foreign_currency_after_invoice");
  assert.equal(out.BalanceUnverified.partySeq, "500");
  const receipt = JSON.parse(fs.readFileSync(out.ReceiptPath, "utf8"));
  assert.equal(receipt.BalanceFound, false);
  assert.equal(receipt.Description, UNVERIFIED_NOTICE);
});

test("A4 original invoice uses the same balance (SYP invoice in SYP, migrated history too)", () => {
  const { ledger, accounts } = pureSyp();
  const item = built(pureSales(), accounts, ledger).get("9101");
  const pm = edariOriginalInvoice({ edari: { canonical: item.canonical, partyAccount: item.partyAccount, itemName: () => "صنف" } }, { noBalance: CASH });
  assert.equal(pm.customerBalanceFound, true);
  assert.equal(pm.customerBalance, 2300000);
  assert.equal(pm.customerPreviousBalance, 2000000);
  const mig = migrated();
  const item2 = built([sale(1, 9101, 500, 300000)], mig.accounts, mig.ledger).get("9101");
  const pm2 = edariOriginalInvoice({ edari: { canonical: item2.canonical, partyAccount: item2.partyAccount, itemName: () => "صنف" } }, { noBalance: CASH });
  assert.deepEqual([pm2.customerBalanceFound, pm2.customerPreviousBalance, pm2.customerBalance], [true, 3200000, 3500000]);
});

// ─── قرارات عمر 2026-12-15 (الجولة الثانية) ───────────────────────────────────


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

test("USD accounts and invoice totals are unaffected by SYP accounts' rules", () => {
  const ledger = [L({ Acc: 600, Date: "2026-12-11T00:00:00+03:00", Am: 100, Equal: 1, Curr: 0 }), L({ Acc: 600, Am: 320000, BillKind: 4, BillSeq: 1, BillNum: 9401 })];
  const item = built([sale(1, 9401, 600, 320000)], [usdAccount(120), cashAccount], ledger).get("9401");
  assert.equal(item.partyAccount.currency, "USD");
  assert.deepEqual(bal(receiptOf(item)), [true, 1600000, 1920000]);
  const b = invoiceBalanceAt(item, CASH);
  assert.equal(b.accountCurrency, "USD");
  // عملة حساب غير معروفة ⇒ لا رصيد مخترع.
  assert.equal(invoiceBalanceProofNative([], { docId: "1", accountCurrency: "EUR", officialNative: 0 }).reason, "account_currency_unknown");
});
