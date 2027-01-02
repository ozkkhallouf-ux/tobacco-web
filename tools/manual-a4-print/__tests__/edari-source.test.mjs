// أداة A4 اليدوية — مصدر الإداري (المرحلة A) ببيانات وهمية فقط: بلا ODBC وبلا SQL وبلا طابعة.
// مسار الأمين بلا ملف أوضاع يبقى كما هو بايتاً ببايت؛ مسار الإداري يرسم «فاتورة الطريق» نفسها؛
// المنقولة من الأمين وما قبل التحويل لا تُطبع؛ الرقم المكرر يعرض كل السجلات للاختيار.
import "../../../accounting-provider/__tests__/helpers/as-of-2026.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = require(path.join(dir, "server.js"));
const edariLib = require(path.join(dir, "lib", "edari-source.js"));
const { createPrintGuard } = require(path.join(dir, "lib", "print-guard.js"));
const { createPrintLog } = require(path.join(dir, "lib", "print-log.js"));
const mappingFile = require(path.join(dir, "..", "..", "accounting-provider", "config", "edari-odbc.mapping.json"));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ozk-manual-edari-"));
const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const MONEY_KEYS = ["total", "discount", "firstPay", "extra", "currencyVal", "currencyIso", "customerBalance", "customerGuid", "edari", "refusedReason"];

// ─── لقطة by_number وهمية بأسماء الإداري ─────────────────────────────────────
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD", 2: "SYP" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false, displayCarton: true };
const PMAP = { books: mappingFile.books, print: PRINT };
const CUTOVER = "2026-12-05T03:00:00Z"; // 06:00 بتوقيت دمشق

const ITEMS = [
  { Seq: 10, Num: "0005", Name1: "دخان تجريبي أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
  { Seq: 11, Num: "0004", Name1: "دخان تجريبي أحمر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
];
const ACCOUNTS = [{ Seq: 700, Num: "2210258", Name1: "زبون تجريبي", SubCount: 0, Acur: 0, Tot1: 1500, Tot2: 1000, Address: "0944 123 456" }];
const head = (o) => ({ Seq: 11, Num: 500, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 682, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 11, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-05T09:15:00+03:00", DtModified: null, Version: 1, ...o });

function baseSnapshot() {
  return {
    invoice_heads_by_number: [
      head({}),
      // منقولة من الأمين: أُعيد إنشاء أسطرها بعد التحويل (DtCreated حديث) — الوسم وحده يكشفها.
      head({ Seq: 12, remarks: "أمين مبيعات 9876 | تعديل", Total: 620 }),
      head({ Seq: 13, Book: 0, Total: 620 }), // مبيعات مركز ⇒ الكاشير
      head({ Seq: 14, Date: "2026-12-04T00:00:00+03:00", Total: 620 }), // قبل التحويل
      head({ Seq: 15, Num: 501, Total: 620 }), // رقم آخر لا يخص البحث
    ],
    invoice_lines_by_number: [
      line({}),
      line({ Seq: 2, Mat: 11, Quant: 10, OUnt: 0, Price: 6.2 }),
      line({ Seq: 3, BillSeq: 12 }),
      line({ Seq: 4, BillSeq: 13, Book: 0 }),
      line({ Seq: 5, BillSeq: 14, DtCreated: "2026-12-04T20:00:00+03:00" }),
      line({ Seq: 6, BillSeq: 15 }),
    ],
    items_raw: ITEMS,
    accounts_raw: ACCOUNTS,
    // File17n: سعر الصرف الذي يضبطه المستخدم في الإداري (Equal = دولار لكل وحدة)؛ الليرة = العملة 2.
    currency_rates: [{ Seq: 1, Curr: 1, Equal: 1 / 1475 }, { Seq: 2, Curr: 2, Equal: 1 / 12000 }],
  };
}

// lookup وهمي: يعيد ما يعيده SELECT ... WHERE Num = ? (رؤوس الرقم وأسطرها وحدها).
function fakeLookup(snapFn = baseSnapshot) {
  const calls = [];
  const lookup = async (number) => {
    calls.push(number);
    const s = snapFn();
    const heads = s.invoice_heads_by_number.filter((h) => String(h.Num) === String(number));
    const seqs = new Set(heads.map((h) => String(h.Seq)));
    return { ...s, invoice_heads_by_number: heads, invoice_lines_by_number: s.invoice_lines_by_number.filter((l) => seqs.has(String(l.BillSeq))) };
  };
  return { lookup, calls };
}

function fakeAmeenThatMustNotBeUsed() {
  const fail = async () => { throw new Error("Ameen must not be read on the Edari path"); };
  return { describe: () => ({}), ping: fail, search: fail, lines: fail, pricedLines: fail, balance: fail, close: async () => {} };
}

function makeEdariApp({ source = { source: "edari", state: "ok", cutoverAt: CUTOVER }, snapFn, mapping = PMAP, lookup: customLookup, over = {} } = {}) {
  const dataDir = tmp();
  const cfg = { ...server.DEFAULTS, dataDir, browserPath: "", roadRateFile: path.join(dataDir, "no-rate", "road-invoice-rate.json"), phoneBookFile: path.join(dataDir, "none.json"), noBalancePartiesFile: null, ...over };
  const log = createPrintLog(path.join(dataDir, "print-log.jsonl"));
  const box = { html: "" };
  const renderer = {
    browserPath: () => "",
    render: async (html, _paper, out) => { box.html = html; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; },
    close: async () => {},
  };
  const sent = [];
  const printer = { probe: () => ({ state: "ready" }), send: (pdf, paper, copies) => sent.push({ paper: paper.label, copies }) };
  const fl = fakeLookup(snapFn);
  const edari = edariLib.createEdariFlow({ lookup: customLookup || fl.lookup, mapping });
  const app = server.createApp({ cfg, ameen: fakeAmeenThatMustNotBeUsed(), renderer, printer, log, guard: createPrintGuard({ log }), resolveSource: () => source, edari });
  return { app, cfg, log, box, sent, calls: fl.calls };
}

// كل المجالات على الأمين صراحةً (ملف صالح بلا تحذير): الحالة الوحيدة التي تقرأ فيها الأداة الأمين بعد التجميد.
function modesAllAmeen() {
  const m = modesWith("ameen");
  m.domains.invoices = { primary: "ameen", shadow: null };
  return m;
}

async function searchAndRemember(app, number) {
  const matches = await app.search(number);
  for (const m of matches) app.knownNumbers.set(m.guid, number);
  return matches;
}

// ─── اختيار المصدر من ملف الأوضاع ───────────────────────────────────────────
const ACCESS = { read: { verified: true, method: "devart-odbc-nexusdb:server=127.0.0.1:16000;alias=edari2026", evidence: { summary: "test" } }, write: { verified: false } };
function modesWith(printManual) {
  const domains = {};
  const ameenAll = ["items_prices_read", "prices_write", "stock", "receivables", "supabase_sync", "reports_profit", "telegram", "site"];
  for (const d of ameenAll) domains[d] = { primary: "ameen", shadow: null };
  const edari = { primary: "edari", shadow: null, cutoverAt: CUTOVER, approvedBy: "owner-test", approvedAt: "2026-12-04T20:00:00Z" };
  domains.invoices = edari;
  domains.print_auto = { primary: "off", shadow: null };
  domains.reprint = { primary: "off", shadow: null };
  domains.archive = { primary: "off", shadow: null };
  domains.print_manual = printManual === "edari" ? edari : { primary: printManual, shadow: null };
  return { version: 2, domains };
}

test("مجال إعادة الطباعة (reprint): edari فقط حين يقوله ملف صالح؛ print_manual وحده لا يكفي؛ غائب أو تالف ⇒ ليس edari", () => {
  const d = tmp();
  const f = path.join(d, "modes.json");
  assert.notEqual(edariLib.resolveReprintRole(f, { edariAccess: ACCESS }), "edari");
  fs.writeFileSync(f, JSON.stringify(modesWith("edari")));
  assert.equal(edariLib.resolvePrintSource(f, { edariAccess: ACCESS }).source, "edari");
  assert.equal(edariLib.resolveReprintRole(f, { edariAccess: ACCESS }), "off");
  const m = modesWith("edari");
  m.domains.reprint = m.domains.print_manual;
  fs.writeFileSync(f, JSON.stringify(m));
  assert.equal(edariLib.resolveReprintRole(f, { edariAccess: ACCESS }), "edari");
  fs.writeFileSync(f, "{bad");
  assert.notEqual(edariLib.resolveReprintRole(f, { edariAccess: ACCESS }), "edari");
});

test("مصدر الطباعة: ملف صالح ⇒ الإداري بوقت التحويل؛ off ⇒ متوقفة؛ غائب أو تالف ⇒ off في الأداة بلا رجوع للأمين؛ القراءة عن بُعد ⇒ الإداري", () => {
  const d = tmp();
  const f = path.join(d, "modes.json");
  assert.deepEqual(edariLib.resolvePrintSource(f, { edariAccess: ACCESS }), { source: "ameen", state: "missing", warning: null });
  fs.writeFileSync(f, "\uFEFF" + JSON.stringify(modesWith("edari")));
  assert.deepEqual(edariLib.resolvePrintSource(f, { edariAccess: ACCESS }), { source: "edari", state: "ok", cutoverAt: CUTOVER, warning: null });
  // بلا إثبات وصول متحقق: الملف نفسه مرفوض، فيبقى الأمين. (إثبات المستودع صار متحققاً بموافقة المالك 2026-12-07،
  // فالحالة تُختبر بإثبات غير متحقق صريح لا بملف المستودع.)
  const unverified = edariLib.resolvePrintSource(f, { edariAccess: { read: { verified: false, method: null, evidence: null }, write: { verified: false, method: null, evidence: null } } });
  assert.equal(unverified.source, "ameen");
  assert.ok(unverified.warning);
  fs.writeFileSync(f, JSON.stringify(modesWith("off")));
  assert.equal(edariLib.resolvePrintSource(f, { edariAccess: ACCESS }).source, "off");
  fs.writeFileSync(f, "{bad");
  const bad = edariLib.resolvePrintSource(f, { edariAccess: ACCESS });
  assert.equal(bad.source, "ameen");
  assert.match(bad.warning, /invalid/);
  // محلّل الخادم (الأمين مجمّد، قرار المالك 2026-12-10): ملف غائب أو تالف ⇒ off بلا رجوع تلقائي للأمين؛
  // الأمين فقط حين يقوله ملف صالح صراحةً.
  const absent = server.sourceResolver({ modesFile: path.join(d, "absent.json") })();
  assert.equal(absent.source, "off");
  assert.equal(absent.reason, "no_ameen_fallback");
  assert.equal(server.sourceResolver({ modesFile: f })().source, "off", "ملف تالف ⇒ off");
  fs.writeFileSync(f, JSON.stringify(modesAllAmeen()));
  assert.equal(server.sourceResolver({ modesFile: f })().source, "ameen", "الأمين صراحةً في ملف صالح");
  // القراءة عن بُعد مضبوطة ⇒ الإداري عبر OZK2026 مهما كان الملف المحلي.
  assert.deepEqual(server.sourceResolver({ modesFile: path.join(d, "absent.json"), edariRemote: { url: "https://10.0.0.2:47617" } })(), server.REMOTE_SOURCE);
});

// ─── مسار الأمين بلا ملف أوضاع: نفس المخرجات بايتاً ببايت ─────────────────────
test("الأمين صراحةً في ملف الأوضاع: البحث والسجل وHTML المعاينة مطابقة لنسخة الأداة بلا مصدر الإداري", async () => {
  const G = "11111111-1111-4111-8111-111111111111";
  const ameen = {
    describe: () => ({ server: "fake" }),
    ping: async () => ({ db: "AmnDb002", login: "r" }),
    search: async (n) => (n === 42 ? [{ invoice_guid: G.toUpperCase(), invoice_number: 42, invoice_date: "2026-11-20", type_guid: "7F5B0921-61F3-4F23-A1F4-FBFAE4144BF4", type_name: "مبيعات", bill_type: 1, is_posted: 1, customer_name: "زبون", customer_guid: "", total: 286, discount: 0, first_pay: 0, total_extra: 0, currency_val: 1, currency_iso: "USD", line_count: 2 }] : []),
    pricedLines: async () => [
      { item_name: "أحمر", input_unit: 2, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 50, price: 250 },
      { item_name: "أزرق", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 10, price: 3.6 },
    ],
    lines: async () => [], balance: async () => null, close: async () => {},
  };
  const run = async (withResolver) => {
    const dataDir = tmp();
    const modesFile = path.join(dataDir, "modes.json");
    fs.writeFileSync(modesFile, JSON.stringify(modesAllAmeen()));
    const cfg = { ...server.DEFAULTS, dataDir, browserPath: "", modesFile, roadRateFile: path.join(dataDir, "x.json"), phoneBookFile: path.join(dataDir, "p.json") };
    const log = createPrintLog(path.join(dataDir, "print-log.jsonl"));
    let html = "";
    const renderer = { browserPath: () => "", render: async (h, _p, out) => { html = h; fs.writeFileSync(out, "%PDF"); return { fontOk: true, pages: 1, bytes: 4 }; }, close: async () => {} };
    const deps = { cfg, ameen, renderer, printer: { probe: () => ({ state: "ready" }), send: () => {} }, log, guard: createPrintGuard({ log }) };
    if (withResolver) Object.assign(deps, { resolveSource: server.sourceResolver(cfg), edari: edariLib.createEdariFlow({ lookup: async () => { throw new Error("no Edari read on the Ameen path"); } }) });
    const app = server.createApp(deps);
    const matches = await searchAndRemember(app, 42);
    const p = await app.preview(G, "A4");
    const events = log.readAll().map(({ at, ...e }) => e);
    const health = await app.health();
    delete health.logFile;
    return { matches, html, events, invoice: p.invoice, health };
  };
  const before = await run(false);
  const after = await run(true);
  assert.equal(after.html, before.html, "HTML الفاتورة نفسه");
  assert.deepEqual(after.matches, before.matches);
  assert.deepEqual(after.events, before.events, "أحداث السجل نفسها بلا حقل مصدر");
  assert.deepEqual(after.invoice, before.invoice);
  assert.deepEqual(after.health, before.health, "فحص الجاهزية نفسه بلا مفاتيح جديدة");
});

// ─── مسار الإداري ────────────────────────────────────────────────────────────
test("الإداري: رقم مكرر يعرض كل السجلات للاختيار؛ المنقولة والكاشير وما قبل التحويل محجوبة؛ بلا مبالغ في الرد", async () => {
  const { app, calls, log } = makeEdariApp();
  const m = await searchAndRemember(app, 500);
  assert.deepEqual(calls, [500]);
  assert.equal(m.length, 4, "كل رؤوس الرقم 500 في كل الدفاتر");
  const by = Object.fromEntries(m.map((x) => [x.guid, x]));
  assert.equal(by["edari:11"].printable, true);
  assert.equal(by["edari:11"].typeName, "مبيعات جملة (الإداري)");
  assert.equal(by["edari:11"].customer, "زبون تجريبي");
  assert.equal(by["edari:11"].lineCount, 2);
  assert.equal(by["edari:12"].printable, false);
  assert.match(by["edari:12"].blockReason, /منقولة من الأمين.*لا تُطبع ولا تُرسل/);
  assert.match(by["edari:13"].blockReason, /الكاشير 80mm/);
  assert.match(by["edari:14"].blockReason, /قبل وقت التحويل/);
  for (const x of m) for (const k of MONEY_KEYS) assert.equal(k in x, false, `البحث لا يحمل ${k}`);
  assert.doesNotMatch(JSON.stringify(m), /682|620|310|6\.2|USD/);
  assert.deepEqual(log.readAll().map((e) => [e.event, e.source]), [["search", "edari"]]);
});

test("الإداري: فاتورة بالليرة بسعر الصرف المحدد في الإداري (File17n) — فاتورة عادية بلا «فاتورة طريق» ولا «مستند غير محاسبي»، وهاتف بطاقة الإداري، بلا دولار ولا رصيد", async () => {
  const { app, box, cfg } = makeEdariApp();
  await searchAndRemember(app, 500);
  const p = await app.preview("edari:11", "A4");
  let text = textOf(box.html);
  assert.match(text, /فاتورة/);
  assert.doesNotMatch(box.html, /فاتورة طريق|مستند غير محاسبي|للتسليم فقط|تقريبي/, "طلب عمر 2026-12-10: لا شريط ولا كلمة «طريق»");
  assert.match(text, /3,720,000 ل\.س 7,440,000 ل\.س/, "كرتونتان × 310 $ × 12,000 (سعر الإداري في اللقطة)");
  assert.match(text, /0\.2 كرتونة 3,720,000 ل\.س 744,000 ل\.س/, "10 كروز من 50 = 0.2 كرتونة × 310 $ × 12,000");
  assert.match(text, /8,184,000 ل\.س/, "الإجمالي = مجموع أسطر الليرة");
  assert.match(box.html, /<div class="ph">الهاتف: <bdi dir="ltr">0944 123 456<\/bdi><\/div>/);
  // للفحص فقط (ليس تعقيماً): نزع وسوم style حتى الاستقرار كي لا يبقى «<style» من تداخلٍ ما.
  let visible = box.html;
  for (let prev = ""; prev !== visible; ) { prev = visible; visible = visible.replace(/<style[\s\S]*?<\/style>/g, ""); }
  visible = visible.replace(/data:[^"')]+/g, "");
  assert.doesNotMatch(visible, /\$|USD|سعر الصرف|12,000/);
  assert.doesNotMatch(text, /المدفوع|المتبقي|الرصيد الحالي|غير متاح/);
  for (const k of MONEY_KEYS) assert.equal(k in p.invoice, false, `المعاينة لا تحمل ${k}`);
  assert.equal(p.invoice.customerPhone, true);
  // token وpdfUrl عشوائيان (hex) وقد يحويان «0944» أو «682» بالصدفة (فشل نشر a794e43e): يُستثنيان من الفحص.
  assert.doesNotMatch(JSON.stringify(p, (k, v) => (k === "token" || k === "pdfUrl" ? undefined : v)), /0944|682|8,184,000|8184000/);
  assert.match(String(p.token), /^[0-9a-f]+$/i, "الرمز hex فقط (لا بيانات فيه)");
  assert.equal(p.pdfUrl, `/preview/${p.token}.pdf`);

  // ملف سعر الطريق لا أثر له على مسار الإداري: السعر من الإداري وحده.
  fs.mkdirSync(path.dirname(cfg.roadRateFile), { recursive: true });
  fs.writeFileSync(cfg.roadRateFile, JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 14000 }));
  await app.preview("edari:11", "A4");
  assert.match(textOf(box.html), /8,184,000 ل\.س/);
  fs.writeFileSync(cfg.roadRateFile, "{bad");
  await app.preview("edari:11", "A4");
  assert.match(textOf(box.html), /8,184,000 ل\.س/);
});

test("الإداري: سعر الليرة يتبع ما يضبطه المستخدم في الإداري (1/15,500)، وغيابه أو تكراره أو خروجه عن المدى ⇒ رفض صريح بلا سعر احتياطي", async () => {
  const withRates = (rates) => () => ({ ...baseSnapshot(), currency_rates: rates });
  const live = makeEdariApp({ snapFn: withRates([{ Seq: 1, Curr: 1, Equal: 1 / 1475 }, { Seq: 2, Curr: 2, Equal: 0.0000645161290322581 }]) });
  await searchAndRemember(live.app, 500);
  await live.app.preview("edari:11", "A4");
  const text = textOf(live.box.html);
  assert.match(text, /4,805,000 ل\.س 9,610,000 ل\.س/, "كرتونتان × 310 $ × 15,500");
  assert.match(text, /0\.2 كرتونة 4,805,000 ل\.س 961,000 ل\.س/, "10 كروز من 50 = 0.2 كرتونة × 310 $ × 15,500");
  assert.match(text, /10,571,000 ل\.س/);

  const bad = [
    ["بلا جدول الأسعار", () => { const s = baseSnapshot(); delete s.currency_rates; return s; }],
    ["بلا صف الليرة", withRates([{ Seq: 1, Curr: 1, Equal: 1 / 1475 }])],
    ["صفّا ليرة", withRates([{ Seq: 2, Curr: 2, Equal: 1 / 15500 }, { Seq: 3, Curr: 2, Equal: 1 / 15000 }])],
    ["صفر", withRates([{ Seq: 2, Curr: 2, Equal: 0 }])],
    ["فارغ", withRates([{ Seq: 2, Curr: 2, Equal: null }])],
    ["أقل من المدى", withRates([{ Seq: 2, Curr: 2, Equal: 1 / 100 }])],
    ["أكثر من المدى", withRates([{ Seq: 2, Curr: 2, Equal: 1 / 90000 }])],
  ];
  for (const [why, snapFn] of bad) {
    const x = makeEdariApp({ snapFn });
    await searchAndRemember(x.app, 500);
    await assert.rejects(x.app.preview("edari:11", "A4"), (e) => e.status === 409 && /سعر صرف الليرة غير مقروء من الإداري/.test(e.message), why);
    assert.equal(x.box.html, "", `${why}: لا شيء يُرسم`);
  }
  // «الفاتورة الأصلية» بعملتها لا تحتاج سعر الليرة.
  const noRate = makeEdariApp({ snapFn: withRates([]) });
  await searchAndRemember(noRate.app, 500);
  await noRate.app.preview("edari:11", "A4", "original");
});

test("edariSypPerUsd: 1/Equal لصف العملة 2 وحده، مقرّب لثلاث خانات", () => {
  const { edariSypPerUsd } = edariLib;
  const d = "2026-12-10";
  assert.equal(edariSypPerUsd([{ Curr: 2, Equal: 0.0000645161290322581 }], d), 15500);
  assert.equal(edariSypPerUsd([{ Curr: "2", Equal: "0.0000645161290322581" }, { Curr: 1, Equal: 1 / 1475 }], d), 15500);
  assert.equal(edariSypPerUsd([{ Curr: 1, Equal: 1 / 1475 }], d), null);
  assert.equal(edariSypPerUsd(null, d), null);
  assert.equal(edariSypPerUsd([{ Curr: 2, Equal: -1 }], d), null);
  // بلا تاريخ فاتورة صالح ⇒ لا سعر.
  assert.equal(edariSypPerUsd([{ Curr: 2, Equal: 1 / 15500 }]), null);
  assert.equal(edariSypPerUsd([{ Curr: 2, Equal: 1 / 15500 }], "x"), null);
});

test("edariSypPerUsd: File17n سجلّ مؤرَّخ — السعر الساري بتاريخ الفاتورة (حالة 2026-12-12 الحقيقية)", () => {
  const { edariSypPerUsd } = edariLib;
  // كما قُرئ من OZK2026: الأساسي بلا تاريخ 1/15,500، وتغيير صباح 12/12 أضاف صفاً مؤرَّخاً 1/15,675.
  const live = [
    { Seq: 1, Curr: 1, Date: null, Equal: 0.0006779661016949153 },
    { Seq: 2, Curr: 2, Date: null, Equal: 6.4516129032258067e-5 },
    { Seq: 3, Curr: 2, Date: "2026-12-12T00:00:00+03:00", Equal: 6.3795853269537486e-5 },
  ];
  assert.equal(edariSypPerUsd(live, "2026-12-12"), 15675);
  assert.equal(edariSypPerUsd(live, "2026-12-13"), 15675);
  assert.equal(edariSypPerUsd(live, "2026-12-10"), 15500, "فاتورة قبل التغيير تبقى على سعرها");
  // عدة تغييرات: الأحدث الذي لا يتجاوز تاريخ الفاتورة.
  const hist = [...live, { Seq: 4, Curr: 2, Date: "2026-12-15T00:00:00+03:00", Equal: 1 / 16000 }];
  assert.equal(edariSypPerUsd(hist, "2026-12-14"), 15675);
  assert.equal(edariSypPerUsd(hist, "2026-12-15"), 16000);
  // لا تخمين: صفّان بنفس أحدث تاريخ، أو صفّان أساسيان، أو تاريخ غير مفهوم، أو لا صف سابق للفاتورة.
  assert.equal(edariSypPerUsd([...live, { Seq: 5, Curr: 2, Date: "2026-12-12T00:00:00+03:00", Equal: 1 / 15700 }], "2026-12-12"), null);
  assert.equal(edariSypPerUsd([...live, { Seq: 5, Curr: 2, Date: "2026-12-12T00:00:00+03:00", Equal: 1 / 15700 }], "2026-12-11"), 15500, "التكرار بعد تاريخ الفاتورة لا يمسّها");
  assert.equal(edariSypPerUsd([{ Curr: 2, Equal: 1 / 15500 }, { Curr: 2, Equal: 1 / 15000 }], "2026-12-12"), null);
  assert.equal(edariSypPerUsd([{ Curr: 2, Date: "12/12/2026", Equal: 1 / 15675 }], "2026-12-12"), null);
  assert.equal(edariSypPerUsd([{ Curr: 2, Date: "2026-12-12T00:00:00+03:00", Equal: 1 / 15675 }], "2026-12-11"), null);
});

test("الإداري: فاتورة A4 بالليرة تأخذ سعر الإداري الساري بتاريخها بعد تغيير السعر", async () => {
  const withRates = (rates) => () => ({ ...baseSnapshot(), currency_rates: rates });
  // الفاتورة 500 بتاريخ 2026-12-05: صف مؤرَّخ في يومها يسري عليها، وصف بعده لا يسري.
  const sameDay = makeEdariApp({ snapFn: withRates([{ Seq: 2, Curr: 2, Date: null, Equal: 1 / 12000 }, { Seq: 3, Curr: 2, Date: "2026-12-05T00:00:00+03:00", Equal: 1 / 15500 }]) });
  await searchAndRemember(sameDay.app, 500);
  await sameDay.app.preview("edari:11", "A4");
  assert.match(textOf(sameDay.box.html), /10,571,000 ل\.س/, "682 $ × 15,500");
  const later = makeEdariApp({ snapFn: withRates([{ Seq: 2, Curr: 2, Date: null, Equal: 1 / 15500 }, { Seq: 3, Curr: 2, Date: "2026-12-06T00:00:00+03:00", Equal: 1 / 16000 }]) });
  await searchAndRemember(later.app, 500);
  await later.app.preview("edari:11", "A4");
  assert.match(textOf(later.box.html), /10,571,000 ل\.س/, "التغيير اللاحق لا يمسّ فاتورة سابقة");
});

test("الإداري: الفاتورة المنقولة من الأمين وفاتورة ما قبل التحويل تُرفضان برسالة واضحة ولا تُرسم", async () => {
  const { app, box } = makeEdariApp();
  await searchAndRemember(app, 500);
  await assert.rejects(app.preview("edari:12", "A4"), (e) => e.status === 409 && /منقولة من الأمين/.test(e.message));
  await assert.rejects(app.preview("edari:14", "A4"), (e) => e.status === 409 && /قبل وقت التحويل/.test(e.message));
  await assert.rejects(app.preview("edari:13", "A4"), (e) => e.status === 409 && /الكاشير/.test(e.message));
  assert.equal(box.html, "", "لا رسم لأي منها");
  // بلا وقت تحويل في الأوضاع ⇒ لا شيء يُطبع من الإداري.
  const none = makeEdariApp({ source: { source: "edari", state: "ok", cutoverAt: null } });
  const m = await searchAndRemember(none.app, 500);
  assert.match(m.find((x) => x.guid === "edari:11").blockReason, /لم يُحدَّد وقت التحويل/);
  // تاريخ قبل يوم التحويل حتى لو أُعيد إنشاء الأسطر بعده (فاتورة قديمة عُدّلت).
  const edited = makeEdariApp({ snapFn: () => { const s = baseSnapshot(); s.invoice_heads_by_number[0].Date = "2026-12-04T00:00:00+03:00"; return s; } });
  await searchAndRemember(edited.app, 500);
  await assert.rejects(edited.app.preview("edari:11", "A4"), /قبل وقت التحويل/);
});

test("الإداري: الوسم يُحجب حتى لو رُفضت الفاتورة لسبب آخر، وربط الطباعة غير المثبت يرفض الكل بلا تخمين", async () => {
  // منقولة + بونص (print-source يرفضها لسبب آخر): الرسالة تبقى «منقولة».
  const snap = () => { const s = baseSnapshot(); s.invoice_lines_by_number[2].OBonus = 1; return s; };
  const a = makeEdariApp({ snapFn: snap });
  const m = await searchAndRemember(a.app, 500);
  assert.match(m.find((x) => x.guid === "edari:12").blockReason, /منقولة من الأمين/);
  // حقل طباعة غير مثبت (null) ⇒ لا شيء قابل للطباعة.
  const b = makeEdariApp({ mapping: { ...mappingFile, print: { ...mappingFile.print, paidField: null } } });
  const mb = await searchAndRemember(b.app, 500);
  assert.match(mb.find((x) => x.guid === "edari:11").blockReason, /حقول الطباعة .* غير مثبتة/);
  assert.match(mb.find((x) => x.guid === "edari:12").blockReason, /منقولة من الأمين/);
  assert.ok(mb.every((x) => !x.printable));
});

test("الإداري: مجموع الأسطر لا يطابق الإجمالي ⇒ رفض صريح بلا مبالغ", async () => {
  const { app } = makeEdariApp({ snapFn: () => { const s = baseSnapshot(); s.invoice_heads_by_number[0].Total = 700; return s; } });
  await searchAndRemember(app, 500);
  await assert.rejects(app.preview("edari:11", "A4"), (e) => e.status === 409 && /لا يطابق/.test(e.message) && !/\d/.test(e.message));
});

test("الإداري: الطباعة تمرّ بحارس التكرار نفسه، ووضع الاختبار لا يرسل شيئاً", async () => {
  const { app, log, sent } = makeEdariApp();
  await searchAndRemember(app, 500);
  const p = await app.preview("edari:11", "A4");
  const r = await app.print(p.token, 1, false);
  assert.equal(r.dryRun, true);
  assert.equal(sent.length, 0);
  const events = log.readAll().map((e) => e.event);
  assert.deepEqual(events, ["search", "preview", "print_requested", "dry_run"]);
  assert.equal(log.readAll()[1].source, "edari");
  assert.equal((await app.print(p.token, 1, false)).ok, false, "الرمز نفسه لا يُطبع مرتين");
});

test("الإداري: تعذّر القراءة ⇒ رسالة ثابتة بلا تفاصيل؛ والأوضاع off ⇒ الأداة متوقفة؛ ومعرّف الأمين لا يُقرأ من الإداري", async () => {
  const broken = makeEdariApp({ lookup: async () => { throw new Error("ODBC secret details 10.0.0.5"); } });
  await assert.rejects(broken.app.search(500), (e) => e.status === 503 && /تعذّرت القراءة من الإداري/.test(e.message) && !/ODBC|10\.0/.test(e.message));
  const off = makeEdariApp({ source: { source: "off", state: "ok" } });
  await assert.rejects(off.app.search(500), (e) => e.status === 409 && /متوقفة/.test(e.message));
  const ok = makeEdariApp();
  ok.app.knownNumbers.set("11111111-1111-4111-8111-111111111111", 500);
  await assert.rejects(ok.app.preview("11111111-1111-4111-8111-111111111111", "A4"), /غير موجودة/);
  assert.equal(ok.app.isDocId("edari:11"), true);
  assert.equal(ok.app.isDocId("edari:1x"), false);
});

test("HTTP: معرّف edari:<Seq> مقبول على مصدر الإداري ومرفوض على الأمين", async () => {
  const call = async (app, body) => {
    const handler = server.createHttpHandler(app, { port: 47616 }, "k".repeat(64));
    const res = { status: 0, body: "", writeHead(s) { this.status = s; }, end(b) { this.body = String(b || ""); } };
    const { Readable } = await import("node:stream");
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: "POST", url: "/api/preview", headers: { host: "127.0.0.1:47616", "x-ozk": "1", cookie: `${server.SESSION_COOKIE}=${"k".repeat(64)}` } });
    await handler.handle(req, res);
    return res;
  };
  const e = makeEdariApp();
  await searchAndRemember(e.app, 500);
  const okRes = await call(e.app, { guid: "edari:11", paper: "A4" });
  assert.equal(okRes.status, 200, okRes.body);
  const refused = await call(e.app, { guid: "edari:12", paper: "A4" });
  assert.equal(refused.status, 409);
  assert.match(JSON.parse(refused.body).error, /منقولة من الأمين/);
  const ameenApp = makeEdariApp({ source: server.AMEEN_SOURCE });
  const bad = await call(ameenApp.app, { guid: "edari:11", paper: "A4" });
  assert.equal(bad.status, 400);
});

test("قراءة اللقطة: مجلد داخل جذر البحث يُقرأ ثم يُحذف؛ مسار خارجه مرفوض؛ PowerShell بمعاملات by_number", async () => {
  const root = tmp();
  const seen = [];
  const run = (exe, args, _opts, cb) => {
    seen.push([exe, args]);
    const out = path.join(root, `20261205T060000Z-n${args[args.indexOf("-Number") + 1]}-1`);
    fs.mkdirSync(out);
    const snap = baseSnapshot();
    const queries = {};
    for (const [k, rows] of Object.entries(snap)) { fs.writeFileSync(path.join(out, `${k}.json`), JSON.stringify(rows)); queries[k] = { rows: rows.length }; }
    fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "by_number", queries }));
    cb(null, `noise\r\n${out}\r\n`);
  };
  const lookup = edariLib.createSnapshotLookup({ script: "C:\\x\\edari-snapshot.ps1", alias: "edari2026", outRoot: root, run });
  const snap = await lookup(500);
  assert.equal(snap.invoice_heads_by_number.length, 5);
  assert.deepEqual(fs.readdirSync(root), [], "المجلد حُذف بعد القراءة");
  const [exe, args] = seen[0];
  assert.equal(exe, "powershell.exe");
  assert.deepEqual(args.slice(args.indexOf("-Profile"), args.indexOf("-Profile") + 4), ["-Profile", "by_number", "-Number", "500"]);
  assert.ok(args.includes("-NonInteractive"));
  const outside = edariLib.createSnapshotLookup({ script: "s", alias: "a", outRoot: root, run: (_e, _a, _o, cb) => cb(null, os.tmpdir()) });
  await assert.rejects(outside(500), /outside the lookup root/);
  await assert.rejects(lookup(0), /bad number/);
});

test("قراءة اللقطة بعد الإقلاع: فشل فتح اتصال الإداري يُعاد حتى يجهز الخادم؛ أي خطأ آخر لا يُعاد", async () => {
  const root = tmp();
  const openFailed = () => Object.assign(new Error("Command failed: powershell.exe\nedari connection: open failed: [Devart] Unable to connect"), { code: 1 });
  const okRun = (args, cb) => {
    const out = path.join(root, `20261212T060000Z-n${args[args.indexOf("-Number") + 1]}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(out);
    const snap = baseSnapshot();
    const queries = {};
    for (const [k, rows] of Object.entries(snap)) { fs.writeFileSync(path.join(out, `${k}.json`), JSON.stringify(rows)); queries[k] = { rows: rows.length }; }
    fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "by_number", queries }));
    cb(null, `${out}\r\n`);
  };
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  // الخادم يجهز في المحاولة الثالثة.
  let calls = 0;
  const lookup = edariLib.createSnapshotLookup({
    script: "s", alias: "edari2026", outRoot: root, retry: { attempts: 4, delayMs: 5000 }, sleep,
    run: (_e, args, _o, cb) => (++calls < 3 ? cb(openFailed()) : okRun(args, cb)),
  });
  const snap = await lookup(7193);
  assert.equal(snap.invoice_heads_by_number.length, 5);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5000, 5000]);
  // الخادم لا يجهز أبداً: 4 محاولات ثم الخطأ الأصلي.
  calls = 0; sleeps.length = 0;
  const never = edariLib.createSnapshotLookup({ script: "s", alias: "a", outRoot: root, retry: { attempts: 4, delayMs: 5000 }, sleep, run: (_e, _a, _o, cb) => { calls++; cb(openFailed()); } });
  await assert.rejects(never(1), /open failed/);
  assert.equal(calls, 4);
  assert.equal(sleeps.length, 3);
  // خطأ استعلام أو مهلة: لا إعادة (لا تكرار قراءة على خادم الإنتاج لغير سبب الجاهزية).
  calls = 0;
  const queryErr = edariLib.createSnapshotLookup({ script: "s", alias: "a", outRoot: root, retry: { attempts: 4, delayMs: 5000 }, sleep, run: (_e, _a, _o, cb) => { calls++; cb(new Error("sql guard: forbidden word: update")); } });
  await assert.rejects(queryErr(1), /forbidden word/);
  assert.equal(calls, 1);
  // بلا retry (أداة OZK2026 المحلية كما كانت): محاولة واحدة.
  calls = 0;
  const plain = edariLib.createSnapshotLookup({ script: "s", alias: "a", outRoot: root, sleep, run: (_e, _a, _o, cb) => { calls++; cb(openFailed()); } });
  await assert.rejects(plain(1), /open failed/);
  assert.equal(calls, 1);
  // المستمع يضبط 4×5 ث: أقصى انتظار للجاهزية دون مهلة جهاز المحاسب (130 ث) مع مهلة فتح الاتصال 15 ث لكل محاولة.
  assert.deepEqual({ ...server.EDARI_REMOTE_OPEN_RETRY }, { attempts: 4, delayMs: 5000 });
  assert.ok(4 * 15_000 + 3 * 5_000 < 130_000);
});

// نص مرئي فقط: بلا style ولا بيانات مضمّنة (الخط base64 قد يحوي أرقاماً بالصدفة).
function visibleText(html) {
  let v = html;
  for (let prev = ""; prev !== v; ) { prev = v; v = v.replace(/<style[\s\S]*?<\/style>/g, ""); }
  return textOf(v.replace(/data:[^"')]+/g, ""));
}

// ─── «الفاتورة الأصلية» بعملتها مع الرصيد (قرار المالك 2026-12-10) ─────────────
const ledgerRow = (o) => ({ Seq: 1, Num: 1, Date: "2026-12-05T00:00:00+03:00", Acc: 700, Two: 4100, Dept: true, Am: 682, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 11, BillNum: 500, UnPosted: false, DtCreated: "2026-12-05T10:00:00+03:00", ...o });

test("الإداري: «الفاتورة الأصلية» بالدولار بقيمها كما هي، والرصيد من دفتر الإداري عند الفاتورة، وبلا دفتر ⇒ غير متاح", async () => {
  const withLedger = () => ({ ...baseSnapshot(), ledger_raw: [ledgerRow({})] });
  const { app, box } = makeEdariApp({ snapFn: withLedger });
  await searchAndRemember(app, 500);
  const p = await app.preview("edari:11", "A4", "original");
  assert.equal(p.mode, "original");
  const text = visibleText(box.html);
  assert.doesNotMatch(text, /فاتورة طريق|ل\.س/, "لا تحويل إلى الليرة");
  // إجماليات فاتورة الدولار وأرصدتها بلا كسور (طلب عمر 2026-12-19)؛ أسعار الأسطر وإجمالياتها بمنزلتين كما هي.
  assert.match(text, /إجمالي الفاتورة \$ 682 /, "إجمالي الفاتورة بالدولار كما في الإداري، بلا كسور");
  // فاتورة الدولار التفصيلية (طلب المالك 2026-12-10): سعر الوحدة وإجمالي كل صنف من أسطر الإداري نفسها.
  assert.match(text, /دخان تجريبي أزرق 2 كرتونة \$ 310\.00 \$ 620\.00/, "كرتونتان × 310 $ = 620 $");
  assert.match(text, /دخان تجريبي أحمر 0\.2 كرتونة \$ 310\.00 \$ 62\.00/, "10 كروز من 50 = 0.2 كرتونة × 310 $ = 62 $");
  assert.match(text, /الرصيد السابق للزبون \$ -182 المدفوع من هذه الفاتورة \$ 0 المتبقي من هذه الفاتورة \$ 682 الرصيد الجديد للزبون \$ 500 /,
    "السابق (500 − 682) + المتبقي 682 = الجديد 500 من دفتر الإداري (Tot1 − Tot2)");
  assert.doesNotMatch(text, /الرصيد الحالي للزبون/, "تسمية الرصيد الجديد بدل الحالي");
  for (const k of MONEY_KEYS) assert.equal(k in p.invoice, false, `المعاينة لا تحمل ${k}`);

  const bare = makeEdariApp();
  await searchAndRemember(bare.app, 500);
  await bare.app.preview("edari:11", "A4", "original");
  assert.doesNotMatch(visibleText(bare.box.html), /\$ 500/, "بلا دفتر لا رصيد «الآن»");
  assert.match(visibleText(bare.box.html), /الرصيد السابق للزبون غير متاح .* الرصيد الجديد للزبون غير متاح/, "بلا دفتر: الرصيدان «غير متاح»");
});

test("الإداري: «الفاتورة الأصلية» للحساب النقدي بلا رصيد؛ ملف نقدي تالف ⇒ رفض؛ الأمين ⇒ رفض؛ نوع غير معروف ⇒ 400", async () => {
  const dir = tmp();
  const nb = path.join(dir, "no-balance.json");
  fs.writeFileSync(nb, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: ["700"] }));
  const { app, box } = makeEdariApp({ snapFn: () => ({ ...baseSnapshot(), ledger_raw: [ledgerRow({})] }), over: { noBalancePartiesFile: nb } });
  await searchAndRemember(app, 500);
  await app.preview("edari:11", "A4", "original");
  assert.doesNotMatch(visibleText(box.html), /الرصيد الحالي للزبون \$ 500/);
  assert.doesNotMatch(visibleText(box.html), /الرصيد (السابق|الجديد)/, "الحساب النقدي بلا أي سطر رصيد");
  assert.match(visibleText(box.html), /المدفوع من هذه الفاتورة \$ 0 المتبقي من هذه الفاتورة \$ 682 /, "المدفوع والمتبقي يبقيان");
  fs.writeFileSync(nb, "{bad");
  await assert.rejects(app.preview("edari:11", "A4", "original"), (e) => e.status === 409 && /الحسابات النقدية/.test(e.message));
  await assert.rejects(app.preview("edari:11", "A4", "usd"), (e) => e.status === 400);
});

test("حسم الإداري السالب (جبر إلى الأعلى، الفاتورة 7187) يُعرض «تدوير» موجباً والصافي كما هو", () => {
  const f = edariLib.negativeDiscountAsExtra;
  const m = f({ total: 351.97, discount: -0.03, extra: 0, firstPay: 0 });
  assert.deepEqual([m.discount, m.extra], [0, 0.03]);
  assert.equal(Math.round((m.total - m.discount + m.extra) * 100) / 100, 352);
  const pos = { total: 100, discount: 5, extra: 0 };
  assert.equal(f(pos), pos, "الحسم الموجب بلا مساس");
  const { buildInvoiceHtml } = require(path.join(dir, "..", "invoice-print", "invoice-html.js"));
  const html = buildInvoiceHtml({ number: 1, date: "d", customer: "c", currencyIso: "USD", firstPay: 0, customerBalanceFound: false,
    items: [{ name: "x", qty: 1, unit: "u", unitPrice: 351.97, lineTotal: 351.97 }], ...m }, { usdDetail: true, flowPages: true });
  const t = html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // بلا كسور (طلب عمر 2026-12-19): التدوير 0.03 يُطبع 0 فيُخفى، و351 + فرق الكسور 1 = الصافي 352 على الورقة نفسها.
  assert.match(t, /فرق الكسور \+ \$ 1 الصافي \$ 352 /);
  assert.match(t, /المتبقي من هذه الفاتورة \$ 352 /);
  assert.doesNotMatch(t, /الحسم/);
});

// ─── القراءة عن بُعد عبر أداة OZK2026 (جهاز المحاسب، قرار المالك 2026-12-10) ──
const remote = require(path.join(dir, "lib", "edari-remote.js"));
const https = require("node:https");
const { execFileSync } = require("node:child_process");
const TOKEN = "t".repeat(20) + "0123456789abcdefXYZ_-";

// شهادة ذاتية للاختبار وحده (openssl، تُولَّد في مجلد مؤقت ولا تُحفظ في المستودع).
function selfSigned(cn = "OZK2026") {
  const d = tmp();
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${cn}`,
    "-keyout", path.join(d, "k.pem"), "-out", path.join(d, "c.pem")], { stdio: "ignore" });
  return { key: fs.readFileSync(path.join(d, "k.pem"), "utf8"), cert: fs.readFileSync(path.join(d, "c.pem"), "utf8") };
}
const TLS = selfSigned();
const OTHER_TLS = selfSigned("not-ozk2026");

async function withRemoteServer(opts, fn, tls = TLS) {
  const fl = fakeLookup();
  const handle = remote.createRemoteServeHandler({
    lookup: fl.lookup, token: TOKEN, allowFrom: ["127.0.0.1"],
    resolveSource: () => ({ source: "edari", state: "ok", cutoverAt: CUTOVER }), ...opts,
  });
  const seen = [];
  const srv = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => { seen.push(req.headers.authorization || ""); handle(req, res); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `https://127.0.0.1:${srv.address().port}`;
  try { return await fn({ url, calls: fl.calls, seen }); } finally { await new Promise((r) => srv.close(r)); }
}

function rawCall(url, method, p, { token = TOKEN, body } = {}) {
  return remote.remoteRequest({ url, token, timeoutMs: 5000, certPem: TLS.cert })(method, p, body);
}
const remoteFlow = (url, o = {}) => remote.createRemoteEdariFlow({ url, token: TOKEN, certPem: TLS.cert, mapping: PMAP, timeoutMs: 5000, ...o });

test("القراءة عن بُعد: لقطة أكبر من 8 MB (دفتر يومية كامل) تصل كاملة", async () => {
  const pad = "x".repeat(18 * 1024 * 1024);
  await withRemoteServer({ lookup: async () => ({ ledger_raw: [{ pad }] }) }, async ({ url }) => {
    const r = await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.snapshot.ledger_raw[0].pad.length, pad.length);
  });
});

test("القراءة عن بُعد: المستمع يرفض العنوان غير المسموح والرمز الخطأ والمسار المجهول والرقم الخاطئ، ويرفض حين الطباعة اليدوية off على OZK2026", async () => {
  await withRemoteServer({ allowFrom: ["10.9.9.9"] }, async ({ url, calls }) => {
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } })).status, 403);
    assert.equal(calls.length, 0);
  });
  await withRemoteServer({}, async ({ url, calls }) => {
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { token: "x".repeat(40), body: { number: 500 } })).status, 401);
    assert.equal((await rawCall(url, "GET", "/api/health")).status, 404);
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: "500; DROP" } })).status, 400);
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: 0 } })).status, 400);
    assert.equal(calls.length, 0, "لا قراءة من الإداري قبل اجتياز الشروط");
    const ok = await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.schema, remote.SCHEMA);
    assert.equal(ok.json.cutoverAt, CUTOVER);
    assert.deepEqual(calls, [500]);
  });
  await withRemoteServer({ resolveSource: () => ({ source: "off", state: "ok" }) }, async ({ url, calls }) => {
    const r = await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } });
    assert.equal(r.status, 409);
    assert.equal(calls.length, 0);
    assert.equal((await rawCall(url, "GET", "/edari/ping")).json.source, "off");
  });
  // مجال reprint: يُعلَن كما هو من ملف أوضاع OZK2026؛ الافتراضي وأي خطأ ⇒ off (إعادة طباعة الكاشير عن بُعد ترفض).
  await withRemoteServer({}, async ({ url }) => {
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } })).json.reprint, "off");
  });
  await withRemoteServer({ resolveReprint: () => "edari" }, async ({ url }) => {
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } })).json.reprint, "edari");
    assert.equal((await rawCall(url, "GET", "/edari/ping")).json.reprint, "edari");
  });
  await withRemoteServer({ resolveReprint: () => { throw new Error("x"); } }, async ({ url }) => {
    assert.equal((await rawCall(url, "POST", "/edari/by-number", { body: { number: 500 } })).json.reprint, "off");
  });
  // حدّ الطلبات بالدقيقة.
  await withRemoteServer({ maxPerMinute: 2 }, async ({ url }) => {
    await rawCall(url, "GET", "/edari/ping");
    await rawCall(url, "GET", "/edari/ping");
    assert.equal((await rawCall(url, "GET", "/edari/ping")).status, 429);
  });
  assert.throws(() => remote.createRemoteServeHandler({ lookup: async () => ({}), resolveSource: () => ({}), token: TOKEN, allowFrom: [] }), /allowFrom/);
  assert.throws(() => remote.createRemoteServeHandler({ lookup: async () => ({}), resolveSource: () => ({}), token: "short", allowFrom: ["1.1.1.1"] }), /token/);
});

test("القراءة عن بُعد: نتائج البحث والمعاينة في أداة المحاسب مطابقة لأداة OZK2026 تماماً، والتصنيف والرفض محلياً بوقت تحويل OZK2026", async () => {
  await withRemoteServer({ noBalance: () => new Set(["700"]) }, async ({ url }) => {
    const localApp = makeEdariApp();
    const flow = remoteFlow(url);
    const remoteApp = makeEdariApp({ source: server.REMOTE_SOURCE });
    // نفس الأداة بمصدر بعيد: نستبدل التدفق فقط.
    const app2 = server.createApp({ cfg: remoteApp.cfg, ameen: fakeAmeenThatMustNotBeUsed(), renderer: { browserPath: () => "", render: async (h, _p, out) => { remoteApp.box.html = h; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; }, close: async () => {} }, printer: { probe: () => ({ state: "ready" }), send: () => {} }, log: remoteApp.log, guard: createPrintGuard({ log: remoteApp.log }), resolveSource: () => server.REMOTE_SOURCE, edari: flow });
    const a = await searchAndRemember(localApp.app, 500);
    const b = await searchAndRemember(app2, 500);
    assert.deepEqual(b, a, "الرؤوس نفسها: المنقولة والكاشير وما قبل التحويل محجوبة بالقاعدة نفسها");
    const target = a.find((m) => m.printable);
    assert.ok(target);
    await localApp.app.preview(target.guid, "A4");
    await app2.preview(target.guid, "A4");
    assert.equal(remoteApp.box.html, localApp.box.html, "HTML المعاينة نفسه");
    const health = await app2.health();
    assert.equal(health.printSource, "edari");
    assert.equal(health.edari.remote, true);
    assert.equal(health.edari.reachable, true);
    assert.equal(health.edari.ready, true);
    assert.equal(health.sql, undefined, "لا أمين في فحص جاهزية أداة المحاسب");
  });
});

test("القراءة عن بُعد: OZK2026 لا يرد أو يرفض ⇒ رسالة واضحة، ولا رجوع للأمين أبداً", async () => {
  const flow = remoteFlow("https://127.0.0.1:1", { timeoutMs: 2000 });
  const { app, cfg, log } = makeEdariApp({ source: server.REMOTE_SOURCE });
  const app2 = server.createApp({ cfg, ameen: fakeAmeenThatMustNotBeUsed(), renderer: { browserPath: () => "", render: async () => ({}), close: async () => {} }, printer: { probe: () => ({ state: "ready" }), send: () => {} }, log, guard: createPrintGuard({ log }), resolveSource: () => server.REMOTE_SOURCE, edari: flow });
  void app;
  await assert.rejects(app2.search(500), (e) => /OZK2026/.test(e.message));
  const h = await app2.health();
  assert.equal(h.edari.reachable, false);
  await withRemoteServer({ resolveSource: () => ({ source: "off" }) }, async ({ url }) => {
    const off = remoteFlow(url);
    await assert.rejects(off.search(500), (e) => e.code === "REMOTE_OFF");
  });
  await withRemoteServer({}, async ({ url }) => {
    const bad = remoteFlow(url, { token: "z".repeat(40) });
    await assert.rejects(bad.search(500), (e) => e.code === "REMOTE_DENIED");
  });
  // لا http أبداً، ولا اتصال بلا شهادة مثبّتة.
  assert.throws(() => remoteFlow("http://127.0.0.1:47617"), /https/);
  assert.throws(() => remoteFlow("https://127.0.0.1:47617", { certPem: "" }), /شهادة/);
});

test("القراءة عن بُعد: شهادة خادم لا تطابق شهادة OZK2026 المثبّتة ⇒ لا يُرسل الرمز ولا تُقرأ بيانات", async () => {
  await withRemoteServer({}, async ({ url, calls, seen }) => {
    await assert.rejects(remoteFlow(url).search(500), (e) => e.code === "REMOTE_UNAVAILABLE");
    assert.deepEqual(seen, [], "لا طلب HTTP وصل الخادم المزيّف، فالرمز لم يُرسل");
    assert.equal(calls.length, 0);
  }, OTHER_TLS);
});

test("القراءة عن بُعد: allowFrom عناوين وشبكات IPv4 محددة فقط", () => {
  const m = remote.ipMatcher(["100.127.19.47", "192.168.1.0/24"]);
  assert.equal(m("100.127.19.47"), true);
  assert.equal(m("::ffff:192.168.1.77"), true);
  assert.equal(m("192.168.2.5"), false);
  assert.equal(m("100.127.19.48"), false);
  assert.equal(m("fe80::1"), false);
  for (const bad of [[], ["0.0.0.0/0"], ["10.0.0.0/8"], ["host.local"], ["1.2.3.999"]]) assert.throws(() => remote.ipMatcher(bad));
});

test("جهاز المحاسب: فاتورة الدولار عبر OZK2026 تطابق المحلية حرفياً؛ الحساب النقدي بقائمة OZK2026؛ غياب القائمة ⇒ رفض", async () => {
  const withLedger = () => ({ ...baseSnapshot(), ledger_raw: [ledgerRow({})] });
  const lookup = fakeLookup(withLedger).lookup;
  const remoteApp = (url) => {
    const r = makeEdariApp({ source: server.REMOTE_SOURCE, over: { noBalancePartiesFile: path.join(tmp(), "absent.json") } });
    const app = server.createApp({ cfg: r.cfg, ameen: fakeAmeenThatMustNotBeUsed(), renderer: { browserPath: () => "", render: async (h, _p, out) => { r.box.html = h; fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; }, close: async () => {} }, printer: { probe: () => ({ state: "ready" }), send: () => {} }, log: r.log, guard: createPrintGuard({ log: r.log }), resolveSource: () => server.REMOTE_SOURCE, edari: remoteFlow(url) });
    return { app, box: r.box };
  };
  // قائمة OZK2026 لا تضم 700 ⇒ رصيد كامل مطابق للمحلي بلا قائمة.
  await withRemoteServer({ lookup, noBalance: () => new Set(["999"]) }, async ({ url }) => {
    const local = makeEdariApp({ snapFn: withLedger, over: { noBalancePartiesFile: null } });
    await searchAndRemember(local.app, 500);
    await local.app.preview("edari:11", "A4", "original");
    const r = remoteApp(url);
    await searchAndRemember(r.app, 500);
    await r.app.preview("edari:11", "A4", "original");
    assert.equal(r.box.html, local.box.html, "فاتورة الدولار نفسها حرفياً بالأرصدة");
    assert.match(visibleText(r.box.html), /الرصيد الجديد للزبون \$ 500 /);
  });
  // 700 حساب نقدي في قائمة OZK2026 ⇒ بلا أي سطر رصيد.
  await withRemoteServer({ lookup, noBalance: () => new Set(["700"]) }, async ({ url }) => {
    const r = remoteApp(url);
    await searchAndRemember(r.app, 500);
    await r.app.preview("edari:11", "A4", "original");
    assert.doesNotMatch(visibleText(r.box.html), /الرصيد (السابق|الجديد)/);
  });
  // OZK2026 بلا قائمة ⇒ رفض فاتورة الدولار (لا رصيد لحساب نقدي بالخطأ)، والطريق بالليرة بلا رصيد تبقى.
  await withRemoteServer({ lookup, noBalance: () => null }, async ({ url }) => {
    const r = remoteApp(url);
    await searchAndRemember(r.app, 500);
    await assert.rejects(r.app.preview("edari:11", "A4", "original"), (e) => e.status === 409 && /OZK2026/.test(e.message));
  });
});
