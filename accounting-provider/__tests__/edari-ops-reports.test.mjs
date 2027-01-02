// المشتريات والمناقلات وأرصدة الحسابات من الإداري (lib/edari-ops-reports.js). بيانات مصطنعة، بأشكال مثبتة من سجل الرقابة.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { produceReports } = require("../workers/edari-report-producer.js");
const { buildArgs } = require("../workers/edari-report-publisher.js");

const T = "2026-12-28T15:00:00+03:00";
const DATE = "2026-12-28";
const head = (Seq, Num, Kind, Date, x = {}) => ({ Seq, Num, Kind, Book: 0, Date: `${Date}T00:00:00+03:00`, Two: 0, curr: 0, Equa: 1, Total: 0, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "", ...x });
let seq = 0;
const line = (BillSeq, Kind, Mat, Mst, Quant, Price = 0, x = {}) => ({ Seq: ++seq, BillSeq, Kind, Book: 0, Mat, Mst, Quant, OBonus: 0, Price, OUnt: 1, OCurAvrg: 1, DtCreated: T, DtModified: T, Version: 1, ...x });

function snapshot(mut = () => {}) {
  seq = 0;
  const raw = {
    items_raw: [
      { Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, CurTot1: 0 },
      { Seq: 11, Num: "0006", Name1: "كينت", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, CurTot1: 0 },
    ].map((x) => ({ SellPr1: 0, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, ...x })),
    accounts_raw: [
      { Seq: 31, Num: "31", Name1: "الموردون", Master: 0, Acur: 0, SubCount: 2 },
      { Seq: 391, Num: "3191", Name1: "مورد تجريبي", Master: 31, Acur: 0, SubCount: 0, Tot1: 100, Tot2: 1100 },
      { Seq: 318, Num: "3102", Name1: "مورد ليرة", Master: 31, Acur: 2, SubCount: 0, Tot1: 5, Tot2: 0, CTot1: 70000, CTot2: 0 },
    ],
    masters_raw: [], stock_by_store: [{ Mat: 10, Mst: 1, Qty: 5 }, { Mat: 11, Mst: 1, Qty: 5 }], ledger_raw: [],
    invoice_heads_raw: [
      head(100, "41", 1, "2026-12-20", { Two: 391, Total: 530 }),
      head(101, "42", 1, "2026-12-27", { Two: 391, Total: 660, DisCnt: 10 }),
      head(102, "9", 2, "2026-12-27", { Two: 391, Total: 70 }),
      head(103, "1", 1, "2026-01-02", { Two: 391, Total: 9 }),
      head(200, "51", 7, "2026-12-13"),
      head(201, "52", 7, "2026-12-14"),
      head(202, "53", 7, "2026-12-15"),
    ],
    invoice_lines_changed: [
      line(100, 1, 10, 2, 100, 5.3),
      line(101, 1, 10, 2, 100, 6.6), line(101, 1, 11, 2, 5, 0),
      line(102, 2, 10, 2, 10, 7),
      line(103, 1, 10, 2, 1, 9),
      // اتجاهان في مستند واحد: 3 ← 1 ثم 1 ← 2.
      line(200, 8, 10, 3, 25), line(200, 7, 10, 1, 25), line(200, 8, 11, 1, 200), line(200, 7, 11, 2, 200),
      // من المستودع إلى نفسه: بلا أثر.
      line(201, 8, 10, 2, 4), line(201, 7, 10, 2, 4),
      // كميتا الزوج مختلفتان: لا يُنشر.
      line(202, 8, 10, 3, 4), line(202, 7, 10, 1, 5),
    ],
  };
  mut(raw);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-ops-"));
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: T, finishedAt: T, queries }));
  return dir;
}
const run = (mut) => produceReports({ snapshotDir: snapshot(mut), identityRows: [], date: DATE, now: Date.parse(T) });

test("purchases: supplier, base-unit price, net total, store, last and weighted average price without returns or free goods", async () => {
  const { purchases: p, summary } = await run();
  assert.equal(p.ok, true, JSON.stringify(p.problems));
  assert.equal(summary.purchaseInvoices.count, 1);
  assert.deepEqual([p.summary.bills, p.summary.returns, p.summary.fromDate, p.summary.toDate, p.summary.totalMismatches], [2, 1, "2026-10-30", DATE, 0]);
  const [s] = p.items;
  assert.equal(s.name, "مورد تجريبي");
  assert.deepEqual(s.invoices.map((i) => [i.number, i.date, i.total, i.isReturn, i.currency, i.warehouseName, i.warehouseCount]), [
    ["9", "2026-12-27", 70, true, "USD", "دوما الاحتياطي", 1],
    ["42", "2026-12-27", 650, false, "USD", "دوما الاحتياطي", 1],
    ["41", "2026-12-20", 530, false, "USD", "دوما الاحتياطي", 1],
  ]);
  const [master, free] = s.invoices[1].items;
  assert.deepEqual([master.itemGuid, master.itemNumber, master.itemName, master.unit, master.qty, master.price, master.lineTotal, master.lastPrice, master.avgPrice],
    ["edari-item:10", "0005", "ماستر", "كروز", 100, 6.6, 660, 6.6, 5.95]);
  assert.equal(free.lastPrice, null, "free goods are not a purchase price");
});

test("purchases: a total that does not match its lines is counted; an unmapped currency refuses the report", async () => {
  let r = await run((raw) => { raw.invoice_heads_raw[0].Total = 999; });
  assert.equal(r.purchases.summary.totalMismatches, 1);
  r = await run((raw) => { raw.invoice_heads_raw[0].curr = 5; });
  assert.equal(r.purchases.ok, false);
  assert.equal(r.purchases.problems[0].kind, "PURCHASE_CURRENCY_UNMAPPED");
});

test("transfers: line kind gives the direction, one row per route, same-store ignored, unmatched pair excluded and named", async () => {
  const { transfers: t } = await run();
  assert.equal(t.ok, true, JSON.stringify(t.problems));
  assert.deepEqual(t.items.map((x) => [x.number, x.sourceWarehouseName, x.destinationWarehouseName, x.items.map((i) => [i.itemName, i.unitName, i.qty])]), [
    ["51", "دوما الأساسي", "مركز", [["ماستر", "كروز", 25]]],
    ["51", "مركز", "دوما الاحتياطي", [["كينت", "كروز", 200]]],
  ]);
  assert.deepEqual(t.summary.skipped, [{ number: "53", date: "2026-12-15", reason: "unpaired" }]);
  assert.deepEqual(t.warnings.map((w) => w.kind), ["TRANSFER_SAME_STORE", "TRANSFER_UNPAIRED"]);
  // ترتيب معكوس (الوجهة أولاً) لا يقلب الاتجاه؛ وسطران بالجهة نفسها لا يُخمَّن اتجاههما.
  const swapped = await run((raw) => { const l = raw.invoice_lines_changed.filter((x) => x.BillSeq === 200); [l[0].Kind, l[1].Kind] = [7, 8]; });
  assert.deepEqual(swapped.transfers.items.find((x) => x.items[0].itemName === "ماستر").sourceWarehouseName, "مركز");
  const same = await run((raw) => { raw.invoice_lines_changed.find((x) => x.BillSeq === 200).Kind = 7; });
  assert.ok(same.transfers.summary.skipped.some((x) => x.number === "51"));
});

test("account balances: leaf accounts, official USD balance, parent name, native balance of SYP accounts", async () => {
  const { accountBalances: a } = await run();
  assert.deepEqual(a.items.map((x) => [x.accountGuid, x.accountName, x.parentName, x.balance, x.debit, x.credit, x.currency, x.balanceNative]), [
    ["edari-account:391", "مورد تجريبي", "الموردون", -1000, 100, 1100, "USD", undefined],
    ["edari-account:318", "مورد ليرة", "الموردون", 5, 5, 0, "SYP", 70000],
  ]);
  assert.deepEqual([a.summary.accountCount, a.summary.nonZeroAccountCount, a.summary.totalDebitBalances, a.summary.totalCreditBalances], [2, 2, 5, 1000]);
});

test("publisher accepts the three builders' output as is, and refuses a wrong shape", async () => {
  const r = await run();
  for (const [kind, body, domain] of [["purchase_invoices", r.purchases, "stock"], ["warehouse_transfers", r.transfers, "stock"], ["account_balances", r.accountBalances, "receivables"]]) {
    const a = buildArgs(kind, body, { date: DATE });
    assert.equal(a.p_domain, domain);
    assert.equal(a.p_payload.report_date, DATE);
    assert.throws(() => buildArgs(kind, { ...body, summary: { ...body.summary, source: "ameen" } }, { date: DATE }), /summary/);
    assert.throws(() => buildArgs(kind, { ...body, items: [{}] }, { date: DATE }), /item/);
  }
  assert.throws(() => buildArgs("account_balances", { ...r.accountBalances, items: [] }, { date: DATE }), /items/);
});
