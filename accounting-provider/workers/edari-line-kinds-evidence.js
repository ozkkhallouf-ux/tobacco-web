"use strict";
// دليل قراءة فقط لتصنيف أسطر دفتر الزبائن من الإداري (lib/edari-line-kinds.js) قبل اعتماده (mapping.lineKinds.verified).
// يقرأ لقطة إداري محفوظة (مجلد edari-snapshot.ps1 -Profile full، مثل لقطات ناشر التقارير) ولا يتصل بأي شيء ولا يكتب
// إلا ملف الناتج. الناتج مجمّع بلا أسماء ولا معرّفات زبائن: لكل نمط (نوع الفاتورة، الجانب، صنف المقابل، رمز المقابل)
// العدد والمجموع بالدولار والنوع المقترح، ثم مجموع كل نوع، وعدد الحسابات التي فيها غير محسوم مادي (≥ 50$).
//
//   node accounting-provider/workers/edari-line-kinds-evidence.js --snapshot <مجلد لقطة> --out <ملف JSON> [--days 92]
//        [--opening-vouchers 10960,10999]   (تجربة قائمة قيود افتتاح مرشّحة بلا تعديل الإعداد)
// unresolvedDocs: أكبر المستندات غير المحسومة (رقم المستند، تاريخه، عدد الأسطر والحسابات، المجموع) لمراجعة المالك.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { createLineKindClassifier } = require("../lib/edari-line-kinds");
const { periodStart, PERIOD_DAYS } = require("../lib/edari-movement-rows");
const MAPPING = require(activeMappingFile());

const s = (v) => String(v == null ? "" : v).trim();
const r2 = (x) => Math.round(x * 100) / 100;
const MATERIAL_USD = 50;
const UNRESOLVED = new Set(["unknown", "other"]);

async function lineKindsEvidence({ snapshotDir, mapping = MAPPING, days = PERIOD_DAYS, now = Date.now(), openingVouchers = null } = {}) {
  if (openingVouchers) mapping = { ...mapping, lineKinds: { ...mapping.lineKinds, openingVouchers } };
  const { manifest, runQuery } = loadSnapshot(snapshotDir, { now });
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const accounts = await runQuery("accounts");
  const heads = await runQuery("invoices_changed");
  const parties = await adapter.getParties();
  const ledger = await adapter.getLedger();
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  const code = new Map(accounts.map((a) => [s(a.account_id), s(a.code)]));
  const partyKind = new Map(parties.map((p) => [s(p.partyId), s(p.kind)]));
  const headKind = new Map(heads.map((h) => [s(h.doc_id), s(h.book_code).split(":")[0]]));
  const from = periodStart(now, days);

  const patterns = new Map();
  const kinds = {};
  const unresolvedByAccount = new Map();
  const unresolvedDocs = new Map();
  let lines = 0, billKindMismatch = 0, billNoHead = 0, voucherUnitLines = 0;
  for (const e of ledger) {
    const party = partyKind.get(s(e.accountId));
    if (!party || !e.date || e.date < from) continue;
    lines++;
    const kind = classify(e);
    const contra = classify.contraClass(e);
    const billKind = Number(e.billKind) || 0;
    const book = classify.bookOf(e);
    if (billKind !== 0) {
      const hk = headKind.get(s(e.billSeq));
      if (hk == null) billNoHead++;
      else if (hk !== String(billKind)) billKindMismatch++;
    }
    const amount = Number(e.amountUsd) || 0;
    const voucherUnit = billKind !== 0 && classify.isVoucher(e);
    if (voucherUnit) voucherUnitLines++;
    const key = [party, billKind, book ? `${book.kind}/${book.channel}` : voucherUnit ? "voucher_unit" : billKind ? "no_book" : "voucher", e.debit ? "debit" : "credit", contra,
      contra === "account" || contra === "expense" || contra === "missing" ? code.get(s(e.contraId)) || `#${s(e.contraId)}` : "", kind].join("|");
    const p = patterns.get(key) || { count: 0, usd: 0 };
    p.count++; p.usd += amount; patterns.set(key, p);
    const k = kinds[kind] || (kinds[kind] = { count: 0, usd: 0 });
    k.count++; k.usd += amount;
    if (UNRESOLVED.has(kind)) {
      unresolvedByAccount.set(s(e.accountId), (unresolvedByAccount.get(s(e.accountId)) || 0) + amount);
      const dk = classify.docKey(e);
      const d = unresolvedDocs.get(dk) || { doc: dk, date: e.date, billKind, lines: 0, accounts: new Set(), usd: 0 };
      d.lines++; d.accounts.add(s(e.accountId)); d.usd += amount; unresolvedDocs.set(dk, d);
    }
  }
  const fields = ["partyKind", "billKind", "book", "side", "contraClass", "contraCode", "lineKind"];
  return {
    schema: "ozk.edari-line-kinds-evidence.v1",
    snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile },
    fromDate: from,
    periodDays: days,
    lines,
    checks: { billKindMismatch, billNoHead, voucherUnitLines },
    kinds: Object.fromEntries(Object.entries(kinds).sort().map(([k, v]) => [k, { count: v.count, usd: r2(v.usd) }])),
    accountsWithMaterialUnresolved: [...unresolvedByAccount.values()].filter((v) => v >= MATERIAL_USD).length,
    openingVouchers: [...(((mapping.lineKinds || {}).openingVouchers) || [])].map(s),
    unresolvedDocs: [...unresolvedDocs.values()].sort((a, b) => b.usd - a.usd).slice(0, 60)
      .map((d) => ({ doc: d.doc, date: d.date, billKind: d.billKind, lines: d.lines, accounts: d.accounts.size, usd: r2(d.usd) })),
    patterns: [...patterns.entries()]
      .map(([k, v]) => ({ ...Object.fromEntries(k.split("|").map((x, i) => [fields[i], x])), count: v.count, usd: r2(v.usd) }))
      .sort((a, b) => b.count - a.count),
    note: "read only, aggregated, no names or account ids; nothing was sent",
  };
}

async function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!/^--(snapshot|out|days|opening-vouchers)$/.test(argv[i])) throw new Error(`bad argument ${argv[i]}`);
    a[argv[i].slice(2)] = argv[++i];
  }
  if (!a.snapshot || !a.out) throw new Error("--snapshot and --out required");
  const days = a.days == null ? PERIOD_DAYS : Number(a.days);
  if (!Number.isInteger(days) || days < 1 || days > 400) throw new Error("--days must be 1..400");
  const openingVouchers = a["opening-vouchers"] == null ? null : a["opening-vouchers"].split(",").map(s).filter(Boolean);
  if (openingVouchers && (!openingVouchers.length || openingVouchers.some((v) => !/^\d+$/.test(v)))) throw new Error("--opening-vouchers must be comma separated voucher numbers");
  const res = await lineKindsEvidence({ snapshotDir: a.snapshot, days, openingVouchers });
  fs.writeFileSync(a.out, JSON.stringify(res, null, 2));
  process.stdout.write(`${JSON.stringify({ lines: res.lines, checks: res.checks, kinds: res.kinds, accountsWithMaterialUnresolved: res.accountsWithMaterialUnresolved, openingVouchers: res.openingVouchers, topUnresolvedDocs: res.unresolvedDocs.slice(0, 25), out: a.out })}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-line-kinds-evidence: ${err.message}\n`); process.exit(1); });
}

module.exports = { lineKindsEvidence };
