#!/usr/bin/env node
"use strict";
// عامل مراقب إعدادات الإداري (يشغّله tools/edari-read/run-edari-settings-guard.ps1). قراءة فقط:
// لا اتصال بأي قاعدة هنا؛ يقرأ ملف JSON كتبه السكربت من الإداري ويكتب النتيجة UTF-8 إلى --out
// (لا إلى stdout: PowerShell 5.1 يقرأ مخرجات node بترميز OEM فتتشوّه العربية).
//   node edari-settings-guard.js --input <rows.json> --out <result.json> [--config <guard.json>]
//   node edari-settings-guard.js --read-failure "<reason>" --out <result.json>
const fs = require("fs");
const { evaluateEdariSettings, readFailureAlert } = require("../lib/edari-settings-guard.js");
const { activeMappingFile } = require("../lib/fiscal-year");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function main() {
  const out = arg("--out");
  if (!out) throw new Error("--out is required");
  let result;
  if (process.argv.includes("--read-failure")) {
    const a = readFailureAlert(arg("--read-failure"));
    result = { ok: false, checkedAt: new Date().toISOString(), status: null, alerts: [a] };
  } else {
    const input = JSON.parse(fs.readFileSync(arg("--input"), "utf8").replace(/^﻿/, ""));
    const cfgPath = arg("--config");
    const cfg = cfgPath && fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^﻿/, "")) : undefined;
    // رمز الليرة وسعرها الأساسي وحدوده تخص شركة السنة (2027 بالليرة الجديدة)؛ ملف الجهاز يعلوها.
    const year = JSON.parse(fs.readFileSync(activeMappingFile(), "utf8")).settingsGuard;
    result = evaluateEdariSettings(input, { ...year, ...cfg });
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 1), "utf8");
  console.log(`settings-guard ok=${result.ok} alerts=${result.alerts.length}`);
}

try {
  main();
} catch (e) {
  console.error(`settings-guard error: ${e && e.message}`);
  process.exit(1);
}
