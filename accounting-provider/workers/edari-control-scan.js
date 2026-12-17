"use strict";
// أداة فحص منظومة الرقابة على لقطة الإداري (قراءة فقط). **غير مجدولة وغير مفعّلة**: لا مهمة Windows تستدعيها.
//
//   node accounting-provider/workers/edari-control-scan.js --snapshot <مجلد لقطة full> --out <مجلد> \
//        [--state-file <control-state.json>] [--from-day YYYY-MM-DD] [--window-days 60] [--now ISO] [--apply]
//
// بلا --apply (الافتراضي): تشغيل جاف كامل، لا أي نداء شبكة، ولا يلمس --state-file؛ يكتب في --out:
//   control-audit.json (الأحداث والنسخ)، control-sales.json، control-profit.json، control-receipts.json،
//   state.next.json (الحالة المقترحة)، summary.json.
// مع --apply: يشترط ملف control-apply-enabled.flag بجانب --state-file والمتغيّر OZK_CONTROL_APPLY=1، ثم يرسل
//   الدفعات عبر RPC control_ingest_batch (الهجرة 52؛ عامل المحاسبة فقط)، ويحفظ الحالة **بعد نجاح الإرسال فقط**
//   (كتابة ذرّية)، فإعادة التشغيل بعد فشل تعيد الأحداث نفسها بمفاتيحها نفسها، والقاعدة ترفض المكرر.
//
// ضوابط: لا كتابة على الإداري ولا الأمين (اللقطة ملفات JSON مقروءة مسبقاً). لا تيليغرام من هنا: التنبيهات تُبنى
// في Supabase في طابور مطفأ (control_alert_outbox).

const fs = require("fs");
const path = require("path");

require("../../src/control-core.js");
require("../../src/control-audit-trail.js");
const optionalEngines = ["control-sales-compliance.js", "control-collections.js", "control-profitability.js"];
for (const f of optionalEngines) {
  const p = path.join(__dirname, "..", "..", "src", f);
  if (fs.existsSync(p)) require(p);
}
const { buildControlInputs } = require("./control-canonical");

const CHUNK = 200;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    const name = k.slice(2);
    if (name === "apply") { a.apply = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error(`missing value for ${k}`);
    a[name] = v;
  }
  return a;
}

function readJson(file, fallback) {
  if (!file || !fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function writeAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}

function fromDayOf(nowIso, windowDays) {
  const core = globalThis.ozkControlCore;
  return core.addDays(core.damascusDay(nowIso), -Math.max(1, Math.round(windowDays)));
}

// النواة القابلة للاختبار: بلا ملفات ولا شبكة.
function runControlScan({ raw, manifest, mapping, state, nowIso, fromDay, options = {} }) {
  const audit = globalThis.ozkControlAuditTrail;
  const inputs = buildControlInputs(raw, manifest, { mapping, fromDay, nowIso });
  const auditResult = audit.runAuditPass(state ? state.audit : null, inputs.pass, options.audit);
  const out = {
    nowIso, fromDay, complete: inputs.pass.complete, problems: inputs.problems,
    audit: auditResult,
    receipts: inputs.receipts,
    parties: inputs.parties || [],
    saleLines: inputs.saleLines
  };
  const sc = globalThis.ozkControlSalesCompliance;
  if (sc) {
    // سجل الأسعار المعتمدة يُبنى من أرصاد متتالية لبطاقات الإداري ويُحفظ في الحالة. قبل أول رصد
    // (priceObservedSince) لا حكم «مؤكد» على سعر تاريخي — «محتمل» فقط.
    const priceHistory = sc.updatePriceHistory(state && state.priceHistory, inputs.priceObservations, nowIso);
    const priceObservedSince = (state && state.priceObservedSince) || nowIso;
    out.sales = sc.evaluateLines(inputs.saleLines, {
      tolerances: (options.sales && options.sales.tolerances) || {},
      approvedPrices: priceHistory, priceObservedSince, fxRates: inputs.fxRates
    });
    out.priceState = { priceHistory, priceObservedSince };
  }
  if (globalThis.ozkControlProfitability) {
    out.profit = globalThis.ozkControlProfitability.buildFacts(inputs.saleLines, { fromDay });
  }
  return out;
}

function chunks(list, size) {
  const outList = [];
  for (let i = 0; i < list.length; i += size) outList.push(list.slice(i, i + size));
  return outList;
}

// الإرسال: الأحداث مع نسخها في الدفعة نفسها، ثم مخرجات المشاريع الأخرى. أي فشل يرمي فلا تُحفظ الحالة.
async function publish(rpc, result) {
  const sent = { audit: 0, versions: 0, sales: 0, profit: 0, receipts: 0, parties: 0, promiseAlerts: 0 };
  const versions = result.audit.versions || [];
  const events = result.audit.events || [];
  for (const part of chunks(versions, CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "doc_versions", p_batch: { observedAt: result.nowIso, versions: part } });
    sent.versions += part.length;
  }
  for (const part of chunks(events, CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "audit_events", p_batch: { observedAt: result.nowIso, events: part } });
    sent.audit += part.length;
  }
  if (result.sales && result.sales.findings) {
    for (const part of chunks(result.sales.findings, CHUNK)) {
      await rpc("control_ingest_batch", { p_kind: "sales_findings", p_batch: { observedAt: result.nowIso, findings: part } });
      sent.sales += part.length;
    }
    // نهاية تقييم كامل: ما لم يُرَ ضمن النافذة يصبح cleared في القاعدة. تقييم ناقص لا يمسح شيئاً.
    await rpc("control_ingest_batch", { p_kind: "sales_scope", p_batch: { observedAt: result.nowIso, fromDay: result.fromDay, complete: result.complete === true } });
  }
  if (result.profit && result.profit.facts) {
    for (const part of chunks(result.profit.facts, CHUNK)) {
      await rpc("control_ingest_batch", { p_kind: "profit_facts", p_batch: { observedAt: result.nowIso, fromDay: result.fromDay, facts: part } });
      sent.profit += part.length;
    }
  }
  for (const part of chunks(result.parties || [], CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "parties", p_batch: { observedAt: result.nowIso, parties: part } });
    sent.parties += part.length;
  }
  for (const part of chunks(result.receipts || [], CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "receipts", p_batch: { observedAt: result.nowIso, receipts: part } });
    sent.receipts += part.length;
  }
  // سند اختفى من مرور كامل ⇒ gone في القاعدة (لا حذف). مرور ناقص لا يغيّر شيئاً.
  await rpc("control_ingest_batch", { p_kind: "receipts_scope", p_batch: { observedAt: result.nowIso, fromDay: result.fromDay, complete: result.complete === true } });
  const alerts = await promiseAlerts(rpc, result);
  for (const part of chunks(alerts, CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "promise_alerts", p_batch: { alerts: part } });
    sent.promiseAlerts += part.length;
  }
  return sent;
}

// المشروع 3: تقييم التعهدات بالمحرك نفسه الذي تستعمله الواجهة، مقابل سندات القبض في هذا المرور.
// لا تنبيه لقسط أُنشئ قبل بداية النافذة (fromDay): سندات ما قبلها غير مقروءة هنا فالحكم ناقص البيانات.
// لا تنبيه في مرور ناقص.
async function promiseAlerts(rpc, result) {
  const engine = globalThis.ozkControlCollections;
  if (!engine || result.complete !== true) return [];
  const pulled = await rpc("control_ingest_batch", { p_kind: "promises_pull", p_batch: {} });
  const installments = (pulled && Array.isArray(pulled.installments)) ? pulled.installments : [];
  if (!installments.length) return [];
  const today = globalThis.ozkControlCore.damascusDay(result.nowIso);
  const evaluated = engine.evaluate({ installments, receipts: result.receipts || [], today });
  const eligible = new Set(evaluated.installments
    .filter((i) => i.createdDay && i.createdDay >= result.fromDay)
    .map((i) => i.id));
  return engine.reminderAlerts(evaluated).filter((a) => eligible.has(String(a.ref.installmentId)));
}

async function main(argv, { rpcFactory, now } = {}) {
  const a = parseArgs(argv);
  if (!a.snapshot || !a.out) throw new Error("usage: --snapshot <dir> --out <dir> [--state-file f] [--apply]");
  const { loadSnapshot } = require("./edari-shadow-sync");
  const nowIso = a.now || (now ? new Date(now).toISOString() : new Date().toISOString());
  const { manifest, raw } = loadSnapshot(a.snapshot, { now: Date.parse(nowIso) });
  const mapping = readJson(a.mapping || path.join(__dirname, "..", "config", "edari-odbc.mapping.json"), {});
  const fromDay = a["from-day"] || fromDayOf(nowIso, Number(a["window-days"] || 60));
  const state = readJson(a["state-file"], null);
  const salesConfig = readJson(a["sales-config"], null);
  const result = runControlScan({ raw, manifest, mapping, state, nowIso, fromDay, options: { sales: salesConfig } });
  fs.mkdirSync(a.out, { recursive: true });
  const summary = {
    nowIso, fromDay, complete: result.complete, ok: result.audit.ok, reason: result.audit.reason || null,
    audit: result.audit.stats || null, events: (result.audit.events || []).length, versions: (result.audit.versions || []).length,
    saleLines: result.saleLines.length, receipts: result.receipts.length, parties: result.parties.length, problems: result.problems.length,
    sales: result.sales ? result.sales.summary : null, profitFacts: result.profit ? result.profit.facts.length : null,
    applied: false
  };
  writeAtomic(path.join(a.out, "control-audit.json"), { events: result.audit.events, versions: result.audit.versions, stats: result.audit.stats });
  writeAtomic(path.join(a.out, "control-receipts.json"), result.receipts);
  writeAtomic(path.join(a.out, "control-parties.json"), result.parties);
  if (result.sales) writeAtomic(path.join(a.out, "control-sales.json"), result.sales);
  if (result.profit) writeAtomic(path.join(a.out, "control-profit.json"), result.profit);
  const nextState = { schema: 1, audit: result.audit.state, ...(result.priceState || {}), savedAt: nowIso };
  if (result.audit.ok) writeAtomic(path.join(a.out, "state.next.json"), nextState);

  if (a.apply) {
    if (!result.audit.ok) throw new Error(`audit pass refused: ${result.audit.reason}`);
    const stateFile = a["state-file"];
    if (!stateFile) throw new Error("--apply needs --state-file");
    const flag = path.join(path.dirname(stateFile), "control-apply-enabled.flag");
    if (!fs.existsSync(flag) || process.env.OZK_CONTROL_APPLY !== "1") throw new Error(`apply disabled: needs ${flag} and OZK_CONTROL_APPLY=1`);
    const rpc = rpcFactory ? await rpcFactory() : await require("./worker-rpc").supabaseRpcFromEnv();
    summary.sent = await publish(rpc, result);
    writeAtomic(stateFile, nextState);
    summary.applied = true;
  }
  writeAtomic(path.join(a.out, "summary.json"), summary);
  return summary;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((s) => { console.log(JSON.stringify(s)); }, (e) => { console.error(`edari-control-scan: ${e.message}`); process.exit(1); });
}

module.exports = { parseArgs, runControlScan, publish, promiseAlerts, main, fromDayOf };
