import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const T = require("../workers/edari-test-receipt.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "edari-test-receipt-"));
const okDispatch = (calls = [], timing = { renderMs: 400, watchMs: 300 }) => async (artifact, meta) => {
  calls.push({ artifact, meta, body: fs.readFileSync(artifact, "utf8") });
  return { printer: "remote", requestId: `r${calls.length}`, confirmation: "spooler_completed", timing: { ...timing } };
};

test("the test receipt carries the test label and a valid cashier model, far from real invoice numbers", () => {
  const m = T.buildTestReceipt(3, { now: new Date("2026-12-12T23:00:00Z") });
  assert.equal(m.InvoiceNumber, T.BASE_NUMBER + 3);
  assert.ok(m.InvoiceNumber > 1000000 && m.InvoiceNumber <= 999999999);
  assert.equal(m.CustomerName, T.TEST_LABEL);
  assert.ok(m.Lines.length === 1 && m.Lines[0].Name.includes(T.TEST_LABEL));
  assert.ok(m.Description.includes(T.TEST_LABEL));
  assert.equal(m.BalanceFound, false);
  assert.equal(m.PreviousBalance, 0);
  assert.equal(m.CurrentBalance, 0);
  assert.ok(Number.isFinite(Number(m.NetTotal)));
});

test("preflight refuses without confirmation, with the real print flag open, a bad count/gap or a non-remote config", () => {
  const dir = tmp();
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ stateDir: dir, receipt: { dispatch: "remote", cashierRoot: "C:\\x" } }));
  const base = { config: cfgFile, stateDir: dir, count: 1, gapSeconds: 30, confirmed: true };
  assert.equal(T.preflight(base).stateDir, dir);
  const code = (o) => { try { T.preflight({ ...base, ...o }); return null; } catch (e) { return e.code; } };
  assert.equal(code({ confirmed: false }), "not_confirmed");
  assert.equal(code({ count: 0 }), "bad_count");
  assert.equal(code({ count: 12 }), "bad_count");
  assert.equal(code({ count: 1.5 }), "bad_count");
  assert.equal(code({ gapSeconds: 29 }), "bad_gap");
  assert.equal(code({ config: null }), "no_config");
  fs.writeFileSync(path.join(dir, "print-enabled.flag"), "");
  assert.equal(code({}), "real_print_open");
  fs.unlinkSync(path.join(dir, "print-enabled.flag"));
  const local = path.join(dir, "local.json");
  fs.writeFileSync(local, JSON.stringify({ stateDir: dir, receipt: { printerName: "XPRINTER" } }));
  assert.equal(code({ config: local }), "not_remote");
});

test("runTest sends one at a time, waits the gap after each confirmed sheet, and reports min/avg/max", async () => {
  const dir = tmp();
  const calls = [];
  const sleeps = [];
  let clock = 1000;
  let n = 0;
  const dispatch = async (artifact, meta) => {
    calls.push({ artifact, meta, exists: fs.existsSync(artifact) });
    n += 1;
    clock += n * 1000; // 1s, 2s, 3s
    return { requestId: `r${n}`, confirmation: "spooler_completed", timing: { renderMs: n * 100, sshRoundTripMs: n * 10 } };
  };
  const r = await T.runTest({ count: 3, gapSeconds: 30, dispatch, runId: "t1", now: () => clock, sleep: async (ms) => { sleeps.push(ms); }, outDir: dir });
  assert.equal(r.stopped, null);
  assert.deepEqual(sleeps, [30000, 30000]); // لا انتظار قبل الأولى
  assert.deepEqual(calls.map((c) => c.meta.key), ["edari-test-receipt|t1|1", "edari-test-receipt|t1|2", "edari-test-receipt|t1|3"]);
  assert.ok(calls.every((c) => c.exists && c.meta.attempt === 1));
  assert.deepEqual(r.summary.totalMs, { min: 1000, avg: 2000, max: 3000, n: 3 });
  assert.deepEqual(r.summary.stages.renderMs, { min: 100, avg: 200, max: 300, n: 3 });
  assert.equal(r.summary.printed, 3);
  assert.deepEqual(fs.readdirSync(dir), [], "temporary receipt files are removed");
});

test("the first failure or doubt stops everything with no retry", async () => {
  const dir = tmp();
  let calls = 0;
  const dispatch = async () => {
    calls += 1;
    if (calls === 2) { const e = new Error("remote receipt sent_unconfirmed"); e.inDoubt = true; e.reason = "sent_unconfirmed"; throw e; }
    return { requestId: "x", confirmation: "spooler_completed", timing: {} };
  };
  const r = await T.runTest({ count: 5, gapSeconds: 30, dispatch, runId: "t2", sleep: async () => {}, outDir: dir });
  assert.equal(calls, 2);
  assert.deepEqual(r.stopped, { at: 2, reason: "sent_unconfirmed", inDoubt: true });
  assert.equal(r.runs.length, 2);
  assert.equal(r.runs[1].ok, false);
  assert.equal(r.summary.printed, 1);
});

test("main forces the single-process path (no resident stream), writes only its own report, and never touches the ledger or print log", async () => {
  const dir = tmp();
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ stateDir: dir, receipt: { dispatch: "remote", cashierRoot: "C:\\remote", stream: true, timeoutSeconds: 60 } }));
  let seen = null;
  const calls = [];
  const report = await T.main(["--config", cfgFile, "--confirm-physical-test"], { dispatchFactory: (rcfg) => { seen = rcfg; return okDispatch(calls); }, log: () => {} });
  assert.equal(seen.stream, false);
  assert.equal(seen.cashierRoot, "C:\\remote");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].body.includes("فاتورة اختبار"));
  assert.ok(fs.existsSync(report.reportFile));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["config.json", "test-receipts"]);
  assert.ok(!fs.existsSync(path.join(dir, "print-log.json")) && !fs.existsSync(path.join(dir, "sync-state.json")));
  await assert.rejects(T.main(["--config", cfgFile], { dispatchFactory: () => okDispatch(), log: () => {} }), (e) => e.code === "not_confirmed");
});

test("the tool source has no route to Edari, Ameen, Supabase, the emitter ledger, snapshots or the print log", () => {
  const src = fs.readFileSync(new URL("../workers/edari-test-receipt.js", import.meta.url), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  for (const forbidden of ["supabase", "worker-gate", "rpc(", "createSnapshotTaker", "edari-snapshot", "print-log", "runCycle", "loadSnapshot", "odbc", "AmnDb"]) {
    assert.ok(!src.toLowerCase().includes(forbidden.toLowerCase()), `must not reference ${forbidden}`);
  }
});

test("--stream (M2) passes a stream factory, forces stream=true, reports the mode, and closes the channel", async () => {
  const dir = tmp();
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ stateDir: dir, receipt: { dispatch: "remote", cashierRoot: dir } }));
  let seen = null; let closed = 0;
  const factory = (rcfg, run, sf) => {
    seen = { rcfg, run, hasFactory: typeof sf === "function" };
    const d = async () => ({ requestId: "r1", confirmation: "spooler_completed", timing: { viaStream: true } });
    d.close = () => { closed += 1; };
    return d;
  };
  const r = await T.main(["--config", cfgFile, "--confirm-physical-test", "--stream", "--count", "1"], { dispatchFactory: factory, log: () => {} });
  assert.equal(seen.rcfg.stream, true);
  assert.equal(seen.run, undefined);
  assert.equal(seen.hasFactory, true);
  assert.equal(closed, 1);
  assert.equal(r.mode, "m2-stream");
  assert.equal(r.stopped, null);
});

test("runTest with requireStream stops after a sheet that fell back to the single path and summarizes first vs rest", async () => {
  const dir = tmp();
  let n = 0;
  const dispatch = async () => { n += 1; return { requestId: `r${n}`, confirmation: "spooler_completed", timing: { viaStream: n === 1 } }; };
  const rep = await T.runTest({ count: 3, gapSeconds: 30, dispatch, runId: "s1", requireStream: true, outDir: dir, sleep: async () => {} });
  assert.equal(rep.stopped.reason, "stream_not_used");
  assert.equal(rep.runs.length, 2);
  assert.equal(n, 2); // never a third sheet, never a retry

  let k = 0;
  const good = async () => { k += 1; return { requestId: `g${k}`, confirmation: "spooler_completed", timing: { viaStream: true } }; };
  let clock = 0;
  const rep2 = await T.runTest({ count: 3, gapSeconds: 30, dispatch: good, runId: "s2", requireStream: true, outDir: dir, sleep: async () => {}, now: () => (clock += 500) });
  assert.equal(rep2.stopped, null);
  assert.equal(rep2.summary.viaStream, 3);
  assert.equal(rep2.summary.first, 500);
  assert.equal(rep2.summary.rest.n, 2);
});

test("without --stream the dispatch is still forced to the single path (M3 only)", async () => {
  const dir = tmp();
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ stateDir: dir, receipt: { dispatch: "remote", stream: true, cashierRoot: dir } }));
  let cfgSeen = null; let factoryArg = "none";
  const factory = (rcfg, run, sf) => { cfgSeen = rcfg; factoryArg = sf; return async () => ({ requestId: "r", confirmation: "spooler_completed", timing: {} }); };
  const r = await T.main(["--config", cfgFile, "--confirm-physical-test", "--count", "1"], { dispatchFactory: factory, log: () => {} });
  assert.equal(cfgSeen.stream, false);
  assert.equal(factoryArg, undefined);
  assert.equal(r.mode, "m3-single");
});
