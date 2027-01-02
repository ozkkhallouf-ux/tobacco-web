// عامل الأسعار الآلي الدائم (الموقع ← الإداري): بيانات مصطنعة فقط، بلا شبكة ولا PowerShell.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const modesLib = require("../lib/domain-modes.js");
const { runCycle, prepareRows, shadowEvidenceCycle } = require("../workers/edari-price-live.js");
const { cartonTolerance, screenEntry } = require("../adapters/edari-odbc/price-target.js");
const { createSupabaseWriteLease } = require("../lib/supabase-write-lease.js");

const FAKE_RW = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: true, method: "test-only", evidence: "fixture", domains: ["prices_write"] } };
const modesFor = (primary) => {
  const m = modesLib.defaultModes();
  if (primary === "edari") m.domains.prices_write = { primary: "edari", shadow: null, cutoverAt: "2026-12-05T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z" };
  if (primary === "ameen+edari-shadow") m.domains.prices_write = { primary: "ameen", shadow: "edari" };
  return { state: "ok", modes: modesLib.validateModes(m, FAKE_RW) };
};
const card = (Num, f, p1, p2 = 0) => ({ Seq: 1, Num, UFactor2: f, DefUnit: 0, SellCurr: "0", SellPr1: p1, SellPr2: p2, SellPr3: 0, SellPr4: 0, SellPr5: 0 });
const feedRow = (code, sale, carton, f, retailCarton) => ({ item_guid: `g-${code}`, item_code: code, item_name: `n${code}`, unit1_name: "كروز", sale_price: sale, unit2_price: carton, unit2_factor: f, retail_carton_usd: retailCarton });

function fakeIo(cards) {
  const db = new Map(cards.map((c) => [c.Num, { ...c }]));
  const calls = { reads: 0, writes: [] };
  return {
    db, calls,
    async readCards(nums) { calls.reads++; return nums.filter((n) => db.has(n)).map((n) => ({ ...db.get(n) })); },
    async writeCards(plan) {
      calls.writes.push(plan);
      for (const l of plan) { const c = db.get(l.num); if (Math.abs(c[`SellPr${l.level}`] - l.expectedOld) > 1e-9) return { status: "failed_rolled_back", error: "CONFLICT" }; }
      for (const l of plan) db.get(l.num)[`SellPr${l.level}`] = l.new;
      return { status: "committed", allVerified: true };
    },
  };
}

// نموذج مصغّر لدوال القفل في الهجرة 32: يمنح المزوّد الأساسي وحده.
function fakeRpc({ primary = "edari", feed = [] } = {}) {
  const log = [];
  let lease = null, fence = 0, batch = 0;
  const rpc = async (name, a) => {
    log.push(name);
    if (name === "accounting_edari_price_feed") return feed;
    if (name === "accounting_provider_acquire_write_lease") {
      if (a.p_holder !== primary) return { granted: false, reason: "not_active_target" };
      if (lease && lease.token !== a.p_token) return { granted: false, reason: "held_by_other" };
      if (!lease) lease = { token: a.p_token, fence: ++fence };
      return { granted: true, fence: lease.fence };
    }
    if (name === "accounting_write_batch_begin") { assert.equal(a.p_fence, lease.fence); return ++batch; }
    if (name === "accounting_write_batch_finish") return a.p_status;
    if (name === "accounting_provider_release_write_lease") { lease = null; return "released"; }
    throw new Error(`unexpected rpc ${name}`);
  };
  return { rpc, log };
}

const FEED = [
  feedRow("0005", 6.2, 310, 50, 365),      // wholesale 5.76→6.2, half-wholesale 0→7.3
  feedRow("9112", 10, 120, 12, 125),       // half-wholesale 125/12 = 10.417
  feedRow("19008", 3.4, 170, 36, 175),     // excluded by the owner
  feedRow("7777", 8.5, 42.5, 5, 0),        // retail empty ⇒ only wholesale, never 0
  feedRow("4444", 5, 250, 50, 260),        // Edari factor 40 ≠ site 50 ⇒ screened
];
const CARDS = [card("0005", 50, 5.76), card("9112", 12, 7.083), card("19008", 36, 0), card("7777", 5, 0), card("4444", 40, 5)];

test("live worker: idle (no Supabase call, no read) unless prices_write = edari", async () => {
  const io = fakeIo(CARDS);
  const { rpc, log } = fakeRpc({ feed: FEED });
  const r = await runCycle({ rpc, io, modesLoaded: modesFor("ameen"), apply: true, token: "tok-00000001" });
  assert.equal(r.status, "idle_not_active_target");
  assert.deepEqual(log, []);
  assert.equal(io.calls.reads, 0);
  const missing = await runCycle({ rpc, io, modesLoaded: { state: "missing", modes: null }, apply: true, token: "tok-00000002" });
  assert.equal(missing.status, "idle_not_active_target");
});

test("live worker: wholesale→SellPr1, site retail→SellPr2, exclusions/zero/factor screened, verified, lease released", async () => {
  const io = fakeIo(CARDS);
  const { rpc, log } = fakeRpc({ feed: FEED });
  const r = await runCycle({ rpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-00000003", exclusions: ["240023", "19008", "1006"] });
  assert.equal(r.status, "written_verified", JSON.stringify(r));
  assert.equal(io.db.get("0005").SellPr1, 6.2);
  assert.equal(io.db.get("0005").SellPr2, 7.3);
  assert.equal(io.db.get("9112").SellPr1, 10);
  assert.equal(io.db.get("9112").SellPr2, 10.417);
  assert.equal(io.db.get("7777").SellPr1, 8.5);
  assert.equal(io.db.get("7777").SellPr2, 0, "empty site retail is never written");
  assert.equal(io.db.get("19008").SellPr1, 0, "excluded item untouched");
  assert.equal(io.db.get("4444").SellPr1, 5, "factor mismatch untouched");
  for (const c of io.db.values()) for (const k of ["SellPr3", "SellPr4", "SellPr5"]) assert.equal(c[k], 0);
  const levels = new Set(io.calls.writes.flat().map((l) => l.level));
  assert.deepEqual([...levels].sort(), [1, 2]);
  assert.ok(io.calls.writes.flat().every((l) => l.expectedOld !== null && l.new > 0));
  assert.deepEqual(r.screened.map((s) => s.reason).sort(), ["EXCLUDED_BY_OWNER", "FACTOR_MISMATCH"]);
  assert.ok(log.includes("accounting_write_batch_begin") && log.at(-1) === "accounting_provider_release_write_lease");
  const again = await runCycle({ rpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-00000004", exclusions: ["19008"] });
  assert.equal(again.status, "nothing_to_write", "second cycle writes nothing");
});

test("live worker: the server lease decides — Ameen as primary ⇒ no Edari write even if the local file says edari", async () => {
  const io = fakeIo(CARDS);
  const { rpc } = fakeRpc({ primary: "ameen", feed: FEED });
  const r = await runCycle({ rpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-00000005" });
  assert.equal(r.status, "lease_refused:not_active_target");
  assert.equal(io.calls.writes.length, 0);
});

test("live worker: dry run plans but never writes", async () => {
  const io = fakeIo(CARDS);
  const { rpc } = fakeRpc({ feed: FEED });
  const r = await runCycle({ rpc, io, modesLoaded: modesFor("edari"), apply: false, token: "tok-00000006" });
  assert.equal(r.status, "dry_run");
  assert.ok(r.toWrite > 0);
  assert.equal(io.calls.writes.length, 0);
});

test("lease client: renewal with another fence is a lost lease", async () => {
  let f = 7;
  const lease = createSupabaseWriteLease({ rpc: async () => ({ granted: true, fence: f }) });
  await lease.assertValid("prices_write", "edari", "tok-00000007", 7);
  f = 8;
  await assert.rejects(lease.assertValid("prices_write", "edari", "tok-00000007", 7), (e) => e.code === "LEASE_LOST");
});

test("carton tolerance follows the 3-decimal unit rounding, not more", () => {
  assert.ok(Math.abs(0.167 * 120 - 20) <= cartonTolerance(120));
  assert.ok(Math.abs(10.417 * 12 - 125) <= cartonTolerance(12));
  assert.equal(screenEntry(card("x", 36, 0), { unit1: 3.4, unit2: 170 }), "FACTOR_MISMATCH");
  assert.equal(screenEntry(card("x", 120, 0), { unit1: 0.167, unit2: 20 }), null);
});

test("prepareRows: identity is item_code = Edari number with owner evidence; no code ⇒ screened", () => {
  const p = prepareRows([feedRow("0005", 6.2, 310, 50, 365), { item_guid: "g", item_code: "", sale_price: 1, unit2_price: 50, unit2_factor: 50 }], [card("0005", 50, 5.76)]);
  assert.equal(p.mapResult.ok, true);
  assert.equal(p.rows.length, 1);
  assert.equal(p.screened[0].reason, "NO_IDENTITY");
});

test("prepareRows: each level is screened on its own (retail-only item still syncs SellPr2)", () => {
  // مفرق فقط: لا جملة، وكرتونة مفرق 365 بعامل 50.
  const retailOnly = prepareRows([feedRow("0007", 0, 0, 50, 365)], [card("0007", 50, 0)]);
  assert.deepEqual(retailOnly.screened, []);
  assert.equal(retailOnly.rows.length, 1);
  assert.equal(retailOnly.rows[0].retail_carton_usd, 365);
  assert.equal(retailOnly.rows[0].unit2_price, 0);
  // جملة متناقضة (6.2 × 50 ≠ 400): تُسقط الجملة وحدها ويبقى المفرق، مع تسجيل السبب.
  const badWholesale = prepareRows([feedRow("0008", 6.2, 400, 50, 365)], [card("0008", 50, 5)]);
  assert.equal(badWholesale.rows.length, 1);
  assert.equal(badWholesale.rows[0].unit2_price, 0);
  assert.equal(badWholesale.rows[0].retail_carton_usd, 365);
  assert.deepEqual(badWholesale.screened, [{ code: "0008", reason: "wholesale:FACTOR_MISMATCH", partial: true }]);
  // لا مستوى صالح ⇒ لا صف.
  const none = prepareRows([feedRow("0009", 0, 0, 50, 0)], [card("0009", 50, 1)]);
  assert.equal(none.rows.length, 0);
  assert.equal(none.screened[0].reason, "UNPRICED");
  const missing = prepareRows([feedRow("0010", 1, 50, 50, 0)], []);
  assert.equal(missing.screened[0].reason, "ITEM_NOT_FOUND");
});

test("Node → powershell.exe -File boundary: -LiveLevels is a literal string, the writer parses it", async () => {
  const fs = await import("node:fs");
  const ps = fs.readFileSync(new URL("../../tools/edari-write/edari-price-write.ps1", import.meta.url), "utf8");
  // -File يمرّر "1,2" سلسلة واحدة؛ [int[]] كان يفشل قبل تشغيل الكاتب (مراجعة Codex P1).
  assert.match(ps, /\[string\[\]\]\$LiveLevels/);
  assert.doesNotMatch(ps, /\[int\[\]\]\$LiveLevels/);
  assert.match(ps, /-split ','/);
  assert.match(ps, /\$liveLevelInts -notcontains|@\(\$liveLevelInts\) -notcontains \[int\]\$lvl/);
  const js = fs.readFileSync(new URL("../workers/edari-price-live.js", import.meta.url), "utf8");
  assert.match(js, /"-LiveLevels", levels\.join\(","\)/);
});

test("live worker: shipped mapping excludes 13006 (owner standing rule) and the default cycle never writes it", async () => {
  const mapping = require("../config/edari-odbc.mapping.json");
  for (const code of ["240023", "19008", "1006", "13006"]) assert.ok(mapping.priceExclusions.items.includes(code), code);
  const io = fakeIo([card("13006", 50, 5.7, 0), card("0005", 50, 5.76)]);
  const { rpc } = fakeRpc({ feed: [feedRow("13006", 6.56, 328, 50, 330), feedRow("0005", 6.2, 310, 50, 365)] });
  const r = await runCycle({ rpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-00000013" });
  assert.equal(io.db.get("13006").SellPr1, 5.7, "13006 untouched");
  assert.equal(io.db.get("13006").SellPr2, 0, "13006 untouched");
  assert.ok(r.screened.some((s) => s.reason === "EXCLUDED_BY_OWNER"), JSON.stringify(r.screened));
});

test("shadow evidence: Edari shadow on prices_write ⇒ read-only diff recorded, no lease/batch/write; screened items outside the total", async () => {
  const io = fakeIo(CARDS);
  const recorded = [];
  const { rpc: base, log } = fakeRpc({ primary: "ameen", feed: FEED });
  const rpc = async (name, a) => { if (name === "accounting_shadow_record_run") { recorded.push(a); return 77; } return base(name, a); };
  const r = await shadowEvidenceCycle({ rpc, io, modesLoaded: modesFor("ameen+edari-shadow"), exclusions: ["19008"] });
  assert.equal(io.calls.writes.length, 0, "never writes");
  assert.ok(!log.includes("accounting_provider_acquire_write_lease") && !log.includes("accounting_write_batch_begin"));
  assert.equal(r.status, "shadow_diffs");
  assert.ok(r.total > 0 && r.byKind.would_write === r.total, JSON.stringify(r.byKind));
  assert.equal(r.byKind.screened_excluded_by_owner, 1);
  assert.equal(r.byKind.screened_factor_mismatch, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].p_domain, "prices_write");
  assert.equal(recorded[0].p_total, r.total);
  assert.equal(r.runId, 77);
});

test("shadow evidence: once Edari matches the site the recorded total is 0; idle unless Edari is the shadow", async () => {
  const io = fakeIo(CARDS);
  const { rpc: writeRpc } = fakeRpc({ feed: FEED });
  await runCycle({ rpc: writeRpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-00000021", exclusions: ["19008"] });
  const recorded = [];
  const { rpc: base } = fakeRpc({ primary: "ameen", feed: FEED });
  const rpc = async (name, a) => { if (name === "accounting_shadow_record_run") { recorded.push(a); return 78; } return base(name, a); };
  const clean = await shadowEvidenceCycle({ rpc, io, modesLoaded: modesFor("ameen+edari-shadow"), exclusions: ["19008"] });
  assert.equal(clean.status, "shadow_clean", JSON.stringify(clean));
  assert.equal(recorded[0].p_total, 0);
  const idle = await shadowEvidenceCycle({ rpc, io, modesLoaded: modesFor("edari") });
  assert.equal(idle.status, "idle_not_shadow");
  const idle2 = await shadowEvidenceCycle({ rpc, io, modesLoaded: modesFor("ameen") });
  assert.equal(idle2.status, "idle_not_shadow");
  assert.equal(recorded.length, 1);
});

// اختبار حي 2026-12-10: عملية powershell.exe طبعت نتيجتها ثم لم تُغلق فعلّقت الدورة 11 دقيقة وانتهى القفل.
test("live io: every powershell.exe call has a timeout + kill and passes -ExitProcess", async () => {
  const { createLivePsIo, PS_WRITE_TIMEOUT_MS } = require("../workers/edari-price-live.js");
  const calls = [];
  const run = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0, stdout: "[]", stderr: "" }; };
  const io = createLivePsIo("edari2026", { apply: true, maxBatch: 5, levels: ["1", "2"], run });
  await io.readCards(["0001"]);
  await io.writeCards([]);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(c.args.includes("-ExitProcess"));
    assert.ok(c.opts.timeout > 0);
    assert.equal(c.opts.killSignal, "SIGKILL");
  }
  // الكتابة تنتهي قبل عمر القفل (300 ث) كي تُغلق الدفعة والقفل قائم.
  assert.ok(PS_WRITE_TIMEOUT_MS < 300 * 1000);
});

test("live io: a read that hangs after printing a complete JSON array is accepted; partial or empty output fails", async () => {
  const { createLivePsIo } = require("../workers/edari-price-live.js");
  const timeout = (stdout) => () => ({ status: null, signal: "SIGKILL", stdout, stderr: "", error: Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  const ok = createLivePsIo("edari2026", { apply: false, maxBatch: 5, levels: ["1"], run: timeout('[{"Num":"0001","SellPr1":3.4}]\r\n') });
  assert.deepEqual(await ok.readCards(["0001"]), [{ Num: "0001", SellPr1: 3.4 }]);
  for (const out of ['[{"Num":"0001","SellPr1":3', "", "{}"]) {
    const bad = createLivePsIo("edari2026", { apply: false, maxBatch: 5, levels: ["1"], run: timeout(out) });
    await assert.rejects(bad.readCards(["0001"]), /timed out/);
  }
  // خطأ تشغيل غير المهلة (مثلاً ENOENT) يبقى فشلاً صريحاً.
  const enoent = createLivePsIo("edari2026", { apply: false, maxBatch: 5, levels: ["1"], run: () => ({ error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }) });
  await assert.rejects(enoent.readCards(["0001"]), /ENOENT/);
});

test("live io: a write that times out without a report is in_doubt (never counted as written or as not applied)", async () => {
  const { createLivePsIo } = require("../workers/edari-price-live.js");
  const { createEdariPriceTarget } = require("../adapters/edari-odbc/price-target.js");
  const fs = await import("node:fs");
  const run = (cmd, args) => {
    if (args.includes("-ReadNumsFile")) return { status: 0, stdout: JSON.stringify([card("0001", 50, 3.4, 3.45)]), stderr: "" };
    return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  };
  const io = createLivePsIo("edari2026", { apply: true, maxBatch: 5, levels: ["1"], run });
  assert.equal((await io.writeCards([])).status, "no_report_timeout");
  const target = createEdariPriceTarget({ io, mapping: { priceLevels: { wholesale: 1, retail: null } } });
  await assert.rejects(target.writePrices([{ itemId: "0001", level: "wholesale", unit1: 3.41, unit2: 170.5 }]), (e) => e.code === "WRITE_FAILED" && e.notApplied === false);
  // تقرير مكتوب ثم تعليق عند الخروج: التقرير هو الحكم.
  const run2 = (cmd, args) => {
    const rep = args[args.indexOf("-ReportPath") + 1];
    fs.writeFileSync(rep, "﻿" + JSON.stringify({ status: "committed", allVerified: true, lines: [] }));
    return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  };
  const io2 = createLivePsIo("edari2026", { apply: true, maxBatch: 5, levels: ["1"], run: run2 });
  assert.equal((await io2.writeCards([])).status, "committed");
});

test("writer script: -ExitProcess flushes and ends the process; in-process callers keep the old behaviour", async () => {
  const fs = await import("node:fs");
  const ps = fs.readFileSync(new URL("../../tools/edari-write/edari-price-write.ps1", import.meta.url), "utf8");
  assert.match(ps, /\[switch\]\$ExitProcess/);
  assert.equal((ps.match(/if \(\$ExitProcess\) \{ \[Console\]::Out\.WriteLine\(\$\w+\); \[Console\]::Out\.Flush\(\); \[Environment\]::Exit\(/g) || []).length, 2);
  // runbooks (& $Writer) لا تمرّره: [Environment]::Exit كان سينهي عمليتها.
  for (const f of ["edari-price-full-sync.ps1", "edari-price-full-rollback.ps1", "edari-full-sync-lib.ps1"]) {
    assert.doesNotMatch(fs.readFileSync(new URL(`../../tools/edari-write/${f}`, import.meta.url), "utf8"), /ExitProcess/);
  }
});
