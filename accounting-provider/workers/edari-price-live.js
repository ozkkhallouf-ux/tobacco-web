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
const { activeMappingFile, requireActiveAlias, loadFiscalYears, BARE_ID_YEAR } = require("../lib/fiscal-year");
const { createYearIdentity, yearPriceScope } = require("../lib/year-identity");
const { loadEdariAccess } = require("../lib/worker-gate");
const { workerRole } = require("../lib/domain-modes");
const { createSupabaseWriteLease } = require("../lib/supabase-write-lease");
const { createEdariPriceTarget, screenEntry } = require("../adapters/edari-odbc/price-target");
const { planPriceBatch, diffAgainstCurrent } = require("../lib/price-write-plan");

const SCRIPT = path.join(__dirname, "..", "..", "tools", "edari-write", "edari-price-write.ps1");
const MAPPING = require(activeMappingFile());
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
  requireActiveAlias(alias); // رقم المادة نفسه مادة أخرى في سنة أخرى: لا قراءة ولا كتابة أسعار إلا على السنة النشطة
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

// ── المزامنة الفورية بالطابور (الهجرة 50، أمر المالك 2026-12-13 19:14Z) ─────────────────────────────────────────
// كل حفظ يغيّر سعراً في الموقع يُدخل سطراً في edari_price_sync_queue. الدورة تقرأ المواد المعلّقة فقط (لا فحص شامل)،
// وتكتب السعر الحالي في الموقع لا القيمة المحفوظة في الطابور: فطلب قديم لا يستبدل سعراً أحدث، وتكرار الحفظ لا يكتب
// شيئاً (الفرق فقط). النتيجة تُسجَّل لكل الأسطر المعلّقة حتى upto_id؛ ما وصل بعد قراءة المعلّق يبقى للدورة التالية.
// النجاح = قيمة الإداري المقروءة بعد الكتابة (أو قبلها إن كانت مطابقة أصلاً) تساوي سعر الموقع.
const CHUNK_ITEMS = 90; // مستويان لكل مادة ⇒ ≤ 180 سطراً < حد الدفعة 200
const OK_STATUSES = new Set(["written_verified", "nothing_to_write", "written_mismatch"]);

// قراءة البطاقات قبل الكتابة تُخدم من القراءة التي سبقتها في الدورة نفسها (قبل ثوانٍ): «قبل» للفرق، و«قبل» لقيمة
// expectedOld في خطة الكاتب. هذا آمن لأن الكاتب يرفض المعاملة كلها إن لم تحمل البطاقة expectedOld لحظة الكتابة.
// القراءة بعد الكتابة (التحقق) جديدة دائماً.
function primedIo(io, cards) {
  const byNum = new Map((cards || []).map((c) => [String(c.Num).trim(), c]));
  let cached = 2;
  return {
    async readCards(nums) {
      const keys = (nums || []).map((n) => String(n).trim());
      if (cached > 0 && keys.every((k) => byNum.has(k))) { cached -= 1; return keys.map((k) => ({ ...byNum.get(k) })); }
      cached = 0;
      return io.readCards(nums);
    },
    async writeCards(plan) { cached = 0; return io.writeCards(plan); },
  };
}

function chunkRows(rows, size) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

const lc = (v) => String(v || "").trim().toLowerCase();
const byCode = (list, code) => (list || []).filter((x) => String(x.itemId).trim() === code);
const writtenOf = (audit) => audit.map((a) => ({ level: a.level, old: a.old && a.old.unit1, new: a.new.unit1 }));
const retryError = (rep) => `${rep.status}${rep.error ? `: ${String(rep.error).slice(0, 300)}` : ""}`;

// نتيجة مادة معلّقة واحدة من تقرير دفعتها. null = لا نتيجة (تشغيل جاف: لا تُغلق أسطر بلا كتابة حقيقية).
function outcomeFor(p, { feedByGuid, screenedByCode, reportsByCode }) {
  const base = { item_guid: p.item_guid, upto_id: p.upto_id };
  const row = feedByGuid.get(lc(p.item_guid));
  if (!row) return { ...base, status: "skipped", error: "NO_IDENTITY: المادة بلا رمز أو حُذفت من الموقع" };
  const code = String(row.item_code || "").trim();
  base.item_code = code;
  const sc = screenedByCode.get(code);
  if (sc && !sc.partial) return { ...base, status: "skipped", error: sc.reason };
  const rep = reportsByCode.get(code);
  if (!rep) return { ...base, status: "retry", error: "NOT_PLANNED" };
  if (rep.status === "dry_run") return null;
  const planSkip = (rep.skipped || []).find((x) => lc(x.item) === lc(p.item_guid));
  if (planSkip) return { ...base, status: "skipped", error: planSkip.reason };
  if (!OK_STATUSES.has(rep.status)) return { ...base, status: "retry", error: retryError(rep) };
  const mism = byCode(rep.mismatches, code);
  const result = { written: writtenOf(byCode(rep.audit, code)), batch: rep.writeBatchId || null,
    site: { sale_price: round4(row.sale_price), unit2_price: round4(row.unit2_price), unit2_factor: row.unit2_factor, retail_carton: round4(row.retail_carton_usd) } };
  if (mism.length) return { ...base, status: "failed", error: `READBACK_MISMATCH ${mism.map((m) => m.level).join(",")}`, result };
  if (sc) return { ...base, status: "partial", error: sc.reason, result };
  return { ...base, status: "synced", result };
}

// المقارنة الدورية: ما كُتب لمادة غير معلّقة = الإداري تغيّر خارج الموقع وأُعيد إلى سعر الموقع ⇒ سطر reconcile.
function reconcileResults({ reportsByCode, feedByGuid, seen }) {
  const out = [];
  for (const [code, rep] of reportsByCode) {
    if (rep.status !== "written_verified" && rep.status !== "written_mismatch") continue;
    const written = byCode(rep.audit, code);
    if (!written.length || byCode(rep.mismatches, code).length) continue;
    const g = lc(written[0].sourceItemGuid);
    if (seen.has(g)) continue;
    seen.add(g);
    const src = feedByGuid.get(g);
    out.push({ item_guid: src ? src.item_guid : written[0].sourceItemGuid, item_code: code, upto_id: null, status: "synced",
      result: { reconcile: true, written: writtenOf(written), batch: rep.writeBatchId || null } });
  }
  return out;
}

// نتيجة كل مادة معلّقة من تقارير الدفعات، ومع المقارنة الشاملة أسطر reconcile.
function itemOutcomes({ pending, feedByGuid, screened, reportsByCode, full = false }) {
  const screenedByCode = new Map((screened || []).map((s) => [s.code, s]));
  const seen = new Set((pending || []).map((p) => lc(p.item_guid)));
  const results = (pending || []).map((p) => outcomeFor(p, { feedByGuid, screenedByCode, reportsByCode })).filter(Boolean);
  return full ? results.concat(reconcileResults({ reportsByCode, feedByGuid, seen })) : results;
}

// المعلّق + الأسعار الحالية في الموقع (كلها للمقارنة الشاملة، وإلا المعلّق وحده).
async function loadCycleInput(rpc, full) {
  const pending = (await rpc("edari_price_sync_pending", { p_limit: 300 })) || [];
  if (!full && pending.length === 0) return { pending, idle: true };
  const feedAll = (await rpc("accounting_edari_price_feed", {})) || [];
  const pendingGuids = new Set(pending.map((p) => lc(p.item_guid)));
  const feed = full ? feedAll : feedAll.filter((r) => pendingGuids.has(lc(r.item_guid)));
  const feedByGuid = new Map(feedAll.filter((r) => r.item_guid).map((r) => [lc(r.item_guid), r]));
  return { pending, feed, feedByGuid, codes: [...new Set(feed.map((r) => String(r.item_code || "").trim()).filter(Boolean))] };
}

// دفعات ≤ chunkItems مادة، كلٌّ بقفلها ومعاملتها وتحققها. فشل دفعة لا يوقف البقية.
async function runChunks({ rpc, io, cards, rows, mapResult, feedByGuid, modesLoaded, apply, maxBatch, token, chunkItems }) {
  const reportsByCode = new Map();
  const batches = [];
  let i = 0;
  for (const chunk of chunkRows(rows, chunkItems)) {
    const target = createEdariPriceTarget({ io: primedIo(io, cards), mapping: MAPPING });
    let rep;
    try {
      rep = await runPriceWrite({ modes: modesLoaded.modes, target, lease: createSupabaseWriteLease({ rpc }), rows: chunk, mapResult, token: `${token}-${i++}`, apply, maxBatch });
    } catch (err) {
      rep = { status: "cycle_error", error: String((err && err.message) || err), audit: [], mismatches: [], skipped: [] };
    }
    batches.push({ status: rep.status, toWrite: rep.toWrite || 0, written: rep.written || 0, batchId: rep.writeBatchId || null, error: rep.error || null });
    for (const r of chunk) reportsByCode.set(mapRowCode(feedByGuid.get(lc(r.item_guid)) || r), rep);
  }
  return { reportsByCode, batches };
}

// دورة واحدة. full = مقارنة شاملة (عند البدء وكل نصف ساعة) وإلا المعلّق وحده.
async function syncQueueCycle({ rpc, io, modesLoaded, apply, maxBatch = 200, token, full = false, exclusions = (MAPPING.priceExclusions || {}).items || [], chunkItems = CHUNK_ITEMS }) {
  if (modesLoaded.state !== "ok" || workerRole(modesLoaded.modes, "prices_write", "edari") !== "produce") {
    return { status: "idle_not_active_target", modesState: modesLoaded.state };
  }
  const input = await loadCycleInput(rpc, full);
  if (input.idle) return { status: "idle_no_pending", pending: 0 };
  const { pending, feed, feedByGuid, codes } = input;
  let cards;
  try {
    cards = codes.length ? await io.readCards(codes) : [];
  } catch (err) {
    const results = pending.map((p) => ({ item_guid: p.item_guid, upto_id: p.upto_id, status: "retry", error: `EDARI_READ: ${String(err.message || err).slice(0, 300)}` }));
    if (apply && results.length) await rpc("edari_price_sync_report", { p_results: results });
    return { status: "edari_read_failed", error: String(err.message || err), pending: pending.length, reported: apply ? results.length : 0 };
  }
  const { rows, mapResult, screened } = prepareRows(feed, cards, { exclusions, currency: MAPPING.priceCurrency });
  if (!mapResult.ok) return { status: "identity_map_invalid", errors: mapResult.errors.slice(0, 10) };
  const { reportsByCode, batches } = await runChunks({ rpc, io, cards, rows, mapResult, feedByGuid, modesLoaded, apply, maxBatch, token, chunkItems });
  const results = itemOutcomes({ pending, feedByGuid, screened, reportsByCode, full });
  const reported = apply && results.length ? await rpc("edari_price_sync_report", { p_results: results }) : null;
  const allOk = batches.every((b) => OK_STATUSES.has(b.status) || b.status === "dry_run");
  return {
    status: allOk ? (apply ? "ok" : "dry_run") : "degraded",
    full, pending: pending.length, items: rows.length, batches, written: batches.reduce((a, b) => a + b.written, 0),
    screened, results: results.map((r) => ({ item_code: r.item_code, status: r.status, error: r.error || null })),
    audit: [...new Set(reportsByCode.values())].flatMap((r) => r.audit || []), reported,
  };
}

// صف المصدر ← رقم مادة الإداري: prepareRows يربط item_guid بـitem_code نفسه (edariId = code).
const mapRowCode = (row) => String(row.item_code || "").trim();

// العامل المقيم: يستطلع الطابور كل pollMs، ومقارنة شاملة عند البدء وكل fullEveryMs، ونبضة كل دقيقة.
// الأوضاع وعلم الكتابة يُقرآن في كل دورة: حذف apply-enabled.flag يحوّل العامل إلى تشغيل جاف فوراً (رجوع آمن).
// أي خطأ (انقطاع الشبكة/الإداري) لا يوقف الحلقة: تراجع متدرّج حتى دقيقة، والمعلّق يبقى في الطابور حتى يُكتب.
async function watchLoop({ getRpc, makeIo, loadModesNow, applyAllowed, log = () => {}, pollMs = 3000, fullEveryMs = 30 * 60 * 1000, heartbeatMs = 60 * 1000,
  maxRunMs = 24 * 60 * 60 * 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, maxBatch = 200, stop = () => false, yearScope = (x) => x }) {
  const started = now();
  let lastFull = 0, lastBeat = 0, backoff = 0, cycles = 0, lastSummary = null;
  while (!stop() && now() - started < maxRunMs) {
    const modesLoaded = loadModesNow();
    const role = modesLoaded.state === "ok" ? workerRole(modesLoaded.modes, "prices_write", "edari") : "idle";
    const apply = applyAllowed();
    let waitMs = pollMs;
    try {
      const rpc = await getRpc();
      if (role !== "produce") {
        lastSummary = { status: "idle_not_active_target", modesState: modesLoaded.state };
        waitMs = 30 * 1000;
      } else {
        const full = now() - lastFull >= fullEveryMs;
        const r = await syncQueueCycle({ ...yearScope({ rpc, io: makeIo(apply) }), modesLoaded, apply, maxBatch, token: `edari-price-watch-${started}-${cycles}`, full });
        if (full) lastFull = now();
        lastSummary = { status: r.status, full: Boolean(r.full), pending: r.pending, written: r.written || 0, at: new Date(now()).toISOString() };
        if (r.status !== "idle_no_pending") log({ cycle: cycles, apply, ...r, audit: undefined, screened: (r.screened || []).length, auditCount: (r.audit || []).length, auditSample: (r.audit || []).slice(0, 20) });
      }
      if (now() - lastBeat >= heartbeatMs) {
        await rpc("edari_price_sync_heartbeat", { p_state: { role, apply, pid: process.pid, startedAt: new Date(started).toISOString(), last: lastSummary } });
        lastBeat = now();
      }
      backoff = 0;
    } catch (err) {
      backoff = Math.min(60 * 1000, backoff ? backoff * 2 : 5000);
      waitMs = backoff;
      log({ cycle: cycles, error: String((err && err.message) || err).slice(0, 500), retryInMs: backoff });
    }
    cycles += 1;
    for (let t = 0; t < waitMs && !stop(); t += 1000) await sleep(Math.min(1000, waitMs - t));
  }
  return { status: "watch_ended", cycles, last: lastSummary };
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

// جلسة Supabase مقيمة: تسجيل دخول واحد، يُعاد عند 40 دقيقة أو عند رفض 401 (الطلب المرفوض لم يُنفَّذ فإعادته آمنة).
// بيانات الهوية تُنقل من البيئة إلى الذاكرة ثم تُمسح من البيئة.
function createResidentRpc({ env = process.env, signIn = supabaseRpcFromEnv, now = Date.now, maxAgeMs = 40 * 60 * 1000 } = {}) {
  const keys = ["TOBACCO_SUPABASE_PUBLIC_KEY", "ACCOUNTING_WORKER_EMAIL", "ACCOUNTING_WORKER_PASSWORD"];
  const identity = { SUPABASE_URL: env.SUPABASE_URL };
  for (const k of keys) { identity[k] = env[k]; delete env[k]; }
  let inner = null, signedAt = 0;
  const fresh = async () => { inner = await signIn(identity); signedAt = now(); };
  return async () => {
    if (!inner || now() - signedAt > maxAgeMs) await fresh();
    return async (name, a) => {
      if (!inner || now() - signedAt > maxAgeMs) await fresh();
      try { return await inner(name, a); }
      catch (err) {
        if (!/HTTP 401/.test(String(err && err.message))) throw err;
        await fresh();
        return inner(name, a);
      }
    };
  };
}

// قفل نسخة واحدة للعامل المقيم (المهمة نفسها IgnoreNew، وهذا حماية إضافية من تشغيل يدوي موازٍ).
function acquireWatchLock(file, { pid = process.pid, alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } } } = {}) {
  try {
    fs.writeFileSync(file, String(pid), { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const other = Number(String(fs.readFileSync(file, "utf8")).trim());
    if (other && other !== pid && alive(other)) return false;
    fs.writeFileSync(file, String(pid));
    return true;
  }
}

// إيقاف المهمة (Stop-ScheduledTask) يقتل المشغّل وحده ويترك العامل حياً بلا مهمة تراه: العامل يراقب أبويه
// (--parent-pids) ويخرج إن مات أحدهما، فتعيده المهمة في موعدها التالي. EPERM = حي (عملية لحساب آخر).
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === "EPERM"; }
}
function parentGone(pids, alive = pidAlive) {
  return pids.some((p) => !alive(p));
}
function parsePids(text) {
  return String(text || "").split(",").map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n > 0);
}

// السنة النشطة بعد 2026: --identity و--links إلزاميان؛ بلا أحدهما يتوقف العامل ولا يكتب.
function yearScopeFor(arg) {
  const year = loadFiscalYears().active;
  if (year === BARE_ID_YEAR) return (x) => x;
  const json = (k) => { if (!arg(k)) throw new Error(`--${k} required for ${year}`); return JSON.parse(fs.readFileSync(arg(k), "utf8").replace(/^\uFEFF/, "")); };
  const map = json("identity");
  const identity = createYearIdentity({ year, identityRows: Array.isArray(map) ? map : map.rows || [], links: json("links") });
  return ({ rpc, io }) => yearPriceScope({ identity, rpc, io });
}

async function watchMain(argv, arg) {
  const stateDir = arg("state-dir");
  if (!stateDir) throw new Error("--watch needs --state-dir");
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = path.join(stateDir, "watch.lock");
  if (!acquireWatchLock(lock)) return { status: "watch_already_running" };
  const flag = arg("apply-flag", path.join(stateDir, "apply-enabled.flag"));
  const wantApply = argv.includes("--apply");
  const modesPath = arg("modes", DEFAULT_PATH);
  const levels = [MAPPING.priceLevels.wholesale, MAPPING.priceLevels.retail].filter(Boolean);
  const maxBatch = Math.min(200, Number(arg("max", 200)));
  const logLine = (o) => {
    const f = path.join(stateDir, `watch-${new Date().toISOString().slice(0, 7)}.log`);
    try { fs.appendFileSync(f, `${new Date().toISOString()} ${JSON.stringify(o)}\n`); } catch { /* السجل لا يوقف العامل */ }
  };
  const getRpc = createResidentRpc();
  // بوابة النشر ترفع deploying.flag وتنتظر خمول المهام: العامل يخرج قبل الدورة التالية، والمهمة تعيده بعد النشر.
  const deployFlag = arg("deploy-flag", path.join(process.env.ProgramData || "C:\\ProgramData", "OZK-TOBACCO", "DeployGate", "deploying.flag"));
  let stopping = false;
  const parents = parsePids(arg("parent-pids"));
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => { stopping = true; });
  logLine({ event: "watch_start", pid: process.pid, wantApply, parents });
  try {
    const out = await watchLoop({
      getRpc, yearScope: yearScopeFor(arg),
      makeIo: (apply) => createLivePsIo(arg("alias"), { apply, maxBatch, levels }),
      loadModesNow: () => loadModes(modesPath, loadEdariAccess()),
      applyAllowed: () => wantApply && fs.existsSync(flag),
      log: logLine,
      pollMs: Math.max(1000, Number(arg("poll-ms", 3000))),
      maxRunMs: Math.max(1, Number(arg("watch-minutes", 1440))) * 60 * 1000,
      maxBatch,
      stop: () => stopping || fs.existsSync(deployFlag) || (parents.length > 0 && parentGone(parents)),
    });
    logLine({ event: "watch_end", ...out });
    return out;
  } finally {
    try { if (String(fs.readFileSync(lock, "utf8")).trim() === String(process.pid)) fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  if (argv.includes("--watch")) return watchMain(argv, arg);
  const apply = argv.includes("--apply");
  const maxBatch = Math.min(200, Number(arg("max", 200)));
  const modesLoaded = loadModes(arg("modes", DEFAULT_PATH), loadEdariAccess());
  const role = modesLoaded.state === "ok" ? workerRole(modesLoaded.modes, "prices_write", "edari") : "idle";
  // الإداري ظلّ: دليل قراءة فقط (لا قفل ولا كتابة، و--apply يُتجاهل)، يُسجَّل بحساب العامل.
  if (role === "shadow") {
    const rpc = await supabaseRpcFromEnv();
    const io = createLivePsIo(arg("alias"), { apply: false, maxBatch, levels: [MAPPING.priceLevels.wholesale, MAPPING.priceLevels.retail].filter(Boolean) });
    const ev = await shadowEvidenceCycle({ ...yearScopeFor(arg)({ rpc, io }), modesLoaded, record: !argv.includes("--no-record") });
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
  const report = await runCycle({ ...yearScopeFor(arg)({ rpc, io }), modesLoaded, apply, maxBatch, token: `edari-price-${Date.now()}-${process.pid}` });
  const out = arg("report");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  return { status: report.status, planned: report.planned, toWrite: report.toWrite, written: report.written, mismatches: (report.mismatches || []).length, screened: (report.screened || []).length, error: report.error || null };
}

if (require.main === module) {
  main(process.argv.slice(2)).then((s) => console.log(JSON.stringify(s)), (e) => { console.error(e.message); process.exit(2); });
}
module.exports = { PS_READ_TIMEOUT_MS, PS_WRITE_TIMEOUT_MS, CHUNK_ITEMS, createLivePsIo, prepareRows, runCycle, shadowEvidenceCycle, primedIo, itemOutcomes, syncQueueCycle, watchLoop, createResidentRpc, acquireWatchLock, parentGone, parsePids, main, supabaseRpcFromEnv };
