"use strict";
// عامل الأسعار الآلي الدائم: الموقع ← الإداري الحي (تحضير، 2026-12-02؛ لا يعمل قبل موافقة المالك).
//
// كل دورة:
//   1. الأسعار المعتمدة من Supabase (accounting_edari_price_feed، الهجرة 36) بحساب عامل المحاسبة.
//   2. الأوضاع من الملف المحلي (fail closed للإداري): يعمل فقط إن كان prices_write = edari،
//      وإثبات الوصول الرسمي (edari.constants.json access.read/write) متحقق. وإلا idle بلا أي اتصال كتابة.
//   3. قفل الكاتب الواحد على Supabase (الهجرة 32): لا يُمنح إلا للمزوّد الأساسي، فالأمين والإداري لا
//      يكتبان معاً؛ ومسار الأمين يتخطّى الكتابة حين لا يكون هدفاً (get-prices-write-target.ps1، الهجرة 35).
//   4. الخطة بالمعرّف: item_guid ← item_code = File13n.Num (قاعدة المالك). مستثناة: priceExclusions.
//      الجملة ← SellPr1، مفرق الموقع ← SellPr2 (نصف الجملة). لا صفر أبداً. فحص العامل والعملة لكل سطر.
//   5. الفرق فقط، expectedOld = قيمة البطاقة الآن، معاملة واحدة لكل دفعة (≤ maxBatch)، ثم إعادة القراءة
//      من اتصال جديد والمقارنة بالقيمة (price-write-runner + edari-price-write.ps1 -LivePlanFile).
//
//   node accounting-provider/workers/edari-price-live.js --alias edari2026 --report <out.json> [--apply] [--max 200]
//   prices_write ظلّه الإداري (الأمين أساسي): الأمر نفسه يسجّل دليل الظل وحده (shadowEvidenceCycle)، بلا كتابة.
//   [--no-record] يحسب الدليل ولا يسجّله.
//   البيئة: SUPABASE_URL، TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD
//   (من ملف أسرار العامل على الجهاز؛ لا تُطبع ولا تُكتب في التقرير).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { validateMap } = require("../lib/identity-map");
const { runPriceWrite } = require("../lib/price-write-runner");
const { loadModes, DEFAULT_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { workerRole } = require("../lib/domain-modes");
const { createSupabaseWriteLease } = require("../lib/supabase-write-lease");
const { createEdariPriceTarget, screenEntry } = require("../adapters/edari-odbc/price-target");
const { planPriceBatch, diffAgainstCurrent } = require("../lib/price-write-plan");

const SCRIPT = path.join(__dirname, "..", "..", "tools", "edari-write", "edari-price-write.ps1");
const MAPPING = require("../config/edari-odbc.mapping.json");
const IDENTITY_EVIDENCE = Object.freeze([
  { kind: "code", ref: "site approved_price_items.item_code = Edari File13n.Num (342/343, phase L/S)" },
  { kind: "owner_decision", ref: "owner approved the full price update by this rule, 2026-12-02 13:17Z/13:40Z" },
]);

// مهلة كل استدعاء لـ powershell.exe (اختبار حي 2026-12-10): عملية من كل ست تقريباً تطبع نتيجتها كاملة ثم لا تُغلق
// (تفريغ مشغّل قاعدة البيانات عند الخروج)، فعلقت دورة كتابة 11 دقيقة وانتهى قفلها. الكاتب يُنهي عمليته صراحة
// (-ExitProcess)، وهذه المهلة شبكة أمان: الكتابة أقل من عمر القفل (300 ث) كي تُغلق الدفعة والقفل ما زال قائماً.
const PS_READ_TIMEOUT_MS = 180 * 1000;
const PS_WRITE_TIMEOUT_MS = 240 * 1000;

function createLivePsIo(alias, { apply, maxBatch, levels, run = spawnSync, readTimeoutMs = PS_READ_TIMEOUT_MS, writeTimeoutMs = PS_WRITE_TIMEOUT_MS }) {
  if (!/^[A-Za-z0-9_]{1,60}$/.test(String(alias || ""))) throw new Error("bad --alias");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "edari-price-live-"));
  const ps = (args, timeout) => {
    const r = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args, "-ExitProcess"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout, killSignal: "SIGKILL", windowsHide: true });
    const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
    if (r.error && !timedOut) throw r.error;
    return { ...r, timedOut };
  };
  return {
    async readCards(nums) {
      const f = path.join(tmp, "nums.json");
      fs.writeFileSync(f, JSON.stringify(nums.map(String)));
      const r = ps(["-LiveAlias", alias, "-ReadNumsFile", f], readTimeoutMs);
      let parsed;
      if (r.timedOut) {
        // قراءة SELECT فقط: إن طُبعت مصفوفة JSON كاملة قبل التعليق فهي النتيجة؛ ناقصة أو فارغة ⇒ فشل صريح.
        try { parsed = JSON.parse(String(r.stdout || "").trim()); } catch { parsed = undefined; }
        if (!Array.isArray(parsed)) throw new Error(`live read timed out after ${readTimeoutMs} ms without complete output`);
        return parsed;
      }
      if (r.status !== 0) throw new Error(`live read failed: ${String(r.stderr || r.stdout).slice(0, 500)}`);
      parsed = JSON.parse(String(r.stdout).trim() || "[]");
      return Array.isArray(parsed) ? parsed : [parsed];
    },
    async writeCards(plan) {
      const f = path.join(tmp, "plan.json");
      const rep = path.join(tmp, `report-${Date.now()}.json`);
      fs.writeFileSync(f, JSON.stringify(plan));
      const args = ["-LiveAlias", alias, "-LivePlanFile", f, "-LiveLevels", levels.join(","), "-MaxBatch", String(maxBatch), "-ReportPath", rep];
      if (apply) args.push("-Apply");
      const r = ps(args, writeTimeoutMs);
      // التقرير يُكتب قبل الخروج: موجود ⇒ هو الحكم (committed/rolled_back + التحقق) حتى لو عُلّقت العملية بعده.
      // غائب بعد مهلة ⇒ لا نعرف ما حدث ⇒ in_doubt عبر price-target (لا يُعدّ لا مكتوباً ولا غير مكتوب).
      if (fs.existsSync(rep)) return JSON.parse(fs.readFileSync(rep, "utf8").replace(/^\uFEFF/, ""));
      return { status: r.timedOut ? "no_report_timeout" : "no_report" };
    },
  };
}

// صفوف المصدر ← صفوف الخطة + خريطة الهوية. يستبعد: المستثنى، بلا رقم، ومن تُرفض بطاقته (screenEntry).
function prepareRows(feed, cards, { exclusions = [], currency = null } = {}) {
  const excluded = new Set(exclusions.map(String));
  const byNum = new Map((cards || []).map((c) => [String(c.Num).trim(), c]));
  const rows = [], mapRows = [], screened = [];
  for (const r of feed || []) {
    const code = String(r.item_code || "").trim();
    if (!code || !r.item_guid) { screened.push({ code, reason: "NO_IDENTITY" }); continue; }
    if (excluded.has(code)) { screened.push({ code, reason: "EXCLUDED_BY_OWNER" }); continue; }
    const factor = Number(r.unit2_factor) || 0;
    const card = byNum.get(code);
    const edariFactor = card ? Number(card.UFactor2) || 0 : 0;
    if (edariFactor > 0 && factor > 0 && Math.abs(edariFactor - factor) > 1e-9) { screened.push({ code, reason: "FACTOR_MISMATCH" }); continue; }
    if (!card) { screened.push({ code, reason: "ITEM_NOT_FOUND" }); continue; }
    // كل مستوى يُفحص وحده (مراجعة Codex P2): غياب سعر الجملة لا يمنع نصف الجملة، والعكس.
    // كرتونة المفرق بلا عامل معروف في الموقع: لا يُشتق سعر وحدة، فلا يُكتب نصف الجملة لهذه المادة.
    let salePrice = Number(r.sale_price) || 0, jumlaCarton = Number(r.unit2_price) || 0;
    let retailCarton = factor > 0 ? Number(r.retail_carton_usd) || 0 : 0;
    const levelReasons = [];
    if (jumlaCarton > 0) {
      const why = screenEntry(card, { unit1: salePrice, unit2: jumlaCarton }, { currency });
      if (why) { levelReasons.push(`wholesale:${why}`); salePrice = 0; jumlaCarton = 0; }
    }
    if (retailCarton > 0) {
      const why = screenEntry(card, { unit1: Math.round((retailCarton / factor) * 1000) / 1000, unit2: retailCarton }, { currency });
      if (why) { levelReasons.push(`retail:${why}`); retailCarton = 0; }
    }
    if (jumlaCarton <= 0 && retailCarton <= 0) {
      screened.push({ code, reason: levelReasons.length ? levelReasons.join(",") : "UNPRICED" });
      continue;
    }
    if (levelReasons.length) screened.push({ code, reason: levelReasons.join(","), partial: true });
    rows.push({ item_guid: r.item_guid, item_name: r.item_name, sale_price: salePrice, unit2_price: jumlaCarton, unit2_factor: factor, retail_carton_usd: retailCarton });
    mapRows.push({ entity: "item", ameenId: r.item_guid, edariId: code, status: "approved", evidence: IDENTITY_EVIDENCE, approvedBy: "owner", approvedAt: "2026-12-02T13:17:43Z" });
  }
  return { rows, mapResult: validateMap(mapRows), screened };
}

async function runCycle({ rpc, io, modesLoaded, apply, maxBatch = 200, token, exclusions = (MAPPING.priceExclusions || {}).items || [] }) {
  if (modesLoaded.state !== "ok" || workerRole(modesLoaded.modes, "prices_write", "edari") !== "produce") {
    return { status: "idle_not_active_target", modesState: modesLoaded.state };
  }
  const feed = await rpc("accounting_edari_price_feed", {});
  const cards = await io.readCards([...new Set((feed || []).map((r) => String(r.item_code || "").trim()).filter(Boolean))]);
  const { rows, mapResult, screened } = prepareRows(feed, cards, { exclusions, currency: MAPPING.priceCurrency });
  if (!mapResult.ok) return { status: "identity_map_invalid", errors: mapResult.errors.slice(0, 10) };
  const target = createEdariPriceTarget({ io, mapping: MAPPING });
  const report = await runPriceWrite({ modes: modesLoaded.modes, target, lease: createSupabaseWriteLease({ rpc }), rows, mapResult, token, apply, maxBatch });
  report.screened = screened;
  return report;
}

// دليل الظل لمجال prices_write (الإداري ظلّ والأمين أساسي): بلا قفل ولا دفعة ولا كتابة إطلاقاً.
// «الفرق» في مجال كتابة = ما كان الكاتب سيغيّره في الإداري الآن (toWrite)، فصفر = الإداري مطابق للموقع
// في كل ما يكتبه العامل. المستبعد بقاعدة (استثناء المالك، عامل مختلف، بلا سعر) لا يكتبه العامل أبداً،
// فيُسجَّل في by_kind للمراجعة ولا يدخل المجموع؛ أي فرق قابل للكتابة يدخل المجموع ويمنع التبديل (الهجرة 38).
// القاعدة تحكم: accounting_shadow_record_run ترفض مجالاً بلا ظل إداري، وresolve_switch يقرر.
async function shadowEvidenceCycle({ rpc, io, modesLoaded, exclusions = (MAPPING.priceExclusions || {}).items || [], record = true }) {
  if (modesLoaded.state !== "ok" || workerRole(modesLoaded.modes, "prices_write", "edari") !== "shadow") {
    return { status: "idle_not_shadow", modesState: modesLoaded.state };
  }
  const feed = await rpc("accounting_edari_price_feed", {});
  const cards = await io.readCards([...new Set((feed || []).map((r) => String(r.item_code || "").trim()).filter(Boolean))]);
  const { rows, mapResult, screened } = prepareRows(feed, cards, { exclusions, currency: MAPPING.priceCurrency });
  if (!mapResult.ok) return { status: "identity_map_invalid", errors: mapResult.errors.slice(0, 10) };
  const target = createEdariPriceTarget({ io, mapping: MAPPING });
  const plan = planPriceBatch(rows, mapResult);
  const ids = [...new Set(plan.entries.map((e) => e.itemId))];
  const before = ids.length ? await target.readPrices(ids) : [];
  const toWrite = diffAgainstCurrent(plan.entries, before);
  const byKind = { would_write: toWrite.length, planned: plan.entries.length, plan_skipped: (plan.skipped || []).length };
  for (const sc of screened) {
    const k = `screened_${String(sc.reason).split(/[,:]/)[0].toLowerCase()}`;
    byKind[k] = (byKind[k] || 0) + 1;
  }
  const total = toWrite.length + (plan.skipped || []).length;
  const sample = [
    ...toWrite.slice(0, 40).map((e) => ({ kind: "would_write", itemId: e.itemId, level: e.level, unit1: e.unit1, unit2: e.unit2 })),
    ...screened.slice(0, 20).map((x) => ({ kind: "screened", code: x.code, reason: x.reason })),
  ];
  const report = { status: total === 0 ? "shadow_clean" : "shadow_diffs", total, byKind, sample };
  if (record) report.runId = await rpc("accounting_shadow_record_run", { p_domain: "prices_write", p_total: total, p_by_kind: byKind, p_sample: sample });
  return report;
}

async function supabaseRpcFromEnv(env = process.env) {
  const url = String(env.SUPABASE_URL || "https://dyxbirfpxeocqffnfdeb.supabase.co").replace(/\/$/, "");
  const key = env.TOBACCO_SUPABASE_PUBLIC_KEY, email = env.ACCOUNTING_WORKER_EMAIL, password = env.ACCOUNTING_WORKER_PASSWORD;
  if (!key || !email || !password) throw new Error("missing worker identity (TOBACCO_SUPABASE_PUBLIC_KEY / ACCOUNTING_WORKER_EMAIL / ACCOUNTING_WORKER_PASSWORD)");
  const auth = await fetch(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: key, "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  if (!auth.ok) throw new Error(`worker sign-in failed: HTTP ${auth.status}`);
  const { access_token: jwt } = await auth.json();
  return async (name, args) => {
    const r = await fetch(`${url}/rest/v1/rpc/${name}`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${jwt}`, "content-type": "application/json", "content-profile": "public", "accept-profile": "public" }, body: JSON.stringify(args || {}) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const apply = argv.includes("--apply");
  const maxBatch = Math.min(200, Number(arg("max", 200)));
  const modesLoaded = loadModes(arg("modes", DEFAULT_PATH), loadEdariAccess());
  const role = modesLoaded.state === "ok" ? workerRole(modesLoaded.modes, "prices_write", "edari") : "idle";
  // الإداري ظلّ: دليل قراءة فقط (لا قفل ولا كتابة، و--apply يُتجاهل)، يُسجَّل بحساب العامل.
  if (role === "shadow") {
    const rpc = await supabaseRpcFromEnv();
    const io = createLivePsIo(arg("alias"), { apply: false, maxBatch, levels: [MAPPING.priceLevels.wholesale, MAPPING.priceLevels.retail].filter(Boolean) });
    const ev = await shadowEvidenceCycle({ rpc, io, modesLoaded, record: !argv.includes("--no-record") });
    const out = arg("report");
    if (out) fs.writeFileSync(out, JSON.stringify(ev, null, 1));
    return { status: ev.status, total: ev.total, byKind: ev.byKind, runId: ev.runId || null };
  }
  // الأوضاع أولاً: إن لم يكن الإداري هدف الكتابة فلا تسجيل دخول ولا قراءة ولا كتابة.
  if (role !== "produce") {
    return { status: "idle_not_active_target", modesState: modesLoaded.state };
  }
  const rpc = await supabaseRpcFromEnv();
  const io = createLivePsIo(arg("alias"), { apply, maxBatch, levels: [MAPPING.priceLevels.wholesale, MAPPING.priceLevels.retail].filter(Boolean) });
  const report = await runCycle({ rpc, io, modesLoaded, apply, maxBatch, token: `edari-price-${Date.now()}-${process.pid}` });
  const out = arg("report");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  return { status: report.status, planned: report.planned, toWrite: report.toWrite, written: report.written, mismatches: (report.mismatches || []).length, screened: (report.screened || []).length, error: report.error || null };
}

if (require.main === module) {
  main(process.argv.slice(2)).then((s) => console.log(JSON.stringify(s)), (e) => { console.error(e.message); process.exit(2); });
}
module.exports = { PS_READ_TIMEOUT_MS, PS_WRITE_TIMEOUT_MS, createLivePsIo, prepareRows, runCycle, shadowEvidenceCycle, main, supabaseRpcFromEnv };
