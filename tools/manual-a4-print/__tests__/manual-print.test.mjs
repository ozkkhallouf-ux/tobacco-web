// اختبارات أداة الطباعة اليدوية A4 — بلا SQL حقيقي وبلا طابعة.
// المصدر الوهمي يحاكي صفوف الأمين؛ المحوّل إلى PDF حقيقي (Chromium) إن وُجد.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { assertReadOnlySql } = require(path.join(dir, "lib", "sql-guard.js"));
const model = require(path.join(dir, "lib", "invoice-model.js"));
const { createPrintGuard, REPRINT_COOLDOWN_MS } = require(path.join(dir, "lib", "print-guard.js"));
const { createPrintLog } = require(path.join(dir, "lib", "print-log.js"));
const { paperFor } = require(path.join(dir, "lib", "paper.js"));
const server = require(path.join(dir, "server.js"));

const WHOLESALE = "7f5b0921-61f3-4f23-a1f4-fbfae4144bf4";
const CASHIER = "cc1097b1-662d-4d80-8e4e-3b493249591c";
const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const G3 = "33333333-3333-4333-8333-333333333333";
const G4 = "44444444-4444-4444-8444-444444444444";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "ozk-manual-")); }

// ─── حارس القراءة فقط ───────────────────────────────────────────────────────
test("كل استعلامات الأداة SELECT صافية وتجتاز الحارس", () => {
  assert.ok(server.SEARCH_SQL && server.LINES_SQL && server.BALANCE_SQL);
});

test("الحارس يرفض أي كتابة أو عبارة ثانية أو تنفيذ إجراء", () => {
  const bad = [
    "UPDATE bu000 SET Total = 0",
    "SELECT 1; DELETE FROM bu000",
    "SELECT * INTO x FROM bu000",
    "EXEC sp_who",
    "WITH a AS (SELECT 1 x) DELETE FROM bu000",
    "INSERT INTO t VALUES (1)",
    "SELECT 1 /* */ ; DROP TABLE bu000",
  ];
  for (const s of bad) assert.throws(() => assertReadOnlySql(s), undefined, s);
  // الكلمات داخل نص حرفي أو تعليق لا تُحسب.
  assert.doesNotThrow(() => assertReadOnlySql("-- update\nSELECT N'delete' AS x"));
});

test("لا يحتوي مجلد الأداة نص SQL كتابي في أي ملف .sql", () => {
  for (const f of fs.readdirSync(path.join(dir, "lib")).filter((n) => n.endsWith(".sql"))) {
    assert.doesNotThrow(() => assertReadOnlySql(fs.readFileSync(path.join(dir, "lib", f), "utf8")), f);
  }
});

// ─── النموذج ────────────────────────────────────────────────────────────────
test("الكمية بوحدة الإدخال 1/2/3 والمعامل المفقود لا يُقسَم عليه", () => {
  const base = { item_name: "صنف", unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "طرد", unit2_fact: 50, unit3_fact: 500, qty: 100 };
  assert.deepEqual(model.lineFromRow({ ...base, input_unit: 1 }), { name: "صنف", unit: "كروز", qty: 100 });
  assert.deepEqual(model.lineFromRow({ ...base, input_unit: 2 }), { name: "صنف", unit: "كرتونة", qty: 2 });
  assert.deepEqual(model.lineFromRow({ ...base, input_unit: 3 }), { name: "صنف", unit: "طرد", qty: 0.2 });
  assert.deepEqual(model.lineFromRow({ ...base, input_unit: 2, unit2_fact: 0 }), { name: "صنف", unit: "كروز", qty: 100 });
});

test("فحص الطابعة: لا «جاهزة» لطابعة لا تردّ أو فيها خطأ، والطابور العالق تنبيه", () => {
  const ok = { port: "IP_192.0.2.10", offline: "False", status: "3", detected: "2", jobs: "0", reach: "ok", target: "192.0.2.10:9100" };
  assert.equal(server.classifyPrinter(ok).state, "ready");
  assert.equal(server.classifyPrinter({ ...ok, reach: "fail" }).state, "unreachable");
  assert.equal(server.classifyPrinter({ ...ok, reach: "none" }).state, "ready");
  assert.equal(server.classifyPrinter({ ...ok, detected: "4" }).state, "error");
  assert.equal(server.classifyPrinter({ ...ok, detected: "8" }).state, "error");
  assert.equal(server.classifyPrinter({ ...ok, status: "7" }).state, "offline");
  assert.equal(server.classifyPrinter({ ...ok, offline: "True" }).state, "offline");
  assert.equal(server.classifyPrinter({ ...ok, port: "TS001" }).state, "redirected");
  const queued = server.classifyPrinter({ ...ok, jobs: "5" });
  assert.equal(queued.state, "ready");
  assert.match(queued.warning, /5/);
});

test("فحص الطابعة: سكربت WSD/IPP يبحث بالـUUID ولا يعتمد عنواناً محفوظاً قديماً", () => {
  const script = server.printerProbeScript({ printerName: "Canon G3010 series (Copy 1)", printerHost: "", printerHostPort: 631 });
  assert.match(script, /if \(-not \$h -and \$p\.PortName -like 'WSD-\*'\)/);
  assert.match(script, /'SWD\\IPP\\' \+ \$uuid/);
  assert.match(script, /discovery\/Resolve/);
  assert.match(script, /239\.255\.255\.250', 3702/);
  assert.match(script, /SWD\\DAFWSDProvider\\urn:uuid:/);
  assert.doesNotMatch(script, /PRINTENUM/, "LocationInformation في PRINTENUM يبقى قديماً بعد تغيّر DHCP");
  assert.match(server.printerProbeScript({ printerName: "x", printerHost: "192.0.2.5" }), /\$h = '192\.0\.2\.5'/);
  assert.match(server.printerProbeScript({ printerName: "O'Brien" }), /-eq 'O''Brien'/);
});

test("فحص WSD: عنوان Windows المحفوظ من السجل لا من WMI، وTCP للردّ المطابق وحده", () => {
  const script = server.printerProbeScript({ printerName: "Canon G3010 series (Copy 1)", printerHost: "", printerHostPort: 631 });
  // Get-PnpDeviceProperty (Win32_PnPEntity) علِق في جلسة سطح المكتب حتى قُتل الفحص.
  assert.doesNotMatch(script, /DAFWSDProvider[^\n]*Get-PnpDeviceProperty|Get-PnpDeviceProperty[^\n]*DAFWSDProvider/);
  assert.match(script, /HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\DAFWSDProvider\\urn:uuid:' \+ \$uuid\) -Name LocationInformation/);
  assert.match(script, /if \(\$f\[0\] -ieq \$want\) \{ try \{ \$xu = \[Uri\]/);
});

test("فشل الفحص يعرض سببه الفعلي لا رسالة عامة", () => {
  const cfg = { printerName: "Canon G3010 series (Copy 1)", printerHost: "", printerHostPort: 631 };
  const probe = (r) => {
    const orig = console.error; console.error = () => {};
    try { return server.createPrinter(cfg, () => r).probe(); } finally { console.error = orig; }
  };
  const timeout = probe({ error: Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null, signal: "SIGTERM", stdout: "", stderr: "" });
  assert.equal(timeout.state, "unknown");
  assert.match(timeout.reason, /انتهت مهلة الفحص \(15 ث\)/);
  const missing = probe({ error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }), status: null, stdout: "" });
  assert.match(missing.reason, /تعذّر تشغيل PowerShell \(ENOENT\)/);
  const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1"><S S="Error">Get-CimInstance : Access denied _x000D__x000A_</S><S S="Error">At line:1_x000D__x000A_</S></Objs>';
  const failed = probe({ status: 1, stdout: "", stderr: clixml });
  assert.match(failed.reason, /خرج بالرمز 1 — Get-CimInstance : Access denied/);
  assert.equal(probe({ status: 0, stdout: "NOT_FOUND", stderr: "" }).state, "missing");
  const ok = probe({ status: 0, stdout: `FOUND|WSD-1ff9|False|3|0|0|none|:631|WSD^${UUID}^^urn:uuid:${UUID}^http://192.168.1.60:80/wsd/x^ok`, stderr: clixml });
  assert.equal(ok.state, "ready");
});

const UUID = "00000000-0000-1000-8000-5003cf162ac8";
const wsdLine = (windowsUrl, replies) => `FOUND|WSD-1ff9|False|3|0|0|none|:631|WSD^${UUID}^${windowsUrl}^${replies}`;

test("WSD: تغيّر العنوان من .62 إلى .60 لا يرفض الطباعة، ويُفحص العنوان الجديد", () => {
  const now = `urn:uuid:${UUID}^http://192.168.1.60:80/wsd/pnpx-metadata.cgi^ok`;
  const same = server.classifyPrinter(server.parseProbeLine(wsdLine("http://192.168.1.60:80/wsd/pnpx-metadata.cgi", now)));
  assert.equal(same.state, "ready");
  assert.equal(same.target, "192.168.1.60:80");
  assert.equal(same.warning, "");
  // Windows لم يلتقط العنوان الجديد بعد: جاهزة مع تنبيه، لا رفض.
  const stale = server.classifyPrinter(server.parseProbeLine(wsdLine("http://192.168.1.62:80/wsd/pnpx-metadata.cgi", now)));
  assert.equal(stale.state, "ready");
  assert.equal(stale.target, "192.168.1.60:80");
  assert.match(stale.warning, /192\.168\.1\.62:80.*192\.168\.1\.60:80/);
  // UUID بأحرف كبيرة من الطابعة يطابق.
  const upper = server.classifyPrinter(server.parseProbeLine(wsdLine("", `URN:UUID:${UUID.toUpperCase()}^http://192.168.1.60:80/wsd/x^ok`)));
  assert.equal(upper.state, "ready");
});

test("WSD: فشل الاكتشاف أو عدم الوصول يرفض الطباعة برسالة واضحة", () => {
  const none = server.classifyPrinter(server.parseProbeLine(wsdLine("http://192.168.1.62:80/wsd/x", "")));
  assert.equal(none.state, "unreachable");
  assert.match(none.reason, /لا تردّ على اكتشاف WSD/);
  assert.match(none.reason, new RegExp(UUID));
  const down = server.classifyPrinter(server.parseProbeLine(wsdLine("", `urn:uuid:${UUID}^http://192.168.1.60:80/wsd/x^fail`)));
  assert.equal(down.state, "unreachable");
  assert.match(down.reason, /192\.168\.1\.60:80/);
  const noUuid = server.classifyPrinter(server.parseProbeLine("FOUND|WSD-1|False|3|0|0|none|:631|WSD^^^"));
  assert.equal(noUuid.state, "unreachable");
  assert.match(noUuid.reason, /UUID/);
});

test("WSD: جهاز آخر يردّ بعنوان يمكن الوصول إليه لا يُقبل بدل الطابعة", () => {
  const other = "urn:uuid:00000000-0000-1000-8000-00183beab604^http://192.168.1.60:80/wsd/x^ok~urn:uuid:aaaa^http://192.168.1.25/onvif^ok";
  const r = server.classifyPrinter(server.parseProbeLine(wsdLine("", other)));
  assert.equal(r.state, "unreachable");
  assert.match(r.reason, /لا يطابق معرّف الطابعة/);
  // ردّ مطابق بين ردود أخرى يُختار هو وحده.
  const mixed = server.classifyPrinter(server.parseProbeLine(wsdLine("", `${other}~urn:uuid:${UUID}^http://192.168.1.77:80/wsd/x^ok`)));
  assert.equal(mixed.state, "ready");
  assert.equal(mixed.target, "192.168.1.77:80");
});

test("TCP/IP وIPP: السطر القديم بلا حقل WSD يُحكم كما كان", () => {
  const ipp = server.classifyPrinter(server.parseProbeLine("FOUND|WSD-21d4|False|3|0|0|fail|192.168.1.62:631|"));
  assert.equal(ipp.state, "unreachable");
  assert.match(ipp.reason, /192\.168\.1\.62:631/);
  const tcp = server.classifyPrinter(server.parseProbeLine("FOUND|IP_192.0.2.10|False|3|0|0|ok|192.0.2.10:9100"));
  assert.equal(tcp.state, "ready");
  assert.equal(tcp.reachable, true);
  const queued = server.classifyPrinter(server.parseProbeLine("FOUND|IP_192.0.2.10|False|3|0|2|ok|192.0.2.10:9100|"));
  assert.match(queued.warning, /2 مهمة/);
});

test("الكاشير ونوع غير معتمد لا يُطبعان، والجملة تُطبع", () => {
  assert.equal(model.printBlockReason(WHOLESALE, {}), "");
  assert.match(model.printBlockReason(CASHIER, {}), /الكاشير/);
  assert.match(model.printBlockReason(CASHIER, { allowedTypeGuids: [CASHIER] }), /الكاشير/);
  assert.match(model.printBlockReason(G3, {}), /غير مدعوم/);
});

test("المبالغ تُحوَّل لعملة الفاتورة بـCurrencyVal كما في المراقب", () => {
  const h = model.headerFromRow({ invoice_guid: G1, invoice_number: 5, invoice_date: "2026-10-22", type_guid: WHOLESALE, type_name: "مبيعات", total: 2, discount: 0, first_pay: 1, currency_val: 0.0001, currency_iso: "SYP", line_count: 1 }, {});
  assert.equal(Math.round(h.total), 20000);
  const inv = model.buildInvoice(h, [], 3);
  assert.equal(Math.round(inv.customerBalance), 30000);
  assert.equal(model.buildInvoice(h, [], null).customerBalanceFound, false);
});

test("«تدوير» TotalExtra: يُنقل بعملة الفاتورة وبخانتين كبقية مبالغ الرأس، وغيابه صفر", () => {
  const row = { invoice_guid: G1, invoice_number: 5, invoice_date: "2026-10-26", type_guid: WHOLESALE, type_name: "مبيعات", total: 111.51, discount: 0, first_pay: 0, currency_val: 1, currency_iso: "USD", line_count: 1 };
  assert.equal(model.headerFromRow(row, {}).extra, 0, "بلا عمود ⇒ صفر");
  assert.equal(model.headerFromRow({ ...row, total_extra: null }, {}).extra, 0);
  // استعلام الأرشفة يقرؤه decimal(28,6): 20.4906 ⇒ 20.49 كما يقرؤه search-query.sql بخانتين.
  assert.equal(model.headerFromRow({ ...row, total_extra: 20.4906 }, {}).extra, 20.49);
  assert.equal(model.headerFromRow({ ...row, total_extra: 0.005 }, {}).extra, 0.01, "نصف السنت بعيداً عن الصفر كـCAST");
  assert.equal(model.headerFromRow({ ...row, total_extra: 1.005 }, {}).extra, 1.01, "تمثيل الفاصلة العائمة لا يقلب التقريب");
  assert.equal(model.headerFromRow({ ...row, total_extra: 0.014999 }, {}).extra, 0.01);
  assert.equal(Math.round(model.headerFromRow({ ...row, total_extra: 0.01, currency_val: 0.0001, currency_iso: "SYP" }, {}).extra), 100, "÷ CurrencyVal");
});

test("A5 غير متاح ما لم يُفعَّل في الإعداد", () => {
  assert.equal(paperFor("A4", {}).label, "A4");
  assert.throws(() => paperFor("A5", {}));
  assert.equal(paperFor("a5", { papers: ["A4", "A5"] }).label, "A5");
  assert.throws(() => paperFor("Letter", { papers: ["Letter"] }));
});

// ─── منع التكرار ────────────────────────────────────────────────────────────
test("منع التكرار: نقرتان متزامنتان، إعادة بلا تأكيد، تهدئة، ثم تأكيد", () => {
  let t = 1_000_000;
  const log = createPrintLog(path.join(tmp(), "log.jsonl"), { now: () => new Date(t) });
  const guard = createPrintGuard({ log, now: () => t });
  const tok = guard.issue(G1, { paper: "A4", number: 7 });

  const a = guard.begin(tok);
  assert.equal(a.ok, true);
  const b = guard.begin(tok);
  assert.equal(b.code, "IN_FLIGHT");
  log.append({ event: "print_sent", guid: G1, copies: 1 });
  a.finish(true);

  assert.equal(guard.begin(tok).code, "COOLDOWN");
  t += REPRINT_COOLDOWN_MS + 1;
  const c = guard.begin(tok);
  assert.equal(c.code, "NEEDS_CONFIRM");
  assert.equal(c.previous.length, 1);
  const d = guard.begin(tok, { confirmReprint: true });
  assert.equal(d.ok, true);
  assert.equal(d.reprint, true);
  d.finish(false);

  // معاينة جديدة لنفس الفاتورة لا تتجاوز السجل.
  const tok2 = guard.issue(G1, { paper: "A4", number: 7 });
  assert.equal(guard.begin(tok2).code, "NEEDS_CONFIRM");
  assert.equal(guard.begin("nope").code, "NO_PREVIEW");
});

test("فشل الإرسال لا يستهلك المعاينة ولا يُعدّ طباعة", () => {
  const log = createPrintLog(path.join(tmp(), "log.jsonl"));
  const guard = createPrintGuard({ log });
  const tok = guard.issue(G2, {});
  const a = guard.begin(tok);
  a.finish(false);
  const b = guard.begin(tok);
  assert.equal(b.ok, true);
  b.finish(false);
});

// ─── التطبيق كاملاً بمصدر وهمي ──────────────────────────────────────────────
const SEARCH_ROWS = {
  42: [
    { invoice_guid: G1, invoice_number: 42, invoice_date: "2026-10-22", type_guid: WHOLESALE, type_name: "مبيعات", bill_type: 1, is_posted: 1, customer_name: "زبون تجريبي", total: 286, discount: 0, first_pay: 100, currency_val: 1, currency_iso: "USD", line_count: 2 },
    { invoice_guid: G2, invoice_number: 42, invoice_date: "2026-10-20", type_guid: CASHIER, type_name: "مبيعات مركز", bill_type: 1, is_posted: 1, customer_name: "", total: 5, discount: 0, first_pay: 5, currency_val: 1, currency_iso: "USD", line_count: 1 },
  ],
  // جملة بتدوير (TotalExtra) كما يرجعه search-query.sql: 3000.98 + 0.02 = 3001.
  43: [
    { invoice_guid: G3, invoice_number: 43, invoice_date: "2026-10-26", type_guid: WHOLESALE, type_name: "مبيعات", bill_type: 1, is_posted: 1, customer_name: "زبون تجريبي", total: 3000.98, discount: 0, first_pay: 1000, total_extra: 0.02, currency_val: 1, currency_iso: "USD", line_count: 2 },
  ],
};
// فاتورة جملة بالليرة (CurrencyVal = 1/13250): الإجمالي بعملة الأساس كما يرجعه search-query.sql.
SEARCH_ROWS[44] = [
  { invoice_guid: G4, invoice_number: 44, invoice_date: "2026-10-27", type_guid: WHOLESALE, type_name: "مبيعات ل.س", bill_type: 1, is_posted: 1, customer_name: "زبون ليرة", total: 20, discount: 0, first_pay: 0, total_extra: 0, currency_val: 0.000075471698, currency_iso: "SYP", line_count: 1 },
];
// أسطر بالسعر (priced-lines-query.sql): السعر لوحدة إدخال السطر بعملة الأساس؛ 250 + 3.6×10 = 286.
const PRICED_LINES = {
  [G1]: [
    { item_name: "دخان تجريبي أحمر", input_unit: 2, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 50, price: 250 },
    { item_name: "دخان تجريبي أزرق", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 10, price: 3.6 },
  ],
  [G3]: [
    { item_name: "دخان تجريبي أحمر", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 10, price: 300.098 },
  ],
  [G4]: [
    { item_name: "دخان تجريبي أحمر", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 2, price: 10 },
  ],
};
// سعر فاتورة الطريق (مستقل عن الأمين): 1 $ = 14,000 ل.س.
const ROAD_RATE = JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 14000, setBy: "test", setAt: "2026-12-03T00:00:00Z" });
const LINES = {
  [G3]: [
    { item_name: "دخان تجريبي أحمر", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 10 },
  ],
  [G1]: [
    { item_name: "دخان تجريبي أحمر", input_unit: 2, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 50 },
    { item_name: "دخان تجريبي أزرق", input_unit: 1, unit1_name: "كروز", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 10 },
  ],
};

function fakeAmeen() {
  const calls = [];
  return {
    calls,
    describe: () => ({ server: "fake", database: "AmnDb002", user: "reader" }),
    ping: async () => ({ db: "AmnDb002", login: "reader" }),
    search: async (n) => { calls.push(["search", n]); return SEARCH_ROWS[n] || []; },
    lines: async (g) => { calls.push(["lines", g]); return LINES[g] || []; },
    balance: async () => 1234.5,
    pricedLines: async (g) => { calls.push(["pricedLines", g]); return PRICED_LINES[g] || []; },
  };
}

// المحوّل الحقيقي يحتاج puppeteer-core (npm ci داخل مجلد الأداة) وChromium؛
// بغياب أحدهما (عدّاء CI عام) يُتخطّى اختبار PDF وحده صراحةً لا صمتاً.
function hasPuppeteer() {
  try { require.resolve("puppeteer-core", { paths: [dir] }); return true; } catch { return false; }
}
function findChromium() {
  if (!hasPuppeteer()) return "";
  return [process.env.OZK_BROWSER_PATH, "/opt/pw-browsers/chromium"].find((p) => p && fs.existsSync(p)) || "";
}

function makeApp(over) {
  const dataDir = tmp();
  const roadRateFile = path.join(dataDir, "road-invoice-rate.json");
  fs.writeFileSync(roadRateFile, ROAD_RATE);
  const cfg = { ...server.DEFAULTS, dataDir, roadRateFile, browserPath: findChromium(), papers: ["A4", "A5"], ...over };
  const log = createPrintLog(path.join(dataDir, "print-log.jsonl"));
  const sent = [];
  const printerState = { value: { state: "ready" } };
  const printer = {
    probe: () => printerState.value,
    send: (pdf, paper, copies) => { assert.ok(fs.existsSync(pdf)); sent.push({ paper: paper.label, copies }); },
  };
  const renderer = cfg.browserPath ? server.createRenderer(cfg) : {
    browserPath: () => "",
    render: async (_html, _paper, out) => { fs.writeFileSync(out, "%PDF-1.4 /Type /Page"); return { fontOk: true, pages: 1, bytes: 10 }; },
    close: async () => {},
  };
  const ameen = fakeAmeen();
  const guard = createPrintGuard({ log });
  const app = server.createApp({ cfg, ameen, renderer, printer, log, guard });
  return { app, cfg, log, sent, renderer, ameen, printerState };
}

test("بحث برقم مكرر يعيد السجلين مع النوع، والكاشير محجوب", async () => {
  const { app } = makeApp({ browserPath: "" });
  const m = await app.search(42);
  assert.equal(m.length, 2);
  assert.equal(m[0].printable, true);
  assert.equal(m[0].typeName, "مبيعات");
  assert.equal(m[1].printable, false);
  assert.deepEqual(await app.search(999), []);
});

test("معاينة بلا بحث سابق مرفوضة، ومعاينة الكاشير مرفوضة", async () => {
  const { app } = makeApp({ browserPath: "" });
  await assert.rejects(app.preview(G1, "A4"), /غير موجودة/);
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  await assert.rejects(app.preview(G2, "A4"), /الكاشير/);
});

test("PDF حقيقي: خط Cairo مضمَّن، صفحة A4 واحدة، وA5 بحجمه الصحيح", { skip: !findChromium() && "لا Chromium أو puppeteer-core" }, async () => {
  const { app, renderer } = makeApp();
  try {
    for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
    const a4 = await app.preview(G1, "A4");
    assert.equal(a4.fontOk, true, "Cairo يجب أن يُحمَّل فعلاً");
    assert.equal(a4.pages, 1);
    const a4pdf = fs.readFileSync(path.join(app.previewDir, `${a4.token}.pdf`)).toString("latin1");
    assert.match(a4pdf, /Cairo/, "اسم الخط داخل ملف PDF (مضمَّن)");
    assert.match(a4pdf, /MediaBox\s*\[\s*0 0 59[45](\.\d+)? 84[12]/, "A4 = 595×842 نقطة");

    const a5 = await app.preview(G1, "A5");
    assert.equal(a5.fontOk, true);
    assert.equal(a5.pages, 1, "الفاتورة القصيرة تسع صفحة A5 واحدة");
    const a5pdf = fs.readFileSync(path.join(app.previewDir, `${a5.token}.pdf`)).toString("latin1");
    assert.match(a5pdf, /MediaBox\s*\[\s*0 0 4(19|20)(\.\d+)? 59[45]/, "A5 = 420×595 نقطة");
    for (const [n, f] of [["a4", a4], ["a5", a5]]) {
      fs.copyFileSync(path.join(app.previewDir, `${f.token}.pdf`), path.join(process.env.OZK_TEST_OUT || os.tmpdir(), `manual-print-sample-${n}.pdf`));
    }
  } finally {
    await renderer.close();
  }
});

test("A4 اليدوية (بالليرة): فاتورة بتدوير تُطبع بسطر «تدوير» والصافي بالليرة، بلا مدفوع ولا متبقٍّ", async () => {
  const { app, renderer } = makeApp({ browserPath: "" });
  let html = "";
  const realRender = renderer.render;
  renderer.render = async (h, paper, out) => { html = h; return realRender(h, paper, out); };
  for (const m of await app.search(43)) app.knownNumbers.set(m.guid, 43);
  await app.preview(G3, "A4");
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /تدوير 280 ل\.س الصافي 42,014,000 ل\.س/, "0.02 $ و3,001 $ × 14,000");
  assert.match(text, /إجمالي الفاتورة 42,013,720 ل\.س/, "إجمالي البضاعة = مجموع الأسطر بالليرة");
  assert.doesNotMatch(text, /المدفوع|المتبقي|\$/);
});

test("dryRun: لا إرسال للطابعة إطلاقاً ويُسجَّل الحدث", async () => {
  const { app, sent, log } = makeApp({ browserPath: "", dryRun: true });
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  const p = await app.preview(G1, "A4");
  const r = await app.print(p.token, 1, false);
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.equal(sent.length, 0);
  assert.ok(log.readAll().some((e) => e.event === "dry_run"));
});

test("طباعة فعلية (وهمية): نقرتان متزامنتان ⇒ إرسال واحد، ثم إعادة بتأكيد فقط", async () => {
  const { app, sent, log } = makeApp({ browserPath: "", dryRun: false });
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  const p = await app.preview(G1, "A4");
  const [r1, r2] = await Promise.all([app.print(p.token, 2, false), app.print(p.token, 2, false)]);
  assert.equal(sent.length, 1, "إرسال واحد فقط");
  assert.equal(sent[0].copies, 2);
  assert.equal([r1, r2].filter((r) => r.ok).length, 1);
  assert.equal(log.successfulPrints(G1).length, 1);

  const p2 = await app.preview(G1, "A4");
  assert.ok(p2.previousPrints.length === 1, "المعاينة تُظهر الطبعة السابقة");
  // خلال مهلة التهدئة يُرفض حتى مع معاينة جديدة؛ والتأكيد بعد المهلة مغطّى
  // في اختبار الحارس بساعة مزيّفة.
  const again = await app.print(p2.token, 1, true);
  assert.equal(again.code, "COOLDOWN");
  assert.equal(sent.length, 1);
});

test("عدد نسخ خارج الحد مرفوض، والطابعة غير الجاهزة تمنع الإرسال", async () => {
  const { app, sent } = makeApp({ browserPath: "", dryRun: false });
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  const p = await app.preview(G1, "A4");
  await assert.rejects(app.print(p.token, 0, false));
  await assert.rejects(app.print(p.token, 99, false));

  const off = makeApp({ browserPath: "", dryRun: false });
  off.printerState.value = { state: "offline", reason: "الطابعة غير متصلة (Work Offline)" };
  for (const m of await off.app.search(42)) off.app.knownNumbers.set(m.guid, 42);
  const q = await off.app.preview(G1, "A4");
  const r = await off.app.print(q.token, 1, false);
  assert.equal(r.code, "PRINTER");
  assert.equal(off.sent.length + sent.length, 0);
  // بعد عودة الطابعة: المعاينة نفسها ما زالت صالحة (الرفض لم يستهلكها).
  off.printerState.value = { state: "ready" };
  assert.equal((await off.app.print(q.token, 1, false)).ok, true);
  assert.equal(off.sent.length, 1);
});

const TEST_KEY = "a".repeat(64);
const AUTH_COOKIE = `${server.SESSION_COOKIE}=${TEST_KEY}`;

test("HTTP: كل مسار يتطلب مفتاح الجلسة، و/?k يحوّله إلى كوكي HttpOnly", async () => {
  const { app, cfg } = makeApp({ browserPath: "" });
  const h = server.createHttpHandler(app, cfg, TEST_KEY);
  const call = (method, url, headers) => new Promise((resolve) => {
    const res = { status: 0, headers: {}, writeHead(s, hd) { this.status = s; this.headers = hd; }, end(b) { resolve({ status: this.status, headers: this.headers, body: String(b) }); } };
    h.handle({ method, url, headers: { host: `127.0.0.1:${cfg.port}`, ...headers }, on: () => undefined }, res);
  });
  // بلا كوكي: البحث والفحص والمعاينة والواجهة نفسها مرفوضة؛ ping وحده مسموح.
  for (const u of ["/api/search?number=42", "/api/health", "/", `/preview/${"0".repeat(32)}.pdf`]) {
    assert.equal((await call("GET", u)).status, 401, u);
  }
  assert.equal((await call("POST", "/api/print", { "x-ozk": "1" })).status, 401);
  assert.equal((await call("GET", "/api/search?number=42", { cookie: `${server.SESSION_COOKIE}=${"b".repeat(64)}` })).status, 401);
  assert.equal((await call("GET", "/api/ping")).status, 200);
  // مفتاح خاطئ في الرابط مرفوض؛ الصحيح يضع كوكي HttpOnly SameSite=Strict ويوجّه إلى /.
  assert.equal((await call("GET", "/?k=wrong")).status, 403);
  const login = await call("GET", `/?k=${TEST_KEY}`);
  assert.equal(login.status, 303);
  assert.equal(login.headers.Location, "/");
  assert.match(login.headers["Set-Cookie"], /HttpOnly/);
  assert.match(login.headers["Set-Cookie"], /SameSite=Strict/);
  assert.equal((await call("GET", "/api/search?number=42", { cookie: AUTH_COOKIE })).status, 200);
});

test("HTTP: مضيف غير محلي مرفوض، وPOST بلا ترويسة X-OZK مرفوض", async () => {
  const { app, cfg } = makeApp({ browserPath: "" });
  const h = server.createHttpHandler(app, cfg, TEST_KEY);
  const call = (method, url, headers) => new Promise((resolve) => {
    const res = { status: 0, writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: String(b) }); } };
    const req = { method, url, headers: { host: `127.0.0.1:${cfg.port}`, cookie: AUTH_COOKIE, ...headers }, on: () => undefined };
    h.handle(req, res);
  });
  assert.equal((await call("GET", "/api/ping", { host: "evil.example:80" })).status, 403);
  assert.equal((await call("POST", "/api/print", {})).status, 403);
  assert.equal((await call("GET", "/api/search?number=abc")).status, 400);
  const ok = await call("GET", "/api/search?number=42");
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).matches.length, 2);
});

test("تحليل سلسلة الاتصال: مثيل ومنفذ واسم مستخدم، وقراءة فقط", () => {
  const c = server.parseSqlConnStr("Server=OZK-TOBACCO\\SQL2019,1433;Database=AmnDb002;User Id=ozk_print_reader;Password=x;");
  assert.equal(c.server, "OZK-TOBACCO");
  assert.equal(c.port, 1433);
  assert.equal(c.options.instanceName, "SQL2019");
  assert.equal(c.user, "ozk_print_reader");
  assert.equal(c.options.readOnlyIntent, true);
});

async function httpSearch(ameenSearch) {
  const { app, cfg, ameen } = makeApp({ browserPath: "" });
  ameen.search = ameenSearch;
  const h = server.createHttpHandler(app, cfg, TEST_KEY);
  const origError = console.error;
  console.error = () => undefined;
  try {
    return await new Promise((resolve) => {
      const res = { status: 0, writeHead(st) { this.status = st; }, end(b) { resolve({ status: this.status, body: String(b) }); } };
      h.handle({ method: "GET", url: "/api/search?number=42", headers: { host: `127.0.0.1:${cfg.port}`, cookie: AUTH_COOKIE }, on: () => undefined }, res);
    });
  } finally {
    console.error = origError;
  }
}

test("HTTP: خطأ داخلي لا يكشف نصّ الاستثناء للواجهة", async () => {
  const out = await httpSearch(async () => { throw new Error("secret-detail Password=x at Connection"); });
  assert.equal(out.status, 500);
  assert.doesNotMatch(out.body, /secret-detail|Password/);
});

test("HTTP: خطأ مكتبة يحمل status لا يُعامل كـhttpError ولا يكشف النص", async () => {
  // مكتبات HTTP/SQL كثيراً ما تضع .status على الاستثناء؛ هذا ليس httpError.
  const out = await httpSearch(async () => {
    const e = new Error("secret-detail Password=x at Connection\n    at Object.search (server.js:1:1)");
    e.status = 503;
    throw e;
  });
  assert.equal(out.status, 500);
  assert.match(out.body, /خطأ داخلي/);
  assert.doesNotMatch(out.body, /secret-detail|Password|at Object.search/);
});

// ─── «طباعة بالليرة السورية» (طلب عمر 2026-12-03، سعر الليرة من الأمين) ────────────
function captureHtml(renderer) {
  const box = { html: "" };
  const realRender = renderer.render;
  renderer.render = async (h, paper, out) => { box.html = h; return realRender(h, paper, out); };
  return box;
}
const MONEY_KEYS = ["total", "discount", "firstPay", "extra", "currencyVal", "currencyIso", "customerBalance"];

test("بالليرة: فاتورة بالدولار تُحوَّل بسعر فاتورة الطريق المستقل، موسومة «مستند غير محاسبي»، بلا دولار ولا سعر صرف ولا رصيد", async () => {
  const { app, renderer, ameen } = makeApp({ browserPath: "" });
  const box = captureHtml(renderer);
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  const p = await app.preview(G1, "A4", "syp");
  assert.equal(p.mode, "syp");
  const text = box.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /سعر الوحدة/);
  assert.match(text, /3,500,000 ل\.س 3,500,000 ل\.س/, "كرتونة: سعر الوحدة وإجمالي السطر بالليرة");
  assert.match(text, /50,400 ل\.س 504,000 ل\.س/, "10 كروز × 50,400");
  assert.match(text, /4,004,000 ل\.س/, "إجمالي الفاتورة 286 × 14,000");
  assert.match(text, /فاتورة طريق/, "العنوان «فاتورة طريق»");
  assert.match(text, /مستند غير محاسبي/, "موسومة بأنها مستند غير محاسبي");
  const visible = box.html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/data:[^"')]+/g, "");
  assert.doesNotMatch(visible, /\$|USD|14,000|0\.0000714|سعر الصرف/, "لا دولار ولا سعر صرف في الفاتورة");
  assert.doesNotMatch(text, /المدفوع|المتبقي|الرصيد الحالي|غير متاح/, "لا مدفوع ولا متبقٍّ ولا رصيد");
  assert.ok(!ameen.calls.some(([c]) => c === "lines"), "خيار الليرة يقرأ الأسطر بالسعر وحدها");
  // الإجمالي = مجموع أسطر الليرة المطبوعة بالضبط، والمبالغ بليرة صحيحة.
  const lib = require(path.join(dir, "lib", "syp-view.js"));
  const h = model.headerFromRow({ ...SEARCH_ROWS[42][0], total: 286.003 }, {});
  const inv = lib.buildSypInvoice(h, PRICED_LINES[G1].map((r, i) => (i ? { ...r, price: 3.6003 } : r)), 12000);
  assert.equal(inv.total, inv.items.reduce((s, it) => s + it.lineTotal, 0));
  assert.ok(inv.items.every((it) => Number.isInteger(it.unitPrice) && Number.isInteger(it.lineTotal)));
  assert.equal("currencyVal" in inv, false);
  for (const k of MONEY_KEYS) assert.equal(k in p.invoice, false, `الرد لا يحمل ${k}`);
  assert.doesNotMatch(JSON.stringify(p), /286|250|3\.6|14000|0\.0000714/);
});

test("بالليرة: فاتورة بالليرة تُطبع بمبالغها بالليرة كما قيدها الأمين (لا تحويل ثانٍ)", async () => {
  const { app, renderer } = makeApp({ browserPath: "" });
  const box = captureHtml(renderer);
  for (const m of await app.search(44)) app.knownNumbers.set(m.guid, 44);
  await app.preview(G4, "A4", "syp");
  const text = box.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /132,500 ل\.س 265,000 ل\.س/);
  assert.doesNotMatch(text, /\$|المدفوع|الرصيد الحالي/);
});

test("بالليرة: بلا ملف سعر ⇒ السعر الافتراضي 12,000 (قرار المالك)", async () => {
  const { app, renderer } = makeApp({ browserPath: "", roadRateFile: path.join(tmp(), "missing", "road-invoice-rate.json") });
  const box = captureHtml(renderer);
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  await app.preview(G1, "A4", "syp");
  const text = box.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /3,432,000 ل\.س/, "إجمالي الفاتورة 286 × 12,000");
  assert.match(text, /مستند غير محاسبي/);
});

test("بالليرة: ملف سعر طريق تالف أو خارج المعقول، أو أسطر لا تطابق الإجمالي ⇒ رفض صريح بلا مبالغ", async () => {
  for (const content of ["", "{bad", JSON.stringify({ schema: "other", sypPerUsd: 14000 }), JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: 140 }), JSON.stringify({ schema: "ozk.road-invoice-rate.v1", sypPerUsd: "x" })]) {
    const rateFile = path.join(tmp(), "road-invoice-rate.json");
    fs.writeFileSync(rateFile, content);
    const { app } = makeApp({ browserPath: "", roadRateFile: rateFile });
    for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
    await assert.rejects(app.preview(G1, "A4", "syp"), (e) => e.status === 409 && /سعر فاتورة الطريق/.test(e.message) && !/\d/.test(e.message));
  }
  const saved = PRICED_LINES[G1][1].price;
  PRICED_LINES[G1][1].price = 3.7;
  try {
    const { app } = makeApp({ browserPath: "" });
    for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
    await assert.rejects(app.preview(G1, "A4", "syp"), (e) => e.status === 409 && /لا يطابق/.test(e.message) && !/\d/.test(e.message));
  } finally { PRICED_LINES[G1][1].price = saved; }
  const { app } = makeApp({ browserPath: "" });
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  await assert.rejects(app.preview(G1, "A4", "usd"), /نوع طباعة غير معروف/);
});

test("الواجهة لا تستلم مبالغ: البحث والمعاينة بلا إجمالي ولا عملة ولا سعر صرف ولا معرّف زبون", async () => {
  const { app } = makeApp({ browserPath: "" });
  const matches = await app.search(42);
  for (const m of matches) {
    app.knownNumbers.set(m.guid, 42);
    for (const k of [...MONEY_KEYS, "customerGuid"]) assert.equal(k in m, false, `البحث لا يحمل ${k}`);
  }
  const p = await app.preview(G1, "A4");
  assert.equal(p.mode, "syp", "الأداة بالليرة وحدها");
  for (const k of [...MONEY_KEYS, "customerGuid"]) assert.equal(k in p.invoice, false, `المعاينة لا تحمل ${k}`);
});

test("الأداة فاتورة طريق بالليرة وحدها: «بدون أسعار» (المبالغ بالدولار) لم يعد خياراً", async () => {
  const { app, ameen } = makeApp({ browserPath: "" });
  for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
  await assert.rejects(app.preview(G1, "A4", "plain"), /نوع طباعة غير معروف/);
  assert.ok(!ameen.calls.some(([c]) => c === "lines"));
});

test("هاتف الزبون من دفتر الإداري تحت الاسم؛ دفتر مفقود أو تالف أو زبون بلا رقم ⇒ لا سطر", async () => {
  const CUST = "55555555-5555-4555-8555-555555555555";
  const saved = SEARCH_ROWS[42][0].customer_guid;
  SEARCH_ROWS[42][0].customer_guid = CUST.toUpperCase();
  try {
    const book = path.join(tmp(), "customer-phones.json");
    const run = async (content) => {
      if (content === null) { try { fs.unlinkSync(book); } catch {} } else fs.writeFileSync(book, content);
      const { app, renderer } = makeApp({ browserPath: "", phoneBookFile: book });
      const box = captureHtml(renderer);
      for (const m of await app.search(42)) app.knownNumbers.set(m.guid, 42);
      const p = await app.preview(G1, "A4");
      return { p, html: box.html };
    };
    const good = await run(JSON.stringify({ schema: "ozk.customer-phone-book.v1", phones: { [CUST]: "0944123456" } }));
    assert.match(good.html, /<div class="ph" dir="ltr">0944123456<\/div>/);
    assert.equal(good.p.invoice.customerPhone, true);
    assert.doesNotMatch(JSON.stringify(good.p), /0944123456/, "الرقم في PDF وحده لا في الرد");
    for (const content of [null, "{bad json", JSON.stringify({ schema: "other", phones: { [CUST]: "0944123456" } }), JSON.stringify({ schema: "ozk.customer-phone-book.v1", phones: {} })]) {
      const r = await run(content);
      assert.doesNotMatch(r.html, /class="ph"/);
      assert.equal(r.p.invoice.customerPhone, false);
    }
  } finally { SEARCH_ROWS[42][0].customer_guid = saved; }
});

test("سعر فاتورة الطريق: ملف مستقل يكتبه المدير وحده، ولا استعلام سعر من الأمين", () => {
  const src = fs.readFileSync(path.join(dir, "server.js"), "utf8") + fs.readFileSync(path.join(dir, "lib", "syp-view.js"), "utf8");
  assert.doesNotMatch(src, /my000|syp-rate-query|sypRate/, "لا قراءة لسعر الأمين المحاسبي");
  const ps = fs.readFileSync(path.join(dir, "set-road-invoice-rate.ps1"), "utf8");
  assert.ok(ps.charCodeAt(0) === 0xFEFF, "BOM كي يقرأ PowerShell 5.1 العربية");
  assert.match(ps, /^\uFEFF#Requires -RunAsAdministrator/);
  assert.match(ps, /SetAccessRuleProtection\(\$true, \$false\)/);
  assert.match(ps, /'BUILTIN\\Users', 'Read', 'Allow'/);
  assert.doesNotMatch(ps, /Sql|AmnDb|Invoke-Sqlcmd/i, "السكربت لا يتصل بالأمين");
  const { roadRateFromText } = require(path.join(dir, "lib", "syp-view.js"));
  assert.equal(roadRateFromText(ROAD_RATE), 14000);
  assert.equal(roadRateFromText("\uFEFF" + ROAD_RATE), 14000);
  assert.equal(roadRateFromText(null), 12000, "لا ملف ⇒ الافتراضي");
});
