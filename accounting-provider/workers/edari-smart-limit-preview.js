"use strict";
// معاينة قراءة فقط لأثر تصنيف دفتر الإداري على الحد الائتماني الذكي، قبل اعتماد mapping.lineKinds.verified.
// لا تتصل بأي شيء ولا تكتب إلا ملف الناتج: تقرأ لقطة إداري محفوظة (مجلد snapshots للناشر) ومجلد تشغيل الناشر
// نفسه (runs\<stamp>: balance-report.json وcustomer-invoices.json)، ثم تبني دفتر الحركات بالتصنيف في الذاكرة وحدها
// (verified=true مؤقتاً داخل هذه العملية فقط، الإعداد على القرص لا يتغيّر) وتشغّل محرك الموقع نفسه
// (src/customer-intelligence.js) مرتين:
//   current : قاعدة ما قبل 2026-12-13 — نقل الدين الدائن تسوية (FIFO) لا دفعة.
//   policy  : سياسة المالك 2026-12-13 — نقل الدين الدائن سداد كالدفعة النقدية (المحرك الحالي كما هو).
// الناتج لكل زبون: الرصيد، والحالة الآلية، وحالة الحد الذكي وقيمته في القاعدتين، وسبب الفرق.
//
//   node accounting-provider/workers/edari-smart-limit-preview.js --snapshot <مجلد لقطة> --run <مجلد تشغيل الناشر>
//        --identity <identity-approved.json> --out <ملف JSON> [--opening-vouchers 10960,10999] [--line-overrides <ملف JSON>]
//
// ملف --line-overrides: مصفوفة {date, accountCode, side, amountUsd, kind} (أو {rows: [...]})، يمسّ أسطر السندات غير
// المحسومة وحدها (lib/edari-line-kinds.js). الناتج فيه أسماء الزبائن وأرصدتهم: يبقى على الجهاز ولا يدخل المستودع.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { produceReports } = require("./edari-report-producer");
const MAPPING = require(activeMappingFile());

const REPO = path.join(__dirname, "..", "..");
const s = (v) => String(v == null ? "" : v).trim();
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));

function loadEngine() {
  const context = vm.createContext({ window: {}, Date, Number, String, Math, Object, Array, Map, Set, JSON, Infinity, isNaN, console, Intl });
  for (const rel of ["src/telegram-format.js", "src/customer-intelligence.js"]) {
    vm.runInContext(fs.readFileSync(path.join(REPO, rel), "utf8"), context, { filename: rel });
  }
  const engine = context.window.ozkCustomerIntelligence;
  if (!engine) throw new Error("customer-intelligence.js did not expose ozkCustomerIntelligence");
  return engine;
}

// قاعدة ما قبل السياسة: السطر الدائن debt_transfer كان تسوية؛ adjustment له الأثر نفسه في المحرك (SETTLE).
function withCurrentRule(movementsReport) {
  let rewritten = 0;
  const items = movementsReport.items.map((item) => ({
    ...item,
    movements: (item.movements || []).map((m) => {
      if (m.lineKind !== "debt_transfer" || !(Number(m.credit) > 0)) return m;
      rewritten++;
      return { ...m, lineKind: "adjustment" };
    }),
  }));
  return { report: { ...movementsReport, items }, rewritten };
}

function smartOf(row) {
  const smart = row?.factors?.smart || null;
  return { autoStatus: row?.auto_status ?? null, smartStatus: smart?.status ?? null, smartLimit: smart?.limit ?? null };
}

function diffReason(a, b) {
  if (!a || !b) return a ? "missing_in_policy" : "missing_in_current";
  const out = [];
  if (a.smartStatus !== b.smartStatus) out.push("status");
  if (a.smartLimit !== b.smartLimit) out.push("limit");
  if (a.autoStatus !== b.autoStatus) out.push("auto_status");
  return out.join("+");
}

async function smartLimitPreview({ snapshotDir, runDir, identityRows, openingVouchers = [], lineOverrides = [], mapping = MAPPING, engine = loadEngine() } = {}) {
  const balances = readJson(path.join(runDir, "balance-report.json"));
  const invoices = readJson(path.join(runDir, "customer-invoices.json"));
  const date = s(balances?.summary?.reportDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("balance-report.json has no summary.reportDate");
  const manifest = readJson(path.join(snapshotDir, "manifest.json"));
  const snapAt = Date.parse(manifest.finishedAt || manifest.startedAt);
  if (!Number.isFinite(snapAt)) throw new Error("snapshot manifest has no time");

  const previewMapping = {
    ...mapping,
    // أسطر المالك تُمرَّر هنا في الذاكرة، فلا بصمة ملف (overridesSha256) تخص الناشر.
    lineKinds: { ...mapping.lineKinds, verified: true, evidence: "smart-limit-preview (in memory only)", overridesSha256: null, openingVouchers, lineOverrides },
  };
  const res = await produceReports({ snapshotDir, identityRows, date, mapping: previewMapping, now: snapAt });
  if (!res.movements.ok) throw new Error(`movements not ok: ${JSON.stringify((res.movements.problems || []).slice(0, 5))}`);

  const accountsFile = path.join(snapshotDir, "accounts_raw.json");
  const accountsRaw = fs.existsSync(accountsFile) ? readJson(accountsFile) : [];
  const createdAt = new Date(snapAt).toISOString();
  const now = new Date(snapAt + 60 * 1000);
  const balancesReport = { report_date: date, created_at: createdAt, summary: balances.summary, items: balances.items };
  const invoicesReport = { report_date: date, created_at: createdAt, summary: invoices.summary, items: invoices.items };
  const movementsReport = { report_date: date, created_at: createdAt, summary: res.movements.summary, items: res.movements.items };

  const kinds = {};
  for (const item of movementsReport.items) for (const m of item.movements || []) {
    const k = `${m.lineKind || "none"}:${Number(m.credit) > 0 ? "credit" : "debit"}`;
    const e = kinds[k] || (kinds[k] = { count: 0, usd: 0 });
    e.count++; e.usd += Number(m.credit) > 0 ? Number(m.credit) : Number(m.debit) || 0;
  }
  for (const e of Object.values(kinds)) e.usd = Math.round(e.usd * 100) / 100;

  const current = withCurrentRule(movementsReport);
  const runs = {};
  for (const [name, report] of [["current", current.report], ["policy", movementsReport]]) {
    const result = engine.build({ invoicesReport, balancesReport, movementsReport: report, creditLimits: [], creditHistory: [], now });
    runs[name] = { result, snap: engine.buildCreditSnapshots(result) };
  }

  const names = new Map(runs.policy.result.customers.map((c) => [s(c.customerGuid).toLowerCase(), s(c.customerName)]));
  for (const i of balances.items || []) {
    const g = s(i.customerGuid).toLowerCase();
    if (g && !names.get(g)) names.set(g, s(i.name));
  }
  const codes = new Map((balances.items || []).map((i) => [s(i.customerGuid).toLowerCase(), s(i.accountCode)]));
  // المحرك يقبل معرّفاً UUID وحده: طرف إداري غير مربوط (edari-party:<id>) خارج الحد الذكي كلياً؛ يُعدّ هنا للعلم.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const nonUuid = res.movements.items.filter((i) => !UUID.test(s(i.customerGuid).toLowerCase()));
  const outsideEngine = {
    customers: nonUuid.length,
    withMovements: nonUuid.filter((i) => (i.movements || []).length).length,
    debitBalanceUsd: Math.round(nonUuid.reduce((t, i) => t + Math.max(0, Number(i.closingBalance) || 0), 0) * 100) / 100,
    list: nonUuid.map((i) => ({ customerGuid: s(i.customerGuid), name: s(i.name), closingBalance: Number(i.closingBalance) || 0, movements: (i.movements || []).length }))
      .sort((a, b) => b.closingBalance - a.closingBalance),
  };
  const byGuid = (rows) => new Map(rows.map((r) => [s(r.customer_guid).toLowerCase(), r]));
  const cur = byGuid(runs.current.snap.rows);
  const pol = byGuid(runs.policy.snap.rows);
  const customers = [];
  for (const guid of new Set([...cur.keys(), ...pol.keys()])) {
    const a = cur.has(guid) ? smartOf(cur.get(guid)) : null;
    const b = pol.has(guid) ? smartOf(pol.get(guid)) : null;
    const row = pol.get(guid) || cur.get(guid);
    customers.push({
      customerGuid: guid, name: names.get(guid) || "", accountCode: codes.get(guid) || "",
      balance: row.balance, current: a, policy: b, changed: diffReason(a, b),
    });
  }
  customers.sort((x, y) => (y.changed ? 1 : 0) - (x.changed ? 1 : 0) || (Number(y.balance) || 0) - (Number(x.balance) || 0));
  const count = (rows, pick) => rows.reduce((acc, r) => { const k = pick(r) ?? "null"; acc[k] = (acc[k] || 0) + 1; return acc; }, {});
  const statusCounts = (snap) => count(snap.rows, (r) => r.factors?.smart?.status);
  return {
    schema: "ozk.edari-smart-limit-preview.v1",
    readOnly: true,
    snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile },
    reportDate: date,
    openingVouchers,
    lineOverrides: lineOverrides.length,
    debtTransferCreditLinesRewrittenForCurrent: current.rewritten,
    lineKinds: kinds,
    eligibility: {
      current: { eligible: runs.current.snap.eligible, reason: runs.current.snap.reason },
      policy: { eligible: runs.policy.snap.eligible, reason: runs.policy.snap.reason },
    },
    smartStatus: { current: statusCounts(runs.current.snap), policy: statusCounts(runs.policy.snap) },
    outsideEngine,
    // حسابات الموظفين المستبعدة من نقل الدين، بأسمائها من اللقطة نفسها لمراجعة المالك.
    employeeParties: (previewMapping.lineKinds.employeeParties || []).map((x) => {
      const seq = s(x && typeof x === "object" ? x.seq : x);
      return { seq, name: s((accountsRaw.find((a) => s(a.Seq) === seq) || {}).Name1) };
    }),
    changedCustomers: customers.filter((c) => c.changed).length,
    customers,
  };
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["snapshot", "run", "identity", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  return out;
}

async function main(argv) {
  const a = args(argv);
  const identity = readJson(a.identity);
  const overrides = a["line-overrides"] ? readJson(a["line-overrides"]) : [];
  const report = await smartLimitPreview({
    snapshotDir: a.snapshot,
    runDir: a.run,
    identityRows: Array.isArray(identity) ? identity : identity.rows || [],
    openingVouchers: a["opening-vouchers"] ? a["opening-vouchers"].split(",").map(s).filter(Boolean) : [],
    lineOverrides: Array.isArray(overrides) ? overrides : overrides.rows || [],
  });
  fs.writeFileSync(a.out, JSON.stringify(report, null, 2), "utf8");
  const brief = { ...report };
  delete brief.customers;
  process.stdout.write(JSON.stringify(brief) + "\n");
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });
}

module.exports = { smartLimitPreview, withCurrentRule, loadEngine };
