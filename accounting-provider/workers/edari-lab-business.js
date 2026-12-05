"use strict";
// مختبر المشغّلات (tools/edari-lab): يحوّل لقطة إداري واحدة إلى «النتائج التجارية» التي يبني عليها النظام
// (المواد، الأسعار، المخزون، الأرصدة، الأطراف، دفتر الأستاذ، الفواتير، المقبوضات، حركة الصناديق، ربح اليوم)
// عبر المحوّل نفسه الذي يستعمله الإنتاج (adapters/edari-odbc/adapter.js)، بلا أي منطق جديد.
//
// الغاية: لقطتان من النسخة المعزولة نفسها، واحدة بمشغّل Devart ODBC وأخرى بمزوّد NexusDB ADO.NET، تعطيان
// النتيجة التجارية نفسها حرفياً — لا الصفوف الخام وحدها. المقارنة في tools/edari-lab/compare-results.mjs.
//
// ملفات فقط: لا شبكة، لا Supabase، لا تيليغرام، لا طباعة، ولا اتصال بأي قاعدة. يقرأ مجلد لقطة ويكتب JSON.
//
//   node accounting-provider/workers/edari-lab-business.js --snapshot <مجلد لقطة> --date YYYY-MM-DD --out <ملف JSON>
//     [--now <ISO>] [--ameen-stock f --ameen-balances f --identity f]   (الثلاثة معاً: تمرير المنتِج أيضاً)

const fs = require("fs");
const path = require("path");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");

const MAPPING = require("../config/edari-odbc.mapping.json");
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["snapshot", "date", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!DAY.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  const prod = ["ameen-stock", "ameen-balances", "identity"].filter((k) => out[k]);
  if (prod.length !== 0 && prod.length !== 3) throw new Error("--ameen-stock, --ameen-balances and --identity go together");
  return out;
}

// كل دالة تُنفَّذ منفردة: فشلها نتيجة تُقارَن أيضاً (الرمز والرسالة)، لا استثناء يُسقط البقية.
async function capture(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, code: err.code || "ERROR", message: String(err.message || err) };
  }
}

async function businessView({ snapshotDir, date, mapping = MAPPING, producerInputs = null, now = null } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, "manifest.json"), "utf8").replace(/^﻿/, ""));
  const finished = Date.parse(manifest.finishedAt || "");
  // حداثة اللقطة ليست موضوع المختبر: تُحمَّل بوقت انتهائها هي.
  const { raw, runQuery } = loadSnapshot(snapshotDir, { now: Number.isFinite(finished) ? finished : Date.now() });
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const getters = {
    items: () => adapter.getItems(),
    prices: () => adapter.getPrices(),
    stock: () => adapter.getStock(),
    balances: () => adapter.getBalances(),
    parties: () => adapter.getParties(),
    ledger: () => adapter.getLedger(),
    invoices: () => adapter.getInvoicesChangedSince(null),
    receipts: () => adapter.getReceiptsChangedSince(null),
    cashMovement: () => adapter.getCashMovement(date),
    dailyProfit: () => adapter.getDailyProfit(date),
  };
  const business = {};
  for (const [name, fn] of Object.entries(getters)) business[name] = await capture(fn);

  let producer = null;
  if (producerInputs) {
    // المنتِج نفسه (حمولات الموقع) بالمدخلات نفسها للطرفين و«الآن» نفسه، فلا يختلف إلا ما يأتي من اللقطة.
    const { produceReports } = require("./edari-report-producer");
    const { readItems } = require("./edari-identity-proposal");
    const identity = JSON.parse(fs.readFileSync(producerInputs.identity, "utf8").replace(/^﻿/, ""));
    const res = await capture(() => produceReports({
      snapshotDir,
      ameenStock: readItems(producerInputs.ameenStock),
      ameenBalances: readItems(producerInputs.ameenBalances),
      identityRows: Array.isArray(identity) ? identity : identity.rows || [],
      date,
      now: now != null ? now : finished,
    }));
    if (res.ok) {
      const { stock, balances, invoices, movement, profit } = res.value;
      producer = { ok: true, value: { stock, balances, invoices, movement, profit } };
    } else producer = res;
  }

  return {
    schema: "ozk.edari-lab-business.v1",
    date,
    snapshot: { profile: manifest.profile || null, queries: Object.keys(raw).sort() },
    business,
    producer,
  };
}

async function main(argv) {
  const a = args(argv);
  const now = a.now ? Date.parse(a.now) : null;
  if (a.now && !Number.isFinite(now)) throw new Error("--now must be an ISO time");
  const view = await businessView({
    snapshotDir: a.snapshot,
    date: a.date,
    now,
    producerInputs: a.identity ? { ameenStock: a["ameen-stock"], ameenBalances: a["ameen-balances"], identity: a.identity } : null,
  });
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify(view, null, 2), "utf8");
  const brief = Object.fromEntries(Object.entries(view.business).map(([k, v]) => [k, v.ok ? "ok" : v.code]));
  process.stdout.write(JSON.stringify({ out: a.out, business: brief, producer: view.producer ? view.producer.ok : null }) + "\n");
}

module.exports = { businessView };

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-lab-business: ${err.message}\n`); process.exit(1); });
