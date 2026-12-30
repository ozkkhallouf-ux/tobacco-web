"use strict";
// أدلة فواتير المشتريات من الإداري (طلب المالك 2026-12-19) — قراءة فقط، بلا شبكة ولا قاعدة بيانات ولا كتابة إلا في --out.
//
// من لقطة full للإداري (edari-snapshot.ps1 -Profile full، أو نسخة من آخر لقطة لعامل الأرشيف) يكتب لكل فاتورة مشتريات
// أُنشئت منذ --from:
//   * الرصيد السابق والجديد كما يطبعهما القالب (invoiceBalanceAt من دفتر File12n بعملة الحساب الأصلية).
//   * إعادة اشتقاق مستقلة للرصيدين بخطوات مكتوبة هنا مباشرة على أسطر الدفتر الخام (لا تستدعي ledger-running.js):
//     الافتتاحي = الرصيد الرسمي (Tot1−Tot2 أو CTot1−CTot2) − مجموع كل أسطر الحساب، ثم الجمع بالترتيب الزمني حتى
//     آخر سطر من أسطر الفاتورة. أي فرق بين الطريقتين يظهر صريحاً (match=false).
//   * الحالات المحاسبية التي طلبها المالك (مدين، تحوّل إلى دائن، مورد دائن، نقدي/آجل، دولار/ليرة، صفر بعدها، دفعة
//     مرتبطة، رقم يطابق مستنداً آخر).
//   * --render: ملف PDF لكل فاتورة بالقالب الرسمي نفسه الذي يرسله العامل، مع فحص نص الصفحة (checkRenderedText).
//
//   node edari-purchase-evidence.js --snap <dir> --from 2026-12-10T09:00:37Z --out <dir> [--render] [--no-balance <file>]
//     [--kinds purchase,purchase_return,sale_return]
//
// المرتجعات (طلب المالك 2026-12-20): --kinds sale_return,purchase_return --from 2000-01-01T00:00:00Z يفحص كل المرتجعات
// التاريخية، جملة ومفرقاً (المفرق للمطابقة المحاسبية وحدها؛ لا يُرسل أبداً)، مع عدد الأسطر لكل مستند.
//
// المخرجات فيها أسماء أطراف وأرصدة حقيقية: تبقى في مجلد خاص على الجهاز (C:\OZK-MIG) ولا تدخل المستودع.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");

const { buildCanonicalInvoices, partyEffectSign } = require("../adapters/edari-odbc/print-source");
const { ledger: normalizeLedger, invoices: normalizeInvoices } = require("../adapters/edari-odbc/normalize");
const { invoiceBalanceAt } = require("../lib/invoice-balance");
const { invoiceExpectations, checkRenderedText } = require("./edari-archive-check");
const { PURCHASE_HTML_OPTIONS, SALE_RETURN_HTML_OPTIONS } = require("./edari-archive");
const { readNoBalanceParties } = require("./edari-print-preview");
const ROOT = path.join(__dirname, "..", "..");
const { readSnapshotDir, edariOriginalInvoice } = require(path.join(ROOT, "tools", "manual-a4-print", "lib", "edari-source.js"));
const template = require(path.join(ROOT, "tools", "ameen-autoprint", "invoice-html.js"));

const s = (v) => String(v == null ? "" : v).trim();
const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

// إعادة اشتقاق مستقلة: أسطر الحساب المحتسبة (المرحّلة، وغير المرحّلة إن كان الميزان يحتسبها) بالترتيب الزمني
// (التاريخ ثم Seq)، والافتتاحي من الرسمي. بعملة الحساب: الدولار Am×Equal، والليرة Am (كل أسطرها بالليرة وإلا لا اشتقاق).
function independentBalance(ledgerRaw, { accountSeq, docId, accountCurrency, official, includesUnposted }) {
  const rows = normalizeLedger({ ledger_raw: ledgerRaw })
    .filter((e) => s(e.account_id) === s(accountSeq) && (e.posted || includesUnposted))
    .sort((a, b) => (s(a.date) < s(b.date) ? -1 : s(a.date) > s(b.date) ? 1 : Number(a.entry_id) - Number(b.entry_id)));
  const syp = accountCurrency === "SYP";
  const val = (e) => (e.debit ? 1 : -1) * (syp ? Number(e.amount) : Number(e.amount_usd));
  const own = rows.map((e, i) => (e.bill_kind !== 0 && Number(e.for_bill) !== 2 && s(e.bill_seq) === s(docId) ? i : -1)).filter((i) => i >= 0);
  if (!own.length) return { derived: false, reason: "invoice_not_in_ledger" };
  const foreign = syp ? rows.map((e, i) => (s(e.currency) !== "2" ? i : -1)).filter((i) => i >= 0) : [];
  if (foreign.some((i) => i >= own[0])) return { derived: false, reason: "non_syp_line_in_or_after_invoice" };
  if (foreign.length) {
    // حساب ليرة فيه أسطر بعملة أخرى قبل المستند وحده (منقولة أو قديمة): لا افتتاحي بالليرة يمكن اشتقاقه، فالرصيدان
    // من الرسمي رجوعاً: الحالي = الرسمي − كل ما بعد المستند، والسابق = الحالي − أسطر المستند وما بينها.
    let back = Number(official);
    for (let i = rows.length - 1; i > own[own.length - 1]; i--) back -= val(rows[i]);
    const current = back;
    for (let i = own[own.length - 1]; i >= own[0]; i--) back -= val(rows[i]);
    return { derived: true, method: "backward_from_official", previous: back, current, foreignLinesBefore: foreign.length, ownLines: own.length,
      linesBetween: own[own.length - 1] - own[0] + 1 - own.length, laterLines: rows.length - own[own.length - 1] - 1 };
  }
  const total = rows.reduce((a, e) => a + val(e), 0);
  const openingBal = Number(official) - total;
  let run = openingBal;
  for (let i = 0; i < own[0]; i++) run += val(rows[i]);
  const previous = run;
  for (let i = own[0]; i <= own[own.length - 1]; i++) run += val(rows[i]);
  return { derived: true, previous, current: run, ownLines: own.length, linesBetween: own[own.length - 1] - own[0] + 1 - own.length, laterLines: rows.length - own[own.length - 1] - 1 };
}

// أسطر الهدية: الكمية المطبوعة مقابل OBonus الخام، ومجموع الأسطر المسعّرة مقابل إجمالي الإداري، وكلفة الوحدة الفعلية
// (الإجمالي ÷ كل الكمية المستلمة مع الهدية) — قراءة فقط.
function bonusEvidence(c, raw, baseOf) {
  const bonusLines = c.lines.filter((l) => l.bonus);
  if (!bonusLines.length) return null;
  const priced = c.lines.filter((l) => !l.bonus).reduce((a, l) => a + l.qty * l.price, 0);
  // بالوحدة الأولى (الأساس) في الطرفين: المطبوع كمية × عامل وحدته، والخام حسب qtyIn في الربط.
  const rawBonus = raw.reduce((a, l) => a + baseOf(l, l.OBonus), 0);
  const rawQty = raw.reduce((a, l) => a + baseOf(l, l.Quant), 0);
  const rawPriced = raw.reduce((a, l) => a + Number(l.Quant || 0) * Number(l.Price || 0), 0);
  return {
    lines: bonusLines.length, printedBonusBase: bonusLines.reduce((a, l) => a + l.qty * l.unitFactor, 0), rawBonus,
    pricedLinesTotal: r2(priced), rawPricedTotal: r2(rawPriced), total: c.total, totalMatches: Math.abs(priced - c.total) < 0.011,
    effectiveUnitCostBase: rawQty + rawBonus > 0 ? Math.round((c.total / (rawQty + rawBonus)) * 1e6) / 1e6 : null,
  };
}

function caseTags(c, bal, collisions) {
  const tags = [];
  tags.push(`kind:${c.kind}`);
  if (c.lines.some((l) => l.bonus)) tags.push("bonus");
  const net = c.total - c.discount + c.extra;
  tags.push(String(c.currency).toUpperCase() === "SYP" ? "currency:SYP" : "currency:USD");
  tags.push(c.paid >= net - 0.005 ? "cash(paid_in_full)" : c.paid > 0 ? "credit+linked_payment" : "credit");
  if (bal && bal.found) {
    const side = (v) => (Math.abs(v) < 0.005 ? "zero" : v > 0 ? "debtor" : "creditor");
    tags.push(`before:${side(bal.previous)}`, `after:${side(bal.current)}`);
    if (side(bal.previous) === "debtor" && side(bal.current) === "creditor") tags.push("debtor→creditor");
    if (side(bal.previous) === "creditor" && side(bal.current) === "debtor") tags.push("creditor→debtor");
    if (side(bal.current) === "zero") tags.push("zero_after");
  } else if (bal && bal.hidden) tags.push("cash_account(no_balance_rows)");
  else tags.push("balance_unverified");
  if (collisions.length) tags.push("number_collision");
  return tags;
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const snapDir = arg("snap"), from = arg("from"), out = arg("out");
  if (!snapDir || !from || !out) throw new Error("--snap, --from and --out required");
  const fromAt = Date.parse(from);
  if (!Number.isFinite(fromAt)) throw new Error("--from must be an ISO instant");
  const mapping = JSON.parse(fs.readFileSync(arg("mapping") || activeMappingFile(), "utf8"));
  const nbFile = arg("no-balance") || (() => {
    const cfgFile = path.join(process.env.ProgramData || "C:\\ProgramData", "OZK-TOBACCO", "EdariArchive", "config.json");
    return fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, "")).noBalancePartiesPath : null;
  })();
  if (!nbFile) throw new Error("--no-balance <no-balance-parties.json> required (cash accounts)");
  const noBalance = readNoBalanceParties(nbFile);
  const raw = readSnapshotDir(snapDir);
  if (!Array.isArray(raw.invoice_heads_raw) || !Array.isArray(raw.ledger_raw)) throw new Error("a full snapshot is required (invoice_heads_raw + ledger_raw)");
  fs.mkdirSync(out, { recursive: true });

  const SUPPORTED = ["purchase", "purchase_return", "sale_return"];
  const PURCHASE_KINDS = s(arg("kinds", "purchase,purchase_return")).split(",").map(s).filter(Boolean);
  if (!PURCHASE_KINDS.length || PURCHASE_KINDS.some((k) => !SUPPORTED.includes(k))) throw new Error(`--kinds: ${SUPPORTED.join(",")} only`);
  // الهدية مقبولة في كل الأنواع المفحوصة هنا كما في مسار الأرشيف حين يُفعَّل مفتاحها (الإجمالي يجب أن يطابق الأسطر المسعّرة).
  const built = buildCanonicalInvoices(raw, raw, mapping, { kinds: ["sale", ...new Set(["sale_return", ...PURCHASE_KINDS])], bonusKinds: PURCHASE_KINDS });
  // --include 5,48,...: أرقام تُضمّ مهما كان تاريخ إنشائها (فواتير الهدايا القديمة مثلاً)، للقراءة فقط.
  const factorOf = new Map((raw.items_raw || []).map((r) => [s(r.Seq).toLowerCase(), Number(r.UFactor2) || 0]));
  const baseOf = (l, v) => {
    const x = Number(v || 0);
    if (mapping.print.qtyIn === "base") return x;
    return mapping.print.unitByOUnt[s(l.OUnt)] === "unit2" ? x * (factorOf.get(s(l.Mat).toLowerCase()) || NaN) : x;
  };
  const include = new Set(s(arg("include")).split(",").map(s).filter(Boolean));
  const rawLines = new Map();
  for (const l of raw.invoice_lines_changed || raw.invoice_lines_raw || []) {
    const k = s(l.BillSeq).toLowerCase();
    if (!rawLines.has(k)) rawLines.set(k, []);
    rawLines.get(k).push(l);
  }
  const { heads } = normalizeInvoices(raw);
  const purchaseBooks = new Set(Object.entries(mapping.books).filter(([, b]) => PURCHASE_KINDS.includes(b.kind)).map(([k]) => k));
  const byNumber = new Map();
  for (const h of heads) {
    const k = s(h.number);
    if (!byNumber.has(k)) byNumber.set(k, []);
    byNumber.get(k).push({ docId: h.doc_id, book: h.book_code, kind: (mapping.books[h.book_code] || {}).kind || "unknown" });
  }
  // أرقام السندات (File12n.Num) لكشف التصادم مع مستند من نوع آخر.
  const voucherNums = new Set((raw.ledger_raw || []).map((r) => s(r.Num)).filter(Boolean));
  const names = new Map((raw.items_raw || []).map((r) => [s(r.Seq).toLowerCase(), s(r.Name1)]));
  const itemName = (id) => names.get(String(id).toLowerCase());
  let renderer = null;
  if (argv.includes("--render")) {
    const { createRenderer } = require(path.join(ROOT, "tools", "drive-invoice-archive", "lib", "renderer.js"));
    renderer = createRenderer({});
  }
  const { paperFor } = require(path.join(ROOT, "tools", "manual-a4-print", "lib", "paper.js"));
  const paper = paperFor("A4", { papers: ["A4"] });

  const rows = [];
  const createdOk = (c) => { const t = Date.parse(c.createdAt || ""); return Number.isFinite(t) ? t >= fromAt : c.date >= new Date(fromAt + 3 * 3600e3).toISOString().slice(0, 10); };
  for (const item of built.printable) {
    const c = item.canonical;
    if (!PURCHASE_KINDS.includes(c.kind) || !(createdOk(c) || include.has(s(c.number)))) continue;
    const sign = partyEffectSign(c.kind);
    const pa = item.partyAccount;
    const bal = invoiceBalanceAt(item, noBalance);
    const official = pa.currency === "SYP" ? pa.balanceNative : pa.balanceBase;
    const indep = pa.currency ? independentBalance(raw.ledger_raw, { accountSeq: pa.seq, docId: c.docId, accountCurrency: pa.currency, official, includesUnposted: mapping.ledgerIncludesUnposted === true }) : { derived: false, reason: "account_currency_unknown" };
    const sameAccCcy = s(pa.currency) === s(c.currency).toUpperCase();
    const match = bal.found && indep.derived && sameAccCcy ? Math.abs(bal.previous - indep.previous) < 0.011 && Math.abs(bal.current - indep.current) < 0.011 : null;
    const collisions = (byNumber.get(s(c.number)) || []).filter((x) => x.docId !== c.docId).map((x) => `${x.kind}:${x.book}:${x.docId}`)
      .concat(voucherNums.has(s(c.number)) ? [`voucher_num:${c.number}`] : []);
    const row = {
      ...(bal.found || bal.hidden ? {} : { unverifiedReason: bal.reason }),
      number: c.number, docId: c.docId, date: c.date, createdAt: c.createdAt, posted: c.posted, migrated: c.migratedFromAmeen,
      party: { seq: pa.seq, name: pa.name, accountCurrency: pa.currency, cashAccount: noBalance.has(s(pa.seq)) },
      currency: c.currency, rate: c.rate, total: c.total, discount: c.discount, extra: c.extra, paid: c.paid, remaining: r2(c.total - c.discount + c.extra - c.paid),
      officialBalanceNow: official,
      printed: bal.found ? { previous: bal.previous, current: bal.current, accountCurrency: bal.accountCurrency } : bal.hidden ? { hidden: true } : { unverified: true, reason: bal.reason },
      independent: indep, match,
      kind: c.kind, channel: c.channel || null, lines: c.lines.length, rawLines: (rawLines.get(s(c.docId).toLowerCase()) || []).length,
      accountCurrencyDiffers: !sameAccCcy,
      chain: bal.found ? r2(bal.previous + sign * (c.total - c.discount + c.extra - c.paid) - bal.current) : null,
      bonus: bonusEvidence(c, rawLines.get(s(c.docId).toLowerCase()) || [], baseOf),
      collisions, cases: caseTags(c, bal, collisions),
    };
    if (renderer) {
      try {
        const model = edariOriginalInvoice({ edari: { canonical: c, partyAccount: pa, itemName } }, { noBalance });
        const expected = invoiceExpectations(model, c);
        const prefix = { purchase: "purchase", purchase_return: "purchase-return", sale_return: `sale-return-${c.channel || "unknown"}` }[c.kind];
        const file = path.join(out, `${prefix}-${s(c.number)}-${c.date}.pdf`);
        const res = await renderer.render(template.buildInvoiceHtml(model, c.kind === "sale_return" ? SALE_RETURN_HTML_OPTIONS : PURCHASE_HTML_OPTIONS), paper, file);
        row.pdf = { file: path.basename(file), pages: res.pages, fontOk: res.fontOk, check: checkRenderedText(res.text, expected) };
      } catch (err) {
        row.pdf = { error: `${err.code || "ERROR"}${err.check ? `:${err.check}` : ""} ${String(err.message).slice(0, 160)}` };
      }
    }
    rows.push(row);
  }
  const refused = built.refused.filter((x) => purchaseBooks.has(s(x.book)));
  // منقولة من الأمين لا تُبنى للطباعة أصلاً (مفرق دولار بلا سعر ليرة): تُذكر صراحة كي لا يغيب أي مستند عن العدّ.
  const suppressed = (built.suppressed || []).filter((x) => purchaseBooks.has(s(x.book)))
    .map((x) => ({ number: x.number, docId: x.docId, book: x.book, code: x.code || x.reason }));
  // ملخص لكل نوع/قناة: المطابق، المخفي (حساب كاش)، غير المثبت بسببه، وغير المشتق مستقلاً بسببه.
  const summary = {};
  for (const x of rows) {
    const k = `${x.kind}:${x.channel || "none"}`;
    const g = summary[k] || (summary[k] = { count: 0, matched: 0, mismatched: 0, hidden: 0, unverified: {}, notDerived: {}, pdfFailed: 0, lines: 0 });
    g.count++; g.lines += x.rawLines;
    if (x.match === true) g.matched++;
    else if (x.match === false) g.mismatched++;
    else if (x.printed.hidden) g.hidden++;
    else if (x.printed.unverified) g.unverified[x.unverifiedReason || "unknown"] = (g.unverified[x.unverifiedReason || "unknown"] || 0) + 1;
    else { const r = x.accountCurrencyDiffers ? "account_currency_differs" : (x.independent && x.independent.reason) || "unknown"; g.notDerived[r] = (g.notDerived[r] || 0) + 1; }
    if (x.pdf && (x.pdf.error || (x.pdf.check && x.pdf.check.ok === false))) g.pdfFailed++;
  }
  // ملخص فواتير الهدايا: كل فاتورة مشتريات فيها هدية (من أي تاريخ) مبنية الآن أو مرفوضة وسببها.
  const bonusDocs = built.printable.filter((x) => PURCHASE_KINDS.includes(x.canonical.kind) && x.canonical.lines.some((l) => l.bonus))
    .map((x) => ({ number: x.canonical.number, docId: x.canonical.docId, kind: x.canonical.kind, bonus: bonusEvidence(x.canonical, rawLines.get(s(x.canonical.docId).toLowerCase()) || [], baseOf) }));
  if (renderer) await renderer.close();
  rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || Number(a.number) - Number(b.number));
  const result = {
    schema: "ozk.edari-purchase-evidence.v1", generatedAt: new Date().toISOString(), from, snapshot: path.basename(snapDir),
    count: rows.length, matched: rows.filter((x) => x.match === true).length, mismatched: rows.filter((x) => x.match === false).length,
    unverified: rows.filter((x) => x.printed.unverified).length, refusedPurchasesSinceFrom: refused.length, refused: refused.map((x) => ({ number: x.number, docId: x.docId, reason: x.code || String(x.reason).slice(0, 120) })),
    bonusInvoices: bonusDocs, suppressed, summary,
    kinds: Object.fromEntries(PURCHASE_KINDS.map((k) => [k, rows.filter((x) => x.kind === k).length])),
    byChannel: rows.reduce((a, x) => { const k = `${x.kind}:${x.channel || "none"}`; a[k] = (a[k] || 0) + 1; return a; }, {}),
    lines: rows.reduce((a, x) => a + x.rawLines, 0),
    chainNonZero: rows.filter((x) => x.chain !== null && Math.abs(x.chain) > 0.011).length,
    invoices: rows,
  };
  fs.writeFileSync(path.join(out, "purchase-evidence.json"), JSON.stringify(result, null, 2));
  return { status: "ok", bonusInvoices: bonusDocs.length, bonusTotalsOk: bonusDocs.every((x) => x.bonus.totalMatches), kinds: result.kinds, byChannel: result.byChannel, lines: result.lines, suppressed: suppressed.length, summary, chainNonZero: result.chainNonZero, count: result.count, matched: result.matched, mismatched: result.mismatched, unverified: result.unverified, refused: refused.length, out };
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => { console.log(JSON.stringify(r)); }, (err) => { console.error(String(err && err.stack || err)); process.exit(1); });
}

module.exports = { independentBalance, caseTags, main };
