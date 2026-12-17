// الملخص اليومي من الإداري (2026-12-17): بناء الجداول من لقطة صناعية، وإرسال PDF بلا تكرار.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildDailySummary } = require("../lib/edari-daily-summary");
const { sendWithRetry, EXIT } = require("../workers/edari-daily-summary-send");
const { EdgeError } = require("../../tools/drive-invoice-archive/lib/edge");

const MAPPING = {
  books: { "4:0": { kind: "sale" }, "4:1": { kind: "sale" }, "5:0": { kind: "sale_return" } },
  accountMasters: { customers: ["82"], cash: ["7"], expenses: ["44"] },
  ledgerIncludesUnposted: true,
  stockExcludedStores: ["4"],
  journalAdjustments: { discountAccountCodes: ["34"], extraAccountCodes: ["333"] },
};

function fixture() {
  const accounts = [
    { account_id: "c1", code: "2210001", name: "زبون أ", master: "82", opening_balance: 500 },
    { account_id: "c2", code: "2210002", name: "زبون ب", master: "82", opening_balance: 0 },
    { account_id: "b1", code: "136", name: "صندوق $", master: "7" },
    { account_id: "x1", code: "4105", name: "كهرباء", master: "44" },
    { account_id: "x2", code: "4123", name: "مصاريف ابو زياد", master: "44" },
  ];
  const heads = [
    { doc_id: "1", number: "7300", book_code: "4:1", date: "2026-12-17", posted: true, party_id: "c2", rate: 1 },
    { doc_id: "2", number: "7301", book_code: "4:0", date: "2026-12-17", posted: false, party_id: "c2", rate: 1 },
    { doc_id: "3", number: "7302", book_code: "5:0", date: "2026-12-17", posted: true, party_id: "c2", rate: 1 },
    { doc_id: "4", number: "7200", book_code: "4:1", date: "2026-12-01", posted: true, party_id: "c2", rate: 1 },
  ];
  const lines = [
    { doc_id: "1", item_id: "i1", qty: 100, price: 3, unit_cost: 2.5, bonus: 0 }, // 10 كرتونة، 300$، ربح 50
    { doc_id: "2", item_id: "i1", qty: 50, price: 3, unit_cost: 2.5, bonus: 0 },  // غير مرحّلة: خارج الأرقام
    { doc_id: "3", item_id: "i1", qty: 10, price: 3, unit_cost: 2.5, bonus: 0 },  // مرتجع 30$، ربحه 5
    { doc_id: "4", item_id: "i1", qty: 200, price: 3, unit_cost: 2.5, bonus: 0 },
  ];
  const ledger = [
    { entry_id: "e1", date: "2026-12-17", account_id: "b1", contra_id: "c2", debit: true, amount_usd: 120, posted: true, bill_kind: 1 },
    { entry_id: "e2", date: "2026-12-17", account_id: "c2", contra_id: "b1", debit: false, amount_usd: 120, posted: true, bill_kind: 1 },
    { entry_id: "e3", date: "2026-12-17", account_id: "x1", contra_id: "b1", debit: true, amount_usd: 15, posted: true, bill_kind: 0 },
    { entry_id: "e4", date: "2026-12-17", account_id: "b1", contra_id: "x1", debit: false, amount_usd: 15, posted: true, bill_kind: 0 },
    { entry_id: "e5", date: "2026-12-17", account_id: "x2", contra_id: "b1", debit: true, amount_usd: 7, posted: true, bill_kind: 0 },
    { entry_id: "e6", date: "2026-10-01", account_id: "c1", contra_id: "b1", debit: false, amount_usd: 50, posted: true, bill_kind: 1 },
  ];
  const runQuery = async (name) => ({ accounts, invoices_changed: heads, invoice_lines: lines, ledger })[name];
  const adapter = {
    getItems: async () => [{ itemId: "i1", name: "صنف تجريبي", units: [{ unit: "كروز", factor: 1 }, { unit: "كرتونة", factor: 10 }] }],
    getStock: async () => [{ itemId: "i1", storeId: "1", qty: 20 }, { itemId: "i1", storeId: "4", qty: 999 }],
    getDailyProfit: async () => ({ sales_gross: 300, net_profit: 50 - 5 - 15 - 7 }),
  };
  return { runQuery, adapter };
}

test("الملخص من الإداري: المرحّل وحده، المرتجع يُحسم، الأمانة خارج الرصيد، والمطابقة مع الربح المعتمد صفر", async () => {
  const { runQuery, adapter } = fixture();
  const r = await buildDailySummary({ adapter, runQuery, mapping: MAPPING, date: "2026-12-17" });
  const t = r.tables;
  assert.deepEqual(t.salesUnit, [{ u2: "كرتونة", q2: 10, rev: 300, prof: 50 }]);
  assert.deepEqual(t.ret, [{ rev: 30, prof: 5, n: 1 }]);
  assert.equal(r.check.unpostedBillsToday, 1);
  assert.equal(r.check.diff, 0);
  assert.equal(r.check.missingCostLines, 0);
  assert.deepEqual(t.pay, [{ box: "صندوق $", party: "زبون ب", amt: 120, note: "" }]);
  assert.deepEqual(t.exp.map((x) => [x.Number, x.amt]), [["4105", 15], ["4123", 7]]);
  // مبيع 30 يوماً 300 كروز (10/يوم)، الرصيد 20 خارج الأمانة ⇒ تغطية يومان، والأمانة 999 لا تُحسب
  assert.equal(t.restock.length, 1);
  assert.equal(t.restock[0].cover, 2);
  assert.equal(t.restock[0].bal2, 2);
  // زبون أ: رصيد 450 وآخر دفعة 01.10 ⇒ متأخر؛ زبون ب رصيده دائن ⇒ لا
  assert.deepEqual(t.over, [{ Name: "زبون أ", bal: 450, lastpay: "01.10.2026", days: 77 }]);
  assert.equal(t.bills.length, 2, "فاتورة البيع المرحّلة والمرتجع، بلا غير المرحّلة");
});

test("الحسم والإضافات اليدويان: الحسم المدين يُنقص الربح، والإضافة الدائنة تزيده كما في الربح المعتمد", async () => {
  const { runQuery: base, adapter } = fixture();
  const runQuery = async (name) => {
    const rows = await base(name);
    if (name === "accounts") return [...rows,
      { account_id: "j1", code: "34", name: "الحسم الممنوح", master: "30" },
      { account_id: "j2", code: "333", name: "إضافات الفواتير", master: "30" }];
    if (name === "ledger") return [...rows,
      { entry_id: "j1a", date: "2026-12-17", account_id: "j1", contra_id: "c2", debit: true, amount_usd: 4, posted: true, bill_kind: 0 },
      { entry_id: "j2a", date: "2026-12-17", account_id: "j2", contra_id: "c2", debit: false, amount_usd: 10, posted: true, bill_kind: 0 }];
    return rows;
  };
  // الربح المعتمد: 50 − 5 − 15 − 7 − 4 (حسم) + 10 (إضافة) = 29
  adapter.getDailyProfit = async () => ({ sales_gross: 300, net_profit: 29 });
  const r = await buildDailySummary({ adapter, runQuery, mapping: MAPPING, date: "2026-12-17" });
  const byName = Object.fromEntries(r.tables.exp.map((x) => [x.Name, x.amt]));
  assert.equal(byName["حسم ممنوح (سند يدوي)"], 4);
  assert.equal(byName["إضافات الفواتير (سند يدوي)"], -10);
  assert.equal(r.check.netAllExpenses, 29);
  assert.equal(r.check.diff, 0);
});

function fakeEdge(outcomes) {
  const calls = [];
  return {
    calls,
    reportPdf: async (fields) => {
      calls.push(fields);
      const o = outcomes.shift();
      if (o instanceof Error) throw o;
      return o;
    },
  };
}
const waits = [];
const wait = async (ms) => { waits.push(ms); };

test("الإرسال: نجاح من أول مرة، والتكرار من الخادم يُعدّ مُرسلاً بلا إعادة", async () => {
  const e1 = fakeEdge([{ messageId: 5, duplicate: false }]);
  const r1 = await sendWithRetry({ edge: e1, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "x", wait });
  assert.equal(r1.status, "sent");
  assert.deepEqual(e1.calls[0], { reportType: "daily_summary", reportDate: "2026-12-17", summary: "x" });
  const e2 = fakeEdge([{ messageId: 5, duplicate: true }]);
  assert.equal((await sendWithRetry({ edge: e2, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "x", wait })).status, "duplicate");
  assert.equal(EXIT.duplicate, 0);
});

test("الإرسال: انقطاع قبل الوصول يُعاد حتى 3 مرات ثم failed؛ مجهول أو مرفوض لا يُعاد", async () => {
  const off = () => new EdgeError("OFFLINE", "network");
  const e1 = fakeEdge([off(), off(), { messageId: 9, duplicate: false }]);
  const r1 = await sendWithRetry({ edge: e1, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "", wait });
  assert.equal(r1.status, "sent");
  assert.equal(r1.attempts, 3);
  const e2 = fakeEdge([off(), off(), off()]);
  assert.equal((await sendWithRetry({ edge: e2, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "", wait })).status, "failed");
  const e3 = fakeEdge([new EdgeError("DELIVERY_UNKNOWN", "delivery_unknown")]);
  const r3 = await sendWithRetry({ edge: e3, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "", wait });
  assert.equal(r3.status, "unknown");
  assert.equal(e3.calls.length, 1, "نتيجة مجهولة لا تُعاد");
  const e4 = fakeEdge([new EdgeError("AUTH", "unauthorized")]);
  assert.equal((await sendWithRetry({ edge: e4, pdf: Buffer.from("%PDF"), date: "2026-12-17", summary: "", wait })).status, "rejected");
  assert.equal(e4.calls.length, 1);
});
