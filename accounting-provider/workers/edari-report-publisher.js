"use strict";
// ناشر تقارير الموقع من الإداري (المرحلة A، تحضير 2026-12-05؛ لا يعمل قبل موافقة المالك وتبديل المجال).
//
// يقرأ مجلد ناتج edari-report-producer.js (summary.json وملفات الحمولات) ويرسل كل حمولة جاهزة إلى Supabase
// عبر الدالة الوحيدة المسموحة للعامل: accounting_edari_publish_report (الهجرة 37). لا يبني أي تقرير بنفسه.
//
// الحمولة ← المجال ← الهدف (الهدف نفسه الذي تكتبه سكربتات الأمين اليوم؛ تفصيله في الهجرة 37):
//   stock-report.json      ← stock          ← inventory_reports / ameen_sql_agent
//   balance-report.json    ← receivables    ← inventory_reports / ameen_customer_balances
//   customer-invoices.json ← invoices       ← inventory_reports / ameen_customer_invoices (الهجرة 39)
//   customer-movements.json ← receivables   ← inventory_reports / ameen_customer_movements (كشف الحساب)
//   daily-movement.json    ← supabase_sync  ← daily_movement_reports
//   daily-profit.json      ← reports_profit ← inventory_reports / ameen_daily_profit
//   invoice-series.json    ← invoices       ← inventory_reports / ameen_invoice_series (الهجرة 48؛ رقم الفاتورة التالي)
//   item-costs.json        ← stock          ← item_costs (الهجرة 51؛ upsert بمفتاح match_key، متوسط التكلفة من الإداري)
//   purchase-invoices.json ← stock        ← ameen_purchase_invoice_reports (الهجرة 74؛ المشتريات تغذّي المخزون)
//   warehouse-transfers.json ← stock      ← ameen_warehouse_transfer_reports (الهجرة 74)
//   account-balances.json  ← receivables  ← ameen_account_balance_reports (الهجرة 74؛ من ميزان الإداري نفسه)
// stock-report.json وbalance-report.json يبنيهما المشغّل (run-edari-report-publisher.ps1) من صفوف المنتِج
// بدالتي الأمين نفسيهما Build-InventoryReport وBuild-CustomerBalanceReport، فلا تنجرف قاعدة «قارب النفاد»
// ولا شكل البطاقة عن الأمين.
// مخزون النشرة (approved_price_items.stock_qty) لا يكتبه هذا الناشر: العامل معزول عن جداول الموقع. بعد تحويل
// مجال stock يأخذه tools/ameen-sync-agent.ps1 من أحدث تقرير إداري منشور هنا (summary.provider = "edari") ويطبّق
// عليه Sync-PriceListStockOnFullUnitChange نفسها، فلا تتجمّد النشرة على كميات ما قبل التحويل.
// فواتير الزبائن على invoices لا receivables (الهجرة 39، قرار المالك 2026-12-10: الفواتير بالدولار قبل الذمم).
// كانت على receivables لأن زر PDF في الموقع يأخذ رصيدَي الفاتورة من دفتر الحركات؛ صار المنتِج يضع في كل فاتورة
// رصيدَيها من دفتر الإداري نفسه (balanceProof = edari_ledger)، والموقع يستعملهما ولا يطابق فاتورة إداري مع دفتر
// الأمين. ومجال invoices هو مجال الطباعة والأرشفة نفسه، فتأتي فاتورة الموقع ونسختها المطبوعة من مزوّد واحد.
//
// الأمان (fail closed):
//   1. الأوضاع من الملف المحلي (local-modes، كعامل الأسعار): ملف غائب أو تالف ⇒ كل شيء idle بلا أي اتصال.
//      حمولة مجالها ليس أساسيّه الإداري ⇒ idle. والدالة على الخادم تعيد الفحص نفسه من جدول الأوضاع.
//   2. لا يُرسل إلا ما قال المنتِج إنه ok=true، ولقطة أقدم من --max-age-minutes (30) لا تُنشر.
//   3. بلا --apply: تشغيل جاف، لا أي نداء شبكة. --apply يمرّره المشغّل فقط بوجود publish-enabled.flag.
//   4. بعد كل دورة مطبّقة: accounting_provider_report_status لكل مجال نشط (ok أو error بسبب مختصر).
//   5. لا نشر بلا تغيير (قرار المالك 2026-12-12، مزامنة كل دقيقة): بصمة SHA-256 لكل حمولة بلا حقول الوقت
//      (summary.syncedAt وأخواتها) تُقارن ببصمة آخر نشر ناجح في --state-file. مطابقة ⇒ «unchanged»: لا صف
//      جديد في inventory_reports، وتُحدَّث «آخر مزامنة ناجحة» وحدها في accounting_provider_status (مؤشر مستقل
//      يقرؤه الموقع ودالتا Edge). report_date داخل البصمة، فتغيّر اليوم ينشر حتماً. البصمة تُحفظ بعد نجاح
//      النشر فقط، فنشر فاشل يُعاد في الدورة التالية.
//   6. --report-failure "<سبب>" مع --apply: يسجّل error لكل مجال نشط بلا أي نشر. يستدعيه المشغّل حين تفشل
//      الدورة قبل هذه المرحلة (لقطة الإداري، المنتِج، المراجع)، فتعدّ الهجرة 41 الأعطال المتتالية وتنبّه.
//
//   node accounting-provider/workers/edari-report-publisher.js --in <مجلد المنتِج> [--report <out.json>] [--apply]
//   node accounting-provider/workers/edari-report-publisher.js --in <مجلد> --state-file <published-state.json> --apply
//   node accounting-provider/workers/edari-report-publisher.js --report-failure "<سبب>" --apply
//   node accounting-provider/workers/edari-report-publisher.js --check-modes   (يطبع المجالات النشطة فقط)
//   البيئة (مع --apply فقط): SUPABASE_URL، TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD
//   (من ملف أسرار العامل على الجهاز؛ لا تُطبع ولا تُكتب في التقرير).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { loadModes, DEFAULT_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { workerRole } = require("../lib/domain-modes");

const PROVIDER = "edari";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAYLOADS = Object.freeze([
  { kind: "stock", domain: "stock", summaryKey: "stock", file: "stock-report.json" },
  { kind: "balances", domain: "receivables", summaryKey: "balances", file: "balance-report.json" },
  { kind: "customer_invoices", domain: "invoices", summaryKey: "customerInvoices", file: "customer-invoices.json" },
  { kind: "customer_movements", domain: "receivables", summaryKey: "customerMovements", file: "customer-movements.json" },
  { kind: "daily_movement", domain: "supabase_sync", summaryKey: "dailyMovement", file: "daily-movement.json" },
  { kind: "daily_profit", domain: "reports_profit", summaryKey: "dailyProfit", file: "daily-profit.json" },
  { kind: "invoice_series", domain: "invoices", summaryKey: "invoiceSeries", file: "invoice-series.json" },
  { kind: "item_sales", domain: "stock", summaryKey: "itemSales", file: "item-sales.json" },
  { kind: "item_details", domain: "stock", summaryKey: "itemDetails", file: "item-details.json" },
  { kind: "item_costs", domain: "stock", summaryKey: "itemCosts", file: "item-costs.json" },
  { kind: "purchase_invoices", domain: "stock", summaryKey: "purchaseInvoices", file: "purchase-invoices.json" },
  { kind: "warehouse_transfers", domain: "stock", summaryKey: "warehouseTransfers", file: "warehouse-transfers.json" },
  { kind: "account_balances", domain: "receivables", summaryKey: "accountBalances", file: "account-balances.json" },
]);

class PayloadError extends Error {}
const need = (cond, msg) => { if (!cond) throw new PayloadError(msg); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// أدنى شكل لعناصر تقارير الهجرة 74 (lib/edari-ops-reports.js).
const OPS_ITEM_CHECK = Object.freeze({
  purchase_invoices: (x) => String(x.name || "") !== "" && Array.isArray(x.invoices),
  warehouse_transfers: (x) => DAY.test(String(x.date || "")) && String(x.sourceWarehouseName || "") !== "" && String(x.destinationWarehouseName || "") !== "" && Array.isArray(x.items),
  account_balances: (x) => /^edari-account:\d+$/.test(String(x.accountGuid || "")) && typeof x.balance === "number",
});

// ملف الحمولة ← وسائط accounting_edari_publish_report. الفحص هنا مرآة لفحص الخادم الأدنى، كي يظهر الخطأ محلياً.
function buildArgs(kind, body, { date, nowIso }) {
  need(isObj(body), "file is not an object");
  let payload;
  if (kind === "stock" || kind === "balances") {
    const source = kind === "stock" ? "ameen_sql_agent" : "ameen_customer_balances";
    need(isObj(body.summary) && body.summary.source === source, `summary.source must be ${source}`);
    need(Array.isArray(body.items) && body.items.length > 0 && isObj(body.items[0]) && "key" in body.items[0], "items with key required");
    payload = { report_date: body.summary.reportDate, summary: body.summary, items: body.items };
  } else if (kind === "customer_invoices") {
    need(isObj(body.summary) && body.summary.payloadVersion === 2, "summary.payloadVersion must be 2");
    need(Array.isArray(body.items), "items must be an array");
    payload = { report_date: date, summary: body.summary, items: body.items };
  } else if (kind === "customer_movements") {
    need(isObj(body.summary) && Number.isInteger(body.summary.periodDays) && body.summary.periodDays > 0 && DAY.test(String(body.summary.fromDate || "")), "summary {periodDays, fromDate} required");
    need(Array.isArray(body.items), "items must be an array");
    payload = { report_date: date, summary: body.summary, items: body.items };
  } else if (kind === "daily_movement") {
    const p = body.payload;
    need(isObj(p) && p.date === date && Array.isArray(p.cashboxes) && Array.isArray(p.payments), "payload {date, cashboxes[], payments[]} required");
    payload = { report_date: p.date, payload: p };
  } else if (kind === "daily_profit") {
    const p = body.payload;
    need(isObj(p) && p.report_date === date && typeof p.net_profit === "number" && typeof p.sales_gross === "number", "payload {report_date, sales_gross, net_profit} required");
    // الحقول التي يضيفها New-DailyProfitSummary للأمين (sync_mode، synced_at، complete) كي يقرأها البوت كما هي.
    const complete = Number(p.missing_cost_lines || 0) === 0 && Number(p.undated_sale_bills || 0) === 0;
    payload = { report_date: p.report_date, summary: { ...p, complete, sync_mode: "today", synced_at: nowIso }, items: [] };
  } else if (kind === "invoice_series") {
    need(Array.isArray(body.items) && body.items.length > 0, "items required");
    for (const x of body.items) {
      need(isObj(x) && /^edari-book:\d+:\d+$/.test(String(x.typeGuid || "")) && Number.isInteger(x.lastNo) && x.nextNo === x.lastNo + 1, "items need typeGuid edari-book:<kind>:<book>, lastNo and nextNo = lastNo + 1");
    }
    payload = { report_date: date, summary: { ...(isObj(body.summary) ? body.summary : {}), seriesCount: body.items.length }, items: body.items };
  } else if (kind === "item_sales") {
    const sm = body.summary;
    need(isObj(sm) && sm.payloadVersion === 1 && sm.toDate === date && Number.isInteger(sm.windowDays) && sm.windowDays > 0 && DAY.test(String(sm.fromDate || "")), "summary {payloadVersion 1, windowDays, fromDate, toDate = date} required");
    need(Array.isArray(body.items), "items must be an array");
    for (const x of body.items) {
      need(isObj(x) && String(x.itemGuid || "") !== "" && [x.saleQty, x.returnQty].every((n) => typeof n === "number" && n >= 0) && Number.isInteger(x.saleInvoiceCount) && x.saleInvoiceCount >= 0, "items need itemGuid, saleQty >= 0, returnQty >= 0 and saleInvoiceCount");
    }
    payload = { report_date: date, summary: sm, items: body.items };
  } else if (kind === "item_details") {
    need(isObj(body.summary) && body.summary.source === "ameen_item_details", "summary.source must be ameen_item_details");
    need(Array.isArray(body.items) && body.items.length > 0, "items required");
    for (const x of body.items) need(isObj(x) && String(x.name || "") !== "" && Array.isArray(x.stores), "items need name and stores[]");
    payload = { report_date: date, summary: body.summary, items: body.items };
  } else if (kind === "item_costs") {
    const sm = body.summary;
    need(isObj(sm) && sm.source === "edari_item_costs" && sm.payloadVersion === 1 && sm.currency === "$", "summary {source edari_item_costs, payloadVersion 1, currency $} required");
    need(Array.isArray(body.items) && body.items.length > 0, "items required");
    const keys = new Set();
    for (const x of body.items) {
      const g = String((x && x.itemGuid) || "");
      need(isObj(x) && (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(g) || /^edari-item:\d+$/.test(g)) && String(x.name || "") !== ""
        && typeof x.avgCost === "number" && Number.isFinite(x.avgCost) && x.avgCost >= 0 && !keys.has(g), "items need unique itemGuid (upper-case Ameen GUID or edari-item:<Seq>), name and avgCost >= 0");
      keys.add(g);
    }
    payload = { report_date: date, summary: sm, items: body.items };
  } else if (OPS_ITEM_CHECK[kind]) {
    const sm = body.summary;
    need(isObj(sm) && sm.source === `edari_${kind}` && sm.payloadVersion === 1, `summary {source edari_${kind}, payloadVersion 1} required`);
    // المشتريات والمناقلات قد تخلو في نافذة هادئة؛ دليل الحسابات لا يخلو أبداً.
    need(Array.isArray(body.items) && (kind !== "account_balances" || body.items.length > 0), "items required");
    if (kind !== "account_balances") need(DAY.test(String(sm.fromDate || "")) && sm.toDate === date, "summary {fromDate, toDate = date} required");
    for (const x of body.items) need(isObj(x) && OPS_ITEM_CHECK[kind](x), `bad ${kind} item`);
    payload = { report_date: date, summary: sm, items: body.items };
  } else {
    throw new PayloadError(`unknown kind ${kind}`);
  }
  need(DAY.test(String(payload.report_date || "")), "report_date must be YYYY-MM-DD");
  return { p_domain: PAYLOADS.find((x) => x.kind === kind).domain, p_kind: kind, p_payload: payload };
}

function roleOf(modesLoaded, domain) {
  if (!modesLoaded || modesLoaded.state !== "ok") return "idle";
  return workerRole(modesLoaded.modes, domain, PROVIDER);
}

function activeKinds(modesLoaded) {
  return PAYLOADS.filter((p) => roleOf(modesLoaded, p.domain) === "produce").map((p) => p.kind);
}

const readJson = (file, readFile) => JSON.parse(String(readFile(file, "utf8")).replace(/^﻿/, ""));
const short = (e) => String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 300);

// حقول الوقت التي تتغيّر في كل دورة ولا تعني تغيّر البيانات. لا تدخل البصمة.
const VOLATILE_SUMMARY_KEYS = Object.freeze(["syncedAt", "synced_at", "generatedAt", "generated_at"]);
// JSON بترتيب مفاتيح ثابت، كي لا يغيّر ترتيبُ البناء البصمةَ.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v === undefined ? null : v);
}
function payloadHash(kind, payload) {
  const strip = (o) => {
    if (!isObj(o)) return o;
    const c = { ...o };
    for (const k of VOLATILE_SUMMARY_KEYS) delete c[k];
    return c;
  };
  const p = { ...payload };
  if (isObj(p.summary)) p.summary = strip(p.summary);
  if (isObj(p.payload)) p.payload = strip(p.payload);
  return crypto.createHash("sha256").update(`${kind}\n${canonical(p)}`).digest("hex");
}
// حالة آخر نشر ناجح لكل نوع: { schema, kinds: { <kind>: { hash, id, publishedAt } } }. ملف غائب ⇒ لا شيء منشور.
// ملف تالف ⇒ يُعامل كغائب (نشر جديد واحد يصلحه)، لا كتوقف: البصمة تمنع التكرار فقط ولا تحرس شيئاً.
function readPublishedState(file, readFile = fs.readFileSync) {
  if (!file) return { schema: "ozk.edari-report-published.v1", kinds: {} };
  try {
    const j = JSON.parse(String(readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    if (j && j.schema === "ozk.edari-report-published.v1" && isObj(j.kinds)) return j;
  } catch { /* غائب أو تالف */ }
  return { schema: "ozk.edari-report-published.v1", kinds: {} };
}
function writePublishedState(file, state, writeFile = fs.writeFileSync, rename = fs.renameSync) {
  const tmp = `${file}.tmp`;
  writeFile(tmp, JSON.stringify(state, null, 1));
  rename(tmp, file);
}

// منع التكرار: حمولة بصمتها = بصمة آخر نشر ناجح لا تُرسل («unchanged»). البصمة تُحفظ بعد نجاح النشر فقط.
async function publishChanged({ planned, apply, stateFile, readFile, writeState, rpcClient, nowIso, report }) {
  const published = readPublishedState(stateFile, readFile);
  for (const r of planned) {
    r.hash = payloadHash(r.kind, r.args.p_payload);
    const last = published.kinds[r.kind];
    if (stateFile && last && last.hash === r.hash) {
      r.action = "unchanged";
      r.lastPublishedId = last.id || null;
    }
  }
  const toSend = planned.filter((r) => r.action === "planned");
  if (!apply || !toSend.length) return;
  const rpc = await rpcClient();
  let stateChanged = false;
  for (const r of toSend) {
    try {
      const res = await rpc("accounting_edari_publish_report", r.args);
      r.action = "published";
      r.id = res && res.id ? String(res.id) : null;
      published.kinds[r.kind] = { hash: r.hash, id: r.id, publishedAt: nowIso };
      stateChanged = true;
    } catch (err) {
      r.action = "failed";
      r.reason = short(err);
    }
  }
  if (!stateFile || !stateChanged) return;
  try {
    writeState(stateFile, published);
  } catch (err) {
    // التقرير نُشر؛ فقدان البصمة يعني نشراً مكرراً واحداً في الدورة التالية لا أكثر.
    report.stateError = short(err);
  }
}

// دورة واحدة. rpc تُطلب كسولاً (getRpc) فلا تسجيل دخول ولا شبكة ما لم يوجد ما يُرسل مع --apply.
async function runCycle({ inDir, modesLoaded, apply = false, getRpc = null, now = Date.now(), maxAgeMinutes = 30, readFile = fs.readFileSync, exists = fs.existsSync, stateFile = null, writeState = writePublishedState } = {}) {
  const nowIso = new Date(now).toISOString();
  let rpcOnce = null;
  const rpcClient = () => (rpcOnce ||= Promise.resolve().then(() => getRpc()));
  const report = { schema: "ozk.edari-report-publisher.v1", at: nowIso, apply: !!apply, modesState: modesLoaded ? modesLoaded.state : "missing", results: [], statusReported: [] };
  if (!modesLoaded || modesLoaded.state !== "ok") {
    report.status = "idle_modes_" + report.modesState;
    report.results = PAYLOADS.map((p) => ({ kind: p.kind, domain: p.domain, action: "idle", reason: "modes_" + report.modesState }));
    return report;
  }
  const active = new Set(activeKinds(modesLoaded));
  if (!active.size) {
    report.status = "idle_not_active";
    report.results = PAYLOADS.map((p) => ({ kind: p.kind, domain: p.domain, action: "idle", reason: "primary_not_edari" }));
    return report;
  }

  let summary = null;
  let summaryError = null;
  try {
    summary = readJson(path.join(inDir, "summary.json"), readFile);
    if (!summary || summary.schema !== "ozk.edari-report-producer.v1" || !DAY.test(String(summary.date || ""))) throw new Error("not a producer summary");
    const finished = Date.parse((summary.snapshot && summary.snapshot.finishedAt) || "");
    if (!Number.isFinite(finished)) throw new Error("snapshot.finishedAt missing");
    const ageMin = (now - finished) / 60000;
    if (ageMin > maxAgeMinutes) throw new Error(`snapshot_stale: ${Math.round(ageMin)} min > ${maxAgeMinutes}`);
    if (ageMin < -5) throw new Error("snapshot_in_future");
  } catch (err) {
    summaryError = short(err);
  }

  const planned = [];
  for (const p of PAYLOADS) {
    const r = { kind: p.kind, domain: p.domain };
    report.results.push(r);
    if (!active.has(p.kind)) { r.action = "idle"; r.reason = "primary_not_edari"; continue; }
    if (summaryError) { r.action = "refused"; r.reason = summaryError; continue; }
    const s = summary[p.summaryKey];
    if (!s || s.ok !== true) { r.action = "refused"; r.reason = `producer_refused (${(s && s.problems) || 0} problems)`; continue; }
    const file = path.join(inDir, p.file);
    if (!exists(file)) { r.action = "refused"; r.reason = `missing ${p.file}`; continue; }
    try {
      r.args = buildArgs(p.kind, readJson(file, readFile), { date: summary.date, nowIso });
      r.bytes = Buffer.byteLength(JSON.stringify(r.args.p_payload));
      r.action = "planned";
      planned.push(r);
    } catch (err) {
      r.action = "refused";
      r.reason = `invalid_payload: ${short(err)}`;
    }
  }

  await publishChanged({ planned, apply, stateFile, readFile, writeState, rpcClient, nowIso, report });
  // حجم الحمولة يكفي في التقرير؛ لا تُحفظ البيانات نفسها مرة ثانية.
  for (const r of report.results) delete r.args;

  if (apply) {
    // حالة كل مجال نشط: error إن رُفضت أو فشلت أي حمولة منه (فالموقع يبقى على بيانات قديمة)، وإلا ok.
    const rpc = await rpcClient();
    for (const domain of [...new Set(PAYLOADS.filter((p) => active.has(p.kind)).map((p) => p.domain))]) {
      const mine = report.results.filter((r) => r.domain === domain);
      // «unchanged» نجاح: البيانات المنشورة ما زالت مطابقة للإداري الآن، فيتقدّم مؤشر آخر مزامنة ناجحة.
      const bad = mine.filter((r) => r.action !== "published" && r.action !== "unchanged");
      const args = {
        p_domain: domain, p_provider: PROVIDER, p_connection: bad.length ? "error" : "ok",
        p_last_sync_at: bad.length ? null : nowIso, p_last_source_txn_at: null,
        p_last_error: bad.length ? bad.map((r) => `${r.kind}: ${r.reason || r.action}`).join("; ").slice(0, 400) : null,
      };
      try {
        await rpc("accounting_provider_report_status", args);
        report.statusReported.push({ domain, connection: args.p_connection });
      } catch (err) {
        report.statusReported.push({ domain, error: short(err) });
      }
    }
  }

  const count = (a) => report.results.filter((r) => r.action === a).length;
  report.status = count("failed") ? "failed" : count("refused") ? "partial"
    : !apply ? "dry_run" : count("published") ? "published" : "unchanged";
  report.counts = { published: count("published"), unchanged: count("unchanged"), planned: count("planned"), refused: count("refused"), failed: count("failed"), idle: count("idle") };
  return report;
}

// عطل قبل مرحلة النشر (لقطة، منتِج، مراجع): error لكل مجال نشط، بلا نشر وبلا مساس بـ last_sync_at.
async function reportFailure({ modesLoaded, reason, getRpc }) {
  const active = new Set(activeKinds(modesLoaded));
  const domains = [...new Set(PAYLOADS.filter((p) => active.has(p.kind)).map((p) => p.domain))];
  const out = { status: domains.length ? "failure_reported" : "idle_not_active", domains: [] };
  if (!domains.length) return out;
  const rpc = await getRpc();
  const msg = `cycle: ${String(reason || "unknown").replace(/\s+/g, " ").slice(0, 300)}`;
  for (const domain of domains) {
    try {
      await rpc("accounting_provider_report_status", {
        p_domain: domain, p_provider: PROVIDER, p_connection: "error", p_last_sync_at: null, p_last_source_txn_at: null, p_last_error: msg,
      });
      out.domains.push({ domain, connection: "error" });
    } catch (err) {
      out.domains.push({ domain, error: short(err) });
    }
  }
  return out;
}

async function supabaseRpcFromEnv(env = process.env, fetchImpl = fetch) {
  const url = String(env.SUPABASE_URL || "https://dyxbirfpxeocqffnfdeb.supabase.co").replace(/\/$/, "");
  const key = env.TOBACCO_SUPABASE_PUBLIC_KEY, email = env.ACCOUNTING_WORKER_EMAIL, password = env.ACCOUNTING_WORKER_PASSWORD;
  if (!key || !email || !password) throw new Error("missing worker identity (TOBACCO_SUPABASE_PUBLIC_KEY / ACCOUNTING_WORKER_EMAIL / ACCOUNTING_WORKER_PASSWORD)");
  const auth = await fetchImpl(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: key, "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  if (!auth.ok) throw new Error(`worker sign-in failed: HTTP ${auth.status}`);
  const { access_token: jwt } = await auth.json();
  return async (name, args) => {
    const r = await fetchImpl(`${url}/rest/v1/rpc/${name}`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${jwt}`, "content-type": "application/json", "content-profile": "public", "accept-profile": "public" }, body: JSON.stringify(args || {}) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
}

async function main(argv, env = process.env) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const modesLoaded = loadModes(arg("modes", DEFAULT_PATH), loadEdariAccess());
  if (argv.includes("--check-modes")) return { modesState: modesLoaded.state, active: activeKinds(modesLoaded) };
  let rpcPromise = null;
  const getRpc = () => (rpcPromise ||= supabaseRpcFromEnv(env));
  if (argv.includes("--report-failure")) {
    if (!argv.includes("--apply")) return { status: "dry_run", note: "failure not reported without --apply" };
    return reportFailure({ modesLoaded, reason: arg("report-failure"), getRpc });
  }
  const inDir = arg("in");
  if (!inDir) throw new Error("--in required");
  const report = await runCycle({ inDir, modesLoaded, apply: argv.includes("--apply"), getRpc, maxAgeMinutes: Number(arg("max-age-minutes", 30)), stateFile: arg("state-file") });
  const out = arg("report");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  return { status: report.status, counts: report.counts || null, results: report.results.map((r) => `${r.kind}:${r.action}`), ...(report.stateError ? { stateError: report.stateError } : {}) };
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (s) => { console.log(JSON.stringify(s)); process.exit(s.status === "failed" ? 1 : 0); },
    (e) => { console.error(String(e && e.message).slice(0, 300)); process.exit(2); },
  );
}
module.exports = { PAYLOADS, buildArgs, activeKinds, runCycle, reportFailure, payloadHash, readPublishedState, writePublishedState, supabaseRpcFromEnv, main };
