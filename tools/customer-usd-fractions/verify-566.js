"use strict";
// تحقق قراءة فقط لإصدار #566 على OZK2026: يرسم كل فواتير البيع وسندات القبض/الدفع منذ يوم التحويل
// بالكود المنشور (--old) وبالكود الجديد (--new) من اللقطة نفسها، ويقارن:
//   * غير الدولار (ليرة، طريق، موردين...) وإيصالات 80mm: يجب أن تكون مطابقة بايتاً ببايت.
//   * الدولار للزبائن: كل رقم تغيّر = حذف كسر الرقم القديم نحو الصفر بالضبط؛ سطر اختفى = قيمه كلها أقل من 1؛
//     سطر جديد = «فرق الكسور» أو «الصافي» فقط؛ وصافي الفاتورة المحذوف الكسر من بيانات الإداري موجود في النص.
// الرصيد القديم مُثبت من دفتر الإداري (#550)، فـ«الجديد = حذف كسر القديم» يعني مطابقة الإداري بعد القاعدة.
// لا طباعة، لا شبكة، لا كتابة إلا في --out.
//   node verify-566.js --old <repo 1627584> --new <repo 1db9f1ed> --snap <full snapshot> --out <dir>
//        [--no-balance-parties <json>] [--cutover 2026-12-09T21:00:00Z]
const fs = require("fs");
const path = require("path");

const BLOCK_END = /<\/(div|tr|p|h[1-6]|li|table|section|header|footer)\s*>|<br\s*\/?>/gi;
function textLines(html) {
  const noStyle = String(html).replace(/<style[^]*?<\/style\s*>/gi, " ").replace(/<script[^]*?<\/script\s*>/gi, " ");
  return noStyle.replace(BLOCK_END, "\n").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ")
    .split("\n").map((l) => l.replace(/[\u200e\u200f\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
}
const NUM = /[-−]?\d[\d,]*(?:\.\d+)?/g;
const nums = (l) => (l.match(NUM) || []).map((s) => Number(s.replace(/[,−]/g, (c) => (c === "−" ? "-" : ""))));
const label = (l) => l.replace(NUM, "#");
const trunc = (v) => { const t = Math.trunc(Math.round(v * 1e6) / 1e6); return t === 0 ? 0 : t; };

function lcs(a, b) {
  const n = a.length, m = b.length, dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const pairs = []; let i = 0, j = 0;
  while (i < n && j < m) { if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++; }
  return pairs;
}

// مقارنة مستند دولار لزبون. يرجع { violations, changes }.
function compareUsd(oldHtml, newHtml, { expectNet = null } = {}) {
  const o = textLines(oldHtml), n = textLines(newHtml);
  const pairs = lcs(o.map(label), n.map(label));
  const mo = new Set(pairs.map((p) => p[0])), mn = new Set(pairs.map((p) => p[1]));
  const violations = [], changes = [];
  for (const [i, j] of pairs) {
    if (o[i] === n[j]) continue;
    const a = nums(o[i]), b = nums(n[j]);
    const ok = !/ل\.س/.test(o[i] + n[j]) && a.length === b.length && a.every((x, k) => b[k] === x || (Number.isInteger(b[k]) && b[k] === trunc(x)) || (Number.isInteger(b[k]) && Math.abs(b[k]) === trunc(Math.abs(x))));
    (ok ? changes : violations).push({ kind: "changed", old: o[i], new: n[j] });
  }
  const newNums = new Set(n.flatMap(nums).map(Math.abs));
  // سطر اختفى: قيمه كلها دون الدولار (حسم/تدوير مخفي)، أو «الصافي» المساوي بعد الحذف لرقم ظاهر (صار = الإجمالي).
  o.forEach((l, i) => { if (mo.has(i)) return; const v = nums(l); const ok = v.length > 0 && (v.every((x) => Math.abs(x) < 1) || (/الصافي/.test(l) && v.every((x) => newNums.has(Math.abs(trunc(x)))))); (ok ? changes : violations).push({ kind: "hidden", old: l }); });
  n.forEach((l, j) => { if (mn.has(j)) return; const ok = /فرق الكسور|الصافي/.test(l) && nums(l).every(Number.isInteger); (ok ? changes : violations).push({ kind: "added", new: l }); });
  // المبلغ كتابةً: السطر الجديد = القديم بعد حذف مقطع السنتات المتصل («و... سنت») وحده.
  const wordsPair = (a, b) => {
    const x = a.split(" "), y = b.split(" ");
    if (!/كتاب/.test(a) || y.length >= x.length) return false;
    let i = 0; while (i < y.length && x[i] === y[i]) i++;
    const cut = x.length - y.length;
    return x.slice(i + cut).join(" ") === y.slice(i).join(" ") && /^سنت/.test(x[i + cut - 1] || "") && /^و/.test(x[i]);
  };
  for (const h of violations.filter((v) => v.kind === "hidden")) {
    const a = violations.find((v) => v.kind === "added" && wordsPair(h.old, v.new));
    if (!a) continue;
    violations.splice(violations.indexOf(h), 1); violations.splice(violations.indexOf(a), 1);
    changes.push({ kind: "words_cents_dropped", old: h.old, new: a.new });
  }
  // سطر رصيد فقد «عليه (مدين)/له (دائن)» لأن قيمته صارت 0 بعد الحذف: يقارن بلا كلمتي الجهة، وكل رقم = حذف كسر القديم،
  // وعدد الجهات المحذوفة لا يتجاوز عدد القيم القديمة التي صارت 0.
  const SIDE = /عليه \(مدين\)|له \(دائن\)/g;
  const sideless = (l) => label(l).replace(SIDE, "").replace(/\s+/g, " ").trim();
  for (const h of violations.filter((v) => v.kind === "hidden")) {
    const a = violations.find((v) => v.kind === "added" && sideless(v.new) === sideless(h.old));
    if (!a || /ل\.س/.test(h.old + a.new)) continue;
    const x = nums(h.old), y = nums(a.new);
    const numsOk = x.length === y.length && x.every((v, k) => Number.isInteger(y[k]) && Math.abs(y[k]) === trunc(Math.abs(v)));
    const lost = (h.old.match(SIDE) || []).length - (a.new.match(SIDE) || []).length;
    const zeroed = x.filter((v) => trunc(Math.abs(v)) === 0 && Math.abs(v) !== 0).length;
    if (!numsOk || lost < 0 || lost > zeroed) continue;
    violations.splice(violations.indexOf(h), 1); violations.splice(violations.indexOf(a), 1);
    changes.push({ kind: "changed_side_dropped", old: h.old, new: a.new });
  }
  if (expectNet != null && !n.some((l) => nums(l).includes(Math.abs(trunc(expectNet))))) {
    // تشخيص بلا أسماء: سطور الملخص وحدها، وهل كان الصافي مطبوعاً في النسخة القديمة أصلاً.
    const SUM = /الإجمالي|إجمالي|الحسم|الصافي|التدوير|الإضافة|فرق الكسور|المدفوع|المتبقي|الرصيد|المجموع/;
    const oldNet = o.some((l) => nums(l).some((v) => Math.abs(Math.abs(v) - Math.abs(expectNet)) < 0.006));
    (oldNet ? violations : changes).push({ kind: oldNet ? "net_missing" : "net_not_printed_before_or_after", expected: trunc(expectNet), net: expectNet, oldHadNet: oldNet,
      oldSummary: o.filter((l) => SUM.test(l)), newSummary: n.filter((l) => SUM.test(l)) });
  }
  return { violations, changes };
}

function load(root) {
  const r = (p) => require(path.join(root, p));
  return {
    root,
    preview: r("accounting-provider/workers/edari-print-preview.js"),
    printSource: r("accounting-provider/adapters/edari-odbc/print-source.js"),
    vouchers: r("accounting-provider/workers/edari-archive-vouchers.js"),
    mapping: JSON.parse(fs.readFileSync(path.join(root, "accounting-provider/config/edari-odbc.mapping.json"), "utf8")),
  };
}

function partyCurrencyFromSnap(snap, seq) {
  const a = (snap.accounts_raw || []).find((r) => String(r.Seq).trim() === String(seq == null ? "" : seq).trim());
  const c = a ? Number(a.Acur) : NaN;
  return c === 0 ? "USD" : c === 2 ? "SYP" : null;
}

function partyKindFromSnap(snap, seq) {
  const parent = new Map((snap.accounts_raw || []).map((a) => [String(a.Seq).trim(), String(a.Master == null ? "" : a.Master).trim()]));
  let cur = parent.get(String(seq == null ? "" : seq).trim());
  for (let i = 0; cur && cur !== "0" && i < 32; i++) {
    if (cur === "82" || cur === "83") return "customer";
    if (cur === "31") return "supplier";
    cur = parent.get(cur);
  }
  return null;
}

function renderAll(lib, snap, { noBalance, cutoverAt }) {
  const out = new Map();
  const { printable } = lib.printSource.buildCanonicalInvoices(snap, snap, lib.mapping, {});
  const names = new Map((snap.items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
  for (const item of printable) {
    const c = item.canonical;
    if (cutoverAt && Date.parse(c.createdAt || 0) < Date.parse(cutoverAt)) continue;
    let docs;
    try { docs = lib.preview.renderDocuments(item, { itemName: (id) => names.get(id), noBalance, requireProof: true }); }
    catch (e) { out.set(`inv:${c.key}`, { error: String(e.message || e) }); continue; }
    // الصافي كما يبنيه نموذج الطباعة (lib/print-model.js: الإجمالي والحسم مقرّبان للسنت، سلوك قائم قبل #566):
    // 2,367.436 − 0.44 ⇒ 2,367.00 لا 2,366.996، فحذف الكسر يعطي 2,367 كما يطبعها الإداري بالسنت.
    const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
    const net = r2(r2(c.total) - r2(c.discount) + r2(c.extra));
    out.set(`inv:${c.key}`, { type: "invoice", number: c.number, currency: String(c.currency || "").toUpperCase(), channel: c.channel, kind: c.kind, net, a4: docs.a4Html, receipt: docs.receipt ? JSON.stringify(docs.receipt) : null });
  }
  for (const num of lib.vouchers.voucherRows(snap, { unit: true }).keys()) {
    let r;
    try { r = lib.vouchers.classify(snap, num, { cutoverAt, mapping: lib.mapping, noBalance, unit: true }); }
    catch (e) { out.set(`v:${num}`, { error: String(e.message || e) }); continue; }
    if (!r.printable) continue;
    // نوع الطرف من دليل الإداري في اللقطة نفسها (سلسلة الآباء حتى 82/83 زبائن، 31 موردون)، مستقلاً عن الكود المقارَن.
    out.set(`v:${num}`, { type: "voucher", number: num, kind: r.kind, currency: String(r.voucher.currency || r.voucher.currencyIso || "").toUpperCase(), partyKind: partyKindFromSnap(snap, r.voucher.party && r.voucher.party.seq), partyCurrency: partyCurrencyFromSnap(snap, r.voucher.party && r.voucher.party.seq), a4: r.html });
  }
  return out;
}

function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const oldLib = load(path.resolve(arg("old"))), newLib = load(path.resolve(arg("new")));
  const snap = oldLib.preview.readSnapshot(arg("snap"));
  const outDir = arg("out"); if (!outDir) throw new Error("--out required");
  const noBalance = oldLib.preview.readNoBalanceParties(arg("no-balance-parties"));
  const cutoverAt = arg("cutover", "2026-12-09T21:00:00Z");
  const A = renderAll(oldLib, snap, { noBalance, cutoverAt }), B = renderAll(newLib, snap, { noBalance, cutoverAt });
  const rows = [];
  const sum = { invoices: 0, vouchers: 0, identical: 0, usdChanged: 0, usdUnchanged: 0, violations: 0, errors: 0, receiptsIdentical: 0, receiptsDiffer: 0, nonUsdDiffer: 0 };
  for (const key of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(key), b = B.get(key);
    const row = { key };
    if (!a || !b || a.error || b.error) { row.status = "ERROR"; row.detail = { old: a && a.error || !!a, new: b && b.error || !!b }; sum.errors++; rows.push(row); continue; }
    Object.assign(row, { type: a.type, number: a.number, currency: a.currency, kind: a.kind, partyKind: a.partyKind, partyCurrency: a.partyCurrency });
    a.type === "invoice" ? sum.invoices++ : sum.vouchers++;
    if (a.type === "invoice") { if (a.receipt === b.receipt) sum.receiptsIdentical++; else { sum.receiptsDiffer++; row.receiptDiffers = true; } }
    if (a.a4 === b.a4) { row.status = "IDENTICAL"; sum.identical++; if (a.currency === "USD") sum.usdUnchanged++; }
    // الفاتورة: عملتها. السند: حساب زبون بالدولار (قد يُقبض بالليرة: مبلغ الليرة يبقى كما هو، والمعادل والرصيدان يُحذف كسرهما).
    else if (a.type === "invoice" ? a.currency !== "USD" : !(a.partyKind === "customer" && a.partyCurrency === "USD")) { row.status = "VIOLATION_NOT_CUSTOMER_USD_CHANGED"; sum.nonUsdDiffer++; sum.violations++; }
    else {
      const r = compareUsd(a.a4, b.a4, { expectNet: a.type === "invoice" && a.kind === "sale" ? a.net : null });
      row.changes = r.changes; row.violations = r.violations;
      row.status = r.violations.length ? "VIOLATION" : "USD_TRUNCATED_OK";
      if (r.violations.length) sum.violations++; else sum.usdChanged++;
    }
    if (row.receiptDiffers) { row.status = row.status + "+RECEIPT_DIFFERS"; sum.violations++; }
    rows.push(row);
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "verify-566.json"), JSON.stringify({ summary: sum, rows }, null, 1));
  const verdict = sum.violations === 0 && sum.errors === 0 && sum.receiptsDiffer === 0 ? "PASS" : "FAIL";
  const md = [`# تحقق #566 — ${verdict}`, "", "```", JSON.stringify(sum, null, 1), "```", "",
    "| المستند | العملة | الحالة | أمثلة التغيير |", "|---|---|---|---|",
    ...rows.filter((r) => r.status !== "IDENTICAL").slice(0, 400).map((r) => `| ${r.type || ""} ${r.number || r.key} | ${r.currency || ""} | ${r.status} | ${(r.violations && r.violations.length ? r.violations : r.changes || []).slice(0, 4).map((c) => c.kind === "net_missing" ? `صافي متوقع ${c.expected} (قديم فيه الصافي: ${c.oldHadNet}) قديم[${c.oldSummary.join(" / ")}] جديد[${c.newSummary.join(" / ")}]` : (c.old || "") + " ⇐ " + (c.new || "")).join(" ؛ ").replace(/\|/g, "/")} |`)];
  fs.writeFileSync(path.join(outDir, "verify-566.md"), md.join("\n") + "\n");
  return { verdict, ...sum };
}

if (require.main === module) {
  try { const r = main(process.argv.slice(2)); console.log(JSON.stringify(r)); process.exit(r.verdict === "PASS" ? 0 : 1); }
  catch (e) { console.error(e.stack || e.message); process.exit(2); }
}
module.exports = { textLines, compareUsd, main };
