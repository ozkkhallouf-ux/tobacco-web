// المراقبة الموازية الرسمية (CLI عامل الظل): بيانات وهمية فقط، بلا شبكة ولا قاعدة ولا ملفات إنتاج.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const cli = require("../workers/edari-shadow-run.js");
const modesLib = require("../lib/domain-modes.js");

const NOW = Date.parse("2026-12-02T04:00:00Z");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "edari-shadow-run-"));

// لقطة إداري خام بأسماء edari-snapshot.ps1 (ملف -Profile balances)، ومعرّفات وهمية.
const RAW = {
  items_raw: [{ Seq: 900001, Num: "900001", Name1: "مادة تجربة", Unt1: "قطعة", Unt2: "كرتونة", UFactor2: 10, CurTot1: 5, CurAvrg: 1, Last: 1, SellPr1: 1.5, SellPr2: 1.6, SellPr3: 0, SellPr4: 0, SellPr5: 0 }],
  accounts_raw: [{ Seq: 82, Num: "82", Name1: "زبائن", SubCount: 1, Tot1: 0, Tot2: 0 }, { Seq: 820001, Num: "820001", Name1: "زبون تجربة", Master: 82, SubCount: 0, Tot1: 30, Tot2: 10 }],
  masters_raw: [{ Seq: 1, Type: 2, Num: 1, Name: "مستودع تجربة" }],
  stock_by_store: [{ Mat: 900001, Mst: 1, Qty: 5 }],
};
function writeSnapshotRoot(fx, finishedAt, root = tmp()) {
  const stamp = finishedAt.replace(/[-:]/g, "").replace(/\.\d+/, "");
  const dir = path.join(root, stamp);
  fs.mkdirSync(dir, { recursive: true });
  const queries = {};
  for (const [k, rows] of Object.entries(fx)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(rows)); queries[k] = { rows: rows.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "balances", startedAt: finishedAt, finishedAt, queries }));
  return root;
}
const AMEEN = {
  schema: "ozk.ameen-shadow-read.v1", database: "TestDb", startedAt: "2026-12-02T03:54:00Z", finishedAt: "2026-12-02T03:55:00Z",
  items: [{ itemGuid: "AAAAAAAA-0000-0000-0000-000000000001", itemCode: "900001", unit2Factor: 10, wholesale: 1.5, retail: 1.6 }],
  stock: [{ itemGuid: "aaaaaaaa-0000-0000-0000-000000000001", storeGuid: "bbbbbbbb-0000-0000-0000-000000000001", qty: 5 }],
  balances: [{ customerGuid: "cccccccc-0000-0000-0000-000000000001", balance: 20 }],
};
const approved = (entity, a, e) => ({ entity, ameenId: a, edariId: e, status: "approved", evidence: [{ kind: "code", ref: "fixture" }, { kind: "fingerprint", ref: "fixture" }], approvedBy: "owner-test", approvedAt: "2026-12-01T00:00:00Z" });
const MAP_ROWS = [
  approved("item", "aaaaaaaa-0000-0000-0000-000000000001", "900001"),
  approved("store", "bbbbbbbb-0000-0000-0000-000000000001", "1"),
  approved("party", "cccccccc-0000-0000-0000-000000000001", "820001"),
];
const VERIFIED = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: false, method: null, evidence: null } };
const UNVERIFIED = { read: { verified: false, method: null, evidence: null }, write: { verified: false, method: null, evidence: null } };

function setup({ ameen = AMEEN, rows = MAP_ROWS, snapAt = "2026-12-02T03:55:00Z", fx = RAW } = {}) {
  const dir = tmp();
  const ameenFile = path.join(dir, "ameen-read.json");
  fs.writeFileSync(ameenFile, "﻿" + JSON.stringify(ameen));
  const identityMapFile = path.join(dir, "identity-candidate.json");
  fs.writeFileSync(identityMapFile, JSON.stringify({ rows }));
  return { dir, ameenFile, identityMapFile, snapshotRoot: writeSnapshotRoot(fx, snapAt) };
}
const shadowModes = (domains) => {
  const m = modesLib.defaultModes();
  for (const d of domains) m.domains[d] = { primary: "ameen", shadow: "edari" };
  return { state: "ok", modes: m };
};
// عميل RPC وهمي يسجّل كل نداء، ومصنعه يعدّ مرات «تسجيل الدخول».
function fakeRpc(handler = () => 41) {
  const calls = [];
  let signIns = 0;
  return { calls, get signIns() { return signIns; }, getRpc: async () => { signIns++; return async (name, args) => { calls.push([name, args]); return handler(name, args); }; } };
}

test("shadow CLI: dry run (no shadow modes) compares, writes nothing remote, never signs in", async () => {
  const f = setup();
  const rpc = fakeRpc();
  const r = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing", modes: null }, edariAccess: UNVERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.equal(r.status, "ok");
  assert.equal(rpc.signIns, 0, "no sign-in in dry run");
  assert.equal(rpc.calls.length, 0, "no rpc in dry run");
  for (const d of cli.READ_DOMAINS) {
    assert.equal(r.domains[d].status, "dry_run", d);
    assert.equal(r.domains[d].total, 0, `${d}: ${JSON.stringify(r.domains[d].sample)}`);
  }
  assert.deepEqual(r.shadowDomains, []);
  assert.equal(r.identityMap.ok, true);
  assert.deepEqual(r.identityMap.approvedByEntity, { item: 1, store: 1, party: 1 });
});

test("shadow CLI: a modes file asking for an Edari shadow without verified read access stays dry run", async () => {
  const f = setup();
  const rpc = fakeRpc();
  const r = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock"]), edariAccess: UNVERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.match(r.modesState, /^invalid: EDARI_READ_UNVERIFIED/);
  assert.equal(r.domains.stock.status, "dry_run");
  assert.equal(rpc.signIns, 0);
});

test("shadow CLI: shadow role records the run and the provider status for that domain only", async () => {
  const fx = structuredClone(RAW);
  fx.stock_by_store[0].Qty = 7;
  const f = setup({ fx });
  const rpc = fakeRpc((name) => (name === "accounting_shadow_record_run" ? 77 : null));
  const r = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.equal(r.status, "ok");
  assert.deepEqual(r.shadowDomains, ["stock"]);
  assert.equal(r.domains.stock.status, "recorded");
  assert.equal(r.domains.stock.runId, 77);
  assert.equal(r.domains.stock.total, 1);
  assert.equal(r.domains.items_prices_read.status, "dry_run");
  assert.equal(r.domains.receivables.status, "dry_run");
  assert.equal(rpc.signIns, 1);
  assert.deepEqual(rpc.calls.map((c) => c[0]), ["accounting_shadow_record_run", "accounting_provider_report_status"]);
  assert.deepEqual(rpc.calls[0][1].p_by_kind, { "stock:value": 1 });
  const st = rpc.calls[1][1];
  assert.deepEqual([st.p_domain, st.p_provider, st.p_connection, st.p_diff_count, st.p_last_sync_at], ["stock", "edari", "ok", 1, "2026-12-02T03:55:00Z"]);
});

test("shadow CLI: the database refusing a record (no shadow in Supabase) is reported, not hidden", async () => {
  const f = setup();
  const rpc = fakeRpc((name) => { if (name === "accounting_shadow_record_run") throw new Error("domain_has_no_shadow"); return null; });
  const r = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock", "receivables"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.equal(r.status, "error");
  for (const d of ["stock", "receivables"]) {
    assert.equal(r.domains[d].status, "record_failed", d);
    assert.match(r.domains[d].error, /domain_has_no_shadow/);
  }
  const statuses = rpc.calls.filter((c) => c[0] === "accounting_provider_report_status").map((c) => [c[1].p_domain, c[1].p_connection]);
  assert.deepEqual(statuses, [["stock", "error"], ["receivables", "error"]]);
});

test("shadow CLI: stale snapshot is refused; dry run calls nothing, shadow reports the error only", async () => {
  const stale = setup({ snapAt: "2026-12-02T03:00:00Z", ameen: { ...AMEEN, finishedAt: "2026-12-02T03:10:00Z" } });
  // قراءة الأمين حديثة واللقطة قديمة.
  fs.writeFileSync(stale.ameenFile, JSON.stringify(AMEEN));
  const dry = fakeRpc();
  const r1 = await cli.runShadowCycle({ ...stale, modesLoaded: { state: "missing", modes: null }, edariAccess: UNVERIFIED, getRpc: dry.getRpc, now: NOW });
  assert.equal(r1.status, "pair_skew_refused", "a 55-minute gap between the two reads is refused before anything else");
  const f = setup({ snapAt: "2026-12-02T03:20:00Z", ameen: { ...AMEEN, finishedAt: "2026-12-02T03:31:00Z" } });
  const r2 = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing", modes: null }, edariAccess: UNVERIFIED, getRpc: dry.getRpc, now: NOW });
  assert.equal(r2.status, "snapshot_refused");
  assert.match(r2.error, /snapshot: stale/);
  assert.equal(dry.signIns + dry.calls.length, 0, "dry run: no rpc even on failure");
  const sh = fakeRpc();
  const r3 = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock"]), edariAccess: VERIFIED, getRpc: sh.getRpc, now: NOW });
  assert.equal(r3.status, "snapshot_refused");
  assert.deepEqual(sh.calls.map((c) => [c[0], c[1].p_domain, c[1].p_connection]), [["accounting_provider_report_status", "stock", "error"]]);
  assert.ok(!sh.calls.some((c) => c[0] === "accounting_shadow_record_run"), "no result recorded from a stale snapshot");
});

test("shadow CLI: stale or malformed Ameen read and invalid identity map are refused before any compare", async () => {
  const stale = setup({ ameen: { ...AMEEN, finishedAt: "2026-12-02T03:00:00Z" } });
  const rpc = fakeRpc();
  const r1 = await cli.runShadowCycle({ ...stale, modesLoaded: shadowModes(["stock"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.equal(r1.status, "ameen_refused");
  assert.match(r1.error, /ameen: stale/);
  const bad = setup({ ameen: { ...AMEEN, schema: "other" } });
  assert.equal((await cli.runShadowCycle({ ...bad, modesLoaded: { state: "missing" }, edariAccess: UNVERIFIED, now: NOW })).status, "ameen_refused");
  const missing = setup();
  fs.rmSync(missing.ameenFile);
  assert.match((await cli.runShadowCycle({ ...missing, modesLoaded: { state: "missing" }, edariAccess: UNVERIFIED, now: NOW })).error, /read file missing/);
  const dup = setup({ rows: [...MAP_ROWS, approved("item", "aaaaaaaa-0000-0000-0000-000000000001", "900002")] });
  const r4 = await cli.runShadowCycle({ ...dup, modesLoaded: shadowModes(["stock"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW });
  assert.equal(r4.status, "identity_map_invalid");
  assert.ok(!rpc.calls.some((c) => c[0] === "accounting_shadow_record_run"));
});

test("shadow CLI: an unmapped store is reported as such, never guessed", async () => {
  const f = setup({ rows: MAP_ROWS.filter((r) => r.entity !== "store") });
  const r = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing" }, edariAccess: UNVERIFIED, now: NOW });
  assert.deepEqual(r.domains.stock.byKind, { "stock:unmapped": 1, "stock:extra_in_shadow": 1 });
});

test("shadow CLI: --resolve-requests asks the database to decide and keeps its answer", async () => {
  const f = setup();
  const rpc = fakeRpc((name, args) => (name === "accounting_provider_resolve_switch" ? { id: args.p_request_id, status: "rejected", reasons: ["edari_read_unverified"] } : null));
  const r = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing" }, edariAccess: UNVERIFIED, getRpc: rpc.getRpc, now: NOW, resolveRequests: [12, 13] });
  assert.deepEqual(rpc.calls.map((c) => [c[0], c[1].p_request_id]), [["accounting_provider_resolve_switch", 12], ["accounting_provider_resolve_switch", 13]]);
  assert.deepEqual(r.resolved.map((x) => x.result.status), ["rejected", "rejected"]);
  assert.equal(r.domains.stock.status, "dry_run", "the cycle itself still follows the local modes");
});

test("shadow CLI main: picks the newest snapshot, writes the report file, prints no secrets", async () => {
  const f = setup();
  writeSnapshotRoot({ ...RAW, stock_by_store: [] }, "2026-12-02T03:40:00Z", f.snapshotRoot);
  const report = path.join(f.dir, "out", "last-report.json");
  const modesFile = path.join(f.dir, "modes.json");
  const realNow = Date.now;
  Date.now = () => NOW;
  let summary;
  try {
    summary = await cli.main(["--snapshot-root", f.snapshotRoot, "--ameen", f.ameenFile, "--identity-map", f.identityMapFile, "--report", report, "--modes", modesFile],
      { getRpc: async () => { throw new Error("must not sign in"); } });
  } finally { Date.now = realNow; }
  assert.equal(summary.status, "ok");
  assert.equal(summary.domains.stock.total, 0, "newest snapshot (03:55) used, not the 03:40 one");
  const written = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(written.schema, "ozk.edari-shadow-run.v1");
  assert.equal(written.modesState, "missing");
  assert.equal(written.snapshot.dir, "20261202T035500Z");
  assert.doesNotMatch(JSON.stringify(written), /PASSWORD|apikey|Bearer/i);
  assert.throws(() => cli.latestSnapshotDir(path.join(f.dir, "nope")), /root missing/);
  await assert.rejects(cli.main(["--ameen", "x", "--identity-map", "y", "--report", "z", "--snapshot-root", "r", "--resolve-requests", "1;drop"]), /positive integer/);
});

// مرآة Assert-AmeenReadOnlySql (tools/ameen-invoice-events-lib.ps1) وأنماط writeScan في بوابة النشر.
test("Ameen shadow SQL files: one read-only SELECT each, nothing the deploy gate would flag as a write", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const gate = JSON.parse(fs.readFileSync(path.join(root, "tools/deploy-gate/gate-config.example.json"), "utf8"));
  const files = ["items", "stock_by_store", "party_balances"].map((n) => `tools/edari-read/ameen-queries/${n}.sql`);
  for (const rel of [...files, "tools/edari-read/run-edari-shadow.ps1", "tools/register-edari-shadow-task.ps1"]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    for (const p of gate.writeScan.patterns) assert.doesNotMatch(text, new RegExp(p, "i"), `${rel}: ${p}`);
  }
  for (const rel of files) {
    const s = fs.readFileSync(path.join(root, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\r\n]*/g, "");
    assert.match(s, /^\s*(WITH|SELECT)\b/i, rel);
    assert.doesNotMatch(s, /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|BACKUP|RESTORE|DBCC|NOLOCK|INTO|OPENROWSET|OPENQUERY|OPENDATASOURCE|SHUTDOWN|KILL)\b/i, rel);
    assert.doesNotMatch(s, /;\s*\S/, rel);
  }
  for (const rel of ["tools/edari-read/run-edari-shadow.ps1", "tools/register-edari-shadow-task.ps1"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, rel), "utf8"), /[^\x00-\x7F]/, `${rel}: ASCII only (Windows PowerShell 5.1)`);
  }
  assert.ok(gate.pauseTasks.includes("TOBACCO Edari Shadow"));
  for (const w of ["tools/edari-read/run-edari-shadow.ps1", "accounting-provider/workers/edari-shadow-run.js"]) assert.ok(gate.writerScripts.includes(w), w);
});

// ── المقارنة عند نقطة التجميد (قرار المالك 2026-12-10): الأمين مجمّد والإداري يتحرك بعده ──
function writeFreezeRoot(fx, finishedAt, since, profile = "freeze") {
  const root = tmp();
  const dir = path.join(root, finishedAt.replace(/[-:]/g, "").replace(/\.\d+/, ""));
  fs.mkdirSync(dir, { recursive: true });
  const queries = {};
  for (const [k, rows] of Object.entries(fx)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(rows)); queries[k] = { rows: rows.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile, since, startedAt: finishedAt, finishedAt, queries }));
  return root;
}
const ledgerLine = (seq, date, debit, am) => ({ Seq: seq, Num: String(seq), Date: date, Acc: 820001, Two: 7001, Dept: debit, Am: am, Equal: 1, Curr: "1", BillKind: 0, BillSeq: null, BillNum: null, UnPosted: false, DtCreated: null, DtModified: null, Exp1: "" });
// بعد التجميد باع الإداري 3 قطع (المخزون الحالي 2) وسجّل على الزبون فاتورة 15 (الرصيد الحالي 35 بدل 20).
const FREEZE_FX = {
  ...RAW,
  accounts_raw: [{ Seq: 82, Num: "82", Name1: "زبائن", SubCount: 1, Tot1: 0, Tot2: 0 }, { Seq: 820001, Num: "820001", Name1: "زبون تجربة", Master: 82, SubCount: 0, Tot1: 45, Tot2: 10 }],
  stock_by_store: [{ Mat: 900001, Mst: 1, Qty: 2 }],
  stock_by_store_asof: [{ Mat: 900001, Mst: 1, Qty: 5 }],
  ledger_raw: [ledgerLine(1, "2026-12-08T00:00:00", true, 20), ledgerLine(2, "2026-12-10T00:00:00", true, 15)],
};

test("freeze point: Edari as of the freeze date equals the frozen Ameen ⇒ 0 diffs; prices skipped; direct compare would differ", async () => {
  const f = setup({ fx: FREEZE_FX });
  f.snapshotRoot = writeFreezeRoot(FREEZE_FX, "2026-12-02T03:55:00Z", "2026-12-10T00:00:00");
  const rpc = fakeRpc();
  const r = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock", "receivables", "items_prices_read"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW, freezeAt: "2026-12-10" });
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.domains.stock.total, 0, JSON.stringify(r.domains.stock.sample));
  assert.equal(r.domains.receivables.total, 0, JSON.stringify(r.domains.receivables.sample));
  assert.equal(r.domains.items_prices_read.status, "skipped_frozen");
  const recorded = rpc.calls.filter(([n]) => n === "accounting_shadow_record_run").map(([, a]) => a.p_domain).sort();
  assert.deepEqual(recorded, ["receivables", "stock"], "prices are never recorded in freeze mode");
  assert.ok(!rpc.calls.some(([n, a]) => n === "accounting_provider_report_status" && a.p_domain === "items_prices_read"));
  // نفس اللقطة بلا نقطة تجميد: الفرق الحقيقي بعد التجميد يظهر (3 قطع و15).
  const direct = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing", modes: null }, edariAccess: UNVERIFIED, getRpc: fakeRpc().getRpc, now: NOW });
  assert.equal(direct.domains.stock.total, 1);
  assert.equal(direct.domains.receivables.total, 1);
});

test("freeze point: a movement dated before the freeze but entered after shows as a real diff (never hidden)", async () => {
  const fx = { ...FREEZE_FX, accounts_raw: [FREEZE_FX.accounts_raw[0], { ...FREEZE_FX.accounts_raw[1], Tot1: 52 }], ledger_raw: [...FREEZE_FX.ledger_raw, ledgerLine(3, "2026-12-09T00:00:00", true, 7)] };
  const f = setup({ fx });
  f.snapshotRoot = writeFreezeRoot(fx, "2026-12-02T03:55:00Z", "2026-12-10T00:00:00");
  const r = await cli.runShadowCycle({ ...f, modesLoaded: { state: "missing", modes: null }, edariAccess: UNVERIFIED, getRpc: fakeRpc().getRpc, now: NOW, freezeAt: "2026-12-10" });
  assert.equal(r.domains.receivables.total, 1);
  assert.equal(r.domains.receivables.sample[0].kind, "value");
});

test("freeze point: refuses a non-freeze snapshot or another freeze date (no record)", async () => {
  for (const [profile, since, why] of [["balances", "2026-12-10T00:00:00", /needs a -Profile freeze/], ["freeze", "2026-12-09T00:00:00", /freeze date 2026-12-09 is not 2026-12-10/]]) {
    const f = setup({ fx: FREEZE_FX });
    f.snapshotRoot = writeFreezeRoot(FREEZE_FX, "2026-12-02T03:55:00Z", since, profile);
    const rpc = fakeRpc();
    const r = await cli.runShadowCycle({ ...f, modesLoaded: shadowModes(["stock"]), edariAccess: VERIFIED, getRpc: rpc.getRpc, now: NOW, freezeAt: "2026-12-10" });
    assert.notEqual(r.status, "ok");
    assert.match(String(r.error), why);
    assert.ok(!rpc.calls.some(([n]) => n === "accounting_shadow_record_run"), "nothing recorded");
  }
  assert.throws(() => cli.parseArgs(["--ameen", "a", "--identity-map", "b", "--report", "c", "--snapshot", "d", "--freeze-at", "10/12/2026"]), /--freeze-at: yyyy-mm-dd/);
  assert.equal(cli.parseArgs(["--ameen", "a", "--identity-map", "b", "--report", "c", "--snapshot", "d", "--freeze-at", "2026-12-10"])["freeze-at"], "2026-12-10");
});
