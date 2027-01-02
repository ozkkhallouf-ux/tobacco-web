// منتِج تقارير الإداري: ملفات فقط، لا إرسال. بيانات وهمية.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { produceReports, lastInvoicesByParty, invoiceWindowFrom } = require("../workers/edari-report-producer.js");

const T = "2026-12-02T15:00:00+03:00";
function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-prod-"));
  const raw = {
    items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5.76, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 120 }],
    accounts_raw: [
      { Seq: 7, Num: "13", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 1 },
      { Seq: 701, Num: "132", Name1: "صندوق", Master: 7, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 8201, Num: "1101", Name1: "زبون", Master: 82, Acur: 0, SubCount: 0, Tot1: 500, Tot2: 0 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 120 }, { Mat: 10, Mst: 4, Qty: 9 }],
    ledger_raw: [],
    invoice_heads_raw: [],
    invoice_lines_changed: [],
  };
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: T, finishedAt: T, queries }));
  return dir;
}
const ev = [{ kind: "code", ref: "same code" }, { kind: "fingerprint", ref: "same factor and stock" }];
const approved = (entity, ameenId, edariId) => ({ entity, ameenId, edariId, status: "approved", cardinality: "one_to_one", evidence: ev, approvedBy: "owner", approvedAt: "2026-12-02T20:00:00Z" });
const ameenStock = [{ itemGuid: "g-1", itemCode: "0005", name: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50 }];
const ameenBalances = [{ customerGuid: "c-1", customerAccountGuid: "a-1", name: "زبون", creditLimit: 1000 }];

test("producer parity mode: nothing approved ⇒ every report refused, nothing sent", async () => {
  const r = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: [], date: "2026-12-02", now: Date.parse(T), mode: "parity" });
  assert.equal(r.summary.mode, "parity");
  assert.equal(r.summary.sent, false);
  assert.equal(r.summary.stock.ok, false);
  assert.equal(r.summary.balances.ok, false);
  assert.equal(r.summary.dailyMovement.ok, false, "cash boxes not mapped by the owner");
  assert.equal(r.summary.dailyMovement.firstProblems[0].kind, "CASHBOXES_UNMAPPED");
});

test("producer native mode (default): nothing approved ⇒ Edari data published with native ids, no Ameen inputs needed", async () => {
  const r = await produceReports({ snapshotDir: snapshot(), identityRows: [], date: "2026-12-02", now: Date.parse(T) });
  assert.equal(r.summary.mode, "native");
  assert.equal(r.summary.sent, false);
  assert.equal(r.summary.stock.ok, true, JSON.stringify(r.summary.stock));
  assert.deepEqual(r.stock.rows.map((x) => [x.item_guid, x.item_name, x.stock_qty]), [["edari-item:10", "ماستر", 120]]);
  assert.equal(r.summary.balances.ok, true, JSON.stringify(r.summary.balances));
  assert.deepEqual(r.balances.rows.map((x) => [x.customer_guid, x.customer_name, x.balance, x.credit_limit]), [["edari-party:8201", "زبون", 500, 0]]);
  assert.equal(r.summary.customerMovements.ok, true, JSON.stringify(r.summary.customerMovements));
  assert.deepEqual(r.movements.items.map((x) => [x.customerGuid, x.closingBalance]), [["edari-party:8201", 500]]);
});

test("producer native mode: item sales and store details from the same snapshot, keyed like the stock report", async () => {
  const r = await produceReports({ snapshotDir: snapshot(), identityRows: [], date: "2026-12-02", now: Date.parse(T) });
  assert.equal(r.summary.itemSales.ok, true, JSON.stringify(r.summary.itemSales));
  assert.equal(r.itemSales.summary.toDate, "2026-12-02");
  assert.equal(r.itemSales.summary.fromDate, "2026-11-03");
  assert.equal(r.itemSales.summary.bills, 0, "fixture has no invoices; the window logic is covered in edari-item-reports.test.mjs");
  for (const x of r.itemSales.items) assert.ok(r.stock.rows.some((row) => row.item_guid === x.itemGuid), `${x.itemGuid} is a stock key`);
  assert.equal(r.summary.itemDetails.ok, true, JSON.stringify(r.summary.itemDetails));
  assert.deepEqual(r.itemDetails.items.map((x) => x.itemGuid), r.stock.rows.map((x) => x.item_guid));
  // parity لا يحمل مفاتيح المخزون الأصلية: الحمولتان مرفوضتان، فلا تُنشران بمفاتيح مختلفة.
  const p = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: [approved("item", "g-1", "10"), approved("party", "c-1", "8201")], date: "2026-12-02", now: Date.parse(T), mode: "parity" });
  assert.equal(p.summary.itemSales.ok, false);
  assert.equal(p.summary.itemDetails.ok, false);
});

test("producer native mode: approved links keep the Ameen keys and credit limit", async () => {
  const rows = [approved("item", "g-1", "10"), approved("party", "c-1", "8201")];
  const r = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: rows, date: "2026-12-02", now: Date.parse(T) });
  assert.deepEqual(r.stock.rows.map((x) => [x.item_guid, x.stock_qty]), [["g-1", 120]]);
  assert.deepEqual(r.balances.rows.map((x) => [x.customer_guid, x.customer_account_guid, x.credit_limit]), [["c-1", "a-1", 1000]]);
  assert.equal(r.movements.items[0].customerGuid, "c-1");
});

test("producer: approved identities ⇒ stock and balance rows in the Ameen query shape", async () => {
  const rows = [approved("item", "g-1", "10"), approved("party", "c-1", "8201")];
  const r = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: rows, date: "2026-12-02", now: Date.parse(T) });
  assert.equal(r.summary.stock.ok, true, JSON.stringify(r.summary.stock));
  assert.deepEqual(r.stock.rows.map((x) => [x.item_guid, x.stock_qty]), [["g-1", 120]]);
  assert.equal(r.summary.balances.ok, true, JSON.stringify(r.summary.balances));
  assert.equal(r.balances.rows[0].customer_guid, "c-1");
  assert.equal(r.balances.rows[0].balance, 500);
  assert.equal(r.summary.dailyProfit.ok, true);
});

test("last invoices per party: posted, dated sale/purchase heads only", () => {
  const books = { "4:1": { kind: "sale" }, "1:0": { kind: "purchase" }, "5:1": { kind: "sale_return" } };
  const heads = [
    { book_code: "4:1", posted: true, date: "2026-12-01T00:00:00", party_id: "8201", doc_id: "9", total: 1000, discount: 50, rate: 0.5 },
    { book_code: "4:1", posted: true, date: "2026-12-01T00:00:00", party_id: "8201", doc_id: "8", total: 7, discount: 0, rate: 1 },
    { book_code: "4:1", posted: true, date: "2026-11-01T00:00:00", party_id: "8201" },
    { book_code: "4:1", posted: false, date: "2026-12-02T00:00:00", party_id: "8201" },
    { book_code: "4:1", posted: true, date: "1899-12-30T00:00:00", party_id: "8201" },
    { book_code: "1:0", posted: true, date: "2026-10-01T00:00:00", party_id: "3101" },
    { book_code: "5:1", posted: true, date: "2026-12-02T00:00:00", party_id: "8201" },
  ];
  assert.deepEqual(lastInvoicesByParty(heads, books), {
    8201: { lastSale: "2026-12-01", lastPurchase: null, lastSaleUsd: 475, lastPurchaseUsd: null }, 3101: { lastSale: null, lastPurchase: "2026-10-01", lastSaleUsd: null, lastPurchaseUsd: null } });
});

test("customer invoices: a 60-day window like the Ameen sync, never the report day alone (Codex on f135f85f)", async () => {
  assert.equal(invoiceWindowFrom("2026-12-07"), "2026-10-08");
  assert.equal(invoiceWindowFrom("2026-03-01"), "2025-12-31");
  assert.throws(() => invoiceWindowFrom("07/12/2026"));
  const r = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: [], date: "2026-12-02", now: Date.parse(T) });
  assert.equal(r.summary.invoicesFrom, "2026-10-03");
  const x = await produceReports({ snapshotDir: snapshot(), ameenStock, ameenBalances, identityRows: [], date: "2026-12-02", invoicesFrom: "2026-11-01", now: Date.parse(T) });
  assert.equal(x.summary.invoicesFrom, "2026-11-01");
  const ps = fs.readFileSync(new URL("../../tools/edari-read/run-edari-report-publisher.ps1", import.meta.url), "utf8");
  assert.match(ps, /\[int\]\$InvoicePeriodDays = 60/);
  assert.match(ps, /'--invoices-from', \$invoicesFrom/);
});
