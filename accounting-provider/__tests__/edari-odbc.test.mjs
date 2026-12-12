// محوّل الإداري عبر ODBC: الحارس والمحوّل ببيانات وهمية فقط. لا اتصال بأي قاعدة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const guard = require("../adapters/edari-odbc/sql-guard.js");
const here = path.dirname(fileURLToPath(import.meta.url));

test("sql guard accepts plain SELECTs", () => {
  for (const q of [
    "SELECT COUNT(*) FROM T",
    "select a, b from t where c = 'x;y' and d = 'update'",
    'SELECT "Set" FROM "Insert" WHERE x > 1 ORDER BY 1',
    "  SELECT TOP 5 * FROM T",
  ]) assert.equal(guard.assertReadOnlySelect(q), q);
});

test("sql guard rejects anything that can write or chain", () => {
  for (const q of [
    "", "UPDATE t SET a = 1", "DELETE FROM t", "INSERT INTO t VALUES (1)",
    "SELECT 1; DELETE FROM t", "SELECT * INTO x FROM t", "SELECT 1 -- x", "SELECT /* x */ 1",
    "WITH a AS (SELECT 1) DELETE FROM t", "DROP TABLE t", "START TRANSACTION", "COMMIT",
    "SELECT 'unterminated", "EXEC p", "ALTER TABLE t ADD c INT", "SELECT 1 # x",
  ]) assert.throws(() => guard.assertReadOnlySelect(q), (e) => e.code === "SQL_NOT_READ_ONLY", q);
});

test("PowerShell guard word list equals the JS list", () => {
  const ps = fs.readFileSync(path.join(here, "../../tools/edari-read/edari-read-lib.ps1"), "utf8");
  const m = /\$EdariForbiddenWords\s*=\s*@\(([\s\S]*?)\)/.exec(ps);
  assert.ok(m, "word list not found in PowerShell lib");
  const words = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  assert.deepEqual(words, [...guard.FORBIDDEN_WORDS]);
});

const { createEdariOdbcAdapter, isoDate } = require("../adapters/edari-odbc/adapter.js");
const { toCanonical } = require("../lib/canonical-invoice.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const FIX = {
  items: [{ item_id: "963001", code: "963001", name: "قداحة", unit1_name: "قطعة", unit2_name: "علبة", unit2_factor: 50, unit3_name: "", unit3_factor: null }],
  prices: [1, 2, 3, 4, 5].map((level) => ({ item_id: "963001", level, unit1_price: level === 1 ? 0.2 : 0, unit2_price: level === 1 ? 10 : 0, unit3_price: null })),
  stock: [{ item_id: "963001", store_id: "1", qty: -20 }],
  balances: [{ account_id: "2210367", code: "2210367", name: "x", balance: -411750, currency: "USD" }],
  invoices_changed: [
    { doc_id: "B2", number: "75", book_code: "3", date: "2026-11-30T00:00:00", party_id: "p", party_name: "n", store_id: "1", currency: "USD", rate: 1, total: 20, discount: 0, extra: 0, paid: 0, posted: 1, created_at: "2026-12-01T10:00:00Z", updated_at: null, cursor: "0002" },
    { doc_id: "B1", number: "74", book_code: "3", date: "30/11/2026", party_id: "p", party_name: "n", store_id: "1", currency: "USD", rate: 1, total: 10, discount: 0, extra: 0, paid: 0, posted: true, created_at: null, updated_at: null, cursor: "0001" },
  ],
  invoice_lines: [
    { doc_id: "B1", line_no: 1, item_id: "963001", unit: "علبة", unit_factor: 50, qty: 1, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: null },
    { doc_id: "B2", line_no: 1, item_id: "963001", unit: "علبة", unit_factor: 50, qty: 2, price: 10, discount: 0, extra: 0, store_id: "1", unit_cost: 7.5 },
  ],
};
const MAP = { books: { 3: { kind: "sale", channel: "wholesale" } }, priceLevels: { wholesale: 1, retail: null } };
const run = (fx = FIX) => async (name) => structuredClone(fx[name]);

test("committed mapping: every book has evidence; wholesale = SellPr1 from the item card; print fields proven with evidence", () => {
  for (const [k, b] of Object.entries(mappingFile.books)) {
    assert.match(k, /^\d:\d$/);
    assert.ok(b.evidence, `${k}: evidence`);
  }
  assert.equal(mappingFile.books["4:1"].channel, "wholesale");
  assert.equal(mappingFile.books["4:0"].channel, "retail");
  // قرار المالك 2026-12-02: مفرق الموقع يُكتب في «نصف الجملة» = SellPr2، و«المفرق» SellPr3 لا يُلمس.
  assert.deepEqual(mappingFile.priceLevels, { wholesale: 1, retail: 2 });
  assert.match(mappingFile.priceLevelsEvidence, /نصف الجملة» = SellPr2/);
  assert.match(mappingFile.priceLevelsEvidence, /0005/);
  assert.equal(mappingFile.itemIdentity.edariId, "File13n.Num");
  for (const k of ["unitByOUnt", "qtyIn", "partyKey", "currencyByCurr", "amountsIn", "paidField", "extraField", "retailSypRate"]) assert.notEqual(mappingFile.print[k], null, k);
  // 2026-12-10: الليرة = عملة 2 (الفاتورة 7206)، والمدفوع من Payment، والدليل مكتوب.
  assert.deepEqual(mappingFile.print.currencyByCurr, { 0: "USD", 2: "SYP" });
  assert.equal(mappingFile.print.paidField, "Payment");
  assert.match(mappingFile.print.evidence, /7206/);
  assert.deepEqual(Object.keys(mappingFile.stores), ["1", "2", "3", "4"]);
});

test("adapter maps items, all five price levels, stock and balances", async () => {
  const a = createEdariOdbcAdapter({ runQuery: run(), mapping: MAP });
  const items = await a.getItems();
  assert.deepEqual(items[0].units, [{ unit: "قطعة", factor: 1 }, { unit: "علبة", factor: 50 }]);
  const prices = await a.getPrices();
  assert.equal(prices.length, 5, "zero levels are kept, not dropped");
  assert.equal((await a.getStock())[0].qty, -20);
  assert.equal((await a.getBalances())[0].balance, -411750);
});

test("invoices: cursor order, lines attached, canonical-valid", async () => {
  const a = createEdariOdbcAdapter({ runQuery: run(), mapping: MAP });
  const p1 = await a.getInvoicesChangedSince(null);
  assert.deepEqual(p1.items.map((x) => x.number), ["74", "75"]);
  assert.equal(p1.nextCursor, "0002");
  for (const raw of p1.items) {
    const inv = toCanonical("edari", raw);
    assert.equal(inv.kind, "sale");
    assert.equal(inv.lines.length, 1);
  }
  assert.equal(p1.items[0].date, "2026-11-30");
  const p2 = await a.getInvoicesChangedSince("0001");
  assert.deepEqual(p2.items.map((x) => x.number), ["75"]);
  const p3 = await a.getInvoicesChangedSince("0002");
  assert.deepEqual(p3, { items: [], undated: [], nextCursor: "0002" });
});

test("invoices: a head without a date is reported as undated, never dropped, never stops the read", async () => {
  const heads = [
    ...FIX.invoices_changed,
    { ...FIX.invoices_changed[0], doc_id: "B40", number: "40", date: null, total: 5, cursor: "0003" },
    { ...FIX.invoices_changed[0], doc_id: "B41", number: "41", date: "1899-12-30T00:00:00", total: 6, cursor: "0004" },
    { ...FIX.invoices_changed[0], doc_id: "B42", number: "42", date: "", total: 7, cursor: "0005" },
  ];
  const a = createEdariOdbcAdapter({ runQuery: run({ ...FIX, invoices_changed: heads }), mapping: MAP });
  const p = await a.getInvoicesChangedSince(null);
  assert.deepEqual(p.items.map((x) => x.number), ["74", "75"]);
  assert.deepEqual(p.undated, [
    { docId: "B40", number: "40", bookCode: "3", total: 5, reason: "undated" },
    { docId: "B41", number: "41", bookCode: "3", total: 6, reason: "undated" },
    { docId: "B42", number: "42", bookCode: "3", total: 7, reason: "undated" },
  ]);
  assert.equal(p.items.length + p.undated.length, heads.length, "every head accounted for");
  assert.equal(p.nextCursor, "0005");
  await assert.rejects(a.getInvoice("B41"), (e) => e.code === "UNDATED");
  assert.equal((await a.getInvoice("B1")).number, "74");
  // a malformed (not empty) date still refuses instead of guessing
  const bad = createEdariOdbcAdapter({ runQuery: run({ ...FIX, invoices_changed: [{ ...FIX.invoices_changed[0], date: "2026/31/12" }] }), mapping: MAP });
  await assert.rejects(bad.getInvoicesChangedSince(null), (e) => e.code === "BAD_ROW");
});

test("adapter refuses instead of guessing", async () => {
  const noBook = createEdariOdbcAdapter({ runQuery: run(), mapping: { books: {}, priceLevels: {} } });
  await assert.rejects(noBook.getInvoicesChangedSince(null), (e) => e.code === "BOOK_UNMAPPED");
  await assert.rejects(noBook.readPrices(["963001"]), (e) => e.code === "LEVEL_UNMAPPED");
  const bad = createEdariOdbcAdapter({ runQuery: async () => [{ item_id: "x" }], mapping: MAP });
  await assert.rejects(bad.getStock(), (e) => e.code === "BAD_RESULT");
  const nan = createEdariOdbcAdapter({ runQuery: async () => [{ item_id: "x", store_id: "1", qty: "abc" }], mapping: MAP });
  await assert.rejects(nan.getStock(), (e) => e.code === "BAD_ROW");
  assert.throws(() => isoDate("Nov 30"), (e) => e.code === "BAD_ROW");
  assert.throws(() => createEdariOdbcAdapter({ runQuery: run(), mapping: { priceLevels: { wholesale: 7 } } }), (e) => e.code === "BAD_MAPPING");
});

test("readPrices returns contract levels from the verified level only", async () => {
  const a = createEdariOdbcAdapter({ runQuery: run(), mapping: { books: {}, priceLevels: { wholesale: 1, retail: 2 } } });
  const r = await a.readPrices(["963001"]);
  assert.deepEqual(r, [
    { itemId: "963001", level: "wholesale", unit1: 0.2, unit2: 10 },
    { itemId: "963001", level: "retail", unit1: 0, unit2: 0 },
  ]);
});

const os = require("os");
const shadowSync = require("../workers/edari-shadow-sync.js");
const modesLib = require("../lib/domain-modes.js");
const idmap = require("../lib/identity-map.js");

// لقطة خام بأسماء الإداري كما تكتبها edari-snapshot.ps1.
const RAW = {
  lines_watermark: [{ MaxCreated: "2026-12-02T01:36:02+02:00", MaxModified: "2026-12-02T02:25:07+02:00" }],
  items_raw: [{ Seq: 963001, Num: "963001", Name1: "قداحة", Unt1: "قطعة", Unt2: "علبة", UFactor2: 50, CurTot1: -20, CurAvrg: 0.15, Last: 0.15, SellPr1: 0.2, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0 }],
  accounts_raw: [{ Seq: 2210367, Num: "2210367", Name1: "x", Master: 82, SubCount: 0, Tot1: 100000, Tot2: 511750 }, { Seq: 82, Num: "82", Name1: "زبائن", SubCount: 3, Tot1: 1, Tot2: 0 },
    // حساب ورقي غير طرف (صندوق تحت 7): رصيده لا يدخل مقارنة الذمم.
    { Seq: 7, Num: "7", Name1: "صناديق", SubCount: 1, Tot1: 0, Tot2: 0 }, { Seq: 132, Num: "132", Name1: "صندوق", Master: 7, SubCount: 0, Tot1: 9270.51, Tot2: 0 }],
  masters_raw: [{ Seq: 1, Type: 2, Num: 1, Name: "مركز" }],
  stock_by_store: [{ Mat: 963001, Mst: 1, Qty: -20 }],
  invoice_heads_raw: [{ Seq: 1, Num: 74, Kind: 4, Book: 1, Date: "2026-12-01T00:00:00.000", Two: 2210367, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 10, UnPosted: false, remarks: "" }],
  invoice_fingerprint: [{ BillSeq: 1, NLines: 1, Amt: 10, Qty: 1, MaxVer: 4 }],
  invoice_lines_changed: [{ Seq: 9, BillSeq: 1, Kind: 4, Book: 1, Date: "2026-12-01T00:00:00.000", Mat: 963001, Mst: 1, Quant: 1, OBonus: 0, Price: 10, Equa: 1, OUnt: 2, OCurAvrg: 7.5, DtCreated: "2026-12-01T09:00:00+02:00", DtModified: null, Version: 4 }],
};

function writeSnapshot(fx, finishedAt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-snap-"));
  const queries = {};
  for (const [k, rows] of Object.entries(fx)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(rows)); queries[k] = { rows: rows.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", startedAt: finishedAt, finishedAt, queries }));
  return dir;
}
const approved = (entity, a, e) => ({ entity, ameenId: a, edariId: e, status: "approved", evidence: [{ kind: "code", ref: "x" }, { kind: "migration_file", ref: "y" }], approvedBy: "owner-test", approvedAt: "2026-12-01T00:00:00Z" });
const MAPRES = idmap.validateMap([approved("item", "g-963001", "963001"), approved("store", "s-main", "1"), approved("party", "g-cust", "2210367")]);
const WMAP = { books: mappingFile.books, priceLevels: { wholesale: 1, retail: null } };
const AMEEN = {
  getItems: async () => [{ itemId: "g-963001", unit2Factor: 50, wholesale: 0.2, retail: null }],
  getStock: async () => [{ itemId: "g-963001", storeId: "s-main", qty: -20 }],
  getBalances: async () => [{ partyId: "g-cust", balance: -411750 }],
};
const NOWMS = Date.parse("2026-12-02T04:00:00Z");

test("shadow worker: dry run by default, no rpc, clean when equal", async () => {
  assert.ok(MAPRES.ok, JSON.stringify(MAPRES.errors));
  const dir = writeSnapshot(RAW, "2026-12-02T03:55:00Z");
  let called = 0;
  const r = await shadowSync.runEdariShadow({ snapshotDir: dir, mapping: WMAP, ameen: AMEEN, mapResult: MAPRES, modes: modesLib.defaultModes(), edariAccess: { read: { verified: false }, write: { verified: false } }, rpc: async () => { called++; }, now: NOWMS });
  assert.equal(called, 0);
  for (const d of ["items_prices_read", "stock", "receivables"]) {
    assert.equal(r.domains[d].status, "dry_run", d);
    assert.equal(r.domains[d].total, 0, `${d}: ${JSON.stringify(r.domains[d].sample)}`);
  }
});

test("shadow worker: reports differences and records only in shadow mode", async () => {
  const fx = structuredClone(RAW);
  fx.stock_by_store[0].Qty = -920;
  const dir = writeSnapshot(fx, "2026-12-02T03:55:00Z");
  const modes = modesLib.defaultModes();
  modes.domains.stock = { primary: "ameen", shadow: "edari" };
  const access = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: false, method: null, evidence: null } };
  const calls = [];
  const r = await shadowSync.runEdariShadow({ snapshotDir: dir, mapping: WMAP, ameen: AMEEN, mapResult: MAPRES, modes, edariAccess: access, rpc: async (n, a) => { calls.push([n, a]); return 7; }, now: NOWMS });
  assert.equal(r.domains.stock.status, "recorded");
  assert.equal(r.domains.stock.total, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "accounting_shadow_record_run");
  assert.equal(calls[0][1].p_domain, "stock");
  assert.equal(r.domains.receivables.status, "dry_run");
});

test("shadow worker compares wholesale on the unit-1 price (SellPrN), not the always-null unit2", async () => {
  const fx = structuredClone(RAW);
  fx.items_raw[0].SellPr1 = 0.25;
  const r = await shadowSync.runEdariShadow({ snapshotDir: writeSnapshot(fx, "2026-12-02T03:55:00Z"), mapping: WMAP, ameen: AMEEN, mapResult: MAPRES, modes: modesLib.defaultModes(), edariAccess: {}, now: NOWMS });
  const d = r.domains.items_prices_read;
  assert.equal(d.total, 1, JSON.stringify(d.sample));
  assert.deepEqual([d.sample[0].field, d.sample[0].primary, d.sample[0].shadow], ["wholesale", 0.2, 0.25]);
});

test("shadow receivables: only party accounts are compared; an unmapped party is still reported", async () => {
  const fx = structuredClone(RAW);
  fx.accounts_raw.push({ Seq: 2210999, Num: "2210999", Name1: "y", Master: 82, SubCount: 0, Tot1: 5, Tot2: 0 });
  const r = await shadowSync.runEdariShadow({ snapshotDir: writeSnapshot(fx, "2026-12-02T03:55:00Z"), mapping: WMAP, ameen: AMEEN, mapResult: MAPRES, modes: modesLib.defaultModes(), edariAccess: {}, now: NOWMS });
  const d = r.domains.receivables;
  assert.equal(d.total, 1, JSON.stringify(d.sample));
  assert.deepEqual([d.sample[0].kind, d.sample[0].shadowId], ["extra_in_shadow", "2210999"]);
});

test("shadow worker refuses stale or unfinished snapshots", async () => {
  const dir = writeSnapshot(RAW, "2026-12-02T01:00:00Z");
  await assert.rejects(shadowSync.runEdariShadow({ snapshotDir: dir, mapping: WMAP, ameen: AMEEN, mapResult: MAPRES, modes: modesLib.defaultModes(), edariAccess: {}, now: NOWMS }), /stale/);
});

test("shadow edari cannot be enabled without verified read access", () => {
  const modes = modesLib.defaultModes();
  modes.domains.stock = { primary: "ameen", shadow: "edari" };
  const unverified = { read: { verified: false, method: null, evidence: null }, write: { verified: false, method: null, evidence: null } };
  assert.throws(() => modesLib.validateModes(modes, unverified), { code: "EDARI_READ_UNVERIFIED" });
});

const norm = require("../adapters/edari-odbc/normalize.js");
const syncState = require("../workers/edari-sync-state.js");

test("normalize: balances = Tot1 - Tot2 on leaf accounts; stock per store; invoices canonical", async () => {
  const b = norm.balances(RAW);
  assert.deepEqual(b.map((x) => [x.code, x.balance]), [["2210367", -411750], ["132", 9270.51]]);
  assert.deepEqual(norm.stores(RAW), [{ storeSeq: "1", num: "1", name: "مركز" }]);
  const a = createEdariOdbcAdapter({ runQuery: norm.runQueryFromRaw(RAW), mapping: { books: mappingFile.books, priceLevels: {} } });
  const page = await a.getInvoicesChangedSince(null);
  const inv = toCanonical("edari", page.items[0]);
  assert.equal(inv.channel, "wholesale");
  assert.equal(inv.createdAt, "2026-12-01T09:00:00+02:00");
  assert.equal(norm.prices(RAW).length, 5);
});

test("sync state: first run is a silent baseline; then new, changed and deleted are detected", () => {
  let st = { ...syncState.EMPTY, fingerprints: {} };
  const r1 = syncState.advance(st, RAW, { now: "2026-12-02T04:00:00Z" });
  assert.equal(r1.baseline, true);
  assert.deepEqual([r1.added, r1.changed, r1.deleted], [[], [], []]);
  assert.equal(r1.historical, 1);
  assert.equal(r1.state.cursor, "2026-12-02T02:25:07+02:00");
  st = r1.state;
  const raw2 = structuredClone(RAW);
  raw2.invoice_heads_raw.push({ ...RAW.invoice_heads_raw[0], Seq: 2, Num: 75 });
  raw2.invoice_fingerprint.push({ BillSeq: 2, NLines: 1, Amt: 5, Qty: 1, MaxVer: 4 });
  raw2.invoice_fingerprint[0].MaxVer = 5;
  const r2 = syncState.advance(st, raw2);
  assert.deepEqual([r2.added, r2.changed, r2.deleted], [["2"], ["1"], []]);
  const raw3 = structuredClone(raw2);
  raw3.invoice_heads_raw = raw3.invoice_heads_raw.filter((h) => h.Seq !== 1);
  raw3.invoice_fingerprint = raw3.invoice_fingerprint.filter((f) => f.BillSeq !== 1);
  const r3 = syncState.advance(r2.state, raw3);
  assert.deepEqual([r3.added, r3.changed, r3.deleted], [[], [], ["1"]]);
});

test("sync state persists atomically", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "edari-state-")), "s.json");
  const r = syncState.advance({ ...syncState.EMPTY, fingerprints: {} }, RAW);
  syncState.saveState(f, r.state);
  assert.deepEqual(syncState.loadState(f), r.state);
});

test("timestamps without a zone never drive emission (no UTC misreading)", async () => {
  const raw = structuredClone(RAW);
  raw.invoice_lines_changed[0].DtCreated = "2026-12-01T09:00:00.000";
  const a = createEdariOdbcAdapter({ runQuery: norm.runQueryFromRaw(raw), mapping: { books: mappingFile.books, priceLevels: {} } });
  const inv = toCanonical("edari", (await a.getInvoicesChangedSince(null)).items[0]);
  assert.equal(inv.createdAt, null);
  const { emissionDecision } = require("../lib/canonical-invoice.js");
  assert.equal(emissionDecision(inv, { activeProvider: "edari", cutoverAt: "2026-12-01T00:00:00Z" }), "suppress_unknown_created_at");
});

test("cutover compares real instants across zones", () => {
  const { emissionDecision } = require("../lib/canonical-invoice.js");
  const base = { provider: "edari", migratedFromAmeen: false };
  assert.equal(emissionDecision({ ...base, createdAt: "2026-12-05T05:59:00+03:00" }, { activeProvider: "edari", cutoverAt: "2026-12-05T03:00:00Z" }), "suppress_before_cutover");
  assert.equal(emissionDecision({ ...base, createdAt: "2026-12-05T06:01:00+03:00" }, { activeProvider: "edari", cutoverAt: "2026-12-05T03:00:00Z" }), "emit");
});

test("incremental pass: new/changed without false deletions; same hash as the full pass", () => {
  const r1 = syncState.advance({ ...syncState.EMPTY, fingerprints: {} }, RAW);
  const inc = { lines_watermark: RAW.lines_watermark, invoice_heads_changed: [], invoice_lines_changed: [] };
  const r2 = syncState.advance(r1.state, inc);
  assert.deepEqual([r2.added, r2.changed, r2.deleted], [[], [], []]);
  assert.equal(Object.keys(r2.state.fingerprints).length, 1, "absent from batch != deleted");
  const inc2 = { lines_watermark: RAW.lines_watermark, invoice_heads_changed: RAW.invoice_heads_raw, invoice_lines_changed: RAW.invoice_lines_changed };
  const r3 = syncState.advance(r2.state, inc2);
  assert.deepEqual([r3.added, r3.changed], [[], []], "line-derived fingerprint equals the SQL aggregate fingerprint");
  assert.throws(() => syncState.advance({ ...syncState.EMPTY, fingerprints: {} }, inc), /full pass/);
});
