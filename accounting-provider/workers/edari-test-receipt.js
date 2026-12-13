"use strict";
// إيصال اختبار 80mm لقياس مسار الإرسال والطباعة وحده (م3 وما بعد الدفتر)، بلا أي فاتورة حقيقية.
//
// ما يفعله: يبني نموذج إيصال ثابتاً عليه عبارة «فاتورة اختبار» بالدالة نفسها التي تبني إيصال الإداري
// (receipt-model.js)، ويمرّره في قناة الإرسال نفسها (createRemoteReceiptDispatch ← cashier-reprint.ps1
// -Mode SendReceipt ← OZKUSER ← عامل الطباعة ← spooler_completed)، ويسجّل زمن كل مرة.
// ما لا يفعله أبداً (والاختبار يثبت ذلك): لا اتصال بالإداري ولا بالأمين، لا لقطة، لا دفتر المُصدِرات ولا Supabase،
// لا سجل الطباعة print-log.json، ولا أي كتابة محاسبية. الأثر الوحيد: ملف الإيصال المؤقت وتقرير الاختبار هنا،
// وسجل الطلبات المحلي لأداة الكاشير على جهاز الطابعة (كأي إيصال).
// لا يقيس الكشف ولا اللقطة ولا الدفتر؛ زمنه من بدء الإرسال حتى تأكيد الطابور فقط.
//
//   node accounting-provider/workers/edari-test-receipt.js --config <worker config.json> --confirm-physical-test
//        [--count 1..11] [--gap-seconds 30..] [--state-dir <dir>] [--stream]
//   --stream: يمرّر الإيصالات في قناة ssh مقيمة واحدة (م2) داخل هذه العملية فقط، بلا أي تغيير في إعداد الإنتاج ولا عامل مقيم؛
//   الإيصال الأول يدفع فتح القناة والتالي يقيس القناة الدافئة (لذلك --count 2 على الأقل للمقارنة). إن لم يُرسَل إيصال
//   عبر القناة (رجع للمسار الفردي) يتوقف الاختبار فوراً لأن القياس لم يعد يخص م2.
//   يرفض: بلا --confirm-physical-test، أو علم print-enabled.flag موجود (الطباعة الحقيقية مفتوحة)،
//   أو الإعداد ليس dispatch=remote. أي فشل أو عدم تأكيد ⇒ يتوقف فوراً بلا إعادة.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { toReceiptModel } = require("../lib/receipt-model");
const { createRemoteReceiptDispatch } = require("./edari-autoprint");
const { createReceiptStream } = require("./receipt-stream-client");

const FLAG_NAME = "print-enabled.flag";
const MAX_COUNT = 11;
const MIN_GAP_SECONDS = 30;
const BASE_NUMBER = 9000000; // رقم ظاهر الاختبار: لا يقع في تسلسل الإداري الحقيقي (آلاف قليلة)
const TEST_LABEL = "فاتورة اختبار";

class TestReceiptRefusal extends Error {
  constructor(code, message) { super(message); this.name = "TestReceiptRefusal"; this.code = code; }
}

// نموذج الإيصال: نفس الدالة والحقول، بسطر واحد وبلا رصيد، والعبارة في اسم المادة والزبون والبيان.
function buildTestReceipt(n, { now = new Date() } = {}) {
  const number = BASE_NUMBER + n;
  const createdAt = now.toISOString().replace(/\.\d+Z$/, "+00:00");
  const canonical = {
    schema: "ozk.canonical-invoice.v1", kind: "sale", number, createdAt,
    partyName: TEST_LABEL, currency: "SYP", total: 1000, discount: 0, extra: 0, paid: 0,
    lines: [{ itemId: "test", unit: "", unitFactor: 1, qty: 1, price: 1000, discount: 0, extra: 0 }],
  };
  const model = toReceiptModel(canonical, { itemName: () => `${TEST_LABEL} - لا قيمة محاسبية`, partyName: TEST_LABEL, balance: null });
  model.Description = `${TEST_LABEL} (قياس الأداء فقط - ليست فاتورة)`;
  return model;
}

function stats(values) {
  const v = values.filter((x) => Number.isFinite(x));
  if (!v.length) return null;
  const sum = v.reduce((a, b) => a + b, 0);
  return { min: Math.min(...v), avg: Math.round(sum / v.length), max: Math.max(...v), n: v.length };
}

// يجمع مراحل كل مرة (renderMs، serveWaitMs، watchMs، sshRoundTripMs، totalMs…) في min/avg/max.
function summarize(runs) {
  const ok = runs.filter((r) => r.ok);
  const keys = new Set();
  for (const r of ok) for (const k of Object.keys(r.timing || {})) if (typeof r.timing[k] === "number") keys.add(k);
  const stages = {};
  for (const k of [...keys].sort()) stages[k] = stats(ok.map((r) => r.timing[k]));
  // الأول (يدفع فتح القناة إن كانت م2) مقابل الباقي (القناة الدافئة): للمقارنة العادلة.
  return {
    sent: runs.length, printed: ok.length, totalMs: stats(ok.map((r) => r.totalMs)), stages,
    first: ok.length ? ok[0].totalMs : null, rest: stats(ok.slice(1).map((r) => r.totalMs)),
    viaStream: ok.filter((r) => r.viaStream).length,
  };
}

// الدورة: واحدة تلو الأخرى؛ فاصل لا يقل عن gapSeconds بعد تأكيد السابقة؛ أول فشل أو عدم تأكيد يوقف كل شيء.
async function runTest({ count, gapSeconds, dispatch, runId, requireStream = false, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), outDir, log = () => {} }) {
  const runs = [];
  let stopped = null;
  fs.mkdirSync(outDir, { recursive: true });
  for (let i = 1; i <= count; i++) {
    if (i > 1) await sleep(gapSeconds * 1000);
    const model = buildTestReceipt(i, { now: new Date(now()) });
    const artifact = path.join(outDir, `test-receipt-${runId}-${i}.json`);
    fs.writeFileSync(artifact, JSON.stringify(model), "utf8");
    const t0 = now();
    const entry = { n: i, invoiceNumber: model.InvoiceNumber, startedAt: new Date(t0).toISOString() };
    try {
      const job = await dispatch(artifact, { key: `edari-test-receipt|${runId}|${i}`, attempt: 1 });
      entry.ok = true;
      entry.totalMs = now() - t0;
      entry.confirmation = job.confirmation || null;
      entry.requestId = job.requestId;
      entry.timing = job.timing || {};
      entry.viaStream = Boolean(entry.timing.viaStream);
    } catch (e) {
      entry.ok = false;
      entry.totalMs = now() - t0;
      entry.error = String((e && e.message) || e).slice(0, 300);
      entry.inDoubt = Boolean(e && e.inDoubt);
      entry.reason = (e && e.reason) || null;
      runs.push(entry);
      stopped = { at: i, reason: entry.reason || "error", inDoubt: entry.inDoubt };
      log(`STOP at ${i}: ${entry.error}`);
      break;
    } finally {
      try { fs.unlinkSync(artifact); } catch { /* مؤقت */ }
    }
    runs.push(entry);
    log(`printed ${i}/${count} in ${entry.totalMs} ms`);
    if (requireStream && !entry.viaStream) {
      stopped = { at: i, reason: "stream_not_used", inDoubt: false };
      log(`STOP at ${i}: the receipt did not go through the resident stream (single-path fallback); measurement is no longer M2`);
      break;
    }
  }
  return { runId, count, gapSeconds, stopped, runs, summary: summarize(runs) };
}

function parseArgs(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  return {
    config: arg("config"), stateDir: arg("state-dir"),
    count: arg("count") == null ? 1 : Number(arg("count")),
    gapSeconds: arg("gap-seconds") == null ? MIN_GAP_SECONDS : Number(arg("gap-seconds")),
    confirmed: argv.includes("--confirm-physical-test"),
    stream: argv.includes("--stream"),
  };
}

// الفحوص قبل أي إرسال. تُعيد الإعداد الصالح أو ترمي TestReceiptRefusal.
function preflight(opts, { exists = fs.existsSync, readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (!opts.confirmed) throw new TestReceiptRefusal("not_confirmed", "refused: --confirm-physical-test required (this prints real paper)");
  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > MAX_COUNT) throw new TestReceiptRefusal("bad_count", `refused: --count must be 1..${MAX_COUNT}`);
  if (!Number.isFinite(opts.gapSeconds) || opts.gapSeconds < MIN_GAP_SECONDS) throw new TestReceiptRefusal("bad_gap", `refused: --gap-seconds must be at least ${MIN_GAP_SECONDS}`);
  if (!opts.config) throw new TestReceiptRefusal("no_config", "refused: --config required");
  const cfg = JSON.parse(readFile(opts.config).replace(/^﻿/, ""));
  const stateDir = opts.stateDir || cfg.stateDir;
  if (!stateDir) throw new TestReceiptRefusal("no_state_dir", "refused: state dir unknown (--state-dir or config.stateDir)");
  if (exists(path.join(stateDir, FLAG_NAME))) throw new TestReceiptRefusal("real_print_open", "refused: print-enabled.flag exists; close the real autoprint window first");
  if (!cfg.receipt || cfg.receipt.dispatch !== "remote") throw new TestReceiptRefusal("not_remote", "refused: config.receipt.dispatch must be remote");
  return { cfg, stateDir };
}

// القناة المقيمة لهذه العملية: إعداد أداة الكاشير نفسه الذي يقرؤه العامل المقيم (جذر الكاشير)، بلا أي ملف جديد.
function streamFor(rcfg) {
  const root = rcfg.cashierRoot || path.join(process.env.ProgramData || "C:\\ProgramData", "OZK", "CashierReprint");
  return createReceiptStream(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8").replace(/^\uFEFF/, "")));
}

async function main(argv, { dispatchFactory = createRemoteReceiptDispatch, log = (m) => console.error(m) } = {}) {
  const opts = parseArgs(argv);
  const { cfg, stateDir } = preflight(opts);
  // الافتراضي: المسار الفردي (stream=false) فيقيس م3 وحدها. مع --stream: قناة مقيمة تعيش داخل هذه العملية فقط (م2).
  const dispatch = opts.stream
    ? dispatchFactory({ ...cfg.receipt, stream: true }, undefined, () => streamFor(cfg.receipt))
    : dispatchFactory({ ...cfg.receipt, stream: false });
  const runId = `${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${crypto.randomBytes(3).toString("hex")}`;
  const outDir = path.join(stateDir, "test-receipts");
  let report;
  try {
    report = await runTest({ count: opts.count, gapSeconds: opts.gapSeconds, dispatch, runId, outDir, log, requireStream: opts.stream });
  } finally {
    if (typeof dispatch.close === "function") { try { dispatch.close(); } catch { /* إغلاق القناة فقط */ } }
  }
  report.mode = opts.stream ? "m2-stream" : "m3-single";
  const file = path.join(outDir, `run-${runId}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 1), "utf8");
  report.reportFile = file;
  return report;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => {
    console.log(JSON.stringify({ reportFile: r.reportFile, stopped: r.stopped, summary: r.summary }, null, 1));
    process.exit(r.stopped ? 1 : 0);
  }).catch((e) => {
    console.error(String((e && e.message) || e));
    process.exit(e instanceof TestReceiptRefusal ? 2 : 1);
  });
}

module.exports = { buildTestReceipt, runTest, summarize, preflight, parseArgs, main, TestReceiptRefusal, MAX_COUNT, MIN_GAP_SECONDS, BASE_NUMBER, TEST_LABEL };
