// صفوف أرصدة الإداري بشكل استعلام الأمين: بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariBalanceRows } = require("../lib/edari-balance-rows.js");
const idmap = require("../lib/identity-map.js");

const ev = [{ kind: "code", ref: "ameen account code = edari account code" }, { kind: "balance_match", ref: "same balance at cut-off" }];
const row = (ameenId, edariId) => ({ entity: "party", ameenId, edariId, status: "approved", cardinality: "one_to_one", evidence: ev, approvedBy: "owner", approvedAt: "2026-12-02T20:00:00Z" });
const parties = [
  { partyId: "8201", code: "1101", name: "زبون أ", kind: "customer" },
  { partyId: "3101", code: "2201", name: "مورد", kind: "supplier" },
  { partyId: "8202", code: "1102", name: "زبون قديم", kind: "customer" },
];
const balances = [{ accountId: "8201", balance: 450 }, { accountId: "3101", balance: -200 }, { accountId: "8202", balance: 0 }];
const E = (o) => ({ billKind: 0, contraId: null, remarks: null, voucherNo: o.entryId, ...o });
const ledger = [
  E({ entryId: "1", accountId: "8201", date: "2026-12-01", debit: true, amountUsd: 500, billKind: 4, contraId: null }),
  E({ entryId: "2", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 40, contraId: "701", remarks: "قبض" }),
  E({ entryId: "3", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 10, contraId: "34" }),
  E({ entryId: "4", accountId: "8201", date: "2026-07-01", debit: false, amountUsd: 5, contraId: "701" }),
  E({ entryId: "5", accountId: "3101", date: "2026-12-02", debit: true, amountUsd: 70, contraId: "701" }),
];
const ameenParties = [
  { customerGuid: "G-A", customerAccountGuid: "AC-A", name: "زبون أ", creditLimit: 400 },
  { customerGuid: "g-s", customerAccountGuid: "ac-s", name: "مورد", creditLimit: 0 },
];
const base = () => ({ parties, balances, ledger, cashAccountIds: ["701"], ameenParties, mapResult: idmap.validateMap([row("g-a", "8201"), row("g-s", "3101")]), now: Date.parse("2026-12-02T12:00:00Z") });

test("balance rows: Ameen keys kept, official Edari balance, payments only against a cash box, 90-day window", () => {
  const r = buildEdariBalanceRows(base());
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const a = r.rows.find((x) => x.customer_guid === "g-a");
  assert.equal(a.customer_name, "زبون أ");
  assert.equal(a.balance, 450);
  assert.equal(a.credit_limit, 400);
  assert.equal(a.remaining_limit, -50);
  assert.equal(a.last_payment_amount, 40);
  assert.equal(a.last_payment_date, "2026-12-02");
  assert.deepEqual(JSON.parse(a.recent_payments_json).map((p) => p.amount), [40, 5]);
  assert.equal(a.payments_in_window, 1);
  assert.equal(a.payments_window_start, "2026-09-03");
  assert.equal(JSON.parse(a.recent_movements_json).length, 4);
  assert.equal(a.account_code, "1101");
  assert.equal(a.account_class, "customer");
  assert.equal(a.balance_account_ccy, null);
  assert.ok(!("last_sale_invoice_date" in a), "no invoice dates ⇒ lastActivity columns absent");
  const sup = r.rows.find((x) => x.customer_guid === "g-s");
  assert.equal(sup.is_supplier, 1);
  assert.equal(sup.last_payment_amount, 70);
});

test("balance rows: refused when an Ameen party is unmapped or an Edari balance is unclaimed", () => {
  const unm = buildEdariBalanceRows({ ...base(), mapResult: idmap.validateMap([row("g-a", "8201")]) });
  assert.equal(unm.ok, false);
  assert.ok(unm.problems.some((p) => p.kind === "UNMAPPED" && p.customerGuid === "g-s"));
  const unclaimed = buildEdariBalanceRows({ ...base(), balances: [...balances.slice(0, 2), { accountId: "8202", balance: 12 }] });
  assert.equal(unclaimed.ok, false);
  assert.deepEqual(unclaimed.problems, [{ kind: "EDARI_BALANCE_UNCLAIMED", edariId: "8202", balance: 12 }]);
  assert.throws(() => buildEdariBalanceRows({ ...base(), cashAccountIds: undefined }), /explicit array/);
});

test("balance rows: last activity columns present when invoice dates are supplied", () => {
  const r = buildEdariBalanceRows({ ...base(), lastInvoices: { 8201: { lastSale: "2026-12-01", lastPurchase: null, lastSaleUsd: 475 } } });
  const a = r.rows.find((x) => x.customer_guid === "g-a");
  assert.equal(a.last_sale_invoice_date, "2026-12-01");
  assert.deepEqual([a.last_sale_invoice_amount, a.last_purchase_invoice_amount], [475, null]);
  assert.equal(r.rows.find((x) => x.customer_guid === "g-s").last_disbursement_date, "2026-12-02");
});

test("balance rows: a merged Edari account (many_to_one) is refused, never copied to each Ameen party", () => {
  const merged = (a) => ({ ...row(a, "8201"), cardinality: "many_to_one", evidence: [...ev, { kind: "owner_decision", ref: "merged" }] });
  const r = buildEdariBalanceRows({ ...base(), ameenParties: [ameenParties[0], { customerGuid: "g-b", name: "زبون ب", creditLimit: 0 }], mapResult: idmap.validateMap([merged("g-a"), merged("g-b")]) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems.filter((p) => p.kind === "MERGED_TARGET").map((p) => p.customerGuid), ["g-a", "g-b"]);
  assert.deepEqual(r.rows, []);
});

test("balance rows: a receipt from Edari's voucher unit (BillKind 1/2, no invoice head) is a payment when heads are known", () => {
  const unit = E({ entryId: "6", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 90, contraId: "701", billKind: 1, billSeq: "9001", remarks: "سند قبض" });
  const purchase = E({ entryId: "7", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 30, contraId: "701", billKind: 1, billSeq: "502" });
  const input = { ...base(), ledger: [...ledger, unit, purchase] };
  // بلا قائمة الرؤوس: التعريف القديم (BillKind 0 وحده)، فلا يتغيّر شيء لمن لا يمرّرها.
  const old = buildEdariBalanceRows(input).rows.find((x) => x.customer_guid === "g-a");
  assert.equal(old.last_payment_amount, 40);
  const r = buildEdariBalanceRows({ ...input, invoiceHeadIds: ["502"] });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const a = r.rows.find((x) => x.customer_guid === "g-a");
  assert.deepEqual(JSON.parse(a.recent_payments_json).map((p) => p.amount).sort((x, y) => x - y), [5, 40, 90], "the voucher-unit receipt counts; the purchase line with a head does not");
  assert.equal(a.payments_in_window, 2);
  const mv = JSON.parse(a.recent_movements_json);
  assert.equal(mv.find((m) => m.credit === 90).type, 0);
  assert.equal(mv.find((m) => m.credit === 30).type, 1);
});

// طلب عمر 2026-12-15: رصيد حساب الليرة على الموقع بعملته (CTot1 − CTot2 من الإداري) لا بالدولار وحده.
test("balance rows: account-currency columns — SYP account in SYP («ل.س.»), USD account is base, unknown stays null", () => {
  const withNative = [
    { accountId: "8201", balance: 450, accountCurrency: "SYP", balanceNative: 7200000.4 },
    { accountId: "3101", balance: -200, accountCurrency: "USD", balanceNative: -200 },
    { accountId: "8202", balance: 0 },
  ];
  const r = buildEdariBalanceRows({ ...base(), balances: withNative });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const a = r.rows.find((x) => x.customer_guid === "g-a");
  assert.deepEqual([a.balance, a.account_currency, a.account_currency_is_base, a.balance_account_ccy], [450, "ل.س.", 0, 7200000.4]);
  const sup = r.rows.find((x) => x.customer_guid === "g-s");
  assert.deepEqual([sup.account_currency, sup.account_currency_is_base, sup.balance_account_ccy], ["$", 1, -200]);
  // ليرة بلا رصيد بعملتها ⇒ لا رقم مخترع.
  const missing = buildEdariBalanceRows({ ...base(), balances: [{ ...withNative[0], balanceNative: null }, withNative[1], withNative[2]] });
  assert.deepEqual([missing.rows[0].account_currency, missing.rows[0].balance_account_ccy], [null, null]);
});

// سندات وحدة السندات (ForBill = 2): BillSeq رقم السند في جدول السندات، وقد يصادف رأس فاتورة قديمة لطرف آخر؛
// كانت تسقط من «آخر دفعة». بيانات وهمية.
test("balance rows: a voucher-unit receipt (ForBill 2) is a payment even when its BillSeq collides with an invoice head", () => {
  const collide = E({ entryId: "8", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 3500, contraId: "701", billKind: 1, billSeq: "502", forBill: 2, remarks: "سند قبض" });
  const realInvoice = E({ entryId: "9", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 30, contraId: "701", billKind: 1, billSeq: "502", forBill: 1 });
  const input = { ...base(), ledger: [...ledger, collide, realInvoice], invoiceHeadIds: ["502"] };
  const a = buildEdariBalanceRows(input).rows.find((x) => x.customer_guid === "g-a");
  assert.equal(a.last_payment_amount, 3500);
  const amounts = JSON.parse(a.recent_payments_json).map((p) => p.amount).sort((x, y) => x - y);
  assert.deepEqual(amounts, [5, 40, 3500], "the ForBill-2 receipt counts; the ForBill-1 invoice line on the same head does not");
  const mv = JSON.parse(a.recent_movements_json);
  assert.equal(mv.find((m) => m.credit === 3500).type, 0);
  assert.equal(mv.find((m) => m.credit === 30).type, 1);
  // بلا قائمة الرؤوس أيضاً: ForBill = 2 وحده يكفي.
  const noHeads = buildEdariBalanceRows({ ...input, invoiceHeadIds: null }).rows.find((x) => x.customer_guid === "g-a");
  assert.equal(noHeads.last_payment_amount, 3500);
});

// طلب عمر 2027-01-02: الديون الشخصية (المجموعة 125) في تقرير الذمم كالزبائن، ولا تُعدّ سنداتها سندات زبون لمجموعة الموظفين.
test("personal debts: read from the 2027 chart, shown as customers, kept as their own kind", () => {
  const { attachChart } = require("../lib/fiscal-year");
  const accounts_raw = [["7", "13"], ["94", "12104"], ["93", "12103"], ["31", "221"], ["133", "125"]].map(([Seq, Num]) => ({ Seq, Num, SubCount: 1 }));
  assert.equal(attachChart({ accounts_raw }, "edari2027").chart.partyMaster["133"], "personal");
  const r = buildEdariBalanceRows({ ...base(), native: true, parties: [{ partyId: "8201", code: "1", name: "دين", kind: "personal", currency: "USD" }] });
  const x = r.rows.find((y) => y.customer_name === "دين");
  assert.deepEqual([x.account_class, x.is_supplier, x.last_payment_amount], ["customer", 0, 40]);
});
