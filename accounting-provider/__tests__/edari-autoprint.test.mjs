// عامل الطباعة الآلية للإداري: بيانات وهمية فقط، بلا طابعة وبلا شبكة وبلا قاعدة بيانات.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runCycle, main, FLAG_NAME, INCREMENTAL_QUERIES, FULL_QUERIES, BASELINE_QUERIES, createRemoteReceiptDispatch, classifyRemoteReceipt, receiptRequestId, snapshotPlan, acceptPreTaken, createSnapshotTaker, PRETAKEN_MAX_AGE_MS } = require("../workers/edari-autoprint.js");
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
  accounts_raw: [{ Seq: 700, Num: "1", Name1: "زبون وهمي", Tot1: 100, Tot2: 0 }],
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
function memLedger({ supabasePrintAuto = "edari" } = {}) {
  const rows = new Map();
  const calls = [];
  const rpc = async (name, a) => {
    calls.push(name);
    const k = `${a.p_emitter}|${a.p_provider}|${a.p_doc_type}|${a.p_doc_id}`;
    if (name === "accounting_emitter_claim") {
      if (supabasePrintAuto !== a.p_provider) return { emit: false, reason: "suppress_inactive_provider" };
      if (a.p_migrated !== false) return { emit: false, reason: "suppress_migrated" };
      const r = rows.get(k);
      if (r) return { emit: false, reason: r.confirmed ? "already_emitted" : r.started ? "in_doubt" : "in_progress" };
      rows.set(k, { token: a.p_token, started: false, confirmed: false });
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
  return { rpc, rows, calls };
}

function harness({ flag = true, print = true, ledgerMode = "enforce", modesLoaded = modes(), ledger = memLedger(), snaps = [], failTimes = 0, fallback = null, windowStart = "2026-12-05T06:00:00Z" } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-autoprint-"));
  if (flag) fs.writeFileSync(path.join(stateDir, FLAG_NAME), "");
  const printed = [];
  let fails = failTimes;
  const queue = [...snaps];
  const snapshotCalls = [];
  const deps = {
    mapping: MAPPING, modesLoaded, edariAccess: ACCESS, stateDir, printRequested: print, ledgerMode, rpc: ledger.rpc,
    retailSypRateFallback: fallback,
    // بداية نافذة التشغيل (وقت ملف التفعيل) قابلة للحقن: الاختبارات القديمة تفتحها عند التحويل.
    statFlag: () => { const t = Date.parse(h.windowStart); return { birthtimeMs: t, mtimeMs: t }; },
    takeSnapshot: async (req) => { snapshotCalls.push(req); const raw = queue.shift(); assert.ok(raw, "unexpected snapshot"); return { raw, ref: { ...REF, ...raw } }; },
    dispatch: {
      a4: async (artifact) => { if (fails-- > 0) throw new Error("printer offline"); printed.push(["a4", path.basename(artifact)]); return { job: printed.length }; },
      receipt: async (artifact) => { if (fails-- > 0) throw new Error("printer offline"); printed.push(["receipt", path.basename(artifact)]); return { job: printed.length }; },
    },
    now: () => new Date("2026-12-05T07:10:00Z"),
  };
  const h = { windowStart };
  return { h, deps, stateDir, printed, ledger, snapshotCalls, push: (...r) => queue.push(...r), cycle: () => runCycle(deps) };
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
  assert.equal(receipt.Description, "-");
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
  assert.match(run, /function Invoke-AutoPrintCycle \{\s*param\(\[string\]\$SnapshotDir = '', \[string\]\$DetectedAt = ''\)\s*\$doPrint = \[bool\]/);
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
  assert.match(run, /\$results = @\(Invoke-AutoPrintCycle -SnapshotDir \$snapDir -DetectedAt \$detectedAt\) \}[\s\S]{0,900}\$lastCycle\.Restart\(\)/);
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
  assert.match(snap, /'freeze', 'autoprint'\)\]\[string\]\$Profile/);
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

// ---- نافذة التشغيل (طلب المالك 2026-12-10 19:05Z): لا ورق آلي لفاتورة اكتمل حفظها قبل بدء النافذة ----
test("window: an invoice whose save completed before the window opened is never auto-printed (manual reprint only), whatever its age", async () => {
  // حُفظت 07:00:00Z والنافذة فُتحت بعدها بثانية واحدة؛ ثم بعدها بساعات.
  for (const windowStart of ["2026-12-05T07:00:01Z", "2026-12-05T07:09:00Z"]) {
    const h = harness({ snaps: [baselineRaw()], windowStart });
    await h.cycle();
    h.push(incRaw([sale(2)]));
    const r = await h.cycle();
    assert.equal(r.printMode, "print");
    assert.equal(r.windowStartAt, new Date(windowStart).toISOString());
    assert.deepEqual(h.printed, [], windowStart);
    assert.deepEqual(r.printed, []);
    assert.deepEqual(h.ledger.calls, [], "no claim at all: the ledger is never touched for a pre-window invoice");
    assert.equal(r.beforeWindow.length, 1);
    assert.equal(r.beforeWindow[0].docId, "2");
    assert.equal(Date.parse(r.beforeWindow[0].savedCompleteAt), Date.parse("2026-12-05T07:00:00Z"));
    assert.equal(r.beforeWindow[0].action, "manual_reprint_only");
    assert.equal(r.suppressed.saved_before_window, 1);
    // ولا تُطبع لاحقاً في أي دورة.
    h.push(incRaw([], "2026-12-05T10:07:00+03:00"));
    await h.cycle();
    assert.deepEqual(h.printed, []);
  }
});

test("window: save completion (latest DtCreated/DtModified), not save start nor detection, decides", async () => {
  // بدأ الحفظ داخل النافذة (DtCreated 06:59:40Z) واكتمل 07:00Z ⇒ تُطبع، والزمن يُقاس من الاكتمال.
  const h = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T06:59:30Z" });
  await h.cycle();
  h.push(incRaw([sale(2, {}, { DtCreated: "2026-12-05T09:59:40+03:00", DtModified: "2026-12-05T10:00:00+03:00" })]));
  const r = await h.cycle();
  assert.equal(h.printed.length, 1);
  assert.equal(Date.parse(r.printed[0].timings.savedCompleteAt), Date.parse("2026-12-05T07:00:00Z"));
  assert.equal(r.printed[0].timings.fromSaveCompleteMs, 600000);
  assert.equal(r.printed[0].timings.fromSaveStartMs, 620000);
  // والعكس: اكتشاف بعد النافذة لا يكفي إن اكتمل الحفظ قبلها.
  const h2 = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T07:00:30Z" });
  await h2.cycle();
  h2.push(incRaw([sale(2, {}, { DtCreated: "2026-12-05T09:59:00+03:00", DtModified: "2026-12-05T10:00:00+03:00" })]));
  const r2 = await runCycle({ ...h2.deps, detectedAt: "2026-12-05T07:09:59Z" });
  assert.deepEqual(h2.printed, []);
  assert.equal(r2.suppressed.saved_before_window, 1);
});

test("window: an old invoice edited after the window opened stays manual-only (creation predates the window)", async () => {
  // أُنشئت 06:00Z قبل النافذة (06:30Z) ثم عُدِّلت 07:00Z داخلها ⇒ لا ورق آلي؛ إعادة طباعة يدوية فقط.
  const h = harness({ snaps: [baselineRaw()], windowStart: "2026-12-05T06:30:00Z" });
  await h.cycle();
  h.push(incRaw([sale(2, {}, { DtCreated: "2026-12-05T09:00:00+03:00", DtModified: "2026-12-05T10:00:00+03:00" })]));
  const r = await h.cycle();
  assert.deepEqual(h.printed, []);
  assert.equal(r.suppressed.saved_before_window, 1);
  assert.equal(r.beforeWindow.length, 1);
  assert.equal(r.beforeWindow[0].action, "manual_reprint_only");
  assert.equal(Date.parse(r.beforeWindow[0].createdAt), Date.parse("2026-12-05T06:00:00Z"));
  assert.equal(Date.parse(r.beforeWindow[0].savedCompleteAt), Date.parse("2026-12-05T07:00:00Z"));
  // ولا تعود في الدورة التالية (نفس البصمة) ولا تُطبع.
  h.push(incRaw([sale(2, {}, { DtCreated: "2026-12-05T09:00:00+03:00", DtModified: "2026-12-05T10:00:00+03:00" })]));
  const r2 = await h.cycle();
  assert.deepEqual(h.printed, []);
  assert.equal(r2.printed.length, 0);
});

test("window: an invoice inside the window prints exactly once; a watcher restart (flag re-created later) never reprints it", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  assert.equal((await h.cycle()).printed.length, 1);
  // إعادة تشغيل المراقب وإعادة إنشاء ملف التفعيل: النافذة الجديدة بعد الفاتورة، والسجل يمنع التكرار أصلاً.
  h.h.windowStart = "2026-12-05T07:08:00Z";
  h.push(incRaw([sale(2)], "2026-12-05T10:06:00+03:00"));
  const again = await h.cycle();
  h.push(fullRaw([H1, H2]));
  const full = await h.cycle();
  assert.equal(h.printed.length, 1);
  assert.deepEqual(again.printed, []);
  assert.deepEqual(full.printed, []);
  assert.equal([...h.ledger.rows.values()].filter((x) => x.confirmed).length, 1);
});

test("window: a failed print whose invoice predates a re-opened window is abandoned to manual print, not retried", async () => {
  const h = harness({ snaps: [baselineRaw()], failTimes: 1 });
  await h.cycle();
  h.push(incRaw([sale(2)]));
  assert.equal((await h.cycle()).failed.length, 1);
  h.h.windowStart = "2026-12-05T07:05:00Z";
  h.push(fullRaw([H1, H2]));
  const r = await h.cycle();
  assert.deepEqual(h.printed, []);
  assert.equal(r.retried, 0);
  assert.deepEqual(r.abandoned.map((a) => [a.key, a.reason]), [["edari:2", "saved_before_window_manual_print_needed"]]);
  h.push(fullRaw([H1, H2]));
  const later = await h.cycle();
  assert.equal(later.retried, 0);
  assert.deepEqual(h.printed, []);
});

test("window: an unreadable flag time or an invoice without a save time ⇒ nothing printed", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  h.deps.statFlag = () => { throw new Error("EBUSY"); };
  await h.cycle();
  h.push(incRaw([sale(2)]));
  const r = await h.cycle();
  assert.ok(r.dryRunReasons.includes("flag_unreadable"));
  assert.equal(r.printMode, "dry_run");
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.ledger.calls, []);

  const h2 = harness({ snaps: [baselineRaw()] });
  await h2.cycle();
  h2.push(incRaw([sale(2, {}, { DtCreated: null, DtModified: null })]));
  const r2 = await h2.cycle();
  assert.deepEqual(h2.printed, []);
  assert.deepEqual(h2.ledger.calls, []);
});

test("window: a lost connection (snapshot throws) loses no invoice and duplicates none", async () => {
  const h = harness({ snaps: [baselineRaw()] });
  await h.cycle();
  const syncFile = path.join(h.stateDir, "sync-state.json");
  const before = fs.readFileSync(syncFile, "utf8");
  const take = h.deps.takeSnapshot;
  h.deps.takeSnapshot = async () => { throw new Error("connection closed"); };
  await assert.rejects(h.cycle(), /connection closed/);
  assert.equal(fs.readFileSync(syncFile, "utf8"), before, "cursor not advanced while disconnected");
  h.deps.takeSnapshot = take;
  h.push(incRaw([sale(2)]));
  assert.equal((await h.cycle()).printed.length, 1);
  h.push(incRaw([sale(2)], "2026-12-05T10:06:00+03:00"));
  await h.cycle();
  assert.equal(h.printed.length, 1);
});

test("window: the watcher's log writer tolerates readers and locks (shared append, retries, never throws, keeps lines)", () => {
  const run = fs.readFileSync(new URL("../../tools/edari-read/run-edari-autoprint.ps1", import.meta.url), "utf8");
  assert.ok(/^[\x00-\x7F]*$/.test(run), "ASCII only (PS 5.1)");
  const fn = run.match(/function Write-WorkerLog\([\s\S]*?\n\}/)[0];
  assert.doesNotMatch(fn, /Add-Content/);
  assert.match(fn, /\[System\.IO\.FileShare\]::ReadWrite/);
  assert.match(fn, /\[System\.IO\.FileMode\]::Append/);
  assert.match(fn, /\$delays = @\(50, 100, 200, 400, 800\)/);
  assert.match(fn, /\$script:pendingLog\.Clear\(\)/);
  assert.match(fn, /\} catch \{/);
  assert.doesNotMatch(fn, /throw/);
  assert.doesNotMatch(run.replace(fn, ""), /Add-Content[^\n]*\$logFile/);
});
