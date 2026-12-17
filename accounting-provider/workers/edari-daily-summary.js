"use strict";
// الملخص اليومي من لقطة إداري واحدة (قراءة فقط) — يكتب JSON يرسمه tools/daily-summary/DailySummary.ps1.
//
//   node accounting-provider/workers/edari-daily-summary.js --snapshot <مجلد لقطة full> --date YYYY-MM-DD --out <ملف JSON>
//
// لا شبكة ولا كتابة إلا ملف الناتج. اللقطة أقدم من حد edari-shadow-sync تُرفض (لا تقرير من بيانات قديمة).

const fs = require("fs");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { buildDailySummary } = require("../lib/edari-daily-summary");
const MAPPING = require("../config/edari-odbc.mapping.json");

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["snapshot", "date", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  return out;
}

async function main(argv) {
  const a = args(argv);
  const { manifest, runQuery } = loadSnapshot(a.snapshot);
  const adapter = createEdariOdbcAdapter({ runQuery, mapping: MAPPING });
  const res = await buildDailySummary({ adapter, runQuery, mapping: MAPPING, date: a.date });
  res.snapshot = { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile };
  fs.writeFileSync(a.out, JSON.stringify(res, null, 2), "utf8");
  process.stdout.write(JSON.stringify({ ok: true, date: res.date, check: res.check }) + "\n");
}

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-daily-summary: ${err.message}\n`); process.exit(1); });

module.exports = { main };
