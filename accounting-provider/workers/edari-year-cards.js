"use strict";
// ينشر بطاقات سنتين ماليتين إلى صفحة الربط (الهجرة 75) من لقطتي قراءة. لا يكتب في الإداري، ولا يربط شيئاً.
//
//   node edari-year-cards.js --snapshot <dir> --snapshot <dir> [--apply]
//
// بلا --apply: عدّ فقط، بلا دخول وبلا شبكة. السنة من الـalias المكتوب في اللقطة، لا من اسم المجلد.
// السنتان تُبنيان كاملتين قبل أول إرسال: خطأ في إحداهما لا ينشر الأخرى وحدها. لا تُطبع أسماء ولا أرصدة.

const fs = require("fs");
const path = require("path");
const { loadFiscalYears, yearForAlias } = require("../lib/fiscal-year");
const { SCHEMA: LINKS_SCHEMA } = require("../lib/year-identity");
const { yearCards, closingActivity, stockRows } = require("../adapters/edari-odbc/year-cards");
const { supabaseRpcFromEnv } = require("./edari-report-publisher");

const QUERIES = ["items_raw", "item_groups_raw", "accounts_raw", "masters_raw", "stock_by_store"];
// السنة الأقدم وحدها: دفترها ورؤوس فواتيرها لآخر دفعة وفاتورة وحركة.
const CLOSING_QUERIES = ["ledger_raw", "invoice_heads_raw"];

function readSnapshot(dir, { now = Date.now(), maxAgeMinutes = 30 } = {}) {
  const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8").replace(/^\uFEFF/, ""));
  const manifest = json("manifest.json");
  const age = (now - Date.parse(manifest.finishedAt || "")) / 60000;
  if (!(age >= -5 && age <= maxAgeMinutes)) throw new Error("year cards: snapshot is not fresh or not finished");
  const raw = {};
  for (const q of [...QUERIES, ...(manifest.profile === "closing" ? CLOSING_QUERIES : [])]) {
    raw[q] = json(`${q}.json`);
    if (!manifest.queries || !manifest.queries[q] || manifest.queries[q].rows !== raw[q].length) throw new Error(`year cards: ${q} is incomplete`);
  }
  return { alias: manifest.alias, raw, takenAt: manifest.finishedAt };
}

async function run({ dirs, apply = false, linksOut = null, getRpc, now, config = loadFiscalYears() }) {
  if (dirs.length !== 2) throw new Error("year cards: two snapshots required");
  const built = dirs.map((d) => {
    const { alias, raw, takenAt } = readSnapshot(d, { now });
    const year = yearForAlias(alias, config);
    return { year, raw, takenAt };
  }).sort((a, b) => a.year - b.year);
  if (built[0].year === built[1].year) throw new Error("year cards: the two snapshots are the same year");
  // السنة الأقدم ترسل إقفالها، والأحدث افتتاحيها ما دامت قيد التأسيس.
  if (!built[0].raw.ledger_raw) throw new Error("year cards: the older year needs the closing snapshot");
  const mapping = JSON.parse(fs.readFileSync(path.join(__dirname, "../config", config.years[built[0].year].mapping), "utf8"));
  const years = built.map(({ year, raw, takenAt }, i) => {
    const { chart, status } = config.years[year], started = i === 1 && status !== "founding";
    // جرد السنة الجديدة يُقرأ قبل أول بيع فيها فقط: بعده لم تعد الكمية كمية الجرد.
    return { year, cards: yearCards(raw, year, chart, { openingLocked: started, activity: i === 0 ? closingActivity(raw, chart, mapping) : null }), stock: started ? null : stockRows(raw, year), stores: raw.masters_raw.filter((r) => Number(r.Type) === 2).map((r) => ({ num: String(r.Num), name: String(r.Name).trim() })), takenAt };
  });
  const out = { status: apply ? "published" : "dry_run", years: {} };
  const rpc = apply ? await getRpc() : null;
  for (const { year, cards, stock, stores, takenAt } of years) {
    const counts = {};
    for (const c of cards) counts[c.entity] = (counts[c.entity] || 0) + 1;
    out.years[year] = { ...counts, ...(rpc ? { server: await rpc("accounting_fiscal_cards_publish", { p_year: year, p_cards: cards }) } : {}) };
    if (stock) out.years[year].stock = { items: stock.length, withQty: stock.filter((r) => r.qty !== 0).length, ...(rpc ? { server: await rpc("accounting_fiscal_stock_publish", { p_year: year, p_taken_at: takenAt, p_stores: stores, p_rows: stock }) } : {}) };
  }
  // الربط المعتمد لعمّال السنة الجديدة (الأسعار، التقارير، الهواتف): معرّفات ورموز فقط، ملف محلي يُستبدل ذرّياً.
  if (rpc && linksOut) {
    const links = { schema: LINKS_SCHEMA, generatedAt: new Date(now || Date.now()).toISOString(), links: await rpc("accounting_fiscal_links_approved", {}) };
    fs.writeFileSync(`${linksOut}.tmp`, JSON.stringify(links));
    fs.renameSync(`${linksOut}.tmp`, linksOut);
    out.approvedLinks = links.links.length;
  }
  return out;
}

async function main(argv, env = process.env) {
  const dirs = argv.flatMap((a, i) => (a === "--snapshot" ? [argv[i + 1]] : []));
  return run({ dirs, apply: argv.includes("--apply"), linksOut: argv.includes("--links-out") ? argv[argv.indexOf("--links-out") + 1] : null, getRpc: () => supabaseRpcFromEnv(env) });
}

if (require.main === module) {
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then(
    (r) => { console.log(JSON.stringify(r)); },
    (e) => { console.error(String(e && e.message).slice(0, 300)); process.exitCode = 1; },
  );
}
module.exports = { readSnapshot, run, main };
