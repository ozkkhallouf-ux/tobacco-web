// ناشر تقارير الإداري (الهجرة 37): بيانات مصطنعة فقط، بلا شبكة. الأوضاع من ملف وهمي، وrpc مزيّفة.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const modesLib = require("../lib/domain-modes.js");
const { loadModes } = require("../lib/local-modes.js");
const { runCycle, buildArgs, activeKinds, PAYLOADS, main } = require("../workers/edari-report-publisher.js");

const NOW = Date.parse("2026-12-05T10:00:00Z");
const DATE = "2026-12-05";
const FAKE_READ = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: false, method: null, evidence: null } };
const edariEntry = { primary: "edari", shadow: null, cutoverAt: "2026-12-05T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-04T00:00:00Z" };
function modesFor(edariDomains = []) {
  const m = modesLib.defaultModes();
  for (const d of edariDomains) m.domains[d] = { ...edariEntry };
  return { state: "ok", modes: modesLib.validateModes(m, FAKE_READ) };
}
const ALL = ["stock", "receivables", "invoices", "print_auto", "print_manual", "reprint", "archive", "supabase_sync", "reports_profit"];

function producerDir({ finishedAt = "2026-12-05T09:55:00Z", ok = {}, drop = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-pub-"));
  const brief = (k) => ({ ok: ok[k] !== false, count: 1, problems: ok[k] === false ? 2 : 0, firstProblems: [] });
  const files = {
    "summary.json": { schema: "ozk.edari-report-producer.v1", date: DATE, snapshot: { startedAt: finishedAt, finishedAt, profile: "full" },
      stock: brief("stock"), balances: brief("balances"), customerInvoices: brief("customerInvoices"), customerMovements: brief("customerMovements"), dailyMovement: brief("dailyMovement"), dailyProfit: brief("dailyProfit"), invoiceSeries: brief("invoiceSeries"), itemSales: brief("itemSales"), itemDetails: brief("itemDetails"), itemCosts: brief("itemCosts"), purchaseInvoices: brief("purchaseInvoices"), warehouseTransfers: brief("warehouseTransfers"), accountBalances: brief("accountBalances"), sent: false },
    "stock-report.json": { summary: { reportDate: DATE, source: "ameen_sql_agent", totalStockItems: 1 }, items: [{ key: "ماستر", name: "ماستر", stockQty: 120 }] },
    "balance-report.json": { summary: { reportDate: DATE, source: "ameen_customer_balances" }, items: [{ key: "زبون", name: "زبون", balance: 500 }] },
    "customer-invoices.json": { ok: true, items: [{ customer: "زبون", invoices: [] }], summary: { payloadVersion: 2, provider: "edari", fromDate: DATE, customers: 1, bills: 0 }, problems: [] },
    "customer-movements.json": { ok: true, problems: [], summary: { periodDays: 92, fromDate: "2026-09-04", customers: 1, maxPerCustomer: 300, billLinks: null, lineKinds: null },
      items: [{ name: "زبون", customerGuid: "g1", openingBalance: 0, closingBalance: 500, truncated: false, movements: [{ date: DATE, debit: 500, credit: 0, billGuid: "edari:7", balance: 500 }] }] },
    "daily-movement.json": { ok: true, problems: [], payload: { date: DATE, provider: "edari", payments: [], cashboxes: [{ name: "صندوق" }] } },
    "daily-profit.json": { ok: true, problems: [], payload: { report_date: DATE, currency: "USD", source: "edari", sales_gross: 100, net_profit: 12, missing_cost_lines: 0, undated_sale_bills: 0 } },
    "invoice-series.json": { ok: true, problems: [], summary: { seriesCount: 1, provider: "edari" }, items: [{ typeGuid: "edari-book:4:1", typeName: "مبيعات", billType: 1, channel: "wholesale", lastNo: 7211, nextNo: 7212, bills: 3, lastDate: DATE }] },
    "item-sales.json": { ok: true, problems: [], summary: { payloadVersion: 1, provider: "edari", windowDays: 30, fromDate: "2026-11-06", toDate: DATE, billTypes: [1, 3], includesAnonymous: true, itemCount: 1 },
      items: [{ itemGuid: "edari-item:5", name: "ماستر", saleQty: 120, returnQty: 2, saleInvoiceCount: 4, returnInvoiceCount: 1 }] },
    "item-details.json": { ok: true, problems: [], summary: { source: "ameen_item_details", provider: "edari", item_count: 1, with_stores: 1, note: "stores_only_no_cost" },
      items: [{ key: "ماستر", itemGuid: "edari-item:5", num: "0005", name: "ماستر", unit2Factor: 50, stores: [{ name: "مركز", qty: 120 }] }] },
    "item-costs.json": { ok: true, problems: [], summary: { source: "edari_item_costs", provider: "edari", payloadVersion: 1, currency: "$", basis: "CurAvrg_per_unit1", item_count: 1, with_cost: 1 },
      items: [{ itemGuid: "edari-item:5", name: "ماستر", avgCost: 7.289 }] },
    "purchase-invoices.json": { ok: true, problems: [], summary: { source: "edari_purchase_invoices", provider: "edari", payloadVersion: 1, fromDate: "2026-10-07", toDate: DATE }, items: [{ name: "مورد", invoices: [] }] },
    "warehouse-transfers.json": { ok: true, problems: [], summary: { source: "edari_warehouse_transfers", provider: "edari", payloadVersion: 1, fromDate: "2026-10-07", toDate: DATE }, items: [{ date: DATE, sourceWarehouseName: "دوما", destinationWarehouseName: "مركز", items: [] }] },
    "account-balances.json": { ok: true, problems: [], summary: { source: "edari_account_balances", provider: "edari", payloadVersion: 1 }, items: [{ accountGuid: "edari-account:701", accountName: "صندوق", balance: 5 }] },
  };
  for (const [name, body] of Object.entries(files)) if (!drop.includes(name)) fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
  return dir;
}

function fakeRpc({ fail = {} } = {}) {
  const calls = [];
  let created = 0;
  const getRpc = async () => {
    created++;
    return async (name, args) => {
      calls.push({ name, args });
      if (name === "accounting_edari_publish_report" && fail[args.p_kind]) throw new Error(fail[args.p_kind]);
      return name === "accounting_edari_publish_report" ? { published: true, id: `id-${calls.length}` } : null;
    };
  };
  return { getRpc, calls, created: () => created };
}

test("mapping: every payload kind maps to the domain documented in migration 37 (customer_invoices: migration 39)", () => {
  assert.deepEqual(Object.fromEntries(PAYLOADS.map((p) => [p.kind, p.domain])), {
    stock: "stock", balances: "receivables", customer_invoices: "invoices", customer_movements: "receivables", daily_movement: "supabase_sync", daily_profit: "reports_profit", invoice_series: "invoices",
    item_sales: "stock", item_details: "stock", item_costs: "stock",
    purchase_invoices: "stock", warehouse_transfers: "stock", account_balances: "receivables",
  });
  for (const p of PAYLOADS) assert.equal(modesLib.BUSINESS_DOMAINS[p.domain].kind, "read", `${p.domain} is a read domain`);
  const sql = fs.readFileSync(new URL("../../supabase/proposed/37-edari-report-publish.sql", import.meta.url), "utf8");
  const sql39 = fs.readFileSync(new URL("../../supabase/proposed/39-customer-invoices-domain.sql", import.meta.url), "utf8");
  const sql48 = fs.readFileSync(new URL("../../supabase/proposed/48-edari-invoice-series.sql", import.meta.url), "utf8");
  const sql49 = fs.readFileSync(new URL("../../supabase/proposed/49-edari-item-reports.sql", import.meta.url), "utf8");
  const sql51 = fs.readFileSync(new URL("../../supabase/proposed/51-edari-item-costs.sql", import.meta.url), "utf8");
  const sql74 = fs.readFileSync(new URL("../../supabase/proposed/74-edari-ops-reports.sql", import.meta.url), "utf8");
  for (const p of PAYLOADS) {
    if (p.kind === "customer_invoices") {
      assert.match(sql, /when 'customer_invoices' then 'receivables'/, "37 as applied");
      assert.match(sql39, /c_to\s+constant text := 'when ''customer_invoices'' then ''invoices''';/, "39 moves it to invoices");
      continue;
    }
    if (p.kind === "invoice_series") {
      assert.match(sql48, /when ''invoice_series'' then ''invoices''/, "48 adds invoice_series on invoices");
      assert.match(sql48, /when ''invoice_series'' then ''ameen_invoice_series''/, "48 targets the Ameen series source");
      continue;
    }
    if (["purchase_invoices", "warehouse_transfers", "account_balances"].includes(p.kind)) {
      assert.ok(sql74.includes(`when ''${p.kind}'' then ''${p.domain}''`), `74 adds ${p.kind} on ${p.domain}`);
      continue;
    }
    if (p.kind === "item_costs") {
      assert.match(sql51, /when ''item_costs'' then ''stock''/, "51 adds item_costs on stock");
      assert.match(sql51, /insert into public\.item_costs \(match_key, item_guid, item_name, avg_cost, currency, updated_at\)/, "51 upserts item_costs");
      continue;
    }
    if (p.kind === "item_sales" || p.kind === "item_details") {
      assert.match(sql49, new RegExp(`when ''${p.kind}'' then ''stock''`), `49 adds ${p.kind} on stock`);
      assert.match(sql49, new RegExp(`when ''${p.kind}'' then ''ameen_${p.kind}''`), `49 targets the Ameen ${p.kind} source`);
      continue;
    }
    assert.match(sql, new RegExp(`when '${p.kind}' then '${p.domain}'`), `SQL maps ${p.kind} to ${p.domain}`);
  }
});

test("today (every domain on ameen): idle, no rpc, no sign-in", async () => {
  const f = fakeRpc();
  const r = await runCycle({ inDir: producerDir(), modesLoaded: modesFor([]), apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "idle_not_active");
  assert.ok(r.results.every((x) => x.action === "idle"));
  assert.equal(f.created(), 0);
  assert.deepEqual(activeKinds(modesFor([])), []);
});

test("modes file missing or invalid: idle (fail closed), no rpc", async () => {
  const f = fakeRpc();
  const missing = loadModes(path.join(os.tmpdir(), "no-such-dir", "modes.json"), FAKE_READ);
  assert.equal(missing.state, "missing");
  let r = await runCycle({ inDir: producerDir(), modesLoaded: missing, apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "idle_modes_missing");
  // ملف يذكر الإداري بلا قراءة متحقق منها (edari.constants.json اليوم) = invalid.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "modes-")), "modes.json");
  const m = modesLib.defaultModes(); m.domains.stock = { ...edariEntry };
  fs.writeFileSync(file, JSON.stringify(m));
  const invalid = loadModes(file, { read: { verified: false }, write: { verified: false } });
  assert.equal(invalid.state, "invalid");
  r = await runCycle({ inDir: producerDir(), modesLoaded: invalid, apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "idle_modes_invalid");
  assert.equal(f.created(), 0);
});

test("stock on edari, dry run: planned, nothing sent, other domains idle", async () => {
  const f = fakeRpc();
  const r = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(["stock"]), apply: false, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "dry_run");
  assert.deepEqual(r.results.map((x) => `${x.kind}:${x.action}`), ["stock:planned", "balances:idle", "customer_invoices:idle", "customer_movements:idle", "daily_movement:idle", "daily_profit:idle", "invoice_series:idle", "item_sales:planned", "item_details:planned", "item_costs:planned", "purchase_invoices:planned", "warehouse_transfers:planned", "account_balances:idle"]);
  assert.equal(f.created(), 0, "dry run never signs in");
  assert.ok(r.results[0].bytes > 0);
  assert.equal(r.results[0].args, undefined, "payload not copied into the report");
});

test("all domains on edari, apply: one rpc per payload, then one status per domain", async () => {
  const f = fakeRpc();
  const r = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(ALL), apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "published", JSON.stringify(r.results));
  const pubs = f.calls.filter((c) => c.name === "accounting_edari_publish_report");
  assert.deepEqual(pubs.map((c) => `${c.args.p_kind}>${c.args.p_domain}`), ["stock>stock", "balances>receivables", "customer_invoices>invoices", "customer_movements>receivables", "daily_movement>supabase_sync", "daily_profit>reports_profit", "invoice_series>invoices", "item_sales>stock", "item_details>stock", "item_costs>stock", "purchase_invoices>stock", "warehouse_transfers>stock", "account_balances>receivables"]);
  assert.deepEqual(pubs.map((c) => c.args.p_payload.report_date), Array(PAYLOADS.length).fill(DATE));
  const profit = pubs[5].args.p_payload.summary;
  assert.equal(profit.complete, true);
  assert.equal(profit.sync_mode, "today");
  assert.equal(profit.synced_at, new Date(NOW).toISOString());
  const status = f.calls.filter((c) => c.name === "accounting_provider_report_status");
  assert.deepEqual(status.map((c) => `${c.args.p_domain}:${c.args.p_provider}:${c.args.p_connection}`), ["stock:edari:ok", "receivables:edari:ok", "invoices:edari:ok", "supabase_sync:edari:ok", "reports_profit:edari:ok"]);
  assert.equal(f.created(), 1, "one sign-in per cycle");
});

test("producer refusal, missing report or invalid payload: not sent, domain reported as error", async () => {
  const f = fakeRpc();
  const dir = producerDir({ ok: { balances: false }, drop: ["stock-report.json"] });
  fs.writeFileSync(path.join(dir, "daily-movement.json"), JSON.stringify({ ok: true, payload: { date: "2026-12-04", payments: [], cashboxes: [] } }));
  const r = await runCycle({ inDir: dir, modesLoaded: modesFor(ALL), apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "partial");
  const by = Object.fromEntries(r.results.map((x) => [x.kind, x]));
  assert.equal(by.stock.action, "refused");
  assert.match(by.stock.reason, /missing stock-report\.json/);
  assert.match(by.balances.reason, /producer_refused \(2 problems\)/);
  assert.match(by.daily_movement.reason, /invalid_payload/);
  assert.equal(by.customer_invoices.action, "published");
  assert.equal(by.customer_movements.action, "published");
  assert.equal(by.daily_profit.action, "published");
  const status = Object.fromEntries(f.calls.filter((c) => c.name === "accounting_provider_report_status").map((c) => [c.args.p_domain, c.args]));
  assert.equal(status.stock.p_connection, "error");
  assert.equal(status.receivables.p_connection, "error", "balances refused ⇒ receivables not healthy even though invoices went out");
  assert.match(status.receivables.p_last_error, /balances: producer_refused/);
  assert.equal(status.supabase_sync.p_connection, "error");
  assert.equal(status.reports_profit.p_connection, "ok");
  assert.equal(status.reports_profit.p_last_sync_at, new Date(NOW).toISOString());
});

test("stale or foreign snapshot: nothing published", async () => {
  const f = fakeRpc();
  let r = await runCycle({ inDir: producerDir({ finishedAt: "2026-12-05T08:00:00Z" }), modesLoaded: modesFor(["stock"]), apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.results[0].action, "refused");
  assert.match(r.results[0].reason, /snapshot_stale/);
  const dir = producerDir();
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ schema: "other" }));
  r = await runCycle({ inDir: dir, modesLoaded: modesFor(["stock"]), apply: true, getRpc: f.getRpc, now: NOW });
  assert.match(r.results[0].reason, /not a producer summary/);
  assert.equal(f.calls.filter((c) => c.name === "accounting_edari_publish_report").length, 0);
});

test("rpc failure (e.g. server says domain_not_edari): failed, cycle continues, status error", async () => {
  const f = fakeRpc({ fail: { stock: "accounting_edari_publish_report: HTTP 403 domain_not_edari" } });
  const r = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(["stock", "reports_profit"]), apply: true, getRpc: f.getRpc, now: NOW });
  assert.equal(r.status, "failed");
  assert.equal(r.results.find((x) => x.kind === "daily_profit").action, "published");
  const st = f.calls.filter((c) => c.name === "accounting_provider_report_status");
  assert.deepEqual(st.map((c) => `${c.args.p_domain}:${c.args.p_connection}`), ["stock:error", "reports_profit:ok"]);
});

test("buildArgs mirrors the server's minimal checks", () => {
  const opts = { date: DATE, nowIso: "2026-12-05T10:00:00.000Z" };
  assert.throws(() => buildArgs("stock", { summary: { source: "ameen_customer_balances", reportDate: DATE }, items: [{ key: "k" }] }, opts), /summary\.source/);
  assert.throws(() => buildArgs("balances", { summary: { source: "ameen_customer_balances", reportDate: DATE }, items: [] }, opts), /items with key/);
  assert.throws(() => buildArgs("customer_invoices", { summary: { payloadVersion: 1 }, items: [] }, opts), /payloadVersion/);
  assert.throws(() => buildArgs("customer_movements", { summary: { fromDate: DATE }, items: [] }, opts), /periodDays, fromDate/);
  assert.throws(() => buildArgs("customer_movements", { summary: { periodDays: 92, fromDate: DATE } }, opts), /items must be an array/);
  assert.equal(buildArgs("customer_movements", { summary: { periodDays: 92, fromDate: DATE }, items: [] }, opts).p_domain, "receivables");
  assert.throws(() => buildArgs("daily_profit", { payload: { report_date: DATE, sales_gross: 1 } }, opts), /net_profit/);
  const p = buildArgs("daily_profit", { payload: { report_date: DATE, sales_gross: 1, net_profit: 0, missing_cost_lines: 3 } }, opts);
  assert.equal(p.p_payload.summary.complete, false);
  assert.deepEqual(p.p_payload.items, []);
});

test("main --check-modes reads only the local file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modes-"));
  const r = await main(["--check-modes", "--modes", path.join(dir, "absent.json")], {});
  assert.deepEqual(r, { modesState: "missing", active: [] });
});

test("Ameen pushers are gated on the same domain the publisher uses for that payload", () => {
  const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
  const gated = (rel, domain) => new RegExp(`Test-OzkAmeenDomainActive -Domain "${domain}"`).test(read(rel));
  const byKind = Object.fromEntries(PAYLOADS.map((p) => [p.kind, p.domain]));
  assert.ok(gated("tools/ameen-sync-agent.ps1", byKind.stock));
  assert.ok(gated("tools/ameen-sync-agent.ps1", byKind.balances));
  assert.ok(gated("tools/push-customer-invoices.ps1", byKind.customer_invoices));
  assert.ok(gated("tools/push-customer-movements.ps1", byKind.customer_movements));
  assert.ok(gated("tools/push-daily-movement.ps1", byKind.daily_movement));
  assert.ok(gated("tools/push-daily-profit.ps1", byKind.daily_profit));
  assert.ok(gated("tools/recompute-daily-profit.ps1", byKind.daily_profit));
  assert.ok(gated("tools/push-item-costs.ps1", byKind.item_costs));
  const costs = read("tools/push-item-costs.ps1");
  assert.ok(costs.indexOf("Test-OzkAmeenDomainActive") < costs.indexOf("$connStr = Get-Setting"), "push-item-costs.ps1: gate before any Ameen connection");
});

// ── منع النشر بلا تغيير ومؤشر آخر مزامنة (قرار المالك 2026-12-12: مزامنة الفواتير كل دقيقة) ──
const { reportFailure, payloadHash, readPublishedState } = require("../workers/edari-report-publisher.js");
// كملف الأوضاع على OZK2026: الفواتير ومُصدِروها (طباعة وإعادة طباعة وأرشفة) على الإداري، والباقي على الأمين.
const INVOICES_ON_EDARI = ["invoices", "print_auto", "print_manual", "reprint", "archive"];
function setInvoices(dir, mutate) {
  const f = path.join(dir, "customer-invoices.json");
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  mutate(j);
  fs.writeFileSync(f, JSON.stringify(j));
}
const stateIn = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "edari-pub-state-")), "published-state.json");
// مجال invoices يحمل حمولتين (الفواتير وسلاسل الترقيم، الهجرة 48)؛ اختبارات منع التكرار تتابع الفواتير وحدها.
const publishCalls = (f) => f.calls.filter((c) => c.name === "accounting_edari_publish_report" && c.args.p_kind === "customer_invoices");
const statusCalls = (f) => f.calls.filter((c) => c.name === "accounting_provider_report_status");

test("dedupe: same invoices twice ⇒ one report, second cycle unchanged but last successful sync advances", async () => {
  const stateFile = stateIn();
  const f = fakeRpc();
  const dir = producerDir();
  const r1 = await runCycle({ inDir: dir, modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: f.getRpc, now: NOW, stateFile });
  assert.equal(r1.status, "published");
  assert.equal(publishCalls(f).length, 1);
  const saved = readPublishedState(stateFile);
  assert.match(saved.kinds.customer_invoices.hash, /^[0-9a-f]{64}$/);
  assert.equal(saved.kinds.customer_invoices.id, "id-1");

  // syncedAt وحده تغيّر (كل دورة) ⇒ لا نشر.
  setInvoices(dir, (j) => { j.summary.syncedAt = "2026-12-05T09:59:00Z"; });
  const later = NOW + 60000;
  const r2 = await runCycle({ inDir: dir, modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: f.getRpc, now: later, stateFile });
  assert.equal(r2.status, "unchanged");
  assert.equal(r2.counts.unchanged, 2, "invoices and invoice series both unchanged");
  assert.equal(publishCalls(f).length, 1, "no second inventory_reports row");
  const st = statusCalls(f);
  assert.equal(st.length, 2);
  assert.equal(st[1].args.p_connection, "ok");
  assert.equal(st[1].args.p_last_sync_at, new Date(later).toISOString(), "independent last-successful-sync indicator moves");
  assert.equal(st[1].args.p_last_error, null);
});

test("dedupe: a changed invoice publishes; a changed report_date (new day) publishes even with the same invoices", async () => {
  const stateFile = stateIn();
  const f = fakeRpc();
  const dir = producerDir();
  await runCycle({ inDir: dir, modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: f.getRpc, now: NOW, stateFile });
  setInvoices(dir, (j) => { j.items[0].invoices.push({ number: 7300, total: 10 }); });
  const r2 = await runCycle({ inDir: dir, modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: f.getRpc, now: NOW, stateFile });
  assert.equal(r2.status, "published");
  assert.equal(publishCalls(f).length, 2);
  const a = payloadHash("customer_invoices", { report_date: "2026-12-05", summary: { x: 1, syncedAt: "a" }, items: [] });
  const b = payloadHash("customer_invoices", { report_date: "2026-12-06", summary: { x: 1, syncedAt: "a" }, items: [] });
  const c = payloadHash("customer_invoices", { report_date: "2026-12-05", summary: { syncedAt: "b", x: 1 }, items: [] });
  assert.notEqual(a, b, "report_date is part of the hash");
  assert.equal(a, c, "key order and syncedAt do not change the hash");
});

test("dedupe: a failed publish is not remembered, so the next cycle retries; status = error and last_sync_at untouched", async () => {
  const stateFile = stateIn();
  const bad = fakeRpc({ fail: { customer_invoices: "HTTP 500", invoice_series: "HTTP 500" } });
  const r1 = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: bad.getRpc, now: NOW, stateFile });
  assert.equal(r1.status, "failed");
  assert.equal(fs.existsSync(stateFile), false, "no hash saved after a failure");
  const st = statusCalls(bad)[0].args;
  assert.equal(st.p_connection, "error");
  assert.equal(st.p_last_sync_at, null);
  const good = fakeRpc();
  const r2 = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: good.getRpc, now: NOW, stateFile });
  assert.equal(r2.status, "published");
});

test("dedupe: a corrupt state file means one fresh publish, not a stop; dry run never writes the state", async () => {
  const stateFile = stateIn();
  fs.writeFileSync(stateFile, "{not json");
  const f = fakeRpc();
  const r = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(INVOICES_ON_EDARI), apply: true, getRpc: f.getRpc, now: NOW, stateFile });
  assert.equal(r.status, "published");
  const dryState = stateIn();
  const d = fakeRpc();
  const r2 = await runCycle({ inDir: producerDir(), modesLoaded: modesFor(INVOICES_ON_EDARI), apply: false, getRpc: d.getRpc, now: NOW, stateFile: dryState });
  assert.equal(r2.status, "dry_run");
  assert.equal(fs.existsSync(dryState), false);
  assert.equal(d.created(), 0);
});

test("report-failure: error for each active domain only, never a publish, nothing when no domain is on edari", async () => {
  const f = fakeRpc();
  const out = await reportFailure({ modesLoaded: modesFor(INVOICES_ON_EDARI), reason: "snapshot failed: server down", getRpc: f.getRpc });
  assert.equal(out.status, "failure_reported");
  assert.equal(publishCalls(f).length, 0);
  const st = statusCalls(f);
  assert.equal(st.length, 1);
  assert.equal(st[0].args.p_domain, "invoices");
  assert.equal(st[0].args.p_connection, "error");
  assert.equal(st[0].args.p_last_sync_at, null);
  assert.match(st[0].args.p_last_error, /^cycle: snapshot failed/);
  const idle = fakeRpc();
  const o2 = await reportFailure({ modesLoaded: modesFor([]), reason: "x", getRpc: idle.getRpc });
  assert.equal(o2.status, "idle_not_active");
  assert.equal(idle.created(), 0);
});

test("main --report-failure without --apply sends nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-pub-modes-"));
  const modesPath = path.join(dir, "modes.json");
  fs.writeFileSync(modesPath, "{}");
  const out = await main(["--report-failure", "x", "--modes", modesPath]);
  assert.equal(out.status, "dry_run");
});
