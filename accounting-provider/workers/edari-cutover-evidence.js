"use strict";
// دليل الظل للمجالات التي لا يغطيها عامل الظل الدوري (edari-shadow-run يغطي items_prices_read وstock وreceivables فقط):
//   invoices        ← مطابقة المستندات بين الأمين والإداري (movement-reconcile: bills)
//   supabase_sync   ← مطابقة أرصدة الصناديق (movement-reconcile: cash)
//   reports_profit  ← مطابقة الربح اليومي يوماً بيوم (profit-compare.json)
// بدونه لا تستطيع accounting_provider_resolve_switch تبديل هذه المجالات أبداً (لا نتيجة ظل = no_shadow_period
// أو shadow_not_clean_enough)، فلا تنتقل الطباعة والأرشفة (تتبع الفواتير) ولا تقارير الموقع.
//
// لا يقرر شيئاً: يسجّل نتيجة كل مجال كما هي عبر accounting_shadow_record_run بحساب العامل، والقاعدة تحكم
// (ترفض مجالاً بلا ظل إداري، وأي فرق يمنع التبديل في كامل فترة الظل بعد الهجرة 38).
// يرفض قبل أي اتصال: ملف ناقص، قراءتان متباعدتان (> 15 دقيقة) أو قديمتان (> 30 دقيقة)، أو جهة فارغة؛
// فالفراغ ليس «صفر فرق» ولا يُسجَّل دليلاً.
//
//   node accounting-provider/workers/edari-cutover-evidence.js --reconcile <movement-reconcile.json>
//        [--profit <profit-compare.json>] --report <out.json> [--dry-run 1] [--only invoices[,supabase_sync,...]]
//   --only: يسجّل المجالات المسمّاة وحدها (مثلاً invoices عند مطابقة نقطة التجميد، كي لا يُسجَّل فرق صناديق
//   تاريخي على supabase_sync). مجال مسمّى غير موجود في الأدلة ⇒ رفض قبل أي اتصال؛ ما لا يُسجَّل لا يُكتب.
//   البيئة (للتسجيل فقط): TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD.
//
// profit-compare.json = { schema: "ozk.edari-profit-compare.v1", ameenReadAt, edariReadAt,
//   days: [{ date, ameen: {sales_gross, sales_cost, discounts, sales_extras, returns, returns_cost, net_sales, net_cost,
//                            gross_profit, expenses, net_profit}, edari: {...نفس الحقول} }] }
// كل الحقول تُقارن، الكلفة ضمناً؛ لا حقل يُستثنى.

const fs = require("fs");
const path = require("path");

const MAX_AGE_MS = 30 * 60 * 1000;
const MAX_SKEW_MS = 15 * 60 * 1000;
const FUTURE_SLACK_MS = 60 * 1000;
// كل ما يدخل الربح المنشور ونتيجته، بأسماء ملخص الأمين (tools/daily-profit-lib.ps1) ومحوّل الإداري (getDailyProfit) نفسها:
// المصروفات والإضافات تغيّر الربح الصافي، فتطابق المبيعات والكلفة وحدهما لا يثبت تطابق النتيجة (Codex على 3e2144de).
const PROFIT_FIELDS = Object.freeze([
  "sales_gross", "sales_cost", "discounts", "sales_extras", "returns", "returns_cost",
  "net_sales", "net_cost", "gross_profit", "expenses", "net_profit",
]);
const SAMPLE_LIMIT = 50;
const s = (v) => (v == null ? "" : String(v).trim());

function bad(msg) {
  const e = new Error(`cutover evidence: ${msg}`);
  e.code = "EVIDENCE_REFUSED";
  return e;
}

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); }
  catch (err) { throw bad(`${what} ${err && err.code === "ENOENT" ? "missing" : "unreadable"}`); }
}

function assertTimes(what, a, e, now) {
  const ta = Date.parse(s(a)), te = Date.parse(s(e));
  if (!Number.isFinite(ta) || !Number.isFinite(te)) throw bad(`${what}: ameenReadAt and edariReadAt required`);
  for (const t of [ta, te]) {
    if (t > now + FUTURE_SLACK_MS) throw bad(`${what}: read time in the future`);
    if (now - t > MAX_AGE_MS) throw bad(`${what}: stale (older than 30 minutes)`);
  }
  if (Math.abs(ta - te) > MAX_SKEW_MS) throw bad(`${what}: ameen/edari reads ${Math.round(Math.abs(ta - te) / 1000)}s apart`);
}

// نتيجة movement-reconcile ← مجالان. الفئات كلها تُعدّ فروقاً (ولا شيء يُستثنى).
function fromReconcile(rec, now) {
  if (!rec || typeof rec !== "object" || !rec.problems || !rec.counts || !rec.bills || !rec.cash) throw bad("reconcile: not a movement-reconcile result");
  assertTimes("reconcile", rec.meta && rec.meta.ameenReadAt, rec.meta && rec.meta.edariReadAt, now);
  if (!(rec.counts.ameenBills > 0) || !(rec.counts.edariBills > 0)) throw bad("reconcile: no bills on one side (empty is not evidence)");
  const cashRows = (rec.counts.matchedCash || 0) + rec.cash.diff.length + rec.cash.ameenOnly.length + rec.cash.edariOnly.length;
  if (!(cashRows > 0)) throw bad("reconcile: no cash rows (empty is not evidence)");
  const p = rec.problems;
  const invByKind = {
    "invoice:ameen_only": p.ameenOnly, "invoice:edari_only": p.edariOnly, "invoice:duplicate_in_edari": p.duplicateInEdari,
    "invoice:duplicate_in_ameen": p.duplicateInAmeen, "invoice:diff": p.billDiff, "invoice:untagged_in_edari": p.edariUntagged,
    "invoice:review": p.review,
  };
  const invSample = [
    ...rec.bills.ameenOnly.map((x) => ({ kind: "ameen_only", ...x })), ...rec.bills.edariOnly.map((x) => ({ kind: "edari_only", ...x })),
    ...rec.bills.duplicateInEdari.map((x) => ({ kind: "duplicate_in_edari", ...x })), ...rec.bills.diff.map((x) => ({ kind: "diff", ...x })),
    ...rec.bills.edariUntagged.map((x) => ({ kind: "untagged_in_edari", ...x })), ...rec.bills.review.map((x) => ({ kind: "review", ...x })),
  ];
  const cashByKind = { "cash:diff": rec.cash.diff.length, "cash:ameen_only": rec.cash.ameenOnly.length, "cash:edari_only": rec.cash.edariOnly.length };
  const cashSample = [
    ...rec.cash.diff.map((x) => ({ kind: "diff", ...x })), ...rec.cash.ameenOnly.map((x) => ({ kind: "ameen_only", ...x })),
    ...rec.cash.edariOnly.map((x) => ({ kind: "edari_only", ...x })),
  ];
  return {
    invoices: summarize(invByKind, invSample, { ameenBills: rec.counts.ameenBills, edariBills: rec.counts.edariBills, matched: rec.counts.matchedBills }),
    supabase_sync: summarize(cashByKind, cashSample, { rows: cashRows, matched: rec.counts.matchedCash || 0 }),
  };
}

function fromProfit(doc, now, epsilon) {
  if (!doc || doc.schema !== "ozk.edari-profit-compare.v1" || !Array.isArray(doc.days)) throw bad("profit: unknown schema");
  assertTimes("profit", doc.ameenReadAt, doc.edariReadAt, now);
  if (!doc.days.length) throw bad("profit: no days (empty is not evidence)");
  const seen = new Set();
  const byKind = {};
  const sample = [];
  for (const d of doc.days) {
    const date = s(d && d.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad(`profit: bad date ${date}`);
    if (seen.has(date)) throw bad(`profit: duplicate date ${date}`);
    seen.add(date);
    // غياب الطرف أو القيمة (null، فراغ، نص) ليس صفراً: Number(null) = 0 كان يجعل يوماً بلا مقارنة دليلاً نظيفاً.
    const isSide = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
    if (!isSide(d.ameen) || !isSide(d.edari)) throw bad(`profit: ${date} missing ameen or edari side`);
    for (const f of PROFIT_FIELDS) {
      const ra = d.ameen[f], re = d.edari[f];
      if (typeof ra !== "number" || typeof re !== "number" || !Number.isFinite(ra) || !Number.isFinite(re)) throw bad(`profit: ${date} ${f} missing on one side`);
      const a = ra, e = re;
      if (Math.abs(a - e) > epsilon) {
        byKind[`profit:${f}`] = (byKind[`profit:${f}`] || 0) + 1;
        sample.push({ date, field: f, ameen: a, edari: e });
      }
    }
  }
  return { reports_profit: summarize(byKind, sample, { days: doc.days.length }) };
}

function summarize(byKind, sample, counts) {
  const clean = Object.fromEntries(Object.entries(byKind).filter(([, n]) => n > 0));
  const total = Object.values(clean).reduce((a, n) => a + n, 0);
  return { total, byKind: clean, sample: sample.slice(0, SAMPLE_LIMIT), counts };
}

// يبني الأدلة ثم (إن لم يكن تشغيلاً جافاً) يسجّلها. rpc(name, args) بحساب العامل.
// getRpc لا يُستدعى إلا بعد قبول الأدلة، فملف مرفوض لا يسجّل الدخول أصلاً.
async function recordCutoverEvidence({ reconcile, profit = null, epsilon = 0.01, getRpc = null, dryRun = false, now = Date.now(), only = null }) {
  let evidence = { ...fromReconcile(reconcile, now), ...(profit ? fromProfit(profit, now, epsilon) : {}) };
  if (only) {
    const wanted = [...new Set(only)];
    if (!wanted.length) throw bad("--only: no domain named");
    const missing = wanted.filter((d) => !Object.prototype.hasOwnProperty.call(evidence, d));
    if (missing.length) throw bad(`--only: no evidence for ${missing.join(",")}`);
    evidence = Object.fromEntries(wanted.map((d) => [d, evidence[d]]));
  }
  let rpc = null;
  if (!dryRun) {
    if (typeof getRpc !== "function") throw bad("worker identity required to record");
    rpc = await getRpc();
  }
  const report = { schema: "ozk.edari-cutover-evidence.v1", at: new Date(now).toISOString(), dryRun: !!dryRun, domains: {} };
  for (const [domain, ev] of Object.entries(evidence)) {
    const entry = { total: ev.total, byKind: ev.byKind, counts: ev.counts, sample: ev.sample };
    if (dryRun) entry.status = "dry_run";
    else {
      try {
        entry.runId = await rpc("accounting_shadow_record_run", { p_domain: domain, p_total: ev.total, p_by_kind: ev.byKind, p_sample: ev.sample });
        entry.status = "recorded";
      } catch (err) {
        entry.status = "record_failed";
        entry.error = String((err && (err.code || err.message)) || err).slice(0, 300);
      }
    }
    report.domains[domain] = entry;
  }
  report.clean = Object.values(report.domains).every((d) => d.total === 0);
  report.status = Object.values(report.domains).some((d) => d.status === "record_failed") ? "error" : "ok";
  return report;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k) || i + 1 >= argv.length) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  if (!out.reconcile || !out.report) throw new Error("usage: --reconcile <file> [--profit <file>] --report <file> [--dry-run 1] [--only <domain,...>]");
  return out;
}

async function main(argv, { getRpc } = {}) {
  const a = parseArgs(argv);
  const dryRun = a["dry-run"] === "1";
  const report = await recordCutoverEvidence({
    reconcile: readJson(a.reconcile, "reconcile"),
    profit: a.profit ? readJson(a.profit, "profit") : null,
    dryRun,
    only: a.only == null ? null : a.only.split(",").map((d) => d.trim()).filter(Boolean),
    getRpc: getRpc || (() => require("./edari-price-live").supabaseRpcFromEnv()),
  });
  fs.mkdirSync(path.dirname(path.resolve(a.report)), { recursive: true });
  fs.writeFileSync(a.report, JSON.stringify(report, null, 1));
  return report;
}

if (require.main === module) {
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then((r) => {
    const brief = Object.fromEntries(Object.entries(r.domains).map(([d, e]) => [d, { total: e.total, status: e.status }]));
    console.log(JSON.stringify({ status: r.status, clean: r.clean, domains: brief }));
    process.exit(r.status === "ok" && r.clean ? 0 : 2);
  }, (e) => { console.error(e.message); process.exit(1); });
}

module.exports = { recordCutoverEvidence, fromReconcile, fromProfit, main, PROFIT_FIELDS };
