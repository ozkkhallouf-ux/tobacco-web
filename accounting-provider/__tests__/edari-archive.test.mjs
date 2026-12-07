// مصدر الإداري لعامل أرشفة Drive + تيليغرام (workers/edari-archive.js) — Drive وEdge والدفتر وهمية بالذاكرة،
// وفواتير إداري مصطنعة. بلا شبكة ولا بيانات زبائن حقيقية.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const EA = require("../workers/edari-archive.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");
const DA = path.join(path.dirname(require.resolve("../workers/edari-archive.js")), "..", "..", "tools", "drive-invoice-archive");
const fakes = require(path.join(DA, "__tests__", "fakes.cjs"));
const { createStore } = require(path.join(DA, "lib", "store.js"));
const { createDrive } = require(path.join(DA, "lib", "drive.js"));
const { createEdge } = require(path.join(DA, "lib", "edge.js"));
const { paperFor } = require(path.join(DA, "..", "manual-a4-print", "lib", "paper.js"));

const CUTOVER = "2026-12-05T00:00:00Z";
const RW = { read: { verified: true, method: "test-only", evidence: "fixture" } };
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const MAPPING = { books: mappingFile.books, print: PRINT };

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
  accounts_raw: [{ Seq: 700, Num: "2210258", Name1: "محل تجريبي", Address: "0991000000", SubCount: 0, Tot1: 1500, Tot2: 1000 }],
};
// Book 1 = دفتر الجملة («مبيعات»)، Book 0 = دفتر المفرق («مبيعات مركز»، الكاشير).
const head = (seq, o = {}) => ({ Seq: seq, Num: 100 + seq, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (seq, o = {}) => ({ Seq: seq * 10, BillSeq: seq, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-05T09:15:00+03:00", DtModified: null, Version: 1, ...o });
function full(docs) {
  return { lines_watermark: [{ MaxCreated: "2026-12-05T09:15:00+03:00", MaxModified: null }], invoice_heads_raw: docs.map((d) => d.h), invoice_lines_changed: docs.flatMap((d) => d.l), ...REF };
}
const HIST = { h: head(1, { Date: "2026-11-20T00:00:00+03:00" }), l: [line(1, { DtCreated: "2026-11-20T10:00:00+03:00" })] };
const W = { h: head(2), l: [line(2)] };
const RETAIL = { h: head(3, { Book: 0 }), l: [line(3, { Book: 0 })] };
const MIGRATED = { h: head(4, { remarks: "أمين مبيعات 5512" }), l: [line(4)] };
const BEFORE = { h: head(5, { Date: "2026-12-04T00:00:00+03:00" }), l: [line(5, { DtCreated: "2026-12-04T11:00:00+03:00" })] };

// دفتر مُصدِرات وهمي بدلالة accounting_emitter_claim/begin_effect/finish: سطر فريد لكل (emitter, provider, doc_type, doc_id).
function fakeLedger() {
  const rows = new Map();
  const calls = [];
  const key = (a) => `${a.p_emitter}|${a.p_provider}|${a.p_doc_type}|${a.p_doc_id}`;
  async function rpc(name, a) {
    calls.push([name, a]);
    if (name === "accounting_emitter_claim") {
      if (a.p_migrated !== false) return { emit: false, reason: "suppress_migrated" };
      const r = rows.get(key(a));
      if (!r) { rows.set(key(a), { token: a.p_token, confirmed: false, started: false, docKey: a.p_doc_key }); return { emit: true, reason: "claimed" }; }
      return { emit: false, reason: r.confirmed ? "already_emitted" : "in_progress" };
    }
    if (name === "accounting_emitter_begin_effect") { const r = rows.get(key(a)); r.started = true; return { go: true, reason: "effect_started" }; }
    if (name === "accounting_emitter_finish") { const r = rows.get(key(a)); if (!r) return "not_claimed"; r.confirmed = true; return "confirmed"; }
    throw new Error(`unexpected rpc ${name}`);
  }
  return { rows, calls, rpc };
}

async function setup({ mode = "live", ledgerMode = "enforce", flag = true, loaded = modes(), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-archive-")), ledger = fakeLedger() } = {}) {
  const renderer = fakes.createFakeRenderer();
  const drive = fakes.createFakeDrive();
  const edgeFake = await fakes.createFakeEdge();
  let clock = Date.parse("2026-12-05T12:00:00Z");
  const now = () => clock;
  const logs = [];
  const cfg = EA.edariConfig({ mode, ledgerMode, dataDir, edgeUrl: edgeFake.url });
  const state = { loaded, flag };
  const build = () => {
    const store = createStore(dataDir, now);
    const driveClient = createDrive({ credentials: { client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-test-secret-value", refresh_token: "1//refresh-token-for-tests-only" }, expectedEmail: cfg.expectedAccountEmail, fetchImpl: drive.fetchImpl, now });
    const edge = createEdge({ url: edgeFake.url, secret: edgeFake.state.secret, fetchImpl: edgeFake.fetchImpl, host: "TEST" });
    const ea = EA.createEdariArchive({ cfg, store, renderer, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => driveClient, edge, rpc: ledger.rpc, log: (e) => logs.push(e), now,
      loadModesFile: () => state.loaded, flagPresent: () => state.flag, mapping: MAPPING });
    return { store, ea };
  };
  let env = build();
  return {
    cfg, drive, edgeFake, ledger, logs, renderer, state, dataDir,
    get store() { return env.store; },
    restart() { env = build(); },
    advance(sec) { clock += sec * 1000; },
    baseline(snap) { return env.ea.baseline(snap); },
    cycle(snap) { return env.ea.cycle({ snap, host: "TEST", version: "test" }); },
  };
}

test("Edari new wholesale invoice: archived and sent once; cashier, migrated and pre-cutover never", async () => {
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
  assert.equal(job.status, "notified");
  assert.equal(job.provider, "edari");
  assert.equal(job.edariDocId, "2");
  assert.equal(job.number, "102");
  assert.equal(job.sourceGuid, EA.derivedGuid("invoice", "2"));
  assert.match(job.sourceGuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(job.amount, 620);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.match(t.drive.pathOf(t.drive.pdfFiles()[0]), /^OZK Tobacco Archive\/فواتير مبيعات الجملة\/2026\/12\/محل تجريبي \[[0-9a-f]{8}\]\/محل تجريبي - فاتورة رقم 102 - 05-12-2026\.pdf$/);
  assert.equal(t.edgeFake.state.sent.length, 1);
  // دفتر المُصدِرات: مطالبة archive ثم telegram لفاتورة الجملة وحدها، وكلتاهما مؤكدة بعد الأثر.
  const claims = t.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").map(([, a]) => `${a.p_emitter}:${a.p_doc_id}:${a.p_doc_key}`);
  assert.deepEqual(claims, ["archive:2:sale:wholesale:102:2026-12-05", "telegram:2:sale:wholesale:102:2026-12-05"]);
  assert.ok([...t.ledger.rows.values()].every((x) => x.confirmed && x.started));
  const skipped = t.store.state.edari.skipped;
  assert.equal(skipped["4"].decision, "suppress_migrated");
  assert.equal(skipped["5"].decision, "suppress_before_cutover");
  assert.equal(skipped["3"], undefined, "cashier receipts are simply out of the archive (no record)");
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

test("edited invoice ⇒ V2 beside V1 (as the Ameen archive does); edits to historical invoices are ignored", async () => {
  const t = await setup();
  t.baseline(full([HIST]));
  await t.cycle(full([HIST, W]));
  t.advance(300);
  await t.cycle(full([HIST, W]));
  const W2 = { h: head(2, { Total: 930 }), l: [line(2, { Quant: 3, DtCreated: "2026-12-05T14:59:00+03:00" })] };
  const HIST2 = { h: head(1, { Date: "2026-11-20T00:00:00+03:00", Total: 930 }), l: [line(1, { Quant: 3, DtCreated: "2026-12-05T14:59:00+03:00" })] };
  await t.cycle(full([HIST2, W2]));
  t.advance(300);
  const r = await t.cycle(full([HIST2, W2]));
  assert.equal(r.detect.created, 1);
  const versions = t.store.jobs().sort((a, b) => a.version - b.version);
  assert.deepEqual(versions.map((j) => [j.edariDocId, j.version, j.changeKind, j.status]), [["2", 1, "new", "notified"], ["2", 2, "edited", "notified"]]);
  assert.equal(t.drive.pdfFiles().length, 2);
  const v2Claims = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_doc_id === "2:v2");
  assert.deepEqual(v2Claims.map(([, a]) => a.p_doc_key), ["sale:wholesale:102:2026-12-05:v2", "sale:wholesale:102:2026-12-05:v2"]);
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
