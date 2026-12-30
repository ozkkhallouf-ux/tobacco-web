// ما بعد الانتقال السنوي (2027 نشطة و2026 مقفلة) بلا لمس fiscal-years.json: نسخة منه في الذاكرة فقط. بيانات وهمية.
// الإداري يعيد الترقيم كل سنة: الفاتورة رقم 500 ومعرّفها الداخلي 11 موجودان في السنتين لمستندين مختلفين.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const FY = require("../../../accounting-provider/lib/fiscal-year");
const YEARS_FILE = require.resolve("../../../accounting-provider/config/fiscal-years.json");
const server = require("../server.js");
const edariLib = require("../lib/edari-source");
const remote = require("../lib/edari-remote");
const vouchers = require("../lib/voucher-source");
const { createPrintGuard } = require("../lib/print-guard");
const { createPrintLog } = require("../lib/print-log");
const reprint = require("../../../accounting-provider/workers/edari-reprint.js");
const reprintRemote = require("../../../accounting-provider/workers/edari-reprint-remote.js");

const CUTOVER = "2026-12-05T03:00:00Z";
const realRead = fs.readFileSync;
before(() => {
  const next = JSON.parse(realRead(YEARS_FILE, "utf8"));
  next.active = 2027;
  next.years[2026].status = "closed";
  Object.assign(next.years[2027], { status: "active", pending: [] });
  fs.readFileSync = (f, ...a) => (typeof f === "string" && path.resolve(f) === YEARS_FILE ? JSON.stringify(next) : realRead(f, ...a));
});
after(() => { fs.readFileSync = realRead; });

const text = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ITEMS = [{ Seq: 10, Num: "0005", Name1: "صنف تجريبي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }];
// كل سنة بحساب الزبون ورمز عملتها وتاريخها: 700 زبون في 2026، والرقم نفسه زبون آخر في 2027.
const YEAR = {
  2026: { day: "2026-12-20", party: "زبون سنة 2026", phone: "0944 000 001", rates: [{ Seq: 2, Curr: 2, Equal: 1 / 15500 }], syp: 2 },
  2027: { day: "2027-01-03", party: "زبون سنة 2027", phone: "+963 944 000 002", rates: [{ Seq: 1, Curr: 1, Equal: 1 / 150 }], syp: 1 },
};
function snapshot(year, book = 1) {
  const y = YEAR[year];
  return {
    fiscal_year: year,
    invoice_heads_by_number: [{ Seq: 11, Num: 500, Kind: 4, Book: book, Date: `${y.day}T00:00:00+03:00`, Two: 700, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "" }],
    invoice_lines_by_number: [{ Seq: 1, BillSeq: 11, Kind: 4, Book: book, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: `${y.day}T09:15:00+03:00`, DtModified: null, Version: 1 }],
    items_raw: ITEMS,
    accounts_raw: [{ Seq: 700, Num: "9001", Name1: y.party, SubCount: 0, Acur: 0, Tot1: 620, Tot2: 0, Address: y.phone }],
    currency_rates: y.rates, ledger_raw: [],
  };
}
function makeApp({ over = {}, edari = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-year-"));
  const cfg = { ...server.DEFAULTS, dataDir, browserPath: "", dryRun: false, printerName: "Canon G3410 WiFi", phoneBookFile: path.join(dataDir, "none.json"), noBalancePartiesFile: null, cashierAutoPrintDir: "", ...over };
  const log = createPrintLog(path.join(dataDir, "print-log.jsonl"));
  const box = { html: "" }, sent = [], asked = [];
  const deps = () => ({
    cfg, ameen: {}, log, guard: createPrintGuard({ log }), // حارس جديد من السجل نفسه = إعادة تشغيل الأداة
    renderer: { browserPath: () => "", render: async (h, _p, out) => { box.html = h; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; }, close: async () => {} },
    printer: { probe: () => ({ state: "ready" }), send: () => sent.push(1) },
    resolveSource: () => ({ source: "edari", state: "ok", cutoverAt: CUTOVER }),
    edari: edari || edariLib.createEdariFlow({ lookup: async (_n, y) => { asked.push(y); return snapshot(y); } }),
  });
  return { app: server.createApp(deps()), restart: () => server.createApp(deps()), box, sent, asked, log };
}
const find = async (app, number, year) => { const m = await app.search(number, year); for (const x of m) app.knownNumbers.set(x.guid, number); return m; };

test("search without a year reads the active company; a chosen year reads that company, and each has its own document id", async () => {
  const { app, asked, box } = makeApp();
  const [now] = await find(app, 500);
  const [old] = await find(app, 500, 2026);
  assert.deepEqual(asked, [2027, 2026]);
  assert.deepEqual([now.guid, now.customer], ["edari:2027:11", "زبون سنة 2027"]);
  assert.deepEqual([old.guid, old.customer], ["edari:11", "زبون سنة 2026"], "معرّفات 2026 لا تتغيّر");
  assert.ok(now.printable && old.printable);
  // المعاينة تفتح شركة معرّفها، مهما كانت آخر سنة بُحث فيها، وبهاتف بطاقة تلك الشركة وحدها.
  await app.preview(now.guid, "A4", "original");
  assert.match(box.html, /الهاتف: <bdi dir="ltr">\+963 944 000 002<\/bdi>/);
  assert.doesNotMatch(box.html, /0944 000 001/);
  await app.preview(old.guid, "A4", "original");
  assert.match(box.html, /الهاتف: <bdi dir="ltr">0944 000 001<\/bdi>/);
  assert.doesNotMatch(text(box.html), /زبون سنة 2027/);
  await assert.rejects(app.search(500, 2025), /سنة|company year|تعذّر/);
});

test("SYP A4 copy uses each company's own lira: 150 new lira in 2027, 15,500 in 2026", async () => {
  const { app, box } = makeApp();
  const [now] = await find(app, 500); const [old] = await find(app, 500, 2026);
  await app.preview(now.guid, "A4");
  assert.match(text(box.html), /93,000 ل\.س/); // 620 × 150
  await app.preview(old.guid, "A4");
  assert.match(text(box.html), /9,610,000 ل\.س/); // 620 × 15,500
});

test("the same number and internal id in two years are two documents; neither blocks nor repeats the other, also after a restart", async () => {
  const x = makeApp();
  const go = async (app, guid) => { const p = await app.preview(guid, "A4", "original"); return app.print(p.token, 1, false); };
  const [now] = await find(x.app, 500); const [old] = await find(x.app, 500, 2026);
  assert.equal((await go(x.app, old.guid)).ok, true);
  assert.equal((await go(x.app, now.guid)).ok, true, "فاتورة 2027 ليست «مطبوعة سابقاً» بسبب فاتورة 2026");
  assert.equal(x.sent.length, 2);
  const again = x.restart();
  await find(again, 500); await find(again, 500, 2026);
  for (const g of [now.guid, old.guid]) {
    const r = await go(again, g);
    assert.notEqual(r.ok, true, `${g}: طباعة ثانية بلا تأكيد`);
  }
  assert.equal(x.sent.length, 2);
});

test("a snapshot of another company is refused, never shown as the asked year", async () => {
  const { app } = makeApp({ edari: edariLib.createEdariFlow({ lookup: async () => snapshot(2026) }) });
  await assert.rejects(app.search(500), (e) => e.status === 503);
});

test("voucher ids carry the year after 2026", () => {
  assert.ok(vouchers.VOUCHER_ID_RE.test("edari-voucher:receipt:2027:12") && vouchers.VOUCHER_ID_RE.test("edari-voucher:receipt:12"));
  assert.equal(edariLib.yearOfDocId("edari-voucher:receipt:2027:12"), 2027);
  assert.equal(edariLib.yearOfDocId("edari-voucher:payment:12"), 2026);
  assert.equal(edariLib.yearOfDocId("edari:2027:12"), 2027);
});

test("remote listener: an old client that knows no year gets 2026 only; 0 means the active year; a founding or unknown year is refused", async () => {
  const asked = [];
  const { Readable } = await import("node:stream");
  const handler = remote.createRemoteServeHandler({
    lookup: async (_n, y) => { asked.push(y); return snapshot(y); }, noBalance: () => new Set(), resolveSource: () => ({ source: "edari", state: "ok", cutoverAt: CUTOVER }), resolveReprint: () => "edari",
    token: "t".repeat(40), allowFrom: ["127.0.0.1"], log: () => {},
  });
  const call = async (method, url, body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, { method, url, headers: { authorization: `Bearer ${"t".repeat(40)}` }, socket: { remoteAddress: "127.0.0.1" } });
    const res = { status: 0, body: "", writeHead(s) { this.status = s; }, end(b) { this.body = String(b || ""); } };
    await handler(req, res);
    return { status: res.status, json: JSON.parse(res.body || "{}") };
  };
  const ping = await call("GET", "/edari/ping");
  assert.deepEqual([ping.json.years, ping.json.activeYear], [[2027, 2026], 2027]);
  const years = [];
  for (const body of [{ number: 500 }, { number: 500, year: 0 }, { number: 500, year: 2026 }]) years.push((await call("POST", "/edari/by-number", body)).json.year);
  assert.deepEqual(years, [2026, 2027, 2026]);
  assert.deepEqual(asked, [2026, 2027, 2026]);
  assert.equal((await call("POST", "/edari/by-number", { number: 500, year: 2031 })).status, 400);
});

const RID = (n) => `0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a${String(n).padStart(2, "0")}`;
test("cashier reprint: active year by number, last year by its date; ids, authorization and phone follow the company", async () => {
  const calls = [], asked = [];
  const request = async (_m, _p, body) => { asked.push(body.year); const year = body.year || 2027; return { status: 200, json: { schema: remote.SCHEMA, source: "edari", reprint: "edari", cutoverAt: CUTOVER, noBalance: ["700"], year, snapshot: snapshot(year, 0) } }; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-year-r-"));
  const run = (n, date) => reprintRemote.runPrepare({ fetchByNumber: reprintRemote.createFetcher({ request }), number: 500, date, noBalance: null, requestId: RID(n), outFile: path.join(dir, `${n}.json`), ledgerMode: "enforce", rpc: async (_f, a) => { calls.push(a.p_doc_id); return { go: true }; } });
  const now = await run(1, ""), old = await run(2, "2026-12-20");
  assert.deepEqual([now.Status, old.Status], ["ready", "ready"], `${now.Message} ${old.Message}`);
  assert.deepEqual(asked, [0, 2026]);
  assert.deepEqual(calls, ["2027:11", "11"]);
  assert.deepEqual([now.Invoice.DocId, old.Invoice.DocId], ["2027:11", "11"]);
  const receipt = (n) => fs.readFileSync(path.join(dir, `${n}.json`), "utf8");
  assert.ok(receipt(1).includes("+963 944 000 002") && !receipt(1).includes("0944 000 001"));
  assert.ok(receipt(2).includes("0944 000 001"));
  // مستمع قديم يعيد 2026 مهما طُلب: سنة صريحة غيرها ⇒ رفض، لا إيصال من سنة أخرى.
  const stale = async () => ({ status: 200, json: { schema: remote.SCHEMA, source: "edari", reprint: "edari", cutoverAt: CUTOVER, snapshot: snapshot(2026, 0) } });
  const r = await reprintRemote.runResolve({ fetchByNumber: reprintRemote.createFetcher({ request: stale }), number: 500, date: "2027-01-03" });
  assert.equal(r.Status, "connection_failed");
  const empty = edariLib.fromByNumberSnapshot({ ...snapshot(2027, 0), invoice_heads_by_number: [], invoice_lines_by_number: [] });
  const none = reprint.resolveFromRaw({ snap: empty, ref: empty, number: 77, year: 2027, cutoverAt: CUTOVER });
  assert.match(none.Message, /سنة 2027؛ لفاتورة من سنة 2026 أدخل تاريخها/);
});

test("2027 configuration: every book, box and store points at the 2027 company's own numbers", () => {
  const m = require(FY.activeMappingFile());
  assert.equal(path.basename(FY.activeMappingFile()), "edari-odbc.mapping-2027.json");
  assert.deepEqual(m.accountMasters.customers.toSorted(), ["93", "94"]);
  assert.ok(!m.accountMasters.customers.includes("83"), "83 صناديق الدولار في 2027");
  assert.equal(m.print.currencyByCurr[1], "SYP");
  assert.deepEqual(FY.readableYears(), [2027, 2026]);
});
