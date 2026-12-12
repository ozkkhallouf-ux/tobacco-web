// دليل الظل للفواتير والصناديق والأرباح: يُسجَّل كما هو، والفراغ أو القِدم أو التباعد يُرفض قبل أي اتصال.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { reconcileMovements } = require("../lib/movement-reconcile.js");
const { recordCutoverEvidence } = require("../workers/edari-cutover-evidence.js");

const NOW = Date.parse("2026-12-07T18:00:00Z");
const t = (min) => new Date(NOW - min * 60000).toISOString();
const A = (type, number, extra = {}) => ({ type, number, date: "2026-12-06", total: 100, lineCount: 2, qty: 5, ...extra });
const E = (docId, remarks, extra = {}) => ({ docId, remarks, date: "2026-12-06", total: 100, lines: [{ qty: 2 }, { qty: 3 }], ...extra });
const rec = (over = {}) => reconcileMovements({
  ameenBills: [A("مبيعات", 10)], edariBills: [E("1", "أمين مبيعات 10")],
  ameenCash: [{ key: "136|2026-12-06", value: 50 }], edariCash: [{ key: "136|2026-12-06", value: 50 }],
  meta: { ameenReadAt: t(5), edariReadAt: t(4) }, ...over,
});
// يوم بأسماء ملخص الربح نفسها على الطرفين (tools/daily-profit-lib.ps1 / getDailyProfit).
const day = (o = {}) => ({ sales_gross: 100, sales_cost: 80, discounts: 1, sales_extras: 0, returns: 0, returns_cost: 0, net_sales: 99, net_cost: 80, gross_profit: 19, expenses: 9, net_profit: 10, ...o });
const profit = (edariGross = 100) => ({
  schema: "ozk.edari-profit-compare.v1", ameenReadAt: t(5), edariReadAt: t(4),
  days: [{ date: "2026-12-06", ameen: day(), edari: day({ sales_gross: edariGross }) }],
});
const fakeRpc = () => {
  const calls = [];
  return { calls, getRpc: async () => async (name, args) => { calls.push({ name, args }); return calls.length; } };
};

test("clean evidence: three domains recorded with total 0 by the worker", async () => {
  const f = fakeRpc();
  const r = await recordCutoverEvidence({ reconcile: rec(), profit: profit(), getRpc: f.getRpc, now: NOW });
  assert.equal(r.clean, true);
  assert.equal(r.status, "ok");
  assert.deepEqual(f.calls.map((c) => [c.name, c.args.p_domain, c.args.p_total]), [
    ["accounting_shadow_record_run", "invoices", 0],
    ["accounting_shadow_record_run", "supabase_sync", 0],
    ["accounting_shadow_record_run", "reports_profit", 0],
  ]);
});

test("every difference is recorded as a diff (cost included), never smoothed", async () => {
  const f = fakeRpc();
  const reconcile = rec({ edariBills: [E("1", "أمين مبيعات 10", { total: 101 }), E("2", "فاتورة جديدة")], edariCash: [{ key: "136|2026-12-06", value: 49 }] });
  const p = profit(100);
  p.days[0].edari.sales_cost = 79;
  const r = await recordCutoverEvidence({ reconcile, profit: p, getRpc: f.getRpc, now: NOW });
  assert.equal(r.clean, false);
  assert.deepEqual(r.domains.invoices.byKind, { "invoice:diff": 1, "invoice:untagged_in_edari": 1 });
  assert.equal(r.domains.invoices.total, 2);
  assert.deepEqual(r.domains.supabase_sync.byKind, { "cash:diff": 1 });
  assert.deepEqual(r.domains.reports_profit.byKind, { "profit:sales_cost": 1 });
  assert.equal(f.calls.find((c) => c.args.p_domain === "invoices").args.p_total, 2, "the database receives the real total");
});

test("refused before any login: stale, skewed, empty or incomplete inputs", async () => {
  const f = fakeRpc();
  const refuse = (args, re) => assert.rejects(recordCutoverEvidence({ getRpc: f.getRpc, now: NOW, ...args }), (e) => e.code === "EVIDENCE_REFUSED" && re.test(e.message));
  await refuse({ reconcile: rec({ meta: { ameenReadAt: t(40), edariReadAt: t(39) } }) }, /stale/);
  await refuse({ reconcile: rec({ meta: { ameenReadAt: t(25), edariReadAt: t(2) } }) }, /apart/);
  await refuse({ reconcile: rec({ meta: {} }) }, /ameenReadAt and edariReadAt required/);
  await refuse({ reconcile: rec({ ameenBills: [], edariBills: [] }) }, /no bills/);
  await refuse({ reconcile: rec({ ameenCash: [], edariCash: [] }) }, /no cash rows/);
  const p = profit();
  delete p.days[0].edari.returns_cost;
  await refuse({ reconcile: rec(), profit: p }, /missing on one side/);
  await refuse({ reconcile: rec(), profit: { ...profit(), days: [] } }, /no days/);
  // غياب ليس صفراً (Codex على 5dbfac9f): طرفان null، أو قيمة null أو نصية، لا تصير مقارنة نظيفة.
  const nullSides = profit(); nullSides.days[0].ameen = null; nullSides.days[0].edari = null;
  await refuse({ reconcile: rec(), profit: nullSides }, /missing ameen or edari side/);
  const nullField = profit(); nullField.days[0].ameen.sales_gross = null; nullField.days[0].edari.sales_gross = null;
  await refuse({ reconcile: rec(), profit: nullField }, /missing on one side/);
  const textField = profit(); textField.days[0].edari.sales_gross = "12";
  await refuse({ reconcile: rec(), profit: textField }, /missing on one side/);
  assert.equal(f.calls.length, 0, "no rpc at all");
});

test("expenses, invoice extras and net profit are compared and required (Codex 3e2144de)", async () => {
  const f = fakeRpc();
  // المبيعات والكلفة متطابقة، والمصروفات والربح الصافي مختلفان ⇒ ليس دليلاً نظيفاً.
  const p = profit();
  Object.assign(p.days[0].edari, { expenses: 0, net_profit: 20 });
  const r = await recordCutoverEvidence({ reconcile: rec(), profit: p, getRpc: f.getRpc, now: NOW });
  assert.deepEqual(r.domains.reports_profit.byKind, { "profit:expenses": 1, "profit:net_profit": 1 });
  assert.equal(r.domains.reports_profit.total, 2);
  const x = profit();
  x.days[0].ameen.sales_extras = 3;
  const rx = await recordCutoverEvidence({ reconcile: rec(), profit: x, getRpc: f.getRpc, now: NOW });
  assert.deepEqual(rx.domains.reports_profit.byKind, { "profit:sales_extras": 1 });
  for (const field of ["expenses", "sales_extras", "net_profit"]) {
    const gap = profit();
    delete gap.days[0].ameen[field];
    await assert.rejects(recordCutoverEvidence({ reconcile: rec(), profit: gap, getRpc: f.getRpc, now: NOW }), /missing on one side/, field);
  }
});

test("dry run records nothing and needs no identity", async () => {
  const r = await recordCutoverEvidence({ reconcile: rec(), dryRun: true, now: NOW });
  assert.equal(r.domains.invoices.status, "dry_run");
  assert.equal(r.clean, true);
  assert.equal(r.domains.reports_profit, undefined, "no profit file ⇒ no reports_profit evidence");
});

test("a refused record (domain without an Edari shadow) is reported per domain", async () => {
  const getRpc = async () => async (name, args) => { if (args.p_domain === "supabase_sync") throw new Error("domain_has_no_shadow"); return 7; };
  const r = await recordCutoverEvidence({ reconcile: rec(), getRpc, now: NOW });
  assert.equal(r.domains.invoices.status, "recorded");
  assert.equal(r.domains.supabase_sync.status, "record_failed");
  assert.match(r.domains.supabase_sync.error, /domain_has_no_shadow/);
  assert.equal(r.status, "error");
});

test("--only records the named domains alone; an unknown domain is refused before any login", async () => {
  const f = fakeRpc();
  const reconcile = rec({ edariCash: [{ key: "136|2026-12-06", value: 49 }] });
  const r = await recordCutoverEvidence({ reconcile, getRpc: f.getRpc, now: NOW, only: ["invoices"] });
  assert.deepEqual(Object.keys(r.domains), ["invoices"]);
  assert.equal(r.clean, true, "the historical cash diff is not part of an invoices-only record");
  assert.deepEqual(f.calls.map((c) => c.args.p_domain), ["invoices"]);
  const g = fakeRpc();
  await assert.rejects(recordCutoverEvidence({ reconcile, getRpc: g.getRpc, now: NOW, only: ["reports_profit"] }), (e) => e.code === "EVIDENCE_REFUSED" && /no evidence for reports_profit/.test(e.message));
  await assert.rejects(recordCutoverEvidence({ reconcile, getRpc: g.getRpc, now: NOW, only: [] }), /no domain named/);
  assert.equal(g.calls.length, 0);
});
