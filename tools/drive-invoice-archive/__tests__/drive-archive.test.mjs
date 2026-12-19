// اختبارات عامل أرشفة Google Drive — أمين وDrive وEdge وهمية بالذاكرة، بلا شبكة
// ولا بيانات زبائن حقيقية. اختبار PDF الحقيقي (Chromium) يعمل إن وُجد Playwright.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakes = require("./fakes.cjs");
const { createStore } = require(path.join(dir, "lib", "store.js"));
const { createArchiver } = require(path.join(dir, "lib", "archiver.js"));
const { createDrive, DriveError, qValue } = require(path.join(dir, "lib", "drive.js"));
const { createEdge } = require(path.join(dir, "lib", "edge.js"));
const { validate, DEFAULTS, APPROVED_ACCOUNT } = require(path.join(dir, "lib", "config.js"));
const naming = require(path.join(dir, "lib", "naming.js"));
const { redact, registerSecret } = require(path.join(dir, "lib", "redact.js"));
const { assertReadOnlySql } = require(path.join(dir, "..", "manual-a4-print", "lib", "sql-guard.js"));
const template = require(path.join(dir, "..", "ameen-autoprint", "invoice-html.js"));
const { paperFor } = require(path.join(dir, "..", "manual-a4-print", "lib", "paper.js"));
const model = require(path.join(dir, "..", "manual-a4-print", "lib", "invoice-model.js"));
const { priceInvoiceItems } = require(path.join(dir, "lib", "line-prices.js"));

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const G3 = "33333333-3333-4333-8333-333333333333";
const G4 = "44444444-4444-4444-8444-444444444444";
const CUST_B = "bbbbbbbb-0000-4000-8000-000000000002";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "ozk-drive-archive-")); }

function credentials() {
  return { client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-test-secret-value", refresh_token: "1//refresh-token-for-tests-only" };
}

// بيئة كاملة: الساعة الوهمية تتقدّم مع ساعة الأمين، والإعداد صالح.
async function setup({ mode = "live", email, overrides = {} } = {}) {
  const dataDir = tmp();
  const ameen = fakes.createFakeAmeen();
  const renderer = fakes.createFakeRenderer();
  const drive = fakes.createFakeDrive({ email });
  const edgeFake = await fakes.createFakeEdge();
  let clock = Date.parse("2026-10-24T12:00:00Z");
  const now = () => clock;
  // نطاق إنتاج افتراضي واسع (كل الفواتير الوهمية أُنشئت بعده، ولقطة أساس فارغة) كي تبقى
  // الاختبارات القائمة على حالها؛ اختبارات النطاق تمرّر لحظتها ولقطتها.
  const { baselineGuids = [], ...rest } = overrides;
  const prod = { newInvoicesFrom: "1900-01-01T00:00:00", baselineFile: "test-baseline.json", baselineSha256: "0".repeat(64) };
  const cfg = validate({ ...DEFAULTS, mode, archiveFrom: "2026-10-01", dataDir, edgeUrl: edgeFake.url, ...prod, ...rest });
  cfg.baselineGuids = baselineGuids;
  const logs = [];
  const log = (e) => logs.push(e);
  const build = () => {
    const store = createStore(dataDir, now);
    const driveClient = createDrive({ credentials: credentials(), expectedEmail: cfg.expectedAccountEmail, fetchImpl: drive.fetchImpl, now });
    const edge = createEdge({ url: edgeFake.url, secret: edgeFake.state.secret, fetchImpl: edgeFake.fetchImpl, host: "TEST" });
    const archiver = createArchiver({ cfg, store, ameen: ameen.api, renderer, template, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => driveClient, edge, log, now });
    return { store, archiver };
  };
  let env = build();
  return {
    cfg, ameen, renderer, drive, edgeFake, logs,
    get store() { return env.store; },
    get archiver() { return env.archiver; },
    restart() { env = build(); return env; },
    advance(seconds) {
      clock += seconds * 1000;
      const t = new Date(Date.parse(`${ameen.db.now}Z`) + seconds * 1000).toISOString().slice(0, 19);
      ameen.setNow(t);
    },
    cycle() { return env.archiver.cycle({ host: "TEST", version: "test" }); },
  };
}

// ─── الإعداد ───
test("الإعداد: الحساب الوحيد المقبول ozkkhallouf@gmail.com، وozkkh27 مرفوض", () => {
  assert.equal(APPROVED_ACCOUNT, "ozkkhallouf@gmail.com");
  assert.throws(() => validate({ ...DEFAULTS, archiveFrom: "2026-10-01", expectedAccountEmail: "ozkkh27@gmail.com" }), /الحساب المعتمد/);
  assert.throws(() => validate({ ...DEFAULTS, archiveFrom: "" }), /archiveFrom/);
  assert.throws(() => validate({ ...DEFAULTS, archiveFrom: "2026-10-01", mode: "live", edgeUrl: "" }), /edgeUrl/);
  assert.equal(validate({ ...DEFAULTS, archiveFrom: "2026-10-01" }).mode, "dry-run", "الافتراضي dry-run");
});

test("كل استعلامات العامل SELECT صافية وتجتاز الحارس", () => {
  for (const f of fs.readdirSync(path.join(dir, "lib")).filter((n) => n.endsWith(".sql"))) {
    assert.doesNotThrow(() => assertReadOnlySql(fs.readFileSync(path.join(dir, "lib", f), "utf8")), f);
  }
  const src = fs.readFileSync(path.join(dir, "worker.js"), "utf8");
  assert.doesNotMatch(src, /ExecuteNonQuery|\.execute\(|\.batch\(|bulk\(/, "لا تنفيذ إجراءات ولا كتابة");
});

// ─── التجربة المحصورة ───
const DAY = 86400_000;
const dayOf = (ms) => new Date(ms + 3 * 3600_000).toISOString().slice(0, 10);

test("التجربة المحصورة: تتطلب انتهاءً قريباً، وبعده يرفض العامل العمل كلياً", () => {
  const now = Date.parse("2026-10-25T03:00:00Z");
  const base = { ...DEFAULTS, archiveFrom: "2026-10-25" };
  const ok = validate({ ...base, pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-26" }, now);
  assert.deepEqual(ok.pilotInvoiceGuids, [G1]);
  assert.equal(validate(base, now).pilotInvoiceGuids.length, 0, "الافتراضي: لا حصر");
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: [G1] }, now), /pilotExpiresAt/);
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-24" }, now), /انتهت التجربة/);
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-11-05" }, now), /7 أيام/);
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: ["1100"], pilotExpiresAt: "2026-10-26" }, now), /GUID/);
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: [G1, G1.toUpperCase()], pilotExpiresAt: "2026-10-26" }, now), /مكرر/);
  assert.throws(() => validate({ ...base, pilotExpiresAt: "2026-10-26" }, now), /بلا pilotInvoiceGuids/);
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: "x", pilotExpiresAt: "2026-10-26" }, now), /قائمة/);
  // آخر يوم بتوقيت دمشق ما زال صالحاً حتى منتصف ليله، ثم يُرفض.
  assert.doesNotThrow(() => validate({ ...base, pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-25" }, Date.parse("2026-10-25T20:59:00Z")));
  assert.throws(() => validate({ ...base, pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-25" }, Date.parse("2026-10-25T21:01:00Z")), /انتهت التجربة/);
  const example = JSON.parse(fs.readFileSync(path.join(dir, "config.example.json"), "utf8"));
  assert.equal(example.pilotInvoiceGuids, undefined, "مثال الإعداد بلا حصر");
});

test("التجربة المحصورة: انقضاء التاريخ أثناء عمل العملية يوقف كل المراحل (Fail Closed) ولا يتسع الحصر إلى كل الفواتير", async () => {
  const t = await setup({ mode: "dry-run" });
  // الساعة المحقونة 2026-10-24T12:00Z = 15:00 دمشق؛ آخر يوم مسموح هو اليوم نفسه.
  Object.assign(t.cfg, { mode: "live", pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-24" });
  t.restart();
  t.advance(8 * 3600 + 59 * 60); // 20:59Z = 23:59 دمشق: ما زالت سارية
  t.ameen.add({ guid: G1, number: 1100 });
  t.ameen.add({ guid: G2, number: 1101 }); // خارج الحصر: يجب ألا تُلمس بعد الانقضاء أيضاً
  t.advance(300 - 120); // 21:02Z: انقضت، والعملية نفسها ما زالت تعمل
  const sentBefore = t.edgeFake.state.sent.length;
  const reportsBefore = t.edgeFake.state.reports.length;
  const out = await t.cycle();
  assert.equal(out.pilotExpired, true);
  assert.equal(out.detect, null, "لا قراءة للمصدر");
  assert.equal(out.upload, null);
  assert.equal(out.notify, null);
  assert.equal(out.report, null);
  assert.equal(t.store.jobs().length, 0, "لا مهمة");
  assert.equal(t.drive.pdfFiles().length, 0, "لا رفع");
  assert.equal(t.edgeFake.state.sent.length, sentBefore, "لا إشعار");
  assert.equal(t.edgeFake.state.reports.length, reportsBefore, "لا تقرير");
  assert.ok(t.logs.some((l) => l.event === "pilot_expired"));
  // دورات لاحقة في العملية نفسها: تبقى موقوفة، ولا تتحول إلى أرشفة كل الفواتير.
  t.advance(3 * 3600);
  const later = await t.cycle();
  assert.equal(later.pilotExpired, true);
  assert.equal(t.store.jobs().length, 0, "لا مهمة لأي فاتورة، داخل الحصر أو خارجه");
  assert.equal(t.store.versionsOf("wholesale_invoice", G2).length, 0);
  assert.equal(t.drive.pdfFiles().length, 0);
  // وعند إعادة التشغيل يرفض الإعداد نفسه، فلا يبدأ العامل أصلاً.
  assert.throws(() => validate({ ...DEFAULTS, archiveFrom: "2026-10-01", pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-24" }, Date.parse("2026-10-24T21:02:00Z")), /انتهت التجربة/);
});

test("التجربة المحصورة: خطأ رصد لفاتورة خارجها يبقى في الطابور ويُؤرشف بعد رفع الحصر (Codex P1)", async () => {
  const t = await setup({ mode: "dry-run", overrides: { archiveFrom: "2026-01-01" } });
  const realRender = t.renderer.render;
  t.renderer.render = async () => { throw Object.assign(new Error("عطل"), { code: "RENDER" }); };
  t.ameen.add({ guid: G2, number: 41, date: "2026-01-05", createdAt: "2026-01-05T10:00:00" }); // خارج lookback
  t.advance(300);
  await t.cycle();
  assert.deepEqual(Object.keys(t.store.state.detectErrors), [G2]);
  t.renderer.render = realRender;
  Object.assign(t.cfg, { pilotInvoiceGuids: [G1], pilotExpiresAt: "2026-10-25" });
  t.restart();
  t.advance(3700);
  await t.cycle();
  assert.deepEqual(Object.keys(t.store.state.detectErrors), [G2], "لا يُحذف أثناء الحصر");
  assert.equal(t.store.jobs().length, 0);
  Object.assign(t.cfg, { pilotInvoiceGuids: [], pilotExpiresAt: "" });
  t.restart();
  t.advance(60);
  await t.cycle();
  assert.deepEqual(t.store.jobs().map((j) => j.number), [41], "يُؤرشف بعد رفع الحصر");
  assert.equal(Object.keys(t.store.state.detectErrors).length, 0);
});

test("التجربة المحصورة: فاتورة واحدة فقط تُرفع ويُرسل إشعارها، والمهام السابقة خارجها لا تُلمس، ورفع الحصر يعيد الباقي", async () => {
  const t = await setup({ mode: "dry-run" });
  t.ameen.add({ guid: G1, number: 1100 });
  t.ameen.add({ guid: G2, number: 1101 });
  t.advance(300);
  await t.cycle(); // DRY RUN سابق بلا حصر: مهمتان محليتان
  assert.equal(t.store.jobs().length, 2);
  t.ameen.add({ guid: G3, number: 1102 });
  const reportsBefore = t.edgeFake.state.reports.length;
  Object.assign(t.cfg, { mode: "live", pilotInvoiceGuids: [G1], pilotExpiresAt: dayOf(Date.now() + DAY) });
  t.restart();
  t.advance(t.cfg.reconcileMinutes * 60);
  const out = await t.cycle();
  assert.deepEqual(out.pilot, { invoices: 1, expiresAt: t.cfg.pilotExpiresAt });
  assert.deepEqual(t.drive.pdfFiles().map((f) => f.name), ["زبون تجريبي - فاتورة رقم 1100 - 24-10-2026.pdf"]);
  assert.equal(t.edgeFake.state.sent.length, 1, "إشعار واحد للفاتورة المحصورة");
  assert.equal(t.store.versionsOf("wholesale_invoice", G3).length, 0, "فاتورة جديدة خارج الحصر لا تُرصد");
  assert.equal(t.store.state.hints[G3], undefined, "ولا تُعلَّم ملحوظة");
  const pilotReports = t.edgeFake.state.reports.slice(reportsBefore);
  assert.ok(pilotReports.length > 0 && pilotReports.every((r) => r.items.every((i) => i.source_guid === G1)), "التقرير لا يحمل غيرها");
  assert.ok(t.logs.some((l) => l.event === "pilot_active"));
  // دورة ثانية: لا رفع ولا إشعار مكرر.
  t.advance(60);
  await t.cycle();
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
  // رفع الحصر بقرار المالك: الباقي يُؤرشف، وG1 لا يتكرر.
  Object.assign(t.cfg, { pilotInvoiceGuids: [], pilotExpiresAt: "" });
  t.restart();
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.equal(t.drive.pdfFiles().length, 3);
  assert.equal(t.edgeFake.state.sent.length, 3);
  assert.equal(t.store.versionsOf("wholesale_invoice", G1).length, 1);
});

// ─── التسمية ───
test("التسمية: مسار المجلدات بالنوع/السنة/الشهر/الزبون، واسمان متشابهان لا يختلطان", () => {
  const job = { docType: "wholesale_invoice", date: "2026-10-24", customerName: "أبو علي / المزة", customerGuid: "aaaaaaaa-0000-4000-8000-000000000001", number: 1234, sourceGuid: G1, version: 1 };
  const plan = naming.folderPlan(job);
  assert.deepEqual(plan.map((p) => p.name), ["OZK Tobacco Archive", "فواتير مبيعات الجملة", "2026", "10", "أبو علي المزة [aaaaaaaa]"]);
  const other = naming.folderPlan({ ...job, customerGuid: CUST_B });
  assert.notEqual(plan[4].key, other[4].key, "زبونان بالاسم نفسه ⇒ مجلدان");
  assert.equal(naming.fileName(job), "أبو علي المزة - فاتورة رقم 1234 - 24-10-2026.pdf");
  assert.equal(naming.fileName({ ...job, version: 2 }), "أبو علي المزة - فاتورة رقم 1234 - 24-10-2026 - V2.pdf");
  assert.equal(naming.safeSegment("a‮b\\c:d*e"), "a b c d e");
});

test("التسمية: اسم الزبون الحقيقي أولاً ثم رقم الفاتورة وتاريخها (dd-mm-yyyy)", () => {
  const job = { docType: "wholesale_invoice", date: "2026-10-31", customerName: "مركز الخيال مساكن برزة", customerGuid: CUST_B, number: 1151, sourceGuid: G1, version: 1 };
  assert.equal(naming.fileName(job), "مركز الخيال مساكن برزة - فاتورة رقم 1151 - 31-10-2026.pdf");
  assert.equal(naming.displayDate("2026-01-05"), "05-01-2026");
  // محارف ممنوعة على Windows/Drive، أسطر جديدة، ومحارف اتجاه داخل الاسم ⇒ مسافات تُطوى.
  const dirty = naming.fileName({ ...job, customerName: "  محل\n«النور»: دمشق/المزة*?<>|\u202e‏  " });
  assert.equal(dirty, "محل «النور» دمشق المزة - فاتورة رقم 1151 - 31-10-2026.pdf");
  assert.doesNotMatch(dirty.replace(/\.pdf$/, ""), /[\\/:*?"<>|\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  // اسم عربي طويل جداً ⇒ يُقصّ عند 80 محرفاً (لا بايتاً) ويبقى الرقم والتاريخ كاملين.
  const longName = "مؤسسة ".repeat(40);
  const long = naming.fileName({ ...job, customerName: longName });
  const [shown, ...rest] = long.split(" - ");
  assert.ok(Array.from(shown).length <= 80, "الاسم ≤ 80 محرفاً");
  assert.ok(longName.startsWith(shown), "قصّ من النهاية، لا تشويه");
  assert.deepEqual(rest, ["فاتورة رقم 1151", "31-10-2026.pdf"]);
  assert.ok(long.length <= 180, "ضمن حد اسم المرفق في الدالة");
  // بلا اسم ⇒ نص صريح بدل فراغ؛ بلا رقم ⇒ «بلا-رقم».
  assert.equal(naming.fileName({ ...job, customerName: " " }), "زبون غير محدد - فاتورة رقم 1151 - 31-10-2026.pdf");
  assert.equal(naming.fileName({ ...job, number: "" }), "مركز الخيال مساكن برزة - فاتورة رقم بلا-رقم - 31-10-2026.pdf");
  assert.throws(() => naming.fileName({ ...job, date: "31/10/2026" }), /تاريخ مستند غير صالح/);
  // الاسم لا يحمل الهوية: فاتورتان مختلفتان بالاسم نفسه تبقيان مهمتين مختلفتين (ozkJobId).
  assert.equal(naming.fileName({ ...job, sourceGuid: G2 }), naming.fileName(job));
});

// ─── الدورة الكاملة ───
test("dry-run: فاتورة جملة مرحّلة ⇒ PDF محلي فقط، بلا Drive ولا تيليغرام", async () => {
  const t = await setup({ mode: "dry-run" });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const jobs = t.store.jobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "rendered");
  assert.ok(fs.readFileSync(t.store.pdfPath(jobs[0].jobId)).subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.equal(t.drive.calls.length, 0, "لا طلب إلى Google");
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("live: رفع خاص إلى المسار الصحيح ثم إشعار المالك بالملف والرابط", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501, customer: "محل الأمانة", total: 1350, discount: 50 });
  t.advance(300);
  const r = await t.cycle();
  assert.equal(r.driveState, "connected");
  const [job] = t.store.jobs();
  assert.equal(job.status, "notified");
  const pdfs = t.drive.pdfFiles();
  assert.equal(pdfs.length, 1);
  assert.equal(t.drive.pathOf(pdfs[0]), "OZK Tobacco Archive/فواتير مبيعات الجملة/2026/10/محل الأمانة [aaaaaaaa]/محل الأمانة - فاتورة رقم 501 - 24-10-2026.pdf");
  assert.equal(pdfs[0].shared, false);
  assert.equal(pdfs[0].appProperties.ozkJobId, job.jobId);
  assert.ok(!t.drive.calls.some((c) => /permissions/.test(c.url)), "لا مشاركة إطلاقاً");
  assert.equal(t.edgeFake.state.sent.length, 1);
  const msg = t.edgeFake.state.sent[0];
  assert.equal(msg.chat, "OWNER");
  const plain = t.edgeFake.shared && globalThis.ozkTelegramFormat.stripBidi(msg.caption);
  for (const part of ["فاتورة جملة", "محل الأمانة", "501", "2026-10-24", "1,300 $", "Google Drive", `https://drive.google.com/file/d/${job.drive.fileId}/view`]) {
    assert.ok(plain.includes(part), `الوصف يتضمن ${part}`);
  }
  assert.ok(msg.caption.length <= 1024);
  assert.equal(msg.fileName, "محل الأمانة - فاتورة رقم 501 - 24-10-2026.pdf");
  const [title, status] = plain.split("\n");
  assert.equal(title, "🧾 محل الأمانة - فاتورة رقم 501 - 24-10-2026", "عنوان الإشعار بتنسيق اسم الملف");
  assert.equal(status, "فاتورة جملة جديدة — أرشفة ناجحة");
});

// المبلغ في الإشعار وتقرير الموقع = «الصافي» المطبوع في الـPDF: Total − الحسم + التدوير (TotalExtra).
test("المبلغ يحتسب التدوير والحسم ويطابق الـPDF وتيليغرام والموقع، والبصمة ومنع التكرار كما هما", async () => {
  const { invoiceVersionHash, HASH_SCHEMA } = require(path.join(dir, "lib", "fingerprint.js"));
  const cases = [
    // مبالغ الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19): الـPDF ووصف تيليغرام بلا كسور، والمبلغ المخزَّن (الصافي) خام
    // كما هو. حسم/تدوير دون الدولار يُخفى، وما يصنعه حذف الكسور سطر «فرق الكسور» قبل الصافي.
    { guid: G1, number: 601, total: 3000.98, discount: 0, totalExtra: 0.02, firstPay: 1000, net: 3001, label: "3,001 $", pdf: "فرق الكسور + $ 1 الصافي $ 3,001", rem: "2,001" },
    { guid: G2, number: 602, total: 100.03, discount: 0, totalExtra: -0.03, firstPay: 0, net: 100, label: "100 $", pdf: "إجمالي الفاتورة $ 100 ", rem: "100" },
    { guid: G3, number: 603, total: 250.5, discount: 0, totalExtra: 0, firstPay: 50, net: 250.5, label: "250 $", pdf: "إجمالي الفاتورة $ 250 ", rem: "200" },
    { guid: G4, number: 604, total: 100.7, discount: 5, totalExtra: 0.3, firstPay: 0, net: 96, label: "96 $", pdf: "الحسم $ 5 فرق الكسور + $ 1 الصافي $ 96", rem: "96" },
    { guid: "55555555-5555-4555-8555-555555555555", number: 605, total: 111.51, discount: 0, totalExtra: 20.4906, firstPay: 50, net: 132, label: "132 $", pdf: "تدوير $ 20 فرق الكسور + $ 1 الصافي $ 132", rem: "82" },
  ];
  const t = await setup();
  const html = new Map();
  const realRender = t.renderer.render;
  t.renderer.render = async (h, paper, out) => {
    html.set(Number(/فاتورة رقم (\d+)/.exec(h)[1]), h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
    return realRender(h, paper, out);
  };
  for (const c of cases) t.ameen.add({ guid: c.guid, number: c.number, total: c.total, discount: c.discount, totalExtra: c.totalExtra, firstPay: c.firstPay });
  t.advance(300);
  await t.cycle();
  const jobs = t.store.jobs();
  assert.equal(jobs.length, cases.length);
  const reported = new Map(t.edgeFake.state.reports.flatMap((r) => r.items).map((i) => [i.job_id, i]));
  const strip = globalThis.ozkTelegramFormat.stripBidi;
  for (const c of cases) {
    const job = jobs.find((j) => j.number === c.number);
    assert.equal(job.status, "notified", `${c.number}`);
    assert.equal(job.amount, c.net, `${c.number}: مبلغ المهمة = الصافي`);
    // الـPDF: الصافي (أو إجمالي الفاتورة حين لا حسم ولا تدوير ظاهر) والمتبقي = الصافي − المدفوع، بلا كسور.
    const text = html.get(c.number);
    assert.ok(text.includes(c.pdf), `${c.number}: الـPDF يطبع «${c.pdf}»`);
    assert.ok(text.includes(`المتبقي من هذه الفاتورة $ ${c.rem} `), `${c.number}: المتبقي`);
    if (c.totalExtra === 0) assert.ok(!/تدوير/.test(text), `${c.number}: لا سطر تدوير`);
    // تيليغرام: «المبلغ» في الوصف.
    const msg = t.edgeFake.state.sent.find((m) => m.messageId === job.telegram.messageId);
    assert.ok(strip(msg.caption).includes(`المبلغ: ${c.label}`), `${c.number}: وصف تيليغرام ${c.label}`);
    // الموقع: سجل الدالة بعد الإرسال، وتقرير العامل.
    assert.equal(t.edgeFake.state.items.get(job.jobId).amount, c.net, `${c.number}: سجل الإشعار`);
    assert.equal(reported.get(job.jobId).amount, c.net, `${c.number}: تقرير الموقع`);
    // البصمة من الرأس والأسطر الخام في الأمين، لا من المبلغ المحسوب.
    const row = (await t.ameen.api.changedInvoices({ since: "1900-01-01T00:00:00", dateFrom: "2026-10-01", onlyGuid: c.guid }))[0];
    assert.equal(job.hashSchema, HASH_SCHEMA);
    assert.equal(job.versionHash, invoiceVersionHash(row, await t.ameen.api.lines(c.guid)), `${c.number}: البصمة`);
  }
  // منع التكرار: دورة مطابقة كاملة لا تنشئ إصداراً ولا إشعاراً ثانياً.
  const sent = t.edgeFake.state.sent.length;
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.equal(t.store.jobs().length, cases.length, "لا إصدار جديد");
  assert.equal(t.edgeFake.state.sent.length, sent, "لا إشعار مكرر");
});

test("فواتير غير مؤهلة لا تُؤرشف: غير مرحّلة، الكاشير، ولم تستقر بعد", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 1, posted: 0 });
  t.ameen.add({ guid: G2, number: 2, typeGuid: fakes.CASHIER });
  t.advance(300);
  t.ameen.add({ guid: G3, number: 3 }); // أُنشئت الآن
  await t.cycle();
  assert.equal(t.store.jobs().length, 0);
  t.advance(200); // استقرت الثالثة
  await t.cycle();
  assert.deepEqual(t.store.jobs().map((j) => j.number), [3]);
});

test("501 فاتورة بوقت التغيير نفسه + فاتورة أحدث: كلها تُؤرشف مرة واحدة (مؤشر مركّب، Codex P1)", async () => {
  const t = await setup({ mode: "dry-run" });
  const guidOf = (i) => `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
  for (let i = 1; i <= 501; i++) t.ameen.add({ guid: guidOf(i), number: 1000 + i }); // دفعة مستوردة: createdAt واحد
  t.advance(60);
  t.ameen.add({ guid: guidOf(9999), number: 999 });
  t.advance(300);
  await t.cycle();
  await t.cycle();
  t.advance(1800); // ومطابقة دورية بعدها لا تكرر شيئاً
  await t.cycle();
  const numbers = t.store.jobs().map((j) => j.number);
  assert.equal(numbers.length, 502, `أُرشف ${numbers.length} من 502`);
  assert.equal(new Set(numbers).size, 502, "لا تكرار");
  assert.ok(numbers.includes(1501) && numbers.includes(999), "الفاتورة 501 في الدفعة والأحدث 999 وصلتا");
});

test("المسح الأول بلا علامة يغطي archiveFrom كاملاً قبل lookback، وكذا التعافي بعد ضياع الحالة (Codex P1)", async () => {
  const t = await setup({ mode: "dry-run", overrides: { archiveFrom: "2026-01-01" } });
  t.ameen.add({ guid: G1, number: 11, date: "2026-01-05", createdAt: "2026-01-05T10:00:00" }); // أقدم من 60 يوماً
  t.ameen.add({ guid: G2, number: 12, date: "2025-12-20", createdAt: "2025-12-20T10:00:00" }); // قبل archiveFrom
  t.ameen.add({ guid: G3, number: 13 }); // حديثة
  t.advance(300);
  await t.cycle();
  await t.cycle();
  assert.deepEqual(t.store.jobs().map((j) => j.number).sort(), [11, 13]);
  assert.ok(t.store.state.watermark >= "2026-10-24", "العلامة تتقدّم بعد اكتمال المسح");

  // تعافٍ: ضاع ملف الحالة، وفاتورة قديمة لم يرها أي مسح سابق (استعادة نسخة مثلاً).
  t.ameen.add({ guid: G4, number: 14, date: "2026-02-01", createdAt: "2026-02-01T09:00:00" });
  fs.rmSync(path.join(t.cfg.dataDir, "state.json"));
  t.restart();
  t.advance(60);
  await t.cycle();
  await t.cycle();
  assert.deepEqual(t.store.jobs().map((j) => j.number).sort(), [11, 13, 14], "بلا تكرار، والقديمة وصلت");
});

test("فاتورة قديمة (خارج lookback) فشل توليدها في المسح الأول تُعاد من طابور الأخطاء الدائم (Codex P1)", async () => {
  const t = await setup({ mode: "dry-run", overrides: { archiveFrom: "2026-01-01" } });
  const realRender = t.renderer.render;
  t.renderer.render = async () => { throw Object.assign(new Error("عطل مؤقت في المحوّل"), { code: "RENDER" }); };
  t.ameen.add({ guid: G1, number: 21, date: "2026-01-05", createdAt: "2026-01-05T10:00:00" });
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 0);
  assert.equal(Object.keys(t.store.state.detectErrors).length, 1);
  assert.ok(t.store.state.watermark >= "2026-10-24", "العلامة تقدّمت فلن تراها القراءة التزايدية");
  t.renderer.render = realRender;
  t.advance(3700); // بعد التراجع، ومع مطابقة دورية لا تشمل تاريخها
  await t.cycle();
  assert.deepEqual(t.store.jobs().map((j) => j.number), [21]);
  assert.equal(Object.keys(t.store.state.detectErrors).length, 0);
  await t.cycle();
  assert.equal(t.store.jobs().length, 1, "بلا تكرار");
});

test("طابور الأخطاء: فاتورة حُذفت أو أُلغي ترحيلها تخرج منه ولا تُعاد بلا نهاية", async () => {
  const t = await setup({ mode: "dry-run", overrides: { archiveFrom: "2026-01-01" } });
  const realRender = t.renderer.render;
  t.renderer.render = async () => { throw Object.assign(new Error("عطل"), { code: "RENDER" }); };
  t.ameen.add({ guid: G1, number: 31, date: "2026-01-05", createdAt: "2026-01-05T10:00:00" });
  t.ameen.add({ guid: G2, number: 32, date: "2026-01-06", createdAt: "2026-01-06T10:00:00" });
  t.advance(300);
  await t.cycle();
  assert.equal(Object.keys(t.store.state.detectErrors).length, 2);
  t.renderer.render = realRender;
  t.ameen.db.invoices.delete(G1);
  t.ameen.db.invoices.get(G2).posted = 0;
  t.advance(3700);
  await t.cycle();
  assert.equal(t.store.jobs().length, 0);
  assert.equal(Object.keys(t.store.state.detectErrors).length, 0);
});

test("إعادة معالجة الحدث نفسه (فقدان state.json وإعادة التشغيل) لا تكرر ملفاً ولا إشعاراً", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  fs.rmSync(path.join(t.cfg.dataDir, "state.json"));
  t.restart();
  t.advance(60);
  await t.cycle();
  await t.cycle();
  assert.equal(t.store.jobs().length, 1);
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("انقطاع بعد الرفع وقبل حفظ الحالة: الملف يُعثر عليه بمعرّف المهمة ولا يُرفع ثانية", async () => {
  const t = await setup({ mode: "drive" });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const [job] = t.store.jobs();
  // نُرجع المهمة لحالة «قبل الرفع» كما لو انهار العامل بعد ردّ Drive مباشرة.
  job.status = "rendered"; job.drive = null;
  t.store.saveJob(job);
  t.restart();
  await t.cycle();
  assert.equal(t.drive.state.uploads, 1, "رفع واحد فقط");
  assert.equal(t.store.get(job.jobId).status, "uploaded");
  assert.ok(t.logs.some((l) => l.event === "upload_found_existing"));
});

test("تعديل فاتورة مؤرشفة ⇒ نسخة 2 بجانب الأولى بلا استبدال، ورجوع المحتوى ⇒ نسخة 3", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501, total: 100 });
  t.advance(300);
  await t.cycle();
  const v1 = t.store.jobs()[0];
  const v1Bytes = Buffer.from(t.drive.files.get(v1.drive.fileId).content);
  t.ameen.edit(G1, { total: 120 });
  t.advance(300);
  await t.cycle();
  t.ameen.edit(G1, { total: 100 });
  t.advance(300);
  await t.cycle();
  const versions = t.store.versionsOf("wholesale_invoice", G1);
  assert.deepEqual(versions.map((j) => j.version), [1, 2, 3]);
  assert.equal(versions[1].previousJobId, v1.jobId);
  const names = t.drive.pdfFiles().map((f) => f.name).sort();
  assert.deepEqual(names, [
    "زبون تجريبي - فاتورة رقم 501 - 24-10-2026 - V2.pdf",
    "زبون تجريبي - فاتورة رقم 501 - 24-10-2026 - V3.pdf",
    "زبون تجريبي - فاتورة رقم 501 - 24-10-2026.pdf",
  ]);
  assert.ok(Buffer.from(t.drive.files.get(v1.drive.fileId).content).equals(v1Bytes), "النسخة الأولى لم تُمسّ");
  assert.equal(t.edgeFake.state.sent.length, 3);
  const caption = (i) => globalThis.ozkTelegramFormat.stripBidi(t.edgeFake.state.sent[i].caption);
  assert.match(caption(0), /فاتورة جملة جديدة/);
  assert.match(caption(0), /الإصدار: V1 — فاتورة جديدة/);
  assert.match(caption(1), /فاتورة جملة معدّلة/);
  assert.match(caption(1).split("\n")[0], /^✏️ زبون تجريبي - فاتورة رقم 501 - 24-10-2026 - V2$/, "عنوان التعديل يحمل لاحقة النسخة");
  assert.match(caption(1), /الإصدار: V2 — تعديل؛ الإصدار V1 وما قبله محفوظ بلا تغيير/);
  assert.match(caption(2), /V3 — تعديل/);
});

test("تغيّر الرصيد وحده لا يولّد نسخة جديدة", async () => {
  const t = await setup({ mode: "dry-run" });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  t.ameen.api.balance = async () => 999; // دفعة لاحقة غيّرت الرصيد
  t.ameen.edit(G1, {}); // لمسة بلا تغيير محتوى
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 1);
});

// ─── التعديل اللاحق: البصمة تغطي الرأس والأسطر كما خُزّنت في الأمين ───
const L1 = "eeeeeeee-0000-4000-8000-000000000001";
const L2 = "eeeeeeee-0000-4000-8000-000000000002";
const MAT2 = "cccccccc-0000-4000-8000-000000000002";

test("PDF الأرشيف: «تدوير» TotalExtra سطر مستقل يدخل الصافي والمتبقي، وإجمالي البضاعة كما هو", async () => {
  const t = await setup({ mode: "dry-run" });
  const htmls = [];
  const realRender = t.renderer.render;
  t.renderer.render = async (html, p, out) => { htmls.push(html); return realRender(html, p, out); };
  // التدوير بستّ خانات كما يقرؤه changed-invoices-query.sql ⇒ يُعرض بخانتين.
  t.ameen.add({ guid: G1, number: 601, total: 111.51, totalExtra: 20.4906, firstPay: 50 });
  t.ameen.add({ guid: G2, number: 602, total: 100, totalExtra: 0 });
  t.advance(300);
  await t.cycle();
  assert.equal(htmls.length, 2);
  const text = (n) => htmls.find((h) => h.includes(`رقم: ${n} `)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // بلا كسور (طلب عمر 2026-12-19): 111 + 20 = 131 مطبوعة والصافي 132 ⇒ «فرق الكسور +1» صريحاً.
  assert.match(text(601), /تدوير \$ 20 فرق الكسور \+ \$ 1 الصافي \$ 132 المدفوع \$ 50 المتبقي من هذه الفاتورة \$ 82 /);
  assert.match(text(601), /إجمالي الفاتورة \$ 111 /);
  assert.ok(!/تدوير|الصافي/.test(text(602)), "فاتورة بلا تدوير ولا حسم كما كانت");
  assert.match(fs.readFileSync(path.join(dir, "lib", "changed-invoices-query.sql"), "utf8"),
    /CAST\(ISNULL\(u\.TotalExtra, 0\) AS decimal\(28,6\)\)\s+AS total_extra,/, "استعلام الأرشفة لا يقرأ TotalExtra");
});

async function archivedOnce(patch = {}) {
  const t = await setup({ mode: "dry-run" });
  t.ameen.add({ guid: G1, number: 501, ...patch });
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 1);
  return t;
}

async function editAndCycle(t, patch) {
  t.ameen.edit(G1, patch);
  t.advance(300);
  await t.cycle();
  return t.store.versionsOf("wholesale_invoice", G1);
}

test("كل تعديل مؤثر بالرأس أو الأسطر ⇒ إصدار جديد، حتى لو بقي الإجمالي والورقة كما هما", async () => {
  const two = [fakes.line({ line_guid: L1, line_number: 0, price: 10 }), fakes.line({ line_guid: L2, line_number: 1, mat_guid: MAT2, item_name: "صنف ثانٍ", price: 5 })];
  const cases = [
    ["سعر سطرين تبادلا والإجمالي ثابت", { lines: [{ ...two[0], price: 5 }, { ...two[1], price: 10 }] }],
    ["حسم سطر", { lines: [{ ...two[0], line_discount: 2 }, two[1]] }],
    ["إضافة سطر", { lines: [two[0], two[1], fakes.line({ line_guid: "eeeeeeee-0000-4000-8000-000000000003", line_number: 2 })] }],
    ["حذف سطر", { lines: [two[0]] }],
    ["مادة السطر تغيّرت بالاسم نفسه", { lines: [{ ...two[0], mat_guid: "cccccccc-0000-4000-8000-000000000009" }, two[1]] }],
    ["الكمية", { lines: [{ ...two[0], qty: 11 }, two[1]] }],
    ["كمية هدية", { lines: [{ ...two[0], bonus_qty: 1 }, two[1]] }],
    ["حسم الفاتورة", { discount: 3 }],
    ["إضافات الفاتورة", { totalExtra: 4 }],
    ["المبلغ", { total: 130 }],
    ["المدفوع", { firstPay: 50 }],
    ["الزبون", { customerGuid: CUST_B }],
    ["طريقة الدفع", { payType: 2 }],
    ["المستودع", { storeGuid: "dddddddd-0000-4000-8000-000000000002" }],
  ];
  for (const [label, patch] of cases) {
    const t = await archivedOnce({ lines: two });
    const versions = await editAndCycle(t, patch);
    assert.deepEqual(versions.map((j) => j.version), [1, 2], label);
    assert.equal(versions[1].changeKind, "edited", label);
    assert.equal(versions[0].changeKind, "new", label);
    assert.equal(versions[1].previousJobId, versions[0].jobId, label);
  }
});

test("لا إصدار بلا تغيير حقيقي: لمسة حفظ، أو إعادة تسمية بطاقة الزبون أو المادة", async () => {
  const t = await archivedOnce();
  let versions = await editAndCycle(t, {}); // حفظ بلا تغيير (LastUpdateDate وحده)
  assert.equal(versions.length, 1, "لمسة حفظ");
  versions = await editAndCycle(t, { customer: "اسم بطاقة جديد", billCustomerName: "زبون تجريبي" });
  assert.equal(versions.length, 1, "إعادة تسمية بطاقة الزبون ليست تعديلاً للفاتورة");
  versions = await editAndCycle(t, { lines: [fakes.line({ item_name: "اسم مادة جديد" })] });
  assert.equal(versions.length, 1, "إعادة تسمية بطاقة المادة ليست تعديلاً للفاتورة");
  assert.equal(t.renderer.calls(), 1, "لا PDF جديد");
});

test("تعديل لا يلمس LastUpdateDate تلتقطه المطابقة الدورية", async () => {
  const t = await archivedOnce();
  t.advance(t.cfg.overlapSeconds + 60);
  await t.cycle(); // أول مطابقة دورية (لا تقدّم العلامة)
  t.advance(60);
  await t.cycle(); // العلامة تتقدّم فتخرج الفاتورة من نافذة التداخل التزايدية
  const inv = t.ameen.db.invoices.get(G1);
  inv.lines = [fakes.line({ price: 12 })]; // بلا تحديث updatedAt
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 1, "الرصد التزايدي لا يراه");
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.deepEqual(t.store.versionsOf("wholesale_invoice", G1).map((j) => j.version), [1, 2]);
});

test("ترقية مخطط البصمة: مهمة قديمة بمحتوى لم يتغيّر لا تولّد إصداراً، وتعديل بعدها يولّد V2", async () => {
  const { legacyVersionHash } = require(path.join(dir, "lib", "fingerprint.js"));
  const model = require(path.join(dir, "..", "manual-a4-print", "lib", "invoice-model.js"));
  const t = await archivedOnce();
  // نحاكي مهمة حُسبت قبل الترقية: بصمة المخطط 1 وبلا hashSchema.
  const job = t.store.jobs()[0];
  const header = model.headerFromRow((await t.ameen.api.changedInvoices({ since: "1900-01-01T00:00:00", dateFrom: "2026-10-01" }))[0], t.cfg);
  header.customerGuid = job.customerGuid;
  const inv = model.buildInvoice(header, await t.ameen.api.lines(G1), null);
  inv.customerGuid = job.customerGuid;
  job.versionHash = legacyVersionHash(inv);
  delete job.hashSchema;
  t.store.saveJob(job);
  t.restart();
  t.store.state.hints = {};
  let versions = await editAndCycle(t, {});
  assert.equal(versions.length, 1, "المحتوى نفسه بالمخطط القديم ⇒ لا إصدار");
  assert.ok(versions[0].rebasedHash, "ثُبّتت عليها بصمة المخطط الحالي");
  assert.equal(versions[0].versionHash, job.versionHash, "هوية المهمة لم تتغيّر");
  versions = await editAndCycle(t, { lines: [fakes.line({ price: 11 })] });
  assert.deepEqual(versions.map((j) => j.version), [1, 2]);
});

test("سيناريو بشكل الفاتورة 1100 (11 سطراً، نصف كرتونة، نسخة V1 بالمخطط القديم): الترقية بلا إصدار، وتبادل سعرين مع ثبات الإجمالي ⇒ V2 واحد", async () => {
  const { legacyVersionHash } = require(path.join(dir, "lib", "fingerprint.js"));
  const model = require(path.join(dir, "..", "manual-a4-print", "lib", "invoice-model.js"));
  // بيانات اختبار معزولة بالشكل فقط (لا أسماء ولا أسعار حقيقية).
  const lines = Array.from({ length: 11 }, (_, i) => fakes.line({
    line_guid: `eeeeeeee-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    line_number: i,
    mat_guid: `cccccccc-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    item_name: `صنف ${i + 1}`,
    input_unit: 2,
    qty: i === 3 ? 25 : 50 * (i + 1), // السطر الرابع نصف كرتونة
    price: 10 + i,
  }));
  const total = lines.reduce((sum, l) => sum + l.price * (l.qty / 50), 0);
  const t = await archivedOnce({ lines, total });
  // V1 كما هي على OZK2026 اليوم: محسوبة بالكود الحالي (المخطط 1).
  const job = t.store.jobs()[0];
  const row = (await t.ameen.api.changedInvoices({ since: "1900-01-01T00:00:00", dateFrom: "2026-10-01" }))[0];
  const header = model.headerFromRow(row, t.cfg);
  header.customerGuid = job.customerGuid;
  const inv = model.buildInvoice(header, await t.ameen.api.lines(G1), null);
  inv.customerGuid = job.customerGuid;
  job.versionHash = legacyVersionHash(inv);
  delete job.hashSchema;
  t.store.saveJob(job);
  t.restart();
  // أول دورة بعد الترقية: كل التلميحات تتغيّر (أعمدة جديدة) لكن لا إصدار.
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.equal(t.store.versionsOf("wholesale_invoice", G1).length, 1, "لا إصدار زائف بعد الترقية");
  assert.equal(t.renderer.calls(), 1);
  // تبادل سعرَي سطرين لهما الكمية نفسها: الإجمالي والورقة كما هما.
  const swapped = lines.map((l) => ({ ...l }));
  [swapped[5].qty, swapped[6].qty] = [300, 300];
  const base = lines.map((l) => ({ ...l }));
  [base[5].qty, base[6].qty] = [300, 300];
  // نبدأ من حالة بالكميتين نفسيهما ثم نبادل السعرين وحدهما.
  let versions = await editAndCycle(t, { lines: base, total: base.reduce((s, l) => s + l.price * (l.qty / 50), 0) });
  assert.equal(versions.length, 2, "تغيير الكميات تعديل حقيقي");
  [swapped[5].price, swapped[6].price] = [base[6].price, base[5].price];
  const sameTotal = base.reduce((s, l) => s + l.price * (l.qty / 50), 0);
  assert.equal(swapped.reduce((s, l) => s + l.price * (l.qty / 50), 0), sameTotal, "الإجمالي ثابت");
  versions = await editAndCycle(t, { lines: swapped, total: sameTotal });
  assert.deepEqual(versions.map((j) => j.version), [1, 2, 3], "تبادل السعرين بإجمالي ثابت ⇒ إصدار جديد");
  // دورات إضافية بلا تغيير: لا إصدار.
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.equal(t.store.versionsOf("wholesale_invoice", G1).length, 3);
});

test("إعادة تشغيل بلا ملف الحالة بعد تعديل: إصدار واحد فقط مهما تكررت الدورات", async () => {
  const t = await archivedOnce();
  t.ameen.edit(G1, { total: 140 });
  t.advance(300);
  await t.cycle();
  fs.rmSync(path.join(t.cfg.dataDir, "state.json"), { force: true });
  t.restart();
  t.advance(300);
  await t.cycle();
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.deepEqual(t.store.versionsOf("wholesale_invoice", G1).map((j) => j.version), [1, 2]);
});

test("حذف فاتورة مؤرشفة أو إلغاء ترحيلها: توثيق محلي فقط، بلا حذف أي نسخة، والرجوع يمحو العلامة", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.ameen.add({ guid: G2, number: 502 });
  t.advance(300);
  await t.cycle();
  const filesBefore = t.drive.pdfFiles().length;
  assert.equal(filesBefore, 2);
  t.ameen.remove(G1);
  t.ameen.edit(G2, { posted: 0 });
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  const issues = t.store.state.sourceIssues;
  assert.equal(issues[G1].status, "deleted");
  assert.equal(issues[G1].lastVersion, 1);
  assert.equal(issues[G2].status, "unposted");
  assert.equal(t.store.jobs().length, 2, "المهام باقية");
  assert.equal(t.drive.pdfFiles().length, filesBefore, "لا ملف حُذف ولا أُضيف على Drive");
  assert.ok(t.logs.some((l) => l.event === "source_deleted"));
  // إعادة الترحيل بالمحتوى نفسه: لا إصدار، والعلامة تُمحى.
  t.ameen.edit(G2, { posted: 1 });
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.state.sourceIssues[G2], undefined);
  assert.equal(t.store.versionsOf("wholesale_invoice", G2).length, 1);
  assert.ok(t.logs.some((l) => l.event === "source_restored"));
  assert.equal(t.edgeFake.state.sent.length, 2, "لا إشعار للحذف أو إلغاء الترحيل");
});

test("انقطاع الإنترنت: المهمة تبقى معلّقة بلا عدّ محاولات وتُرفع عند العودة", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.drive.state.offline = true;
  const r = await t.cycle();
  assert.equal(r.driveState, "disconnected");
  const [job] = t.store.jobs();
  assert.equal(job.status, "rendered");
  assert.equal(job.attempts, 0);
  assert.equal(t.edgeFake.state.sent.length, 0, "لا إشعار قبل نجاح الرفع");
  t.drive.state.offline = false;
  t.advance(60);
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "notified");
});

test("فشل Drive المتكرر (503): تراجع ثم «فاشلة»، إحياء بعد التهدئة، وإعادة المالك تعمل", async () => {
  const t = await setup({ mode: "drive", overrides: { maxAttempts: 2 } });
  t.ameen.add({ guid: G1, number: 501 });
  t.ameen.add({ guid: G2, number: 502 });
  t.advance(300);
  t.drive.state.failUploads = true; // الهوية والمجلدات تنجح، والرفع نفسه 503
  const r = await t.cycle();
  assert.equal(r.driveState, "connected");
  const [a, b] = t.store.jobs().sort((x, y) => x.number - y.number).map((j) => j.jobId);
  assert.equal(t.store.get(a).attempts, 1);
  assert.equal(t.store.get(a).failed, false);
  t.advance(30); // قبل انتهاء التراجع: لا محاولة
  await t.cycle();
  assert.equal(t.store.get(a).attempts, 1);
  t.advance(3600);
  await t.cycle();
  assert.equal(t.store.get(a).failed, true, "بعد maxAttempts تصبح فاشلة");
  assert.match(t.store.get(a).lastError, /^upload:TRANSIENT/);
  t.drive.state.failUploads = false;
  t.advance(60);
  await t.cycle(); // ضمن التهدئة: الفاشلة لا تُعاد تلقائياً
  assert.equal(t.store.get(a).status, "rendered");
  assert.equal(t.archiver.applyRetry([a], "owner"), 1, "إعادة المالك");
  await t.cycle();
  assert.equal(t.store.get(a).status, "uploaded");
  assert.equal(t.store.get(b).status, "rendered", "الثانية ما زالت فاشلة ضمن التهدئة");
  t.advance(3700); // انتهت التهدئة ⇒ إحياء تلقائي
  await t.cycle();
  assert.equal(t.store.get(b).status, "uploaded");
  assert.equal(t.drive.pdfFiles().length, 2);
});

test("ملف وصل Drive تالفاً (md5/حجم لا يطابق) ⇒ فاشلة فوراً بلا إشعار", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.drive.state.corruptUpload = true;
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "rendered");
  assert.equal(job.failed, true);
  assert.match(job.lastError, /INTEGRITY/);
  assert.equal(t.edgeFake.state.sent.length, 0);
  // بعد التهدئة: الملف التالف يبقى (لا حذف) ويُرفع بجانبه ملف سليم.
  t.drive.state.corruptUpload = false;
  t.advance(3700);
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "notified");
  assert.equal(t.drive.pdfFiles().length, 2);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("انتهاء المصادقة (invalid_grant) ⇒ يحتاج إعادة مصادقة، ولا رفع", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.drive.state.invalidGrant = true;
  const r = await t.cycle();
  assert.equal(r.driveState, "needs_reauth");
  assert.equal(t.drive.pdfFiles().length, 0);
  assert.equal(t.store.jobs()[0].attempts, 0);
});

test("حساب Google غير المعتمد (ozkkh27) ⇒ إيقاف كامل بلا أي ملف", async () => {
  const t = await setup({ email: "ozkkh27@gmail.com" });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  const r = await t.cycle();
  assert.equal(r.driveState, "identity_mismatch");
  assert.equal(t.drive.files.size, 0, "لا مجلد ولا ملف");
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("مجلد الأرشيف الجذر صار مشتركاً ⇒ إيقاف الرفع (not_private)", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const root = [...t.drive.files.values()].find((f) => f.name === "OZK Tobacco Archive");
  root.shared = true;
  t.ameen.add({ guid: G2, number: 502 });
  t.advance(300);
  const r = await t.cycle();
  assert.equal(r.driveState, "not_private");
  assert.equal(t.drive.pdfFiles().length, 1, "لا ملف جديد في أرشيف مشترك");
});

test("مجلد فرعي (زبون) صار مشتركاً والجذر خاص ⇒ لا رفع إليه ولو كان في المخبأ (Codex P1)", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const [first] = t.drive.pdfFiles();
  const customerFolder = t.drive.files.get(first.parents[0]);
  customerFolder.shared = true; // الجذر يبقى خاصاً
  t.ameen.add({ guid: G2, number: 502 });
  t.advance(300);
  const uploadsBefore = t.drive.state.uploads;
  const r = await t.cycle();
  assert.equal(r.driveState, "not_private");
  assert.equal(t.drive.state.uploads, uploadsBefore, "لا محتوى يُرسل إلى مجلد مشترك");
  assert.equal(t.drive.pdfFiles().length, 1);
  const month = t.drive.files.get(customerFolder.parents[0]);
  customerFolder.shared = false;
  month.shared = true; // مستوى آخر في المسار
  t.advance(3600);
  assert.equal((await t.cycle()).driveState, "not_private");
  assert.equal(t.drive.pdfFiles().length, 1);
  month.shared = false;
  t.advance(3600);
  await t.cycle();
  assert.equal(t.drive.pdfFiles().length, 2, "بعد إلغاء المشاركة يُستأنف الرفع");
});

test("مجلد مخبّأ حُذف يدوياً ⇒ يُعاد إنشاؤه ويُرفع الملف بلا خطأ", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const [first] = t.drive.pdfFiles();
  t.drive.files.delete(first.parents[0]); // مجلد الزبون لم يعد موجوداً (404)
  t.ameen.add({ guid: G2, number: 502 });
  t.advance(300);
  const r = await t.cycle();
  assert.equal(r.driveState, "connected");
  const second = t.drive.pdfFiles().find((f) => f.id !== first.id);
  assert.ok(second && t.drive.files.has(second.parents[0]), "رُفع إلى مجلد زبون جديد");
});

test("فشل تيليغرام: يُعاد الإشعار دون إعادة رفع الملف", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.down = true;
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "uploaded");
  assert.equal(t.drive.state.uploads, 1);
  t.edgeFake.state.down = false;
  t.advance(120);
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "notified");
  assert.equal(t.drive.state.uploads, 1, "لا رفع ثانٍ");
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("ضياع ردّ الإشعار بعد الإرسال: إعادة المحاولة تعيد message_id نفسه بلا رسالة ثانية", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.loseResponse = 1;
  await t.cycle();
  t.advance(120);
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "notified");
  assert.equal(job.telegram.duplicate, true);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("نتيجة إرسال مجهولة (409 delivery_unknown) ⇒ موقوفة بلا استهلاك محاولة ولا إعادة تلقائية، وإعادة المالك وحدها ترسل", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.conflict = ["delivery_unknown"];
  await t.cycle();
  const [job] = t.store.jobs();
  const held = t.store.get(job.jobId);
  assert.equal(held.status, "uploaded");
  assert.equal(held.failed, true, "تظهر للمالك فاشلة");
  assert.equal(held.ownerRetryOnly, true);
  assert.equal(held.attempts, 0, "لا تُستهلك محاولة");
  assert.equal(held.lastError, "notify:DELIVERY_UNKNOWN");
  assert.ok(t.logs.some((e) => e.event === "delivery_unknown" && e.jobId === job.jobId), "حدث صريح في السجل");
  for (let i = 0; i < 3; i++) { t.advance(3600); await t.cycle(); }
  assert.equal(t.edgeFake.state.notifyCalls, 1, "لا إعادة تلقائية ولا إحياء بعد التهدئة");
  assert.equal(t.store.get(job.jobId).failed, true);
  assert.equal(t.archiver.applyRetry([job.jobId], "owner"), 1);
  assert.equal(t.store.get(job.jobId).ownerRetryOnly, false);
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "notified");
  assert.equal(t.edgeFake.state.sent.length, 1);
  assert.equal(t.drive.state.uploads, 1, "لا رفع ثانٍ");
});

test("حجز قائم (409 in_progress) متكرراً أكثر من maxAttempts ⇒ انتظار بلا استهلاك محاولة ولا فشل، ثم إرسال واحد", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.conflict = Array(12).fill("in_progress");
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(t.store.get(job.jobId).lastError, "notify:IN_PROGRESS");
  for (let i = 0; i < 11; i++) {
    t.advance(30);
    await t.cycle();
    assert.equal(t.store.get(job.jobId).status, "uploaded", "لا إعادة قبل نهاية الانتظار");
    t.advance(31);
    await t.cycle();
  }
  const waited = t.store.get(job.jobId);
  assert.equal(waited.attempts, 0, "الانتظار لا يستهلك محاولات");
  assert.equal(waited.failed, false);
  assert.equal(t.edgeFake.state.notifyCalls, 12);
  t.advance(61);
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "notified");
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("رفض صريح من الدالة (502 عابر) ما زال يستهلك محاولة مع تراجع", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.reject = 1;
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(t.store.get(job.jobId).attempts, 1);
  assert.equal(t.store.get(job.jobId).lastError, "notify:TRANSIENT");
});

test("PDF تغيّر محلياً بعد الرفع وقبل الإشعار ⇒ فاشلة فوراً بلا إرسال (بصمة الرفع نفسها)", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.edgeFake.state.down = true;
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "uploaded");
  fs.appendFileSync(t.store.pdfPath(job.jobId), "tampered");
  t.edgeFake.state.down = false;
  t.advance(120);
  await t.cycle();
  const after = t.store.get(job.jobId);
  assert.equal(after.failed, true);
  assert.match(after.lastError, /notify:PDF_CHANGED/);
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("عميل Edge: طلب معلّق يُقطع بالمهلة ⇒ OFFLINE (لا يجمّد العامل)", async () => {
  // مؤقّت AbortSignal.timeout غير مُثبِّت للحلقة (في الإنتاج يثبّتها المقبس المفتوح)؛ هنا مؤقّت حارس.
  const keep = setTimeout(() => {}, 5000);
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => { clearTimeout(keep); reject(init.signal.reason); });
  });
  const edge = createEdge({ url: "https://abc.supabase.co/functions/v1/document-archive-notify", secret: "x".repeat(40), fetchImpl: hang, timeoutMs: 30 });
  await assert.rejects(edge.report({ items: [] }), (err) => err.code === "OFFLINE" && /timeout/.test(err.message));
});

test("دالة الإشعار: لا مستلم من الطلب، ولا رابط عام، ولا ملف غير PDF", async () => {
  const { shared } = await fakes.createFakeEdge();
  const base = {
    job_id: "a".repeat(32), doc_type: "wholesale_invoice", source_guid: G1, doc_number: "501", doc_date: "2026-10-24",
    version: "1", version_hash: "b".repeat(64), amount: "10", currency: "USD", customer_name: "س",
    drive_file_id: "F000000000001xyz", drive_link: "https://drive.google.com/file/d/F000000000001xyz/view?usp=drivesdk",
  };
  assert.ok(shared.validateNotifyFields(base).value);
  assert.equal(shared.validateNotifyFields({ ...base, chat_id: "123" }).error, "recipient_not_allowed");
  assert.equal(shared.validateNotifyFields({ ...base, phone: "0999" }).error, "recipient_not_allowed");
  for (const link of [
    "https://drive.google.com/uc?export=download&id=F000000000001xyz",
    "https://drive.google.com/open?id=F000000000001xyz",
    "http://drive.google.com/file/d/F000000000001xyz/view",
    "https://evil.example/file/d/F000000000001xyz/view",
  ]) assert.equal(shared.validateNotifyFields({ ...base, drive_link: link }).error, "drive_link", link);
  assert.equal(shared.validateNotifyFields({ ...base, doc_type: "statement" }).error, "doc_type");
  assert.equal(shared.isPdfBytes(Buffer.from("<html>")), false);
  const long = shared.validateNotifyFields({ ...base, customer_name: "ب".repeat(5000) }).value;
  assert.ok(shared.buildNotifyCaption(long).caption.length <= 1024);
  // العنوان: الاسم مقصوص عند 80 محرفاً، والرقم والتاريخ كاملان.
  const strip = globalThis.ozkTelegramFormat.stripBidi;
  const longTitle = strip(shared.buildNotifyCaption(long).caption.split("\n")[0]);
  assert.ok(longTitle.endsWith(" - فاتورة رقم 501 - 24-10-2026"), longTitle.slice(-40));
  assert.ok(Array.from(longTitle).length <= 2 + 80 + 30);
  const named = strip(shared.buildNotifyCaption(shared.validateNotifyFields({ ...base, customer_name: "مركز الخيال مساكن برزة", doc_number: "1151", doc_date: "2026-10-31" }).value).caption);
  assert.equal(named.split("\n")[0], "🧾 مركز الخيال مساكن برزة - فاتورة رقم 1151 - 31-10-2026");
  for (const part of ["الزبون: مركز الخيال مساكن برزة", "رقم المستند: 1151", "التاريخ: 2026-10-31", "المبلغ:", "Google Drive", "https://drive.google.com/file/d/F000000000001xyz/view"]) {
    assert.ok(named.includes(part), `باقي المعلومات محفوظة: ${part}`);
  }
  assert.equal(shared.timingSafeEqualText("abc", "abd"), false);
  assert.equal(shared.timingSafeEqualText("", ""), false, "سرّ فارغ لا يطابق");
});

test("عميل Edge: عنوان غير معتمد مرفوض، وسرّ خاطئ ⇒ AUTH بلا عدّ محاولات على المهمة", async () => {
  assert.throws(() => createEdge({ url: "https://evil.example/document-archive-notify", secret: "x".repeat(40) }), /غير معتمد/);
  const t = await setup();
  t.edgeFake.state.secret = "y".repeat(40); // الدالة دُوّر سرّها
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "uploaded");
  assert.equal(job.attempts, 0);
});

test("التقرير: الحالة والأعداد تصل الموقع، وطلب إعادة المالك يُطبَّق على الفاشلة وحدها", async () => {
  const t = await setup({ mode: "drive", overrides: { maxAttempts: 1 } });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.drive.state.fail503 = 99; // كل شيء يفشل بعد الاتصال؟ التحقق نفسه يفشل ⇒ disconnected
  await t.cycle();
  const rep = t.edgeFake.state.reports.at(-1);
  assert.equal(rep.mode, "drive");
  assert.equal(rep.drive_state, "disconnected");
  assert.equal(rep.pending_count, 1);
  assert.equal(rep.items.length, 1);
  assert.equal(rep.items[0].status, "rendered");
  assert.ok(!JSON.stringify(rep).includes("1//refresh"), "لا رمز في التقرير");
  const id = rep.items[0].job_id;
  const job = t.store.get(id);
  job.failed = true; job.failedAt = new Date(Date.parse("2026-10-24T12:05:00Z")).toISOString();
  t.store.saveJob(job);
  t.edgeFake.state.retry.push(id, "f".repeat(32));
  t.drive.state.fail503 = 0;
  t.advance(400);
  await t.archiver.reportStage("TEST", "test", true);
  assert.equal(t.store.get(id).failed, false);
});

test("فشل توليد PDF (خط غير مضمَّن) لا ينشئ مهمة، ويُعاد لاحقاً، ويظهر في عدد الفاشلة", async () => {
  const t = await setup({ mode: "dry-run" });
  const realRender = t.renderer.render;
  t.renderer.render = async (html, p, out) => ({ ...(await realRender(html, p, out)), fontOk: false });
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 0);
  assert.equal(Object.keys(t.store.state.detectErrors).length, 1);
  t.renderer.render = realRender;
  t.advance(3600);
  await t.cycle();
  assert.equal(t.store.jobs().length, 1);
  assert.equal(Object.keys(t.store.state.detectErrors).length, 0);
});

test("بيانات الأمين لا تتغيّر: العامل يقرأ فقط", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.ameen.add({ guid: G2, number: 502, customerGuid: CUST_B });
  const before = JSON.stringify([...t.ameen.db.invoices.entries()]);
  t.advance(300);
  await t.cycle();
  t.advance(1800);
  await t.cycle();
  assert.equal(JSON.stringify([...t.ameen.db.invoices.entries()]), before);
  assert.ok(t.ameen.reads() > 0);
});

test("الصندوق: ملف مهمة تالف يُعزل ولا يوقف العامل", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(d, "jobs", `${"c".repeat(32)}.json`), "{broken");
  const store = createStore(d);
  assert.equal(store.jobs().length, 0);
  assert.equal(fs.readdirSync(path.join(d, "quarantine")).length, 1);
});

test("Drive: نطاق أوسع من drive.file يُرفض، وعلامات الاقتباس في الاستعلام مُهرَّبة", async () => {
  const drive = fakes.createFakeDrive();
  drive.state.scope = "https://www.googleapis.com/auth/drive";
  const client = createDrive({ credentials: credentials(), expectedEmail: APPROVED_ACCOUNT, fetchImpl: drive.fetchImpl });
  await assert.rejects(client.verifyIdentity(true), (e) => e instanceof DriveError && e.code === "NEEDS_REAUTH");
  assert.equal(qValue("abu ali's \\ shop"), "abu ali\\'s \\\\ shop");
  assert.throws(() => createDrive({ credentials: {}, expectedEmail: APPROVED_ACCOUNT }), /NEEDS_REAUTH/);
});

test("السجل لا يحمل رموزاً ولا أسراراً", () => {
  registerSecret("super-secret-notify-value-123456");
  const msg = "fail Bearer ya29.abc-def token=1//0gAbCdEfGhIjKlMn bot123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA super-secret-notify-value-123456 client_secret=GOCSPX-zzz";
  const out = redact(msg, 1000);
  for (const bad of ["ya29.abc", "1//0gAb", "AAAAAAAAAAAAAAAAAAAA", "super-secret-notify", "GOCSPX-zzz"]) assert.ok(!out.includes(bad), bad);
});

test("سجلات دورة كاملة بأخطاء لا تحمل رمز التحديث ولا سرّ العميل", async () => {
  const t = await setup();
  t.ameen.add({ guid: G1, number: 501 });
  t.advance(300);
  t.drive.state.invalidGrant = true;
  await t.cycle();
  const text = JSON.stringify(t.logs);
  assert.ok(!text.includes("1//refresh-token") && !text.includes("GOCSPX-test"));
});

// ─── سعر الوحدة وإجمالي السطر (للأرشيف وحده) ───
// سطر بالعلبة (Unity=1) وسطر بالكرتونة (Unity=2، 50 علبة): Qty بالعلبة دائماً، Price بوحدة الإدخال.
const PACK = fakes.line({ item_name: "صنف بالعلبة", input_unit: 1, qty: 30, price: 1.5, line_guid: "eeeeeeee-0000-4000-8000-0000000000a1" });
const CARTON = fakes.line({ item_name: "صنف بالكرتونة", input_unit: 2, unit2_fact: 50, qty: 100, price: 286, line_guid: "eeeeeeee-0000-4000-8000-0000000000a2" });

function headerRow(patch = {}) {
  return { invoice_guid: G1, invoice_number: 777, invoice_date: "2026-10-24", type_guid: fakes.WHOLESALE, is_posted: 1, customer_name: "زبون اختبار",
    total: 617, discount: 0, first_pay: 0, currency_val: 1, currency_iso: "USD", line_count: 2, ...patch };
}

function pricedFor(rows, patch) {
  const header = model.headerFromRow(headerRow(patch), DEFAULTS);
  return priceInvoiceItems(model.buildInvoice(header, rows, 250), rows);
}

test("أسعار الأسطر: القاعدة المعتمدة Price×Qty÷معامل الوحدة، علبة وكرتونة في الفاتورة نفسها، تطابق الإجمالي", () => {
  const r = pricedFor([PACK, CARTON]); // 1.5×30 + 286×100÷50 = 45 + 572 = 617
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.inv.items.map((i) => [i.unit, i.qty, i.unitPrice, i.lineTotal]), [["علبة", 30, 1.5, 45], ["كرتونة", 2, 286, 572]]);
  // الحسم والمدفوع والعملة كما في الرأس بلا مساس.
  const d = pricedFor([PACK, CARTON], { discount: 17, first_pay: 100 });
  assert.equal(d.ok, true);
  assert.deepEqual([d.inv.total, d.inv.discount, d.inv.firstPay, d.inv.currencyIso], [617, 17, 100, "USD"]);
});

test("أسعار الأسطر: عملة بسعر صرف ≠ 1 تُقسم كالرأس تماماً", () => {
  // المخزَّن بعملة الأساس: الإجمالي 6170 وCurrencyVal=10 ⇒ المعروض 617.
  const rows = [{ ...PACK, price: 15 }, { ...CARTON, price: 2860 }];
  const r = pricedFor(rows, { total: 6170, currency_val: 10, currency_iso: "SYP" });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.inv.items.map((i) => [i.unitPrice, i.lineTotal]), [[1.5, 45], [286, 572]]);
  assert.equal(r.inv.total, 617);
});

test("أسعار الأسطر: فرق التقريب لخانتين مقبول، وأي فرق أكبر ⇒ لا أسعار بسبب total_mismatch", () => {
  const near = pricedFor([{ ...PACK, price: 1.50013 }, CARTON]); // 617.0039 مقابل 617.00
  assert.equal(near.ok, true, "فرق 0.004 من تقريب الرأس لخانتين");
  const off = pricedFor([PACK, CARTON], { total: 617.02 });
  assert.equal(off.ok, false);
  assert.equal(off.reason, "total_mismatch");
  assert.equal(off.inv.items.some((i) => "unitPrice" in i), false, "لا أسعار في الفاتورة الراجعة");
});

test("أسعار الأسطر: معامل مفقود أو وحدة مجهولة أو سطر مخفي ⇒ لا أسعار، بلا تخمين", () => {
  assert.equal(pricedFor([PACK, { ...CARTON, unit2_fact: 0 }]).reason, "unit_factor_missing");
  assert.equal(pricedFor([PACK, { ...CARTON, input_unit: 7 }]).reason, "unit_factor_missing");
  assert.equal(pricedFor([PACK, { ...CARTON, price: "x" }]).reason, "invalid_number");
  // سطر بلا اسم لا يُعرض لكنه في الإجمالي ⇒ المعروض لا يطابق ⇒ لا أسعار.
  assert.equal(pricedFor([PACK, CARTON, { ...PACK, item_name: "", qty: 2 }], { total: 620 }).reason, "total_mismatch");
  assert.equal(pricedFor([], { total: 0 }).reason, "no_lines");
});

test("القالب المشترك: بلا الخيار الناتج حرفياً كما هو للطباعة التلقائية واليدوية A4", () => {
  const header = model.headerFromRow(headerRow({ discount: 17, first_pay: 100 }), DEFAULTS);
  const plain = model.buildInvoice(header, [PACK, CARTON], 250);
  const priced = priceInvoiceItems(plain, [PACK, CARTON]).inv;
  const base = template.buildInvoiceHtml(plain);
  assert.equal(template.buildInvoiceHtml(plain, {}), base);
  assert.equal(template.buildInvoiceHtml(plain, { linePrices: false }), base);
  assert.equal(template.buildInvoiceHtml(plain, { linePrices: true }), base, "الخيار بلا أسعار محسوبة لا يغيّر شيئاً");
  assert.equal(template.buildInvoiceHtml(priced), base, "حقول الأسعار وحدها بلا الخيار لا تغيّر شيئاً");
  assert.equal(template.buildInvoiceHtml(priced, { linePrices: "yes" }), base, "الخيار صريح true فقط");
  assert.doesNotMatch(base, /سعر الوحدة/);
  // الطباعة التلقائية تستدعي buildInvoiceHtml(inv) بمعامل واحد فقط.
  const watcher = fs.readFileSync(path.join(dir, "../ameen-autoprint/watcher.js"), "utf8");
  assert.match(watcher, /buildInvoiceHtml\(inv\);/, "watcher.js: الاستدعاء بلا خيار");
  assert.doesNotMatch(watcher, /linePrices/, "watcher.js: لا يطلب الأسعار");
  // اليدوية: «فاتورة طريق» بالليرة (طلب عمر 2026-12-03)، بالأسعار وبلا أسطر الحساب (المدفوع/المتبقي/الرصيد).
  const manual = fs.readFileSync(path.join(dir, "../manual-a4-print/server.js"), "utf8");
  // و«فاتورة الدولار» من الإداري (طلب عمر 2026-12-10، مهمة أداة الطباعة): القالب نفسه بخيار usdDetail وحده
  // (أسعار الأصناف وإجمالياتها بمنزلتين + الرصيد السابق/المدفوع/المتبقي/الجديد)؛ الطباعة التلقائية والأرشفة بلا خيار.
  assert.equal((manual.match(/buildInvoiceHtml\(/g) || []).length, 3, "server.js: فحص الخط في health + فاتورة الليرة + فاتورة الدولار");
  assert.match(manual, /html: buildInvoiceHtml\(inv, \{ usdDetail: true, flowPages: true \}\) \}/, "server.js: فاتورة الدولار بخيار usdDetail والتقسيم المرن");
  // التقسيم المرن (قرار عمر 2026-12-10 14:59Z) لفاتورتي الأداة اليدوية وحدهما؛ الطباعة التلقائية والأرشفة على قاعدة الذيل.
  assert.doesNotMatch(watcher, /flowPages/, "watcher.js: بلا flowPages");
  assert.doesNotMatch(watcher, /usdDetail/, "watcher.js: الطباعة التلقائية بلا usdDetail");
  assert.deepEqual(manual.match(/linePrices[^)]*/g), ["linePrices: true, accountRows: false, roadInvoice: roadMark, flowPages: true }"], "server.js: الأسعار في خيار الليرة وحده");
  // شريط «فاتورة طريق» لمسار الأمين وحده؛ الإداري بسعره الرسمي فاتورة عادية (طلب عمر 2026-12-10).
  assert.match(manual, /edari\.roadInvoice\(header\), \{ roadMark: false \}/, "server.js: فاتورة الإداري بالليرة بلا شريط الطريق");
});

test("القالب بالخيار: عمودا سعر الوحدة والإجمالي بعملة الفاتورة، وسطر الإجمالي: الكميات تحت عمودها وسعر الوحدة فارغ", () => {
  const header = model.headerFromRow(headerRow(), DEFAULTS);
  const priced = priceInvoiceItems(model.buildInvoice(header, [PACK, CARTON], 250), [PACK, CARTON]).inv;
  const html = template.buildInvoiceHtml(priced, { linePrices: true });
  assert.match(html, /<th>الكمية<\/th><th class="num">سعر الوحدة<\/th><th class="num">الإجمالي<\/th><\/tr><\/thead>/);
  assert.match(html, /<td>2 كرتونة<\/td><td class="num"><span dir="ltr">\$ 286<\/span><\/td><td class="num"><span dir="ltr">\$ 572<\/span><\/td>/);
  assert.match(html, /<td>30 علبة<\/td><td class="num"><span dir="ltr">\$ 1.5<\/span><\/td><td class="num"><span dir="ltr">\$ 45<\/span><\/td>/);
  // سطر الإجمالي: مجموع الكميات تحت عمود الكمية (لكل وحدة مجموعها بترتيب أول ظهور)، خانة سعر الوحدة
  // فارغة، والإجمالي المالي في عموده كما كان (inv.total نفسه).
  assert.match(html, /<td colspan="2">إجمالي الفاتورة<\/td>\s*<td>30 علبة \+ 2 كرتونة<\/td>\s*<td class="num"><\/td>\s*<td class="num"><span dir="ltr">\$ 617<\/span><\/td>/);
  assert.match(html, /tr \{ break-inside:avoid; \}/, "السطر لا ينشطر بين صفحتين");
  const syp = template.buildInvoiceHtml({ ...priced, currencyIso: "SYP" }, { linePrices: true });
  assert.match(syp, /<td class="num"><span dir="ltr">286<\/span> ل.س<\/td>/);
});

test("الأرشيف: مطابقة ⇒ PDF بالأسعار؛ عدم مطابقة ⇒ القالب القديم وسبب في السجل بلا مبالغ ولا أسماء", async () => {
  const t = await setup({ mode: "dry-run" });
  const htmls = new Map();
  const real = t.renderer.render;
  t.renderer.render = async (html, paper, out) => { htmls.set(/فاتورة رقم (\d+)/.exec(html)[1], html); return real(html, paper, out); };
  t.ameen.add({ guid: G1, number: 601, total: 617, lines: [PACK, CARTON] });
  t.ameen.add({ guid: G2, number: 602, total: 999, lines: [PACK, CARTON] });
  t.advance(300);
  await t.cycle();
  assert.equal(t.store.jobs().length, 2);
  assert.match(htmls.get("601"), /سعر الوحدة/);
  assert.doesNotMatch(htmls.get("602"), /سعر الوحدة/);
  assert.match(htmls.get("602"), /<th>الكمية<\/th><\/tr><\/thead>/, "القالب القديم كما هو");
  const skipped = t.logs.filter((l) => l.event === "line_prices_skipped");
  assert.equal(skipped.length, 1);
  assert.deepEqual(Object.keys(skipped[0]).sort(), ["at", "event", "number", "reason"]);
  assert.deepEqual([skipped[0].number, skipped[0].reason], [602, "total_mismatch"]);
});

// الأسعار مع الحسم والتدوير (#402) ومبلغ الإشعار (#407): الأسطر تطابق Total (البضاعة) وحده،
// والملخص Total − الحسم + التدوير يبقى كما هو، والمبلغ = الصافي، والبصمة لا تتأثر بالقالب.
test("الأرشيف بالأسعار + حسم + تدوير: الأعمدة صحيحة، والصافي والمتبقي والمبلغ كما هي، والبصمة ومنع التكرار بلا تغيير", async () => {
  const { invoiceVersionHash } = require(path.join(dir, "lib", "fingerprint.js"));
  const t = await setup();
  const htmls = new Map();
  const real = t.renderer.render;
  t.renderer.render = async (html, paper, out) => { htmls.set(/فاتورة رقم (\d+)/.exec(html)[1], html); return real(html, paper, out); };
  // 617 − 17 + 0.4 = 600.4؛ المدفوع 100 ⇒ المتبقي 500.4. وفاتورة بتدوير سالب: 617 − 0.4 = 616.6.
  t.ameen.add({ guid: G1, number: 611, total: 617, discount: 17, totalExtra: 0.4, firstPay: 100, lines: [PACK, CARTON] });
  t.ameen.add({ guid: G2, number: 612, total: 617, totalExtra: -0.4, lines: [PACK, CARTON] });
  t.advance(300);
  await t.cycle();
  const text = (n) => htmls.get(n).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const a = text("611");
  assert.match(htmls.get("611"), /<td>2 كرتونة<\/td><td class="num"><span dir="ltr">\$ 286<\/span><\/td><td class="num"><span dir="ltr">\$ 572<\/span><\/td>/);
  assert.match(htmls.get("611"), /<td>30 علبة<\/td><td class="num"><span dir="ltr">\$ 1.5<\/span><\/td><td class="num"><span dir="ltr">\$ 45<\/span><\/td>/);
  assert.ok(a.includes("إجمالي الفاتورة $ 617"), "إجمالي البضاعة = مجموع الأسطر");
  // بلا كسور (طلب عمر 2026-12-19): التدوير 0.4 يُطبع 0 فيُخفى، و617 − 17 = 600 = الصافي المطبوع؛ وفي 612: 617 ≠ 616 ⇒ «فرق الكسور −1».
  assert.match(a, /الحسم \$ 17 الصافي \$ 600 المدفوع \$ 100 المتبقي من هذه الفاتورة \$ 500 /);
  assert.match(text("612"), /فرق الكسور − \$ 1 الصافي \$ 616 /);
  assert.match(htmls.get("612"), /سعر الوحدة/);
  const byNumber = (n) => t.store.jobs().find((j) => j.number === n);
  assert.equal(byNumber(611).amount, 600.4, "المبلغ = الصافي المطبوع");
  assert.equal(byNumber(612).amount, 616.6);
  for (const [guid, n] of [[G1, 611], [G2, 612]]) {
    const row = (await t.ameen.api.changedInvoices({ since: "1900-01-01T00:00:00", dateFrom: "2026-10-01", onlyGuid: guid }))[0];
    assert.equal(byNumber(n).versionHash, invoiceVersionHash(row, await t.ameen.api.lines(guid)), `${n}: البصمة من الصف الخام`);
    assert.equal(t.edgeFake.state.items.get(byNumber(n).jobId).amount, byNumber(n).amount, `${n}: سجل الإشعار`);
  }
  const sent = t.edgeFake.state.sent.length;
  t.advance(t.cfg.reconcileMinutes * 60);
  await t.cycle();
  assert.equal(t.store.jobs().length, 2, "لا إصدار جديد");
  assert.equal(t.edgeFake.state.sent.length, sent, "لا إشعار مكرر");
});

// ─── PDF حقيقي بالقالب الرسمي وخط Cairo (Chromium عبر Playwright إن وُجد) ───
function playwright() {
  try { return require("playwright"); } catch { return null; }
}

test("PDF حقيقي: القالب الرسمي A4 وخط Cairo مضمَّن", { skip: !playwright() && "Playwright غير متاح" }, async () => {
  const pw = playwright();
  const browser = await pw.chromium.launch();
  try {
    const renderer = {
      async render(html, _paper, outPath) {
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        const fontOk = await page.evaluate(() => document.fonts.check("700 16px Cairo") && [...document.fonts].some((f) => f.family.replace(/"/g, "") === "Cairo" && f.status === "loaded"));
        const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" }, path: outPath });
        await page.close();
        return { fontOk, pages: (pdf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) || []).length, bytes: pdf.length };
      },
    };
    const dataDir = tmp();
    const ameen = fakes.createFakeAmeen();
    ameen.add({ guid: G1, number: 777, customer: "زبون اختبار", total: 286, lines: [{ item_name: "صنف اختبار", input_unit: 2, unit1_name: "علبة", unit2_name: "كرتونة", unit3_name: "", unit2_fact: 50, unit3_fact: 0, qty: 50 }] });
    ameen.setNow("2026-10-24T12:10:00");
    const store = createStore(dataDir);
    const cfg = validate({ ...DEFAULTS, archiveFrom: "2026-10-01", dataDir });
    const archiver = createArchiver({ cfg, store, ameen: ameen.api, renderer, template, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => null, edge: null, log: () => {} });
    await archiver.cycle();
    const [job] = store.jobs();
    assert.ok(job, "مهمة واحدة");
    const pdf = fs.readFileSync(store.pdfPath(job.jobId));
    assert.ok(pdf.subarray(0, 5).equals(Buffer.from("%PDF-")));
    assert.match(pdf.toString("latin1"), /Cairo/, "الخط مضمَّن في الملف");
    assert.ok(pdf.length > 8 * 1024);
  } finally {
    await browser.close();
  }
});

test("PDF حقيقي بالأسعار: 45 سطراً بوحدتين مختلفتين + حسم + تدوير، Cairo مضمَّن، عدة صفحات", { skip: !playwright() && "Playwright غير متاح" }, async () => {
  const pw = playwright();
  const browser = await pw.chromium.launch();
  try {
    let fontOk = false;
    let pages = 0;
    let html = "";
    const renderer = {
      async render(h, _paper, outPath) {
        html = h;
        const page = await browser.newPage();
        await page.setContent(h, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        fontOk = await page.evaluate(() => document.fonts.check("700 16px Cairo") && [...document.fonts].some((f) => f.family.replace(/"/g, "") === "Cairo" && f.status === "loaded"));
        const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" }, path: outPath });
        await page.close();
        pages = (pdf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
        return { fontOk, pages, bytes: pdf.length };
      },
    };
    const lines = Array.from({ length: 45 }, (_, i) => ({ ...(i % 2 ? CARTON : PACK), item_name: `صنف ${i + 1}`, line_guid: `eeeeeeee-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const total = lines.reduce((s, l) => s + (l.price * l.qty) / (l.input_unit === 2 ? l.unit2_fact : 1), 0); // 23×45 + 22×572
    const dataDir = tmp();
    const ameen = fakes.createFakeAmeen();
    ameen.add({ guid: G1, number: 778, customer: "زبون اختبار", total, discount: 10, totalExtra: 0.25, lines });
    ameen.setNow("2026-10-24T12:10:00");
    const store = createStore(dataDir);
    const cfg = validate({ ...DEFAULTS, archiveFrom: "2026-10-01", dataDir });
    const archiver = createArchiver({ cfg, store, ameen: ameen.api, renderer, template, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => null, edge: null, log: () => {} });
    await archiver.cycle();
    const [job] = store.jobs();
    assert.ok(job, "مهمة واحدة");
    assert.equal(fontOk, true, "Cairo محمَّل");
    assert.ok(pages >= 2, `عدة صفحات (${pages})`);
    // سعر وإجمالي لكل سطر من 45، وخانتا سطر الإجمالي (سعر فارغ + الإجمالي المالي).
    assert.equal((html.match(/<td class="num">/g) || []).length, 92, "سعر وإجمالي لكل سطر من 45 + خانتا سطر الإجمالي");
    assert.equal(job.amount, Math.round((total - 10 + 0.25) * 1000) / 1000, "المبلغ = الصافي");
    const pdf = fs.readFileSync(store.pdfPath(job.jobId));
    assert.match(pdf.toString("latin1"), /Cairo/, "الخط مضمَّن في الملف");
  } finally {
    await browser.close();
  }
});

// ─── نطاق الإنتاج: الفواتير الجديدة وحدها بعد لحظة التفعيل ───
const G5 = "55555555-5555-4555-8555-555555555551";
const G6 = "66666666-6666-4666-8666-666666666661";
const G7 = "77777777-7777-4777-8777-777777777771";
const { readBaseline, BASELINE_SCHEMA } = require(path.join(dir, "lib", "config.js"));
const { snapshotBaseline } = require(path.join(dir, "worker.js"));

test("نطاق الإنتاج: الرفع أو الإرسال بلا حصر تجربة يتطلب لحظة التفعيل ولقطة الأساس ببصمتها", () => {
  const base = { ...DEFAULTS, archiveFrom: "2026-10-25", edgeUrl: "https://x.supabase.co/functions/v1/document-archive-notify" };
  const prod = { newInvoicesFrom: "2026-10-31T16:00:00", baselineFile: "C:\\b.json", baselineSha256: "a".repeat(64) };
  for (const mode of ["drive", "live"]) {
    assert.throws(() => validate({ ...base, mode }), /newInvoicesFrom/, `${mode} بلا نطاق إنتاج مرفوض`);
    assert.doesNotThrow(() => validate({ ...base, mode, ...prod }));
  }
  assert.doesNotThrow(() => validate({ ...base, mode: "dry-run" }), "dry-run بلا نطاق كما كان");
  const pilotOk = { ...base, mode: "live", pilotInvoiceGuids: [G1], pilotExpiresAt: dayOf(Date.now() + DAY) };
  assert.doesNotThrow(() => validate(pilotOk), "التجربة المحصورة كما كانت");
  assert.throws(() => validate({ ...base, mode: "live", ...prod, newInvoicesFrom: "2026-10-31" }), /YYYY-MM-DDTHH:MM:SS/);
  assert.throws(() => validate({ ...base, mode: "live", ...prod, newInvoicesFrom: "2026-10-31T16:00:00Z" }), /YYYY-MM-DDTHH:MM:SS/);
  assert.throws(() => validate({ ...base, mode: "live", ...prod, baselineFile: "" }), /baselineFile/);
  assert.throws(() => validate({ ...base, mode: "live", ...prod, baselineSha256: "ABC" }), /baselineSha256/);
  assert.throws(() => validate({ ...base, baselineFile: "C:\\b.json" }), /بلا newInvoicesFrom/);
});

test("لقطة الأساس: --baseline تكتب ملفاً جديداً فقط، والإعداد يرفض أي لقطة تالفة أو مختلفة", async () => {
  const ameen = fakes.createFakeAmeen();
  ameen.add({ guid: G1, number: 1 });
  ameen.add({ guid: G2, number: 2, posted: 0 }); // غير مرحّلة الآن: تبقى قديمة ولو رُحّلت لاحقاً
  ameen.add({ guid: G3, number: 3, typeGuid: fakes.CASHIER });
  const d = tmp();
  const file = path.join(d, "baseline.json");
  const out = await snapshotBaseline({ ...DEFAULTS }, file, ameen.api);
  assert.equal(out.count, 2, "نوع الجملة وحده، بأي حالة ترحيل");
  assert.equal(out.newInvoicesFrom, "2026-10-24T12:00:00", "لحظة التفعيل بساعة SQL");
  assert.equal(out.createdAtOrAfter, 2, "ما أُنشئ في الثانية نفسها يُذكر ولا يُؤرشف");
  await assert.rejects(snapshotBaseline({ ...DEFAULTS }, file, ameen.api), /لا كتابة فوقه/);
  const cfg = { newInvoicesFrom: out.newInvoicesFrom, baselineFile: file, baselineSha256: out.baselineSha256 };
  assert.deepEqual(readBaseline(cfg), [G1, G2].sort());
  assert.throws(() => readBaseline({ ...cfg, baselineSha256: "0".repeat(64) }), /لا تطابق/);
  assert.throws(() => readBaseline({ ...cfg, newInvoicesFrom: "2026-10-24T12:00:01" }), /للحظة غير/);
  const bad = (doc) => {
    const f = path.join(d, `b-${Math.random()}.json`);
    fs.writeFileSync(f, JSON.stringify(doc));
    return { newInvoicesFrom: "2026-10-24T12:00:00", baselineFile: f, baselineSha256: require("crypto").createHash("sha256").update(fs.readFileSync(f)).digest("hex") };
  };
  const ok = { schema: BASELINE_SCHEMA, newInvoicesFrom: "2026-10-24T12:00:00", count: 1, guids: [G1] };
  assert.doesNotThrow(() => readBaseline(bad(ok)));
  assert.throws(() => readBaseline(bad({ ...ok, count: 2 })), /count/);
  assert.throws(() => readBaseline(bad({ ...ok, guids: ["1147"] })), /GUID/);
  assert.throws(() => readBaseline(bad({ ...ok, schema: 9 })), /مخطط/);
  assert.throws(() => readBaseline(bad({ ...ok, guids: undefined })), /guids/);
});

test("نطاق الإنتاج: لا فاتورة سبقت التفعيل تُؤرشف أو يُرسل عنها مهما عُدّلت، والجديدة إشعار واحد", async () => {
  // قبل التفعيل: G1 قديمة عادية، G2 بتاريخ مستقبلي، G3 غير مرحّلة، G4 أُنشئت في ثانية اللقطة.
  const pre = fakes.createFakeAmeen();
  pre.setNow("2026-10-31T09:00:00");
  pre.add({ guid: G1, number: 1101 });
  pre.add({ guid: G2, number: 1102, date: "2026-11-05" });
  pre.add({ guid: G3, number: 1103, posted: 0 });
  pre.setNow("2026-10-31T16:00:00");
  pre.add({ guid: G4, number: 1104 });
  const d = tmp();
  const snap = await snapshotBaseline({ ...DEFAULTS }, path.join(d, "baseline.json"), pre.api);
  assert.equal(snap.count, 4);
  const baselineGuids = readBaseline({ newInvoicesFrom: snap.newInvoicesFrom, baselineFile: snap.file, baselineSha256: snap.baselineSha256 });

  const t = await setup({ overrides: { archiveFrom: "2026-10-25", newInvoicesFrom: snap.newInvoicesFrom, baselineGuids } });
  t.ameen.setNow("2026-10-31T09:00:00");
  for (const g of [G1, G2, G3]) t.ameen.add({ ...pre.db.invoices.get(g) });
  t.ameen.setNow("2026-10-31T16:00:00");
  t.ameen.add({ ...pre.db.invoices.get(G4) });
  // بعد التفعيل: G5 جديدة؛ G6 من نوع آخر أُنشئت قبل التفعيل ثم صارت جملة (خارج اللقطة، يستبعدها CreateDate).
  t.ameen.setNow("2026-10-31T08:00:00");
  t.ameen.add({ guid: G6, number: 1106, typeGuid: fakes.CASHIER });
  t.ameen.setNow("2026-10-31T16:05:00");
  t.ameen.add({ guid: G5, number: 1105 });
  t.ameen.edit(G1, { total: 999, date: "2026-11-01" }); // تعديل + تغيير تاريخ بعد التفعيل
  t.ameen.edit(G3, { posted: 1 });                       // ترحيل بعد التفعيل
  t.ameen.edit(G6, { typeGuid: fakes.WHOLESALE });
  // فاتورة قديمة «يعيدها» المصدر رغم الحدّ (حماية مزدوجة): وقت إنشاء قبل التفعيل ⇒ لا شيء.
  t.ameen.setNow("2026-10-31T09:30:00");
  t.ameen.add({ guid: G7, number: 1107 });
  const realChanged = t.ameen.api.changedInvoices;
  t.ameen.api.changedInvoices = async (args) => {
    const rows = await realChanged(args);
    const leak = await realChanged({ ...args, createdFrom: null });
    return [...rows, ...leak.filter((r) => r.invoice_guid === G7)];
  };
  t.ameen.setNow("2026-10-31T16:05:00");
  t.advance(300);
  for (let i = 0; i < 4; i++) { await t.cycle(); t.advance(1900); }

  const jobs = t.store.jobs();
  assert.deepEqual(jobs.map((j) => j.number), [1105], "الجديدة وحدها لها مهمة");
  assert.equal(jobs[0].status, "notified");
  assert.equal(t.edgeFake.state.sent.length, 1, "إشعار واحد فقط");
  assert.equal(t.drive.pdfFiles().length, 1, "ملف Drive واحد فقط");
  const reported = t.edgeFake.state.reports.flatMap((r) => r.items.map((i) => i.doc_number));
  assert.ok(reported.length > 0 && reported.every((n) => n === "1105"), "التقرير لا يحمل فاتورة قديمة");
  const out = await t.cycle();
  assert.deepEqual(out.scope, { newInvoicesFrom: "2026-10-31T16:00:00", baseline: 4 });
});

test("نطاق الإنتاج: مهمة قائمة لفاتورة في لقطة الأساس (من التجربة) لا تُرفع ولا يُرسل عنها ولا تُبلَّغ", async () => {
  const t = await setup({ mode: "drive" });
  t.ameen.add({ guid: G1, number: 1147 });
  t.advance(300);
  await t.cycle();
  const [job] = t.store.jobs();
  assert.equal(job.status, "uploaded");
  const sentBefore = t.edgeFake.state.sent.length;
  Object.assign(t.cfg, { mode: "live", newInvoicesFrom: "2026-10-24T13:00:00", baselineGuids: [G1] });
  t.restart();
  t.advance(400);
  const reportsBefore = t.edgeFake.state.reports.length;
  await t.cycle();
  assert.equal(t.store.get(job.jobId).status, "uploaded", "بقيت كما هي");
  assert.equal(t.edgeFake.state.sent.length, sentBefore, "لا إشعار");
  assert.ok(t.edgeFake.state.reports.slice(reportsBefore).every((r) => r.items.length === 0), "لا تبليغ عنها");
});

// ─── تحديث جماعي: فواتير جملة معدَّلة كثيرة معاً ⇒ رسالة ملخص واحدة (حادثة 2026-11-09) ───
const BG = [G1, G2, G3, G4, "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];

async function addAndArchive(t, guids, numberBase) {
  for (let i = 0; i < guids.length; i++) t.ameen.add({ guid: guids[i], number: numberBase + i });
  t.advance(300);
  await t.cycle();
}

test("تعديل فاتورة واحدة أو عدد ضمن الحدّ معاً ⇒ إشعار فردي مستقل لكل واحدة بلا تجميع", async () => {
  const t = await setup();
  const guids = BG.slice(0, 5); // = cfg.burstNotifyThreshold الافتراضي
  await addAndArchive(t, guids, 1200);
  const sentBefore = t.edgeFake.state.sent.length;
  const notifyCallsBefore = t.edgeFake.state.notifyCalls;
  for (const g of guids) t.ameen.edit(g, { total: 150 });
  t.advance(300);
  await t.cycle();
  assert.ok(!t.edgeFake.state.notifyBatchCalls, "لم تُستعمل دالة التجميع");
  assert.equal(t.edgeFake.state.notifyCalls - notifyCallsBefore, 5, "خمس محاولات إشعار فردية");
  const sent = t.edgeFake.state.sent.slice(sentBefore);
  assert.equal(sent.length, 5);
  assert.ok(sent.every((s) => !s.batch));
  for (const g of guids) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.version, 2);
    assert.equal(v2.status, "notified");
  }
});

test("تحديث جماعي: فواتير جملة معدَّلة معاً أكثر من الحدّ ⇒ رسالة ملخص واحدة بدل إشعار كل فاتورة", async () => {
  const t = await setup();
  const guids = BG; // 6 > الحدّ الافتراضي 5
  await addAndArchive(t, guids, 1300);
  const notifyCallsBefore = t.edgeFake.state.notifyCalls;
  for (const g of guids) t.ameen.edit(g, { total: 180 });
  t.advance(300);
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 1, "دفعة واحدة بدل ست محاولات");
  assert.equal(t.edgeFake.state.notifyCalls, notifyCallsBefore, "لا إشعار فردي لهذه الدورة");
  const batch = t.edgeFake.state.sent.at(-1);
  assert.equal(batch.batch, true);
  assert.match(batch.text, /6/);
  for (let i = 0; i < guids.length; i++) assert.ok(batch.text.includes(String(1300 + i)), `رقم ${1300 + i} في الملخص`);
  for (const g of guids) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.version, 2);
    assert.equal(v2.status, "notified");
    assert.equal(v2.telegram.messageId, batch.messageId);
    assert.equal(v2.telegram.duplicate, false);
  }
});

test("فاتورة جديدة لا تُجمَّع أبداً، حتى مع تحديث جماعي لفواتير أخرى في الدورة نفسها", async () => {
  const t = await setup({ overrides: { burstNotifyThreshold: 1 } });
  const edited = [G1, G2];
  await addAndArchive(t, edited, 1400);
  const sentBefore = t.edgeFake.state.sent.length;
  const notifyCallsBefore = t.edgeFake.state.notifyCalls;
  for (const g of edited) t.ameen.edit(g, { total: 190 });
  t.ameen.add({ guid: G3, number: 1402 }); // فاتورة جديدة في الدورة نفسها
  t.advance(300);
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 1, "التعديلان معاً (2 > 1) دفعة واحدة");
  const sent = t.edgeFake.state.sent.slice(sentBefore);
  const batch = sent.find((s) => s.batch);
  const individual = sent.filter((s) => !s.batch);
  assert.ok(batch, "رسالة ملخص للتعديلين");
  assert.match(batch.text, /2/);
  assert.ok(!batch.text.includes("1402"), "الفاتورة الجديدة ليست في الملخص");
  assert.equal(individual.length, 1, "الفاتورة الجديدة وحدها إشعار فردي مستقل");
  assert.equal(t.edgeFake.state.notifyCalls - notifyCallsBefore, 1);
  const newJob = t.store.latestVersion("wholesale_invoice", G3);
  assert.equal(newJob.version, 1);
  assert.equal(newJob.status, "notified");
  assert.equal(newJob.telegram.messageId, individual[0].messageId);
});

test("حدّ التجميع: بالضبط عند الحدّ إشعار فردي، وفوقه بواحد تجميع", async () => {
  const t = await setup({ overrides: { burstNotifyThreshold: 3 } });
  const guids = BG.slice(0, 4);
  await addAndArchive(t, guids, 1500);
  // عند الحدّ بالضبط (3 = 3): فردي
  const atThreshold = guids.slice(0, 3);
  for (const g of atThreshold) t.ameen.edit(g, { total: 200 });
  t.advance(300);
  await t.cycle();
  assert.ok(!t.edgeFake.state.notifyBatchCalls, "3 = الحدّ: لا تجميع");
  for (const g of atThreshold) assert.equal(t.store.latestVersion("wholesale_invoice", g).version, 2);
  // فوق الحدّ بواحد (4 > 3): تجميع
  for (const g of guids) t.ameen.edit(g, { total: 210 });
  t.advance(300);
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 1, "4 > الحدّ: دفعة واحدة");
  for (const g of atThreshold) assert.equal(t.store.latestVersion("wholesale_invoice", g).version, 3, "عُدِّلت مرتين");
  assert.equal(t.store.latestVersion("wholesale_invoice", guids[3]).version, 2, "عُدِّلت مرة واحدة فقط");
});

test("تعارض حجز قائم (in_progress) على الدفعة لا يُرسل الملخص مرتين: انتظار ثم إرسال واحد في الدورة التالية", async () => {
  const t = await setup({ overrides: { burstNotifyThreshold: 1 } });
  const guids = [G1, G2];
  await addAndArchive(t, guids, 1600);
  for (const g of guids) t.ameen.edit(g, { total: 220 });
  t.advance(300);
  t.edgeFake.state.conflict = ["in_progress"];
  const sentBefore = t.edgeFake.state.sent.length;
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 1);
  assert.equal(t.edgeFake.state.sent.length, sentBefore, "لم يُرسل شيء: الحجز قائم من محاولة متزامنة");
  for (const g of guids) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "uploaded", "لم تُعلَّم notified");
    assert.equal(v2.failed, false, "لا فشل: انتظار بلا استهلاك محاولة");
    assert.ok(v2.nextAttemptAt > Date.parse("2026-10-24T12:05:00Z"));
  }
  t.advance(t.cfg.notifyWaitSeconds + 5);
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 2, "محاولة ثانية في الدورة التالية");
  const batch = t.edgeFake.state.sent.at(-1);
  assert.equal(batch.batch, true);
  for (const g of guids) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified");
    assert.equal(v2.telegram.messageId, batch.messageId);
  }
  assert.equal(t.edgeFake.state.sent.length, sentBefore + 1, "رسالة ملخص واحدة فقط رغم محاولتين");
});

// توليد guids صالحة فريدة بالعدد المطلوب لاختبارات المقياس (1/10/74/100) بلا تكرار BG المحدودة (6 فقط).
function manyGuids(n, seed = 1) {
  const guids = [];
  for (let i = 0; i < n; i++) {
    const v = seed + i;
    const a = v.toString(16).padStart(8, "0").slice(-8);
    const b = (v + 1).toString(16).padStart(4, "0").slice(-4);
    const c = (v + 2).toString(16).padStart(3, "0").slice(-3);
    const d = (v + 3).toString(16).padStart(3, "0").slice(-3);
    const e = (v + 4).toString(16).padStart(12, "0").slice(-12);
    guids.push(`${a}-${b}-4${c}-8${d}-${e}`);
  }
  return guids;
}

// مقياس حادثة 2026-11-09: بالضبط 1/10/74 (الحجم الحقيقي)/100 فاتورة معدَّلة في الدورة نفسها.
// 1-5 (≤ cfg.burstNotifyThreshold الافتراضي) إشعار فردي مستقل؛ 10/74/100 (> الحدّ) رسالة ملخص
// واحدة، وتبقى تحت حدّ تيليغرام 4096 محرفاً بلا أي تقسيم (أرقام فواتير حقيقية قصيرة).
for (const n of [1, 10, 74, 100]) {
  test(`مقياس حادثة 2026-11-09: بالضبط ${n} فاتورة معدَّلة في الدورة نفسها ⇒ ${n <= 5 ? "إشعار فردي" : "رسالة ملخص واحدة بلا تقسيم"}`, async () => {
    const t = await setup();
    const guids = manyGuids(n, 9000 + n * 1000);
    await addAndArchive(t, guids, 1700 + n);
    const sentBefore = t.edgeFake.state.sent.length;
    const notifyCallsBefore = t.edgeFake.state.notifyCalls;
    const batchCallsBefore = t.edgeFake.state.notifyBatchCalls || 0;
    for (const g of guids) t.ameen.edit(g, { total: 150 + n });
    t.advance(300);
    await t.cycle();
    const sent = t.edgeFake.state.sent.slice(sentBefore);
    if (n <= 5) {
      assert.equal(t.edgeFake.state.notifyBatchCalls || 0, batchCallsBefore, "ضمن الحدّ: بلا تجميع");
      assert.equal(t.edgeFake.state.notifyCalls - notifyCallsBefore, n, `${n} محاولة إشعار فردية`);
      assert.equal(sent.length, n);
      assert.ok(sent.every((s) => !s.batch));
      if (n === 1) assert.match(sent[0].caption || sent[0].text || "", /معدّلة/, "وصف «فاتورة معدّلة» في الإشعار الفردي");
    } else {
      assert.equal(t.edgeFake.state.notifyBatchCalls, batchCallsBefore + 1, "دفعة واحدة فقط بدل محاولة لكل فاتورة");
      assert.equal(t.edgeFake.state.notifyCalls, notifyCallsBefore, "لا إشعار فردي لهذه الدورة");
      const batch = sent.find((s) => s.batch);
      assert.ok(batch, "رسالة ملخص واحدة");
      assert.ok(batch.text.length < 4096, `${n} فاتورة: الرسالة تحت حدّ تيليغرام بلا تقسيم (${batch.text.length} محرف)`);
      assert.match(batch.text, new RegExp(String(n)));
      for (let i = 0; i < guids.length; i++) assert.ok(batch.text.includes(String(1700 + n + i)), `رقم ${1700 + n + i} في الملخص`);
    }
    for (const g of guids) {
      const v2 = t.store.latestVersion("wholesale_invoice", g);
      assert.equal(v2.version, 2);
      assert.equal(v2.status, "notified", `${g} لم تُعلَّم notified`);
    }
  });
}


// ─── حادثة 2026-11-09 — إصلاح Codex P1 (`batch_too_large`, PR #437): تقسيم BATCH_MAX_ITEMS=200 ───
// دالة Edge الحقيقية (document-archive-notify/index.ts) ترفض أي /notify-batch يتجاوز 200 عنصراً
// بخطأ batch_too_large كاملاً؛ الآن العميل (notifyBatchStage) يقسّم تلقائياً أي دفعة أكبر إلى
// عدة طلبات متتالية ≤200 عنصر، فتنجح العملية بالكامل مهما كان العدد دون فقدان أي إشعار.
for (const [n, expectedChunks] of [[199, 1], [200, 1], [201, 2], [400, 2], [401, 3], [1000, 5]]) {
  test(`تقسيم BATCH_MAX_ITEMS=200 (Codex P1): ${n} فاتورة معدَّلة معاً ⇒ ${expectedChunks} طلب/طلبات /notify-batch، صفر فقدان`, async () => {
    const t = await setup();
    const guids = manyGuids(n, 30000 + n * 10);
    await addAndArchive(t, guids, 1900 + n);
    const notifyCallsBefore = t.edgeFake.state.notifyCalls;
    const batchCallsBefore = t.edgeFake.state.notifyBatchCalls || 0;
    const sentBefore = t.edgeFake.state.sent.length;
    for (const g of guids) t.ameen.edit(g, { total: 300 + n });
    t.advance(300);
    await t.cycle();
    assert.equal((t.edgeFake.state.notifyBatchCalls || 0) - batchCallsBefore, expectedChunks, `${n} عنصر ⇒ ${expectedChunks} طلب /notify-batch`);
    assert.equal(t.edgeFake.state.notifyCalls, notifyCallsBefore, "لا إشعار فردي لهذه الدورة");
    const batches = t.edgeFake.state.sent.slice(sentBefore).filter((s) => s.batch);
    assert.equal(batches.length, expectedChunks, "عدد رسائل الدفعات = عدد الدفعات");
    for (let i = 0; i < expectedChunks; i++) {
      const expectedCount = i < expectedChunks - 1 ? 200 : n - 200 * (expectedChunks - 1);
      assert.match(batches[i].text, new RegExp(`— ${expectedCount} `), `الدفعة ${i + 1}: ${expectedCount} عنصر`);
    }
    for (const g of guids) {
      const v2 = t.store.latestVersion("wholesale_invoice", g);
      assert.equal(v2.version, 2);
      assert.equal(v2.status, "notified", `${g} لم تُعلَّم notified — فقدان إشعار`);
      assert.ok(v2.telegram && Number.isFinite(v2.telegram.messageId), `${g} بلا رقم رسالة`);
    }
  });
}

test("فشل شبكة أثناء إرسال دفعة وسطى لا يمسّ الدفعات الناجحة قبلها وبعدها، وتُعاد محاولة الفاشلة فقط لاحقاً دون تكرار", async () => {
  const t = await setup();
  const n = 401; // 200 + 200 + 1: ثلاث دفعات
  const guids = manyGuids(n, 40000);
  await addAndArchive(t, guids, 2100);
  for (const g of guids) t.ameen.edit(g, { total: 500 });
  t.advance(300);
  t.edgeFake.state.rejectBatchCall = (t.edgeFake.state.notifyBatchCalls || 0) + 2; // الدفعة الوسطى (الثانية من ثلاث)
  const sentBefore = t.edgeFake.state.sent.length;
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 3, "ثلاث محاولات /notify-batch رغم فشل الوسطى (502 عابر لا عطل عام)");
  const batches = t.edgeFake.state.sent.slice(sentBefore).filter((s) => s.batch);
  assert.equal(batches.length, 2, "دفعتان نجحتا فقط (الأولى والأخيرة)؛ الوسطى فشلت ولم تُرسل");
  const chunk1 = guids.slice(0, 200);
  const chunk2 = guids.slice(200, 400);
  const chunk3 = guids.slice(400, 401);
  for (const g of chunk1) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified", "الدفعة الأولى (ناجحة) لم تتأثر بفشل الوسطى");
  }
  for (const g of chunk3) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified", "الدفعة الأخيرة (ناجحة) لم تتأثر بفشل الوسطى");
  }
  for (const g of chunk2) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "uploaded", "الدفعة الوسطى الفاشلة لم تُعلَّم notified");
    assert.equal(v2.failed, false, "لم تستهلك كل محاولاتها بعد: ستُعاد المحاولة لاحقاً");
    assert.equal(v2.attempts, 1, "محاولة واحدة فقط استُهلكت للدفعة الفاشلة");
  }
  const msgIds = new Set(batches.map((b) => b.messageId));
  assert.equal(msgIds.size, 2, "رقما رسالة مختلفان للدفعتين الناجحتين، بلا تكرار");

  // الدورة التالية: إعادة محاولة الدفعة الفاشلة فقط، دون إعادة إرسال أو تكرار للدفعتين الناجحتين
  t.edgeFake.state.rejectBatchCall = null;
  t.advance(3600);
  const sentBefore2 = t.edgeFake.state.sent.length;
  const batchCallsBefore2 = t.edgeFake.state.notifyBatchCalls;
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls - batchCallsBefore2, 1, "محاولة واحدة فقط: الدفعة الفاشلة وحدها");
  const retried = t.edgeFake.state.sent.slice(sentBefore2).filter((s) => s.batch);
  assert.equal(retried.length, 1, "رسالة دفعة واحدة فقط لإعادة المحاولة");
  for (const g of chunk2) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified", "الدفعة الفاشلة أُرسلت بنجاح في إعادة المحاولة");
  }
  assert.equal(t.edgeFake.state.sent.filter((s) => s.batch).length, 3, "ثلاث رسائل دفعة إجمالاً عبر الدورتين: لا تكرار لأي دفعة");
});

test("تشغيل متزامن (محاكاة عامل آخر يحجز دفعة بالتوازي) مع تقسيم 200: لا ازدواج إرسال لنفس الدفعة، والدفعات الأخرى تنجح بلا تأثر", async () => {
  const t = await setup();
  const n = 401; // 200 + 200 + 1
  const guids = manyGuids(n, 50000);
  await addAndArchive(t, guids, 2600);
  for (const g of guids) t.ameen.edit(g, { total: 600 });
  t.advance(300);
  t.edgeFake.state.conflict = ["in_progress"]; // الدفعة الأولى: حجز قائم من تشغيل متزامن آخر
  const sentBefore = t.edgeFake.state.sent.length;
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls, 3, "ثلاث محاولات /notify-batch رغم تعارض الحجز على الأولى");
  const batches = t.edgeFake.state.sent.slice(sentBefore).filter((s) => s.batch);
  assert.equal(batches.length, 2, "دفعتان فقط أُرسلتا فعلياً (الثانية والثالثة)؛ الأولى محجوزة من تشغيل آخر فلم تُرسل هنا");
  const chunk1 = guids.slice(0, 200);
  const chunk2 = guids.slice(200, 400);
  const chunk3 = guids.slice(400, 401);
  for (const g of chunk1) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "uploaded", "الدفعة الأولى: انتظار فقط، لا إرسال مزدوج لها من هذا التشغيل");
    assert.equal(v2.failed, false, "تعارض in_progress لا يستهلك محاولة");
  }
  for (const g of [...chunk2, ...chunk3]) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified", "الدفعتان غير المتعارضتين نجحتا بلا تأثر بتعارض الأولى");
  }
  const msgIds = new Set(batches.map((b) => b.messageId));
  assert.equal(msgIds.size, 2, "رقما رسالة مختلفان، بلا تكرار لنفس الرسالة بين الدفعتين");

  // الدورة التالية: الحجز المتزامن انتهى ⇒ الدفعة الأولى (فقط) تُرسل مرة واحدة، دون إعادة إرسال الدفعتين الأخريين
  t.advance(t.cfg.notifyWaitSeconds + 5);
  const sentBefore2 = t.edgeFake.state.sent.length;
  const batchCallsBefore2 = t.edgeFake.state.notifyBatchCalls;
  await t.cycle();
  assert.equal(t.edgeFake.state.notifyBatchCalls - batchCallsBefore2, 1, "محاولة واحدة فقط: الدفعة التي كانت محجوزة");
  const retried = t.edgeFake.state.sent.slice(sentBefore2).filter((s) => s.batch);
  assert.equal(retried.length, 1);
  for (const g of chunk1) {
    const v2 = t.store.latestVersion("wholesale_invoice", g);
    assert.equal(v2.status, "notified", "الدفعة الأولى أُرسلت بنجاح بعد انتهاء التعارض");
  }
  assert.equal(t.edgeFake.state.sent.filter((s) => s.batch).length, 3, "ثلاث رسائل دفعة إجمالاً فقط عبر الدورتين: لا ازدواج لأي دفعة");
});
