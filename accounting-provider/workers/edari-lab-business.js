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
//     [--print-mapping <mapping.json> [--retail-syp-rate-file f] [--no-balance-parties f]]
//
// المزامنة (business.sync): خط أساس edari-sync-state.advance على اللقطة (بصمة كل فاتورة + cursor)، أي ما يكتشف
// به العامل الآلي الجديد والمعدّل والمحذوف. فرق بصمة واحد بين المزوّدين = فاتورة تُطبع/تُؤرشف مرتين أو لا تُطبع.
// الطباعة (print، اختياري): ملف تعيين طباعة مُثبت (المستودع يبقى print = null عمداً) ⇒ لكل فاتورة بيع: الفاتورة
// الموحّدة، ورقة A4 (بصمة sha256 للـHTML الناتج) وحقول إيصال 80mm، بالرسّام نفسه الذي يستعمله العامل الآلي
// (edari-print-preview.renderDocuments)، والمرفوض/المكتوم برموزه. لا طابعة ولا ملف HTML يُكتب: مقارنة فقط.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { EMPTY: EMPTY_SYNC, advance } = require("./edari-sync-state");

const MAPPING = require(activeMappingFile());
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
  if (!out["print-mapping"] && (out["retail-syp-rate-file"] || out["no-balance-parties"])) throw new Error("--retail-syp-rate-file and --no-balance-parties need --print-mapping");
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

// خط أساس المزامنة كما يبنيه العامل الآلي في أول دورة: «الآن» ثابت كي لا يختلف إلا ما يأتي من اللقطة.
function syncBaseline(raw) {
  const r = advance({ ...EMPTY_SYNC, fingerprints: {} }, raw, { now: "1970-01-01T00:00:00.000Z" });
  return { historical: r.historical, cursor: r.state.cursor, fingerprints: r.state.fingerprints };
}

// الطباعة من اللقطة نفسها (مرجعاً ولقطة معاً، كما في edari-print-preview دون --snap).
function printView(raw, { mapping, retailSypRateFile = null, noBalanceFile = null }) {
  const crypto = require("crypto");
  const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
  const { renderDocuments, readNoBalanceParties } = require("./edari-print-preview");
  const opts = retailSypRateFile ? { retailSypRateFallback: { source: "file", path: retailSypRateFile } } : {};
  const { printable, refused, suppressed } = buildCanonicalInvoices(raw, raw, mapping, opts);
  const noBalance = readNoBalanceParties(noBalanceFile);
  const names = new Map((raw.items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
  const itemName = (id) => names.get(id);
  const docs = printable.map((item) => {
    const d = renderDocuments(item, { itemName, noBalance });
    return {
      docId: item.canonical.docId,
      file: d.fileBase,
      canonical: item.canonical,
      sypRate: item.sypRate || null,
      a4Sha256: crypto.createHash("sha256").update(d.a4Html, "utf8").digest("hex"),
      receipt: d.receipt,
    };
  });
  const brief = (r) => ({ docId: r.docId, number: r.number, code: r.code || r.reason || "OTHER" });
  return { printable: docs.length, docs, refused: refused.map(brief), suppressed: suppressed.map(brief) };
}

async function businessView({ snapshotDir, date, mapping = MAPPING, producerInputs = null, printInputs = null, now = null } = {}) {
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
    sync: () => syncBaseline(raw),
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

  let print = null;
  if (printInputs) {
    const j = JSON.parse(fs.readFileSync(printInputs.mapping, "utf8").replace(/^\uFEFF/, ""));
    // ملف تعيين كامل (books + print) أو قسم الطباعة وحده فوق تعيين المستودع.
    const printMapping = j && j.books ? j : { ...mapping, print: (j && j.print) || j };
    print = await capture(() => printView(raw, { mapping: printMapping, retailSypRateFile: printInputs.retailSypRateFile, noBalanceFile: printInputs.noBalanceFile }));
  }

  return {
    schema: "ozk.edari-lab-business.v1",
    date,
    snapshot: { profile: manifest.profile || null, queries: Object.keys(raw).sort() },
    business,
    producer,
    print,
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
    printInputs: a["print-mapping"] ? { mapping: a["print-mapping"], retailSypRateFile: a["retail-syp-rate-file"] || null, noBalanceFile: a["no-balance-parties"] || null } : null,
  });
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify(view, null, 2), "utf8");
  const brief = Object.fromEntries(Object.entries(view.business).map(([k, v]) => [k, v.ok ? "ok" : v.code]));
  process.stdout.write(JSON.stringify({ out: a.out, business: brief, producer: view.producer ? view.producer.ok : null, print: view.print ? (view.print.ok ? view.print.value.printable : view.print.code) : null }) + "\n");
}

module.exports = { businessView, syncBaseline, printView };

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-lab-business: ${err.message}\n`); process.exit(1); });
