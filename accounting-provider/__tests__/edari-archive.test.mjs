// مصدر الإداري لعامل أرشفة Drive + تيليغرام (workers/edari-archive.js) — Drive وEdge والدفتر وهمية بالذاكرة،
// وفواتير إداري مصطنعة. بلا شبكة ولا بيانات زبائن حقيقية.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const EA = require("../workers/edari-archive.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");
const DA = path.join(path.dirname(require.resolve("../workers/edari-archive.js")), "..", "..", "tools", "drive-invoice-archive");
const { fingerprints } = require("../adapters/edari-odbc/normalize.js");
const fakes = require(path.join(DA, "__tests__", "fakes.cjs"));
const { createStore } = require(path.join(DA, "lib", "store.js"));
const { createDrive } = require(path.join(DA, "lib", "drive.js"));
const { createEdge } = require(path.join(DA, "lib", "edge.js"));
const { paperFor } = require(path.join(DA, "..", "manual-a4-print", "lib", "paper.js"));

const CUTOVER = "2026-12-05T00:00:00Z";
const RW = { read: { verified: true, method: "test-only", evidence: "fixture" } };
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const MAPPING = { books: mappingFile.books, print: PRINT, dailyMovement: mappingFile.dailyMovement };

function modes({ archive = "edari", telegram = "edari" } = {}) {
  const m = modesLib.defaultModes();
  if (archive === "ameen") return { state: "ok", modes: modesLib.validateModes(m, RW) };
  const e = { primary: "edari", shadow: null, cutoverAt: CUTOVER, approvedBy: "owner", approvedAt: "2026-12-01T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "reprint", "archive"]) m.domains[d] = { ...e };
  m.domains.telegram = telegram === "edari" ? { ...e } : { primary: telegram, shadow: null };
  return { state: "ok", modes: modesLib.validateModes(m, RW) };
}

const REF = {
  items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر سليم أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }],
  accounts_raw: [{ Seq: 700, Num: "2210258", Name1: "محل تجريبي", Address: "0991000000", SubCount: 0, Acur: 0, Tot1: 1500, Tot2: 1000 }],
};
// Book 1 = دفتر الجملة («مبيعات»)، Book 0 = دفتر المفرق («مبيعات مركز»، الكاشير).
const head = (seq, o = {}) => ({ Seq: seq, Num: 100 + seq, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (seq, o = {}) => ({ Seq: seq * 10, BillSeq: seq, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-05T09:15:00+03:00", DtModified: null, Version: 1, ...o });
function full(docs, ledgerRaw = []) {
  return { lines_watermark: [{ MaxCreated: "2026-12-05T09:15:00+03:00", MaxModified: null }], invoice_heads_raw: docs.map((d) => d.h), invoice_lines_changed: docs.flatMap((d) => d.l), ledger_raw: ledgerRaw, ...REF };
}
const HIST = { h: head(1, { Date: "2026-11-20T00:00:00+03:00" }), l: [line(1, { DtCreated: "2026-11-20T10:00:00+03:00" })] };
const W = { h: head(2), l: [line(2)] };
const RETAIL = { h: head(3, { Book: 0 }), l: [line(3, { Book: 0 })] };
const MIGRATED = { h: head(4, { remarks: "أمين مبيعات 5512" }), l: [line(4)] };
const BEFORE = { h: head(5, { Date: "2026-12-04T00:00:00+03:00" }), l: [line(5, { DtCreated: "2026-12-04T11:00:00+03:00" })] };

// دفتر مُصدِرات وهمي بدلالة accounting_emitter_claim/begin_effect/finish: سطر فريد لكل (emitter, provider, doc_type, doc_id).
function fakeLedger({ m43 = false } = {}) {
  const rows = new Map();
  const calls = [];
  const key = (a) => `${a.p_emitter}|${a.p_provider}|${a.p_doc_type}|${a.p_doc_id}`;
  async function rpc(name, a) {
    calls.push([name, a]);
    if (name === "accounting_emitter_claim") {
      if (a.p_migrated !== false) return { emit: false, reason: "suppress_migrated" };
      // كالخادم: تاريخ محاسبي قبل يوم التحويل (دمشق) ⇒ رفض حتى لو أُنشئ المستند بعده.
      // بعد الهجرة 43: الأرشيف وتيليغرام بوقت الإنشاء وحده (الطباعة على شرط التاريخ).
      if (!(m43 && ["archive", "telegram"].includes(a.p_emitter)) && a.p_doc_date < "2026-12-05") return { emit: false, reason: "suppress_historical_date" };
      // كالخادم: وقت إنشاء قبل التحويل ⇒ رفض (coalesce(telegram, invoices) = CUTOVER هنا).
      if (a.p_created_at && Date.parse(a.p_created_at) < Date.parse(CUTOVER)) return { emit: false, reason: "suppress_before_cutover" };
      const r = rows.get(key(a));
      // كالخادم: المفتاح المحاسبي فريد لكل (emitter, doc_type)؛ معرّف آخر بالمفتاح نفسه ⇒ doc_key_conflict.
      if (!r && [...rows].some(([k, x]) => k.startsWith(`${a.p_emitter}|`) && k.split("|")[2] === a.p_doc_type && x.docKey === a.p_doc_key)) return { emit: false, reason: "doc_key_conflict" };
      if (!r) { rows.set(key(a), { token: a.p_token, confirmed: false, started: false, docKey: a.p_doc_key }); return { emit: true, reason: "claimed" }; }
      return { emit: false, reason: r.confirmed ? "already_emitted" : "in_progress" };
    }
    if (name === "accounting_emitter_begin_effect") { const r = rows.get(key(a)); r.started = true; return { go: true, reason: "effect_started" }; }
    if (name === "accounting_emitter_finish") { const r = rows.get(key(a)); if (!r) return "not_claimed"; r.confirmed = true; return "confirmed"; }
    throw new Error(`unexpected rpc ${name}`);
  }
  return { rows, calls, rpc };
}

// كل سيناريوهات هذا الملف تعمل كعامل الإنتاج: لا استدعاء للدفتر قبل أن تتأكد الجلسة في الدورة نفسها (وإلا عومل فشل
// الدخول كدفتر غير متاح). الاختبار الأخير يثبت أن أي سيناريو لم يخالف.
const rpcBeforeConnect = [];

async function setup({ connectFails = () => false, mode = "live", ledgerMode = "enforce", flag = true, loaded = modes(), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-archive-")), ledger = fakeLedger(), cfgExtra = {}, renderer = fakes.createFakeRenderer(),
  wrapDriveFetch = (f) => f, driveTimeoutMs = undefined, wrapEdgeFetch = (f) => f, edgeTimeoutMs = undefined } = {}) {
  const drive = fakes.createFakeDrive();
  const edgeFake = await fakes.createFakeEdge();
  let clock = Date.parse("2026-12-05T12:00:00Z");
  const now = () => clock;
  const logs = [];
  const cfg = EA.edariConfig({ mode, ledgerMode, dataDir, edgeUrl: edgeFake.url, ...cfgExtra });
  const state = { loaded, flag };
  const link = { connects: 0, open: false };
  const connectLedger = async () => { if (connectFails()) throw new Error("worker sign-in failed: HTTP 503"); link.connects += link.open ? 0 : 1; link.open = true; };
  const ledgerRpc = (name, a) => { if (!link.open) rpcBeforeConnect.push(name); return ledger.rpc(name, a); };
  const build = () => {
    link.open = false; // عملية جديدة = جلسة جديدة
    const store = createStore(dataDir, now);
    const driveClient = createDrive({ credentials: { client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-test-secret-value", refresh_token: "1//refresh-token-for-tests-only" }, expectedEmail: cfg.expectedAccountEmail, fetchImpl: wrapDriveFetch(drive.fetchImpl), now, ...(driveTimeoutMs ? { timeoutMs: driveTimeoutMs } : {}) });
    const edge = createEdge({ url: edgeFake.url, secret: edgeFake.state.secret, fetchImpl: wrapEdgeFetch(edgeFake.fetchImpl), host: "TEST", ...(edgeTimeoutMs ? { timeoutMs: edgeTimeoutMs } : {}) });
    const ea = EA.createEdariArchive({ cfg, store, renderer, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => driveClient, edge, rpc: ledgerRpc, connectLedger, log: (e) => logs.push(e), now,
      loadModesFile: () => state.loaded, flagPresent: () => state.flag, mapping: MAPPING });
    return { store, ea };
  };
  let env = build();
  return {
    cfg, drive, edgeFake, ledger, logs, renderer, state, dataDir, link,
    get store() { return env.store; },
    restart() { env = build(); },
    advance(sec) { clock += sec * 1000; },
    baseline(snap) { return env.ea.baseline(snap); },
    cycle(snap) { return env.ea.cycle({ snap, host: "TEST", version: "test" }); },
    backlog(mode, telegramOn) { return env.ea.backlog(mode, telegramOn); },
    listSince(snap, from) { return env.ea.listSince(snap, from); },
    catchUp(snap, list) { return env.ea.catchUp({ snap, list, host: "TEST", version: "test" }); },
  };
}

test("Edari new wholesale invoice: archived and sent once; retail (owner's permanent rule), migrated and pre-cutover never", async () => {
  const t = await setup();
  assert.equal(t.baseline(full([HIST])).status, "baseline");
  const snap = full([HIST, W, RETAIL, MIGRATED, BEFORE]);
  const first = await t.cycle(snap);
  assert.equal(first.status, "ok");
  assert.equal(t.store.jobs().length, 0, "waits stableSeconds before archiving");
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.detect.created, 1);
  const jobs = t.store.jobs();
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.docType, "wholesale_invoice");
  assert.equal(job.status, "notified");
  assert.equal(job.provider, "edari");
  assert.equal(job.edariDocId, "2");
  assert.equal(job.number, "102");
  assert.equal(job.sourceGuid, EA.derivedGuid("invoice", "2"));
  assert.match(job.sourceGuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(job.amount, 620);
  assert.equal(job.editedAt, null);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.match(t.drive.pathOf(t.drive.pdfFiles()[0]), /^OZK Tobacco Archive\/فواتير مبيعات الجملة\/2026\/12\/محل تجريبي \[[0-9a-f]{8}\]\/محل تجريبي - فاتورة رقم 102 - 05-12-2026\.pdf$/);
  assert.equal(t.edgeFake.state.sent.length, 1);
  const claims = t.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").map(([, a]) => `${a.p_emitter}:${a.p_doc_id}:${a.p_doc_key}`);
  assert.deepEqual(claims, ["archive:2:sale:wholesale:102:2026-12-05", "telegram:2:sale:wholesale:102:2026-12-05"]);
  assert.ok([...t.ledger.rows.values()].every((x) => x.confirmed && x.started));
  const skipped = t.store.state.edari.skipped;
  assert.equal(skipped["4"].decision, "suppress_migrated");
  assert.equal(skipped["5"].decision, "suppress_before_cutover");
  assert.equal(skipped["3"], undefined, "retail is simply out of the archive (no record, no message)");
  assert.equal(t.store.state.edari.pending["3"], undefined);
  // الإعداد لا يعيد المفرق ولا يخفّض حدّ الرسائل المستقلة.
  assert.equal(EA.edariConfig({ mode: "live", ledgerMode: "off", dataDir: t.dataDir, edgeUrl: "https://x", retail: true, burstNotifyThreshold: 2 }).burstNotifyThreshold, 1000000);
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.edgeFake.state.sent.length, 1, "no repeat");
});

test("retry after a crash before the sync state was saved: no duplicate file, message or claim", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  const syncFile = path.join(t.dataDir, "edari-sync-state.json");
  const snap = full([HIST, W]);
  await t.cycle(snap);
  const beforeArchive = fs.readFileSync(syncFile);
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.edgeFake.state.sent.length, 1);
  // انقطاع: حالة المزامنة ترجع إلى ما قبل الأرشفة، والعامل يُعاد تشغيله
  fs.writeFileSync(syncFile, beforeArchive);
  t.restart();
  await t.cycle(snap);
  t.advance(300);
  const again = await t.cycle(snap);
  assert.equal(again.detect.created, 0);
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.equal(t.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").length, 2);
});

test("edited invoice ⇒ V2 beside V1 (as the Ameen archive does)", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  await t.cycle(full([HIST, W]));
  const W2 = { h: head(2, { Total: 930 }), l: [line(2, { Quant: 3, DtCreated: "2026-12-05T14:59:00+03:00" })] };
  await t.cycle(full([HIST, W2]));
  t.advance(300);
  const r = await t.cycle(full([HIST, W2]));
  assert.equal(r.detect.created, 1);
  const versions = t.store.jobs().sort((a, b) => a.version - b.version);
  assert.deepEqual(versions.map((j) => [j.edariDocId, j.version, j.changeKind, j.status]), [["2", 1, "new", "notified"], ["2", 2, "edited", "notified"]]);
  assert.equal(t.drive.pdfFiles().length, 2);
  const v2Claims = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_doc_id === "2:v2");
  assert.deepEqual(v2Claims.map(([, a]) => a.p_doc_key), ["sale:wholesale:102:2026-12-05:v2", "sale:wholesale:102:2026-12-05:v2"]);
});

test("owner 2026-12-13: a real edit after activation to an invoice created before 10/12 ⇒ «فاتورة معدّلة» V2 once; a no-op re-save never; migrated never", async () => {
  const t = await setup({ ledger: fakeLedger({ m43: true }) });
  const MIG = { h: head(4, { Date: "2026-11-21T00:00:00+03:00", remarks: "أمين مبيعات 9001" }), l: [line(4, { DtCreated: "2026-11-21T10:00:00+03:00" })] };
  t.baseline(full([HIST, MIG]));
  // إعادة حفظ بلا تغيير في المحتوى (رقم إصدار الأسطر فقط) ⇒ لا شيء.
  const HIST_RESAVED = { h: HIST.h, l: [line(1, { DtCreated: "2026-11-20T10:00:00+03:00", Version: 2 })] };
  await t.cycle(full([HIST_RESAVED, MIG]));
  t.advance(300);
  const r0 = await t.cycle(full([HIST_RESAVED, MIG]));
  assert.equal(r0.detect.created, 0);
  assert.equal(t.store.jobs().length, 0, "unchanged historical invoice is never resent");
  assert.ok(t.logs.some((e) => e.event === "edari_historical_unchanged"));
  // تعديل فعلي: كمية وإجمالي ⇒ V2 «معدّلة» بتاريخها المحاسبي الأصلي ووقت التعديل.
  const HIST2 = { h: head(1, { Date: "2026-11-20T00:00:00+03:00", Total: 930 }), l: [line(1, { Quant: 3, DtCreated: "2026-11-20T10:00:00+03:00", DtModified: "2026-12-05T15:05:30+03:00", Version: 3 })] };
  const MIG2 = { h: head(4, { Date: "2026-11-21T00:00:00+03:00", remarks: "أمين مبيعات 9001", Total: 930 }), l: [line(4, { Quant: 3, DtCreated: "2026-11-21T10:00:00+03:00" })] };
  t.advance(60);
  await t.cycle(full([HIST2, MIG2]));
  t.advance(300);
  const r = await t.cycle(full([HIST2, MIG2]));
  assert.equal(r.detect.created, 1);
  const [job] = t.store.jobs();
  assert.deepEqual([job.edariDocId, job.version, job.changeKind, job.status, job.historicalEdit, job.date], ["1", 2, "edited", "notified", true, "2026-11-20"]);
  assert.equal(job.editedAt, "2026-12-05T12:05:30.000Z");
  assert.equal(t.edgeFake.state.sent.length, 1);
  const cap = t.edgeFake.state.sent[0].caption.replace(/[\u2066-\u2069\u200f]/g, "");
  assert.match(cap, /فاتورة معدّلة/);
  assert.match(cap, /رقم 101/);
  const claims = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_doc_id === "1:v2");
  assert.equal(claims.length, 2);
  assert.ok(claims.every(([, a]) => Date.parse(a.p_created_at) >= Date.parse("2026-12-05T12:00:00Z")), "ledger sees the edit moment, not the original creation");
  assert.equal(t.store.state.edari.skipped["4"].decision, "suppress_migrated", "migrated from Ameen stays suppressed");
  // لا تكرار في الدورات اللاحقة ولا بعد إعادة التشغيل.
  t.restart();
  t.advance(300);
  await t.cycle(full([HIST2, MIG2]));
  assert.equal(t.edgeFake.state.sent.length, 1);
  // تعديل ثانٍ ⇒ V3 عبر المسار العادي.
  const HIST3 = { h: head(1, { Date: "2026-11-20T00:00:00+03:00", Total: 1240 }), l: [line(1, { Quant: 4, DtCreated: "2026-11-20T10:00:00+03:00", Version: 4 })] };
  await t.cycle(full([HIST3, MIG2]));
  t.advance(300);
  await t.cycle(full([HIST3, MIG2]));
  assert.deepEqual(t.store.jobs().map((j) => [j.version, j.status, j.historicalEdit]).sort(), [[2, "notified", true], [3, "notified", true]]);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("flag file absent ⇒ dry run: local PDF only, no Drive, no Telegram, no ledger", async () => {
  const t = await setup({ flag: false });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.mode, "dry-run");
  const [job] = t.store.jobs();
  assert.equal(job.status, "rendered");
  assert.ok(fs.readFileSync(t.store.pdfPath(job.jobId)).subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.equal(t.drive.calls.length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.equal(t.ledger.calls.length, 0);
  assert.ok(t.logs.some((e) => e.event === "edari_dry_run_forced"));
});

test("worker mode dry-run with the flag present stays dry run (both switches are required)", async () => {
  const t = await setup({ mode: "dry-run", flag: true });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.mode, "dry-run");
  assert.equal(t.drive.calls.length, 0);
});

test("archive domain on Ameen ⇒ Edari path idle: no state, no PDF, no network", async () => {
  const t = await setup({ loaded: modes({ archive: "ameen" }) });
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.status, "idle");
  assert.ok(!fs.existsSync(path.join(t.dataDir, "edari-sync-state.json")));
  assert.equal(t.renderer.calls(), 0);
  assert.equal(t.drive.calls.length + t.edgeFake.state.sent.length + t.ledger.calls.length, 0);
  // ملف أوضاع غائب: الإداري fail-closed
  t.state.loaded = { state: "missing", modes: null };
  assert.equal((await t.cycle(full([HIST, W]))).status, "idle");
});

test("no baseline ⇒ nothing is archived (historical invoices are never treated as new)", async () => {
  const t = await setup();
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.status, "needs_baseline");
  assert.equal(t.store.jobs().length, 0);
  assert.throws(() => { t.baseline(full([HIST])); t.baseline(full([HIST])); }, /خط الأساس موجود/);
});

test("Telegram follows its own domain: archive on Edari + telegram on Ameen ⇒ uploaded, not sent", async () => {
  const t = await setup({ loaded: modes({ telegram: "ameen" }) });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.telegram, false);
  assert.equal(t.store.jobs()[0].status, "uploaded");
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.ok(!t.ledger.calls.some(([, a]) => a && a.p_emitter === "telegram"));
});

test("ledger refusal (emitted by the other provider) ⇒ no upload; the job waits for the owner", async () => {
  const ledger = fakeLedger();
  const inner = ledger.rpc;
  ledger.rpc = async (name, a) => (name === "accounting_emitter_claim" ? { emit: false, reason: "already_emitted_other_provider" } : inner(name, a));
  const t = await setup({ ledger });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  const r = await t.cycle(full([HIST, W]));
  assert.equal(r.ledgerBlocked, 1);
  const [job] = t.store.jobs();
  assert.equal(job.status, "rendered");
  assert.equal(job.ownerRetryOnly, true);
  assert.match(job.lastError, /already_emitted_other_provider/);
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("unposted invoice waits; posting it later archives it once", async () => {
  const t = await setup({ ledgerMode: "off" });
  t.baseline(full([HIST]));
  const U = { h: head(2, { UnPosted: true }), l: [line(2)] };
  await t.cycle(full([HIST, U]));
  t.advance(300);
  await t.cycle(full([HIST, U]));
  assert.equal(t.store.jobs().length, 0);
  await t.cycle(full([HIST, W]));
  t.advance(300);
  await t.cycle(full([HIST, W]));
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("an invoice deleted while waiting for stability is never archived or sent", async () => {
  const t = await setup({ ledgerMode: "off" });
  t.baseline(full([HIST]));
  const r1 = await t.cycle(full([HIST, W]));
  assert.equal(t.store.jobs().length, 0, "still waiting for stability");
  const r2 = await t.cycle(full([HIST]));
  assert.equal(r2.detect.outcomes.deleted_pending, 1);
  t.advance(300);
  await t.cycle(full([HIST]));
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.ok(r1);
});

test("an invoice emptied of its lines while waiting (head kept, unposted) never archives its old copy (Codex 7b019dfc)", async () => {
  const t = await setup({ ledgerMode: "off" });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  const EMPTY = { h: head(2, { Total: 0, UnPosted: true }), l: [] };
  const r = await t.cycle(full([HIST, EMPTY]));
  assert.equal(r.detect.outcomes.pending_superseded, 1, JSON.stringify(r.detect.outcomes));
  t.advance(300);
  await t.cycle(full([HIST, EMPTY]));
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.equal(t.drive.pdfFiles().length, 0);
  // يعود بأسطره مرحّلاً ⇒ يُقيَّم من جديد ويُؤرشف مرة واحدة بالنسخة الحالية.
  await t.cycle(full([HIST, W]));
  t.advance(300);
  await t.cycle(full([HIST, W]));
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("config: approved Google account only, live needs edgeUrl, unknown ledger mode refused", () => {
  assert.throws(() => EA.edariConfig({ expectedAccountEmail: "other@gmail.com" }), /الحساب المعتمد/);
  assert.throws(() => EA.edariConfig({ mode: "live" }), /edgeUrl/);
  assert.throws(() => EA.edariConfig({ ledgerMode: "maybe" }), /ledgerMode/);
  assert.equal(EA.edariConfig({}).mode, "dry-run");
  assert.equal(EA.effectiveMode("live", false), "dry-run");
  assert.equal(EA.effectiveMode("live", true), "live");
  assert.match(EA.FLAG_FILE.replace(/\\/g, "/"), /OZK-TOBACCO\/EdariArchive\/archive-enabled\.flag$/);
});

// ─── السندات واللحاق وفحص المحتوى (2026-12-12) ───────────────────────────────
// دليل مصغّر: صندوق الدولار 132 (cashboxGroups) وصندوق الليرة 134 والصندوق 136، والزبون 700 ومورد.
// الزبون 700 هنا بلا عملة حساب كما كان قبل 2026-12-15 (رصيد السند غير متاح)، كي تبقى اختبارات السندات كما هي؛
// اختبار رصيد السند يضبط Acur صراحةً.
const V_ACCOUNTS = [
  ...REF.accounts_raw.map(({ Acur, ...a }) => a), // eslint-disable-line no-unused-vars
  { Seq: 20, Num: "132", Name1: "صندوق عمر $", Acur: 0, Tot1: 0, Tot2: 0, SubCount: 0 },
  { Seq: 88, Num: "136", Name1: "صندوق مبيعات المركز $", Acur: 0, Tot1: 0, Tot2: 0, SubCount: 0 },
  { Seq: 419, Num: "2211064", Name1: "مورد تجريبي", Acur: 0, Tot1: 500, Tot2: 900, SubCount: 0 },
];
let vSeq = 5000;
const VL = (o) => ({ Seq: ++vSeq, Num: 0, Date: "2026-12-05T00:00:00+03:00", Acc: 0, Two: 0, Dept: false, Am: 0, Equal: 1, Curr: 0, BillKind: 0, BillSeq: 0, BillNum: 0, Exp1: "", Remarks: "", UnPosted: false, DtCreated: "2026-12-05T10:00:00+03:00", DtModified: null, ...o });
const vPair = (num, box, party, receipt, am, o = {}) => [
  VL({ Num: num, Acc: box, Two: party, Dept: receipt, Am: am, ...o }),
  VL({ Num: num, Acc: party, Two: box, Dept: !receipt, Am: am, ...o }),
];
const OLD_V = () => vPair(11300, 20, 700, true, 5, { Date: "2026-11-20T00:00:00+03:00", DtCreated: "2026-11-20T10:00:00+03:00" });
const RECEIPT_V = () => vPair(11340, 20, 700, true, 250, { Remarks: "دفعة نقدية" });
const PAYMENT_V = () => vPair(11341, 20, 419, false, 400);
const TRANSFER_V = () => vPair(11342, 20, 88, false, 30);
const MIGRATED_V = () => vPair(11343, 20, 700, true, 7, { Remarks: "AMN-CE-8410" });
function vsnap(docs, ledgerRaw) {
  return { ...full(docs, ledgerRaw), accounts_raw: V_ACCOUNTS };
}

test("Edari vouchers: receipt and payment archived and sent once with their own types; transfer and migrated never", async () => {
  const t = await setup();
  t.baseline(vsnap([HIST], OLD_V()));
  const snap = vsnap([HIST], [...OLD_V(), ...RECEIPT_V(), ...PAYMENT_V(), ...TRANSFER_V(), ...MIGRATED_V()]);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 0, "waits stableSeconds");
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.detect.created, 2);
  const jobs = t.store.jobs().sort((a, b) => Number(a.number) - Number(b.number));
  assert.deepEqual(jobs.map((j) => [j.number, j.docType, j.status, j.amount, j.currencyIso]), [
    ["11340", "receipt", "notified", 250, "USD"],
    ["11341", "payment_voucher", "notified", 400, "USD"],
  ]);
  assert.ok(jobs.every((j) => j.contentChecked > 0));
  const paths = t.drive.pdfFiles().map((f) => t.drive.pathOf(f)).sort();
  assert.ok(paths.some((x) => x.startsWith("OZK Tobacco Archive/سندات القبض/")));
  assert.ok(paths.some((x) => x.startsWith("OZK Tobacco Archive/سندات الدفع/")));
  assert.equal(t.edgeFake.state.sent.length, 2);
  const claims = t.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").map(([, a]) => `${a.p_emitter}:${a.p_doc_type}:${a.p_doc_id}`).sort();
  assert.deepEqual(claims, ["archive:payment_voucher:voucher:11341", "archive:receipt:voucher:11340", "telegram:payment_voucher:voucher:11341", "telegram:receipt:voucher:11340"]);
  assert.equal(t.store.state.edari.vouchers.skipped["11343"].decision, "migrated");
  assert.equal(t.store.state.edari.vouchers.skipped["11342"], undefined, "a transfer is not a voucher (no record)");
  // لا تكرار في الدورات اللاحقة ولا بعد إعادة التشغيل.
  t.restart();
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 2);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("owner 2026-12-13: a real edit after activation to a voucher created before 10/12 ⇒ «سند معدّل» V2 once; re-saved rows (new Seq) never", async () => {
  const t = await setup({ ledger: fakeLedger({ m43: true }) });
  t.baseline(vsnap([HIST], OLD_V()));
  // OLD_V() يعيد الأسطر بأرقام Seq جديدة: إعادة حفظ بلا تغيير ⇒ لا شيء.
  await t.cycle(vsnap([HIST], OLD_V()));
  t.advance(300);
  await t.cycle(vsnap([HIST], OLD_V()));
  assert.equal(t.store.jobs().length, 0);
  assert.ok(t.logs.some((e) => e.event === "edari_voucher_historical_unchanged"));
  const editedRows = vPair(11300, 20, 700, true, 9, { Date: "2026-11-20T00:00:00+03:00", DtCreated: "2026-11-20T10:00:00+03:00" });
  const EDITED = () => editedRows;
  await t.cycle(vsnap([HIST], EDITED()));
  t.advance(300);
  const r = await t.cycle(vsnap([HIST], EDITED()));
  assert.equal(r.detect.created, 1);
  const [job] = t.store.jobs();
  assert.deepEqual([job.number, job.docType, job.version, job.changeKind, job.status, job.historicalEdit, job.amount], ["11300", "receipt", 2, "edited", "notified", true, 9]);
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.match(t.edgeFake.state.sent[0].caption.replace(/[\u2066-\u2069\u200f]/g, ""), /سند معدّل/);
  t.restart();
  t.advance(300);
  await t.cycle(vsnap([HIST], EDITED()));
  assert.equal(t.edgeFake.state.sent.length, 1, "no resend");
  // تعديل ثانٍ ⇒ V3 يبقى «تاريخياً»: لا يرفضه شرط وقت الإنشاء ولا الدفتر (Codex P1 على 1913b970).
  const edited3 = vPair(11300, 20, 700, true, 12, { Date: "2026-11-20T00:00:00+03:00", DtCreated: "2026-11-20T10:00:00+03:00" });
  await t.cycle(vsnap([HIST], edited3));
  t.advance(300);
  await t.cycle(vsnap([HIST], edited3));
  const v3 = t.store.jobs().find((j) => j.version === 3);
  assert.ok(v3 && v3.status === "notified" && v3.historicalEdit === true, JSON.stringify(t.store.jobs().map((j) => [j.version, j.status])));
  assert.equal(t.edgeFake.state.sent.length, 2);
});

// ─── «وحدة السندات» (ForBill=2) إلى الأرشفة وتيليغرام (قرار المالك 2026-12-14: الجديد فقط بلا لحاق) ─────────────
// أسماء وهمية. سند الوحدة = أسطر قيد يحمل ForBill 2 ونوع السند (1 قبض، 2 دفع) ورقم السند في BillNum.
const UV = (num, voucherNo, party, receipt, am, o = {}) => vPair(num, 20, party, receipt, am,
  { ForBill: 2, BillKind: receipt ? 1 : 2, BillSeq: 9000 + voucherNo, BillNum: voucherNo, ...o });
const UNIT_OLD = () => UV(11520, 150, 700, true, 40);
const UNIT_NEW = () => UV(11560, 160, 700, true, 125);
const UNIT_PAY = () => UV(11561, 31, 419, false, 60);
const sentCount = (t) => t.edgeFake.state.sent.length;

test("voucher unit off (default): unit receipts/payments are never detected; journal vouchers unchanged", async () => {
  const t = await setup();
  assert.equal(t.cfg.vouchersUnit, false);
  t.baseline(vsnap([HIST], OLD_V()));
  const snap = vsnap([HIST], [...OLD_V(), ...UNIT_NEW(), ...UNIT_PAY(), ...RECEIPT_V()]);
  await t.cycle(snap);
  t.advance(300);
  await t.cycle(snap);
  assert.deepEqual(t.store.jobs().map((j) => j.number), ["11340"]);
  assert.equal(sentCount(t), 1);
  assert.ok(!("11560" in t.store.state.edari.vouchers.fingerprints));
  assert.ok(!t.logs.some((e) => e.event === "edari_voucher_unit_baseline"));
});

test("voucher unit on: first cycle baselines existing unit vouchers without sending; then new/edited only, once each", async () => {
  const t = await setup();
  t.baseline(vsnap([HIST], OLD_V()));
  await t.cycle(vsnap([HIST], [...OLD_V(), ...UNIT_OLD()]));
  t.cfg.vouchersUnit = true; // التفعيل على عامل قائم (بعد خط أساسه الأصلي)
  const before = vsnap([HIST], [...OLD_V(), ...UNIT_OLD()]);
  await t.cycle(before);
  t.advance(300);
  await t.cycle(before);
  assert.equal(t.store.jobs().length, 0, "no catch-up of existing unit vouchers");
  assert.equal(sentCount(t), 0);
  const ev = t.logs.filter((e) => e.event === "edari_voucher_unit_baseline");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].historical, 1);
  // جديد: قبض ودفع من الوحدة ⇒ مرة واحدة لكلٍّ بنوعه.
  const newRows = [...UNIT_NEW(), ...UNIT_PAY()];
  const snap = vsnap([HIST], [...OLD_V(), ...UNIT_OLD(), ...newRows]);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 0, "waits stableSeconds");
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.detect.created, 2);
  const jobs = t.store.jobs().sort((a, b) => Number(a.number) - Number(b.number));
  assert.deepEqual(jobs.map((j) => [j.number, j.docType, j.status, j.amount, j.version]), [
    ["11560", "receipt", "notified", 125, 1], ["11561", "payment_voucher", "notified", 60, 1]]);
  assert.equal(sentCount(t), 2);
  // إعادة التشغيل وإعادة الحفظ بلا تغيير (أسطر بأرقام Seq جديدة) ⇒ لا شيء.
  t.restart();
  const resaved = vsnap([HIST], [...OLD_V(), ...UNIT_OLD(), ...UNIT_NEW(), ...UNIT_PAY()]);
  await t.cycle(resaved);
  t.advance(300);
  await t.cycle(resaved);
  assert.equal(t.store.jobs().length, 2);
  assert.equal(sentCount(t), 2);
  // تعديل فعلي ⇒ «سند معدّل» مرة واحدة.
  const edited = vsnap([HIST], [...OLD_V(), ...UNIT_OLD(), ...UV(11560, 160, 700, true, 130), ...UNIT_PAY()]);
  await t.cycle(edited);
  t.advance(300);
  await t.cycle(edited);
  t.advance(300);
  await t.cycle(edited);
  const v2 = t.store.jobs().filter((j) => j.number === "11560" && j.version === 2);
  assert.equal(v2.length, 1);
  assert.deepEqual([v2[0].changeKind, v2[0].status, v2[0].amount], ["edited", "notified", 130]);
  assert.equal(sentCount(t), 3);
  assert.match(t.edgeFake.state.sent[2].caption.replace(/[⁦-⁩‏]/g, ""), /سند معدّل/);
});

test("voucher unit on: unposted and box-to-box unit entries are never sent", async () => {
  const t = await setup({ cfgExtra: { vouchersUnit: true } });
  t.baseline(vsnap([HIST], OLD_V()));
  assert.ok(t.store.state.edari.vouchers.unitBaselinedAt, "baseline with unit on records the unit baseline");
  const snap = vsnap([HIST], [...OLD_V(), ...UV(11570, 170, 700, true, 10, { UnPosted: true }), ...UV(11571, 171, 88, false, 20)]);
  await t.cycle(snap);
  t.advance(300);
  await t.cycle(snap);
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(sentCount(t), 0);
});

test("voucher unit: disable then re-enable re-baselines without a burst of old unit vouchers", async () => {
  const t = await setup({ cfgExtra: { vouchersUnit: true } });
  t.baseline(vsnap([HIST], [...OLD_V(), ...UNIT_OLD()]));
  t.cfg.vouchersUnit = false;
  const off = vsnap([HIST], [...OLD_V(), ...UNIT_OLD(), ...UNIT_NEW()]);
  await t.cycle(off);
  t.advance(300);
  await t.cycle(off);
  assert.ok(t.logs.some((e) => e.event === "edari_voucher_unit_disabled"));
  assert.equal(t.store.state.edari.vouchers.unitBaselinedAt, undefined);
  t.cfg.vouchersUnit = true;
  await t.cycle(off);
  t.advance(300);
  await t.cycle(off);
  assert.equal(t.store.jobs().length, 0, "created while disabled ⇒ historical after re-enable");
  assert.equal(sentCount(t), 0);
  assert.equal(t.logs.filter((e) => e.event === "edari_voucher_unit_baseline").length, 1);
  const snap = vsnap([HIST], [...OLD_V(), ...UNIT_OLD(), ...UNIT_NEW(), ...UNIT_PAY()]);
  await t.cycle(snap);
  t.advance(300);
  await t.cycle(snap);
  assert.deepEqual(t.store.jobs().map((j) => j.number), ["11561"]);
  assert.equal(sentCount(t), 1);
});

test("version hash: journal vouchers keep the pre-#540 hash (no false «سند معدّل»); unit vouchers hash the full object", () => {
  const v = { kind: "receipt", number: "11340", amount: 250, voucherNo: null, source: "journal" };
  const [first, second] = EA.voucherVersionHashes(v, { before: 1, after: 2 });
  const { voucherNo, source, ...legacy } = v; // eslint-disable-line no-unused-vars
  const sha = (x) => crypto.createHash("sha256").update(Buffer.from(JSON.stringify({ s: "edari-voucher-v1", v: x, b: { before: 1, after: 2 } }))).digest("hex");
  assert.equal(first, sha(legacy), "stored hash = legacy shape");
  assert.equal(second, sha(v));
  assert.deepEqual(EA.voucherVersionHashes({ ...v, voucherNo: 160, source: "voucher_unit" }, null).length, 1);
});

test("content check: a PDF whose text misses an amount is never uploaded nor sent, and retries later", async () => {
  const base = fakes.createFakeRenderer();
  let broken = true;
  const renderer = { ...base, async render(html, paper, out) {
    const r = await base.render(html, paper, out);
    return broken ? { ...r, text: r.text.replace(/620\.00/g, "602.00") } : r;
  } };
  const t = await setup({ renderer });
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.detect.created, 0);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  const p = t.store.state.edari.pending["2"];
  assert.ok(p && p.attempts === 1 && /missing/.test(p.lastError), JSON.stringify(p && p.lastError));
  assert.ok(t.logs.some((e) => e.event === "content_check_failed"));
  // بعد إصلاح الرسم وانقضاء التراجع: يُرسل مرة واحدة.
  broken = false;
  t.advance(3600);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("historical documents are never sent automatically; the owner's explicit catch-up list is sent once, in order, without ledger claims", async () => {
  const t = await setup();
  // خط الأساس بعد صدور المستندات: كلها «تاريخية» فلا تُرسل آلياً.
  const all = vsnap([HIST, W, RETAIL, MIGRATED, BEFORE], [...OLD_V(), ...RECEIPT_V(), ...PAYMENT_V(), ...TRANSFER_V(), ...MIGRATED_V()]);
  t.baseline(all);
  await t.cycle(all);
  t.advance(300);
  await t.cycle(all);
  assert.equal(t.store.jobs().length, 0, "no automatic historical sending");
  assert.equal(t.edgeFake.state.sent.length, 0);

  const list = t.listSince(all, "2026-12-04");
  assert.equal(list.schema, "ozk.edari-archive-catchup-list.v1");
  const dec = Object.fromEntries(list.invoices.map((x) => [x.number, x.decision]));
  assert.deepEqual(dec, { 102: "emit", 104: "suppress_migrated", 105: "emit" });
  assert.equal(list.retailExcluded, 1, "retail never listed (owner's permanent rule)");
  const vdec = Object.fromEntries(list.vouchers.map((x) => [x.number, x.decision]));
  assert.deepEqual(vdec, { 11340: "emit", 11341: "emit" });
  assert.deepEqual(list.suggested.invoices.sort(), ["2", "5"]);
  assert.deepEqual(list.suggested.vouchers.sort(), ["11340", "11341"]);
  assert.equal(t.store.jobs().length, 0, "listing is read-only");
  assert.equal(t.edgeFake.state.sent.length, 0);

  const claimsBefore = t.ledger.calls.length;
  const r = await t.catchUp(all, list.suggested);
  assert.equal(r.status, "ok");
  assert.deepEqual(r.catchUp.missing, []);
  assert.ok(r.catchUp.results.every((x) => x.result === "created"), JSON.stringify(r.catchUp.results));
  // الترتيب الزمني: فاتورة 12-04 قبل مستندات 12-05.
  assert.equal(r.catchUp.results[0].number, "105");
  assert.equal(t.store.jobs().length, 4);
  assert.ok(t.store.jobs().every((j) => j.catchUp === true && j.status === "notified"));
  assert.equal(t.edgeFake.state.sent.length, 4);
  assert.equal(t.ledger.calls.length, claimsBefore, "catch-up skips the emitter ledger (server refuses pre-cutover documents)");

  // تشغيل اللحاق مرة ثانية (أو بعد انقطاع) لا يكرر شيئاً.
  t.restart();
  const again = await t.catchUp(all, list.suggested);
  assert.ok(again.catchUp.results.every((x) => x.result === "same"), JSON.stringify(again.catchUp.results));
  assert.equal(t.edgeFake.state.sent.length, 4);
  assert.equal(t.drive.pdfFiles().length, 4);
  // فاتورة مفرق في ملف لحاق (بالخطأ) لا تُرسل أبداً: تظهر «missing».
  const retailTry = await t.catchUp(all, { schema: EA.CATCH_UP_SCHEMA, from: "2026-12-04", invoices: ["3"], vouchers: [] });
  assert.deepEqual(retailTry.catchUp.missing, [{ kind: "invoice", number: "3" }]);
  assert.equal(t.edgeFake.state.sent.length, 4);
});

test("13/12 C2: an edit after activation to a document sent by the owner's catch-up list ⇒ «فاتورة معدّلة» V2 once (ledger sees the edit moment)", async () => {
  const t = await setup({ ledger: fakeLedger({ m43: true }) });
  t.baseline(full([HIST]));
  const list = t.listSince(full([HIST]), "2026-11-19");
  const r = await t.catchUp(full([HIST]), list.suggested);
  assert.deepEqual(r.catchUp.results.map((x) => x.result), ["created"]);
  assert.equal(t.edgeFake.state.sent.length, 1);
  // تعديل فعلي بعد التفعيل لمستند أُرسل باللحاق (أُنشئ قبل وقت تحويل تيليغرام).
  const HIST2 = { h: head(1, { Date: "2026-11-20T00:00:00+03:00", Total: 930 }), l: [line(1, { Quant: 3, DtCreated: "2026-11-20T10:00:00+03:00", DtModified: "2026-12-05T15:05:30+03:00", Version: 3 })] };
  t.advance(60);
  const c1 = await t.cycle(full([HIST2]));
  t.advance(600);
  const c2 = await t.cycle(full([HIST2]));
  const v2 = t.store.jobs().find((j) => j.version === 2);
  assert.ok(v2, "V2 created " + JSON.stringify([c1, c2]));
  assert.equal(v2.status, "notified", JSON.stringify({ status: v2.status, ledger: v2.ledger, err: v2.lastError }));
  assert.equal(t.edgeFake.state.sent.length, 2);
  assert.match(t.edgeFake.state.sent[1].caption.replace(/[\u2066-\u2069\u200f]/g, ""), /فاتورة معدّلة/);
  t.restart();
  t.advance(300);
  await t.cycle(full([HIST2]));
  assert.equal(t.edgeFake.state.sent.length, 2, "no repeat");
});

test("catch-up refuses a foreign list schema and reports numbers that are not in Edari", async () => {
  const t = await setup();
  const all = vsnap([HIST, W], OLD_V());
  t.baseline(all);
  await assert.rejects(() => t.catchUp(all, { schema: "other", from: "2026-12-04", invoices: ["2"] }), /catch-up/);
  const r = await t.catchUp(all, { schema: EA.CATCH_UP_SCHEMA, from: "2026-12-04", invoices: ["999"], vouchers: ["77777"] });
  assert.deepEqual(r.catchUp.missing, [{ kind: "invoice", number: "999" }, { kind: "voucher", number: "77777" }]);
  assert.equal(t.edgeFake.state.sent.length, 0);
  // فاتورة يرفضها مصدر الطباعة لا تختفي من القائمة: refused مع سببها، ولا تدخل المقترح.
  const badBook = { h: head(9, { Book: 77 }), l: [line(9, { Book: 77 })] };
  const withRefused = t.listSince(vsnap([HIST, W, badBook], OLD_V()), "2026-12-04");
  const refused = withRefused.invoices.find((x) => x.number === "109");
  assert.equal(refused.decision, "refused");
  assert.equal(refused.reason, "BOOK_UNMAPPED");
  assert.ok(!withRefused.suggested.invoices.includes("9"));
  // «من» لحظة دقيقة: ما قبلها (الأمين) خارج القائمة.
  const exact = t.listSince(all, "2026-12-05T10:30:00+03:00");
  assert.equal(exact.fromAt, "2026-12-05T07:30:00.000Z");
  assert.equal(exact.invoices.find((x) => x.number === "105"), undefined);
  assert.equal(exact.invoices.find((x) => x.number === "102"), undefined, "created 09:15 (+03) before the instant ⇒ out");
  assert.throws(() => t.listSince(all, "2026-12-05T10:30:00"), /ISO instant with a zone/);
});

test("new by creation time (owner 2026-12-12): back-dated invoice and voucher created after cutover are listed and sent with their original date", async () => {
  const t = await setup();
  const BACK = { h: head(6, { Date: "2026-12-03T00:00:00+03:00" }), l: [line(6, { DtCreated: "2026-12-05T11:00:00+03:00" })] };
  const backV = vPair(11350, 20, 700, true, 40, { Date: "2026-12-03T00:00:00+03:00", DtCreated: "2026-12-05T11:30:00+03:00" });
  const all = vsnap([HIST, BACK], [...OLD_V(), ...backV]);
  t.baseline(all);
  const list = t.listSince(all, "2026-12-05T00:00:00Z");
  assert.deepEqual(list.invoices.map((x) => [x.number, x.date, x.decision]), [["106", "2026-12-03", "emit"]]);
  assert.deepEqual(list.vouchers.map((x) => [x.number, x.date, x.decision]), [["11350", "2026-12-03", "emit"]]);
  assert.equal(list.invoices.find((x) => x.number === "101"), undefined, "created before «from» ⇒ out of the list");
  const r = await t.catchUp(all, list.suggested);
  assert.ok(r.catchUp.results.every((x) => x.result === "created"), JSON.stringify(r.catchUp.results));
  assert.deepEqual(t.store.jobs().map((j) => j.date).sort(), ["2026-12-03", "2026-12-03"], "the PDF keeps the original accounting date");
});

test("back-dated new document in the live cycle: the server ledger refuses it (suppress_historical_date) ⇒ held visibly, nothing sent; the owner's catch-up list sends it once", async () => {
  const t = await setup();
  const BACK = { h: head(6, { Date: "2026-12-03T00:00:00+03:00" }), l: [line(6, { DtCreated: "2026-12-05T11:00:00+03:00" })] };
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, BACK]));
  t.advance(300);
  const r = await t.cycle(full([HIST, BACK]));
  assert.equal(r.ledgerBlocked, 1);
  const [job] = t.store.jobs();
  assert.equal(job.ownerRetryOnly, true);
  assert.match(job.lastError, /suppress_historical_date/);
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  const list = t.listSince(full([HIST, BACK]), "2026-12-05T00:00:00Z");
  assert.deepEqual(list.invoices.map((x) => [x.number, x.date]), [["106", "2026-12-03"]], "listed for the owner's review");
  // Codex 69489a82: اعتماد المهمة الموقوفة في قائمة اللحاق يعيد تأهيلها فتُرسل مرة واحدة، بلا نسخة ثانية.
  t.restart();
  const r1 = await t.catchUp(full([HIST, BACK]), list.suggested);
  assert.deepEqual(r1.catchUp.results.map((x) => x.result), ["adopted"]);
  assert.equal(t.store.jobs().length, 1, "same job, no new version");
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.equal(t.store.jobs()[0].status, "notified");
  const r2 = await t.catchUp(full([HIST, BACK]), list.suggested);
  assert.deepEqual(r2.catchUp.results.map((x) => x.result), ["same"], "already sent ⇒ never again");
  t.advance(3600);
  await t.cycle(full([HIST, BACK]));
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("Codex 69489a82: a voucher held by the ledger is adopted by the owner's catch-up list and sent once", async () => {
  const t = await setup();
  const backV = vPair(11350, 20, 700, true, 40, { Date: "2026-12-03T00:00:00+03:00", DtCreated: "2026-12-05T11:30:00+03:00" });
  t.baseline(vsnap([HIST], OLD_V()));
  const snap = vsnap([HIST], [...OLD_V(), ...backV]);
  await t.cycle(snap);
  t.advance(300);
  const held = await t.cycle(snap);
  assert.equal(held.ledgerBlocked, 1);
  assert.equal(t.edgeFake.state.sent.length, 0);
  const list = t.listSince(snap, "2026-12-05T00:00:00Z");
  const r = await t.catchUp(snap, list.suggested);
  assert.deepEqual(r.catchUp.results.map((x) => [x.number, x.result]), [["11350", "adopted"]]);
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.equal(t.store.jobs().length, 1);
  const again = await t.catchUp(snap, list.suggested);
  assert.deepEqual(again.catchUp.results.map((x) => x.result), ["same"]);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("after migration 43: a back-dated new document created after cutover is archived and sent once in the live cycle, with its original date; old archive never", async () => {
  const t = await setup({ ledger: fakeLedger({ m43: true }) });
  const BACK = { h: head(6, { Date: "2026-12-03T00:00:00+03:00" }), l: [line(6, { DtCreated: "2026-12-05T11:00:00+03:00" })] };
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, BACK]));
  t.advance(300);
  const r = await t.cycle(full([HIST, BACK]));
  assert.equal(r.ledgerBlocked, 0);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  const cap = t.edgeFake.state.sent[0].caption.replace(/[\u2066-\u2069\u200f]/g, "");
  assert.match(cap, /رقم 106 - 03-12-2026/, "the PDF and message keep the original accounting date");
  assert.equal(t.store.jobs()[0].date, "2026-12-03");
  t.advance(300);
  await t.cycle(full([HIST, BACK]));
  assert.equal(t.edgeFake.state.sent.length, 1, "no resend");
  assert.ok(!t.edgeFake.state.sent.some((m) => /رقم 101/.test(m.caption.replace(/[\u2066-\u2069\u200f]/g, ""))), "historical invoice never sent");
});

test("internet outage: nothing is lost or duplicated; after reconnect and a reboot each document goes once with its PDF", async () => {
  const t = await setup();
  t.baseline(vsnap([HIST], OLD_V()));
  const snap = vsnap([HIST, W], [...OLD_V(), ...RECEIPT_V()]);
  await t.cycle(snap);
  t.drive.state.offline = true;
  t.edgeFake.state.down = true;
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 2, "both documents queued locally");
  assert.equal(t.edgeFake.state.sent.length, 0);
  t.advance(600);
  await t.cycle(snap);
  assert.equal(t.edgeFake.state.sent.length, 0, "still offline ⇒ still queued");
  // عودة الإنترنت بعد إعادة تشغيل الجهاز.
  t.drive.state.offline = false;
  t.edgeFake.state.down = false;
  t.restart();
  for (let i = 0; i < 4; i++) { t.advance(3600); await t.cycle(snap); }
  assert.equal(t.drive.pdfFiles().length, 2);
  assert.equal(t.edgeFake.state.sent.length, 2);
  assert.ok(t.edgeFake.state.sent.every((m) => m.fileName && m.bytes > 0), "each with its PDF");
  assert.ok(t.store.jobs().every((j) => j.status === "notified"));
});

test("reboot mid-send (Telegram delivered, reply lost): the retry after restart does not repeat the message", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.edgeFake.state.loseResponse = 1;
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.edgeFake.state.sent.length, 1, "delivered once");
  assert.notEqual(t.store.jobs()[0].status, "notified", "client did not see the reply");
  t.restart();
  for (let i = 0; i < 3; i++) { t.advance(3600); await t.cycle(snap); }
  assert.equal(t.edgeFake.state.sent.length, 1, "no second message");
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.store.jobs()[0].status, "notified");
});

test("multi-account journal entry (one box, two counter accounts) is not a voucher and is never sent", async () => {
  const t = await setup();
  t.baseline(vsnap([HIST], OLD_V()));
  const MULTI = [
    VL({ Num: 11388, Acc: 20, Two: 700, Dept: true, Am: 300 }),
    VL({ Num: 11388, Acc: 700, Two: 20, Dept: false, Am: 100 }),
    VL({ Num: 11388, Acc: 419, Two: 20, Dept: false, Am: 200 }),
  ];
  const snap = vsnap([HIST], [...OLD_V(), ...MULTI]);
  await t.cycle(snap);
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.equal(t.drive.pdfFiles().length, 0);
});

test("owner's permanent rules: every saved edit of a sent wholesale invoice ⇒ new PDF + «فاتورة معدّلة» with number and edit time; unchanged ⇒ nothing; many edits ⇒ one message each with its PDF", async () => {
  const t = await setup();
  const inv = (seq, o = {}, l = {}) => ({ h: head(seq, o), l: [line(seq, l)] });
  const base = [HIST, inv(2), inv(6), inv(7), inv(8), inv(9), inv(10), inv(11)];
  t.baseline(full([HIST]));
  await t.cycle(full(base));
  t.advance(300);
  await t.cycle(full(base));
  assert.equal(t.edgeFake.state.sent.length, 7);
  // كل الفواتير السبع عُدّلت في الدورة نفسها (أكثر من حدّ «التحديث الجماعي» لعامل الأمين = 5).
  const edited = [HIST, ...[2, 6, 7, 8, 9, 10, 11].map((n) => inv(n, { Total: 930 }, { Quant: 3, DtCreated: "2026-12-05T14:59:00+03:00", DtModified: "2026-12-05T14:59:30+03:00" }))];
  await t.cycle(full(edited));
  t.advance(300);
  await t.cycle(full(edited));
  const sent = t.edgeFake.state.sent;
  assert.equal(sent.length, 14, "one message per edited invoice");
  assert.ok(sent.slice(7).every((m) => m.bytes > 0 && /\.pdf$/i.test(m.fileName)), "each edit carries its own PDF");
  assert.equal(t.edgeFake.state.notifyBatchCalls || 0, 0, "no text-only batch summary");
  const plain = (x) => x.replace(/[\u2066-\u2069\u200f]/g, "");
  const cap = plain(sent.slice(7).find((m) => /فاتورة رقم 102 /.test(plain(m.caption))).caption);
  assert.match(cap, /فاتورة معدّلة رقم 102 — تاريخ التعديل 2026-12-05 14:59 — أرشفة ناجحة/);
  const v2 = t.store.jobs().filter((j) => j.version === 2);
  assert.equal(v2.length, 7);
  assert.ok(v2.every((j) => j.changeKind === "edited" && j.editedAt));
  // لا تغيير فعلي ⇒ لا إرسال.
  t.advance(300);
  await t.cycle(full(edited));
  assert.equal(t.edgeFake.state.sent.length, 14);
});

test("owner's permanent rules: posted vouchers sent; unposted never; an edit of a sent voucher ⇒ new PDF + «سند معدّل»", async () => {
  const t = await setup();
  t.baseline(vsnap([HIST], OLD_V()));
  const unposted = vPair(11345, 20, 700, true, 90, { UnPosted: true });
  const snap1 = vsnap([HIST], [...OLD_V(), ...RECEIPT_V(), ...unposted]);
  await t.cycle(snap1);
  t.advance(300);
  await t.cycle(snap1);
  assert.deepEqual(t.store.jobs().map((j) => j.number), ["11340"], "unposted 11345 not sent");
  assert.equal(t.store.state.edari.vouchers.pending["11345"].reason, "unposted");
  // تعديل السند المرسل: المبلغ 250 ⇒ 275.
  const edited = vPair(11340, 20, 700, true, 275, { Remarks: "دفعة نقدية", DtModified: "2026-12-05T14:10:00+03:00" });
  const snap2 = vsnap([HIST], [...OLD_V(), ...edited, ...unposted]);
  await t.cycle(snap2);
  t.advance(300);
  await t.cycle(snap2);
  const v2 = t.store.jobs().find((j) => j.number === "11340" && j.version === 2);
  assert.ok(v2 && v2.status === "notified" && v2.amount === 275);
  const cap = t.edgeFake.state.sent.at(-1).caption.replace(/[\u2066-\u2069\u200f]/g, "");
  assert.match(cap, /سند معدّل رقم 11340 — تاريخ التعديل 2026-12-05 14:10/);
  assert.equal(t.edgeFake.state.sent.length, 2);
  // ترحيل السند المعلّق لاحقاً ⇒ يُرسل مرة واحدة.
  const posted = vPair(11345, 20, 700, true, 90);
  const snap3 = vsnap([HIST], [...OLD_V(), ...edited, ...posted]);
  await t.cycle(snap3);
  t.advance(300);
  await t.cycle(snap3);
  assert.equal(t.edgeFake.state.sent.length, 3);
  t.advance(300);
  await t.cycle(snap3);
  assert.equal(t.edgeFake.state.sent.length, 3, "no repeat");
});

test("official A4 template (usdDetail): unit price and line total columns are in the archived PDF", async () => {
  const seen = [];
  const base = fakes.createFakeRenderer();
  const renderer = { ...base, async render(html, paper, out) { seen.push(html); return base.render(html, paper, out); } };
  const t = await setup({ renderer });
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  await t.cycle(full([HIST, W]));
  assert.equal(seen.length, 1);
  const text = seen[0].replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ");
  assert.match(text, /310\.00/, "unit price with two decimals (usdDetail)");
  assert.match(text, /620\.00/, "line total with two decimals (usdDetail)");
  assert.deepEqual(EA.INVOICE_HTML_OPTIONS, { usdDetail: true, flowPages: true });
  assert.equal(EA.HOST_SUFFIX, "-EDARI");
});

test("B1 2026-12-13: CLI baseline without the flag works with config ledgerMode=enforce (no sign-in, ledger fails closed)", async () => {
  const { execFileSync } = await import("node:child_process");
  const pd = fs.mkdtempSync(path.join(os.tmpdir(), "edari-cli-"));
  const dir = path.join(pd, "OZK-TOBACCO", "EdariArchive");
  fs.mkdirSync(dir, { recursive: true });
  const noBal = path.join(pd, "no-balance.json");
  fs.writeFileSync(noBal, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: [] }));
  // منفذ القفل تحت نطاق المنافذ المؤقتة (Linux 32768+): داخله قد يشغله اتصال اختبار آخر يعمل بالتوازي.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mode: "live", ledgerMode: "enforce", stableSeconds: 90, expectedAccountEmail: "ozkkhallouf@gmail.com", edgeUrl: "https://example.invalid/notify", noBalancePartiesPath: noBal, lockPort: 20000 + Math.floor(Math.random() * 9000) }));
  const snapDir = path.join(pd, "snap");
  fs.mkdirSync(snapDir);
  const raw = full([HIST]);
  for (const [k, v] of Object.entries(raw)) fs.writeFileSync(path.join(snapDir, `${k}.json`), JSON.stringify(v));
  fs.writeFileSync(path.join(snapDir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", alias: "edari2026", finishedAt: new Date().toISOString(), queries: Object.fromEntries(Object.keys(raw).map((k) => [k, {}])) }));
  const env = { ...process.env, ProgramData: pd, PROGRAMDATA: pd, OZK_EDARI_ARCHIVE_CONFIG: "" };
  delete env.ACCOUNTING_WORKER_PASSWORD;
  const out = execFileSync(process.execPath, [require.resolve("../workers/edari-archive.js"), "--baseline", "--snap", snapDir], { env, encoding: "utf8" });
  assert.equal(JSON.parse(out.trim().split("\n").pop()).status, "baseline");
  assert.ok(fs.existsSync(path.join(dir, "data", "edari-sync-state.json")));
  // C1 2026-12-13: قائمة اللحاق بالإعداد نفسه (enforce، بلا اتصال) تعمل للقراءة فقط.
  const listFile = path.join(pd, "list.json");
  const lo = execFileSync(process.execPath, [require.resolve("../workers/edari-archive.js"), "--list-since", "2026-12-04", "--snap", snapDir, "--out", listFile], { env, encoding: "utf8" });
  assert.equal(JSON.parse(lo.trim().split("\n").pop()).status, "ok");
  assert.equal(JSON.parse(fs.readFileSync(listFile, "utf8")).schema, "ozk.edari-archive-catchup-list.v1");
});

// حادثة 7211 (2026-12-13): لقطة الرصد قرأت بطاقة الطرف قبل أن يضيف الإداري أثر الفاتورة، والدفتر بعده، فطُبع رصيد
// جديد ناقص الفاتورة (والسابق متسق معه). الرصيد «عند الفاتورة» لا يتغير بحركة لاحقة، فاختلافه بين لقطة الرصد ولقطة
// الأرشفة يعني لقطة غير متسقة: يُعاد بناء النموذج ويُنتظر الثبات، ويُرسل الرصيد الصحيح مرة واحدة فقط.
test("13/12 7211: a balance read mid-save is never archived; the settled balance from a later snapshot is sent once", async () => {
  const texts = [];
  const base = fakes.createFakeRenderer();
  const renderer = { ...base, async render(html, paper, out) { const r = await base.render(html, paper, out); texts.push(r.text); return r; } };
  const t = await setup({ renderer });
  const L = (o) => ({ Num: 1, Date: "2026-12-05T00:00:00+03:00", Acc: 700, Two: 4100, Dept: true, Equal: 1, Curr: 0, BillKind: 4, UnPosted: false, DtCreated: "2026-12-05T10:00:00+03:00", ...o });
  const earlier = L({ Seq: 1, Date: "2026-12-01T00:00:00+03:00", Am: 2000, BillSeq: 1, BillNum: 101 });
  const own = L({ Seq: 2, Am: 620, BillSeq: 2, BillNum: 102 });
  const snapWith = (tot1, ledger) => ({ ...full([HIST, W], ledger), accounts_raw: [{ ...REF.accounts_raw[0], Tot1: tot1, Tot2: 0 }] });
  t.baseline({ ...full([HIST], [earlier]), accounts_raw: [{ ...REF.accounts_raw[0], Tot1: 2000, Tot2: 0 }] });
  const stale = snapWith(2000, [earlier, own]); // البطاقة بلا الفاتورة، والدفتر بها
  const settled = snapWith(2620, [earlier, own]);
  await t.cycle(stale);
  t.advance(300);
  const r1 = await t.cycle(settled);
  assert.equal(r1.detect.created, 0, "balance differs from the first sighting ⇒ wait, nothing sent");
  assert.equal(t.store.jobs().length, 0);
  assert.ok(t.logs.some((e) => e.event === "edari_balance_unsettled" && e.docId === "2"));
  t.advance(30);
  assert.equal((await t.cycle(settled)).detect.created, 0, "a fresh stable window is required");
  t.advance(300);
  const r2 = await t.cycle(settled);
  assert.equal(r2.detect.created, 1);
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  const text = texts.at(-1);
  assert.match(text, /2,620/, "new balance includes the invoice");
  assert.match(text, /2,000/, "previous balance");
  assert.doesNotMatch(text, /1,380/, "never the mid-save balance");
  t.advance(300);
  assert.equal((await t.cycle(settled)).detect.created, 0, "no resend");
  assert.equal(t.edgeFake.state.sent.length, 1);
});

// الحماية نفسها على السندات (طلب المالك 13/12): رصيد سند قُرئ أثناء الحفظ لا يُرسل أبداً.
test("13/12 7211 vouchers: a receipt whose balance was read mid-save waits and is sent once with the settled balance", async () => {
  const texts = [];
  const base = fakes.createFakeRenderer();
  const renderer = { ...base, async render(html, paper, out) { const r = await base.render(html, paper, out); texts.push(r.text); return r; } };
  const t = await setup({ renderer });
  const withParty = (tot2, ledger) => ({ ...full([HIST], ledger), accounts_raw: V_ACCOUNTS.map((a) => (a.Seq === 700 ? { ...a, Acur: 0, Tot1: 1500, Tot2: tot2 } : a)) });
  t.baseline(withParty(1000, OLD_V()));
  const rows = [...OLD_V(), ...RECEIPT_V()];
  await t.cycle(withParty(1000, rows)); // البطاقة بلا القبض، والدفتر به
  t.advance(300);
  const rr = await t.cycle(withParty(1250, rows));
  assert.equal(rr.detect.created, 0, "balance moved ⇒ wait");
  assert.ok(t.logs.some((e) => e.event === "edari_balance_unsettled" && e.voucher === "11340"));
  t.advance(300);
  assert.equal((await t.cycle(withParty(1250, rows))).detect.created, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.match(texts.at(-1), /الرصيد الجديد بعد السند \$ 500\.00 عليه \(مدين\) \$ 250\.00 \$ 250\.00 عليه/, "previous 500, new 250");
  assert.doesNotMatch(texts.at(-1), /750\.00/, "never the mid-save balance (previous 750)");
  t.advance(300);
  assert.equal((await t.cycle(withParty(1250, rows))).detect.created, 0, "no resend");
});

// دفعة لاحقة للزبون ليست تعديلاً على الفاتورة (طلب المالك 13/12): الرصيد «عند الفاتورة» يطرح أثرها، فلا انتظار
// إضافي ولا نسخة «معدّلة»، والسند الجديد يُرسل وحده.
test("13/12: a later payment by the same customer neither delays the pending invoice nor makes it «معدّلة»", async () => {
  const texts = [];
  const base = fakes.createFakeRenderer();
  const renderer = { ...base, async render(html, paper, out) { const r = await base.render(html, paper, out); texts.push(r.text); return r; } };
  const t = await setup({ renderer });
  const L = (o) => ({ Num: 1, Date: "2026-12-05T00:00:00+03:00", Acc: 700, Two: 4100, Dept: true, Equal: 1, Curr: 0, BillKind: 4, UnPosted: false, DtCreated: "2026-12-05T10:00:00+03:00", ...o });
  const earlier = L({ Seq: 1, Date: "2026-12-01T00:00:00+03:00", Am: 2000, BillSeq: 1, BillNum: 101 });
  const own = L({ Seq: 2, Am: 620, BillSeq: 2, BillNum: 102 });
  const pay = vPair(11350, 20, 700, true, 500);
  const snapOf = (docs, tot2, ledger) => ({ ...full(docs, ledger), accounts_raw: V_ACCOUNTS.map((a) => (a.Seq === 700 ? { ...a, Acur: 0, Tot1: 2620, Tot2: tot2 } : a)) });
  t.baseline({ ...snapOf([HIST], 0, [earlier]), accounts_raw: V_ACCOUNTS.map((a) => (a.Seq === 700 ? { ...a, Acur: 0, Tot1: 2000, Tot2: 0 } : a)) });
  await t.cycle(snapOf([HIST, W], 0, [earlier, own]));
  t.advance(300);
  const r = await t.cycle(snapOf([HIST, W], 500, [earlier, own, ...pay])); // دفعة بعد الرصد وقبل الأرشفة
  assert.equal(r.detect.created, 1, "the invoice is not delayed by the payment");
  assert.ok(!t.logs.some((e) => e.event === "edari_balance_unsettled" && e.docId === "2"));
  const inv = t.store.jobs().find((j) => j.docType === "wholesale_invoice");
  assert.equal(inv.version, 1);
  assert.match(texts[0], /2,620/);
  t.advance(300);
  await t.cycle(snapOf([HIST, W], 500, [earlier, own, ...pay]));
  const invoices = t.store.jobs().filter((j) => j.docType === "wholesale_invoice");
  assert.equal(invoices.length, 1, "no «فاتورة معدّلة» for a later payment");
  assert.equal(t.store.jobs().filter((j) => j.docType === "receipt").length, 1, "the payment is its own receipt, once");
});

// ─── حماية القفل العالق (حادثة 18/12: دورة علقت على اتصال بلا مهلة وأمسكت القفل ~16 ساعة) ───────────────
// اتصال يصل إلى الخادم ثم لا يرد أبداً: لا ينتهي إلا بإلغاء المهلة (كما يفعل AbortSignal.timeout).
function hangAfter(match) {
  const state = { on: true, hung: 0 };
  const wrap = (f) => async (url, init = {}) => {
    if (!state.on || !match(String(url), init)) return f(url, init);
    await f(url, init); // الخادم استلم الطلب (رُفع الملف أو أُرسلت الرسالة)
    state.hung++;
    return new Promise((_, reject) => {
      const s = init.signal;
      if (!s) return; // بلا مهلة: يعلق إلى الأبد (هذا ما حدث)
      if (s.aborted) return reject(s.reason);
      // مؤقّت AbortSignal.timeout لا يُبقي Node حياً (unref)؛ المقبس الحقيقي يُبقيه. هذا بديل المقبس هنا.
      const socket = setInterval(() => {}, 1000);
      s.addEventListener("abort", () => { clearInterval(socket); reject(s.reason); }, { once: true });
    });
  };
  return { state, wrap };
}

test("19/12: a Drive upload whose reply never comes times out (the cycle ends); the retry finds the file — one file, one message", async () => {
  const h = hangAfter((u, init) => u.includes("/upload/drive/v3/files") && (init.method || "GET") === "POST");
  const t = await setup({ wrapDriveFetch: h.wrap, driveTimeoutMs: 50 });
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.status, "ok", "the cycle returns instead of hanging");
  assert.equal(h.state.hung, 1);
  assert.equal(t.drive.pdfFiles().length, 1, "the server stored the file");
  assert.equal(t.store.jobs()[0].status, "rendered", "the worker did not see the reply");
  assert.equal(t.edgeFake.state.sent.length, 0);
  h.state.on = false;
  for (let i = 0; i < 3; i++) { t.advance(3600); await t.cycle(snap); }
  assert.equal(t.drive.pdfFiles().length, 1, "no second file: found by its job id");
  assert.equal(t.edgeFake.state.sent.length, 1, "sent once");
  assert.equal(t.store.jobs()[0].status, "notified");
});

test("19/12: a Telegram send whose reply never comes times out; the retry after a restart does not repeat the message", async () => {
  const h = hangAfter((u) => /\/notify$/.test(u));
  const t = await setup({ wrapEdgeFetch: h.wrap, edgeTimeoutMs: 50 });
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.advance(300);
  const r = await t.cycle(snap);
  assert.equal(r.status, "ok", "the cycle returns instead of hanging");
  assert.equal(h.state.hung, 1);
  assert.equal(t.edgeFake.state.sent.length, 1, "delivered once");
  assert.notEqual(t.store.jobs()[0].status, "notified");
  h.state.on = false;
  t.restart(); // كأن المشغّل قتل العملية العالقة وبدأت دورة جديدة
  for (let i = 0; i < 4; i++) { t.advance(3600); await t.cycle(snap); }
  assert.equal(t.edgeFake.state.sent.length, 1, "no second message");
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.store.jobs()[0].status, "notified");
});

test("19/12: a cycle killed between detection and sending (timeout) leaves state the next cycle completes once", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  const snap = full([HIST, W, { h: head(6), l: [line(6)] }]);
  await t.cycle(snap);
  t.advance(300);
  t.edgeFake.state.down = true; // الدورة «تموت» بعد الرفع وقبل الإرسال
  await t.cycle(snap);
  assert.equal(t.drive.pdfFiles().length, 2);
  assert.equal(t.edgeFake.state.sent.length, 0);
  t.edgeFake.state.down = false;
  t.restart();
  for (let i = 0; i < 4; i++) { t.advance(3600); await t.cycle(snap); }
  assert.equal(t.drive.pdfFiles().length, 2);
  assert.equal(t.edgeFake.state.sent.length, 2, "each invoice once");
  assert.equal(new Set(t.edgeFake.state.sent.map((m) => m.jobId || m.job_id || JSON.stringify(m))).size, 2);
  assert.equal(t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_emitter === "telegram").length, 2, "one telegram claim per invoice");
});

test("19/12: late unsent documents are reported in the cycle output (backlog) until they arrive; dry run reports nothing", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.edgeFake.state.down = true;
  t.advance(300);
  let r = await t.cycle(snap);
  assert.equal(r.backlog.count, 0, "not late yet");
  t.advance(20 * 60);
  r = await t.cycle(snap);
  assert.equal(r.backlog.count, 1);
  assert.equal(r.backlog.items[0].number, "102");
  assert.equal(r.backlog.items[0].stage, "uploaded");
  assert.ok(r.backlog.oldestMinutes >= 15);
  assert.ok(t.logs.some((e) => e.event === "edari_backlog" && e.numbers.includes("102")));
  assert.equal(t.edgeFake.state.sent.length, 0, "reporting never sends");
  t.edgeFake.state.down = false;
  for (let i = 0; i < 3; i++) { t.advance(3600); r = await t.cycle(snap); }
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.equal(r.backlog.count, 0, "cleared once delivered");
  // Drive وحده (تيليغرام على الأمين): المرفوع واصل.
  assert.equal(t.backlog("drive", false).count, 0);
  assert.equal(t.backlog("dry-run", true), null);
});

test("19/12: an invoice waiting (stable, not yet archived) for longer than lateMinutes is late; one older than the window is not re-reported", async () => {
  const t = await setup({ renderer: { render: async () => { throw Object.assign(new Error("renderer stuck"), { code: "RENDER" }); }, close: async () => {} } });
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap);
  t.advance(20 * 60);
  const r = await t.cycle(snap);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(r.backlog.count, 1);
  assert.equal(r.backlog.items[0].stage, "pending");
  t.advance(4 * 86400);
  assert.equal(t.backlog("live", true).count, 0, "outside the 3-day window");
});

test("19/12: watchdog fires once after the timeout and never after cancel", () => {
  const timers = [];
  const setTimer = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; };
  const clearTimer = (i) => { timers[i].cleared = true; };
  let fired = 0;
  const w = EA.armWatchdog(240, () => fired++, { setTimer, clearTimer });
  assert.equal(timers[0].ms, 240000);
  timers[0].fn();
  assert.equal(fired, 1);
  assert.equal(w.fired, true);
  const w2 = EA.armWatchdog(240, () => fired++, { setTimer, clearTimer });
  w2.cancel();
  assert.equal(timers[1].cleared, true);
  assert.equal(EA.EXIT_CYCLE_TIMEOUT, 124);
  assert.equal(EA.edariConfig({ mode: "live", ledgerMode: "off", edgeUrl: "https://x" }).cycleTimeoutSeconds, 240);
  assert.throws(() => EA.edariConfig({ mode: "live", ledgerMode: "off", edgeUrl: "https://x", cycleTimeoutSeconds: 5 }), /cycleTimeoutSeconds/);
});

test("19/12: the archive's ledger RPC gives up after its timeout; other workers keep the old behaviour (no signal)", async () => {
  const { supabaseRpcFromEnv } = require("../workers/worker-rpc.js");
  const env = { TOBACCO_SUPABASE_PUBLIC_KEY: "pk", ACCOUNTING_WORKER_EMAIL: "w@example.invalid", ACCOUNTING_WORKER_PASSWORD: "x" };
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(Boolean(init.signal));
    if (url.includes("/auth/")) return { ok: true, json: async () => ({ access_token: "jwt" }) };
    const socket = setInterval(() => {}, 1000);
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => { clearInterval(socket); reject(init.signal.reason); }, { once: true }));
  };
  const rpc = await supabaseRpcFromEnv(env, fetchImpl, 50);
  await assert.rejects(rpc("accounting_emitter_claim", {}), (e) => e.name === "TimeoutError");
  assert.deepEqual(seen, [true, true]);
  const seen2 = [];
  await supabaseRpcFromEnv(env, async (url, init) => { seen2.push(Boolean(init.signal)); return { ok: true, json: async () => ({ access_token: "jwt" }) }; });
  assert.deepEqual(seen2, [false]);
});

test("worker errors keep the network cause of Node's generic «fetch failed»", () => {
  const { describeError } = createRequire(import.meta.url)("../workers/worker-rpc.js");
  const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  assert.equal(describeError(reset), "fetch failed (cause: ECONNRESET read ECONNRESET)");
  assert.equal(describeError(new Error("control_ingest_batch: HTTP 500 x")), "control_ingest_batch: HTTP 500 x");
  assert.equal(describeError("plain"), "plain");
});

test("19/12 NordVPN reconnect: worker RPC retries network drops without double-sending non-idempotent calls", async () => {
  const W = createRequire(import.meta.url)("../workers/worker-rpc.js");
  const env = { TOBACCO_SUPABASE_PUBLIC_KEY: "pk", ACCOUNTING_WORKER_EMAIL: "w@example.invalid", ACCOUNTING_WORKER_PASSWORD: "x" };
  const netErr = (code, syscall) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, syscall }) });
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  const slept = [];
  const retry = { sleep: async (ms) => { slept.push(ms); }, onRetry: () => {} };

  // Connect-phase failures: retried for any call (nothing reached the server), including sign-in.
  let n = 0;
  const calls = [];
  const rpc = await W.supabaseRpcFromEnv(env, async (url, init) => {
    calls.push(url.replace(/^.*\/(auth|rpc)\//, "$1/"));
    if (n++ < 2) throw netErr("ENOTFOUND", "getaddrinfo");
    return url.includes("/auth/") ? ok({ access_token: "jwt" }) : ok({ done: true });
  }, 0, retry);
  assert.deepEqual(await rpc("accounting_emitter_claim", {}), { done: true });
  assert.deepEqual(slept, [2000, 5000]);

  // Mid-request failure (may have reached the server): re-sent only for idempotent control kinds.
  const flaky = (failures) => {
    let left = failures; const sent = [];
    const f = async (url, init) => {
      if (url.includes("/auth/")) return ok({ access_token: "jwt" });
      sent.push(JSON.parse(init.body).p_kind || "other");
      if (left-- > 0) throw netErr("ECONNRESET", "read");
      return ok({ passId: 7 });
    };
    return { f, sent };
  };
  let t = flaky(1);
  let call = await W.supabaseRpcFromEnv(env, t.f, 0, retry);
  await call("control_ingest_batch", { p_kind: "doc_versions", p_batch: {} });
  assert.deepEqual(t.sent, ["doc_versions", "doc_versions"]);
  t = flaky(1);
  call = await W.supabaseRpcFromEnv(env, t.f, 0, retry);
  await assert.rejects(call("control_ingest_batch", { p_kind: "sales_pass", p_batch: { phase: "start" } }), /fetch failed/);
  assert.deepEqual(t.sent, ["sales_pass"]);
  t = flaky(1);
  call = await W.supabaseRpcFromEnv(env, t.f, 0, retry);
  await assert.rejects(call("accounting_emitter_claim", {}), /fetch failed/);
  assert.equal(t.sent.length, 1);

  // HTTP errors, timeouts and a drop longer than the retry budget are not hidden.
  let httpCalls = 0;
  call = await W.supabaseRpcFromEnv(env, async (url) => (url.includes("/auth/") ? ok({ access_token: "jwt" }) : (httpCalls++, { ok: false, status: 503, text: async () => "down" })), 0, retry);
  await assert.rejects(call("control_ingest_batch", { p_kind: "parties", p_batch: {} }), /HTTP 503/);
  assert.equal(httpCalls, 1);
  const timeout = Object.assign(new Error("aborted"), { name: "TimeoutError" });
  let tries = 0;
  await assert.rejects(W.withNetworkRetry(async () => { tries++; throw timeout; }, { mayResend: true, sleep: async () => {} }), /aborted/);
  assert.equal(tries, 1);
  tries = 0;
  await assert.rejects(W.withNetworkRetry(async () => { tries++; throw netErr("ECONNREFUSED", "connect"); }, { sleep: async () => {} }), /fetch failed/);
  assert.equal(tries, W.RETRY_DELAYS_MS.length + 1);
  assert.equal(W.RETRY_DELAYS_MS.reduce((a, b) => a + b, 0), 67000);
});

// ─── رقم أُعيد استعماله بعد حذف الفاتورة (حادثة 7294، 2026-12-22) ───
const A7294 = { h: head(2, { Num: 7294 }), l: [line(2)] };
const B7294 = { h: head(8, { Num: 7294, Total: 310 }), l: [line(8, { Quant: 1 })] };
const run = async (t, snap) => { await t.cycle(snap); t.advance(300); return t.cycle(snap); };

test("invoice number reused after the first one was deleted: the new invoice is archived and sent once, the old ledger row is untouched", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await run(t, full([HIST, A7294]));
  const before = JSON.stringify([...t.ledger.rows]);
  const r = await run(t, full([HIST, B7294]));
  assert.equal(r.ledgerBlocked, 0);
  const jobs = t.store.jobs().filter((j) => j.number === "7294");
  assert.deepEqual(jobs.map((j) => [j.edariDocId, j.amount, j.status, j.version]).sort(), [["2", 620, "notified", 1], ["8", 310, "notified", 1]]);
  assert.match(jobs.find((j) => j.edariDocId === "8").edariDocKey, /~8$/);
  assert.equal(JSON.stringify([...t.ledger.rows].slice(0, 2)), before);
  assert.ok([...t.ledger.rows.values()].every((x) => x.confirmed), "archive and telegram both confirmed under the distinct key");
  assert.equal(t.edgeFake.state.sent.length, 2);
  t.restart();
  await run(t, full([HIST, B7294]));
  assert.equal(t.edgeFake.state.sent.length, 2, "never sent again");
  assert.equal(t.logs.filter((e) => e.event === "ledger_number_reused").length, 1);
});

test("two living invoices with the same number and date (7348): both archived and sent once each; the first is untouched", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await run(t, full([HIST, A7294]));
  const before = JSON.stringify([...t.ledger.rows]);
  const r = await run(t, full([HIST, A7294, B7294]));
  assert.equal(r.ledgerBlocked, 0);
  assert.equal(JSON.stringify([...t.ledger.rows].slice(0, 2)), before);
  await run(t, full([HIST, A7294, B7294]));
  assert.deepEqual(t.store.jobs().filter((j) => j.number === "7294").map((j) => [j.edariDocId, j.status]).sort(), [["2", "notified"], ["8", "notified"]]);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("the same content under a second internal id is a double entry: held for the owner", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await run(t, full([HIST, A7294]));
  await run(t, full([HIST, A7294, { h: head(8, { Num: 7294 }), l: [line(8)] }]));
  const job = t.store.jobs().find((j) => j.edariDocId === "8");
  assert.deepEqual([job.ownerRetryOnly, job.lastError], [true, "ledger_archive:doc_key_reuse_same_content"]);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("a job held before this update stays with the owner: the update sends nothing by itself", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await run(t, full([HIST, A7294]));
  await run(t, full([HIST, A7294, B7294]));
  const job = t.store.jobs().find((j) => j.edariDocId === "8");
  Object.assign(job, { status: "rendered", failed: true, ownerRetryOnly: true, ledger: {}, telegram: null, lastError: "ledger_archive:doc_key_conflict_previous_exists" });
  t.store.saveJob(job);
  const n = t.edgeFake.state.sent.length;
  await run(t, full([HIST, A7294, B7294]));
  assert.equal(t.edgeFake.state.sent.length, n);
});

test("number held by a document this worker does not know: held for the owner", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await run(t, full([HIST, A7294]));
  const old = t.store.jobs().find((j) => j.edariDocId === "2");
  old.ledger = {};
  t.store.saveJob(old);
  await run(t, full([HIST, B7294]));
  assert.match(t.store.jobs().find((j) => j.edariDocId === "8").lastError, /doc_key_conflict_unknown_holder/);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("7310: an edit the sync fingerprint cannot see (item swapped at the same price) ⇒ V2 once; differences older than the update are never sent", async () => {
  const REF2 = { items_raw: [...REF.items_raw, { Seq: 11, Num: "0006", Name1: "صنف بديل", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }] };
  const snapOf = (...docs) => ({ ...full([HIST, ...docs]), ...REF2 });
  const swapped = { h: W.h, l: [line(2, { Seq: 990, Mat: 11 })] };
  const other = { h: head(6), l: [line(6)] };
  const otherSwapped = { h: other.h, l: [line(6, { Mat: 11 })] };
  assert.deepEqual([...fingerprints(snapOf(W))], [...fingerprints(snapOf(swapped))], "the sync fingerprint really misses it");
  const t = await setup();
  t.baseline(snapOf());
  await t.cycle(snapOf(W, other)); t.advance(300); await t.cycle(snapOf(W, other));
  assert.equal(t.edgeFake.state.sent.length, 2);
  // حالة عامل قبل هذا التحديث، وفيها فاتورة عُدّلت سابقاً بلا رصد: مرجع صامت.
  delete t.store.state.edari.contentDrift; t.store.saveState(); t.restart();
  for (let i = 0; i < 3; i++) { await t.cycle(snapOf(W, otherSwapped)); t.advance(300); }
  assert.equal(t.edgeFake.state.sent.length, 2, "no historical burst");
  assert.equal(Object.keys(t.store.state.edari.contentDrift.ref).length, 1);
  for (let i = 0; i < 4; i++) { await t.cycle(snapOf(swapped, otherSwapped)); t.advance(300); }
  const v = t.store.jobs().filter((j) => j.edariDocId === "2");
  assert.deepEqual(v.map((j) => [j.version, j.changeKind, j.status]).sort(), [[1, "new", "notified"], [2, "edited", "notified"]]);
  assert.equal(t.edgeFake.state.sent.length, 3, "one message for the edit, none repeated");
  // رجوع الفاتورة القديمة إلى نسختها المؤرشفة ثم تعديلها مجدداً تعديل حقيقي.
  for (let i = 0; i < 3; i++) { await t.cycle(snapOf(swapped, { h: other.h, l: [line(6, { Mst: 2 })] })); t.advance(300); }
  assert.equal(t.edgeFake.state.sent.length, 4);
});

test("30/12: an idle cycle never signs in; a failed sign-in stops the cycle before any upload, and the next cycle completes once", async () => {
  let down = false;
  const t = await setup({ connectFails: () => down });
  t.baseline(full([HIST]));
  const snap = full([HIST, W]);
  await t.cycle(snap); // المستند ينتظر الاستقرار: لا عمل للدفتر
  assert.equal(t.link.connects, 0);
  t.advance(300);
  down = true;
  await assert.rejects(t.cycle(snap), /sign-in failed/);
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.deepEqual(t.store.jobs().map((j) => [j.status, j.failed]), [["rendered", false]]);
  down = false;
  t.restart();
  await t.cycle(snap);
  assert.equal(t.link.connects, 1);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  t.restart();
  t.advance(300);
  await t.cycle(snap);
  assert.equal(t.link.connects, 1, "everything confirmed: no sign-in");
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("30/12: no scenario in this file reached the ledger before its sign-in was confirmed", () => {
  assert.deepEqual(rpcBeforeConnect, []);
});
