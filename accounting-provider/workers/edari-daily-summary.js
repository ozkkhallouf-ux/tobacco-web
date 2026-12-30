"use strict";
// الملخص اليومي من لقطة إداري واحدة (قراءة فقط) — يكتب JSON يرسمه tools/daily-summary/DailySummary.ps1.
//
//   node accounting-provider/workers/edari-daily-summary.js --snapshot <مجلد لقطة full> --date YYYY-MM-DD --out <ملف JSON>
//   node accounting-provider/workers/edari-daily-summary.js --font-css <ملف CSS>
//
// --font-css: الخط الرسمي Cairo مضمّناً base64 (@font-face) من ملفات المستودع، بالأوزان والنطاقات من المصدر
// الوحيد src/ozk-font.js (يُشغَّل في vm معزول كما في الطباعة التلقائية)، ومعه --ozk-font وارتفاع السطر.
// فشل قراءة أي ملف ⇒ خطأ (لا تقرير بخط احتياطي، قرار المالك 2026-12-17).
//
// لا شبكة ولا كتابة إلا ملف الناتج. اللقطة أقدم من حد edari-shadow-sync تُرفض (لا تقرير من بيانات قديمة).

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { buildDailySummary } = require("../lib/edari-daily-summary");
const MAPPING = require(activeMappingFile());

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function officialFontCss() {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, "src", "ozk-font.js"), "utf8"), sandbox, { timeout: 1000 });
  const font = sandbox.OZK_FONT;
  if (!font || font.FAMILY !== "Cairo") throw new Error("official font source unreadable");
  const faces = font.WEIGHTS.flatMap((weight) => Object.keys(font.RANGES).map((subset) => {
    const data = fs.readFileSync(path.join(REPO_ROOT, ...font.FILE(subset, weight).split("/"))).toString("base64");
    return `@font-face{font-family:"${font.FAMILY}";font-style:normal;font-weight:${weight};`
      + `src:url(data:font/woff2;base64,${data}) format("woff2");unicode-range:${font.RANGES[subset]}}`;
  }));
  return `${faces.join("")}:root{--ozk-font:${font.STACK};--ozk-doc-line-height:${font.DOC_LINE_HEIGHT}}`;
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  if (out["font-css"]) return out;
  for (const need of ["snapshot", "date", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  return out;
}

async function main(argv) {
  const a = args(argv);
  if (a["font-css"]) {
    fs.writeFileSync(a["font-css"], officialFontCss(), "utf8");
    process.stdout.write(JSON.stringify({ ok: true, fontCss: true }) + "\n");
    return;
  }
  const { manifest, runQuery } = loadSnapshot(a.snapshot);
  const adapter = createEdariOdbcAdapter({ runQuery, mapping: MAPPING });
  const res = await buildDailySummary({ adapter, runQuery, mapping: MAPPING, date: a.date });
  res.snapshot = { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile };
  fs.writeFileSync(a.out, JSON.stringify(res, null, 2), "utf8");
  process.stdout.write(JSON.stringify({ ok: true, date: res.date, check: res.check }) + "\n");
}

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-daily-summary: ${err.message}\n`); process.exit(1); });

module.exports = { main, officialFontCss };
