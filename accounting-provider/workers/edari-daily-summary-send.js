"use strict";
// إرسال «الملخص اليومي» PDF إلى محادثة المالك على تيليغرام (طلب المالك 2026-12-17).
//
//   node accounting-provider/workers/edari-daily-summary-send.js --pdf <ملف> --date YYYY-MM-DD --summary-file <نص> [--edge-url <url>]
//
// عبر دالة document-archive-notify/report-pdf وحدها: الدالة تحمل توكن البوت وتختار محادثة المالك واسم الملف
// «الملخص اليومي - التاريخ.pdf»، وتحجز (نوع التقرير، التاريخ) ذرياً فلا يصل تقرير اليوم نفسه مرتين.
// السر: notify.secret (DPAPI LocalMachine) الذي يستعمله عامل الأرشفة، لا يُطبع ولا يُسجَّل.
//
// إعادة المحاولة هنا للأعطال الآمنة وحدها (انقطاع قبل الوصول، 429/5xx، حجز قائم). نتيجة مجهولة (ربما وصل)
// لا تُعاد آلياً أبداً. لا طابعة في أي مسار.
//
// السطر الأخير في stdout JSON: {status: sent|duplicate|unknown|failed|rejected, messageId?, code?}
// رمز الخروج: 0 sent/duplicate، 2 failed (يُعاد لاحقاً)، 3 unknown (لا إعادة)، 4 rejected/auth (خلل إعداد).

const fs = require("fs");
const os = require("os");
const path = require("path");
const DA = path.join(__dirname, "..", "..", "tools", "drive-invoice-archive", "lib");
const { createEdge, EdgeError } = require(path.join(DA, "edge"));
const { redact } = require(path.join(DA, "redact"));

const DEFAULT_EDGE_URL = "https://dyxbirfpxeocqffnfdeb.supabase.co/functions/v1/document-archive-notify";
const MAX_ATTEMPTS = 3;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k) || i + 1 >= argv.length) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["pdf", "date", "summary-file"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// edge وwait قابلان للحقن في الاختبار.
async function sendWithRetry({ edge, pdf, date, summary, wait = sleep, delaysMs = [30000, 90000] }) {
  let last = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const r = await edge.reportPdf({ reportType: "daily_summary", reportDate: date, summary }, pdf);
      return { status: r.duplicate ? "duplicate" : "sent", messageId: r.messageId, attempts: attempt };
    } catch (err) {
      const code = err instanceof EdgeError ? err.code : "ERROR";
      last = { code, detail: redact(String(err && err.message || err)).slice(0, 120) };
      if (code === "DELIVERY_UNKNOWN") return { status: "unknown", ...last, attempts: attempt };
      if (code === "AUTH" || code === "REJECTED") return { status: "rejected", ...last, attempts: attempt };
      if (attempt < MAX_ATTEMPTS) await wait(code === "IN_PROGRESS" ? 60000 : delaysMs[attempt - 1] || 90000);
    }
  }
  return { status: "failed", ...last, attempts: MAX_ATTEMPTS };
}

const EXIT = { sent: 0, duplicate: 0, failed: 2, unknown: 3, rejected: 4 };

async function main(argv) {
  const a = parseArgs(argv);
  const pdf = fs.readFileSync(a.pdf);
  const summary = fs.readFileSync(a["summary-file"], "utf8");
  const { readSecret } = require(path.join(DA, "secrets"));
  const { BASE_DIR } = require(path.join(DA, "config"));
  const secret = readSecret("notify", BASE_DIR);
  if (!secret) {
    process.stdout.write(JSON.stringify({ status: "rejected", code: "AUTH", detail: "notify secret missing" }) + "\n");
    return EXIT.rejected;
  }
  const edge = createEdge({ url: a["edge-url"] || DEFAULT_EDGE_URL, secret, host: os.hostname() });
  const res = await sendWithRetry({ edge, pdf, date: a.date, summary });
  process.stdout.write(JSON.stringify(res) + "\n");
  return EXIT[res.status];
}

if (require.main === module) {
  // process.exitCode لا process.exit(): الخروج القسري ومقابس fetch مفتوحة يُسقط Node على Windows بتأكيد libuv
  // (UV_HANDLE_CLOSING، رمز 0xC0000409) بعد طباعة النتيجة، فيضيع رمز الخروج (ثبت على OZK2026 في 2026-12-17).
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
    process.stdout.write(JSON.stringify({ status: "failed", code: "ERROR", detail: redact(String(err && err.message || err)).slice(0, 120) }) + "\n");
    process.exitCode = EXIT.failed;
  });
}

module.exports = { sendWithRetry, parseArgs, EXIT, DEFAULT_EDGE_URL };
