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
const { yearCards } = require("../adapters/edari-odbc/year-cards");
const { supabaseRpcFromEnv } = require("./edari-report-publisher");

const QUERIES = ["items_raw", "item_groups_raw", "accounts_raw", "masters_raw"];

function readSnapshot(dir, { now = Date.now(), maxAgeMinutes = 30 } = {}) {
  const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8").replace(/^\uFEFF/, ""));
  const manifest = json("manifest.json");
  const age = (now - Date.parse(manifest.finishedAt || "")) / 60000;
  if (!(age >= -5 && age <= maxAgeMinutes)) throw new Error("year cards: snapshot is not fresh or not finished");
  const raw = {};
  for (const q of QUERIES) {
    raw[q] = json(`${q}.json`);
    if (!manifest.queries || !manifest.queries[q] || manifest.queries[q].rows !== raw[q].length) throw new Error(`year cards: ${q} is incomplete`);
  }
  return { alias: manifest.alias, raw };
}

async function run({ dirs, apply = false, linksOut = null, getRpc, now, config = loadFiscalYears() }) {
  if (dirs.length !== 2) throw new Error("year cards: two snapshots required");
  const built = dirs.map((d) => {
    const { alias, raw } = readSnapshot(d, { now });
    const year = yearForAlias(alias, config);
    return { year, raw };
  }).sort((a, b) => a.year - b.year);
  if (built[0].year === built[1].year) throw new Error("year cards: the two snapshots are the same year");
  // السنة الأقدم ترسل إقفالها، والأحدث افتتاحيها ما دامت قيد التأسيس.
  const years = built.map(({ year, raw }, i) => ({ year, cards: yearCards(raw, year, config.years[year].chart, { openingLocked: i === 1 && config.years[year].status !== "founding" }) }));
  const out = { status: apply ? "published" : "dry_run", years: {} };
  const rpc = apply ? await getRpc() : null;
  for (const { year, cards } of years) {
    const counts = {};
    for (const c of cards) counts[c.entity] = (counts[c.entity] || 0) + 1;
    out.years[year] = { ...counts, ...(rpc ? { server: await rpc("accounting_fiscal_cards_publish", { p_year: year, p_cards: cards }) } : {}) };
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
