"use strict";
// مطابقة يومية للحركات الجديدة بين الأمين والإداري قبل التحويل — ملفات فقط، لا قاعدة ولا شبكة.
//
//   node accounting-provider/workers/movement-reconcile.js --input <reconcile-input.json> --out <مجلد> [--epsilon 0.01]
//        [--freeze-at yyyy-mm-dd]   (الأمين مجمّد: المستندات والصناديق المؤرخة قبل هذا اليوم فقط؛ انظر beforeFreeze)
//
// reconcile-input.json = { ameenBills, edariBills, ameenCash, edariCash, ameenStock, edariStock } (انظر lib/movement-reconcile.js)
// يُبنى على الجهاز من قراءة SELECT للأمين ولقطة الإداري، بعد ترجمة المفاتيح بملف الهويات الموقّع.
// الناتج: movement-reconcile.json وsummary.json. رمز الخروج: 0 نظيف، 2 يوجد ما يحتاج تفسيراً، 1 خطأ إدخال.

const fs = require("fs");
const path = require("path");
const { reconcileMovements } = require("../lib/movement-reconcile");

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k) || i + 1 >= argv.length) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  return out;
}

function main(argv) {
  const a = args(argv);
  if (!a.input || !a.out) throw new Error("usage: --input <file> --out <dir> [--epsilon 0.01] [--freeze-at yyyy-mm-dd]");
  const input = JSON.parse(fs.readFileSync(a.input, "utf8").replace(/^﻿/, ""));
  const result = reconcileMovements(input, { epsilon: a.epsilon == null ? 0.01 : Number(a.epsilon), freezeAt: a["freeze-at"] || null });
  fs.mkdirSync(a.out, { recursive: true });
  fs.writeFileSync(path.join(a.out, "movement-reconcile.json"), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(a.out, "summary.json"), JSON.stringify({ clean: result.clean, problems: result.problems, counts: result.counts, meta: result.meta }, null, 2));
  process.stdout.write(`${result.clean ? "RECONCILE_CLEAN" : "RECONCILE_DIFF"} ${JSON.stringify(result.problems)}\n`);
  return result.clean ? 0 : 2;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`movement reconcile: ${e.message}\n`); process.exitCode = 1; }
}

module.exports = { main };
