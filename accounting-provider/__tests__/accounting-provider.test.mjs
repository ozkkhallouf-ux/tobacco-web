// اختبارات Accounting Provider ببيانات وهمية فقط: لا أمين، لا إداري، لا Supabase، لا شبكة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { assertProviderShape, ALL_DOMAINS } = require("../lib/contract.js");
const state = require("../lib/provider-state.js");
const idmap = require("../lib/identity-map.js");
const plan = require("../lib/price-write-plan.js");
const inv = require("../lib/canonical-invoice.js");
const { createEdariProvider } = require("../lib/providers/edari.js");
const { ameenProviderDescriptor } = require("../lib/providers/ameen.js");
const edariConstants = require("../config/edari.constants.json");

const A1 = "aaaaaaaa-0000-0000-0000-000000000001";
const A2 = "aaaaaaaa-0000-0000-0000-000000000002";
const A3 = "aaaaaaaa-0000-0000-0000-000000000003";
const ok = (entity, ameenId, edariId, extra = {}) => ({
  entity, ameenId, edariId, status: "approved", approvedBy: "owner-test", approvedAt: "2026-11-29T00:00:00Z",
  evidence: [{ kind: "code", ref: "T" }, { kind: "fingerprint", ref: "T" }], ...extra,
});

// ── حالة المزوّد ─────────────────────────────────────────────────────────────
test("default state = production today: everything ameen", () => {
  const s = state.validateState(state.defaultState(), edariConstants);
  for (const d of Object.keys(ALL_DOMAINS)) {
    if (d === "write.prices") assert.equal(s.domains[d].target, "ameen");
    else assert.equal(s.domains[d].provider, "ameen");
  }
  assert.ok(state.assertWriterMayRun(s, "ameen"));
  assert.throws(() => state.assertWriterMayRun(s, "edari"), { code: "WRITER_NOT_ACTIVE" });
});

test("only one price writer: target none blocks both", () => {
  const raw = state.defaultState();
  raw.domains["write.prices"] = { target: "none" };
  const s = state.validateState(raw, edariConstants);
  assert.throws(() => state.assertWriterMayRun(s, "ameen"), { code: "WRITER_NOT_ACTIVE" });
  assert.throws(() => state.assertWriterMayRun(s, "edari"), { code: "WRITER_NOT_ACTIVE" });
});

test("invalid targets and missing domains are refused", () => {
  const both = state.defaultState();
  both.domains["write.prices"] = { target: "both" };
  assert.throws(() => state.validateState(both, edariConstants), { code: "BAD_TARGET" });
  const missing = state.defaultState();
  delete missing.domains["read.invoices"];
  assert.throws(() => state.validateState(missing, edariConstants), { code: "MISSING_DOMAIN" });
});

test("edari refused without cutover, approval, and verified constants", () => {
  const raw = state.defaultState();
  raw.domains["read.invoices"] = { provider: "edari" };
  assert.throws(() => state.validateState(raw, edariConstants), { code: "NO_CUTOVER" });
  raw.domains["read.invoices"] = { provider: "edari", cutoverAt: "2027-01-01T00:00:00Z" };
  assert.throws(() => state.validateState(raw, edariConstants), { code: "NOT_APPROVED" });
  raw.domains["read.invoices"] = { provider: "edari", cutoverAt: "2027-01-01T00:00:00Z", approvedBy: "x", approvedAt: "2026-12-30T10:00:00Z" };
  assert.equal(edariConstants.verified, false, "the shipped edari constants must stay unverified");
  assert.throws(() => state.validateState(raw, edariConstants), { code: "EDARI_UNVERIFIED" });
  assert.ok(state.validateState(raw, { verified: true }));
});

// ── ربط المعرّفات ────────────────────────────────────────────────────────────
test("name evidence alone never approves a mapping", () => {
  const r = idmap.validateMap([{ ...ok("item", A1, "E1"), evidence: [{ kind: "name", ref: "x" }, { kind: "code", ref: "y" }] }]);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(), /two independent evidence kinds/);
});

test("duplicate mappings are refused on both sides", () => {
  const dupSource = idmap.validateMap([ok("item", A1, "E1"), ok("item", A1, "E2")]);
  assert.equal(dupSource.ok, false);
  const dupTarget = idmap.validateMap([ok("item", A1, "E1"), ok("item", A2, "E1")]);
  assert.equal(dupTarget.ok, false);
  assert.match(dupTarget.errors.join(), /without an explicit many_to_one/);
});

test("items can never be merged", () => {
  const r = idmap.validateMap([ok("item", A1, "E1", { cardinality: "many_to_one", evidence: [{ kind: "code" }, { kind: "owner_decision" }] })]);
  assert.equal(r.ok, false);
});

test("explicit account merge (132+133→136) is allowed but write/reverse refused", () => {
  const merge = { cardinality: "many_to_one", evidence: [{ kind: "migration_file", ref: "accounts-map" }, { kind: "owner_decision", ref: "A10" }] };
  const r = idmap.validateMap([ok("account", "a-132", "136", merge), ok("account", "a-133", "136", merge)]);
  assert.equal(r.ok, true, r.errors.join());
  assert.equal(idmap.resolve(r, "account", "a-132"), "136");
  assert.throws(() => idmap.resolveForWrite(r, "account", "a-132"), { code: "MERGED_TARGET" });
  assert.throws(() => idmap.reverse(r, "account", "136"), { code: "AMBIGUOUS_REVERSE" });
});

test("proposed rows are never used", () => {
  const r = idmap.validateMap([{ ...ok("item", A1, "E1"), status: "proposed" }]);
  assert.equal(r.ok, true);
  assert.throws(() => idmap.resolve(r, "item", A1), { code: "UNMAPPED" });
});

// ── تخطيط الأسعار ─────────────────────────────────────────────────────────────
const map3 = idmap.validateMap([ok("item", A1, "E1"), ok("item", A2, "E2")]);

test("price plan: mapped items only, conflict = zero writes, same rules as current writer", () => {
  const rows = [
    { item_guid: A1, unit2_price: 300, sale_price: 6, retail_carton_usd: 0 },
    { item_guid: A2, unit2_price: 0, sale_price: 0, retail_carton_usd: 310, retail_unit1_usd: 6.2 },
    { item_guid: A2, unit2_price: 0, retail_carton_usd: 310 },          // نفس القيمة: لا تعارض
    { item_guid: A3, unit2_price: 100 },                                  // بلا ربط
    { item_name: "بلا معرّف", unit2_price: 50 },
  ];
  const p = plan.planPriceBatch(rows, map3);
  assert.deepEqual(p.entries.map((e) => `${e.itemId}|${e.level}|${e.unit2}`), ["E1|wholesale|300", "E2|retail|310"]);
  assert.deepEqual(p.skipped.map((s) => s.reason).sort(), ["NO_ITEM_GUID", "UNMAPPED"]);
  const conflict = plan.planPriceBatch([...rows, { item_guid: A1, unit2_price: 305 }], map3);
  assert.deepEqual(conflict.conflicts, [A1]);
  assert.ok(!conflict.entries.some((e) => e.itemId === "E1"), "conflicting card gets zero writes");
});

test("price plan is deterministic and idempotent", () => {
  const rows = [{ item_guid: A1, unit2_price: 300, sale_price: 6 }];
  const a = plan.planPriceBatch(rows, map3);
  const b = plan.planPriceBatch([...rows].reverse(), map3);
  assert.equal(a.batchId, b.batchId);
  const current = [{ itemId: "E1", level: "wholesale", unit1: 6, unit2: 300 }];
  assert.deepEqual(plan.diffAgainstCurrent(a.entries, current), [], "second run writes nothing");
  assert.equal(plan.diffAgainstCurrent(a.entries, [{ itemId: "E1", level: "wholesale", unit1: 6, unit2: 299 }]).length, 1);
});

test("read-back verification compares values, not row counts", () => {
  const written = [{ itemId: "E1", level: "wholesale", unit1: 6, unit2: 300 }];
  assert.equal(plan.verifyReadBack(written, [{ itemId: "E1", level: "wholesale", unit1: 6, unit2: 300.00001 }]).ok, true);
  const bad = plan.verifyReadBack(written, [{ itemId: "E1", level: "wholesale", unit1: 6, unit2: 30 }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.mismatches[0].reason, "VALUE_MISMATCH");
  assert.equal(plan.verifyReadBack(written, []).mismatches[0].reason, "MISSING_AFTER_WRITE");
});

// ── النموذج الموحّد للفواتير ─────────────────────────────────────────────────
const rawInvoice = (over = {}) => ({
  docId: "DOC-1", number: "1100", kind: "sale", channel: "wholesale", date: "2027-01-02", partyId: "P1",
  storeId: "S1", currency: "USD", rate: 1, total: 600, createdAt: "2027-01-02T08:00:00Z",
  lines: [{ itemId: "E1", unit: "كرتونة", unitFactor: 50, qty: 2, price: 300, storeId: "S1" }], ...over,
});

test("canonical invoice refuses missing identity instead of inventing values", () => {
  assert.throws(() => inv.toCanonical("edari", rawInvoice({ docId: "" })), { code: "INVALID_INVOICE" });
  assert.throws(() => inv.toCanonical("edari", rawInvoice({ lines: [] })), { code: "INVALID_INVOICE" });
  assert.throws(() => inv.toCanonical("edari", rawInvoice({ total: "abc" })), { code: "INVALID_INVOICE" });
  assert.equal(inv.toCanonical("edari", rawInvoice()).key, "edari:doc-1");
});

test("fingerprint ignores timestamps but changes with any printed value", () => {
  const a = inv.toCanonical("edari", rawInvoice());
  const b = inv.toCanonical("edari", rawInvoice({ updatedAt: "2027-01-03T00:00:00Z" }));
  const c = inv.toCanonical("edari", rawInvoice({ lines: [{ itemId: "E1", unit: "كرتونة", unitFactor: 50, qty: 3, price: 300 }] }));
  assert.equal(inv.fingerprint(a), inv.fingerprint(b));
  assert.notEqual(inv.fingerprint(a), inv.fingerprint(c));
});

test("cutover: migrated and pre-cutover documents never emit events, prints or notifications", () => {
  const ctx = { activeProvider: "edari", cutoverAt: "2027-01-01T00:00:00Z" };
  assert.equal(inv.emissionDecision(inv.toCanonical("edari", rawInvoice()), ctx), "emit");
  assert.equal(inv.emissionDecision(inv.toCanonical("edari", rawInvoice({ migratedFromAmeen: true })), ctx), "suppress_migrated");
  assert.equal(inv.emissionDecision(inv.toCanonical("edari", rawInvoice({ createdAt: "2026-12-31T23:59:59Z" })), ctx), "suppress_before_cutover");
  assert.equal(inv.emissionDecision(inv.toCanonical("edari", rawInvoice({ createdAt: "" })), ctx), "suppress_unknown_created_at");
  assert.equal(inv.emissionDecision(inv.toCanonical("ameen", rawInvoice()), ctx), "suppress_inactive_provider");
  assert.equal(inv.emissionDecision(inv.toCanonical("edari", rawInvoice()), { activeProvider: "edari", cutoverAt: null }), "suppress_no_cutover");
});

test("print dedupe: same content = duplicate, edited = changed", () => {
  const seen = new Map();
  const a = inv.toCanonical("edari", rawInvoice());
  const first = inv.printDecision(seen, a);
  assert.equal(first.decision, "new");
  seen.set(a.key, first.fingerprint);
  assert.equal(inv.printDecision(seen, a).decision, "duplicate");
  assert.equal(inv.printDecision(seen, inv.toCanonical("edari", rawInvoice({ total: 900 }))).decision, "changed");
});

// ── مزوّد الإداري ─────────────────────────────────────────────────────────────
test("edari provider refuses everything with the shipped (unverified) constants", async () => {
  const p = createEdariProvider({ constants: edariConstants, adapter: {}, identityMap: map3 });
  assert.equal(p.configured, false);
  assert.ok(assertProviderShape(p));
  for (const m of Object.values(ALL_DOMAINS).flat()) {
    await assert.rejects(() => p[m](), { code: "EDARI_NOT_CONFIGURED" }, m);
  }
});

test("edari provider with a fake adapter: validates and translates ids back to Ameen keys", async () => {
  const map = idmap.validateMap([ok("item", A1, "E1"), ok("party", "p-ameen", "P1"), ok("store", "s-ameen", "S1")]);
  const adapter = {
    getInvoice: async () => rawInvoice(),
    getInvoicesChangedSince: async () => ({ items: [rawInvoice()], nextCursor: "c2" }),
  };
  const p = createEdariProvider({ constants: { verified: true }, adapter, identityMap: map });
  const one = await p.getInvoice("DOC-1");
  assert.equal(one.key, "edari:doc-1");
  assert.equal(one.partyId, "p-ameen");
  assert.equal(one.storeId, "s-ameen");
  assert.equal(one.lines[0].itemId, A1);
  const page = await p.getInvoicesChangedSince(null);
  assert.equal(page.nextCursor, "c2");
  await assert.rejects(() => p.getStock(), { code: "EDARI_NOT_CONFIGURED" }, "unimplemented adapter method is refused");
  const unmapped = createEdariProvider({ constants: { verified: true }, adapter, identityMap: idmap.validateMap([]) });
  await assert.rejects(() => unmapped.getInvoice("DOC-1"), { code: "UNMAPPED" });
});

test("ameen descriptor covers every contract domain", () => {
  assert.deepEqual(Object.keys(ameenProviderDescriptor.implementedBy).sort(), Object.keys(ALL_DOMAINS).sort());
});
