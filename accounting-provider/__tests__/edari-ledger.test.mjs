// الذمم والصناديق والربح في محوّل الإداري: بيانات وهمية فقط، لا اتصال بأي قاعدة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const N = require("../adapters/edari-odbc/normalize.js");
const { createEdariOdbcAdapter, DEFAULT_MASTERS, QUERY_COLUMNS } = require("../adapters/edari-odbc/adapter.js");
const { READ_DOMAINS } = (() => { try { return require("../lib/contract.js"); } catch { return {}; } })();

const D = (d) => `${d}T00:00:00+03:00`;
const RAW = {
  accounts_raw: [
    { Seq: 7, Num: "7", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 2 },
    { Seq: 701, Num: "701", Name1: "صندوق دولار", Master: 7, Acur: 0, SubCount: 0 },
    { Seq: 702, Num: "702", Name1: "صندوق ليرة", Master: 7, Acur: 2, SubCount: 0 },
    { Seq: 8201, Num: "8201", Name1: "زبون أ", Master: 82, Acur: 0, SubCount: 0 },
    { Seq: 8301, Num: "8301", Name1: "زبون ب", Master: 83, Acur: 2, SubCount: 0 },
    { Seq: 3101, Num: "3101", Name1: "مورد", Master: 31, Acur: 0, SubCount: 0 },
    { Seq: 4401, Num: "4401", Name1: "كهرباء", Master: 44, Acur: 0, SubCount: 0 },
  ],
  ledger_raw: [
    // رصيد افتتاحي في الصندوق قبل اليوم
    { Seq: 1, Num: "10", Date: D("2026-12-01"), Acc: 701, Two: 3101, Dept: true, Am: 500, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-01T09:00:00+03:00" },
    // قبض من زبون أ نقداً: الصندوق مدين، الزبون دائن
    { Seq: 2, Num: "11", Date: D("2026-12-02"), Acc: 701, Two: 8201, Dept: true, Am: 100, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T10:00:00+03:00" },
    { Seq: 3, Num: "11", Date: D("2026-12-02"), Acc: 8201, Two: 701, Dept: false, Am: 100, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T10:00:00+03:00" },
    // مناقلة من صندوق الدولار إلى صندوق الليرة
    { Seq: 4, Num: "12", Date: D("2026-12-02"), Acc: 701, Two: 702, Dept: false, Am: 50, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T11:00:00+03:00" },
    { Seq: 5, Num: "12", Date: D("2026-12-02"), Acc: 702, Two: 701, Dept: true, Am: 700000, Equal: 0.0000714286, Curr: "2", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T11:00:00+03:00" },
    // مصروف كهرباء من الصندوق
    { Seq: 6, Num: "13", Date: D("2026-12-02"), Acc: 4401, Two: 701, Dept: true, Am: 20, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T12:00:00+03:00" },
    { Seq: 7, Num: "13", Date: D("2026-12-02"), Acc: 701, Two: 4401, Dept: false, Am: 20, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T12:00:00+03:00" },
    // قيد فاتورة على الزبون (BillKind ≠ 0) ليس مقبوضاً
    { Seq: 8, Num: "14", Date: D("2026-12-02"), Acc: 8201, Two: 0, Dept: false, Am: 30, Equal: 1, Curr: "1", BillKind: 4, BillNum: "75", UnPosted: false, DtCreated: "2026-12-02T12:30:00+03:00" },
    // تسوية على الزبون بلا صندوق
    { Seq: 9, Num: "15", Date: D("2026-12-02"), Acc: 8201, Two: 3101, Dept: false, Am: 5, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T13:00:00+03:00", DtModified: "2026-12-02T14:00:00+03:00" },
    // غير مرحّل: يُستبعد من كل شيء
    { Seq: 10, Num: "16", Date: D("2026-12-02"), Acc: 701, Two: 8201, Dept: true, Am: 999, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T15:00:00+03:00" },
    { Seq: 11, Num: "16", Date: D("2026-12-02"), Acc: 8201, Two: 701, Dept: false, Am: 999, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T15:00:00+03:00" },
    // بلا تاريخ (القيمة الحارسة)
    { Seq: 12, Num: "17", Date: "1899-12-30T00:00:00+02:00", Acc: 701, Two: 3101, Dept: true, Am: 1, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T16:00:00+03:00" },
  ],
};

const INV = {
  invoices_changed: [
    { doc_id: "S1", number: "1", book_code: "4:1", date: "2026-12-02T00:00:00", party_id: "8201", party_name: "زبون أ", store_id: "1", currency: "1", rate: 1, total: 100, discount: 5, extra: 2, paid: 0, posted: true, created_at: null, updated_at: null, cursor: "a" },
    { doc_id: "R1", number: "2", book_code: "5:1", date: "2026-12-02T00:00:00", party_id: "8201", party_name: "زبون أ", store_id: "1", currency: "1", rate: 1, total: 10, discount: 0, extra: 0, paid: 0, posted: true, created_at: null, updated_at: null, cursor: "b" },
    { doc_id: "S2", number: "3", book_code: "4:1", date: "2026-12-02T00:00:00", party_id: "8201", party_name: "زبون أ", store_id: "1", currency: "1", rate: 1, total: 50, discount: 0, extra: 0, paid: 0, posted: false, created_at: null, updated_at: null, cursor: "c" },
    { doc_id: "S3", number: "4", book_code: "4:1", date: "2026-12-01T00:00:00", party_id: "8201", party_name: "زبون أ", store_id: "1", currency: "1", rate: 1, total: 50, discount: 0, extra: 0, paid: 0, posted: true, created_at: null, updated_at: null, cursor: "d" },
  ],
  invoice_lines: [
    { doc_id: "S1", line_no: 1, item_id: "x", unit: "u", unit_factor: 1, qty: 10, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: 7, bonus: 1 },
    { doc_id: "S1", line_no: 2, item_id: "y", unit: "u", unit_factor: 1, qty: 0, price: 0, discount: 0, extra: 0, store_id: "1", unit_cost: null, bonus: 0 },
    { doc_id: "R1", line_no: 1, item_id: "x", unit: "u", unit_factor: 1, qty: 1, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: 7, bonus: 0 },
    { doc_id: "S2", line_no: 1, item_id: "x", unit: "u", unit_factor: 1, qty: 5, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: 7, bonus: 0 },
    { doc_id: "S3", line_no: 1, item_id: "x", unit: "u", unit_factor: 1, qty: 5, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: 7, bonus: 0 },
  ],
};

const MAP = { books: { "4:1": { kind: "sale", channel: "wholesale" }, "5:1": { kind: "sale_return", channel: "wholesale" } }, priceLevels: { wholesale: 1, retail: 2 } };
const runQuery = async (name) => {
  if (name in INV) return structuredClone(INV[name]);
  return N.runQueryFromRaw(structuredClone(RAW))(name);
};
const adapter = () => createEdariOdbcAdapter({ runQuery, mapping: MAP });

test("normalize: leaf accounts with master and currency; parties are customers and suppliers only", () => {
  const acc = N.accounts(RAW);
  assert.equal(acc.length, 6);
  assert.deepEqual(acc.find((a) => a.account_id === "702"), { account_id: "702", code: "702", name: "صندوق ليرة", master: "7", ancestors: ["7"], currency: "SYP", opening_balance: null, opening_balance_native: null, book_balance: null, book_balance_native: null });
  const p = N.parties(RAW);
  assert.deepEqual(p.map((x) => [x.account_id, x.kind]), [["8201", "customer"], ["8301", "customer"], ["3101", "supplier"]]);
});

test("normalize: ledger maps debit, usd amount, posted, sentinel date and cursor", () => {
  const l = N.ledger(RAW);
  const e5 = l.find((e) => e.entry_id === "5");
  assert.equal(e5.debit, true);
  assert.equal(e5.amount_usd, 50.00002);
  const e9 = l.find((e) => e.entry_id === "9");
  assert.equal(e9.cursor, new Date("2026-12-02T14:00:00+03:00").toISOString());
  assert.equal(l.find((e) => e.entry_id === "10").posted, false);
  assert.equal(l.find((e) => e.entry_id === "12").date, null);
  for (const e of l) for (const c of QUERY_COLUMNS.ledger) assert.ok(c in e, `${e.entry_id}: ${c}`);
});

test("default masters match the Edari chart", () => {
  assert.deepEqual(DEFAULT_MASTERS, { customers: ["82", "83"], cash: ["7"], expenses: ["44"] });
});

test("getParties and getLedger (posted only, date filters, sorted)", async () => {
  const a = adapter();
  assert.equal((await a.getParties()).length, 3);
  const l = await a.getLedger({ accountId: "701" });
  assert.deepEqual(l.map((e) => e.entryId).sort(), ["1", "12", "2", "4", "7"]);
  assert.deepEqual(l.filter((e) => e.date).map((e) => e.entryId), ["1", "2", "4", "7"]);
  assert.ok(l.every((e) => e.posted && e.accountId === "701"));
  assert.ok(!l.some((e) => e.entryId === "10"));
  const day = await a.getLedger({ accountId: "701", from: "2026-12-02", to: "2026-12-02" });
  assert.deepEqual(day.map((e) => e.entryId), ["2", "4", "7"]);
  assert.equal(day[0].accountName, "صندوق دولار");
});

test("receipts: customer credits in vouchers, cashbox resolved, invoices and unposted excluded", async () => {
  const a = adapter();
  const { items, nextCursor } = await a.getReceiptsChangedSince(null);
  assert.deepEqual(items.map((r) => r.docId), ["11:3", "15:9"]);
  assert.equal(items[0].cashboxId, "701");
  assert.equal(items[0].cashboxName, "صندوق دولار");
  assert.equal(items[0].partyName, "زبون أ");
  assert.equal(items[1].cashboxId, null);
  assert.equal(nextCursor, items[1].cursor);
  const again = await a.getReceiptsChangedSince(nextCursor);
  assert.deepEqual(again, { items: [], nextCursor });
});

test("cash movement: opening, in/out, transfers split, totals per currency, payments", async () => {
  const m = await adapter().getCashMovement("2026-12-02");
  assert.equal(m.source, "edari");
  const usd = m.cashboxes.find((b) => b.code === "701");
  assert.deepEqual(
    { o: usd.opening, i: usd.incoming, out: usd.outgoing, c: usd.closing, ei: usd.externalIncoming, eo: usd.externalOutgoing, ti: usd.transferIn, to: usd.transferOut },
    // الافتتاحي يشمل السطر غير المؤرَّخ (1 دولار، Seq 12) كما يحتسبه رصيد الإداري الرسمي.
    { o: 501, i: 100, out: 70, c: 531, ei: 100, eo: 20, ti: 0, to: 50 },
  );
  assert.equal(usd.rateToUsd, 1);
  const syp = m.cashboxes.find((b) => b.code === "702");
  // مكافئ الدولار، لا Am الخام: 700000 ل.س × 0.0000714286.
  assert.equal(syp.transferIn, 50.00002);
  assert.equal(syp.currency, "SYP");
  assert.equal(syp.amountCurrency, "USD");
  assert.deepEqual(m.cashTotals.SYP, { opening: 0, incoming: 50.00002, outgoing: 0, closing: 50.00002 });
  assert.deepEqual(m.payments.map((p) => p.docId), ["11:3"]);
  assert.deepEqual(m.paymentSummary, { count: 1, totalUsd: 100, byCurrency: { 1: { count: 1, amount: 100 } } });
  assert.deepEqual(m.usdPayments, [{ customer: "زبون أ", paid: 100 }]);
});

test("daily profit: posted sales and returns of the day, (qty+bonus)×cost, expenses from master 44", async () => {
  const p = await adapter().getDailyProfit("2026-12-02");
  assert.equal(p.source, "edari");
  assert.equal(p.sales_gross, 100);
  assert.equal(p.sales_cost, 77);
  assert.equal(p.discounts, 5);
  assert.equal(p.sales_extras, 2);
  assert.equal(p.returns, 10);
  assert.equal(p.returns_cost, 7);
  assert.equal(p.net_sales, 87);
  assert.equal(p.net_cost, 70);
  assert.equal(p.gross_profit, 17);
  assert.equal(p.expenses, 20);
  assert.equal(p.net_profit, -3);
  assert.equal(p.sales_bill_count, 1);
  assert.equal(p.return_bill_count, 1);
  assert.equal(p.missing_cost_lines, 1);
  assert.equal(p.expense_entry_count, 1);
});

test("custom masters from mapping override the defaults", async () => {
  const a = createEdariOdbcAdapter({ runQuery, mapping: { ...MAP, accountMasters: { cash: ["44"] } } });
  const m = await a.getCashMovement("2026-12-02");
  assert.deepEqual(m.cashboxes.map((b) => b.code), ["4401"]);
});

test("contract read domains for the new methods, when the contract exposes them", () => {
  if (!READ_DOMAINS) return;
  const flat = JSON.stringify(READ_DOMAINS);
  for (const m of ["getParties", "getLedger", "getReceiptsChangedSince", "getCashMovement", "getDailyProfit"]) assert.ok(flat.includes(m), m);
});

test("bad accountMasters mapping is rejected", () => {
  assert.throws(() => createEdariOdbcAdapter({ runQuery, mapping: { ...MAP, accountMasters: { cash: [] } } }), /accountMasters\.cash/);
});

// الواقع على OZK2026 (مطابقة الظل 2026-12-02): صناديق تحت حساب فرعي من 7، لا تحته مباشرة، وSeq ≠ Num.
test("cash boxes and customers nested under a sub-group of the configured master are included", async () => {
  const raw = structuredClone(RAW);
  raw.accounts_raw.push(
    { Seq: 900, Num: "13", Name1: "صناديق عمر", Master: 7, Acur: 0, SubCount: 1 },
    { Seq: 901, Num: "132", Name1: "صندوق عمر $", Master: 900, Acur: 0, SubCount: 0 },
    { Seq: 910, Num: "821", Name1: "زبائن دوما", Master: 82, Acur: 0, SubCount: 1 },
    { Seq: 911, Num: "8211", Name1: "زبون دوما", Master: 910, Acur: 0, SubCount: 0 },
  );
  raw.ledger_raw.push({ Seq: 20, Num: "30", Date: D("2026-12-02"), Acc: 901, Two: 911, Dept: true, Am: 40, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T17:00:00+03:00" },
    { Seq: 21, Num: "30", Date: D("2026-12-02"), Acc: 911, Two: 901, Dept: false, Am: 40, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T17:00:00+03:00" });
  assert.deepEqual(N.accounts(raw).find((a) => a.account_id === "901").ancestors, ["900", "7"]);
  assert.equal(N.parties(raw).find((x) => x.account_id === "911").kind, "customer");
  const a = createEdariOdbcAdapter({ runQuery: async (name) => (name in INV ? structuredClone(INV[name]) : N.runQueryFromRaw(raw)(name)), mapping: MAP });
  const m = await a.getCashMovement("2026-12-02");
  assert.deepEqual(m.cashboxes.map((b) => b.code), ["701", "702", "132"]);
  assert.equal(m.cashboxes.find((b) => b.code === "132").incoming, 40);
  assert.ok(m.payments.some((p) => p.partyId === "911" && p.cashboxId === "901"));
});

test("daily profit: a sale head with no date is counted, not fatal; non-sale heads are ignored", async () => {
  const inv = structuredClone(INV);
  inv.invoices_changed.push(
    { ...inv.invoices_changed[0], doc_id: "U1", number: "40", date: null, cursor: "e" },
    { ...inv.invoices_changed[0], doc_id: "K3", number: "41", book_code: "3:0", date: null, cursor: "f" },
  );
  const mapping = { ...MAP, books: { ...MAP.books, "3:0": { kind: "other", channel: "none" } } };
  const a = createEdariOdbcAdapter({ runQuery: async (name) => (name in inv ? structuredClone(inv[name]) : N.runQueryFromRaw(structuredClone(RAW))(name)), mapping });
  const p = await a.getDailyProfit("2026-12-02");
  assert.equal(p.sales_gross, 100);
  assert.equal(p.undated_sale_bills, 1);
});

// ميزان المراجعة الرسمي في الإداري يحتسب غير المرحّل (385/385 على OZK2026): مع العلم يُعدّ كل سطر مرة واحدة.
test("ledgerIncludesUnposted: unposted lines counted once in ledger, receipts, cash and expenses", async () => {
  const a = createEdariOdbcAdapter({ runQuery, mapping: { ...MAP, ledgerIncludesUnposted: true } });
  const l = await a.getLedger({ accountId: "701" });
  assert.deepEqual(l.map((e) => e.entryId).sort(), ["1", "10", "12", "2", "4", "7"]);
  assert.equal(l.filter((e) => e.entryId === "10").length, 1);
  const { items } = await a.getReceiptsChangedSince(null);
  assert.deepEqual(items.map((r) => r.docId), ["11:3", "15:9", "16:11"]);
  assert.equal(items[2].cashboxId, "701");
  const m = await a.getCashMovement("2026-12-02");
  const usd = m.cashboxes.find((b) => b.code === "701");
  assert.deepEqual({ i: usd.incoming, c: usd.closing }, { i: 1099, c: 1530 });
  assert.deepEqual(m.paymentSummary.byCurrency, { 1: { count: 2, amount: 1099 } });
  assert.equal(m.paymentSummary.totalUsd, 1099);
});

test("ledgerIncludesUnposted absent: posted only (backward compatible); bad value rejected", async () => {
  const m = await adapter().getCashMovement("2026-12-02");
  assert.equal(m.cashboxes.find((b) => b.code === "701").incoming, 100);
  assert.throws(() => createEdariOdbcAdapter({ runQuery, mapping: { ...MAP, ledgerIncludesUnposted: "yes" } }), /ledgerIncludesUnposted/);
});

test("expenses_by_currency keeps currencies apart", async () => {
  const p = await adapter().getDailyProfit("2026-12-02");
  assert.deepEqual(p.expenses_by_currency, { 1: { count: 1, amount: 20 } });
});

// الحسم والتدوير اليدويان (مطابقة 2026-12-02): سند يدوي على حساب الحسم 34 وحساب الإضافات 333 يُعدّ مرة واحدة؛
// سطر الحسم الذي تولّده فاتورة (BillKind ≠ 0) لا يُعدّ لأن حسم الرأس معدود.
function adjRaw() {
  const raw = structuredClone(RAW);
  raw.accounts_raw.push({ Seq: 43, Num: "34", Name1: "الحسم التجاري الممنوح", Master: 3, Acur: 0, SubCount: 0 },
    { Seq: 92, Num: "333", Name1: "إضافات الفاتورة", Master: 3, Acur: 0, SubCount: 0 });
  raw.ledger_raw.push(
    { Seq: 30, Num: "40", Date: D("2026-12-02"), Acc: 43, Two: 8201, Dept: true, Am: 6, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T18:00:00+03:00" },
    { Seq: 31, Num: "40", Date: D("2026-12-02"), Acc: 8201, Two: 43, Dept: false, Am: 6, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T18:00:00+03:00" },
    { Seq: 32, Num: "41", Date: D("2026-12-02"), Acc: 92, Two: 8201, Dept: false, Am: 0.4, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T18:05:00+03:00" },
    { Seq: 33, Num: "41", Date: D("2026-12-02"), Acc: 8201, Two: 92, Dept: true, Am: 0.4, Equal: 1, Curr: "1", BillKind: 0, UnPosted: true, DtCreated: "2026-12-02T18:05:00+03:00" },
    { Seq: 34, Num: "42", Date: D("2026-12-02"), Acc: 43, Two: 8201, Dept: true, Am: 5, Equal: 1, Curr: "1", BillKind: 4, BillNum: "1", UnPosted: false, DtCreated: "2026-12-02T18:10:00+03:00" },
    { Seq: 35, Num: "43", Date: D("2026-12-01"), Acc: 43, Two: 8201, Dept: true, Am: 9, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-01T18:10:00+03:00" });
  const rq = async (name) => (name in INV ? structuredClone(INV[name]) : N.runQueryFromRaw(structuredClone(raw))(name));
  return rq;
}
const ADJ = { discountAccountCodes: ["34"], extraAccountCodes: ["333"] };

test("journal discount and rounding: manual vouchers counted once, invoice-generated lines and other days skipped", async () => {
  const a = createEdariOdbcAdapter({ runQuery: adjRaw(), mapping: { ...MAP, ledgerIncludesUnposted: true, journalAdjustments: ADJ } });
  const p = await a.getDailyProfit("2026-12-02");
  assert.equal(p.discounts_from_heads, 5);
  assert.equal(p.discounts_from_journal, 6);
  assert.equal(p.discount_journal_lines, 1);
  assert.equal(p.discounts, 11);
  assert.equal(p.extras_from_heads, 2);
  assert.equal(p.extras_from_journal, 0.4);
  assert.equal(p.sales_extras, 2.4);
  assert.equal(p.net_sales, 100 - 11 + 2.4 - 10);
  assert.equal(p.journal_adjustments_mapped, true);
});

test("journal adjustments unmapped: heads only, flagged; posted-only mapping ignores unposted vouchers", async () => {
  const p = await createEdariOdbcAdapter({ runQuery: adjRaw(), mapping: MAP }).getDailyProfit("2026-12-02");
  assert.equal(p.discounts, 5);
  assert.equal(p.journal_adjustments_mapped, false);
  const q = await createEdariOdbcAdapter({ runQuery: adjRaw(), mapping: { ...MAP, journalAdjustments: ADJ } }).getDailyProfit("2026-12-02");
  assert.equal(q.discounts_from_journal, 0);
});

test("journal adjustment mapping: bad value rejected; an expense account is refused (double count)", async () => {
  assert.throws(() => createEdariOdbcAdapter({ runQuery, mapping: { ...MAP, journalAdjustments: { discountAccountCodes: [] } } }), /discountAccountCodes/);
  const a = createEdariOdbcAdapter({ runQuery: adjRaw(), mapping: { ...MAP, journalAdjustments: { discountAccountCodes: ["4401"], extraAccountCodes: null } } });
  await assert.rejects(() => a.getDailyProfit("2026-12-02"), /expense account/);
});

// حسم الفاتورة على حساب مصاريف (مطابقة 2026-12-12): الإداري يولّد للفاتورة قيداً على حساب الحسم 4111 ضمن المصاريف.
// حسم الرأس مطروح من صافي المبيعات، فسطر الفاتورة لا يُعدّ مصروفاً ثانياً؛ السند اليدوي على الحساب نفسه يبقى مصروفاً.
function invDiscRaw() {
  const raw = structuredClone(RAW);
  raw.accounts_raw.push({ Seq: 4111, Num: "4111", Name1: "حسم ممنوح", Master: 44, Acur: 0, SubCount: 0 });
  raw.ledger_raw.push(
    // سطر تولّده الفاتورة S1 (حسم رأسها 5)
    { Seq: 50, Num: "60", Date: D("2026-12-02"), Acc: 4111, Two: 8201, Dept: true, Am: 5, Equal: 1, Curr: "1", BillKind: 4, BillNum: "1", UnPosted: false, DtCreated: "2026-12-02T18:20:00+03:00" },
    // سند يدوي على الحساب نفسه
    { Seq: 51, Num: "61", Date: D("2026-12-02"), Acc: 4111, Two: 701, Dept: true, Am: 3, Equal: 1, Curr: "1", BillKind: 0, UnPosted: false, DtCreated: "2026-12-02T18:25:00+03:00" });
  return async (name) => (name in INV ? structuredClone(INV[name]) : N.runQueryFromRaw(structuredClone(raw))(name));
}
const MASTERS44 = { ...MAP, accountMasters: { ...MAP.accountMasters, expenses: ["44"] } };

test("invoice discount on an expense account: not counted twice; manual voucher on it stays an expense", async () => {
  const before = await createEdariOdbcAdapter({ runQuery: invDiscRaw(), mapping: MASTERS44 }).getDailyProfit("2026-12-02");
  assert.equal(before.expenses, 20 + 5 + 3);
  const p = await createEdariOdbcAdapter({ runQuery: invDiscRaw(), mapping: { ...MASTERS44, journalAdjustments: { invoiceDiscountExpenseCodes: ["4111"] } } }).getDailyProfit("2026-12-02");
  assert.equal(p.discounts, 5);
  assert.equal(p.expenses, 20 + 3);
  assert.equal(p.expenses_skipped_invoice_discount, 5);
  assert.equal(p.expenses_skipped_invoice_discount_lines, 1);
  assert.equal(p.invoice_discount_accounts_found, 1);
  assert.equal(p.net_sales, before.net_sales);
  assert.equal(p.net_profit, before.net_profit + 5);
});

test("invoiceDiscountExpenseCodes: unknown code flagged (report kept), non-expense account refused", async () => {
  const unknown = await createEdariOdbcAdapter({ runQuery: invDiscRaw(), mapping: { ...MASTERS44, journalAdjustments: { invoiceDiscountExpenseCodes: ["9999"] } } }).getDailyProfit("2026-12-02");
  assert.equal(unknown.invoice_discount_accounts_found, 0);
  assert.equal(unknown.expenses, 20 + 5 + 3);
  const notExp = createEdariOdbcAdapter({ runQuery: invDiscRaw(), mapping: { ...MASTERS44, journalAdjustments: { invoiceDiscountExpenseCodes: ["701"] } } });
  await assert.rejects(() => notExp.getDailyProfit("2026-12-02"), /not an expense account/);
});

// 2026-12-17: سند قبض من وحدة السندات (ForBill = 2) رقمه في جدول السندات صادف رأس فاتورة قائمة (S1) — يبقى مقبوضاً.
test("receipts: a voucher-unit receipt (ForBill 2) counts even when its BillSeq matches an invoice head", async () => {
  const raw = structuredClone(RAW);
  raw.ledger_raw.push(
    { Seq: 20, Num: "30", Date: D("2026-12-02"), Acc: 701, Two: 8201, Dept: true, Am: 70, Equal: 1, Curr: "1", BillKind: 1, BillSeq: "S1", ForBill: 2, BillNum: "174", UnPosted: false, DtCreated: "2026-12-02T17:00:00+03:00" },
    { Seq: 21, Num: "30", Date: D("2026-12-02"), Acc: 8201, Two: 701, Dept: false, Am: 70, Equal: 1, Curr: "1", BillKind: 1, BillSeq: "S1", ForBill: 2, BillNum: "174", UnPosted: false, DtCreated: "2026-12-02T17:00:00+03:00" },
    // سطر فاتورة حقيقي على الرأس نفسه (ForBill = 1) يبقى خارج المقبوضات.
    { Seq: 22, Num: "31", Date: D("2026-12-02"), Acc: 8201, Two: 701, Dept: false, Am: 9, Equal: 1, Curr: "1", BillKind: 1, BillSeq: "S1", ForBill: 1, UnPosted: false, DtCreated: "2026-12-02T17:10:00+03:00" },
  );
  const a = createEdariOdbcAdapter({ runQuery: async (name) => (name in INV ? structuredClone(INV[name]) : N.runQueryFromRaw(structuredClone(raw))(name)), mapping: MAP });
  const { items } = await a.getReceiptsChangedSince(null);
  assert.deepEqual(items.map((r) => r.docId), ["11:3", "15:9", "30:21"]);
  assert.equal(items[2].cashboxId, "701");
  assert.equal(items[2].amountUsd, 70);
});
