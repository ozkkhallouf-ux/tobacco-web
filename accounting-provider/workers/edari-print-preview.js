"use strict";
// معاينة طباعة فواتير الإداري — ملفات فقط، بلا طابعة وبلا تيليغرام وبلا أي شبكة.
//
//   node accounting-provider/workers/edari-print-preview.js --ref <full snapshot dir> --snap <snapshot dir>
//        --out <folder> [--mapping <json>] [--cutover <ISO>] [--latest N] [--state <print-log.json>]
//        [--baseline <edari sync-state.json>] [--retail-syp-rate-file <road-invoice-rate.json>]
//
// لكل فاتورة بيع في --snap:
//   * قرار الإصدار كما سيتخذه العامل الحقيقي: emissionDecision (المزوّد النشط = الإداري افتراضاً،
//     cutoverAt) ثم printDecision مقابل سجل الطباعة (new | changed | duplicate).
//   * --baseline: الطباعة التلقائية للفاتورة الجديدة فقط. فاتورة موجودة في خط الأساس ثم عُدّلت يُعاد إنشاء
//     أسطرها في الإداري (DtCreated جديد، phase N: الفاتورة 1960 القديمة ظهرت «أحدث» فاتورة)، فلا يُعتمد
//     على وقت الإنشاء وحده: المعدّل يذهب لإعادة الطباعة اليدوية، لا للطابعة تلقائياً.
//   * --latest N: يرسم آخر N فاتورة بيع مهما كان القرار، للمقارنة البصرية مع ورقة الإداري.
// الناتج: a4/<docId>.html (قالب invoice-html.js الحالي)، receipt/<docId>.json (حقول إيصال 80mm
// لـSave-OzkReceiptPreview عبر render-receipt-previews.ps1، أي الرسّام الحي)، decisions.json. لا شيء يُرسل للطابعة: هذا الملف لا يستدعي أي أداة طباعة.

const fs = require("fs");
const path = require("path");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const { emissionDecision, printDecision, consistencyIssues } = require("../lib/canonical-invoice");
const { toPrintModel } = require("../lib/print-model");
const { toReceiptModel } = require("../lib/receipt-model");
const { buildInvoiceHtml } = require("../../tools/ameen-autoprint/invoice-html");

function readSnapshot(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.schema !== "ozk.edari-snapshot.v1") throw new Error(`${dir}: unknown snapshot schema`);
  const raw = {};
  for (const name of Object.keys(manifest.queries || {})) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new Error(`bad query name ${name}`);
    raw[name] = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  }
  return raw;
}

// الرصيد بعملة الفاتورة: الحساب بالدولار (عملة الإداري الأساسية)؛ «الحالي» = رصيد الحساب الآن،
// و«السابق» = الحالي − أثر هذه الفاتورة. صحيح للفاتورة الأحدث فقط؛ المعاينة تذكر ذلك.
// noBalance: مجموعة أرقام Seq لحسابات الزبون النقدي (مثل «زبون سوري»): حسابها مجمّع لكل البيع النقدي فلا يُطبع
// رصيده على فاتورة أحد (طلب عمر 2026-12-03، الفاتورة 7005). القائمة ملف محلي على الجهاز، لا في Git.
// requireProof (العامل الآلي والأرشفة): الرصيد «عند الفاتورة» من دفتر الإداري وحده (partyAccount.atInvoice، انظر
// adapters/edari-odbc/ledger-running.js)؛ غير مثبت ⇒ غير متاح (BalanceFound=false، لا سطر رصيد) بدل رصيد «الآن» الذي يخطئ
// حين تتبع الفاتورة حركة أخرى للحساب نفسه (مراجعة Codex على f135f85f). المعاينة والأداة اليدوية بلا requireProof.
function balanceFor(item, noBalance = null, { requireProof = false } = {}) {
  if (noBalance && noBalance.has(String(item.partyAccount.seq).trim())) return { found: false, hidden: true };
  const c = item.canonical;
  const toInv = (usd) => (String(c.currency).toUpperCase() === "USD" ? usd : usd * c.rate);
  const proof = item.partyAccount.atInvoice;
  if (requireProof) {
    if (!proof || !proof.proven) return { found: false, reason: (proof && proof.reason) || "balance_unproven_no_ledger" };
    const current = toInv(proof.currentBase);
    return { found: true, value: current, current, previous: toInv(proof.previousBase), source: "ledger" };
  }
  const current = toInv(item.partyAccount.balanceBase);
  const effect = (c.total - c.discount + c.extra - c.paid) * (c.kind === "sale_return" ? -1 : 1);
  return { found: true, value: current, current, previous: current - effect };
}

// رسم المستندين من فاتورة موحّدة واحدة، مشترك بين المعاينة والعامل الآلي (edari-autoprint.js) كي يخرج
// الورق الآلي حرفياً كما في المعاينة: A4 بقالب invoice-html.js، وإيصال 80mm (للبيع وحده) بحقول الرسّام الحي.
// سعر ليرة من المصدر الاحتياطي (لا من البيان) يُذكر في «البيان:» على الإيصال، فلا يُخفى مصدره عن الزبون والمراجع.
function renderDocuments(item, { itemName, noBalance = null, requireProof = false } = {}) {
  const c = item.canonical;
  const bal = balanceFor(item, noBalance, { requireProof });
  const a4Html = buildInvoiceHtml(toPrintModel(c, { itemName, partyPhone: item.partyAccount.phone, balance: bal }));
  let receipt = null;
  if (c.kind === "sale") {
    receipt = toReceiptModel(c, { itemName, partyPhone: item.partyAccount.phone, balance: bal });
    if (item.sypRate && item.sypRate.source === "fallback") receipt.Description = `سعر الليرة ${item.sypRate.value} من الملف الاحتياطي`;
  }
  return { a4Html, receipt, fileBase: `${c.channel}-${c.number}-${c.docId}` };
}

const NO_BALANCE_SCHEMA = "ozk.no-balance-parties.v1";
function readNoBalanceParties(file) {
  if (!file) return null;
  const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || raw.schema !== NO_BALANCE_SCHEMA || !Array.isArray(raw.parties)) throw new Error(`no-balance parties: ${NO_BALANCE_SCHEMA} with parties[] required`);
  const seqs = raw.parties.map((x) => String(x).trim());
  if (seqs.some((x) => !/^\d+$/.test(x))) throw new Error("no-balance parties: Edari Seq numbers only");
  return new Set(seqs);
}

function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const ref = readSnapshot(arg("ref"));
  const snap = arg("snap") ? readSnapshot(arg("snap")) : ref;
  const mapping = JSON.parse(fs.readFileSync(arg("mapping", path.join(__dirname, "../config/edari-odbc.mapping.json")), "utf8"));
  const out = arg("out");
  if (!out) throw new Error("--out required");
  const noBalance = readNoBalanceParties(arg("no-balance-parties"));
  const cutoverAt = arg("cutover");
  const latest = Number(arg("latest", 0));
  const logFile = arg("state");
  const baselineFile = arg("baseline");
  const baseline = baselineFile ? new Set(Object.keys(JSON.parse(fs.readFileSync(baselineFile, "utf8")).fingerprints || {})) : null;
  const seen = new Map(logFile && fs.existsSync(logFile) ? Object.entries(JSON.parse(fs.readFileSync(logFile, "utf8"))) : []);

  const fallbackFile = arg("retail-syp-rate-file");
  const { printable, refused, suppressed } = buildCanonicalInvoices(snap, ref, mapping, fallbackFile ? { retailSypRateFallback: { source: "file", path: fallbackFile } } : {});
  const itemNames = new Map((ref.items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
  const itemName = (id) => itemNames.get(id);
  const byCreated = [...printable].sort((a, b) => Date.parse(b.canonical.createdAt || 0) - Date.parse(a.canonical.createdAt || 0));
  const sample = new Set(byCreated.slice(0, latest).map((x) => x.canonical.key));
  fs.mkdirSync(path.join(out, "a4"), { recursive: true });
  fs.mkdirSync(path.join(out, "receipt"), { recursive: true });
  const decisions = [];
  for (const item of printable) {
    const c = item.canonical;
    const emission = emissionDecision(c, { activeProvider: "edari", cutoverAt });
    const pd = printDecision(seen, c);
    const existed = baseline ? baseline.has(c.docId) : null;
    const wouldPrint = emission === "emit" && pd.decision !== "duplicate" && existed !== true;
    const row = { key: c.key, number: c.number, channel: c.channel, kind: c.kind, createdAt: c.createdAt, currency: c.currency, sypRateSource: item.sypRate ? item.sypRate.source : undefined, emission, print: pd.decision, existedAtBaseline: existed, wouldPrint, issues: consistencyIssues(c), ameenRef: c.ameenRef, review: item.review };
    if (wouldPrint) seen.set(c.key, pd.fingerprint);
    if (wouldPrint || sample.has(c.key)) {
      const docs = renderDocuments(item, { itemName, noBalance });
      const file = docs.fileBase;
      fs.writeFileSync(path.join(out, "a4", `${file}.html`), docs.a4Html);
      if (docs.receipt) fs.writeFileSync(path.join(out, "receipt", `${file}.json`), JSON.stringify(docs.receipt, null, 1));
      row.rendered = file;
    }
    decisions.push(row);
  }
  if (logFile) fs.writeFileSync(logFile, JSON.stringify(Object.fromEntries(seen)));
  const summary = {
    sales: printable.length, refused: refused.length, suppressedMigratedUnbuildable: suppressed.length,
    wouldPrint: decisions.filter((d) => d.wouldPrint).length,
    suppressedExisting: decisions.filter((d) => d.existedAtBaseline === true && d.emission === "emit").length,
    byEmission: decisions.reduce((m, d) => ((m[d.emission] = (m[d.emission] || 0) + 1), m), {}),
    rendered: decisions.filter((d) => d.rendered).length,
    // يشمل المنقول الذي تعذّر بناؤه (مفرق بلا سعر في البيان): مكتوم لا مرفوض.
    migratedFromAmeen: decisions.filter((d) => d.emission === "suppress_migrated").length + suppressed.length,
    refusedByCode: refused.reduce((m, r) => ((m[r.code || "OTHER"] = (m[r.code || "OTHER"] || 0) + 1), m), {}),
    reviewAmeenMention: decisions.filter((d) => d.review === "AMEEN_MENTION_UNTAGGED").length,
  };
  fs.writeFileSync(path.join(out, "decisions.json"), JSON.stringify({ summary, cutoverAt, decisions, refused, suppressed }, null, 1));
  return summary;
}

if (require.main === module) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); } catch (e) { console.error(e.message); process.exit(2); }
}
module.exports = { main, balanceFor, renderDocuments, readNoBalanceParties, readSnapshot };
