// عامل الطباعة الآلية للإداري: بيانات وهمية فقط، بلا طابعة وبلا شبكة وبلا قاعدة بيانات.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runCycle, main, FLAG_NAME, INCREMENTAL_QUERIES, FULL_QUERIES, BASELINE_QUERIES, createRemoteReceiptDispatch, classifyRemoteReceipt, receiptRequestId } = require("../workers/edari-autoprint.js");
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

function harness({ flag = true, print = true, ledgerMode = "enforce", modesLoaded = modes(), ledger = memLedger(), snaps = [], failTimes = 0, fallback = null } = {}) {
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
  assert.match(run, /function Invoke-AutoPrintCycle \{\s*\$doPrint = \[bool\]/);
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
  assert.match(run, /\$results = @\(Invoke-AutoPrintCycle\)[\s\S]{0,400}\$lastCycle\.Restart\(\)/);
  assert.match(run, /\[ValidateRange\(250, 10000\)\]\[int\]\$PollMilliseconds = 500/);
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

test("autoprint scoped snapshot: a normal cycle reads only the changed invoices' accounts, items and full account ledgers; baseline/full/opt-out keep the old reads; missing reference tables fail closed", async () => {
  const { createSnapshotTaker, SCOPED_QUERIES } = require("../workers/edari-autoprint.js");
  assert.deepEqual(SCOPED_QUERIES, ["lines_watermark", "invoice_heads_changed", "invoice_lines_changed"]);
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-scoped-"));
  let n = 0;
  const calls = [];
  // يحاكي edari-snapshot.ps1: يكتب لقطة بالجداول المطلوبة في -Query، ويضيف جداول المرجع المحصورة لملف autoprint_scoped.
  const fakeRun = (drop = []) => (exe, args) => {
    calls.push(args);
    const at = (k) => args[args.indexOf(k) + 1];
    const names = at("-Query").split(",");
    if (at("-Profile") === "autoprint_scoped") names.push("accounts_raw", "items_raw", "ledger_raw");
    const dir = path.join(outRoot, `snap-${++n}`);
    fs.mkdirSync(dir);
    const queries = {};
    for (const q of names.filter((x) => !drop.includes(x))) { queries[q] = { rows: 0 }; fs.writeFileSync(path.join(dir, `${q}.json`), "[]"); }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", finishedAt: new Date().toISOString(), queries }));
    return { status: 0, stdout: `${dir}\n` };
  };
  const arg = (a, k) => a[a.indexOf(k) + 1];
  try {
    const take = createSnapshotTaker({ alias: "edari2026", outRoot, run: fakeRun() });
    const s = await take({ baseline: false, cursor: 41, fullPass: false });
    let a = calls.at(-1);
    assert.equal(arg(a, "-Profile"), "autoprint_scoped");
    assert.equal(arg(a, "-Since"), "41");
    assert.equal(arg(a, "-Query"), SCOPED_QUERIES.join(","));
    for (const t of ["accounts_raw", "items_raw", "ledger_raw", "invoice_lines_changed"]) assert.ok(Array.isArray(s.raw[t]), t);
    s.cleanup();
    assert.equal(fs.readdirSync(outRoot).length, 0, "snapshot removed after the cycle");

    await take({ baseline: false, cursor: 41, fullPass: true });
    a = calls.at(-1);
    assert.equal(arg(a, "-Profile"), "incremental");
    assert.equal(arg(a, "-Query"), FULL_QUERIES.join(","));

    await take({ baseline: true, cursor: 0, fullPass: true });
    assert.equal(arg(calls.at(-1), "-Profile"), "fingerprint");
    assert.equal(arg(calls.at(-1), "-Query"), BASELINE_QUERIES.join(","));

    const off = createSnapshotTaker({ alias: "edari2026", outRoot, run: fakeRun(), scoped: false });
    await off({ baseline: false, cursor: 7, fullPass: false });
    assert.equal(arg(calls.at(-1), "-Profile"), "incremental");
    assert.equal(arg(calls.at(-1), "-Query"), INCREMENTAL_QUERIES.join(","));

    for (const t of ["ledger_raw", "accounts_raw", "items_raw"]) {
      const before = fs.readdirSync(outRoot).length;
      const bad = createSnapshotTaker({ alias: "edari2026", outRoot, run: fakeRun([t]) });
      await assert.rejects(bad({ baseline: false, cursor: 7, fullPass: false }), new RegExp(`scoped ${t} missing`));
      assert.equal(fs.readdirSync(outRoot).length, before, `${t}: refused snapshot is not left on disk`);
    }
  } finally {
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
});

test("autoprint scoped snapshot: the PowerShell profile reads reference tables only for the changed keys, through parameterised templates without password columns", () => {
  const root = new URL("../../", import.meta.url);
  const ps = fs.readFileSync(new URL("tools/edari-read/edari-snapshot.ps1", root), "utf8");
  assert.match(ps, /autoprint_scoped/);
  assert.ok(/^[\x00-\x7F]*$/.test(ps), "edari-snapshot.ps1 stays ASCII");
  const dir = new URL("tools/edari-read/queries/scoped/", root);
  const want = { "accounts_by_seq.sql": /FROM File11n WHERE Seq IN \(\?\)/, "items_by_seq.sql": /FROM File13n WHERE Seq IN \(\?\)/, "ledger_by_acc.sql": /FROM File12n WHERE Acc IN \(\?\)/ };
  for (const [f, re] of Object.entries(want)) {
    const sql = fs.readFileSync(new URL(f, dir), "utf8");
    assert.match(sql, re, f);
    assert.doesNotMatch(sql, /pass/i, f);
    assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|create)\b/i, f);
  }
});
