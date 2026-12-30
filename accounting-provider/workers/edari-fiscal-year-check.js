"use strict";
// فحص جاهزية سنة مالية قبل تفعيلها وبعده. قراءة وملفات محلية فقط: لا يفعّل، ولا يكتب، ولا شبكة.
//
//   node edari-fiscal-year-check.js --year 2027 --snapshot <لقطة cards لشركة السنة> --links <f> --no-balance <f> --tail <f> [--config <f>]... [--after]
//
// يخرج 0 حين تنجح كلها، و2 حين يبقى شرط ينتظر (pending) فقط، و1 عند أي فشل. لا تُطبع أسماء ولا أرصدة ولا هواتف.
// التوثيق: docs/ai/topics/fiscal-year-activation.md

const fs = require("fs");
const { loadFiscalYears, mappingFile, noBalanceList, yearForAlias } = require("../lib/fiscal-year");
const { SCHEMA: LINKS_SCHEMA, createYearIdentity } = require("../lib/year-identity");
const { SCHEMA: TAIL_SCHEMA } = require("../lib/previous-year-tail");
const { yearCards } = require("../adapters/edari-odbc/year-cards");
const { cardPhone } = require("../adapters/edari-odbc/print-source");
const { readSnapshot } = require("./edari-year-cards");

const text = (v) => String(v == null ? "" : v).trim();
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));

// دفتر السنة وصناديقها ومستودعاتها في mapping مقابل الشركة نفسها: معرّف أو رمز تغيّر بعد كتابة الملف يُكشف هنا، لا بأول فاتورة.
function mappingProblems(mapping, raw, chart) {
  const bad = [], accs = raw.accounts_raw, bySeq = new Map(accs.map((r) => [text(r.Seq), r])), byCode = new Map(accs.map((r) => [text(r.Num), r]));
  const under = (r, roots) => { const seen = new Set(); for (let m = r && text(r.Master); m && !seen.has(m); m = bySeq.has(m) ? text(bySeq.get(m).Master) : "") { if (roots.has(m)) return true; seen.add(m); } return false; };
  const cashRoots = new Set(chart.cash.map((g) => text(g.seq)));
  for (const [k, list] of Object.entries(mapping.accountMasters || {})) for (const id of list || []) if (!bySeq.has(text(id))) bad.push(`accountMasters.${k}: account ${id} does not exist`);
  for (const id of (mapping.accountMasters || {}).cash || []) if (bySeq.has(text(id)) && !under(bySeq.get(text(id)), cashRoots) && !cashRoots.has(text(id))) bad.push(`accountMasters.cash: ${id} is not under the cash group`);
  for (const code of (mapping.journalAdjustments || {}).discountAccountCodes || []) if (!byCode.has(text(code))) bad.push(`discount account code ${code} does not exist`);
  const grouped = new Set(((mapping.dailyMovement || {}).cashboxGroups || []).flatMap((g) => g.codes.map(text)));
  for (const code of grouped) if (!byCode.has(code) || !under(byCode.get(code), cashRoots)) bad.push(`cash box code ${code} is not a cash box`);
  const ignored = new Set(((mapping.dailyMovement || {}).ignoredCashCodes || []).map(text));
  const boxes = accs.filter((r) => under(r, cashRoots) && !accs.some((x) => text(x.Master) === text(r.Seq)) && !((mapping.accountMasters || {}).cash || []).map(text).includes(text(r.Seq)));
  for (const r of boxes) {
    if (!grouped.has(text(r.Num)) && !ignored.has(text(r.Num))) bad.push(`cash box ${text(r.Seq)} is in no report group`);
    if (!((mapping.customerInvoices || {}).nonCustomerParties || []).some((p) => text(p.seq) === text(r.Seq))) bad.push(`cash box ${text(r.Seq)} is not excluded from customers`);
  }
  for (const p of (mapping.customerInvoices || {}).nonCustomerParties || []) if (!boxes.some((r) => text(r.Seq) === text(p.seq))) bad.push(`non-customer party ${p.seq} is not a cash box`);
  const stores = new Map(raw.masters_raw.filter((r) => Number(r.Type) === 2).map((r) => [text(r.Num), text(r.Name)]));
  for (const n of stores.keys()) if (!(mapping.stores || {})[n]) bad.push(`warehouse ${n} is not in the mapping`);
  for (const n of [...Object.keys(mapping.stores || {}), ...(mapping.stockExcludedStores || [])]) if (!stores.has(text(n))) bad.push(`warehouse ${n} does not exist`);
  return bad;
}

// اسم شركة سنة مكتوب في إعداد جهاز (أداة A4، إعادة الطباعة، الطباعة التلقائية) يجب أن يكون السنة المطلوبة أو فارغاً.
function aliasProblems(file, alias) {
  const found = new Set();
  JSON.stringify(readJson(file), (k, v) => { if (typeof v === "string") for (const m of v.matchAll(/edari20\d\d/gi)) found.add(m[0].toLowerCase()); return v; });
  return [...found].filter((a) => a !== alias.toLowerCase());
}

function check({ year, snapshot, links, noBalance, tail, configs = [], after = false, config = loadFiscalYears(), now = Date.now() }) {
  const out = [], y = config.years[year];
  const add = (status, name, detail = "") => out.push({ status, name, detail: String(detail).slice(0, 400) });
  const attempt = (name, fn) => { try { const r = fn(); add(r && r.status ? r.status : "PASS", name, r && r.detail !== undefined ? r.detail : r || ""); } catch (e) { add("FAIL", name, e.message); } };
  if (!y) { add("FAIL", "year is registered", `${year} is not in fiscal-years.json`); return out; }
  attempt("year state", () => {
    if (after) { if (Number(config.active) !== Number(year)) throw new Error(`active year is ${config.active}`); return `${year} is the only active year`; }
    if (Number(config.active) === Number(year)) return "already active";
    return `active year is still ${config.active}`;
  });
  for (const p of y.pending || []) add("PENDING", "condition", p);
  let raw = null, mapping = null;
  attempt("mapping file", () => { mapping = readJson(mappingFile(year, config)); return y.mapping; });
  attempt("company cards and chart", () => {
    const s = readSnapshot(snapshot, { now });
    if (yearForAlias(s.alias, config) !== Number(year)) throw new Error(`snapshot is of ${s.alias}`);
    const cards = yearCards(s.raw, year, y.chart, { openingLocked: true }), n = {};
    for (const c of cards) n[c.entity] = (n[c.entity] || 0) + 1;
    raw = s.raw;
    return JSON.stringify(n);
  });
  if (raw && mapping) {
    attempt("mapping matches the company", () => { const bad = mappingProblems(mapping, raw, y.chart); if (bad.length) throw new Error(bad.join("; ")); return "books, boxes, warehouses and accounts"; });
    attempt("customer phones", () => {
      const customers = new Set(y.chart.parties.filter((p) => p.kind === "customer").map((p) => text(p.seq))), list = raw.accounts_raw.filter((r) => customers.has(text(r.Master)));
      const filled = list.filter((r) => text(r.Address)), ok = filled.filter((r) => cardPhone(r.Address));
      return `${list.length} customers, ${ok.length} valid phones, ${filled.length - ok.length} not a phone (hidden in print), ${list.length - filled.length} empty`;
    });
  }
  attempt("approved links file", () => {
    if (!links || !fs.existsSync(links)) return { status: "PENDING", detail: "not written yet (no published cards run after the approval)" };
    const l = readJson(links);
    if (l.schema !== LINKS_SCHEMA) throw new Error(`${LINKS_SCHEMA} required`);
    if (!(now - Date.parse(l.generatedAt) < 86400000)) throw new Error("older than one day");
    createYearIdentity({ year: Number(year), identityRows: [], links: l });
    const mine = l.links.filter((x) => Number(x.to_year) === Number(year));
    if (!mine.length) return { status: "PENDING", detail: "no approved link yet" };
    return `${mine.length} approved links`;
  });
  attempt("no-balance accounts", () => {
    if (!noBalance || !fs.existsSync(noBalance)) throw new Error("file missing");
    let list;
    try { list = noBalanceList(readJson(noBalance), Number(year)); } catch (e) { if (e.code === "FISCAL_NO_BALANCE_LIST_MISSING") return { status: "PENDING", detail: e.message }; throw e; }
    const known = raw ? new Set(raw.accounts_raw.map((r) => text(r.Seq))) : null, lost = known ? list.filter((x) => !known.has(text(x))) : [];
    if (lost.length) throw new Error(`accounts ${lost.join(", ")} do not exist in ${year}`);
    return `${list.length} accounts`;
  });
  attempt("previous year tail", () => {
    if (!tail || !fs.existsSync(tail)) return { status: "PENDING", detail: "not built yet (after the final closing snapshot)" };
    const t = readJson(tail);
    if (t.schema !== TAIL_SCHEMA || Number(t.year) !== Number(year) - 1) throw new Error(`tail of ${Number(year) - 1} required`);
    return `built ${t.builtAt}`;
  });
  for (const f of configs) attempt(`device config ${f.split(/[\\/]/).slice(-2).join("/")}`, () => {
    if (!fs.existsSync(f)) return "not on this device";
    const other = aliasProblems(f, y.alias);
    if (!other.length) return "no other year named";
    // قبل التفعيل الاسم القديم صحيح ما دامت سنته نشطة: يُذكر كخطوة، وبعده فشل.
    if (after) throw new Error(`names ${other.join(", ")}`);
    return { status: "PENDING", detail: `names ${other.join(", ")}: remove it at the switch` };
  });
  return out;
}

const exitCode = (rows) => (rows.some((r) => r.status === "FAIL") ? 1 : rows.some((r) => r.status === "PENDING") ? 2 : 0);

if (require.main === module) {
  const argv = process.argv.slice(2), arg = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : null; };
  try {
    const rows = check({ year: arg("year"), snapshot: arg("snapshot"), links: arg("links"), noBalance: arg("no-balance"), tail: arg("tail"), configs: argv.flatMap((a, i) => (a === "--config" ? [argv[i + 1]] : [])), after: argv.includes("--after") });
    for (const r of rows) console.log(`${r.status.padEnd(7)} ${r.name}${r.detail ? `: ${r.detail}` : ""}`);
    process.exitCode = exitCode(rows);
    console.log(`RESULT ${["READY", "FAILED", "WAITING"][process.exitCode]}`);
  } catch (e) { console.error(String(e && e.message).slice(0, 300)); process.exitCode = 1; }
}
module.exports = { check, exitCode, mappingProblems };
