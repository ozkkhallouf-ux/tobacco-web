// نوع كل سطر في دفتر زبائن الإداري (lineKinds v1) وبوابة اعتماده في المنتِج. بيانات وهمية فقط.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createLineKindClassifier, lineKindsVerified, resolveLineKinds, DEFAULT_MASTERS } = require("../lib/edari-line-kinds.js");
const crypto = require("node:crypto");
const adapterDefaults = require("../adapters/edari-odbc/adapter.js").DEFAULT_MASTERS;
const { buildEdariMovementRows } = require("../lib/edari-movement-rows.js");
const { produceReports } = require("../workers/edari-report-producer.js");
const { lineKindsEvidence } = require("../workers/edari-line-kinds-evidence.js");
const MAPPING = require("../config/edari-odbc.mapping.json");
const idmap = require("../lib/identity-map.js");

// الشجرة: 7 الصناديق، 44 المصاريف، 82 الزبائن، 31 الموردون.
const acc = (id, code, ancestors) => ({ account_id: id, code, ancestors });
const accounts = [
  acc("701", "132", ["7"]), acc("702", "4113", ["7"]),
  acc("4401", "4111", ["44"]), acc("4402", "4115", ["44"]),
  acc("3400", "34", ["3"]), acc("3330", "333", ["3"]),
  acc("4100", "41", ["4"]),
  acc("8201", "1101", ["82"]), acc("8202", "1102", ["82"]), acc("3101", "2201", ["31"]),
];
const parties = [{ partyId: "8201", kind: "customer" }, { partyId: "8202", kind: "customer" }, { partyId: "3101", kind: "supplier" }];
const heads = [
  { doc_id: "500", book_code: "4:1" }, { doc_id: "501", book_code: "5:1" },
  { doc_id: "502", book_code: "1:0" }, { doc_id: "503", book_code: "2:0" }, { doc_id: "504", book_code: "6:0" },
];
let n = 0;
const E = (o) => ({ entryId: String(++n), date: "2026-12-10", billKind: 0, billSeq: null, voucherNo: `v${n}`, contraId: null, amountUsd: 10, ...o });
const mapping = { ...MAPPING, lineKinds: { verified: true, evidence: "test" } };

function cases() {
  n = 0;
  return [
    // فاتورة بيع 500: مدين على الزبون مقابل المبيعات، دفعة نقدية، حسم الرأس على 4111.
    [E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 100 }), "sale"],
    [E({ accountId: "8201", debit: false, contraId: "701", billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 60 }), "sale_payment"],
    [E({ accountId: "8201", debit: false, contraId: "4401", billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 5 }), "discount"],
    // مرتجع 501، شراء 502 ودفعته، مرتجع شراء 503، إخراج مخزون 504.
    [E({ accountId: "8201", debit: false, contraId: "4100", billKind: 5, billSeq: "501", voucherNo: "f501" }), "return"],
    [E({ accountId: "3101", debit: false, contraId: "4100", billKind: 1, billSeq: "502", voucherNo: "f502" }), "purchase"],
    [E({ accountId: "3101", debit: true, contraId: "701", billKind: 1, billSeq: "502", voucherNo: "f502" }), "purchase_payment"],
    [E({ accountId: "3101", debit: true, contraId: "4100", billKind: 2, billSeq: "503", voucherNo: "f503" }), "purchase_return"],
    [E({ accountId: "8201", debit: true, contraId: "4100", billKind: 6, billSeq: "504", voucherNo: "f504" }), "adjustment"],
    // فاتورة بلا رأس في اللقطة ⇒ unknown، لا تخمين.
    [E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "999", voucherNo: "f999" }), "unknown"],
    // سندات: قبض زبون، قبض مورد، صرف، فروقات صندوق، حسم يدوي، تدوير، نقل دين، مصروف، حساب آخر.
    [E({ accountId: "8201", debit: false, contraId: "701" }), "payment"],
    [E({ accountId: "3101", debit: false, contraId: "701" }), "other"],
    [E({ accountId: "3101", debit: true, contraId: "701" }), "payment_out"],
    [E({ accountId: "8201", debit: false, contraId: "702" }), "adjustment"],
    [E({ accountId: "8201", debit: false, contraId: "3400" }), "discount"],
    [E({ accountId: "8201", debit: true, contraId: "3330" }), "adjustment"],
    [E({ accountId: "8201", debit: false, contraId: "8202" }), "debt_transfer"],
    [E({ accountId: "8201", debit: true, contraId: "4402" }), "adjustment"],
    [E({ accountId: "8201", debit: true, contraId: "4100" }), "other"],
    // مقابل غير موجود في الدليل ⇒ unknown.
    [E({ accountId: "8201", debit: true, contraId: "9999" }), "unknown"],
  ];
}

test("line kinds: invoice lines by head book + side + contra; vouchers by contra (no remarks, no guessing)", () => {
  const cs = cases();
  const ledger = cs.map(([e]) => e);
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  for (const [e, want] of cs) assert.equal(classify(e), want, `entry ${e.entryId} (${e.accountId} ${e.debit ? "Dr" : "Cr"} ${e.contraId} bill ${e.billSeq})`);
});

test("line kinds: compound voucher without contra ⇒ cash only if an opposite cash line exists in the same voucher", () => {
  n = 100;
  const paid = E({ accountId: "8201", debit: false, voucherNo: "c1", amountUsd: 30 });
  const box = E({ accountId: "701", debit: true, voucherNo: "c1", amountUsd: 30 });
  const sameSide = E({ accountId: "8202", debit: false, voucherNo: "c2", amountUsd: 30 });
  const boxSameSide = E({ accountId: "701", debit: false, voucherNo: "c2", amountUsd: 30 });
  const lonely = E({ accountId: "8201", debit: true, voucherNo: "c3" });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [paid, box, sameSide, boxSameSide, lonely], mapping });
  assert.equal(classify(paid), "payment");
  assert.equal(classify(sameSide), "unknown", "a cash line on the same side is not a payment");
  assert.equal(classify(lonely), "unknown");
});

test("line kinds: invoice discount without contra needs the 4111 line of the same amount in the same bill", () => {
  n = 200;
  const disc = E({ accountId: "8201", debit: false, billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 7 });
  const exp = E({ accountId: "4401", debit: true, billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 7 });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [disc, exp], mapping });
  assert.equal(classify(disc), "discount");
  const other = E({ accountId: "8201", debit: false, billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 8 });
  assert.equal(createLineKindClassifier({ accounts, parties, heads, ledger: [other, exp], mapping })(other), "unknown");
});

test("line kinds: a bill with a payment and an invoice discount (no contra) keeps the discount a discount", () => {
  n = 300;
  const B = (o) => E({ billKind: 4, billSeq: "500", voucherNo: "f500", ...o });
  const sale = B({ accountId: "8201", debit: true, amountUsd: 100 });
  const disc = B({ accountId: "8201", debit: false, amountUsd: 5 });
  const exp = B({ accountId: "4401", debit: true, amountUsd: 5 });
  const paid = B({ accountId: "8201", debit: false, amountUsd: 60 });
  const box = B({ accountId: "701", debit: true, amountUsd: 60 });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [sale, disc, exp, paid, box], mapping });
  assert.equal(classify(disc), "discount", "a cash line elsewhere in the bill is not evidence for the discount line");
  assert.equal(classify(paid), "sale_payment");
  assert.equal(classify(sale), "sale");
  // بلا سطر 4111: الحسم لا يُنسب للصندوق (المبلغ لا يطابق) ⇒ unknown لا sale_payment.
  const noExp = createLineKindClassifier({ accounts, parties, heads, ledger: [sale, disc, paid, box], mapping });
  assert.equal(noExp(disc), "unknown");
  assert.equal(noExp(paid), "sale_payment");
  // صندوق وحسم بالمبلغ نفسه معاً ⇒ ملتبس ⇒ unknown.
  const d2 = B({ accountId: "8201", debit: false, amountUsd: 5 });
  const e2 = B({ accountId: "4401", debit: true, amountUsd: 5 });
  const b2 = B({ accountId: "701", debit: true, amountUsd: 5 });
  const amb = createLineKindClassifier({ accounts, parties, heads, ledger: [d2, e2, b2], mapping });
  assert.equal(amb.contraClass(d2), "ambiguous");
  assert.equal(amb(d2), "unknown");
});

test("line kinds: compound receipt from several customers matches the cash total; a partial cash line is no evidence", () => {
  n = 400;
  const a = E({ accountId: "8201", debit: false, voucherNo: "m1", amountUsd: 30 });
  const b = E({ accountId: "8202", debit: false, voucherNo: "m1", amountUsd: 20 });
  const box = E({ accountId: "701", debit: true, voucherNo: "m1", amountUsd: 50 });
  const c = E({ accountId: "8201", debit: false, voucherNo: "m2", amountUsd: 30 });
  const part = E({ accountId: "701", debit: true, voucherNo: "m2", amountUsd: 10 });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [a, b, box, c, part], mapping });
  assert.equal(classify(a), "payment");
  assert.equal(classify(b), "payment");
  assert.equal(classify(c), "unknown");
});

test("line kinds: a receipt from Edari's voucher unit (BillKind 1/2, no head) is a voucher, not a purchase line", () => {
  n = 500;
  // سند قبض من وحدة السندات: BillKind 1 وBillSeq بلا رأس في File15n، مقابله صندوق.
  const rcpt = E({ accountId: "8201", debit: false, contraId: "701", billKind: 1, billSeq: "9001", voucherNo: "s1", amountUsd: 40 });
  // سند قبض مركب بلا مقابل من الوحدة نفسها (BillKind 2): الصندوق في السند نفسه بالمبلغ نفسه.
  const rc2 = E({ accountId: "8202", debit: false, billKind: 2, billSeq: "9002", voucherNo: "s2", amountUsd: 25 });
  const box2 = E({ accountId: "701", debit: true, billKind: 2, billSeq: "9002", voucherNo: "s2", amountUsd: 25 });
  // فاتورة شراء حقيقية لها رأس (502) تبقى فاتورة؛ وفاتورة بيع بلا رأس تبقى unknown.
  const purchase = E({ accountId: "3101", debit: false, contraId: "4100", billKind: 1, billSeq: "502", voucherNo: "f502" });
  const saleNoHead = E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "9003", voucherNo: "f9003" });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [rcpt, rc2, box2, purchase, saleNoHead], mapping });
  assert.equal(classify(rcpt), "payment");
  assert.equal(classify(rc2), "payment");
  assert.equal(classify(purchase), "purchase");
  assert.equal(classify(saleNoHead), "unknown");
  assert.equal(classify.isVoucher(rcpt), true);
  assert.equal(classify.isVoucher(purchase), false);
  assert.equal(classify.bookOf(rcpt), null);
});

test("line kinds: an owner-listed opening voucher is opening; unlisted vouchers and invoice lines keep their rules", () => {
  n = 0;
  const open = E({ accountId: "8201", debit: true, voucherNo: "10960", amountUsd: 5000 });
  const openOther = E({ accountId: "8202", debit: false, voucherNo: "10960", amountUsd: 5000 });
  const notListed = E({ accountId: "8201", debit: true, voucherNo: "10961", amountUsd: 5000 });
  const bill = E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "500", voucherNo: "10960", amountUsd: 100 });
  const ledger = [open, openOther, notListed, bill];
  const listed = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds, openingVouchers: ["10960"] } } });
  assert.deepEqual(ledger.map(listed), ["opening", "opening", "unknown", "sale"]);
  const none = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  assert.deepEqual(ledger.map(none), ["unknown", "unknown", "unknown", "sale"]);
  assert.deepEqual(MAPPING.lineKinds.openingVouchers, ["10960", "10961", "10999", "11001", "11002", "11003"], "only the owner-approved opening vouchers");
});

test("line kinds: owner line overrides fill only unresolved voucher lines, by date + code + side + amount; conflicts stay unknown", () => {
  n = 0;
  const unresolved = E({ accountId: "8201", debit: false, voucherNo: "11148", amountUsd: 15300 });
  const proven = E({ accountId: "8202", debit: false, contraId: "701", voucherNo: "11149", amountUsd: 500 });
  const otherSide = E({ accountId: "8201", debit: true, voucherNo: "11148", amountUsd: 15300 });
  const conflict = E({ accountId: "8202", debit: false, voucherNo: "11150", amountUsd: 30 });
  const bill = E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 100 });
  const ledger = [unresolved, proven, otherSide, conflict, bill];
  const lineOverrides = [
    { date: "2026-12-10", accountCode: "1101", side: "credit", amountUsd: 15300, kind: "payment" },
    { date: "2026-12-10", accountCode: "1102", side: "credit", amountUsd: 500, kind: "debt_transfer" },
    { date: "2026-12-10", accountCode: "1102", side: "credit", amountUsd: 30, kind: "payment" },
    { date: "2026-12-10", accountCode: "1102", side: "credit", amountUsd: 30, kind: "debt_transfer" },
    { date: "2026-12-10", accountCode: "1101", side: "debit", amountUsd: 100, kind: "adjustment" },
  ];
  const c = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds, lineOverrides } } });
  assert.deepEqual(ledger.map(c), ["payment", "payment", "unknown", "unknown", "sale"]);
  assert.throws(() => createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { lineOverrides: [{ date: "2026-12-10", accountCode: "1101", side: "credit", amountUsd: 1, kind: "unknown" }] } } }), /bad line override/);
});

test("line kinds: an evidenced debt transfer counts only toward a customer or supplier line of the same amount (owner option A)", () => {
  n = 0;
  // 11187: 8201 دائن 500 ومقابله مورد 3101 مدين 500 في القيد المركب نفسه ⇒ نقل دين.
  const toParty = E({ accountId: "8201", debit: false, voucherNo: "11187", amountUsd: 500 });
  const party = E({ accountId: "3101", debit: true, voucherNo: "11187", amountUsd: 500 });
  // 11150: 8202 دائن 40، ومقابله مصروف 4402 مدين 40 ⇒ يبقى غير محسوم.
  const toExpense = E({ accountId: "8202", debit: false, voucherNo: "11150", amountUsd: 40 });
  const expense = E({ accountId: "4402", debit: true, voucherNo: "11150", amountUsd: 40 });
  const ledger = [toParty, party, toExpense, expense];
  const lineOverrides = [
    { date: "2026-12-10", accountCode: "1101", side: "credit", amountUsd: 500, kind: "debt_transfer" },
    { date: "2026-12-10", accountCode: "1102", side: "credit", amountUsd: 40, kind: "debt_transfer" },
  ];
  const c = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds, lineOverrides } } });
  assert.equal(c(toParty), "debt_transfer");
  assert.equal(c(toExpense), "unknown");
  // تأكيد المالك نصاً (سطر المقابل مجمّع في الإداري) يقبل النقل؛ بلا سبب مكتوب يُرفض الإعداد.
  const confirmed = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds,
    lineOverrides: [{ ...lineOverrides[1], ownerConfirmed: "owner 2026-12-13: transfer to his company account" }] } } });
  assert.equal(confirmed(toExpense), "debt_transfer");
  assert.throws(() => createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { lineOverrides: [{ ...lineOverrides[1], ownerConfirmed: " " }] } } }), /ownerConfirmed/);
  assert.throws(() => createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { lineOverrides: [{ ...lineOverrides[1], kind: "payment", ownerConfirmed: "x" }] } } }), /ownerConfirmed/);
});

test("line kinds: a debt moved to a listed employee account under the supplier tree is settle-only, not a transfer (owner 2026-12-13)", () => {
  n = 0;
  const toEmployee = E({ accountId: "8201", debit: false, contraId: "3101", voucherNo: "11450", amountUsd: 9.68 });
  const employee = E({ accountId: "3101", debit: true, contraId: "8201", voucherNo: "11450", amountUsd: 9.68 });
  const ledger = [toEmployee, employee];
  const plain = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  assert.equal(plain(toEmployee), "debt_transfer");
  const listed = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds, employeeParties: ["3101"] } } });
  assert.equal(listed(toEmployee), "adjustment");
  // دليل الأمين بنقل دين لا يتجاوز القائمة: المقابل ليس زبوناً ولا مورداً.
  const compound = [E({ accountId: "8201", debit: false, voucherNo: "11451", amountUsd: 50 }), E({ accountId: "3101", debit: true, voucherNo: "11451", amountUsd: 50 })];
  const lineOverrides = [{ date: "2026-12-10", accountCode: "1101", side: "credit", amountUsd: 50, kind: "debt_transfer" }];
  const c = createLineKindClassifier({ accounts, parties, heads, ledger: compound, mapping: { ...mapping, lineKinds: { ...mapping.lineKinds, employeeParties: [{ seq: "3101" }], lineOverrides } } });
  assert.equal(c(compound[0]), "unknown");
});

test("line kinds: the shipped employee list holds Edari account numbers only", () => {
  assert.ok(MAPPING.lineKinds.employeeParties.length > 0);
  for (const x of MAPPING.lineKinds.employeeParties) assert.match(x, /^\d+$/);
});

test("line kinds: default cash/expense masters are the adapter's own", () => {
  assert.deepEqual(DEFAULT_MASTERS.cash, adapterDefaults.cash);
  assert.deepEqual(DEFAULT_MASTERS.expenses, adapterDefaults.expenses);
});

test("line kinds gate: only an evidenced verified flag enables v1", () => {
  assert.equal(lineKindsVerified(MAPPING), true, "owner-approved activation with device evidence");
  assert.equal(lineKindsVerified({ lineKinds: { verified: true } }), false, "verified without evidence is refused");
  assert.equal(lineKindsVerified({ lineKinds: { verified: true, evidence: "x" } }), true);
});

test("line kinds overrides file: pinned SHA-256 or no line kinds at all (fail closed)", () => {
  const rows = [{ date: "2026-12-01", kind: "payment", side: "credit", amountUsd: 10, accountCode: "1211001" }];
  const text = JSON.stringify(rows);
  const sha = crypto.createHash("sha256").update(text, "utf8").digest("hex");
  const base = { lineKinds: { verified: true, evidence: "x" } };
  assert.equal(resolveLineKinds({ lineKinds: { verified: false } }, text).reason, "not_verified");
  assert.deepEqual(resolveLineKinds(base, null).enabled, true, "no pin = mapping rules alone, as before");
  const pinned = { lineKinds: { ...base.lineKinds, overridesSha256: sha.toUpperCase() } };
  assert.equal(resolveLineKinds(pinned, null).reason, "overrides_missing");
  assert.equal(resolveLineKinds(pinned, text + " ").reason, "overrides_hash_mismatch");
  const ok = resolveLineKinds(pinned, "\uFEFF" + text);
  assert.equal(ok.enabled, true);
  assert.equal(ok.rows, 1);
  assert.equal(ok.mapping.lineKinds.lineOverrides.length, 1);
  const bad = JSON.stringify([{ date: "2026-12-01", kind: "nope", side: "credit", amountUsd: 10, accountCode: "1" }]);
  const badPin = crypto.createHash("sha256").update(bad, "utf8").digest("hex");
  assert.equal(resolveLineKinds({ lineKinds: { ...base.lineKinds, overridesSha256: badPin } }, bad).reason, "overrides_invalid");
  assert.match(MAPPING.lineKinds.overridesSha256, /^[0-9a-f]{64}$/, "verified mapping pins the device overrides file");
  assert.equal(resolveLineKinds(MAPPING, null).reason, "overrides_missing", "the committed mapping without the device file stays off");
});

test("movement rows: a classifier sets lineKind on every movement and the v1 marker; none keeps the old shape", () => {
  const cs = cases().filter(([e]) => e.accountId === "8201");
  const ledger = cs.map(([e]) => e);
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  const base = { parties: [{ partyId: "8201", code: "1101", name: "زبون", kind: "customer" }], balances: [{ accountId: "8201", balance: 0 }], ledger, mapResult: idmap.validateMap([]), now: Date.parse("2026-12-12T00:00:00Z"), native: true };
  const withKinds = buildEdariMovementRows({ ...base, classify });
  assert.equal(withKinds.ok, true, JSON.stringify(withKinds.problems));
  assert.equal(withKinds.summary.lineKinds, "v1");
  assert.equal(withKinds.summary.billLinks, null);
  const got = new Map(withKinds.items[0].movements.map((m, i) => [i, m.lineKind]));
  assert.equal(got.size, cs.length);
  assert.ok([...got.values()].every((k) => k), "every movement carries a kind");
  const plain = buildEdariMovementRows(base);
  assert.equal(plain.summary.lineKinds, null);
  assert.ok(plain.items[0].movements.every((m) => m.lineKind === ""));
});

test("line kinds: an owner split override turns one Edari line into the Ameen parts (payment + adjustment), sum exact, balance ends on the line", () => {
  n = 0;
  // 11187: الخيال دائن 7,628 في قيد مركب = في الأمين 7,500 دفعة + 128 تسوية «سحب ابو زياد».
  const split = E({ accountId: "8201", debit: false, voucherNo: "11187", amountUsd: 7628 });
  const sale = E({ accountId: "8201", debit: true, contraId: "4100", billKind: 4, billSeq: "500", voucherNo: "f500", amountUsd: 10000, date: "2026-12-09" });
  const ledger = [sale, split];
  const lineOverrides = [{ date: "2026-12-10", accountCode: "1101", side: "credit", amountUsd: 7628, kind: "payment",
    parts: [{ kind: "payment", amountUsd: 7500 }, { kind: "adjustment", amountUsd: 128 }] }];
  const lk = { ...mapping.lineKinds, lineOverrides };
  const c = createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: lk } });
  assert.deepEqual(c.partsOf(split), [{ kind: "payment", amountUsd: 7500 }, { kind: "adjustment", amountUsd: 128 }]);
  assert.equal(c.partsOf(sale), null, "invoice lines are never split");
  const rows = buildEdariMovementRows({ parties: [{ partyId: "8201", code: "1101", name: "زبون", kind: "customer" }], balances: [{ accountId: "8201", balance: 2372 }],
    ledger, mapResult: idmap.validateMap([]), now: Date.parse("2026-12-12T00:00:00Z"), native: true, classify: c });
  const mv = rows.items[0].movements;
  assert.deepEqual(mv.map((m) => [m.lineKind, m.debit, m.credit, m.balance]), [["sale", 10000, 0, 10000], ["payment", 0, 7500, 2500], ["adjustment", 0, 128, 2372]]);
  const bad = (parts) => () => createLineKindClassifier({ accounts, parties, heads, ledger, mapping: { ...mapping, lineKinds: { lineOverrides: [{ ...lineOverrides[0], parts }] } } });
  assert.throws(bad([{ kind: "payment", amountUsd: 7500 }, { kind: "adjustment", amountUsd: 100 }]), /parts/, "parts must sum to the line");
  assert.throws(bad([{ kind: "payment", amountUsd: 7628 }]), /parts/, "a split has at least two parts");
  assert.throws(bad([{ kind: "debt_transfer", amountUsd: 7500 }, { kind: "adjustment", amountUsd: 128 }]), /parts/, "a debt transfer needs its own party line");
});

const T = "2026-12-12T15:00:00+03:00";
function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-lk-"));
  const L = (Seq, Acc, Two, Dept, Am, extra = {}) => ({ Seq, Num: `v${Seq}`, Date: "2026-12-10", Acc, Two, Dept, Am, Equal: 1, Curr: "1", BillKind: 0, BillSeq: null, BillNum: null, Exp1: "", UnPosted: false, DtCreated: T, DtModified: T, ...extra });
  const raw = {
    items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 1 }],
    accounts_raw: [
      { Seq: 7, Num: "13", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 1 },
      { Seq: 701, Num: "132", Name1: "صندوق", Master: 7, Acur: 0, SubCount: 0, Tot1: 60, Tot2: 0 },
      { Seq: 4100, Num: "41", Name1: "المبيعات", Master: 0, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 100 },
      { Seq: 8201, Num: "1101", Name1: "زبون", Master: 82, Acur: 0, SubCount: 0, Tot1: 100, Tot2: 60 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 1 }],
    ledger_raw: [
      L(1, 8201, 4100, true, 100, { Num: "f500", BillKind: 4, BillSeq: 500, BillNum: 7000 }),
      L(2, 4100, 8201, false, 100, { Num: "f500", BillKind: 4, BillSeq: 500, BillNum: 7000 }),
      L(3, 8201, 701, false, 60),
      L(4, 701, 8201, true, 60),
    ],
    invoice_heads_raw: [{ Seq: 500, Num: 7000, Kind: 4, Book: 1, Date: "2026-12-10", Two: 8201, curr: "1", Equa: 1, Total: 100, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "" }],
    invoice_lines_changed: [{ BillSeq: 500, Seq: 1, Mat: 10, OUnt: "1", Quant: 20, Price: 5, Mst: 1, OCurAvrg: 4, OBonus: 0, Kind: 4, DtCreated: T, DtModified: T }],
  };
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: T, finishedAt: T, queries }));
  return dir;
}

test("producer: line kinds only with the verified mapping; evidence tool aggregates without names or ids", async () => {
  const dir = snapshot();
  const now = Date.parse(T);
  const off = await produceReports({ snapshotDir: dir, identityRows: [], date: "2026-12-12", now });
  assert.equal(off.summary.customerMovements.ok, true, JSON.stringify(off.summary.customerMovements));
  assert.equal(off.movements.summary.lineKinds, null);
  const on = await produceReports({ snapshotDir: dir, identityRows: [], date: "2026-12-12", now, mapping });
  assert.equal(on.movements.summary.lineKinds, "v1");
  assert.deepEqual(on.movements.items[0].movements.map((m) => m.lineKind), ["sale", "payment"]);
  assert.deepEqual(on.summary.lineKinds, { enabled: true, reason: null, overridesSha256: null, overrides: null });
  const pinned = { ...mapping, lineKinds: { ...mapping.lineKinds, overridesSha256: "0".repeat(64) } };
  const closed = await produceReports({ snapshotDir: dir, identityRows: [], date: "2026-12-12", now, mapping: pinned, lineOverridesText: "[]" });
  assert.equal(closed.summary.customerMovements.ok, true, "statements still publish");
  assert.equal(closed.movements.summary.lineKinds, null, "a wrong overrides file turns line kinds off, never partial");
  assert.equal(closed.summary.lineKinds.reason, "overrides_hash_mismatch");

  const ev = await lineKindsEvidence({ snapshotDir: dir, now });
  assert.equal(ev.lines, 2);
  assert.deepEqual(ev.checks, { billKindMismatch: 0, billNoHead: 0, voucherUnitLines: 0 });
  assert.deepEqual(Object.keys(ev.kinds), ["payment", "sale"]);
  assert.equal(ev.accountsWithMaterialUnresolved, 0);
  assert.deepEqual(ev.unresolvedDocs, []);
  const trial = await lineKindsEvidence({ snapshotDir: dir, now, openingVouchers: ["v3"] });
  assert.deepEqual(trial.openingVouchers, ["v3"]);
  assert.deepEqual(Object.keys(trial.kinds), ["opening", "sale"], "a candidate list is tried without editing the mapping");
  const text = JSON.stringify(ev);
  assert.ok(!text.includes("زبون") && !text.includes("8201"), "no party names or account ids in the evidence");
});

test("line kinds: a voucher-unit receipt (ForBill 2) whose BillSeq collides with an invoice head is still a voucher", () => {
  n = 600;
  const rcpt = E({ accountId: "8201", debit: false, contraId: "701", billKind: 1, billSeq: "502", forBill: 2, voucherNo: "s51", amountUsd: 3500 });
  const purchase = E({ accountId: "3101", debit: false, contraId: "4100", billKind: 1, billSeq: "502", forBill: 1, voucherNo: "f502" });
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger: [rcpt, purchase], mapping });
  assert.equal(classify.isVoucher(rcpt), true);
  assert.equal(classify(rcpt), "payment");
  assert.equal(classify.bookOf(rcpt), null);
  assert.equal(classify.isVoucher(purchase), false);
  assert.equal(classify(purchase), "purchase");
});
