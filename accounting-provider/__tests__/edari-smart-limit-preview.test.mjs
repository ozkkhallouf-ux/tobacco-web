// معاينة أثر تصنيف دفتر الإداري على الحد الذكي (workers/edari-smart-limit-preview.js). بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { produceReports } = require("../workers/edari-report-producer.js");
const { smartLimitPreview, withCurrentRule } = require("../workers/edari-smart-limit-preview.js");
const MAPPING = require("../config/edari-odbc.mapping.json");

const T = "2026-12-12T15:00:00+03:00";
const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const ev = [{ kind: "owner_decision", ref: "test" }, { kind: "fingerprint", ref: "test" }];
const link = (ameenId, edariId) => ({ entity: "party", ameenId, edariId, status: "approved", cardinality: "one_to_one", evidence: ev, approvedBy: "owner", approvedAt: "2026-12-02T20:00:00Z" });
const identityRows = [link(G1, "8201"), link(G2, "8202")];

function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-slp-"));
  const L = (Seq, Acc, Two, Dept, Am, extra = {}) => ({ Seq, Num: `v${Seq}`, Date: "2026-12-10", Acc, Two, Dept, Am, Equal: 1, Curr: "1", BillKind: 0, BillSeq: null, BillNum: null, Exp1: "", UnPosted: false, DtCreated: T, DtModified: T, ...extra });
  const raw = {
    items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 1 }],
    accounts_raw: [
      { Seq: 7, Num: "13", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 1 },
      { Seq: 701, Num: "132", Name1: "صندوق", Master: 7, Acur: 0, SubCount: 0, Tot1: 60, Tot2: 0 },
      { Seq: 4100, Num: "41", Name1: "المبيعات", Master: 0, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 140 },
      { Seq: 8201, Num: "1101", Name1: "زبون", Master: 82, Acur: 0, SubCount: 0, Tot1: 100, Tot2: 90 },
      { Seq: 8202, Num: "1102", Name1: "زبون ثان", Master: 82, Acur: 0, SubCount: 0, Tot1: 30, Tot2: 0 },
      { Seq: 8203, Num: "1103", Name1: "زبون غير مربوط", Master: 82, Acur: 0, SubCount: 0, Tot1: 40, Tot2: 0 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 1 }],
    ledger_raw: [
      L(1, 8201, 4100, true, 100, { Num: "f500", BillKind: 4, BillSeq: 500, BillNum: 7000 }),
      L(2, 4100, 8201, false, 100, { Num: "f500", BillKind: 4, BillSeq: 500, BillNum: 7000 }),
      L(3, 8201, 701, false, 60),
      L(4, 701, 8201, true, 60),
      // نقل دين 30 من الزبون الأول إلى الثاني.
      L(5, 8201, 8202, false, 30),
      L(6, 8202, 8201, true, 30),
      L(7, 8203, 4100, true, 40),
      L(8, 4100, 8203, false, 40),
    ],
    invoice_heads_raw: [],
    invoice_lines_changed: [],
  };
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: T, finishedAt: T, queries }));
  return dir;
}

async function runDir(snapDir) {
  const now = Date.parse(T);
  const res = await produceReports({ snapshotDir: snapDir, identityRows, date: "2026-12-12", now });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-slp-run-"));
  const items = res.balances.rows.map((r) => ({ key: r.customer_guid, name: r.customer_name, balance: r.balance, customerGuid: r.customer_guid, accountCode: "" }));
  fs.writeFileSync(path.join(dir, "balance-report.json"), JSON.stringify({ summary: { source: "ameen_customer_balances", reportDate: "2026-12-12", syncedAt: new Date(now).toISOString() }, items }));
  fs.writeFileSync(path.join(dir, "customer-invoices.json"), JSON.stringify(res.invoices));
  return dir;
}

test("current rule rewrites only the credit side of a debt transfer", () => {
  const report = { summary: {}, items: [{ movements: [
    { lineKind: "debt_transfer", credit: 30, debit: 0 },
    { lineKind: "debt_transfer", credit: 0, debit: 30 },
    { lineKind: "sale_payment", credit: 10, debit: 0 },
  ] }] };
  const { report: out, rewritten } = withCurrentRule(report);
  assert.equal(rewritten, 1);
  assert.deepEqual(out.items[0].movements.map((m) => m.lineKind), ["adjustment", "debt_transfer", "sale_payment"]);
  assert.equal(report.items[0].movements[0].lineKind, "debt_transfer", "the input report is not mutated");
});

test("preview: in-memory classification, both rules through the site engine, unmapped parties counted outside", async () => {
  const snap = snapshot();
  const before = JSON.stringify(MAPPING.lineKinds);
  const out = await smartLimitPreview({ snapshotDir: snap, runDir: await runDir(snap), identityRows });
  assert.equal(out.readOnly, true);
  assert.equal(out.reportDate, "2026-12-12");
  assert.equal(out.lineKinds["debt_transfer:credit"].count, 1);
  assert.equal(out.lineKinds["debt_transfer:credit"].usd, 30);
  assert.equal(out.debtTransferCreditLinesRewrittenForCurrent, 1);
  assert.deepEqual(out.eligibility.policy, { eligible: true, reason: null });
  assert.deepEqual(out.customers.map((c) => c.customerGuid).sort(), [G1, G2]);
  assert.deepEqual({ ...out.outsideEngine, list: undefined }, { customers: 1, withMovements: 1, debitBalanceUsd: 40, list: undefined });
  assert.deepEqual(out.outsideEngine.list.map((x) => [x.customerGuid, x.name, x.closingBalance]), [["edari-party:8203", "زبون غير مربوط", 40]]);
  assert.equal(JSON.stringify(MAPPING.lineKinds), before, "the mapping on disk is not changed");
  assert.equal(MAPPING.lineKinds.verified, false);
  assert.deepEqual(out.employeeParties.map((x) => x.seq), MAPPING.lineKinds.employeeParties);
});
