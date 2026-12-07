// اختبارات Dual Provider ببيانات وهمية فقط: لا أمين، لا إداري، لا Supabase، لا شبكة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const modesLib = require("../lib/domain-modes.js");
const lease = require("../lib/write-lease.js");
const fresh = require("../lib/freshness.js");
const sw = require("../lib/switch-guard.js");
const cmp = require("../lib/comparator.js");
const gate = require("../lib/emitter-gate.js");
const idmap = require("../lib/identity-map.js");
const edariConstants = require("../config/edari.constants.json");

const NOW = "2026-12-01T12:00:00Z";
const CUT = "2026-12-05T00:00:00Z";
const AFTER_CUT = "2026-12-06T00:00:00Z";
const REAL_ACCESS = edariConstants.access; // كما في المستودع: غير متحقق منه
const UNVERIFIED = { read: { verified: false, method: null, evidence: null }, write: { verified: false, method: null, evidence: null } };
const FAKE_READ = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: false, method: null, evidence: null } };
const FAKE_RW = { read: FAKE_READ.read, write: { verified: true, method: "test-only", evidence: "fixture", domains: ["prices_write"] } };
const approve = { cutoverAt: CUT, approvedBy: "owner-test", approvedAt: "2026-12-01T10:00:00Z" };

function withDomains(patch) {
  const m = modesLib.defaultModes();
  for (const [d, e] of Object.entries(patch)) m.domains[d] = e;
  return m;
}

// ── الأوضاع ─────────────────────────────────────────────────────────────────
test("13 domains; default = production today (all ameen, no shadow)", () => {
  assert.equal(modesLib.DOMAIN_KEYS.length, 13);
  const m = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  for (const d of modesLib.DOMAIN_KEYS) {
    assert.equal(m.domains[d].primary, "ameen");
    assert.equal(m.domains[d].shadow, null);
    assert.equal(modesLib.workerRole(m, d, "ameen"), "produce");
    assert.equal(modesLib.workerRole(m, d, "edari"), "idle");
  }
});

test("unverified Edari access accepts no edari primary or shadow; repository access is verified only with owner approval", () => {
  for (const op of ["read", "write"]) {
    const a = edariConstants.access[op];
    if (a.verified) assert.ok(a.evidence && a.evidence.approvedBy && !/REQUIRED/.test(a.evidence.approvedBy) && a.evidence.approvedAt, `${op}: verified without owner approval`);
  }
  assert.throws(() => modesLib.validateModes(withDomains({ invoices: { primary: "ameen", shadow: "edari" } }), UNVERIFIED), { code: "EDARI_READ_UNVERIFIED" });
  assert.throws(() => modesLib.validateModes(withDomains({ stock: { primary: "edari", shadow: null, ...approve } }), UNVERIFIED), { code: "EDARI_READ_UNVERIFIED" });
});

test("missing or unknown domain is an error, never a default", () => {
  const m = modesLib.defaultModes();
  delete m.domains.archive;
  assert.throws(() => modesLib.validateModes(m, REAL_ACCESS), { code: "MISSING_DOMAIN" });
  const u = modesLib.defaultModes();
  u.domains.bogus = { primary: "ameen", shadow: null };
  assert.throws(() => modesLib.validateModes(u, REAL_ACCESS), { code: "BAD_MODES" });
});

test("emitters never run in shadow (no duplicate print/archive/notify)", () => {
  for (const d of ["print_auto", "print_manual", "reprint", "archive", "telegram"]) {
    assert.throws(() => modesLib.validateModes(withDomains({ [d]: { primary: "ameen", shadow: "edari" } }), FAKE_READ), { code: "EMITTER_SHADOW" });
  }
});

test("print/archive follow the invoices provider or are off", () => {
  const bad = withDomains({ invoices: { primary: "edari", shadow: "ameen", ...approve } });
  assert.throws(() => modesLib.validateModes(bad, FAKE_READ), { code: "EMITTER_MISMATCH" });
  const good = withDomains({
    invoices: { primary: "edari", shadow: "ameen", ...approve },
    print_auto: { primary: "edari", shadow: null, ...approve },
    print_manual: { primary: "edari", shadow: null, ...approve },
    reprint: { primary: "edari", shadow: null, ...approve },
    archive: { primary: "off", shadow: null },
  });
  assert.ok(modesLib.validateModes(good, FAKE_READ));
});

test("edari primary needs cutover + approval; price write needs verified official write", () => {
  assert.throws(() => modesLib.validateModes(withDomains({ stock: { primary: "edari", shadow: null } }), FAKE_READ), { code: "NO_CUTOVER" });
  assert.throws(() => modesLib.validateModes(withDomains({ stock: { primary: "edari", shadow: null, cutoverAt: CUT } }), FAKE_READ), { code: "NOT_APPROVED" });
  assert.throws(() => modesLib.validateModes(withDomains({ prices_write: { primary: "edari", shadow: null, ...approve } }), FAKE_READ), { code: "EDARI_WRITE_UNVERIFIED" });
  assert.ok(modesLib.validateModes(withDomains({ prices_write: { primary: "edari", shadow: null, ...approve } }), FAKE_RW));
});

test("shadow equal to primary is rejected; diffModes lists only changed domains", () => {
  assert.throws(() => modesLib.validateModes(withDomains({ stock: { primary: "ameen", shadow: "ameen" } }), FAKE_READ), { code: "BAD_SHADOW" });
  const a = modesLib.defaultModes();
  const b = withDomains({ stock: { primary: "ameen", shadow: "edari" } });
  const diff = modesLib.diffModes(a, b);
  assert.equal(diff.length, 1);
  assert.equal(diff[0].domain, "stock");
  assert.equal(modesLib.workerRole(modesLib.validateModes(b, FAKE_READ), "stock", "edari"), "shadow");
});

// ── قفل الكتابة ─────────────────────────────────────────────────────────────
test("write lease: only the active target, one run at a time", () => {
  const m = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const r1 = lease.decideAcquire({ modes: m, domain: "prices_write", holder: "ameen", lease: null, now: NOW, token: "run-1" });
  assert.equal(r1.granted, true);
  assert.deepEqual(lease.decideAcquire({ modes: m, domain: "prices_write", holder: "edari", lease: r1.lease, now: NOW, token: "x" }), { granted: false, reason: "not_active_target" });
  assert.equal(lease.decideAcquire({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, now: NOW, token: "run-2" }).reason, "held_by_other_run");
  const later = new Date(Date.parse(NOW) + 301000).toISOString();
  // انتهاء المهلة لا يمنح القفل لغيره، وصاحبه لا يجدّد بعده.
  assert.equal(lease.decideAcquire({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, now: later, token: "run-2" }).reason, "stale_lease_needs_break");
  assert.equal(lease.decideAcquire({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, now: later, token: "run-1" }).reason, "lease_expired_stop");
  const renewed = lease.decideAcquire({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, now: NOW, token: "run-1", nextFence: 99 });
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.fence, r1.lease.fence, "التجديد يحفظ السياج");
  assert.throws(() => lease.assertLeaseValid({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, token: "run-1", fence: r1.lease.fence + 1, now: NOW }), { code: "LEASE_LOST" });
  assert.ok(lease.assertLeaseValid({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, token: "run-1", now: NOW }));
  assert.throws(() => lease.assertLeaseValid({ modes: m, domain: "prices_write", holder: "ameen", lease: r1.lease, token: "run-1", now: later }), { code: "LEASE_EXPIRED" });
});

test("write lease: target switched mid-run stops the old writer before its next batch", () => {
  const m1 = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const r = lease.decideAcquire({ modes: m1, domain: "prices_write", holder: "ameen", lease: null, now: NOW, token: "t" });
  const m2 = modesLib.validateModes(withDomains({ prices_write: { primary: "off", shadow: null } }), REAL_ACCESS);
  assert.throws(() => lease.assertLeaseValid({ modes: m2, domain: "prices_write", holder: "ameen", lease: r.lease, token: "t", now: NOW }), { code: "WRITER_NOT_ACTIVE" });
});

// ── الحداثة ─────────────────────────────────────────────────────────────────
test("freshness is the last real source transaction, not the sync time", () => {
  const frozenButSyncing = { lastSyncAt: "2026-12-01T11:59:00Z", lastSourceTxnAt: "2026-11-28T18:00:00Z" };
  assert.equal(fresh.evaluate(frozenButSyncing, NOW).level, "warn");
  assert.ok(fresh.evaluate(frozenButSyncing, NOW).reasons.includes("source_quiet"));
  const frozen = { ...frozenButSyncing, frozenSince: "2026-12-05T00:00:00Z" };
  assert.equal(fresh.evaluate(frozen, NOW).level, "stale");
  assert.equal(fresh.evaluate({ lastSyncAt: "2026-12-01T11:58:00Z", lastSourceTxnAt: "2026-12-01T11:50:00Z" }, NOW).level, "fresh");
  assert.equal(fresh.evaluate({ lastSyncAt: "2026-12-01T11:00:00Z", lastSourceTxnAt: "2026-12-01T10:59:00Z" }, NOW).level, "stale");
  assert.ok(fresh.evaluate({ lastSyncAt: "2026-12-01T11:58:00Z", lastSourceTxnAt: "2026-12-01T11:50:00Z", lastErrorAt: "2026-12-01T11:59:00Z" }, NOW).reasons.includes("last_run_failed"));
});

test("no fallback: a stale primary is shown with a banner, never replaced by the other provider", () => {
  const m = modesLib.validateModes(withDomains({ stock: { primary: "edari", shadow: "ameen", ...approve } }), FAKE_READ);
  const statuses = {
    edari: { lastSyncAt: "2026-12-01T09:00:00Z", lastSourceTxnAt: "2026-12-01T08:00:00Z" },
    ameen: { lastSyncAt: "2026-12-01T11:59:00Z", lastSourceTxnAt: "2026-12-01T11:59:00Z" },
  };
  const d = fresh.displaySource(m, "stock", statuses, NOW);
  assert.equal(d.provider, "edari");
  assert.equal(d.banner, "stale_source");
  assert.equal(fresh.reportDecision(m, "stock", statuses, NOW).action, "send_stale_notice");
});

// ── التبديل والتراجع ───────────────────────────────────────────────────────
test("switch to edari is refused without a clean shadow period", () => {
  const m = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const req = { domain: "stock", toPrimary: "edari", toShadow: "ameen", ...approve };
  const r = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ });
  assert.equal(r.allowed, false);
  assert.ok(r.reasons.includes("no_shadow_period"));
});

test("switch to edari allowed on fresh clean shadow evidence (migration 38) with verified official read", () => {
  const m = modesLib.validateModes(withDomains({ stock: { primary: "ameen", shadow: "edari" } }), FAKE_READ);
  const req = { domain: "stock", toPrimary: "edari", toShadow: "ameen", ...approve };
  assert.equal(sw.MIN_CLEAN_SHADOW_DAYS, 1);
  const r = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 1, unexplainedDiffs: 0, freshCleanRun: true }, now: AFTER_CUT });
  assert.deepEqual(r.reasons, []);
  assert.equal(r.next.domains.stock.primary, "edari");
  const none = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 0, unexplainedDiffs: 0 }, now: AFTER_CUT });
  assert.ok(none.reasons.includes("shadow_not_clean_enough"));
  const stale = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 1, unexplainedDiffs: 0, freshCleanRun: false }, now: AFTER_CUT });
  assert.ok(stale.reasons.includes("shadow_not_fresh"));
  const blocked = sw.evaluateSwitch(m, req, { edariAccess: UNVERIFIED, shadowReport: { cleanDays: 7, unexplainedDiffs: 0 } });
  assert.ok(blocked.reasons.includes("invalid_result:EDARI_READ_UNVERIFIED"));
});

test("emitter switch to edari rests on the invoices shadow period, not on a forbidden emitter shadow", () => {
  const offEmitters = { print_auto: { primary: "off", shadow: null }, print_manual: { primary: "off", shadow: null }, reprint: { primary: "off", shadow: null }, archive: { primary: "off", shadow: null } };
  const m = modesLib.validateModes(withDomains({ invoices: { primary: "edari", shadow: "ameen", ...approve }, ...offEmitters }), FAKE_READ);
  const req = { domain: "print_auto", toPrimary: "edari", toShadow: null, ...approve };
  const r = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, now: AFTER_CUT });
  assert.deepEqual(r.reasons, []);
  assert.equal(r.next.domains.print_auto.primary, "edari");
  const onAmeen = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const refused = sw.evaluateSwitch(onAmeen, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 30, unexplainedDiffs: 0 } });
  assert.equal(refused.allowed, false);
  assert.ok(refused.reasons.includes("emitter_source_not_on_edari"));
  assert.ok(!refused.reasons.includes("no_shadow_period"));
});

test("rollback to ameen is blocked while any Edari operation is missing in Ameen", () => {
  const m = modesLib.validateModes(withDomains({ receivables: { primary: "edari", shadow: null, ...approve } }), FAKE_READ);
  const req = { domain: "receivables", toPrimary: "ameen", toShadow: null, approvedBy: "owner-test", approvedAt: NOW };
  const ops = [{ type: "invoice", id: "E-1", total: 10 }, { type: "receipt", id: "E-2", total: 5 }];
  const partial = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, rollback: { edariOpsSince: ops, foundInAmeen: new Set(["invoice:E-1"]), ameenLastTxnAt: "2026-12-06T10:00:00Z", edariLastTxnAt: "2026-12-06T09:00:00Z" } });
  assert.equal(partial.allowed, false);
  assert.ok(partial.reasons.includes("edari_ops_missing_in_ameen"));
  assert.deepEqual(partial.missing.map((o) => o.id), ["E-2"]);
  const older = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, rollback: { edariOpsSince: ops, foundInAmeen: new Set(["invoice:E-1", "receipt:E-2"]), ameenLastTxnAt: "2026-12-06T08:00:00Z", edariLastTxnAt: "2026-12-06T09:00:00Z" } });
  assert.ok(older.reasons.includes("ameen_older_than_edari"));
  const full = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, rollback: { edariOpsSince: ops, foundInAmeen: new Set(["invoice:E-1", "receipt:E-2"]), ameenLastTxnAt: "2026-12-06T10:00:00Z", edariLastTxnAt: "2026-12-06T09:00:00Z" } });
  assert.equal(full.allowed, true);
});

test("final owner review: cutover not reached defers, shadow edit keeps cutover, emergency off needs no rollback but return to ameen does", () => {
  const m = modesLib.validateModes(withDomains({ stock: { primary: "ameen", shadow: "edari" } }), FAKE_READ);
  const early = sw.evaluateSwitch(m, { domain: "stock", toPrimary: "edari", toShadow: "ameen", ...approve },
    { edariAccess: FAKE_READ, shadowReport: { cleanDays: 7, unexplainedDiffs: 0 }, now: "2026-11-01T00:00:00Z" });
  assert.equal(early.allowed, false);
  assert.equal(early.deferred, true);
  assert.deepEqual(early.reasons, ["cutover_not_reached"]);

  const onEdari = modesLib.validateModes(withDomains({ receivables: { primary: "edari", shadow: null, ...approve } }), FAKE_READ);
  const shadowOnly = sw.evaluateSwitch(onEdari, { domain: "receivables", toPrimary: "edari", toShadow: "ameen", approvedBy: "owner-test", approvedAt: NOW }, { edariAccess: FAKE_READ });
  assert.deepEqual(shadowOnly.reasons, []);
  assert.equal(shadowOnly.next.domains.receivables.cutoverAt, CUT, "موعد التحويل الأصلي ثابت");
  const moved = sw.evaluateSwitch(onEdari, { domain: "receivables", toPrimary: "edari", toShadow: "ameen", cutoverAt: "2027-01-01T00:00:00Z", approvedBy: "o", approvedAt: NOW }, { edariAccess: FAKE_READ });
  assert.ok(moved.reasons.includes("cutover_immutable"));

  const off = sw.evaluateSwitch(onEdari, { domain: "receivables", toPrimary: "off", toShadow: null, approvedBy: "owner-test", approvedAt: NOW },
    { edariAccess: FAKE_READ, inFlight: { leases: ["receivables"], unconfirmedEmissions: ["receivables"] } });
  assert.deepEqual(off.reasons, [], "الإيقاف الطارئ لا ينتظر الجاري ولا يشترط دليل عودة");
  assert.equal(off.next.domains.receivables.offFrom, "edari");
  const back = sw.evaluateSwitch(off.next, { domain: "receivables", toPrimary: "ameen", toShadow: null, approvedBy: "owner-test", approvedAt: NOW }, { edariAccess: FAKE_READ });
  assert.ok(back.reasons.includes("rollback_evidence_missing"), "العودة من إطفاء الإداري تحتاج دليل التراجع");
});

test("unexplained shadow diffs cannot be waved through; in-flight work blocks the switch", () => {
  const m = modesLib.validateModes(withDomains({ stock: { primary: "ameen", shadow: "edari" } }), FAKE_READ);
  const req = { domain: "stock", toPrimary: "edari", toShadow: "ameen", ...approve };
  const waved = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 0, unexplainedDiffs: 3, acceptedBy: "owner" } });
  assert.ok(waved.reasons.includes("shadow_not_clean_enough") && waved.reasons.includes("unexplained_diffs"));
  const busy = sw.evaluateSwitch(m, req, { edariAccess: FAKE_READ, shadowReport: { cleanDays: 7, unexplainedDiffs: 0 }, inFlight: { unconfirmedEmissions: ["stock"] } });
  assert.deepEqual(busy.reasons, ["emissions_in_flight"]);
});

test("switching invoices carries its emitters in the same step", () => {
  const m = modesLib.validateModes(withDomains({ print_manual: { primary: "off", shadow: null } }), REAL_ACCESS);
  const r = sw.evaluateSwitch(m, { domain: "invoices", toPrimary: "off", ...approve }, { edariAccess: REAL_ACCESS });
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.targets, ["invoices", "print_auto", "reprint", "archive"]);
  assert.equal(r.next.domains.print_manual.primary, "off");
  assert.equal(r.next.domains.telegram.primary, "ameen");
  const busy = sw.evaluateSwitch(m, { domain: "invoices", toPrimary: "off", ...approve }, { edariAccess: REAL_ACCESS, inFlight: { unconfirmedEmissions: ["archive"], leases: ["prices_write"] } });
  assert.deepEqual(busy.reasons, ["emissions_in_flight"]);
});

test("switch without owner approval is refused", () => {
  const m = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const r = sw.evaluateSwitch(m, { domain: "archive", toPrimary: "off" }, { edariAccess: REAL_ACCESS });
  assert.ok(r.reasons.includes("owner_approval_missing"));
});

// ── المقارن ─────────────────────────────────────────────────────────────────
test("comparator finds unmapped, missing, extra and value diffs via identity map only", () => {
  const ev = [{ kind: "code", ref: "T" }, { kind: "fingerprint", ref: "T" }];
  const map = idmap.validateMap([
    { entity: "item", ameenId: "a1", edariId: "E1", status: "approved", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z", evidence: ev },
    { entity: "item", ameenId: "a2", edariId: "E2", status: "approved", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z", evidence: ev },
  ]);
  const primary = new Map([["a1", { unit2Factor: 10, wholesale: 28.6, retail: 2.86 }], ["a2", { unit2Factor: 10, wholesale: 20, retail: 2 }], ["a3", { unit2Factor: 1, wholesale: 1, retail: 1 }]]);
  const shadow = new Map([["E1", { unit2Factor: 10, wholesale: 28.6, retail: 2.86 }], ["E2", { unit2Factor: 10, wholesale: 21, retail: 2 }], ["E9", { unit2Factor: 1, wholesale: 1, retail: 1 }]]);
  const diffs = cmp.compareKeyed({ entity: "item", primary, shadow, mapResult: map, primaryIsAmeen: true, fields: cmp.FIELDS.item });
  const s = cmp.summarize(diffs);
  assert.equal(s.clean, false);
  assert.equal(s.byKind["item:value"], 1);
  assert.equal(s.byKind["item:unmapped"], 1);
  assert.equal(s.byKind["item:extra_in_shadow"], 1);
  assert.equal(cmp.compareDayTotals({ count: 3, total: 100 }, { count: 3, total: 100.004 }).length, 0);
  assert.equal(cmp.compareDayTotals({ count: 3, total: 100 }, { count: 2, total: 90 }).length, 2);
});

// ── بوابة المُصدِرات ───────────────────────────────────────────────────────
test("emitter gate: active provider only, no migrated, no duplicates, reprint allowed", () => {
  const m = modesLib.validateModes(modesLib.defaultModes(), REAL_ACCESS);
  const ameenDoc = { provider: "ameen", docType: "invoice", docId: "GUID-1", createdAt: NOW };
  const first = gate.decide(m, "print_auto", ameenDoc, new Set());
  assert.equal(first.emit, true);
  assert.equal(gate.decide(m, "print_auto", ameenDoc, new Set([first.key])).reason, "already_emitted");
  assert.equal(gate.decide(m, "print_auto", { ...ameenDoc, provider: "edari" }, new Set()).reason, "suppress_inactive_provider");
  assert.equal(gate.decide(m, "reprint", ameenDoc, new Set([first.key])).emit, true);
  // نفس المستند لمُصدِر آخر مفتاح مستقل: الطباعة لا تمنع الأرشفة
  assert.equal(gate.decide(m, "archive", ameenDoc, new Set([first.key])).emit, true);
});

test("emitter gate after cutover: edari docs before cutover and migrated docs never emit", () => {
  const m = modesLib.validateModes(withDomains({
    invoices: { primary: "edari", shadow: null, ...approve },
    print_auto: { primary: "edari", shadow: null, ...approve },
    print_manual: { primary: "off", shadow: null },
    reprint: { primary: "off", shadow: null },
    archive: { primary: "edari", shadow: null, ...approve },
  }), FAKE_READ);
  assert.equal(gate.decide(m, "print_auto", { provider: "edari", docType: "invoice", docId: "1", createdAt: "2026-12-04T23:59:00Z" }, new Set()).reason, "suppress_before_cutover");
  assert.equal(gate.decide(m, "print_auto", { provider: "edari", docType: "invoice", docId: "2", createdAt: "2026-12-05T08:00:00Z", migratedFromAmeen: true }, new Set()).reason, "suppress_migrated");
  assert.equal(gate.decide(m, "print_auto", { provider: "edari", docType: "invoice", docId: "3", createdAt: "2026-12-05T08:00:00Z" }, new Set()).emit, true);
  assert.equal(gate.decide(m, "print_auto", { provider: "ameen", docType: "invoice", docId: "4", createdAt: "2026-12-05T08:00:00Z" }, new Set()).reason, "suppress_inactive_provider");
  assert.equal(gate.decide(m, "reprint", { provider: "edari", docType: "invoice", docId: "3", createdAt: "2026-12-05T08:00:00Z" }, new Set()).reason, "emitter_off");
});

test("rollback sync evidence (mirror of SQL): bad connection, error after check, stale, unknown or regressed txn are refused", () => {
  const { syncEvidenceReasons } = sw;
  const now = "2026-12-06T10:00:00Z";
  const ok = { connection: "ok", lastSyncAt: "2026-12-06T09:59:00Z", lastErrorAt: null, lastSourceTxnAt: "2026-12-06T09:00:00Z" };
  const rb = { edariLastTxnAt: "2026-12-06T09:00:00Z", ameenLastTxnAt: "2026-12-06T09:00:00Z" };
  const base = { checkedAt: "2026-12-06T09:58:00Z", now, edari: ok, ameen: ok };
  assert.deepEqual(syncEvidenceReasons(base, rb), []);
  assert.deepEqual(syncEvidenceReasons({ ...base, edari: { ...ok, connection: "error" } }, rb), ["edari_connection_not_ok"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, edari: { ...ok, lastErrorAt: "2026-12-06T09:58:30Z" } }, rb), ["edari_error_after_check"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, edari: { ...ok, lastSourceTxnAt: null } }, rb), ["edari_last_txn_unknown"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, edari: { ...ok, lastSourceTxnAt: "2026-12-06T08:00:00Z" } }, rb), ["edari_txn_regressed"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, edari: { ...ok, lastSourceTxnAt: "2026-12-06T09:30:00Z" } }, rb), ["edari_moved_after_check"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, ameen: { ...ok, lastSyncAt: "2026-12-06T09:00:00Z" } }, rb), ["ameen_not_synced_after_check"]);
  assert.deepEqual(syncEvidenceReasons({ ...base, checkedAt: "2026-12-06T09:30:00Z", edari: { ...ok, lastSyncAt: "2026-12-06T09:40:00Z" } }, rb), ["edari_sync_stale"]);
});

test("verified Edari write opens only the domains it names", () => {
  const noScope = { read: FAKE_READ.read, write: { verified: true, method: "test-only", evidence: "fixture" } };
  const pw = withDomains({ prices_write: { primary: "edari", shadow: null, ...approve } });
  assert.throws(() => modesLib.validateModes(pw, noScope), { code: "EDARI_WRITE_UNVERIFIED" });
  assert.throws(() => modesLib.validateModes(pw, { ...noScope, write: { ...noScope.write, domains: ["invoices"] } }), { code: "EDARI_WRITE_UNVERIFIED" });
  assert.equal(modesLib.accessVerified(FAKE_RW, "write", "prices_write"), true);
  assert.equal(modesLib.accessVerified(FAKE_RW, "write", "stock"), false);
  assert.equal(modesLib.accessVerified(FAKE_RW, "read"), true);
});
