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
//
// المزامنة كل دقيقة (قرار المالك 2026-12-12) — مع --state-dir فقط:
//   • لا نشر بلا تغيير: بصمة sha256 لحمولة كل نوع (بلا الحقول المتقلّبة syncedAt/synced_at/generatedAt/
//     generated_at) تُحفظ في last-published.json بعد كل نشر ناجح. البصمة نفسها في اليوم نفسه ⇒ unchanged، فلا
//     يُضاف صف جديد إلى inventory_reports. يوم جديد ⇒ نشر ولو تطابقت البصمة.
//   • مؤشر آخر مزامنة ناجحة مستقل عن النشر: unchanged نجاحٌ، فيُبلَّغ المجال ok مع last_sync_at = الآن.
//   • لا تداخل: publisher.lock (فتح حصري 'wx'). دورة ثانية أثناء الأولى ⇒ status = locked بلا أي نداء.
//     قفل أقدم من --lock-stale-minutes (5) يُعدّ يتيماً (عملية ماتت) فيُستولى عليه.
//   • فشل النشر لا يكتب البصمة، فتُعاد المحاولة في الدورة التالية؛ والخادم يرفض حمولة غير صالحة كلها.
//
//   node accounting-provider/workers/edari-report-publisher.js --in <مجلد المنتِج> [--report <out.json>] [--apply]
//        [--state-dir <مجلد البصمات والقفل>] [--lock-stale-minutes 5]
//   node accounting-provider/workers/edari-report-publisher.js --check-modes   (يطبع المجالات النشطة فقط)
//   البيئة (مع --apply فقط): SUPABASE_URL، TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD
//   (من ملف أسرار العامل على الجهاز؛ لا تُطبع ولا تُكتب في التقرير).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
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
]);

class PayloadError extends Error {}
const need = (cond, msg) => { if (!cond) throw new PayloadError(msg); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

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

// ---- البصمة ----
// حقول وقت التوليد تتغيّر في كل دورة ولا تعني تغيّراً في البيانات؛ تُستبعد على أي عمق.
const VOLATILE_KEYS = Object.freeze(["syncedAt", "synced_at", "generatedAt", "generated_at"]);
function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (isObj(value)) {
    return "{" + Object.keys(value).filter((k) => !VOLATILE_KEYS.includes(k) && value[k] !== undefined).sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  return JSON.stringify(value === undefined ? null : value);
}
function payloadHash(args) {
  return crypto.createHash("sha256").update(canonicalJson({ domain: args.p_domain, kind: args.p_kind, payload: args.p_payload })).digest("hex");
}

// ---- حالة النشر (last-published.json) ----
const STATE_FILE = "last-published.json";
const LOCK_FILE = "publisher.lock";
function readState(stateDir) {
  try {
    const s = JSON.parse(String(fs.readFileSync(path.join(stateDir, STATE_FILE), "utf8")).replace(/^\uFEFF/, ""));
    return isObj(s) && s.schema === "ozk.edari-publish-state.v1" && isObj(s.kinds) ? s : { schema: "ozk.edari-publish-state.v1", kinds: {} };
  } catch {
    // حالة غائبة أو تالفة ⇒ تُنشر كل حمولة مرة (آمن: النشر نفسه idempotent من جهة البيانات).
    return { schema: "ozk.edari-publish-state.v1", kinds: {} };
  }
}
function writeStateAtomic(stateDir, state) {
  const file = path.join(stateDir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, file);
}

// ---- القفل ----
// يعيد { release } عند النجاح، أو null إن كانت دورة أخرى حيّة تمسكه.
function acquireLock(stateDir, { now = Date.now(), staleMs = 5 * 60000 } = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, LOCK_FILE);
  const token = crypto.randomBytes(8).toString("hex");
  const body = JSON.stringify({ pid: process.pid, at: new Date(now).toISOString(), token });
  const release = () => {
    try {
      const cur = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cur && cur.token === token) fs.unlinkSync(file);
    } catch { /* القفل لم يعد لنا أو اختفى */ }
  };
  try {
    fs.writeFileSync(file, body, { flag: "wx" });
    return { release, tookOver: false };
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  let heldAt = NaN;
  try { heldAt = Date.parse(JSON.parse(fs.readFileSync(file, "utf8")).at); } catch { /* تالف */ }
  if (!Number.isFinite(heldAt)) { try { heldAt = fs.statSync(file).mtimeMs; } catch { heldAt = NaN; } }
  if (Number.isFinite(heldAt) && now - heldAt < staleMs) return null;
  // قفل يتيم: استبدال ذري ثم تحقّق أننا الفائزون إن تسابقت دورتان على الاستيلاء.
  const tmp = `${file}.${token}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
  try {
    if (JSON.parse(fs.readFileSync(file, "utf8")).token !== token) return null;
  } catch { return null; }
  return { release, tookOver: true };
}

const readJson = (file, readFile) => JSON.parse(String(readFile(file, "utf8")).replace(/^﻿/, ""));
const short = (e) => String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 300);

// دورة واحدة. rpc تُطلب كسولاً (getRpc) فلا تسجيل دخول ولا شبكة ما لم يوجد ما يُرسل مع --apply.
async function runCycle(opts = {}) {
  const { stateDir = null, now = Date.now(), lockStaleMinutes = 5 } = opts;
  if (!stateDir) return runCycleInner(opts, null);
  const lock = acquireLock(stateDir, { now, staleMs: lockStaleMinutes * 60000 });
  if (!lock) {
    const nowIso = new Date(now).toISOString();
    return { schema: "ozk.edari-report-publisher.v1", at: nowIso, apply: !!opts.apply, status: "locked", results: [], statusReported: [], counts: null };
  }
  try {
    const report = await runCycleInner(opts, stateDir);
    if (lock.tookOver) report.lockTakenOver = true;
    return report;
  } finally {
    lock.release();
  }
}

async function runCycleInner({ inDir, modesLoaded, apply = false, getRpc = null, now = Date.now(), maxAgeMinutes = 30, readFile = fs.readFileSync, exists = fs.existsSync } = {}, stateDir = null) {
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

  // لا نشر بلا تغيير: البصمة نفسها ليوم التقرير نفسه ⇒ unchanged (لا صف جديد في inventory_reports).
  const state = stateDir ? readState(stateDir) : null;
  const toPublish = [];
  for (const r of planned) {
    if (!state) { toPublish.push(r); continue; }
    r.hash = payloadHash(r.args);
    const prev = state.kinds[r.kind];
    if (prev && prev.hash === r.hash && prev.report_date === r.args.p_payload.report_date) {
      r.action = "unchanged";
      r.lastPublishedAt = prev.at || null;
      r.lastId = prev.id || null;
    } else {
      toPublish.push(r);
    }
  }

  if (apply && toPublish.length) {
    const rpc = await rpcClient();
    let stateDirty = false;
    for (const r of toPublish) {
      try {
        const res = await rpc("accounting_edari_publish_report", r.args);
        r.action = "published";
        r.id = res && res.id ? String(res.id) : null;
        if (state) {
          state.kinds[r.kind] = { hash: r.hash, report_date: r.args.p_payload.report_date, at: nowIso, id: r.id };
          stateDirty = true;
        }
      } catch (err) {
        r.action = "failed";
        r.reason = short(err);
      }
    }
    if (stateDirty) {
      try {
        writeStateAtomic(stateDir, state);
      } catch (err) {
        // نُشر فعلاً؛ تعذّر حفظ البصمة فقط ⇒ الدورة التالية تعيد النشر مرة (لا ضياع ولا خطأ بيانات).
        report.stateError = short(err);
      }
    }
  }
  // حجم الحمولة يكفي في التقرير؛ لا تُحفظ البيانات نفسها مرة ثانية.
  for (const r of report.results) delete r.args;

  if (apply) {
    // حالة كل مجال نشط: error إن رُفضت أو فشلت أي حمولة منه (فالموقع يبقى على بيانات قديمة)، وإلا ok.
    const rpc = await rpcClient();
    for (const domain of [...new Set(PAYLOADS.filter((p) => active.has(p.kind)).map((p) => p.domain))]) {
      const mine = report.results.filter((r) => r.domain === domain);
      // unchanged نجاح: البيانات على الخادم هي نفسها في المصدر، فيتحدّث مؤشر آخر مزامنة ناجحة بلا إعادة نشر.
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
  report.status = count("failed") ? "failed" : count("refused") ? "partial" : !apply ? "dry_run" : count("published") ? "published" : "unchanged";
  report.counts = { published: count("published"), unchanged: count("unchanged"), planned: count("planned"), refused: count("refused"), failed: count("failed"), idle: count("idle") };
  return report;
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
  const inDir = arg("in");
  if (!inDir) throw new Error("--in required");
  let rpcPromise = null;
  const getRpc = () => (rpcPromise ||= supabaseRpcFromEnv(env));
  const report = await runCycle({
    inDir, modesLoaded, apply: argv.includes("--apply"), getRpc, maxAgeMinutes: Number(arg("max-age-minutes", 30)),
    stateDir: arg("state-dir"), lockStaleMinutes: Number(arg("lock-stale-minutes", 5)),
  });
  const out = arg("report");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  return { status: report.status, counts: report.counts || null, results: report.results.map((r) => `${r.kind}:${r.action}`) };
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (s) => { console.log(JSON.stringify(s)); process.exit(s.status === "failed" ? 1 : 0); },
    (e) => { console.error(String(e && e.message).slice(0, 300)); process.exit(2); },
  );
}
module.exports = { PAYLOADS, VOLATILE_KEYS, buildArgs, activeKinds, canonicalJson, payloadHash, acquireLock, runCycle, supabaseRpcFromEnv, main };
