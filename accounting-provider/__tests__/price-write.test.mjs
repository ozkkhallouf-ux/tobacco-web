// اختبارات منفّذ كتابة الأسعار وورقة الاستيراد وفحص اتساق الفاتورة — بيانات مصطنعة فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const modesLib = require("../lib/domain-modes.js");
const { runPriceWrite } = require("../lib/price-write-runner.js");
const sheet = require("../lib/price-import-sheet.js");
const idmap = require("../lib/identity-map.js");
const inv = require("../lib/canonical-invoice.js");
const { createMockPriceTarget, createMemoryLease } = require("./helpers/mock-target.js");

const G1 = "aaaaaaaa-0000-0000-0000-000000000001";
const G2 = "aaaaaaaa-0000-0000-0000-000000000002";
const G3 = "aaaaaaaa-0000-0000-0000-000000000003";
const ev = [{ kind: "code", ref: "T" }, { kind: "fingerprint", ref: "T" }];
const ok = (a, e) => ({ entity: "item", ameenId: a, edariId: e, status: "approved", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z", evidence: ev });
const MAP = idmap.validateMap([ok(G1, "E-1"), ok(G2, "E-2")]);
const FAKE_RW = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: true, method: "test-only", evidence: "fixture", domains: ["prices_write"] } };
const edariTarget = () => modesLib.validateModes((() => {
  const m = modesLib.defaultModes();
  m.domains.prices_write = { primary: "edari", shadow: null, cutoverAt: "2026-12-05T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z" };
  return m;
})(), FAKE_RW);

const ROWS = [
  { item_guid: G1, item_name: "صنف أ", unit2_price: 286, sale_price: 28.6, retail_carton_usd: 300, retail_unit1_usd: 30 },
  { item_guid: G2, item_name: "صنف ب", unit2_price: 100, sale_price: 10, retail_carton_usd: 0, retail_unit1_usd: 0 },
  { item_guid: G3, item_name: "صنف غير مربوط", unit2_price: 50, sale_price: 5 },
];

test("repository default: the Edari price writer is idle (Ameen is the active target)", async () => {
  let m = modesLib.validateModes(modesLib.defaultModes(), null);
  const t = createMockPriceTarget("edari");
  const r = await runPriceWrite({ modes: m, target: t, lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(r.status, "idle_not_active_target");
  assert.equal(t.writes.length, 0);
});

test("dry run: by id only, unmapped skipped, old/new audit and rollback plan, nothing written", async () => {
  const m = edariTarget();
  const t = createMockPriceTarget("edari", [{ itemId: "E-1", level: "wholesale", unit1: 28.6, unit2: 286 }, { itemId: "E-2", level: "wholesale", unit1: 9, unit2: 90 }]);
  const r = await runPriceWrite({ modes: m, target: t, lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001" });
  assert.equal(r.status, "dry_run");
  assert.equal(t.writes.length, 0);
  assert.equal(r.planned, 3);
  assert.equal(r.toWrite, 2); // E-1 wholesale unchanged ⇒ not written
  assert.ok(r.skipped.some((s) => s.reason === "UNMAPPED"));
  const e2 = r.audit.find((a) => a.itemId === "E-2");
  assert.deepEqual(e2.old, { unit1: 9, unit2: 90 });
  assert.deepEqual(e2.new, { unit1: 10, unit2: 100 });
  assert.deepEqual(r.rollback, [{ itemId: "E-2", level: "wholesale", unit1: 9, unit2: 90 }]);
});

test("apply: writes only the diff, verifies by value, second run writes nothing", async () => {
  const m = edariTarget();
  const t = createMockPriceTarget("edari", [{ itemId: "E-1", level: "wholesale", unit1: 28.6, unit2: 286 }]);
  const lease = createMemoryLease(() => m);
  const r1 = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(r1.status, "written_verified");
  assert.equal(r1.written, 2);
  const r2 = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-0002", apply: true });
  assert.equal(r2.status, "nothing_to_write");
  assert.equal(t.writes.length, 1);
});

test("read-back mismatch is reported, never silently accepted", async () => {
  const m = edariTarget();
  const t = createMockPriceTarget("edari", [], { corrupt: (e) => e.itemId === "E-2" });
  const r = await runPriceWrite({ modes: m, target: t, lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(r.status, "written_mismatch");
  assert.equal(r.mismatches.length, 1);
  assert.equal(r.mismatches[0].itemId, "E-2");
});

test("a second concurrent run is refused by the lease; oversized batch is refused whole", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const other = await lease.acquire("prices_write", "edari", "run-other");
  const t = createMockPriceTarget("edari");
  const r = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(r.status, "lease_refused:held_by_other_run");
  assert.equal(await lease.release("prices_write", "run-other", other.fence + 1), false, "wrong fence frees nothing");
  assert.equal(await lease.release("prices_write", "run-other", other.fence), true);
  assert.equal((await lease.acquire("prices_write", "edari", "run-other")).reason, "token_reused", "a released token is never granted again");
  const big = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-0003", apply: true, maxBatch: 1 });
  assert.equal(big.status, "refused_batch_too_large");
  assert.equal(t.writes.length, 0);
});

test("lease lost mid-write (expired, then broken): result is not trusted, batch in_doubt, no new writer until reconciled", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const t = createMockPriceTarget("edari", [], { onWrite: async () => { lease.tick(301000); } });
  const r = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-slow", apply: true });
  assert.equal(r.status, "written_lease_lost");
  assert.equal(r.batchResult, "verified:lease_lost");
  assert.equal(lease.batches[0].status, "in_doubt");
  const next = await runPriceWrite({ modes: m, target: createMockPriceTarget("edari"), lease, rows: ROWS, mapResult: MAP, token: "run-next", apply: true });
  assert.equal(next.status, "lease_refused:write_batch_unreconciled");
});

test("a read-back mismatch blocks every new write until the owner reconciles it", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const bad = await runPriceWrite({ modes: m, target: createMockPriceTarget("edari", [], { corrupt: (e) => e.itemId === "E-2" }), lease, rows: ROWS, mapResult: MAP, token: "run-mm-1", apply: true });
  assert.equal(bad.status, "written_mismatch");
  assert.equal(lease.batches[0].status, "mismatch");
  const t = createMockPriceTarget("edari");
  const blocked = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-mm-2", apply: true });
  assert.equal(blocked.status, "lease_refused:write_batch_unreconciled");
  assert.equal(t.writes.length, 0);
  assert.equal(lease.reconcile(1, "applied"), "reconciled_applied");
  const ok = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-mm-3", apply: true });
  assert.equal(ok.status, "written_verified");
});

test("lease lost while the write itself failed: even a declared no-op failure is in_doubt", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const t = createMockPriceTarget("edari", [], { onWrite: async () => { lease.tick(301000); }, fail: Object.assign(new Error("db down"), { notApplied: true }) });
  const r = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-fl-1", apply: true });
  assert.equal(lease.batches[0].status, "in_doubt");
  assert.match(String(r.batchResult), /lease_lost/);
});

test("an old writer woken after its lease was broken cannot start or close a batch", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const got = await lease.acquire("prices_write", "edari", "run-old");
  const ref = await lease.beginBatch("prices_write", "run-old", got.fence, "b-old", 1);
  lease.tick(301000);
  assert.equal((await lease.acquire("prices_write", "edari", "run-new")).reason, "stale_lease_needs_break", "المهلة وحدها لا تنقل القفل");
  lease.breakLease();
  assert.equal(await lease.finishBatch(ref, "run-old", "verified"), "not_started:in_doubt");
  await assert.rejects(lease.beginBatch("prices_write", "run-old", got.fence, "b-old-2", 1), { code: "LEASE_LOST" });
});

test("a failed write is in_doubt unless the adapter proves nothing was applied", async () => {
  const m = edariTarget();
  const unsure = await runPriceWrite({ modes: m, target: createMockPriceTarget("edari", [], { fail: new Error("timeout") }), lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(unsure.status, "write_in_doubt");
  const sure = Object.assign(new Error("rejected before apply"), { notApplied: true });
  const clean = await runPriceWrite({ modes: m, target: createMockPriceTarget("edari", [], { fail: sure }), lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001", apply: true });
  assert.equal(clean.status, "write_failed");
});

test("write succeeds but read-back fails: batch closed in_doubt before release, lease freed, cause kept", async () => {
  const m = edariTarget();
  const lease = createMemoryLease(() => m);
  const t = createMockPriceTarget("edari", [], { failReadAfterWrite: true });
  const r = await runPriceWrite({ modes: m, target: t, lease, rows: ROWS, mapResult: MAP, token: "run-rb", apply: true });
  assert.equal(r.status, "written_unverified");
  assert.match(r.error, /read-back timeout/);
  assert.equal(lease.batches[0].status, "in_doubt");
  assert.equal(lease.current(), null, "القفل حُرِّر");
  assert.equal((await lease.acquire("prices_write", "edari", "run-next")).reason, "write_batch_unreconciled");
});

test("runner refuses an Ameen target: its plan carries Edari ids, Ameen keeps its own PowerShell path", async () => {
  const m = edariTarget();
  const t = createMockPriceTarget("ameen");
  await assert.rejects(runPriceWrite({ modes: m, target: t, lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001", apply: true }), { code: "TARGET_NOT_SUPPORTED" });
  assert.equal(t.writes.length, 0);
});

test("import sheet round-trips and feeds read-back verification", async () => {
  const m = edariTarget();
  const t = createMockPriceTarget("edari");
  const r = await runPriceWrite({ modes: m, target: t, lease: createMemoryLease(() => m), rows: ROWS, mapResult: MAP, token: "run-0001" });
  const text = sheet.buildImportSheet(r.batchId, r.audit);
  assert.ok(text.startsWith("﻿"));
  const back = sheet.parseSheet(text);
  assert.equal(back.length, r.audit.length);
  assert.deepEqual(back.find((x) => x.itemId === "E-1" && x.level === "retail"), { itemId: "E-1", level: "retail", unit1: 30, unit2: 300 });
  assert.throws(() => sheet.buildImportSheet("nope", r.audit), { code: "BAD_BATCH" });
  assert.throws(() => sheet.parseSheet("item_id,level\nE-1,retail"), { code: "BAD_SHEET" });
});

test("invoice consistency: total vs lines checked as a whole, reported not thrown", () => {
  const base = { docId: "d1", kind: "sale", channel: "wholesale", date: "2026-12-01", currency: "USD", total: 30, discount: 5, lines: [
    { itemId: "a", unit: "كرتونة", qty: 2, price: 10 }, { itemId: "b", unit: "علبة", qty: 5, price: 3 }] };
  assert.deepEqual(inv.consistencyIssues(inv.toCanonical("ameen", base)), []);
  const bad = inv.consistencyIssues(inv.toCanonical("ameen", { ...base, total: 1430 }));
  assert.equal(bad[0].code, "TOTAL_MISMATCH");
  assert.equal(bad[0].expected, 30);
});

test("plan: retail unit price derives from the retail carton ÷ site factor (3 decimals), not the 2-decimal site value", () => {
  const { planPriceBatch } = require("../lib/price-write-plan.js");
  const rows = [
    { item_guid: G1, unit2_price: 145, sale_price: 12.083, unit2_factor: 12, retail_carton_usd: 125, retail_unit1_usd: 10.42 },
    { item_guid: G2, unit2_price: 100, sale_price: 10, unit2_factor: 0, retail_carton_usd: 60, retail_unit1_usd: 6 },
  ];
  const p = planPriceBatch(rows, MAP);
  const r1 = p.entries.find((e) => e.itemId === "E-1" && e.level === "retail");
  assert.equal(r1.unit1, 10.417);
  assert.ok(Math.abs(r1.unit1 * 12 - 125) <= 0.01, "passes the carton screen");
  assert.equal(p.entries.find((e) => e.itemId === "E-2" && e.level === "retail").unit1, 6);
});
