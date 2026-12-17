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
const optionalEngines = ["control-sales-compliance.js", "control-collections.js", "control-cash-forecast.js", "control-profitability.js"];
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
    cashBoxes: inputs.cashBoxes || [],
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
  const sent = { audit: 0, versions: 0, sales: 0, profit: 0, receipts: 0, parties: 0, promiseAlerts: 0, cashBoxes: 0, cashPoints: 0, cashAlerts: 0 };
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
  // حقائق الربحية مجمّعة (يوم × زبون × مادة × قناة × نوع) والقاعدة تستبدل قيمة المفتاح: مرور ناقص (incremental)
  // يحمل بعض فواتير المجموعة فقط فيُنقص مجموعها. لذلك لا نشر للحقائق إلا من مرور كامل.
  if (result.profit && result.profit.facts && result.complete === true) {
    for (const part of chunks(result.profit.facts, CHUNK)) {
      await rpc("control_ingest_batch", { p_kind: "profit_facts", p_batch: { observedAt: result.nowIso, fromDay: result.fromDay, facts: part } });
      sent.profit += part.length;
    }
    await rpc("control_ingest_batch", { p_kind: "profit_scope", p_batch: { observedAt: result.nowIso, fromDay: result.fromDay, complete: true } });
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
  const evaluated = await evaluatePromises(rpc, result);
  const alerts = promiseAlertsFrom(evaluated, result);
  for (const part of chunks(alerts, CHUNK)) {
    await rpc("control_ingest_batch", { p_kind: "promise_alerts", p_batch: { alerts: part } });
    sent.promiseAlerts += part.length;
  }
  if ((result.cashBoxes || []).length) {
    await rpc("control_ingest_batch", { p_kind: "cash_boxes", p_batch: { observedAt: result.nowIso, boxes: result.cashBoxes } });
    sent.cashBoxes = result.cashBoxes.length;
  }
  const cash = await cashForecast(rpc, result, evaluated);
  if (cash && cash.forecast.complete) {
    const today = globalThis.ozkControlCore.damascusDay(result.nowIso);
    const rows = globalThis.ozkControlCashForecast.snapshotRows(cash.forecast);
    for (const part of chunks(rows, 400)) {
      await rpc("control_ingest_batch", { p_kind: "cash_snapshot", p_batch: { madeOn: today, rows: part } });
      sent.cashPoints += part.length;
    }
    if (cash.alerts.length) {
      await rpc("control_ingest_batch", { p_kind: "cash_alerts", p_batch: { alerts: cash.alerts } });
      sent.cashAlerts = cash.alerts.length;
    }
  }
  return sent;
}

// المشروع 4: التوقع بالمحرك نفسه الذي تستعمله الواجهة، من مدخلات القاعدة (بنود المالك، حدود الأمان، الذمم،
// التحصيل) وأرصدة الصناديق في هذا المرور. مرور ناقص أو توقع غير مكتمل ⇒ لا لقطة ولا تنبيه.
async function cashForecast(rpc, result, evaluated) {
  const engine = globalThis.ozkControlCashForecast;
  if (!engine || result.complete !== true || !(result.cashBoxes || []).length) return null;
  const inputs = await rpc("control_ingest_batch", { p_kind: "cash_pull", p_batch: { windowDays: 60 } });
  if (!inputs || typeof inputs !== "object") return null;
  const asOf = globalThis.ozkControlCore.damascusDay(result.nowIso);
  const forecast = engine.forecast({
    asOf, nowIso: result.nowIso, receiptsObservedAt: result.nowIso, boxes: result.cashBoxes,
    installments: evaluated ? evaluated.installments : [], customers: evaluated ? evaluated.customers : [],
    receivables: inputs.receivables || [], collections: inputs.collections || [], suppliers: inputs.suppliers || [],
    items: inputs.items || [], safety: inputs.safety || {},
    options: { collectionWindowDays: Number(inputs.collectionWindowDays) || 60 }
  });
  if (!forecast.complete) return { forecast, alerts: [] };
  return { forecast, alerts: engine.alerts(forecast) };
}

// المشروع 3: تقييم التعهدات بالمحرك نفسه الذي تستعمله الواجهة. السندات = سندات هذا المرور (المرجع داخل النافذة)
// + السندات المحفوظة في القاعدة الأقدم من النافذة، كي لا يُعاد توزيع سند حديث على قسط قديم سُدّد بسند خرج من النافذة.
// التغطية تبدأ من أقدم سند محفوظ (أو بداية النافذة إن كان أحدث): قسط أُنشئ قبلها سنداته غير متاحة، فيُستبعد من
// التقييم كلياً (لو بقي لسحب سنداً حديثاً من قسط أحدث فيظهر الأحدث متأخراً زوراً). مرور ناقص ⇒ لا سحب ولا تقييم.
async function evaluatePromises(rpc, result) {
  const engine = globalThis.ozkControlCollections;
  if (!engine || result.complete !== true) return null;
  const pulled = await rpc("control_ingest_batch", { p_kind: "promises_pull", p_batch: { beforeDay: result.fromDay } });
  const all = (pulled && Array.isArray(pulled.installments)) ? pulled.installments : [];
  const since = pulled && /^\d{4}-\d{2}-\d{2}$/.test(String(pulled.receiptsSince || "")) ? String(pulled.receiptsSince) : null;
  const coverageFrom = since && since < result.fromDay ? since : result.fromDay;
  // اليوم بنفس قاعدة المحرك (createdDay = أول 10 خانات من الطابع)، ومن أصل سلسلة إعادة الجدولة: البديل يرث
  // سندات الأصل، فإن كان الأصل قبل التغطية استُبعدت السلسلة كلها.
  const byId = new Map(all.map((i) => [String(i.id), i]));
  const rootDay = (i) => {
    let r = i;
    for (let n = 0; n < 50 && r.rescheduledFrom && byId.has(String(r.rescheduledFrom)) && String(r.rescheduledFrom) !== String(r.id); n += 1) r = byId.get(String(r.rescheduledFrom));
    return String(r.createdAt || r.dueDate || "").slice(0, 10);
  };
  const installments = all.filter((i) => rootDay(i) >= coverageFrom);
  if (!installments.length) return null;
  const history = (pulled && Array.isArray(pulled.receipts) ? pulled.receipts : []).filter((r) => String(r.date || "").slice(0, 10) < result.fromDay);
  const today = globalThis.ozkControlCore.damascusDay(result.nowIso);
  const evaluated = engine.evaluate({ installments, receipts: [...history, ...(result.receipts || [])], today });
  return evaluated && evaluated.ok ? { ...evaluated, coverageFrom, excludedBeforeCoverage: all.length - installments.length } : evaluated;
}

// التنبيه فقط لقسط داخل التغطية (الأقساط الأقدم مستبعدة أصلاً من التقييم).
function promiseAlertsFrom(evaluated, result) {
  if (!evaluated || !evaluated.ok) return [];
  const from = evaluated.coverageFrom || result.fromDay;
  const eligible = new Set(evaluated.installments.filter((i) => i.createdDay && i.createdDay >= from).map((i) => i.id));
  return globalThis.ozkControlCollections.reminderAlerts(evaluated).filter((a) => eligible.has(String(a.ref.installmentId)));
}

async function promiseAlerts(rpc, result) {
  return promiseAlertsFrom(await evaluatePromises(rpc, result), result);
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
    saleLines: result.saleLines.length, receipts: result.receipts.length, parties: result.parties.length, cashBoxes: result.cashBoxes.length, problems: result.problems.length,
    sales: result.sales ? result.sales.summary : null, profitFacts: result.profit ? result.profit.facts.length : null,
    applied: false
  };
  writeAtomic(path.join(a.out, "control-audit.json"), { events: result.audit.events, versions: result.audit.versions, stats: result.audit.stats });
  writeAtomic(path.join(a.out, "control-receipts.json"), result.receipts);
  writeAtomic(path.join(a.out, "control-parties.json"), result.parties);
  if (result.sales) writeAtomic(path.join(a.out, "control-sales.json"), result.sales);
  if (result.profit) writeAtomic(path.join(a.out, "control-profit.json"), result.profit);
  const nextState = { schema: 1, audit: result.audit.state, ...result.priceState, savedAt: nowIso };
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

module.exports = { parseArgs, runControlScan, publish, promiseAlerts, cashForecast, main, fromDayOf };
