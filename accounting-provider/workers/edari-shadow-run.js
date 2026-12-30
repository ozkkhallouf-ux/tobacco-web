"use strict";
// المراقبة الموازية الرسمية (الظل) لمجالات القراءة: دورة واحدة على جهاز Windows (تحضير 2026-12-05؛
// لا مهمة مجدولة ولا تفعيل قبل موافقة المالك).
//
// كل دورة:
//   1. أحدث لقطة للإداري (tools/edari-read/edari-snapshot.ps1 -Profile balances، عمرها ≤ 30 دقيقة).
//   2. قراءة الأمين من ملف JSON كتبه tools/edari-read/run-edari-shadow.ps1 مباشرة من AmnDb002 (SELECT
//      وحده، حساب قراءة): المواد وأسعار القائمتين، المخزون لكل (مادة|مستودع)، وأرصدة الأطراف. معرّفات
//      الأمين GUID كما في ملف ربط الهوية (item=mt000.GUID، store=st000.GUID، party=cu000.GUID).
//      لماذا لا من Supabase: حساب العامل معزول (الهجرة 33) فلا يقرأ inventory_reports، وتقرير المخزون
//      هناك مجمّع لكل مادة بلا مستودع بينما المقارنة (مادة|مستودع).
//   3. ملف ربط الهوية الموقَّع (workers/edari-identity-sign.js)؛ ملف غير صالح يوقف الدورة كلها.
//   4. الأوضاع من الملف المحلي (local-modes، كعامل الأسعار) وإثبات القراءة الرسمية (edari.constants.json):
//      مجال دوره shadow للإداري ⇒ accounting_shadow_record_run + accounting_provider_report_status بحساب
//      العامل؛ وإلا تشغيل تجريبي (dry_run) لا يتصل بشيء ولا يسجّل الدخول أصلاً.
//      القاعدة تبقى الحكم: record_run يرفض مجالاً بلا ظل في Supabase (domain_has_no_shadow).
//   5. تقرير محلي JSON بكل ما سبق (بلا أسرار).
//
// --resolve-requests 12,13,14: حسم طلبات تبديل قدّمها المالك (ملف supabase/proposed/shadow-start-read-domains.sql)
// عبر accounting_provider_resolve_switch — القاعدة تحسب القرار من أدلتها، والعامل لا يقرر شيئاً.
//
//   node accounting-provider/workers/edari-shadow-run.js --snapshot-root <dir> --ameen <ameen-read.json>
//        --identity-map <identity-candidate.json> --report <out.json> [--modes <modes.json>] [--resolve-requests 1,2]
//   البيئة (عند الحاجة إلى Supabase فقط): TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD.
//
// --freeze-at yyyy-mm-dd (قرار المالك 2026-12-10، الأمين مجمّد): المخزون والذمم تُقارن «كما كانت» في الإداري قبل ذلك
// التاريخ (لقطة -Profile freeze)، بالأمين المجمّد؛ items_prices_read يُتخطّى (الأسعار مصدرها الموقع). انظر edari-shadow-sync.
//
// الفواتير (invoices) خارج هذا العامل: runEdariShadow لا يقارن الفواتير بعد، فلا ظل رسمي لها هنا.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { runEdariShadow, MAX_SNAPSHOT_AGE_MS } = require("./edari-shadow-sync");
const { validateMap } = require("../lib/identity-map");
const { loadModes, DEFAULT_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { defaultModes, validateModes, workerRole } = require("../lib/domain-modes");
const MAPPING = require(activeMappingFile());

const READ_DOMAINS = Object.freeze(["items_prices_read", "stock", "receivables"]);
const AMEEN_SCHEMA = "ozk.ameen-shadow-read.v1";
const REPORT_SCHEMA = "ozk.edari-shadow-run.v1";
// قراءتا الطرفين يجب أن تكونا من الوقت نفسه تقريباً، وإلا صار فرق التوقيت «فرقاً» في المخزون والأرصدة.
const MAX_PAIR_SKEW_MS = 15 * 60 * 1000;
const FUTURE_SLACK_MS = 60 * 1000;

const s = (v) => String(v == null ? "" : v).trim();
const guid = (v) => s(v).toLowerCase();
const optNum = (v, what) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`ameen: ${what} is not a number`);
  return n;
};
const errText = (err) => String((err && (err.code || err.message)) || err).slice(0, 300);

// أحدث مجلد لقطة مكتمل (manifest.json) تحت الجذر. الأسماء yyyyMMddTHHmmssZ فالترتيب النصي زمني.
function latestSnapshotDir(root) {
  let names;
  try { names = fs.readdirSync(root); } catch { throw new Error("snapshot: root missing"); }
  const dirs = names.filter((n) => /^\d{8}T\d{6}Z$/.test(n) && fs.existsSync(path.join(root, n, "manifest.json"))).sort().reverse();
  if (!dirs.length) throw new Error("snapshot: none found");
  return path.join(root, dirs[0]);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
}

// ملف قراءة الأمين: { schema, database, startedAt, finishedAt, items[], stock[], balances[] }.
function loadAmeenRead(file, { now = Date.now() } = {}) {
  let j;
  try { j = readJson(file); } catch (err) { throw new Error(err && err.code === "ENOENT" ? "ameen: read file missing" : "ameen: read file unreadable"); }
  if (!j || j.schema !== AMEEN_SCHEMA) throw new Error("ameen: unknown schema");
  const finished = Date.parse(j.finishedAt || "");
  if (!Number.isFinite(finished)) throw new Error("ameen: unfinished (no finishedAt)");
  if (finished > now + FUTURE_SLACK_MS) throw new Error("ameen: finishedAt in the future");
  if (now - finished > MAX_SNAPSHOT_AGE_MS) throw new Error("ameen: stale");
  for (const k of ["items", "stock", "balances"]) if (!Array.isArray(j[k])) throw new Error(`ameen: ${k} missing`);
  const items = j.items.map((r, i) => {
    if (!guid(r.itemGuid)) throw new Error(`ameen: items[${i}] without itemGuid`);
    return { itemId: guid(r.itemGuid), unit2Factor: optNum(r.unit2Factor, `items[${i}].unit2Factor`), wholesale: optNum(r.wholesale, `items[${i}].wholesale`), retail: optNum(r.retail, `items[${i}].retail`) };
  });
  const stock = j.stock.map((r, i) => {
    if (!guid(r.itemGuid) || !guid(r.storeGuid)) throw new Error(`ameen: stock[${i}] without itemGuid/storeGuid`);
    return { itemId: guid(r.itemGuid), storeId: guid(r.storeGuid), qty: optNum(r.qty, `stock[${i}].qty`) || 0 };
  });
  const balances = j.balances.map((r, i) => {
    if (!guid(r.customerGuid)) throw new Error(`ameen: balances[${i}] without customerGuid`);
    return { partyId: guid(r.customerGuid), balance: optNum(r.balance, `balances[${i}].balance`) || 0 };
  });
  return {
    meta: { database: s(j.database) || null, startedAt: j.startedAt || null, finishedAt: j.finishedAt, counts: { items: items.length, stock: stock.length, balances: balances.length } },
    finishedMs: finished,
    ameen: { getItems: async () => items, getStock: async () => stock, getBalances: async () => balances },
  };
}

// ملف الربط الموقَّع: { rows: [...] } (edari-identity-sign.js) أو مصفوفة صفوف.
function loadIdentityMap(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { throw new Error("identity map: file missing"); }
  let j;
  try { j = JSON.parse(text.replace(/^﻿/, "")); } catch { throw new Error("identity map: not JSON"); }
  const rows = Array.isArray(j) ? j : j && Array.isArray(j.rows) ? j.rows : null;
  if (!rows) throw new Error("identity map: no rows");
  const mapResult = validateMap(rows);
  const byEntity = {};
  for (const r of rows) if (r && r.status === "approved") byEntity[r.entity] = (byEntity[r.entity] || 0) + 1;
  return { mapResult, meta: { sha256: crypto.createHash("sha256").update(text).digest("hex"), rows: rows.length, approvedByEntity: byEntity, ok: mapResult.ok, errors: mapResult.errors.slice(0, 10) } };
}

// الأوضاع الفعّالة: ملف صالح كما هو؛ غائب أو تالف ⇒ الافتراضي (الأمين لكل شيء بلا ظل) ⇒ dry_run للكل.
function effectiveModes(modesLoaded, edariAccess) {
  if (modesLoaded && modesLoaded.state === "ok") return validateModes(modesLoaded.modes, edariAccess);
  return defaultModes();
}

function shadowDomains(modes) {
  return READ_DOMAINS.filter((d) => workerRole(modes, d, "edari") === "shadow");
}

function writeReport(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(report, null, 1));
  fs.renameSync(tmp, file);
}

// دورة واحدة. getRpc: مصنع عميل Supabase بحساب العامل، لا يُستدعى إلا عند الحاجة (دور shadow أو حسم طلبات)،
// فالتشغيل التجريبي لا يسجّل الدخول ولا يتصل بأي شيء.
async function runShadowCycle({ snapshotDir = null, snapshotRoot = null, ameenFile, identityMapFile, modesLoaded, edariAccess = loadEdariAccess(), getRpc, now = Date.now(), resolveRequests = [], mapping = MAPPING, freezeAt = null } = {}) {
  const report = { schema: REPORT_SCHEMA, at: new Date(now).toISOString(), status: "ok", modesState: modesLoaded ? modesLoaded.state : "missing", domains: {}, rpc: [] };
  if (freezeAt) report.freezeAt = freezeAt;
  let rpcClient = null;
  const call = async (name, args) => {
    try {
      if (!rpcClient) {
        if (typeof getRpc !== "function") throw new Error("worker identity unavailable");
        rpcClient = await getRpc();
      }
      const out = await rpcClient(name, args);
      report.rpc.push({ name, ok: true });
      return out;
    } catch (err) {
      report.rpc.push({ name, ok: false, error: errText(err) });
      throw err;
    }
  };

  // حسم طلبات المالك أولاً (إن طُلب صراحة): القاعدة تقرر، والنتيجة تُحفظ كما هي.
  if (resolveRequests.length) await resolveOwnerRequests(call, report, resolveRequests);

  let modes;
  try { modes = effectiveModes(modesLoaded, edariAccess); }
  catch (err) { report.modesState = `invalid: ${errText(err)}`; modes = defaultModes(); }
  const shadowed = shadowDomains(modes);
  report.shadowDomains = shadowed;

  // فشل قبل المقارنة: لا تسجيل نتيجة. في دور shadow يُبلَّغ الخطأ في حالة المزوّد فيراه المالك.
  const failAll = async (status, reason) => {
    report.status = status;
    report.error = reason;
    for (const d of READ_DOMAINS) report.domains[d] = { role: shadowed.includes(d) ? "shadow" : "dry_run", status: "error", error: reason };
    for (const d of shadowed) {
      try { await call("accounting_provider_report_status", { p_domain: d, p_provider: "edari", p_connection: "error", p_last_sync_at: null, p_last_source_txn_at: null, p_last_error: reason }); }
      catch { /* مسجّل في report.rpc */ }
    }
    return report;
  };

  let id;
  try { id = loadIdentityMap(identityMapFile); } catch (err) { return failAll("identity_map_refused", errText(err)); }
  report.identityMap = id.meta;
  if (!id.mapResult.ok) return failAll("identity_map_invalid", `identity map invalid: ${id.mapResult.errors.length} error(s)`);

  let am;
  try { am = loadAmeenRead(ameenFile, { now }); } catch (err) { return failAll("ameen_refused", errText(err)); }
  report.ameen = am.meta;

  let dir;
  try { dir = snapshotDir || latestSnapshotDir(snapshotRoot); } catch (err) { return failAll("snapshot_refused", errText(err)); }
  // حارس التزامن قبل أي مقارنة أو تسجيل.
  const skew = pairSkewSeconds(dir, am.finishedMs);
  if (skew !== null) {
    report.pairSkewSeconds = Math.round(skew);
    if (skew * 1000 > MAX_PAIR_SKEW_MS) return failAll("pair_skew_refused", `ameen/edari reads ${report.pairSkewSeconds}s apart`);
  }

  let result;
  try {
    // الأوضاع هنا صالحة سلفاً؛ runEdariShadow يعيد التحقق ويقرر لكل مجال shadow أو dry_run.
    result = await runEdariShadow({
      snapshotDir: dir, mapping, ameen: am.ameen, mapResult: id.mapResult, modes, edariAccess, now, freezeAt,
      rpc: shadowed.length ? (name, args) => call(name, args) : undefined,
    });
  } catch (err) {
    return failAll(/^snapshot:/.test(String(err && err.message)) ? "snapshot_refused" : "error", errText(err));
  }
  report.snapshot = { dir: path.basename(dir), ...result.snapshot };

  for (const d of READ_DOMAINS) {
    const e = result.domains[d];
    report.domains[d] = e;
    if (e.status === "error" || e.status === "record_failed") report.status = "error";
  }
  await reportShadowStatuses(call, report, shadowed, result.snapshot.finishedAt);
  return report;
}

async function resolveOwnerRequests(call, report, ids) {
  report.resolved = [];
  for (const id of ids) {
    try { report.resolved.push({ id, result: await call("accounting_provider_resolve_switch", { p_request_id: id }) }); }
    catch (err) { report.resolved.push({ id, error: errText(err) }); report.status = "error"; }
  }
}

// حالة المزوّد لكل مجال في دور shadow بعد المقارنة.
async function reportShadowStatuses(call, report, shadowed, finishedAt) {
  for (const d of shadowed) {
    const e = report.domains[d];
    // مجال تخطّته المقارنة عند نقطة التجميد (الأسعار مصدرها الموقع): لا نتيجة ولا حالة تُبلَّغ عنه.
    if (e.status === "skipped_frozen") continue;
    const ok = e.status === "recorded";
    try {
      await call("accounting_provider_report_status", {
        p_domain: d, p_provider: "edari", p_connection: ok ? "ok" : "error",
        p_last_sync_at: ok ? finishedAt : null, p_last_source_txn_at: null,
        p_last_error: ok ? null : (e.error || e.status), p_diff_count: Number.isInteger(e.total) ? e.total : null,
      });
    } catch { report.status = "error"; }
  }
}

// قراءتان من وقتين متباعدين ليستا مقارنة: فرق الثواني بين لقطة الإداري وقراءة الأمين، أو null إن تعذّر حسابه.
function pairSkewSeconds(dir, ameenFinishedMs) {
  let snapFinished = NaN;
  try { snapFinished = Date.parse(readJson(path.join(dir, "manifest.json")).finishedAt || ""); } catch { /* يرفضها loadSnapshot لاحقاً */ }
  return Number.isFinite(snapFinished) ? Math.abs(snapFinished - ameenFinishedMs) / 1000 : null;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["ameen", "identity-map", "report"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!out.snapshot && !out["snapshot-root"]) throw new Error("--snapshot or --snapshot-root required");
  const ids = String(out["resolve-requests"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  for (const x of ids) if (!/^[1-9]\d{0,17}$/.test(x)) throw new Error("--resolve-requests: positive integer ids only");
  out.resolveRequests = ids.map(Number);
  if (out["freeze-at"] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(out["freeze-at"]))) throw new Error("--freeze-at: yyyy-mm-dd");
  return out;
}

async function main(argv, { getRpc } = {}) {
  const a = parseArgs(argv);
  const modesLoaded = loadModes(a.modes || DEFAULT_PATH, loadEdariAccess());
  const report = await runShadowCycle({
    snapshotDir: a.snapshot || null, snapshotRoot: a["snapshot-root"] || null, ameenFile: a.ameen, identityMapFile: a["identity-map"],
    modesLoaded, resolveRequests: a.resolveRequests, freezeAt: a["freeze-at"] || null,
    getRpc: getRpc || (() => require("./edari-price-live").supabaseRpcFromEnv()),
  });
  writeReport(a.report, report);
  const brief = {};
  for (const [d, e] of Object.entries(report.domains)) brief[d] = { role: e.role, status: e.status, total: e.total === undefined ? null : e.total };
  return { status: report.status, error: report.error || null, shadowDomains: report.shadowDomains || [], domains: brief };
}

if (require.main === module) {
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then((summary) => {
    console.log(JSON.stringify(summary));
    process.exit(summary.status === "ok" ? 0 : 2);
  }, (e) => { console.error(e.message); process.exit(2); });
}

module.exports = { READ_DOMAINS, AMEEN_SCHEMA, REPORT_SCHEMA, MAX_PAIR_SKEW_MS, latestSnapshotDir, loadAmeenRead, loadIdentityMap, runShadowCycle, parseArgs, main };
