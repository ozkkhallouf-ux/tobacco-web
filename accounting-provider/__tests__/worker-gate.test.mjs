// اختبارات ملف الأوضاع المحلي وعميل دفتر المُصدِرات وبوابة العامل — بلا شبكة ولا قرص حقيقي.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { loadModes, roleFor } = require("../lib/local-modes.js");
const { createEmitterLedger } = require("../lib/emitter-ledger-client.js");
const { createWorkerGate } = require("../lib/worker-gate.js");
const { defaultModes } = require("../lib/domain-modes.js");

const reader = (text, code) => () => { if (code) { const e = new Error(code); e.code = code; throw e; } return text; };

test("local modes: missing/invalid file ⇒ Ameen produces (today), Edari idles (fail closed)", () => {
  const missing = loadModes("x", null, reader(null, "ENOENT"));
  assert.equal(missing.state, "missing");
  assert.equal(roleFor("print_auto", "ameen", missing).role, "produce");
  assert.equal(roleFor("print_auto", "edari", missing).role, "idle");
  const bad = loadModes("x", null, reader("{not json"));
  assert.equal(bad.state, "invalid");
  assert.equal(roleFor("archive", "ameen", bad).role, "produce");
  assert.ok(roleFor("archive", "ameen", bad).warning);
  assert.equal(roleFor("archive", "edari", bad).role, "idle");
  const noEdari = defaultModes();
  noEdari.domains.stock = { primary: "ameen", shadow: "edari" };
  assert.equal(loadModes("x", null, reader(JSON.stringify(noEdari))).state, "invalid", "edari shadow without verified access is rejected even from the file");
});

test("local modes: a valid file can turn an Ameen emitter off explicitly (BOM tolerated)", () => {
  const m = defaultModes();
  m.domains.print_auto = { primary: "off", shadow: null };
  const loaded = loadModes("x", null, reader("﻿" + JSON.stringify(m)));
  assert.equal(loaded.state, "ok");
  assert.equal(roleFor("print_auto", "ameen", loaded).role, "idle");
  assert.equal(roleFor("archive", "ameen", loaded).role, "produce");
});

test("ledger off: no RPC at all, always emit", async () => {
  const l = createEmitterLedger();
  assert.deepEqual(await l.claim("print_auto", { provider: "ameen", docType: "invoice", docId: "g" }), { emit: true, reason: "ledger_off", token: null });
  assert.equal(await l.finish("print_auto", {}, { token: null }, true), "skipped");
  assert.throws(() => createEmitterLedger({ mode: "enforce" }), /rpc required/);
  assert.throws(() => createEmitterLedger({ mode: "bogus" }), /mode/);
});

test("ledger observe never blocks; enforce blocks duplicates; unreachable never blocks", async () => {
  const doc = { provider: "ameen", docType: "invoice", docId: "g" };
  const dupe = async () => ({ emit: false, reason: "already_emitted" });
  assert.equal((await createEmitterLedger({ mode: "observe", rpc: dupe }).claim("print_auto", doc)).emit, true);
  assert.equal((await createEmitterLedger({ mode: "enforce", rpc: dupe }).claim("print_auto", doc)).emit, false);
  const down = async () => { throw new Error("offline"); };
  const r = await createEmitterLedger({ mode: "enforce", rpc: down }).claim("print_auto", doc);
  assert.deepEqual([r.emit, r.reason], [true, "ledger_unreachable"]);
});

test("ledger: claim then begin_effect before the effect; a refused begin blocks in enforce and never in observe", async () => {
  const doc = { provider: "ameen", docType: "invoice", docId: "g" };
  const calls = [];
  const rpcWith = (begin) => async (name, args) => { calls.push([name, args.p_token]); return name === "accounting_emitter_claim" ? { emit: true, reason: "claimed" } : begin; };
  const ok = await createEmitterLedger({ mode: "enforce", rpc: rpcWith({ go: true, reason: "effect_started" }) }).claim("print_auto", doc);
  assert.equal(ok.emit, true);
  assert.deepEqual(calls.map((c) => c[0]), ["accounting_emitter_claim", "accounting_emitter_begin_effect"]);
  assert.equal(calls[0][1], calls[1][1], "same token");
  const off = await createEmitterLedger({ mode: "enforce", rpc: rpcWith({ go: false, reason: "emitter_off" }) }).claim("print_auto", doc);
  assert.deepEqual([off.emit, off.reason, off.token], [false, "emitter_off", null]);
  const obs = await createEmitterLedger({ mode: "observe", rpc: rpcWith({ go: false, reason: "claim_stale" }) }).claim("print_auto", doc);
  assert.deepEqual([obs.emit, obs.reason, obs.token], [true, "observe:claim_stale", null]);
});

test("ledger m4: merged claim_begin is one RPC with the same decisions as claim then begin_effect", async () => {
  const doc = { provider: "edari", docType: "invoice", docId: "m" };
  const calls = [];
  const mk = (res) => async (name, args) => { calls.push([name, args.p_token]); return res; };
  const L = (mode, res) => createEmitterLedger({ mode, mergedClaim: true, rpc: mk(res) });
  const ok = await L("enforce", { emit: true, reason: "claimed", claim: { emit: true, reason: "claimed" }, begin: { go: true, reason: "effect_started" } }).claim("print_auto", doc);
  assert.deepEqual([ok.emit, ok.reason, Boolean(ok.token)], [true, "claimed", true]);
  assert.deepEqual(calls.map((c) => c[0]), ["accounting_emitter_claim_begin"], "one request only");
  const refusedClaim = await L("enforce", { emit: false, reason: "in_progress", claim: { emit: false, reason: "in_progress" }, begin: null }).claim("print_auto", doc);
  assert.deepEqual([refusedClaim.emit, refusedClaim.reason, refusedClaim.token], [false, "in_progress", null]);
  const refusedBegin = await L("enforce", { emit: false, reason: "emitter_off", claim: { emit: true, reason: "claimed" }, begin: { go: false, reason: "emitter_off" } }).claim("print_auto", doc);
  assert.deepEqual([refusedBegin.emit, refusedBegin.reason, refusedBegin.token], [false, "emitter_off", null]);
  const obs = await L("observe", { emit: false, reason: "claim_stale", claim: { emit: true, reason: "claimed" }, begin: { go: false, reason: "claim_stale" } }).claim("print_auto", doc);
  assert.deepEqual([obs.emit, obs.reason, obs.token], [true, "observe:claim_stale", null]);
  // ردّ ناقص/غريب لا يمنح emit أبداً
  const odd = await L("enforce", { emit: true, claim: { emit: true, reason: "claimed" } }).claim("print_auto", doc);
  assert.equal(odd.emit, false);
  const none = await L("enforce", null).claim("print_auto", doc);
  assert.equal(none.emit, false);
});

test("ledger m4: function missing or path not allowed falls back to the two calls once; other errors keep today's ledger_unreachable", async () => {
  const doc = { provider: "edari", docType: "invoice", docId: "f" };
  const calls = [];
  const rpc = (merr) => async (name) => {
    calls.push(name);
    if (name === "accounting_emitter_claim_begin") throw new Error(merr);
    return name === "accounting_emitter_claim" ? { emit: true, reason: "claimed" } : { go: true, reason: "effect_started" };
  };
  for (const merr of ["accounting_emitter_claim_begin: HTTP 404 {}", "accounting_emitter_claim_begin: HTTP 404 PGRST202", "x: HTTP 401 accounting_worker_not_allowed"]) {
    calls.length = 0;
    const l = createEmitterLedger({ mode: "enforce", mergedClaim: true, rpc: rpc(merr) });
    const a = await l.claim("print_auto", doc);
    assert.equal(a.emit, true, merr);
    assert.deepEqual(calls, ["accounting_emitter_claim_begin", "accounting_emitter_claim", "accounting_emitter_begin_effect"], merr);
    calls.length = 0;
    await l.claim("print_auto", { ...doc, docId: "f2" });
    assert.deepEqual(calls, ["accounting_emitter_claim", "accounting_emitter_begin_effect"], "does not retry the missing function");
  }
  const net = createEmitterLedger({ mode: "enforce", mergedClaim: true, rpc: rpc("fetch failed") });
  const r = await net.claim("print_auto", doc);
  assert.deepEqual([r.emit, r.reason], [true, "ledger_unreachable"], "unchanged behaviour on a network error (the worker then defers)");
  const off = createEmitterLedger({ mode: "enforce", rpc: rpc("never used") });
  calls.length = 0;
  await off.claim("print_auto", doc);
  assert.equal(calls[0], "accounting_emitter_claim", "merged is opt-in");
});

test("worker gate: ledger requested without RPC falls back to off instead of crashing", async () => {
  const logs = [];
  const g = createWorkerGate({ providerId: "ameen", domain: "print_auto", ledgerMode: "enforce", log: (m) => logs.push(m), load: () => ({ state: "missing", modes: null }) });
  assert.equal(g.ledgerMode, "off");
  assert.equal(g.shouldRun(), true);
  assert.equal((await g.claim({ docType: "invoice", docId: "g" })).reason, "ledger_off");
  assert.ok(logs.some((m) => /without an RPC client/.test(m)));
});

test("worker gate: Edari access comes from edari.constants.json, so an explicit off is honoured once access is verified", () => {
  const { loadEdariAccess } = require("../lib/worker-gate.js");
  // المستودع قد يحمل إثباتاً متحققاً بعد موافقة المالك؛ هذا الاختبار يثبت السلوكين بتجهيزتين صريحتين.
  assert.equal(typeof loadEdariAccess().read.verified, "boolean");
  const repoAccess = { read: { verified: false, method: null, evidence: null }, write: { verified: false, method: null, evidence: null } };
  const m = defaultModes();
  m.domains.stock = { primary: "ameen", shadow: "edari" };
  m.domains.print_auto = { primary: "off", shadow: null };
  const file = JSON.stringify(m);
  const verified = { read: { verified: true, method: "official-test", evidence: "doc" }, write: { verified: false, method: null, evidence: null } };
  const logs = [];
  const gateWith = (edariAccess) => createWorkerGate({ providerId: "ameen", domain: "print_auto", log: (x) => logs.push(x), edariAccess, load: (p, a) => loadModes(p, a, reader(file)) });
  // بإثبات متحقق: ملف صالح يطفئ الطباعة صراحة ⇒ الأمين لا يطبع.
  assert.equal(gateWith(verified).shouldRun(), false);
  // بإثبات غير متحقق يبقى الملف مرفوضاً والأمين على سلوك اليوم مع تحذير.
  assert.equal(gateWith(repoAccess).shouldRun(), true);
  assert.ok(logs.some((x) => /invalid/.test(x)));
  // الافتراضي بلا تمرير = ما في edari.constants.json.
  const dflt = createWorkerGate({ providerId: "ameen", domain: "print_auto", log: () => {}, load: (p, a) => { assert.deepEqual(a, loadEdariAccess()); return loadModes(p, a, reader(file)); } });
  dflt.shouldRun();
});
