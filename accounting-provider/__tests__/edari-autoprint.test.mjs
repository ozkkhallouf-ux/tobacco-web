// عامل الطباعة الآلية للإداري: بيانات وهمية فقط، بلا طابعة وبلا شبكة وبلا قاعدة بيانات.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runCycle, main, FLAG_NAME, INCREMENTAL_QUERIES, FULL_QUERIES, BASELINE_QUERIES, createRemoteReceiptDispatch, classifyRemoteReceipt, receiptRequestId, snapshotPlan, createResidentRpc, serve, receiptPhases, timedRpc, acceptPreTaken, createSnapshotTaker, PRETAKEN_MAX_AGE_MS, staleSave, DEFAULT_MAX_SAVE_AGE_MINUTES, summary } = require("../workers/edari-autoprint.js");
const { renameWithRetry } = require("../workers/edari-sync-state.js");
const { assertReadOnlySelect } = require("../adapters/edari-odbc/sql-guard.js");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { renderDocuments } = require("../workers/edari-print-preview.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

// المرشّح من الجهاز (phase P) للاختبار وحده؛ ملف المستودع يبقى فارغاً.
const PRINT = {
  unitByOUnt: { 0: "unit1", 1: "unit1", 2: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 0: "USD", 2: "SYP" },
  amountsIn: "invoice", paidField: "none", extraField: "none",
  retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 }, displayCarton: true,
};
const MAPPING = { books: mappingFile.books, print: PRINT };
const CUTOVER = "2026-12-05T06:00:00Z";
const REF = {
  items_raw: [{ Seq: 10, Num: "0005", Name1: "صنف تجريبي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }],
  accounts_raw: [{ Seq: 700, Num: "1", Name1: "زبون وهمي", Acur: 0, Tot1: 100, Tot2: 0 }],
};
const head = (o) => ({ Seq: 1, Num: 101, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 20, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 10, OUnt: 0, OCurAvrg: 8, DtCreated: "2026-12-05T10:00:00+03:00", DtModified: null, Version: 1, ...o });

// خط أساس (مرور كامل) بفاتورة تاريخية واحدة، ثم لقطات تزايدية.
const baselineRaw = (heads = [head({ Seq: 1, Num: 1 })]) => ({
  lines_watermark: [{ MaxCreated: "2026-12-05T08:00:00+03:00", MaxModified: null }],
  invoice_heads_raw: heads,
  invoice_fingerprint: heads.map((h) => ({ BillSeq: h.Seq, NLines: 1, Amt: h.Total, Qty: 2, MaxVer: 1 })),
});
function incRaw(pairs, mark = "2026-12-05T10:05:00+03:00") {
  return {
    ...REF,
    lines_watermark: [{ MaxCreated: mark, MaxModified: null }],
    invoice_heads_changed: pairs.map(([h]) => h),
    invoice_lines_changed: pairs.flatMap(([, ls]) => ls),
  };
}
const sale = (seq, o = {}, l = {}) => [head({ Seq: seq, Num: 100 + seq, ...o }), [line({ Seq: seq * 10, BillSeq: seq, Book: o.Book ?? 1, ...l })]];

const ACCESS = { read: { verified: true, method: "test-only", evidence: "fixture" } };
function modes({ printAuto = "edari" } = {}) {
  const m = modesLib.defaultModes();
  const ed = { primary: "edari", shadow: null, cutoverAt: CUTOVER, approvedBy: "o", approvedAt: "2026-12-04T00:00:00Z" };
  if (printAuto === "edari") {
    m.domains.invoices = ed;
    m.domains.print_auto = ed;
    for (const d of ["print_manual", "reprint", "archive"]) m.domains[d] = { primary: "off", shadow: null };
  }
  return { state: "ok", modes: modesLib.validateModes(m, ACCESS) };
}

// دفتر مُصدِرات في الذاكرة بنفس قواعد الهجرة: claim ← begin_effect ← finish، وأوضاع Supabase منفصلة عن الملف المحلي.
// المفتاح المحاسبي (emitter, doc_type, doc_key) فريد كما في الهجرة: مستند آخر من المزوّد نفسه بالمفتاح نفسه ⇒ doc_key_conflict.
function memLedger({ supabasePrintAuto = "edari" } = {}) {
  const rows = new Map();
  const calls = [];
  const claims = [];
  const rpc = async (name, a) => {
    calls.push(name);
    const k = `${a.p_emitter}|${a.p_provider}|${a.p_doc_type}|${a.p_doc_id}`;
    if (name === "accounting_emitter_claim") {
      claims.push({ docId: a.p_doc_id, docKey: a.p_doc_key });
      if (supabasePrintAuto !== a.p_provider) return { emit: false, reason: "suppress_inactive_provider" };
      if (a.p_migrated !== false) return { emit: false, reason: "suppress_migrated" };
      const r = rows.get(k);
      if (r) return { emit: false, reason: r.confirmed ? "already_emitted" : r.started ? "in_doubt" : "in_progress" };
      const keyOwner = [...rows.values()].find((x) => x.emitter === a.p_emitter && x.docType === a.p_doc_type && x.docKey === a.p_doc_key);
      if (keyOwner) return { emit: false, reason: keyOwner.provider === a.p_provider ? "doc_key_conflict" : "already_emitted_other_provider" };
      rows.set(k, { token: a.p_token, started: false, confirmed: false, emitter: a.p_emitter, provider: a.p_provider, docType: a.p_doc_type, docId: a.p_doc_id, docKey: a.p_doc_key });
      return { emit: true, reason: "claimed" };
    }
    if (name === "accounting_emitter_begin_effect") { const r = rows.get(k); r.started = true; return { go: true, reason: "effect_started" }; }
    if (name === "accounting_emitter_finish") {
      const r = rows.get(k);
      if (a.p_success) { r.confirmed = true; return "confirmed"; }
      rows.delete(k);
      return "released";
    }
    throw new Error(`unexpected rpc ${name}`);
  };
  return { rpc, rows, calls, claims };
}

// fixtures are saved at 07:00Z, the print window opened at 06:30Z and the clock reads 07:10Z; the stale-save guard
// (default 5 min after the save completes) has its own tests below, so the older tests run with a 60-minute limit
// to keep testing what they were written for.
function harness({ flag = true, print = true, ledgerMode = "enforce", modesLoaded = modes(), ledger = memLedger(), snaps = [], failTimes = 0, fallback = null, maxSaveAgeMinutes = 60, windowStart = "2026-12-05T06:30:00.000Z" } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-"));
  if (flag) fs.writeFileSync(path.join(stateDir, FLAG_NAME), "");
  const printed = [];
  let fails = failTimes;
  const queue = [...snaps];
  const snapshotCalls = [];
  const deps = {
    mapping: MAPPING, modesLoaded, edariAccess: ACCESS, stateDir, printRequested: print, ledgerMode, rpc: ledger.rpc,
    retailSypRateFallback: fallback,
    takeSnapshot: async (req) => { snapshotCalls.push(req); const raw = queue.shift(); assert.ok(raw, "unexpected snapshot"); return { raw, ref: { ...REF, ...raw } }; },
    dispatch: {
      a4: async (artifact) => { if (fails-- > 0) throw new Error("printer offline"); printed.push(["a4", path.basename(artifact)]); return { job: printed.length }; },
      receipt: async (artifact) => { if (fails-- > 0) throw new Error("printer offline"); printed.push(["receipt", path.basename(artifact)]); return { job: printed.length }; },
    },
    now: () => new Date("2026-12-05T07:10:00Z"),
    maxSaveAgeMinutes, windowStart,
  };
  return { deps, stateDir, printed, ledger, snapshotCalls, push: (...r) => queue.push(...r), cycle: () => runCycle(deps) };
}

test("autoprint: an unproven print mapping ⇒ PRINT_UNMAPPED before any snapshot or lock", async () => {
  const unproven = { ...mappingFile, print: { ...mappingFile.print, currencyByCurr: null, paidField: null } };
  const h = harness({ snaps: [] });
  const r = await runCycle({ ...h.deps, mapping: unproven });
  assert.equal(r.status, "refused_print_unmapped");
  assert.ok(r.missing.includes("currencyByCurr"));
  assert.equal(h.snapshotCalls.length, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-main-"));
  const mapDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-map-"));
  const mapFile = path.join(mapDir, "mapping.json");
  fs.writeFileSync(mapFile, JSON.stringify(unproven));
  const m = await main(["--state-dir", dir, "--mapping", mapFile]);
  assert.equal(m.status, "refused_print_unmapped");
  assert.deepEqual(fs.readdirSync(dir), [], "no lock, no state, no files while unmapped");
});

test("autoprint: an installed config with a retail SYP fallback is refused before mapping, lock or snapshot (owner decision)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-fb-"));
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ retailSypRateFallback: { source: "file", path: "x.json" } }));
  const state = path.join(dir, "state");
  const m = await main(["--config", cfgFile, "--state-dir", state]);
  assert.equal(m.status, "refused_retail_syp_fallback_forbidden");
  assert.equal(fs.existsSync(state), false, "no state dir, no lock");
});

test("autoprint: print_auto primary = ameen (repository default) ⇒ idle without any Edari snapshot", async () => {
  const h = harness({ modesLoaded: { state: "ok", modes: modesLib.validateModes(modesLib.defaultModes(), ACCESS) } });
  assert.equal((await h.cycle()).status, "idle");
  const missing = harness({ modesLoaded: { state: "missing", modes: null } });
  assert.equal((await missing.cycle()).status, "idle");
  assert.equal(h.snapshotCalls.length + missing.snapshotCalls.length, 0);
});

test("autoprint: history never prints — baseline, migrated and pre-cutover invoices are suppressed", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  const b = await h.cycle();
  assert.equal(b.status, "baseline");
  assert.equal(b.historical, 1);
  assert.deepEqual(h.snapshotCalls[0], { baseline: true, cursor: null, fullPass: true });
  h.push(incRaw([
    sale(2, { remarks: "أمين مبيعات 518" }),
    sale(3, {}, { DtCreated: "2026-12-05T08:30:00+03:00" }), // 05:30Z قبل التحويل 06:00Z
  ]));
  const r = await h.cycle();
  assert.equal(r.status, "ok");
  assert.equal(r.added, 2);
  assert.deepEqual(r.suppressed, { suppress_migrated: 1, suppress_before_cutover: 1 });
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.ledger.calls, [], "suppressed history never reaches the ledger");
});

test("autoprint: a new wholesale invoice prints once on A4; the next cycles never print it again", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  const snap = incRaw([sale(2)]);
  h.push(snap);
  const r = await h.cycle();
  assert.equal(r.printMode, "print");
  assert.deepEqual(r.printed.map((p) => [p.number, p.target]), [["102", "a4"]]);
  assert.deepEqual(h.printed, [["a4", "wholesale-102-2.html"]]);
  assert.deepEqual(h.ledger.calls, ["accounting_emitter_claim", "accounting_emitter_begin_effect", "accounting_emitter_finish"]);
  assert.equal([...h.ledger.rows.values()][0].confirmed, true);
  h.push(snap, incRaw([sale(2)], "2026-12-05T10:06:00+03:00"));
  await h.cycle();
  await h.cycle();
  assert.equal(h.printed.length, 1);
});

test("autoprint: an unposted invoice never prints; it waits and prints once after posting, read from its first cursor", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  const [uh, ul] = sale(2, { UnPosted: true });
  h.push(incRaw([[uh, ul]]));
  const r1 = await h.cycle();
  assert.equal(r1.skipped.awaiting_post, 1);
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.ledger.calls, [], "unposted never reaches the ledger");
  const cursorAtFirstSight = h.snapshotCalls[1].cursor;
  // دورة لا تحمل الفاتورة: ما زالت تنتظر، والقراءة تبدأ من مؤشر أول ظهورها.
  h.push(incRaw([], "2026-12-05T10:20:00+03:00"));
  await h.cycle();
  assert.equal(h.snapshotCalls[2].cursor, cursorAtFirstSight);
  assert.deepEqual(h.printed, []);
  // الترحيل يغيّر البصمة ⇒ «changed» ⇒ تُطبع مرة واحدة.
  const [ph, pl] = sale(2, { UnPosted: false });
  h.push(incRaw([[ph, pl]], "2026-12-05T10:25:00+03:00"));
  const r3 = await h.cycle();
  assert.deepEqual(r3.printed.map((p) => p.number), ["102"]);
  h.push(incRaw([[ph, pl]], "2026-12-05T10:30:00+03:00"));
  await h.cycle();
  assert.equal(h.printed.length, 1);
  const log = JSON.parse(fs.readFileSync(path.join(h.stateDir, "print-log.json"), "utf8"));
  assert.deepEqual(log.awaitingPost, {});
});

test("autoprint: an unposted invoice deleted or left unposted too long is dropped, never printed", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  const [uh, ul] = sale(2, { UnPosted: true });
  h.push(incRaw([[uh, ul]]));
  await h.cycle();
  const logFile = path.join(h.stateDir, "print-log.json");
  const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
  log.awaitingPost[Object.keys(log.awaitingPost)[0]].firstSeenAt = "2026-11-30T00:00:00Z";
  fs.writeFileSync(logFile, JSON.stringify(log));
  h.push(incRaw([], "2026-12-05T10:20:00+03:00"));
  const r = await h.cycle();
  assert.deepEqual(r.abandoned.map((a) => a.reason), ["unposted_too_long_manual_print_needed"]);
  assert.deepEqual(h.printed, []);
  // حذف قبل الترحيل (مرور كامل بلا الفاتورة).
  const d = harness({ snaps: [baselineRaw()] });
  await d.cycle();
  d.push(incRaw([[uh, ul]]));
  await d.cycle();
  const fullWithout = { ...REF, ...baselineRaw(), invoice_lines_changed: [] };
  d.deps.fullPassMinutes = 0;
  d.push(fullWithout);
  const rd = await d.cycle();
  assert.equal(rd.skipped.deleted_while_unposted, 1);
  assert.deepEqual(d.printed, []);
});

test("autoprint: a crash during dispatch or before the sync state is saved never prints twice", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  const syncFile = path.join(h.stateDir, "sync-state.json");
  const before = fs.readFileSync(syncFile, "utf8");
  h.push(incRaw([sale(2)]));
  await h.cycle();
  assert.equal(h.printed.length, 1);
  // (أ) الانقطاع بعد سجل «printed» وقبل حفظ حالة المزامنة: الفاتورة تعود «مضافة»، والسجل يمنعها.
  fs.writeFileSync(syncFile, before);
  h.push(incRaw([sale(2)]));
  const again = await h.cycle();
  assert.equal(again.duplicate, 1);
  assert.equal(h.printed.length, 1);
  // (ب) الانقطاع بين «dispatching» و«printed» (الورق ربما خرج): in_doubt، لا إعادة، والدفتر يقول in_doubt أيضاً.
  const logFile = path.join(h.stateDir, "print-log.json");
  const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
  log.entries["edari:2"].state = "dispatching";
  fs.writeFileSync(logFile, JSON.stringify(log));
  fs.writeFileSync(syncFile, before);
  for (const r of h.ledger.rows.values()) r.confirmed = false;
  h.push(incRaw([sale(2)]));
  const crashed = await h.cycle();
  assert.deepEqual(crashed.inDoubt.map((x) => x.key), ["edari:2"]);
  assert.equal(h.printed.length, 1);
  // حتى لو ضاع سجل الطباعة المحلي كلياً، الدفتر (enforce) يرفض: in_doubt لا ورق.
  fs.rmSync(logFile);
  fs.writeFileSync(syncFile, before);
  h.push(incRaw([sale(2)]));
  const noLog = await h.cycle();
  assert.equal(h.printed.length, 1);
  assert.deepEqual(noLog.inDoubt.map((x) => x.key), ["edari:2"]);
});

// مرور كامل بالفواتير المعطاة (بصماتها تطابق sale() التزايدية ما لم تُعدَّل).
const fullRaw = (heads) => ({ ...REF, ...baselineRaw(heads), invoice_lines_changed: [] });
const H1 = head({ Seq: 1, Num: 1 });
const H2 = head({ Seq: 2, Num: 102 });

test("autoprint: a failed dispatch is released in the ledger and retried once, only after a full pass shows the invoice unchanged", async () => {
  const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r1 = await h.cycle();
  assert.equal(r1.failed.length, 1);
  assert.equal(h.ledger.rows.size, 0, "failed effect released");
  h.push(fullRaw([H1, H2]));
  const r2 = await h.cycle();
  assert.equal(h.snapshotCalls.at(-1).fullPass, true, "a pending retry forces a full pass (the only one that sees deletions)");
  assert.equal(r2.retried, 1);
  assert.equal(h.printed.length, 1);
  assert.deepEqual(r2.printed.map((p) => p.key), ["edari:2"]);
  h.push(incRaw([], "2026-12-05T10:07:00+03:00"));
  await h.cycle();
  assert.equal(h.printed.length, 1);
});

test("autoprint retry (Codex c2b227de): an invoice deleted after a failed print is never printed from the old file", async () => {
  const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  assert.equal((await h.cycle()).failed.length, 1);
  h.push(fullRaw([H1]));
  const r = await h.cycle();
  assert.deepEqual(h.printed, []);
  assert.deepEqual(r.printed, []);
  assert.equal(r.retried, 0);
  assert.deepEqual(r.deleted, [{ docId: "2", action: "logged_only" }]);
  assert.deepEqual(r.abandoned.map((a) => [a.key, a.reason]), [["edari:2", "deleted_before_retry"]]);
  assert.equal(h.ledger.rows.size, 0, "no claim for a deleted invoice");
  // ولا محاولة لاحقة.
  h.push(fullRaw([H1]));
  const later = await h.cycle();
  assert.equal(later.retried, 0);
  assert.deepEqual(h.printed, []);
});

test("autoprint retry: an invoice changed (or unposted) after a failed print goes to manual printing, never the stale file", async () => {
  for (const changed of [{ Total: 99 }, { UnPosted: true }]) {
    const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
    await h.cycle();
    h.push(incRaw([sale(2)]));
    assert.equal((await h.cycle()).failed.length, 1);
    h.push(fullRaw([H1, head({ Seq: 2, Num: 102, ...changed })]));
    const r = await h.cycle();
    assert.deepEqual(h.printed, [], JSON.stringify(changed));
    assert.equal(r.retried, 0);
    assert.deepEqual(r.changed, [{ docId: "2", action: "manual_reprint_only" }]);
    assert.deepEqual(r.abandoned.map((a) => a.reason), ["changed_before_retry_manual_print_needed"]);
  }
});

test("autoprint retry: an incremental snapshot cannot prove the invoice still exists ⇒ no retry, no attempt spent", async () => {
  const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  await h.cycle();
  h.push(incRaw([], "2026-12-05T10:06:00+03:00"));
  const r = await h.cycle();
  assert.equal(r.retried, 0);
  assert.equal(r.skipped.retry_waits_full_pass, 1);
  assert.deepEqual(h.printed, []);
  h.push(fullRaw([H1, H2]));
  const r2 = await h.cycle();
  assert.equal(r2.retried, 1);
  assert.equal(h.printed.length, 1);
});

test("autoprint: changed invoices never auto-print; deleted ones are only logged", async () => {
  const h = harness({ snaps: [baselineRaw([head({ Seq: 1, Num: 1 }), head({ Seq: 5, Num: 5 })])] });
  await h.cycle();
  const full = { ...REF, ...baselineRaw([head({ Seq: 1, Num: 1, Total: 99 })]), invoice_lines_changed: [line({ BillSeq: 1, Price: 49.5 })] };
  h.push(full);
  const r = await h.cycle();
  assert.deepEqual(r.changed, [{ docId: "1", action: "manual_reprint_only" }]);
  assert.deepEqual(r.deleted, [{ docId: "5", action: "logged_only" }]);
  assert.equal(r.added, 0);
  assert.deepEqual(h.printed, []);
});

test("autoprint: flag absent, no --print, or ledger not enforced ⇒ dry run: rendered files only, no ledger, no printer", async () => {
  for (const opts of [{ flag: false }, { print: false }, { ledgerMode: "off" }]) {
    const h = harness({ ...opts, snaps: [baselineRaw()] });
    await h.cycle();
    h.push(incRaw([sale(2), sale(3, { Book: 0, remarks: "ل.س. سعر 15000" })]));
    const r = await h.cycle();
    assert.equal(r.printMode, "dry_run");
    assert.equal(r.dryRun.length, 2);
    for (const d of r.dryRun) assert.ok(fs.existsSync(d.artifact));
    assert.deepEqual(r.dryRun.map((d) => d.target), ["a4", "receipt"]);
    assert.deepEqual(h.printed, []);
    assert.deepEqual(h.ledger.calls, []);
  }
});

test("autoprint: Supabase modes not on Edari ⇒ the ledger refuses and nothing prints", async () => {
  const h = harness({ snaps: [baselineRaw()], ledger: memLedger({ supabasePrintAuto: "ameen" }) });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r = await h.cycle();
  assert.deepEqual(r.skipped, { suppress_inactive_provider: 1 });
  assert.deepEqual(h.printed, []);
});

test("autoprint: retail prints on 80mm; migrated retail without a rate is suppressed, new retail without a rate refused, bonus refused", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  h.push(incRaw([
    sale(2, { Book: 0, remarks: "ل.س. سعر 15000" }),
    sale(3, { Book: 0, remarks: "أمين مبيعات مركز 77" }),
    sale(4, { Book: 0, remarks: "" }),
    sale(6, {}, { OBonus: 1 }),
  ]));
  const r = await h.cycle();
  assert.deepEqual(h.printed, [["receipt", "retail-102-2.json"]]);
  assert.deepEqual(r.suppressed, { suppress_migrated: 1 });
  assert.deepEqual(r.refused, { RETAIL_SYP_RATE_MISSING: 1, BONUS_UNSUPPORTED: 1 });
  const receipt = JSON.parse(fs.readFileSync(path.join(h.stateDir, "out", "2026-12-05", "receipt", "retail-102-2.json"), "utf8"));
  assert.equal(receipt.CurrencyIso, "SYP");
  assert.equal(receipt.NetTotal, 300000);
  // لقطة بلا دفتر ⇒ رصيد الزبون الفعلي غير مثبت: لا رقم، وعبارة صريحة على الإيصال وتنبيه للمالك (طلب عمر 2026-12-15).
  assert.equal(receipt.BalanceFound, false);
  assert.equal(receipt.Description, "تعذّر التحقق من الرصيد");
  assert.equal(r.balanceUnverified.length, 1);
  assert.equal(r.balanceUnverified[0].reason, "balance_unproven_no_ledger");
  const queued = fs.readFileSync(path.join(h.stateDir, "balance-alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(queued.map((a) => [a.number, a.partySeq, a.reason]), [["102", "700", "balance_unproven_no_ledger"]]);
});

test("print source: migrated retail without a rate is suppressed (not refused); a new one stays refused", () => {
  const snap = (remarks) => incRaw([sale(2, { Book: 0, remarks })]);
  const m = buildCanonicalInvoices(snap("أمين مبيعات مركز 518"), REF, MAPPING);
  assert.deepEqual(m.refused, []);
  assert.deepEqual(m.suppressed.map((s) => [s.reason, s.code, s.ameenRef]), [["suppress_migrated", "RETAIL_SYP_RATE_MISSING", "ameen:main:مبيعات مركز:518"]]);
  const n = buildCanonicalInvoices(snap(""), REF, MAPPING);
  assert.deepEqual(n.suppressed, []);
  assert.equal(n.refused[0].code, "RETAIL_SYP_RATE_MISSING");
  assert.match(n.refused[0].reason, /SYP rate/);
});

// سعر الليرة الموثّق (File17n) بتاريخ الفاتورة حين يغيب السعر من البيان (طلب عمر 2026-12-12، تنسيق مع #518).
const RATES = [
  { Seq: 1, Curr: "2", Date: null, Equal: 1 / 15500 },
  { Seq: 2, Curr: "2", Date: "2026-12-12T00:00:00+03:00", Equal: 1 / 15675 },
  { Seq: 3, Curr: "1", Date: null, Equal: 0.5 },
];
const withRates = (rows) => ({ ...REF, currency_rates: rows });
const usdRetail = (date, remarks = "") => incRaw([sale(2, { Book: 0, Date: date, remarks })]);

test("print source: retail USD without a remark rate takes the File17n SYP rate effective on the invoice date", () => {
  const a = buildCanonicalInvoices(usdRetail("2026-12-05T00:00:00+03:00"), withRates(RATES), MAPPING);
  assert.deepEqual(a.refused, []);
  assert.equal(a.printable[0].canonical.currency, "SYP");
  assert.ok(Math.abs(a.printable[0].canonical.rate - 15500) < 1e-6);
  assert.equal(a.printable[0].sypRate.source, "file17n");
  const b = buildCanonicalInvoices(usdRetail("2026-12-13T09:00:00+03:00"), withRates(RATES), MAPPING);
  assert.ok(Math.abs(b.printable[0].canonical.rate - 15675) < 1e-6);
  assert.equal(b.printable[0].sypRate.effectiveFrom, "2026-12-12");
  const c = buildCanonicalInvoices(usdRetail("2026-12-11T23:00:00+03:00"), withRates(RATES), MAPPING);
  assert.ok(Math.abs(c.printable[0].canonical.rate - 15500) < 1e-6, "the day before the change keeps the old rate");
});

test("print source: a day on which the rate changed is never decided from File17n (the table has no time of day)", () => {
  // 12/12 الحقيقي: فاتورتا الليرة 13813/13814 على 15,500 والباقي على 15,675 والجدول يحمل صفاً مؤرَّخاً 12/12 بلا وقت.
  for (const hour of ["06:00", "09:00", "20:00"]) {
    const r = buildCanonicalInvoices(usdRetail(`2026-12-12T${hour}:00+03:00`), withRates(RATES), MAPPING);
    assert.deepEqual(r.printable, [], hour);
    assert.equal(r.refused[0].code, "RETAIL_SYP_RATE_MISSING");
  }
  // نفس اليوم والصف الوحيد المؤرَّخ به (لا صف أساسي) ⇒ محجوبة أيضاً
  const only = buildCanonicalInvoices(usdRetail("2026-12-12T09:00:00+03:00"), withRates([RATES[1], RATES[2]]), MAPPING);
  assert.deepEqual(only.printable, []);
  // سعر البيان يبقى أسبق ويطبع في يوم التغيير
  const remark = buildCanonicalInvoices(usdRetail("2026-12-12T09:00:00+03:00", "ل.س. سعر 15500"), withRates(RATES), MAPPING);
  assert.equal(remark.refused.length, 0);
  assert.ok(Math.abs(remark.printable[0].canonical.rate - 15500) < 1e-6);
});

test("print source: File17n rate is never guessed - ambiguous, missing, odd date or out-of-range stays refused", () => {
  const refusedWith = (rows, date = "2026-12-12T00:00:00+03:00") => {
    const r = buildCanonicalInvoices(usdRetail(date), withRates(rows), MAPPING);
    assert.deepEqual(r.printable, []);
    assert.equal(r.refused[0].code, "RETAIL_SYP_RATE_MISSING");
  };
  refusedWith([...RATES, { Seq: 4, Curr: "2", Date: "2026-12-12T00:00:00+03:00", Equal: 1 / 16000 }]); // صفّان بنفس أحدث تاريخ
  refusedWith([{ Seq: 3, Curr: "1", Date: null, Equal: 0.5 }]); // لا صف ليرة
  refusedWith([{ Seq: 1, Curr: "2", Date: "2026-12-13T00:00:00+03:00", Equal: 1 / 15675 }]); // أول سعر بعد تاريخ الفاتورة
  refusedWith([{ Seq: 1, Curr: "2", Date: "غير مفهوم", Equal: 1 / 15500 }]);
  refusedWith([{ Seq: 1, Curr: "2", Date: null, Equal: 1 / 100 }]); // 100 خارج 5,000–50,000
  refusedWith([{ Seq: 1, Curr: "2", Date: null, Equal: 0 }]);
  const none = buildCanonicalInvoices(usdRetail("2026-12-05T00:00:00+03:00"), REF, MAPPING); // لقطة بلا currency_rates
  assert.equal(none.refused[0].code, "RETAIL_SYP_RATE_MISSING");
});

test("print source: a rate written in the remarks wins; a bad remark rate is not silently replaced by File17n", () => {
  const ok = buildCanonicalInvoices(usdRetail("2026-12-05T00:00:00+03:00", "ل.س. سعر 15000"), withRates(RATES), MAPPING);
  assert.equal(ok.printable[0].sypRate.source, "remarks");
  assert.ok(Math.abs(ok.printable[0].canonical.rate - 15000) < 1e-6);
  const bad = buildCanonicalInvoices(usdRetail("2026-12-05T00:00:00+03:00", "ل.س. سعر 99"), withRates(RATES), MAPPING);
  assert.deepEqual(bad.printable, []);
  assert.equal(bad.refused[0].code, "RETAIL_SYP_RATE_MISSING");
});

test("print source: migrated-from-Ameen retail without a rate stays suppressed even when File17n has a rate", () => {
  const m = buildCanonicalInvoices(usdRetail("2026-12-05T00:00:00+03:00", "أمين مبيعات مركز 518"), withRates(RATES), MAPPING);
  assert.deepEqual(m.printable, []);
  assert.equal(m.suppressed.length, 1);
});

test("print source: a retail invoice entered in Edari's SYP currency prints in SYP from its head, no remark needed", () => {
  // Equa = دولار لكل ليرة (الفاتورة 7206 الحقيقية: 1/15,500)، والسعر الموحّد مقلوبها.
  const syp = buildCanonicalInvoices(incRaw([sale(2, { Book: 0, curr: 2, Equa: 1 / 15000, Total: 300000, remarks: "" }, { Price: 150000 })]), REF, MAPPING);
  assert.deepEqual(syp.refused, []);
  const c = syp.printable[0].canonical;
  assert.equal(c.currency, "SYP");
  assert.ok(Math.abs(c.rate - 15000) < 1e-6);
  assert.equal(c.total, 300000);
  assert.equal(syp.printable[0].sypRate, undefined, "no remark rule for a SYP-currency invoice");
  // amounts follow amountsIn: base ⇒ the same head converts with Equa
  const base = buildCanonicalInvoices(incRaw([sale(2, { Book: 0, curr: 2, Equa: 0.0001, Total: 30, remarks: "" }, { Price: 15 })]), REF, { ...MAPPING, print: { ...PRINT, amountsIn: "base" } });
  assert.equal(base.printable[0].canonical.total, 300000);
});

test("print source: the optional fallback rate file is off by default, used only for a new USD retail invoice, and noted on the receipt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-rate-"));
  const file = path.join(dir, "road-invoice-rate.json");
  fs.writeFileSync(file, "﻿" + JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 14000, setAt: "2026-12-05T05:00:00Z" }));
  const snap = incRaw([sale(2, { Book: 0, remarks: "" })]);
  assert.equal(buildCanonicalInvoices(snap, REF, MAPPING).refused.length, 1, "off unless configured");
  const fb = { source: "file", path: file };
  const built = buildCanonicalInvoices(snap, REF, MAPPING, { retailSypRateFallback: fb });
  assert.deepEqual(built.refused, []);
  const item = built.printable[0];
  assert.equal(item.canonical.total, 280000);
  assert.equal(item.sypRate.source, "fallback");
  const itemName = () => "صنف تجريبي";
  assert.match(renderDocuments(item, { itemName }).receipt.Description, /14000 من الملف الاحتياطي/);
  // the remark stays primary, and a migrated invoice never uses the fallback
  assert.equal(buildCanonicalInvoices(incRaw([sale(2, { Book: 0, remarks: "ل.س. سعر 16000" })]), REF, MAPPING, { retailSypRateFallback: fb }).printable[0].sypRate.source, "remarks");
  assert.equal(buildCanonicalInvoices(incRaw([sale(2, { Book: 0, remarks: "أمين مبيعات مركز 5" })]), REF, MAPPING, { retailSypRateFallback: fb }).suppressed.length, 1);
  // a bad or out-of-range file is no fallback: refused as before, wholesale untouched
  fs.writeFileSync(file, JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 99 }));
  const bad = buildCanonicalInvoices(incRaw([sale(2, { Book: 0, remarks: "" }), sale(3)]), REF, MAPPING, { retailSypRateFallback: fb });
  assert.match(bad.refused[0].reason, /fallback invalid/);
  assert.equal(bad.printable.length, 1);
  // through the worker: the fallback-rated receipt prints with its note
  fs.writeFileSync(file, JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 14000 }));
  const h = harness({ snaps: [baselineRaw()], fallback: fb });
  await h.cycle();
  h.push(snap);
  const r = await h.cycle();
  assert.equal(r.printed.length, 1);
});

test("autoprint: snapshot query sets — baseline is a full pass without lines; cycles read lines, items and accounts", () => {
  assert.ok(BASELINE_QUERIES.includes("invoice_heads_raw") && !BASELINE_QUERIES.includes("invoice_lines_changed"));
  for (const q of [INCREMENTAL_QUERIES, FULL_QUERIES]) for (const n of ["invoice_lines_changed", "items_raw", "accounts_raw", "lines_watermark"]) assert.ok(q.includes(n), n);
  assert.ok(FULL_QUERIES.includes("invoice_heads_raw") && !INCREMENTAL_QUERIES.includes("invoice_heads_raw"));
});

test("autoprint: launchers and print helper never print by themselves and stay PS 5.1 friendly", () => {
  const root = new URL("../../", import.meta.url);
  const read = (p) => fs.readFileSync(new URL(p, root), "utf8");
  const run = read("tools/edari-read/run-edari-autoprint.ps1");
  assert.match(run, /\$doPrint = \[bool\]\(\$Print -and \(Test-Path -LiteralPath \$flag -PathType Leaf\)\)/);
  assert.match(run, /if \(\$WhatIf\)/);
  // PS 5.1: worker stderr (emitter-ledger diagnostics) must not end the launcher; identity cleared in finally.
  assert.match(run, /try \{\s*\$ErrorActionPreference = 'Continue'[\s\S]{0,200}& \$NodeExe @nodeArgs 2>&1/);
  assert.match(run, /\} finally \{\s*\$ErrorActionPreference = 'Stop'\s*foreach \(\$k in \$allowed\) \{ \[Environment\]::SetEnvironmentVariable\(\$k, \$null, 'Process'\) \}/);
  assert.match(run, /-not \(\$_ -is \[System\.Management\.Automation\.ErrorRecord\]\)/);
  // حلقة سريعة (قرار المالك 11:06Z): العلم يُقرأ داخل كل دورة، والفشل ينهي الحلقة بالرمز نفسه، والافتراضي دورة واحدة.
  assert.match(run, /function Invoke-AutoPrintCycle \{\s*param\(\[string\]\$SnapshotDir = '', \[string\]\$DetectedAt = '', \[switch\]\$NewInvoice\)\s*\$doPrint = \[bool\]/);
  assert.match(run, /\[ValidateRange\(0, 60\)\]\[int\]\$LoopSeconds = 0/);
  assert.match(run, /if \(\$LoopSeconds -le 0 -or \$code -ne 0\) \{ break \}/);
  assert.match(read("tools/register-edari-autoprint-task.ps1"), /-LoopSeconds \$LoopSeconds -LoopBudgetSeconds 50/);
  const rec = read("tools/edari-read/print-edari-receipt.ps1");
  assert.match(rec, /Send-OzkReceiptToPrinter -Receipt \$receipt -LogoPath \$logoPath -PrinterName \$PrinterName -ConfirmPhysicalPrint/);
  assert.match(rec, /if \(-not \$ConfirmPhysicalPrint\)/);
  assert.match(read("tools/register-edari-autoprint-task.ps1"), /if \(\$WhatIf\) \{[\s\S]{0,200}exit 0/);
  for (const f of ["tools/edari-read/run-edari-autoprint.ps1", "tools/edari-read/print-edari-receipt.ps1", "tools/register-edari-autoprint-task.ps1"]) {
    const t = read(f);
    assert.ok(/^[\x00-\x7F]*$/.test(t), `${f}: ASCII only`);
    assert.doesNotMatch(t, /function\s+Git\b/i);
  }
  const gate = JSON.parse(read("tools/deploy-gate/gate-config.example.json"));
  assert.ok(gate.pauseTasks.includes("TOBACCO Edari AutoPrint"));
  for (const w of ["tools/edari-read/run-edari-autoprint.ps1", "tools/edari-read/print-edari-receipt.ps1", "accounting-provider/workers/edari-autoprint.js"]) assert.ok(gate.writerScripts.includes(w), w);
});

// ---- رصيد الفاتورة عند سندها من دفتر الإداري (مراجعة Codex على f135f85f) ----
const led = (o) => ({ Seq: 1, Num: 1, Date: "2026-12-05T00:00:00+03:00", Acc: 700, Two: 4100, Dept: true, Am: 20, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 1, BillNum: 101, UnPosted: false, DtCreated: "2026-12-05T10:00:00+03:00", ...o });
const twoSales = () => incRaw([sale(1), sale(2)]);
const withLedger = (rows, tot1 = 120) => ({ ...REF, accounts_raw: [{ ...REF.accounts_raw[0], Tot1: tot1 }], ledger_raw: rows });
const MAP_LEDGER = { ...MAPPING, ledgerIncludesUnposted: true };
const balances = (snap, ref) => {
  const built = buildCanonicalInvoices(snap, ref, MAP_LEDGER);
  return built.printable.map((x) => { const r = renderDocuments(x, { itemName: () => "صنف", requireProof: true }).receipt; return [x.canonical.number, r.BalanceFound, r.PreviousBalance, r.CurrentBalance]; });
};

test("autoprint balance: two invoices for one account between cycles ⇒ each at its own entry (80→100, 100→120), not the card balance now", () => {
  const ref = withLedger([led({ Seq: 1, BillSeq: 1 }), led({ Seq: 2, BillSeq: 2, BillNum: 102 })]);
  assert.deepEqual(balances(twoSales(), ref), [["101", true, 80, 100], ["102", true, 100, 120]]);
  // دفعة بعد الفاتورة الثانية لا تغيّر رصيدي الفاتورتين.
  const paid = withLedger([led({ Seq: 1, BillSeq: 1 }), led({ Seq: 2, BillSeq: 2, BillNum: 102 }), led({ Seq: 3, Dept: false, Am: 30, BillKind: 0, BillSeq: null, BillNum: null })], 90);
  assert.deepEqual(balances(twoSales(), paid), [["101", true, 80, 100], ["102", true, 100, 120]]);
});

test("autoprint balance: unproven ⇒ BalanceFound false (no ledger, invoice not in ledger, effect mismatch, undated line); preview keeps the old path", () => {
  const snap = incRaw([sale(1)]);
  for (const [why, ref] of [
    ["no ledger in snapshot", { ...REF }],
    ["invoice not in ledger", withLedger([led({ Seq: 5, BillSeq: 9 })])],
    ["effect mismatch", withLedger([led({ Seq: 1, BillSeq: 1, Am: 25 })])],
    ["undated line", withLedger([led({ Seq: 1, BillSeq: 1 }), led({ Seq: 2, Date: "1899-12-30T00:00:00", BillKind: 0, BillSeq: null })])],
  ]) {
    const [row] = balances(snap, ref);
    assert.deepEqual(row.slice(1), [false, 0, 0], why);
  }
  const item = buildCanonicalInvoices(snap, { ...REF }, MAP_LEDGER).printable[0];
  assert.equal(renderDocuments(item, { itemName: () => "صنف" }).receipt.BalanceFound, true, "manual preview path unchanged");
});

test("autoprint cycle reads the ledger with every printing snapshot", () => {
  for (const q of [INCREMENTAL_QUERIES, FULL_QUERIES]) assert.ok(q.includes("ledger_raw"));
  assert.ok(!BASELINE_QUERIES.includes("ledger_raw"));
});

// ---- الربط الملتزم على شكل الفاتورة 7206 الحقيقية (2026-12-10، قيم وهمية بالبنية نفسها) ----
test("committed mapping: SYP retail (curr 2, Equa = 1/rate) prints in SYP with its discount and Payment; TotPayed mismatch refuses", () => {
  const M = { books: mappingFile.books, print: mappingFile.print };
  const h = { Book: 0, curr: 2, Equa: 1 / 15500, Total: 833590, DisCnt: 590, Payment: 833000, TotPayed: 833000, remarks: "" };
  const built = buildCanonicalInvoices(incRaw([sale(2, h, { Quant: 10, Price: 83359 })]), REF, M);
  assert.deepEqual(built.refused, []);
  const c = built.printable[0].canonical;
  assert.equal(c.currency, "SYP");
  assert.ok(Math.abs(c.rate - 15500) < 1e-6, "canonical rate = SYP per USD = 1/Equa");
  assert.equal(c.total, 833590);
  assert.equal(c.discount, 590);
  assert.equal(c.paid, 833000);
  const bad = buildCanonicalInvoices(incRaw([sale(2, { ...h, TotPayed: 800000 }, { Quant: 10, Price: 83359 })]), REF, M);
  assert.equal(bad.refused[0].code, "PAID_MISMATCH");
  // دولار بـEqua غير 1 ⇒ رفض بدل تحويل مجهول.
  const usd = buildCanonicalInvoices(incRaw([sale(2, { Equa: 2, Payment: 0, TotPayed: 0 })]), REF, M);
  assert.match(usd.refused[0].reason, /USD invoice with Equa/);
});

test("autoprint watch: resident, read-only probe, settles before the cycle, yields to deploys, one instance", () => {
  const root = new URL("../../", import.meta.url);
  const read = (p) => fs.readFileSync(new URL(p, root), "utf8");
  const run = read("tools/edari-read/run-edari-autoprint.ps1");
  const probe = read("tools/edari-read/queries/autoprint_probe.sql").trim();
  assert.equal(probe, "SELECT MAX(Seq) AS MaxLine FROM file14n");
  assert.match(run, /Assert-EdariReadOnlySelect -Sql \$probeSql/);
  assert.match(run, /Invoke-EdariSelect -Connection \$script:conn -Sql \$probeSql -TimeoutSeconds 10 -MaxRows 1/);
  // no trigger, no file watcher: the only Edari access is the guarded SELECT and the unchanged cycle.
  assert.doesNotMatch(run, /FileSystemWatcher|CREATE\s+TRIGGER/i);
  assert.match(run, /Mutex\(\$false, 'Global\\OZK_EdariAutoPrintWatch'\)/);
  assert.match(run, /if \(-not \$mutex\.WaitOne\(0\)\) \{ Write-Output 'WATCH already running'; exit 0 \}/);
  assert.match(run, /if \(\$DeployFlagPath -and \(Test-Path -LiteralPath \$DeployFlagPath\)\) \{[^}]*break \}/);
  assert.match(run, /\} while \(\$value -ne \$before -and \$settle\.Elapsed\.TotalSeconds -lt 5\)/);
  assert.match(run, /\$results = @\(Invoke-AutoPrintCycle -SnapshotDir \$snapDir -DetectedAt \$detectedAt -NewInvoice:\$fast\)\s*\} finally \{[\s\S]{0,900}\$lastCycle\.Restart\(\)/);
  // fastPath لا يختصر مهلة الاستقرار: لا قراءة قبل أن يثبت الفحص (حفظ الإداري لم يثبت أنه ذرّي).
  assert.match(run, /if \(\$changed -and \$SettleMilliseconds -gt 0\) \{/);
  assert.match(run, /if \(-not \$first\) \{ \$snapDir = Read-WatchSnapshot -NewInvoice:\$fast \}/);
  assert.match(run, /\$script:fastPath = \$false/);
  assert.match(run, /\[ValidateRange\(250, 10000\)\]\[int\]\$PollMilliseconds = 300/);
  assert.match(run, /\$backoff = \[Math\]::Min\(30, \[Math\]::Max\(1, \$backoff \* 2\)\)/);
  const reg = read("tools/register-edari-autoprint-task.ps1");
  assert.match(reg, /if \(\$Watch\) \{ \$arg \+= " -Watch -WatchMinutes 1440" \}/);
  assert.match(reg, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(reg, /-MultipleInstances IgnoreNew/);
});

test("autoprint remote receipt (owner 13:33Z/13:37Z): printed only on a confirmed spooler hand-off at the accountant's XPRINTER", async () => {
  assert.deepEqual(classifyRemoteReceipt({ Status: "sent", Confirmation: "spooler_completed" }), { ok: true });
  for (const c of ["printer_error", "queued", "unknown", ""]) {
    const v = classifyRemoteReceipt({ Status: "sent", Confirmation: c });
    assert.equal(v.ok, false); assert.equal(v.inDoubt, true, `sent/${c} is in doubt, never retried`);
  }
  for (const s of ["uncertain", "unknown", "in_progress", "duplicate_request", "wrong_host", "error"]) assert.equal(classifyRemoteReceipt({ Status: s }).inDoubt, true, s);
  assert.equal(classifyRemoteReceipt(null).inDoubt, true, "no reply = in doubt");
  for (const s of ["failed", "not_received", "expired", "agent_unavailable", "blocked", "busy", "rejected"]) assert.equal(classifyRemoteReceipt({ Status: s }).inDoubt, false, s);
  // معرّف الطلب ثابت لكل محاولة ومختلف بينها (إعادة الإرسال التقنية نفسها تُرفض هناك duplicate_request).
  const a = receiptRequestId("edari:7", 1);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a, receiptRequestId("edari:7", 1));
  assert.notEqual(a, receiptRequestId("edari:7", 2));
  const calls = [];
  const fake = (reply, extra = {}) => (_exe, args) => { calls.push(args); return { status: 0, stdout: `noise\n${JSON.stringify(reply)}\n`, stderr: "", ...extra }; };
  const ok = await createRemoteReceiptDispatch({ cashierRoot: "C:\\R" }, fake({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }))("r.json", { key: "edari:7", attempt: 1 });
  assert.equal(ok.host, "OZKUSER");
  const args = calls.at(-1);
  assert.deepEqual(args.slice(args.indexOf("-Mode"), args.indexOf("-Mode") + 2), ["-Mode", "SendReceipt"]);
  assert.equal(args[args.indexOf("-RequestId") + 1], a);
  assert.equal(args[args.indexOf("-Root") + 1], "C:\\R");
  await assert.rejects(createRemoteReceiptDispatch({}, fake({ Status: "sent", Confirmation: "printer_error" }))("r.json", { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
  await assert.rejects(createRemoteReceiptDispatch({}, fake({ Status: "agent_unavailable" }))("r.json", { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === false);
  await assert.rejects(createRemoteReceiptDispatch({}, () => ({ error: new Error("ETIMEDOUT"), stdout: "" }))("r.json", { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
});

test("autoprint: a print sent but not confirmed is in doubt — never reprinted, ledger left unfinished (in_doubt there too)", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  h.deps.dispatch.a4 = async () => { const e = new Error("remote receipt sent_queued"); e.inDoubt = true; e.reason = "sent_queued"; throw e; };
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r = await h.cycle();
  assert.deepEqual(r.inDoubt.map((x) => [x.key, x.reason]), [["edari:2", "sent_queued"]]);
  assert.equal(r.failed.length, 0);
  assert.ok(!h.ledger.calls.includes("accounting_emitter_finish"), "not released: the next claim answers in_doubt");
  h.deps.dispatch.a4 = async () => { throw new Error("must not print again"); };
  h.push(fullRaw([H1, H2]));
  const again = await h.cycle();
  assert.equal(again.printed.length, 0);
  assert.equal(again.retried || 0, 0);
});

test("autoprint: real printing without the no-balance (cash accounts) list is refused before lock or snapshot", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-nb-"));
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ ledgerMode: "enforce" }));
  const state = path.join(dir, "state");
  const m = await main(["--config", cfgFile, "--state-dir", state, "--print"]);
  assert.equal(m.status, "refused_no_balance_parties_missing");
  assert.equal(fs.existsSync(state), false);
});

// ---- التسريع (طلب المالك 2026-12-10 16:09Z): قراءة الفاتورة الجديدة وحدها بلا اختصار أي حماية ----
test("speed: the targeted autoprint queries are guarded single SELECTs filtered to the changed bills / their party accounts", () => {
  const q = (n) => fs.readFileSync(new URL(`../../tools/edari-read/queries/${n}.sql`, import.meta.url), "utf8").trim();
  assert.equal(q("autoprint_changed_bills"), "SELECT DISTINCT BillSeq FROM file14n WHERE DtCreated > ? OR DtModified > ?");
  for (const n of ["autoprint_heads", "autoprint_lines", "autoprint_items", "autoprint_accounts"]) {
    const t = q(n);
    assert.ok(t.includes("{BILLS}"), n);
    assertReadOnlySelect(t.replace("{BILLS}", "?, ?"));
    assertReadOnlySelect(t.replace("{BILLS}", "SELECT BillSeq FROM file14n WHERE DtCreated > ? OR DtModified > ?"));
  }
  // الدفتر: كل قيود حساب الزبون (الإثبات يحتاج تاريخه كاملاً)، لا قيود فاتورة بعينها ولا نافذة زمنية.
  assert.equal(q("autoprint_ledger"), "SELECT * FROM File12n WHERE Acc IN ({ACCOUNTS})");
  assertReadOnlySelect(q("autoprint_ledger").replace("{ACCOUNTS}", "?"));
  // نفس أعمدة أسطر اللقطة التزايدية القديمة، فالبصمات وحالة المزامنة لا تتغيّر.
  const oldCols = q("invoice_lines_changed").split(" FROM ")[0];
  assert.equal(q("autoprint_lines").split(" FROM ")[0], oldCols);
  const ps = fs.readFileSync(new URL("../../tools/edari-read/edari-autoprint-snapshot.ps1", import.meta.url), "utf8");
  assert.ok(/^[\x00-\x7F]*$/.test(ps), "ASCII only (PS 5.1)");
  assert.match(ps, /\$Since\.AddMinutes\(-2\)/, "same two-minute safety margin as edari-snapshot.ps1");
  assert.match(ps, /Invoke-EdariSelectJson -Connection \$Connection -Sql \$Sql -Parameters \$Params/, "every read through the guarded reader");
  assert.match(ps, /if \(\$skip -contains \$n -or \$accIds\.Contains\(\$n\)\) \{ continue \}/);
  assert.doesNotMatch(ps, /BeginTransaction|ExecuteNonQuery/);
  const snap = fs.readFileSync(new URL("../../tools/edari-read/edari-snapshot.ps1", import.meta.url), "utf8");
  assert.match(snap, /'freeze', 'autoprint', 'cards', 'closing'\)\]\[string\]\$Profile/);
});

test("speed: the balance proof from the party's own journal lines equals the proof from the whole journal", () => {
  const snap = incRaw([sale(1), sale(2)]);
  const mine = [led({ Seq: 1, BillSeq: 1 }), led({ Seq: 3, BillSeq: 2, BillNum: 102 }), led({ Seq: 5, Dept: false, Am: 30, BillKind: 0, BillSeq: null, BillNum: null })];
  const others = [led({ Seq: 2, Acc: 800, BillSeq: 77 }), led({ Seq: 4, Acc: 801, Dept: false, Am: 9, BillKind: 0, BillSeq: null }), led({ Seq: 6, Acc: 4100, Am: 20, Dept: false, BillSeq: 1 })];
  const full = balances(snap, withLedger([...mine, ...others].sort((a, b) => a.Seq - b.Seq), 90));
  const targeted = balances(snap, withLedger(mine, 90));
  assert.deepEqual(targeted, full);
  assert.deepEqual(full, [["101", true, 80, 100], ["102", true, 100, 120]]);
  // حساب «بلا رصيد» (نقدي) لا تُقرأ قيوده: الإيصال بلا سطر رصيد أصلاً، وليس رصيداً غير مثبت يُطبع بدله.
  const item = buildCanonicalInvoices(snap, withLedger([], 90), MAP_LEDGER).printable[0];
  const r = renderDocuments(item, { itemName: () => "صنف", requireProof: true, noBalance: new Set(["700"]) }).receipt;
  assert.equal(r.BalanceFound, false);
});

test("speed: one read plan for the worker and the watcher (full pass, retries, awaiting-post cursor)", () => {
  const now = new Date("2026-12-05T07:10:00Z");
  const base = { sync: { baselinedAt: "x", cursor: "2026-12-05T10:00:00+03:00" }, printLog: { entries: {}, lastFullPassAt: "2026-12-05T07:05:00Z" }, now };
  assert.deepEqual(snapshotPlan({ ...base, printEnabled: true }), { baseline: false, cursor: "2026-12-05T10:00:00+03:00", fullPass: false, retryPending: false });
  assert.equal(snapshotPlan({ ...base, printEnabled: true, printLog: { ...base.printLog, lastFullPassAt: "2026-12-05T06:59:00Z" } }).fullPass, true, "10 minutes ⇒ full pass");
  const failed = { ...base.printLog, entries: { k: { state: "failed" } } };
  assert.equal(snapshotPlan({ ...base, printEnabled: true, printLog: failed }).fullPass, true, "pending retry ⇒ full pass");
  assert.equal(snapshotPlan({ ...base, printEnabled: false, printLog: failed }).fullPass, false, "dry run never retries");
  const waiting = { ...base.printLog, awaitingPost: { a: { firstSeenAt: "2026-12-05T07:00:00Z", sinceCursor: "2026-12-05T09:00:00+03:00" }, old: { firstSeenAt: "2026-12-01T07:00:00Z", sinceCursor: "2026-11-30T09:00:00+03:00" } } };
  assert.equal(snapshotPlan({ ...base, printEnabled: true, printLog: waiting }).cursor, "2026-12-05T09:00:00+03:00", "oldest live awaiting cursor; expired ones ignored");
  assert.equal(snapshotPlan({ ...base, sync: {}, printEnabled: true }).baseline, true);
});

function preTakenDir(root, { plan, fullPass = false, skip = [], finishedAt = new Date().toISOString(), profile = "autoprint" } = {}) {
  const dir = path.join(root, `snap-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile, fullPass, plan: JSON.stringify(plan), skipLedgerAccounts: skip, finishedAt, queries: {} }));
  return dir;
}

test("speed: a watcher snapshot is used only if it matches this cycle's plan exactly; otherwise deleted and re-read", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "edari-pretaken-"));
  const plan = { read: true, baseline: false, cursor: "2026-12-05T10:00:00+03:00", fullPass: false, skipLedgerAccounts: ["219"] };
  const load = () => ({ raw: { marker: true } });
  const ok = acceptPreTaken(preTakenDir(root, { plan, skip: ["219"] }), { outRoot: root, plan: { cursor: plan.cursor, fullPass: false }, skip: ["219"], loadSnapshot: load });
  assert.equal(ok.ok, true);
  const why = (o, p = { cursor: plan.cursor, fullPass: false }, skip = ["219"], outRoot = root) => acceptPreTaken(preTakenDir(root, o), { outRoot, plan: p, skip, loadSnapshot: load }).why;
  assert.equal(why({ plan, skip: ["219"] }, { cursor: "2026-12-05T09:00:00+03:00", fullPass: false }), "plan_mismatch");
  assert.equal(why({ plan, skip: ["219"] }, { cursor: plan.cursor, fullPass: true }), "plan_mismatch");
  assert.equal(why({ plan, skip: [] }), "skip_list_mismatch");
  assert.equal(why({ plan, skip: ["219"], profile: "incremental" }), "wrong_profile");
  assert.equal(why({ plan, skip: ["219"], finishedAt: new Date(Date.now() - PRETAKEN_MAX_AGE_MS - 1000).toISOString() }), "stale");
  assert.equal(why({ plan, skip: ["219"] }, undefined, ["219"], path.join(root, "other")), "outside_snapshot_root");

  // داخل الدورة: مقبولة ⇒ بلا تشغيل PowerShell؛ غير مطابقة ⇒ تُحذف وتُقرأ لقطة autoprint مستهدفة.
  const runs = [];
  const fakeRun = (exe, args) => { runs.push(args); const d = path.join(root, "spawned"); fs.mkdirSync(d, { recursive: true }); return { status: 0, stdout: d + "\n" }; };
  const used = preTakenDir(root, { plan, skip: ["219"] });
  const t1 = createSnapshotTaker({ alias: "edari2026", outRoot: root, run: fakeRun, skipLedgerAccounts: new Set(["219"]), preTakenDir: used, loadSnapshot: load });
  const s1 = await t1({ baseline: false, cursor: plan.cursor, fullPass: false });
  assert.equal(s1.source, "watcher");
  assert.equal(runs.length, 0);
  s1.cleanup();
  assert.equal(fs.existsSync(used), false, "names and balances never stay on disk");
  const wrong = preTakenDir(root, { plan, skip: ["219"] });
  const logs = [];
  const t2 = createSnapshotTaker({ alias: "edari2026", outRoot: root, run: fakeRun, skipLedgerAccounts: new Set(["219"]), preTakenDir: wrong, loadSnapshot: load, log: (m) => logs.push(m) });
  const s2 = await t2({ baseline: false, cursor: plan.cursor, fullPass: true });
  assert.equal(s2.source, "spawn");
  assert.equal(fs.existsSync(wrong), false);
  assert.match(logs[0], /plan_mismatch/);
  const a = runs[0];
  assert.deepEqual(a.slice(a.indexOf("-Profile"), a.indexOf("-Profile") + 4), ["-Profile", "autoprint", "-Since", plan.cursor]);
  assert.ok(a.includes("-FullPass"));
  assert.equal(a[a.indexOf("-SkipLedgerAccounts") + 1], "219");
  // خط الأساس كما كان تماماً.
  const t3 = createSnapshotTaker({ alias: "edari2026", outRoot: root, run: fakeRun, loadSnapshot: load });
  await t3({ baseline: true, cursor: null, fullPass: true });
  assert.deepEqual(runs[1].slice(runs[1].indexOf("-Query")), ["-Query", BASELINE_QUERIES.join(","), "-Profile", "fingerprint"]);
});

test("speed: every printed invoice records save → paper timings; remote stage timings pass through", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r = await runCycle({ ...h.deps, detectedAt: "2026-12-05T07:09:58.500Z", takeSnapshot: async (req) => { const s = await h.deps.takeSnapshot(req); return { ...s, source: "watcher" }; } });
  const t = r.printed[0] && r.printed[0].timings;
  assert.ok(t, "timings recorded");
  assert.equal(t.snapshotSource, "watcher");
  assert.equal(t.detectedAt, "2026-12-05T07:09:58.500Z");
  assert.equal(t.fromDetectMs, 1500);
  for (const k of ["snapshotMs", "claimMs", "dispatchMs"]) assert.equal(typeof t[k], "number", k);
  const log = JSON.parse(fs.readFileSync(path.join(h.stateDir, "print-log.json"), "utf8"));
  assert.deepEqual(Object.values(log.entries)[0].timings, JSON.parse(JSON.stringify(t)), "kept in the print log");
  assert.equal(t.fromSaveStartMs, 600000, "from DtCreated (save start)");

  const reply = { Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER", Timing: { sshRoundTripMs: 900, serveWaitMs: 600, renderMs: 400, watchMs: 150 } };
  const send = createRemoteReceiptDispatch({ cashierRoot: "C:\\x" }, () => ({ status: 0, stdout: JSON.stringify(reply) }));
  const job = await send("C:\\r.json", { key: "k", attempt: 1 });
  assert.deepEqual(job.timing, reply.Timing);
});

test("speed: --plan reads state files only; idle modes ⇒ read=false (no Edari access while idle), nothing written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-plan-"));
  const mapFile = path.join(dir, "mapping.json");
  fs.writeFileSync(mapFile, JSON.stringify(MAPPING));
  const state = path.join(dir, "state");
  fs.mkdirSync(state);
  const r = await main(["--state-dir", state, "--mapping", mapFile, "--modes", path.join(dir, "missing-modes.json"), "--plan"]);
  assert.deepEqual(r, { status: "plan", plan: { read: false } });
  assert.deepEqual(fs.readdirSync(state), [], "no lock, no state written");
});

const at = (iso) => () => new Date(iso);
const savedAt = (local) => ({ DtCreated: local }); // fixtures write Damascus time (+03:00)

test("stale guard (owner 2026-12-10 19:05Z, invoice 7229): saved before the print window opened ⇒ never printed, whatever its age", async () => {
  const h = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T07:05:00.000Z", maxSaveAgeMinutes: 60 });
  await h.cycle();
  h.push(incRaw([sale(2)])); // save started and completed 07:00Z, five minutes before the watcher started
  h.deps.now = at("2026-12-05T07:05:30Z");
  const r = await h.cycle();
  assert.equal(r.status, "ok");
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.dryRun, []);
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.ledger.calls, [], "a stale invoice never reaches the dedupe ledger");
  assert.deepEqual(r.stale.map((x) => [x.number, x.reason, x.action]), [["102", "stale_saved_before_window", "manual_reprint_only"]]);
  assert.equal(r.skipped.stale_saved_before_window, 1);
  assert.equal(summary(r).stale, 1);
  h.push(incRaw([sale(2)], "2026-12-05T10:06:00+03:00"));
  await h.cycle();
  assert.equal(h.printed.length, 0, "the next cycles never print it either");
});

test("stale guard: watcher restart — printed before stays printed once, saved while stopped stays manual, saved after the restart prints", async () => {
  const h = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T06:30:00.000Z", maxSaveAgeMinutes: undefined });
  delete h.deps.maxSaveAgeMinutes; // worker default (5 min)
  await h.cycle();
  h.deps.now = at("2026-12-05T07:01:00Z");
  h.push(incRaw([sale(2)], "2026-12-05T10:00:00+03:00")); // A: 07:00Z, first window
  assert.deepEqual((await h.cycle()).printed.map((p) => p.number), ["102"]);
  // watcher stopped; B saved at 07:02Z; watcher restarted at 07:05Z (new run, new window, same state files)
  h.deps.windowStart = "2026-12-05T07:05:00.000Z";
  h.deps.now = at("2026-12-05T07:05:10Z");
  h.push(incRaw([sale(2), sale(3, {}, savedAt("2026-12-05T10:02:00+03:00"))], "2026-12-05T10:02:00+03:00"));
  const r = await h.cycle();
  assert.deepEqual(r.printed, [], "A is not printed again, B was saved while nothing watched");
  assert.deepEqual(r.stale.map((x) => [x.number, x.reason]), [["103", "stale_saved_before_window"]]);
  // C saved after the restart
  h.deps.now = at("2026-12-05T07:08:05Z");
  h.push(incRaw([sale(4, {}, savedAt("2026-12-05T10:08:00+03:00"))], "2026-12-05T10:08:00+03:00"));
  const c = await h.cycle();
  assert.deepEqual(c.printed.map((p) => p.number), ["104"]);
  assert.deepEqual(h.printed.map((p) => p[1]), ["wholesale-102-2.html", "wholesale-104-4.html"], "each printed exactly once");
});

test("stale guard: connection lost and back — a save inside the window prints only if seen within 5 minutes of completing", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  delete h.deps.maxSaveAgeMinutes;
  await h.cycle();
  h.deps.now = at("2026-12-05T07:13:00Z"); // back 3 minutes after the 07:10Z save
  h.push(incRaw([sale(2, {}, savedAt("2026-12-05T10:10:00+03:00"))], "2026-12-05T10:10:00+03:00"));
  assert.deepEqual((await h.cycle()).printed.map((p) => p.number), ["102"]);
  h.deps.now = at("2026-12-05T07:31:00Z"); // back 20 minutes after the 07:11Z save
  h.push(incRaw([sale(3, {}, savedAt("2026-12-05T10:11:00+03:00"))], "2026-12-05T10:11:00+03:00"));
  const late = await h.cycle();
  assert.deepEqual(late.printed, []);
  assert.deepEqual(late.stale.map((x) => [x.number, x.reason]), [["103", "stale_saved_too_long_ago"]]);
  assert.equal(h.printed.length, 1);
});

test("stale guard on retries (Codex 48b5c441): a failed print retried after a restart or a long outage stays manual", async () => {
  const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
  delete h.deps.maxSaveAgeMinutes;
  await h.cycle();
  h.deps.now = at("2026-12-05T07:01:00Z"); // saved 07:00Z, print fails at 07:01Z
  h.push(incRaw([sale(2)], "2026-12-05T10:00:00+03:00"));
  assert.equal((await h.cycle()).failed.length, 1);
  // watcher restarted at 07:20Z: new window, invoice saved before it and 20 minutes old
  h.deps.windowStart = "2026-12-05T07:20:00.000Z";
  h.deps.now = at("2026-12-05T07:21:00Z");
  h.push(fullRaw([H1, H2]));
  const r = await h.cycle();
  assert.equal(r.retried, 0);
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.stale.map((x) => [x.number, x.reason, x.action]), [["102", "stale_saved_before_window", "manual_reprint_only"]]);
  assert.deepEqual(r.abandoned.map((a) => a.reason), ["stale_saved_before_window_manual_print_needed"]);
  assert.equal(h.ledger.rows.size, 0, "never claimed in the ledger");
  h.push(fullRaw([H1, H2]));
  assert.deepEqual((await h.cycle()).printed, [], "abandoned for good");
  assert.equal(h.printed.length, 0);
});

test("stale guard on retries: same window, outage longer than the limit ⇒ manual; within the limit ⇒ retried once", async () => {
  for (const [back, printed] of [["2026-12-05T07:04:00Z", 1], ["2026-12-05T07:09:00Z", 0]]) {
    const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
    delete h.deps.maxSaveAgeMinutes;
    await h.cycle();
    h.deps.now = at("2026-12-05T07:01:00Z");
    h.push(incRaw([sale(2)], "2026-12-05T10:00:00+03:00"));
    await h.cycle();
    h.deps.now = at(back);
    h.push(fullRaw([H1, H2]));
    const r = await h.cycle();
    assert.equal(h.printed.length, printed, back);
    if (!printed) assert.deepEqual(r.stale.map((x) => x.reason), ["stale_saved_too_long_ago"]);
  }
});

test("stale guard: completion time counts for the age, start time for the window; timings carry both", async () => {
  const h = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T07:05:00.000Z" });
  delete h.deps.maxSaveAgeMinutes;
  await h.cycle();
  // started before the window (07:04Z), completed after (07:06Z) ⇒ manual only
  const straddle = sale(2, {}, savedAt("2026-12-05T10:04:00+03:00"));
  straddle[1].push(line({ Seq: 21, BillSeq: 2, DtCreated: "2026-12-05T10:06:00+03:00" }));
  h.deps.now = at("2026-12-05T07:06:10Z");
  h.push(incRaw([straddle], "2026-12-05T10:06:00+03:00"));
  const r = await h.cycle();
  assert.deepEqual(r.stale.map((x) => [x.number, x.reason]), [["102", "stale_saved_before_window"]]);
  // started 07:06Z, last line 07:09Z, seen 07:13Z: 4 minutes after completion ⇒ prints; timings from both points
  const slow = sale(3, {}, savedAt("2026-12-05T10:06:00+03:00"));
  slow[1].push(line({ Seq: 31, BillSeq: 3, DtCreated: "2026-12-05T10:09:00+03:00" }));
  h.deps.now = at("2026-12-05T07:13:00Z");
  h.push(incRaw([slow], "2026-12-05T10:09:00+03:00"));
  const p = await h.cycle();
  assert.deepEqual(p.printed.map((x) => x.number), ["103"]);
  const t = p.printed[0].timings;
  assert.equal(t.fromSaveStartMs, 7 * 60000);
  assert.equal(t.fromSaveCompleteMs, 4 * 60000);
});

test("stale guard: no window start (not run by the watcher) ⇒ dry run, nothing reaches the ledger or the printer", async () => {
  const h = harness({ snaps: [baselineRaw()], windowStart: null });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r = await h.cycle();
  assert.equal(r.printMode, "dry_run");
  assert.ok(r.dryRunReasons.includes("no_window_start"));
  assert.deepEqual(r.stale.map((x) => x.reason), ["stale_no_window_start"]);
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.ledger.calls, []);
});

test("stale guard rules: unreadable time ⇒ no paper; limit capped at 60 minutes; bad setting ⇒ 5", () => {
  const now = new Date("2026-12-05T07:10:00Z");
  const w = { windowStart: "2026-12-05T06:00:00Z" };
  assert.equal(staleSave({ createdAt: null, updatedAt: null }, now, w), "stale_unknown_save_time");
  assert.equal(staleSave({ createdAt: "not a date" }, now, w), "stale_unknown_save_time");
  assert.equal(staleSave({ createdAt: "2026-12-05T07:06:00Z" }, now, {}), "stale_no_window_start");
  assert.equal(staleSave({ createdAt: "2026-12-05T07:06:00Z" }, now, w), null);
  assert.equal(staleSave({ createdAt: "2026-12-05T07:04:59Z" }, now, w), "stale_saved_too_long_ago");
  assert.equal(staleSave({ createdAt: "2026-12-05T07:00:00Z", updatedAt: "2026-12-05T07:09:00Z" }, now, w), null, "completion counts for the age");
  assert.equal(staleSave({ createdAt: "2026-12-05T06:00:00Z" }, now, { ...w, maxMinutes: 100000 }), "stale_saved_too_long_ago", "capped at 60");
  assert.equal(staleSave({ createdAt: "2026-12-05T07:06:00Z" }, now, { ...w, maxMinutes: "x" }), null);
  assert.equal(staleSave({ createdAt: "2026-12-05T05:59:59Z", updatedAt: "2026-12-05T07:09:00Z" }, now, w), "stale_saved_before_window");
  assert.equal(DEFAULT_MAX_SAVE_AGE_MINUTES, 5);
});

test("state files: a reader holding print-log.json (EPERM/EBUSY on Windows) delays the atomic swap, never skips it", () => {
  let n = 0;
  const flaky = () => { n++; if (n < 3) { const e = new Error("busy"); e.code = n === 1 ? "EPERM" : "EBUSY"; throw e; } };
  assert.equal(renameWithRetry("a", "b", { renameSync: flaky, waitMs: 1 }), 3);
  const other = () => { const e = new Error("gone"); e.code = "ENOENT"; throw e; };
  assert.throws(() => renameWithRetry("a", "b", { renameSync: other, waitMs: 1 }), /gone/, "other errors are not retried");
  const always = () => { const e = new Error("held"); e.code = "EACCES"; throw e; };
  assert.throws(() => renameWithRetry("a", "b", { renameSync: always, waitMs: 1, tries: 4 }), /held/, "gives up and fails the cycle as before");
});

test("state files are flushed to disk before they replace the good copy (power cut 2026-12-31 left them zero-filled)", () => {
  const { saveState, writeFileDurable } = require("../workers/edari-sync-state.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-durable-"));
  const file = path.join(dir, "sub", "print-log.json");
  const nodeFs = require("node:fs");
  const real = { fsyncSync: nodeFs.fsyncSync, renameSync: nodeFs.renameSync };
  const calls = [];
  nodeFs.fsyncSync = (fd) => { calls.push(`fsync:${nodeFs.fstatSync(fd).size}`); return real.fsyncSync(fd); };
  nodeFs.renameSync = (...a) => { calls.push("rename"); return real.renameSync(...a); };
  try {
    saveState(file, { v: 1 });
    assert.deepEqual(calls, ["fsync:7", "rename"], "content reaches the disk before the rename");
    nodeFs.fsyncSync = () => { throw new Error("disk"); };
    assert.throws(() => writeFileDurable(file, "{}"), /disk/);
    assert.equal(calls.length, 2, "no rename after a failed flush");
  } finally { Object.assign(nodeFs, real); }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1 }, "the previous good copy stays");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a zero-filled print log still prints nothing (fail closed)", () => {
  const { loadPrintLog } = require("../workers/edari-autoprint.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-zero-"));
  const file = path.join(dir, "print-log.json");
  fs.writeFileSync(file, Buffer.alloc(64));
  assert.throws(() => loadPrintLog(file));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("watcher log: shared append, retried, kept in memory on failure and flushed later or to a side file; window start passed to plan and cycle", () => {
  const ps = fs.readFileSync(new URL("../../tools/edari-read/run-edari-autoprint.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(ps, /Add-Content -LiteralPath \$logFile/);
  assert.match(ps, /\[IO\.FileShare\]::ReadWrite -bor \[IO\.FileShare\]::Delete/);
  assert.match(ps, /\$script:logPending\.Add\(/);
  assert.match(ps, /function Close-WorkerLog[\s\S]{0,600}\.pending-/);
  assert.match(ps, /\$baseArgs \+= @\('--window-start', \$windowStart\)/);
  assert.match(ps, /Close-WorkerLog\r?\n\s+\$mutex\.ReleaseMutex\(\)/);
});

// ---- رقم فاتورة أعاد الإداري استعماله (قرار المالك 2026-12-12: 13824 أخذت رقم 7238 بعد حذف فاتورة الاختبار 13823) ----
// A = Seq 2 رقم 102 (تُطبع ثم تُحذف)، B = Seq 3 بالرقم نفسه والتاريخ نفسه وهوية مختلفة.
// B بيعة مختلفة المحتوى (سعر ومبلغ آخران)؛ sameSale = المحتوى نفسه بمعرّف جديد.
const B3 = head({ Seq: 3, Num: 102, Total: 30 });
const reusedSale = () => sale(3, { Num: 102, Total: 30 }, { Price: 15 });
const sameSale = () => sale(3, { Num: 102 });
const logEntries = (h) => JSON.parse(fs.readFileSync(path.join(h.stateDir, "print-log.json"), "utf8")).entries;

async function printedThenReused() {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  assert.deepEqual((await h.cycle()).printed.map((p) => p.key), ["edari:2"]);
  const oldEntry = JSON.stringify(logEntries(h)["edari:2"]);
  const oldRow = JSON.stringify([...h.ledger.rows.values()].find((r) => r.docId === "2"));
  return { h, oldEntry, oldRow };
}

test("number reuse: the old invoice deleted + a new one with the same number and another identity ⇒ prints once under a distinct key", async () => {
  const { h, oldEntry, oldRow } = await printedThenReused();
  h.push(incRaw([reusedSale()], "2026-12-05T10:06:00+03:00"));
  const r2 = await h.cycle();
  assert.deepEqual(r2.numberReuse.map((x) => [x.key, x.decision, x.reason, x.previous.map((p) => p.docId)]), [["edari:3", "distinct", "other_document", ["2"]]]);
  assert.deepEqual(r2.printed.map((p) => [p.key, p.number]), [["edari:3", "102"]]);
  assert.deepEqual(h.printed, [["a4", "wholesale-102-2.html"], ["a4", "wholesale-102-3.html"]]);
  const rowB = [...h.ledger.rows.values()].find((r) => r.docId === "3");
  assert.equal(rowB.confirmed, true);
  assert.match(rowB.docKey, /~3$/);
  // السجل التاريخي وسطر الدفتر القديم بلا أي تغيير.
  assert.equal(JSON.stringify(logEntries(h)["edari:2"]), oldEntry);
  assert.equal(JSON.stringify([...h.ledger.rows.values()].find((r) => r.docId === "2")), oldRow);
  // لا تكرار للفاتورة نفسها: دورات لاحقة (تزايدية وكاملة) لا تطبعها ثانية.
  h.push(incRaw([reusedSale()], "2026-12-05T10:08:00+03:00"), fullRaw([H1, B3]));
  await h.cycle();
  await h.cycle();
  assert.equal(h.printed.length, 2);
});

test("number reuse: two living invoices with the same number and date ⇒ each prints once", async () => {
  const { h, oldEntry } = await printedThenReused();
  h.push(incRaw([reusedSale()], "2026-12-05T10:06:00+03:00"));
  assert.deepEqual((await h.cycle()).printed.map((p) => p.key), ["edari:3"]);
  h.push(fullRaw([H1, H2, B3]));
  assert.deepEqual((await h.cycle()).printed, []);
  assert.equal(h.printed.length, 2);
  assert.equal(JSON.stringify(logEntries(h)["edari:2"]), oldEntry);
});

test("number reuse: a key held by a document this worker never printed (unknown holder) stays blocked", async () => {
  const ledger = memLedger();
  const h = harness({ snaps: [baselineRaw()], ledger });
  await h.cycle();
  // مستند آخر (99) يحمل المفتاح في الدفتر ولا سطر له في سجل الطباعة المحلي.
  await ledger.rpc("accounting_emitter_claim", { p_emitter: "print_auto", p_provider: "edari", p_doc_type: "invoice", p_doc_id: "99", p_doc_key: "sale:wholesale:102:2026-12-05", p_migrated: false, p_token: "t-99-xxxx" });
  ledger.calls.length = 0;
  h.push(incRaw([reusedSale()]));
  const r = await h.cycle();
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.numberReuse.map((x) => [x.decision, x.reason]), [["blocked", "doc_key_conflict_unknown_holder"]]);
  assert.equal(h.printed.length, 0);
});

test("number reuse: a stale save never prints even when the reuse is proven (manual reprint only)", async () => {
  const { h } = await printedThenReused();
  h.deps.maxSaveAgeMinutes = 5; // الحفظ 07:00Z والساعة 07:10Z ⇒ أقدم من 5 دقائق
  h.push(incRaw([reusedSale()], "2026-12-05T10:06:00+03:00"));
  const r = await h.cycle();
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.stale.map((x) => [x.number, x.reason, x.action]), [["102", "stale_saved_too_long_ago", "manual_reprint_only"]]);
  assert.equal(h.printed.length, 1);
});

test("number reuse: the reused invoice edited after printing is never auto-printed again (manual reprint only)", async () => {
  const { h } = await printedThenReused();
  h.push(incRaw([reusedSale()], "2026-12-05T10:06:00+03:00"), fullRaw([H1, B3]));
  await h.cycle();
  await h.cycle();
  assert.equal(h.printed.length, 2);
  h.push(fullRaw([H1, head({ Seq: 3, Num: 102, Total: 99 })]));
  const r = await h.cycle();
  assert.deepEqual(r.changed, [{ docId: "3", action: "manual_reprint_only" }]);
  assert.equal(h.printed.length, 2);
});

test("number reuse: the same sale re-inserted under a new identity (same content) is not a new sale ⇒ blocked, no second paper", async () => {
  const { h } = await printedThenReused();
  // نفس الصنف والكمية والسعر والزبون والمبلغ، بمعرّف داخلي جديد.
  h.push(incRaw([sameSale()], "2026-12-05T10:06:00+03:00"));
  const r = await h.cycle();
  assert.equal(logEntries(h)["edari:3"].ledgerDoc.fingerprint, logEntries(h)["edari:2"].ledgerDoc.fingerprint, "same accounting content");
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.numberReuse.map((x) => [x.decision, x.reason]), [["blocked", "doc_key_reuse_same_content"]]);
  assert.equal(h.printed.length, 1);
});

test("reusedNumberDecision: same content under a new identity ⇒ blocked; different content ⇒ distinct key", () => {
  const { reusedNumberDecision } = require("../workers/edari-autoprint.js");
  const old = { docId: "2", number: "102", state: "printed", ledgerDoc: { docKey: "sale:retail:102:2026-12-05", fingerprint: "AAA" } };
  const mk = (fp) => ({ docId: "3", number: "102", ledgerDoc: { docKey: "sale:retail:102:2026-12-05", fingerprint: fp } });
  const log = (e) => ({ entries: { "edari:2": old, "edari:3": e } });
  let e = mk("AAA");
  assert.equal(reusedNumberDecision(e, log(e)).reason, "doc_key_reuse_same_content");
  e = mk("BBB");
  assert.deepEqual(reusedNumberDecision(e, log(e)).docKey, "sale:retail:102:2026-12-05~3");
  for (const state of ["skipped", "failed", "abandoned", "cancelled", "deferred"]) {
    assert.equal(reusedNumberDecision(e, { entries: { a: { ...old, state }, b: e } }).reason, "doc_key_conflict_unknown_holder", state);
  }
});

// Codex P2 على #509: بديل طُبع بمفتاح مميَّز (~المعرّف) يبقى صاحباً للرقم لأي بديل لاحق.
test("reusedNumberDecision: an earlier printed replacement (key~id) still guards later reuses of the same number", () => {
  const { reusedNumberDecision } = require("../workers/edari-autoprint.js");
  const base = "sale:retail:102:2026-12-05";
  const a = { docId: "2", number: "102", state: "printed", ledgerDoc: { docKey: base, fingerprint: "AAA" } };
  const b = { docId: "3", number: "102", state: "printed", ledgerDoc: { docKey: `${base}~3`, fingerprint: "BBB" } };
  const mk = (fp) => ({ docId: "4", number: "102", ledgerDoc: { docKey: base, fingerprint: fp } });
  const log = (c) => ({ entries: { "edari:2": a, "edari:3": b, "edari:4": c } });
  let c = mk("BBB");
  // B حُذفت وأُعيد إدراجها C بالمحتوى نفسه ⇒ لا ورق ثانٍ.
  assert.equal(reusedNumberDecision(c, log(c)).reason, "doc_key_reuse_same_content");
  c = mk("CCC");
  // A وB كلتاهما محذوفتان وC محتوى جديد ⇒ مفتاح مميَّز من الأصل (لا تراكم لواحق).
  const d = reusedNumberDecision(c, log(c));
  assert.equal(d.decision, "distinct");
  assert.equal(d.docKey, `${base}~4`);
  assert.deepEqual(d.previous.map((x) => x.docId).sort(), ["2", "3"]);
});

test("m0: receiptPhases splits cold start from work and the stages sum to the total with nothing counted twice", () => {
  const T = Date.parse("2026-12-12T17:13:40.000Z");
  const p = receiptPhases({
    detectedAtMs: T, printedAtMs: T + 12000,
    startup: { processStartedAtMs: T + 900, mainAtMs: T + 1100, signInMs: 1000 },
    snapshotMs: 5, claimStartMs: T + 2700, claimEndMs: T + 4400, claimRpcs: [{ name: "claim", ms: 800 }, { name: "begin", ms: 900 }],
    sendStartMs: T + 4500, sendEndMs: T + 11900,
    remote: { sshRoundTripMs: 6000, serveWaitMs: 2800, renderMs: 1500, watchMs: 400 },
  });
  assert.equal(p.detectToProcessStartMs, 900);
  assert.equal(p.nodeBootMs, 200);
  assert.equal(p.signInMs, 1000);
  assert.equal(p.preClaimOtherMs, 1600 - 1000 - 5);
  assert.equal(p.claimMs, 1700);
  assert.equal(p.powershellSpawnMs, 7400 - 6000);
  assert.equal(p.sshHandshakeAndServeStartMs, 6000 - 2800);
  assert.equal(p.serveOtherMs, 2800 - 1500 - 400);
  assert.equal(p.afterSendMs, 100);
  assert.equal(p.totalFromDetectMs, 12000);
  assert.equal(p.unattributedMs, 0, "named stages account for the whole interval");
  assert.equal(p.coldStartMs, 200 + 1000 + 1400 + 3200);
  assert.equal(p.workMs, 5 + 1700 + 1500 + 400 + 900);
  assert.deepEqual(p.claimRpcs.map((c) => c.name), ["claim", "begin"]);
});

test("m0: missing stage data is reported as null/unattributed, never invented", () => {
  const p = receiptPhases({ detectedAtMs: 1000, printedAtMs: 5000, claimStartMs: 2000, claimEndMs: 3000, sendStartMs: 3100, sendEndMs: 4900 });
  assert.equal(p.signInMs, null);
  assert.equal(p.sshHandshakeAndServeStartMs, null);
  assert.equal(p.claimMs, 1000);
  assert.equal(p.totalFromDetectMs, 4000);
  assert.equal(p.unattributedMs, 4000 - (1000 + 100 + 100), "only the measured claim and the two gaps are named; the rest stays unattributed");
});

test("m0: timedRpc records every call and returns the result or rethrows the error unchanged", async () => {
  const log = [];
  const rpc = timedRpc(async (n) => { if (n === "bad") throw new Error("boom"); return { ok: n }; }, log);
  assert.deepEqual(await rpc("a", {}), { ok: "a" });
  await assert.rejects(() => rpc("bad", {}), /boom/);
  assert.deepEqual(log.map((c) => c.name), ["a", "bad"]);
  assert.ok(log.every((c) => Number.isFinite(c.ms)));
  assert.equal(timedRpc(null, log), null);
});

test("m0: a printed invoice carries phases and the claim RPCs in the print log; behaviour unchanged", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const rpcLog = [];
  const r = await runCycle({ ...h.deps, rpcLog, detectedAt: "2026-12-05T07:09:58.500Z", startup: { processStartedAtMs: Date.now(), mainAtMs: Date.now(), signInMs: 12 } });
  assert.equal(r.printed.length, 1);
  const ph = r.printed[0].timings.phases;
  assert.ok(ph && typeof ph.totalFromDetectMs === "number" && typeof ph.coldStartMs === "number");
  assert.equal(ph.signInMs, 12);
  assert.equal(r.failed.length + r.inDoubt.length, 0);
});

test("m1: resident rpc signs in once, keeps the session warm, refreshes by age, retries once after a 401, and wipes the identity from env", async () => {
  const env = { TOBACCO_SUPABASE_PUBLIC_KEY: "k", ACCOUNTING_WORKER_EMAIL: "w@x", ACCOUNTING_WORKER_PASSWORD: "p", SUPABASE_URL: "https://x" };
  let signIns = 0, t = 0, calls = [], failOnce = false;
  const signIn = async (e) => {
    signIns++;
    assert.equal(e.ACCOUNTING_WORKER_EMAIL, "w@x");
    const n = signIns;
    return async (name) => { calls.push([n, name]); if (failOnce) { failOnce = false; throw new Error("claim: HTTP 401 expired"); } return { ok: name }; };
  };
  const prov = createResidentRpc({ env, signIn, now: () => t, maxAgeMs: 1000 });
  assert.equal(env.ACCOUNTING_WORKER_PASSWORD, undefined, "identity leaves process env");
  assert.equal(prov.hasIdentity(), true);
  assert.equal(await prov.warm(), true);
  const rpc = await prov();
  assert.deepEqual(await rpc("a"), { ok: "a" });
  assert.deepEqual(await rpc("b"), { ok: "b" });
  assert.equal(signIns, 1, "one sign-in for many calls");
  failOnce = true;
  assert.deepEqual(await rpc("c"), { ok: "c" });
  assert.equal(signIns, 2, "401 ⇒ one fresh sign-in and one retry");
  t = 5000;
  await rpc("d");
  assert.equal(signIns, 3, "older than max age ⇒ refreshed");
  const bad = createResidentRpc({ env: {}, signIn });
  assert.equal(bad.hasIdentity(), false);
  assert.equal(await bad.warm(), false);
  const other = async () => { const f = createResidentRpc({ env: { TOBACCO_SUPABASE_PUBLIC_KEY: "k", ACCOUNTING_WORKER_EMAIL: "e", ACCOUNTING_WORKER_PASSWORD: "p" }, signIn: async () => async () => { throw new Error("rpc: HTTP 500 boom"); } }); return (await f())("x"); };
  await assert.rejects(other, /HTTP 500/, "non-401 errors are not retried or swallowed");
});

test("m1: --serve answers one JSON line per request with main's own result, survives bad lines, and ends at EOF", async () => {
  const { PassThrough } = await import("node:stream");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-serve-"));
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ retailSypRateFallback: { source: "file", path: "x.json" } }));
  const input = new PassThrough(), output = new PassThrough();
  const lines = [];
  output.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => lines.push(JSON.parse(l))));
  const prov = createResidentRpc({ env: {}, signIn: async () => async () => ({}) });
  const done = serve(input, output, { rpcProvider: prov });
  input.write("not json\n");
  input.write(JSON.stringify({ id: "1", argv: ["--config", cfgFile, "--state-dir", path.join(dir, "state")] }) + "\n");
  input.write(JSON.stringify({ id: "2", op: "warm" }) + "\n");
  input.end();
  await done;
  await new Promise((r) => setImmediate(r));
  assert.equal(lines[0].ready, true);
  assert.equal(lines[1].code, 2, "bad request does not kill the loop");
  assert.equal(lines[2].id, "1");
  assert.equal(lines[2].summary.status, "refused_retail_syp_fallback_forbidden", "same protections as the one-shot process");
  assert.equal(lines[3].warm, false);
});

test("resident: a plan request wakes the ledger connection, and never fails because of it", async () => {
  const env = { TOBACCO_SUPABASE_PUBLIC_KEY: "k", ACCOUNTING_WORKER_EMAIL: "e", ACCOUNTING_WORKER_PASSWORD: "p", SUPABASE_URL: "https://x.test/" };
  const { createResidentRpc } = require("../workers/edari-autoprint.js");
  const p = createResidentRpc({ env, signIn: async () => assert.fail("no sign-in") });
  const urls = [];
  await p.touch(async (u, o) => { urls.push(u); assert.equal(o.headers.apikey, "k"); return { text: async () => "" }; });
  await p.touch(async () => { throw new Error("offline"); });
  assert.deepEqual(urls, ["https://x.test/auth/v1/health"]);
});

test("--new-invoice: the 10-minute deletion pass waits for an idle cycle, at most twice the period", async () => {
  const { main, LOG_SCHEMA: PLOG } = require("../workers/edari-autoprint.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-np-"));
  const write = (n, o) => fs.writeFileSync(path.join(dir, n), JSON.stringify(o));
  write("modes.json", modes().modes);
  write("sync-state.json", { version: 1, baselinedAt: "2026-12-01T00:00:00Z", cursor: "2026-12-05T10:00:00+03:00", fingerprints: {} });
  write("c.json", { alias: "edari2026" });
  const plan = async (minutesAgo, ...extra) => {
    write("print-log.json", { schema: PLOG, entries: {}, lastFullPassAt: new Date(Date.now() - minutesAgo * 60000).toISOString() });
    return (await main(["--plan", "--config", path.join(dir, "c.json"), "--state-dir", dir, "--modes", path.join(dir, "modes.json"), ...extra])).plan;
  };
  assert.equal((await plan(12)).fullPass, true);
  assert.equal((await plan(12, "--new-invoice")).fullPass, false);
  assert.equal((await plan(21, "--new-invoice")).fullPass, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
