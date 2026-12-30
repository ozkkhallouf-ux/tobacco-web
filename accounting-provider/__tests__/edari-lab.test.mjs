// مختبر مشغّلات الإداري (tools/edari-lab): أداة المقارنة وعامل النتائج التجارية على بيانات وهمية، وحرّاس العزل نصّياً.
// PowerShell غير متاح هنا؛ السلوك الفعلي لحرّاس PS يثبته tools/tests/Test-EdariLabGuards.ps1 على Windows PowerShell 5.1 في CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const comparePath = path.join(root, "tools", "edari-lab", "compare-results.mjs");
const cmp = await import(pathToFileURL(comparePath).href);
const { businessView } = require("../workers/edari-lab-business.js");

const T = "2026-12-02T15:00:00+03:00";
function writeSnapshot(raw, { finishedAt = T } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-lab-"));
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length, ms: 1 }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: finishedAt, finishedAt, queries }));
  return dir;
}
function fakeRaw() {
  return {
    items_raw: [
      { Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5.76, SellPr2: 6, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 120 },
      { Seq: 11, Num: "0006", Name1: "مادة ثانية", Unt1: "كروز", Unt2: "", UFactor2: 0, SellPr1: 1.25, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 3 },
    ],
    accounts_raw: [
      { Seq: 7, Num: "13", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 1 },
      { Seq: 701, Num: "132", Name1: "صندوق", Master: 7, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 8201, Num: "1101", Name1: "زبون", Master: 82, Acur: 0, SubCount: 0, Tot1: 500, Tot2: 0 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 120 }, { Mat: 10, Mst: 4, Qty: 9 }, { Mat: 11, Mst: 1, Qty: 3 }],
    ledger_raw: [],
    invoice_heads_raw: [],
    invoice_lines_changed: [],
    lines_watermark: [{ MaxCreated: "2026-12-02T14:00:00+03:00", MaxModified: "1899-12-30T00:00:00+02:00" }],
  };
}

test("normalize: dates (offset, /Date()/, 1899-12-30 sentinel), strings, bytes, numbers", () => {
  const { normalizeValue } = cmp;
  assert.equal(normalizeValue("1899-12-30T00:00:00+02:00"), null, "sentinel with offset");
  assert.equal(normalizeValue("1899-12-30 00:00:00"), null, "sentinel without offset");
  assert.deepEqual(normalizeValue("2026-12-01T10:00:00+03:00"), { $date: "2026-12-01T10:00:00" });
  assert.deepEqual(normalizeValue("2026-12-01T10:00:00.000"), { $date: "2026-12-01T10:00:00" }, "zero fraction dropped");
  const localMs = new Date(2026, 11, 1, 10, 0, 0).getTime();
  assert.deepEqual(normalizeValue(`/Date(${localMs})/`), { $date: "2026-12-01T10:00:00" }, "serializer date -> local wall clock");
  assert.equal(normalizeValue(`/Date(${new Date(1899, 11, 30).getTime()})/`), null, "serializer sentinel");
  assert.equal(normalizeValue("  ماستر  "), "ماستر", "trimmed");
  assert.equal(normalizeValue(""), null, "empty string = null");
  assert.equal(normalizeValue("0005"), "0005", "item numbers keep leading zeros");
  assert.deepEqual(normalizeValue([1, 2, 255]), { $bytes: Buffer.from([1, 2, 255]).toString("base64") });
  assert.equal(normalizeValue(0.1 + 0.2), 0.3, "double noise");
  assert.equal(normalizeValue(5), 5);
});

test("compareTable: order-free keyed match; value, type, missing rows and column case are differences", () => {
  const { compareTable } = cmp;
  const a = [{ Seq: 1, Num: "0005", Pr: 5.76 }, { Seq: 2, Num: "0006", Pr: 1.25 }];
  assert.equal(compareTable(a, [...a].reverse()).ok, true);
  const v = compareTable(a, [{ Seq: 1, Num: "0005", Pr: 5.77 }, { Seq: 2, Num: "0006", Pr: 1.25 }]);
  assert.equal(v.ok, false);
  assert.equal(v.valueDiffs, 1);
  assert.deepEqual(v.sample[0], { key: [1], column: "Pr", kind: "value", a: 5.76, b: 5.77 });
  const t = compareTable(a, [{ Seq: 1, Num: 5, Pr: 5.76 }, { Seq: 2, Num: "0006", Pr: 1.25 }]);
  assert.equal(t.typeDiffs, 1, "string '0005' vs number 5");
  const m = compareTable(a, [a[0], { Seq: 3, Num: "0007", Pr: 1 }]);
  assert.deepEqual([m.onlyA, m.onlyB], [1, 1]);
  const c = compareTable(a, a.map((r) => ({ SEQ: r.Seq, Num: r.Num, Pr: r.Pr })));
  assert.equal(c.ok, false, "column name case changes are visible to consumers (r.Seq)");
  assert.deepEqual(c.columnsOnlyA, ["Seq"]);
  const eps = compareTable([{ Seq: 1, X: 1.0000000000001 }], [{ Seq: 1, X: 1 }], { epsilon: 1e-9 });
  assert.equal(eps.ok, true, "decimal/double noise within epsilon");
  const d = compareTable([{ Seq: 1, X: 1 }, { Seq: 1, X: 2 }], [{ Seq: 1, X: 2 }, { Seq: 1, X: 1 }]);
  assert.match(d.keyFallback, /duplicate keys/);
  assert.equal(d.ok, true);
  const w = compareTable([{ MaxCreated: "2026-12-02T14:00:00+03:00" }], [{ MaxCreated: "2026-12-02T14:00:00" }], { keys: [] });
  assert.equal(w.ok, true, "watermark row, no key: whole-row multiset");
});

test("raw snapshots + CLI: identical => exit 0, a changed cell => exit 3 with keyed diff and counts", () => {
  const A = writeSnapshot(fakeRaw());
  const rawB = fakeRaw();
  rawB.items_raw.reverse();
  const localMs = new Date(2026, 11, 2, 14, 0, 0).getTime();
  rawB.lines_watermark = [{ MaxCreated: `/Date(${localMs})/`, MaxModified: null }];
  const B = writeSnapshot(rawB);
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "edari-lab-out-")), "raw.json");
  let r = spawnSync(process.execPath, [comparePath, "raw", "--a", A, "--b", B, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const ok = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.counts.stock_by_store, { a: 3, b: 3, ok: true });

  rawB.stock_by_store[0].Qty = 119;
  const B2 = writeSnapshot(rawB);
  r = spawnSync(process.execPath, [comparePath, "raw", "--a", A, "--b", B2, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 3);
  const bad = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(bad.tables.stock_by_store.ok, false);
  assert.deepEqual(bad.tables.stock_by_store.sample[0], { key: [10, 1], column: "Qty", kind: "value", a: 120, b: 119 });
  r = spawnSync(process.execPath, [comparePath, "nope", "--a", A, "--b", B, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 1);
});

test("business view: same snapshot data through both providers => identical; a stock change is caught", async () => {
  const vA = await businessView({ snapshotDir: writeSnapshot(fakeRaw()), date: "2026-12-02" });
  const rawB = fakeRaw();
  rawB.items_raw.reverse();
  rawB.stock_by_store.reverse();
  const vB = await businessView({ snapshotDir: writeSnapshot(rawB, { finishedAt: "2026-12-02T15:10:00+03:00" }), date: "2026-12-02" });
  assert.equal(vA.schema, "ozk.edari-lab-business.v1");
  assert.equal(vA.business.stock.ok, true);
  assert.equal(vA.business.prices.ok, true);
  assert.equal(vA.business.balances.ok, true);
  const same = cmp.compareBusiness(vA, vB);
  assert.equal(same.ok, true, JSON.stringify(same.sections, null, 1).slice(0, 2000));

  const rawC = fakeRaw();
  rawC.stock_by_store[1].Qty = 8;
  const vC = await businessView({ snapshotDir: writeSnapshot(rawC), date: "2026-12-02" });
  const diff = cmp.compareBusiness(vA, vC);
  assert.equal(diff.ok, false);
  assert.equal(diff.sections.stock.equal, false);
  assert.equal(diff.sections.prices.equal, true);
  assert.ok(diff.sections.stock.diffs.some((d) => d.kind === "onlyA" && d.value.qty === 9));

  // فشل الدالة في الطرفين بالرمز نفسه «متساوٍ» لكنه لا يُعدّ نجاحاً كاملاً.
  const failBoth = cmp.compareBusiness({ business: { x: { ok: false, code: "BOOK_UNMAPPED", message: "m" } } }, { business: { x: { ok: false, code: "BOOK_UNMAPPED", message: "m" } } });
  assert.equal(failBoth.ok, true);
  assert.equal(failBoth.allSucceeded, false);
  assert.equal(failBoth.passed, false, "an identical failure on both sides never passes the lab");
  assert.equal(same.passed, true);
  const fbDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-lab-fb-"));
  const fbView = { business: { stock: { ok: false, code: "E", message: "m" } } };
  fs.writeFileSync(path.join(fbDir, "a.json"), JSON.stringify(fbView));
  fs.writeFileSync(path.join(fbDir, "b.json"), JSON.stringify(fbView));
  const cli = spawnSync(process.execPath, [comparePath, "business", "--a", path.join(fbDir, "a.json"), "--b", path.join(fbDir, "b.json"), "--out", path.join(fbDir, "o.json")], { encoding: "utf8" });
  assert.equal(cli.status, 3, "CLI: identical failure on both sides => exit 3, not 0");
  assert.deepEqual(failBoth.failedBoth, ["x"]);
});

// فواتير بيع وهمية بتعيين الطباعة المرشّح (كما في edari-autoprint.test.mjs).
const PRINT_MAP = {
  unitByOUnt: { 0: "unit1", 1: "unit1", 2: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 0: "USD", 2: "SYP" },
  amountsIn: "invoice", paidField: "none", extraField: "none",
  retailSypRate: { pattern: "ل\\.?س\\.?\\s*سعر\\s*([0-9][0-9,.]*)", min: 5000, max: 50000 }, displayCarton: true,
};
function salesRaw() {
  const raw = fakeRaw();
  const head = (o) => ({ Seq: 1, Num: 101, Kind: 4, Book: 1, Date: "2026-12-02T00:00:00+03:00", Two: 8201, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 20, UnPosted: false, remarks: "", ...o });
  const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 10, OUnt: 0, OCurAvrg: 8, DtCreated: "2026-12-02T10:00:00+03:00", DtModified: null, Version: 1, ...o });
  raw.invoice_heads_raw = [head({ Seq: 1, Num: 101 }), head({ Seq: 2, Num: 102, Total: 12.5 })];
  raw.invoice_lines_changed = [line({ Seq: 10, BillSeq: 1 }), line({ Seq: 20, BillSeq: 2, Mat: 11, Quant: 10, Price: 1.25 })];
  raw.invoice_fingerprint = [{ BillSeq: 1, NLines: 1, Amt: 20, Qty: 2, MaxVer: 1 }, { BillSeq: 2, NLines: 1, Amt: 12.5, Qty: 10, MaxVer: 1 }];
  return raw;
}

test("sync + print parity: same invoices => identical fingerprints and A4/80mm output; a line or posting change is caught", async () => {
  const require2 = createRequire(import.meta.url);
  const mapping = require2("../config/edari-odbc.mapping.json");
  const mapFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "edari-lab-map-")), "print-mapping.json");
  fs.writeFileSync(mapFile, JSON.stringify({ books: mapping.books, print: PRINT_MAP }));
  const view = (raw) => businessView({ snapshotDir: writeSnapshot(raw), date: "2026-12-02", printInputs: { mapping: mapFile } });

  const vA = await view(salesRaw());
  assert.equal(vA.business.sync.ok, true);
  assert.equal(Object.keys(vA.business.sync.value.fingerprints).length, 2);
  assert.equal(vA.print.ok, true, JSON.stringify(vA.print));
  assert.equal(vA.print.value.printable, 2);
  assert.match(vA.print.value.docs[0].a4Sha256, /^[0-9a-f]{64}$/);
  assert.ok(vA.print.value.docs[0].receipt, "sale => 80mm receipt fields");

  const rawB = salesRaw();
  rawB.invoice_heads_raw.reverse(); rawB.invoice_lines_changed.reverse(); rawB.invoice_fingerprint.reverse();
  const same = cmp.compareBusiness(vA, await view(rawB));
  assert.equal(same.ok, true, JSON.stringify(same.sections, null, 1).slice(0, 2000));
  assert.equal(same.sections.print.equal, true);
  assert.equal(same.sections.sync.equal, true);

  const rawC = salesRaw();
  rawC.invoice_lines_changed[1].Price = 1.3; // ADO.NET يقرأ سعراً مختلفاً
  const c = cmp.compareBusiness(vA, await view(rawC));
  assert.equal(c.sections.print.equal, false, "printed paper differs");

  const rawD = salesRaw();
  rawD.invoice_heads_raw[0].UnPosted = true; // حالة الترحيل تُقرأ مختلفة
  const d = cmp.compareBusiness(vA, await view(rawD));
  assert.equal(d.sections.sync.equal, false, "fingerprint differs => the worker would see a changed invoice");

  // بلا --print-mapping لا قسم طباعة؛ وتعيين بحقل طباعة غير مثبت (null) يُرفض صراحةً لا يُخمَّن.
  const noPrint = await businessView({ snapshotDir: writeSnapshot(salesRaw()), date: "2026-12-02" });
  assert.equal(noPrint.print, null);
  const nullMap = path.join(path.dirname(mapFile), "null-mapping.json");
  fs.writeFileSync(nullMap, JSON.stringify({ ...mapping, print: { ...mapping.print, paidField: null } }));
  const refused = await businessView({ snapshotDir: writeSnapshot(salesRaw()), date: "2026-12-02", printInputs: { mapping: nullMap } });
  assert.equal(refused.print.ok, false);
});

test("write outcomes: identical steps that held => ok; a different status or a step that did not hold => not ok", () => {
  const steps = [
    { step: "dry_run", status: "dry_run_rolled_back", exitCode: 0, errorClass: null, allVerified: true, expectedHeld: true, valuesAfter: { "0005|1": 5.76 }, wallMs: 900 },
    { step: "conflict", status: "failed_rolled_back", exitCode: 2, errorClass: "CONFLICT", allVerified: true, expectedHeld: true, valuesAfter: { "0005|1": 5.76 }, wallMs: 800 },
  ];
  const a = { steps };
  const b = { steps: steps.map((s) => ({ ...s, wallMs: s.wallMs * 3 })) };
  assert.equal(cmp.compareWriteOutcomes(a, b).ok, true, "time is not compared");
  const c = { steps: steps.map((s, i) => (i === 1 ? { ...s, status: "committed", exitCode: 0, errorClass: null } : s)) };
  const r = cmp.compareWriteOutcomes(a, c);
  assert.equal(r.ok, false);
  assert.equal(r.identical, false);
  const d = { steps: steps.map((s) => ({ ...s, expectedHeld: false })) };
  assert.equal(cmp.compareWriteOutcomes(d, d).ok, false, "identical but wrong is not a pass");
});

test("performance: medians, rows/sec, ratios and the slowdown limit", () => {
  const run = (wall, q, ws) => ({ exitCode: 0, wallMs: wall, peakWorkingSetMB: ws, cpuMs: wall / 2, queries: { items_raw: { rows: 1000, ms: q } } });
  const a = { runs: [run(1000, 100, 80), run(1100, 110, 82), run(1050, 105, 81)] };
  const b = { runs: [run(1200, 120, 90), run(1300, 130, 95), run(1250, 125, 92)] };
  const r = cmp.comparePerf(a, b, { maxSlowdown: 1.5 });
  assert.equal(r.ok, true);
  assert.equal(r.wallRatio, Math.round((1250 / 1050) * 1000) / 1000);
  assert.equal(r.queries.items_raw.a.rowsPerSec, Math.round((1000 / 105) * 1000));
  assert.equal(cmp.comparePerf(a, b, { maxSlowdown: 1.1 }).ok, false);
  assert.equal(cmp.comparePerf(a, { runs: [{ ...run(1, 1, 1), exitCode: 2 }] }).ok, false, "a failed run fails the suite");
  assert.equal(cmp.percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(cmp.percentile([5, 1, 3, 2, 4], 95), 5);
});

test("isolation guards (text): connection layer, lab scripts, config example, CI wiring", () => {
  const conn = read("tools/edari-read/edari-connection.ps1");
  assert.ok(/^[\x00-\x7F]*$/.test(conn), "PS 5.1: ASCII only");
  assert.match(conn, /function Test-EdariLabMode \{ return \(\[string\]\$env:OZK_EDARI_LAB -eq '1'\) \}/);
  assert.match(conn, /if \(-not \(Test-EdariLabMode\)\) \{ return \}/, "guard is a no-op outside lab mode");
  assert.match(conn, /if \(\$Port -eq 16000\) \{ throw 'edari lab: port 16000/);
  assert.match(conn, /\^edari20\\d\\d\$/);
  assert.match(conn, /'\^ozk_sandbox_\[a-z0-9_\]\{1,40\}\$'/);
  assert.match(conn, /OZK_EDARI_LAB_CONNECTION_CONFIG/);
  assert.match(conn, /function Use-EdariConnectionConfig/);
  // كل باني اتصال يمرّ بالحارس.
  assert.match(conn, /Assert-EdariLabTarget -DataPath \$DataPath/);
  assert.match(conn, /Assert-EdariLabTarget -Port \$Port -Alias \$Alias/);
  assert.match(conn, /Assert-EdariLabTarget -ConnectionString \$ConnectionString/);
  assert.match(read("tools/edari-read/edari-read-lib.ps1"), /Assert-EdariLabTarget -Port \$Port -Alias \$Alias/);

  const labDir = path.join(root, "tools", "edari-lab");
  const ps = fs.readdirSync(labDir).filter((f) => f.endsWith(".ps1"));
  assert.deepEqual(ps.sort(), ["Invoke-EdariLab.ps1", "edari-lab-lib.ps1", "inspect-adonet-provider.ps1", "lab-soak-worker.ps1", "prepare-sandbox.ps1"]);
  for (const f of ps) {
    const src = fs.readFileSync(path.join(labDir, f), "utf8");
    assert.ok(/^[\x00-\x7F]*$/.test(src), `${f}: ASCII only`);
    assert.doesNotMatch(src, /function Git\b/i, `${f}: no function named Git`);
    assert.doesNotMatch(src, /\$\w+\s*=\s*if\s*\(/, `${f}: no '$x = if (...)'`);
    assert.doesNotMatch(src, /send-telegram|telegram-notification|print-edari|cashier|ameen-autoprint|supabase-client|Invoke-RestMethod|Invoke-WebRequest|Net\.WebClient|HttpClient/i, `${f}: no Telegram, printing, Supabase or HTTP`);
    const refs = [...new Set([...src.matchAll(/[A-Za-z0-9_.-]+\.ps1/g)].map((m) => m[0]))];
    for (const r of refs) assert.ok(["edari-lab-lib.ps1", "edari-connection.ps1", "edari-read-lib.ps1", "edari-snapshot.ps1", "edari-price-write.ps1", "lab-soak-worker.ps1", "prepare-sandbox.ps1", "Invoke-EdariLab.ps1", "inspect-adonet-provider.ps1"].includes(r), `${f}: references ${r}`);
  }
  const lib = fs.readFileSync(path.join(labDir, "edari-lab-lib.ps1"), "utf8");
  assert.match(lib, /\$script:EdariLabSecretPattern = '\(\?i\)\(\^\|_\)\(SUPABASE\|TELEGRAM\|ACCOUNTING_WORKER\)'/);
  assert.match(lib, /EnvironmentVariables\.Remove/, "children lose the secrets");
  assert.match(lib, /\$script:EdariLabAllowedOutRoot = 'C:\\OZK-MIG\\edari-lab\\'/);
  for (const f of ["Invoke-EdariLab.ps1", "prepare-sandbox.ps1"]) {
    const src = fs.readFileSync(path.join(labDir, f), "utf8");
    const guard = src.indexOf("Assert-EdariLabEnvironment");
    assert.ok(guard > 0, `${f}: entry guard`);
    assert.ok(guard < src.indexOf("Read-EdariLabConfig"), `${f}: guard before anything else`);
  }
  const soak = fs.readFileSync(path.join(labDir, "lab-soak-worker.ps1"), "utf8");
  assert.match(soak, /OZK_EDARI_LAB -ne '1'/);
  const prep = fs.readFileSync(path.join(labDir, "prepare-sandbox.ps1"), "utf8");
  assert.doesNotMatch(prep, /Start-Process|nxServer|Start-Service|New-Service|sc\.exe/i, "prepare-sandbox starts no server");
  assert.doesNotMatch(read("tools/edari-lab/compare-results.mjs"), /fetch\(|node:https?|node:net|child_process/, "compare helper: no network, no processes");

  const ex = JSON.parse(read("tools/edari-lab/lab.config.example.json"));
  assert.equal(ex.schema, "ozk.edari-lab.v1");
  assert.notEqual(ex.target.port, 16000);
  assert.match(ex.target.alias, /^ozk_sandbox_[a-z0-9_]{1,40}$/);
  assert.deepEqual(ex.providers.adonet, { assemblyPath: null, connectionType: null, connectionTemplate: null, embeddedTemplate: null, parameterPrefix: null, dateParameters: "native" }, "nothing guessed for ADO.NET");
  assert.ok(ex.outputDir.startsWith("C:\\OZK-MIG\\edari-lab\\"));
  assert.equal(ex.soak.durationHours, 24);

  const ci = read(".github/workflows/check.yml");
  assert.match(ci, /shell: powershell\s+run: \.\\tools\\tests\\Test-EdariLabGuards\.ps1/);
  assert.match(ci, /shell: powershell\s+run: \.\\tools\\tests\\Test-EdariAdonetInspect\.ps1/);
  assert.equal(ex.business.printMapping, null, "print parity off until a proven print mapping is given");

  // فاحص المزوّد: لا يفتح اتصالاً، لا يقرأ أسراراً، لا يكتب في ملف إعداد الإنتاج.
  const insp = read("tools/edari-lab/inspect-adonet-provider.ps1");
  assert.doesNotMatch(insp, /\.Open\(/);
  assert.doesNotMatch(insp, /\.env\b/);
  assert.match(insp, /C:\\ProgramData\\OZK-TOBACCO\*'\) \{ throw/);
  assert.doesNotMatch(insp, /[^\x00-\x7F]/, "ASCII only for Windows PowerShell 5.1");
});
