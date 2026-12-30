"use strict";
// قائمة قراءة فقط بأسطر دفتر الزبائن التي بقيت غير محسومة (unknown/other) بعد التصنيف، مع كل أسطر سندها، لمراجعة المالك
// قبل اعتماد mapping.lineKinds.verified. لا تتصل بأي شيء ولا تكتب إلا ملفي الناتج (JSON وMarkdown).
//
//   node accounting-provider/workers/edari-unresolved-lines.js --snapshot <مجلد لقطة> --out <ملف JSON> --md <ملف Markdown>
//        [--opening-vouchers 10960,10999] [--line-overrides <ملف JSON>]
//
// «التصنيف المقترح» دليل من السند نفسه فقط: سطر معاكس وحيد بالمبلغ نفسه، فيُقترح نوعه بقاعدة المصنِّف (صندوق ⇐ دفعة،
// زبون/مورد ⇐ نقل دين، مصروف أو حساب موظف ⇐ تسوية). أكثر من سطر معاكس مطابق بأنواع مختلفة ⇐ ملتبس. غير ذلك ⇐ لا دليل،
// والقرار للمالك. لا استنتاج من الاسم أو الملاحظة. ويعرض قيود الافتتاح المرشّحة بأرقامها ومجاميعها.
// الناتج فيه أسماء ومبالغ: يبقى على الجهاز ولا يدخل المستودع.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { createLineKindClassifier, lineKindConfig } = require("../lib/edari-line-kinds");
const { periodStart, PERIOD_DAYS } = require("../lib/edari-movement-rows");
const MAPPING = require(activeMappingFile());

const s = (v) => String(v == null ? "" : v).trim();
const r2 = (x) => Math.round(x * 100) / 100;
const MONEY = 0.01;
const UNRESOLVED = new Set(["unknown", "other"]);
const MAX_LINES = 80;
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));

async function unresolvedLines({ snapshotDir, mapping = MAPPING, openingVouchers = [], lineOverrides = [], now = Date.now(), days = PERIOD_DAYS } = {}) {
  mapping = { ...mapping, lineKinds: { ...mapping.lineKinds, openingVouchers, lineOverrides } };
  const cfg = lineKindConfig(mapping);
  const { manifest, runQuery } = loadSnapshot(snapshotDir, { now });
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const accounts = await runQuery("accounts");
  const heads = await runQuery("invoices_changed");
  const parties = await adapter.getParties();
  const ledger = await adapter.getLedger();
  const classify = createLineKindClassifier({ accounts, parties, heads, ledger, mapping });
  const acc = new Map(accounts.map((a) => [s(a.account_id), a]));
  const partyKind = new Map(parties.map((p) => [s(p.partyId), s(p.kind)]));
  const under = (id, masters) => ((acc.get(s(id)) || {}).ancestors || []).map(s).some((m) => masters.includes(m));

  // صنف الحساب كما يقرؤه المصنِّف، للعرض وللاقتراح.
  function classOf(id) {
    const k = s(id);
    if (!k) return "none";
    const code = s((acc.get(k) || {}).code);
    if (cfg.cashDiffCodes.includes(code)) return "cash_diff";
    if (under(k, cfg.cashMasters)) return "cash";
    if (cfg.employeeParties.has(k)) return "employee";
    if (partyKind.has(k)) return partyKind.get(k);
    if (cfg.invoiceDiscountCodes.includes(code) || cfg.discountCodes.includes(code)) return "discount";
    if (under(k, cfg.expenseMasters)) return "expense";
    return acc.has(k) ? "account" : "missing";
  }
  const SUGGEST = {
    cash: ["payment", "سطر صندوق مدين بالمبلغ نفسه في السند نفسه: قبض نقدي"],
    customer: ["debt_transfer", "سطر زبون آخر مدين بالمبلغ نفسه: نقل دين إلى زبون (سداد حسب الخيار A)"],
    supplier: ["debt_transfer", "سطر مورد مدين بالمبلغ نفسه: نقل دين إلى مورد (سداد حسب الخيار A)"],
    employee: ["adjustment", "سطر حساب موظف بالمبلغ نفسه: ليس سداداً (قرار المالك)"],
    expense: ["adjustment", "سطر مصروف بالمبلغ نفسه: تسوية، ليس سداداً"],
    discount: ["discount", "سطر حسم بالمبلغ نفسه: حسم"],
    cash_diff: ["adjustment", "سطر فروقات الصندوق بالمبلغ نفسه: تسوية"],
  };

  const byVoucher = new Map();
  for (const e of ledger) {
    const k = classify.docKey(e);
    if (!byVoucher.has(k)) byVoucher.set(k, []);
    byVoucher.get(k).push(e);
  }
  const lineView = (o) => ({
    entryId: s(o.entryId), accountCode: s((acc.get(s(o.accountId)) || {}).code), accountName: s(o.accountName || (acc.get(s(o.accountId)) || {}).name),
    accountClass: classOf(o.accountId), side: o.debit ? "debit" : "credit", amountUsd: r2(Number(o.amountUsd) || 0), remarks: s(o.remarks), posted: o.posted !== false,
  });

  const from = periodStart(now, days);
  const rows = [];
  for (const e of ledger) {
    if (partyKind.get(s(e.accountId)) !== "customer" || !e.date || e.date < from) continue;
    const kind = classify(e);
    if (!UNRESOLVED.has(kind)) continue;
    const lines = byVoucher.get(classify.docKey(e)) || [];
    const amt = Number(e.amountUsd) || 0;
    const contra = s(e.contraId) && s(e.contraId) !== "0" ? lineView({ ...e, accountId: e.contraId, accountName: null }) : null;
    const matches = lines.filter((o) => o !== e && !!o.debit !== !!e.debit && Math.abs((Number(o.amountUsd) || 0) - amt) <= MONEY);
    const matchClasses = [...new Set(matches.map((o) => classOf(o.accountId)))];
    let suggestion;
    if (contra) {
      const sug = SUGGEST[contra.accountClass];
      suggestion = sug && !e.debit
        ? { kind: sug[0], reason: `الحساب المقابل في السطر نفسه (${contra.accountName}): ${sug[1]}` }
        : { kind: null, reason: `الحساب المقابل في السطر (${contra.accountName}) من صنف «${contra.accountClass}» لا قاعدة له: قرار المالك` };
    } else if (matchClasses.length === 1 && SUGGEST[matchClasses[0]] && !e.debit) {
      suggestion = { kind: SUGGEST[matchClasses[0]][0], reason: SUGGEST[matchClasses[0]][1] + (matches.length > 1 ? ` (${matches.length} أسطر مطابقة من الصنف نفسه)` : "") };
    } else if (matchClasses.length > 1) {
      suggestion = { kind: null, reason: `ملتبس: أسطر معاكسة بالمبلغ نفسه من أصناف مختلفة (${matchClasses.join("، ")})` };
    } else {
      suggestion = { kind: null, reason: "لا سطر معاكس بالمبلغ نفسه في السند: لا دليل، القرار للمالك" };
    }
    const debitTotal = lines.filter((o) => o.debit).reduce((t, o) => t + (Number(o.amountUsd) || 0), 0);
    const creditTotal = lines.filter((o) => !o.debit).reduce((t, o) => t + (Number(o.amountUsd) || 0), 0);
    rows.push({
      customer: s(e.accountName || (acc.get(s(e.accountId)) || {}).name), customerCode: s((acc.get(s(e.accountId)) || {}).code), customerSeq: s(e.accountId),
      voucherNo: s(e.voucherNo), billKind: Number(e.billKind) || 0, date: s(e.date).slice(0, 10), side: e.debit ? "debit" : "credit",
      amountUsd: r2(amt), kind, posted: e.posted !== false, remarks: s(e.remarks), contra,
      voucher: { lines: lines.length, debitUsd: r2(debitTotal), creditUsd: r2(creditTotal), shown: lines.slice(0, MAX_LINES).filter((o) => o !== e).map(lineView) },
      suggestion,
    });
  }
  rows.sort((a, b) => b.amountUsd - a.amountUsd);

  const opening = [...cfg.openingVouchers].map((no) => {
    const lines = ledger.filter((e) => s(e.voucherNo) === no && classify.isVoucher(e));
    const sum = (xs) => r2(xs.reduce((t, o) => t + (Number(o.amountUsd) || 0), 0));
    const cust = lines.filter((e) => partyKind.get(s(e.accountId)) === "customer");
    return {
      voucherNo: no, dates: [...new Set(lines.map((e) => s(e.date).slice(0, 10)))], lines: lines.length,
      posted: lines.length ? lines.every((e) => e.posted !== false) : null, unposted: lines.filter((e) => e.posted === false).length,
      debitUsd: sum(lines.filter((e) => e.debit)), creditUsd: sum(lines.filter((e) => !e.debit)),
      accounts: new Set(lines.map((e) => s(e.accountId))).size,
      customerLines: cust.length, customerDebitUsd: sum(cust.filter((e) => e.debit)), customerCreditUsd: sum(cust.filter((e) => !e.debit)),
      remarks: [...new Set(lines.map((e) => s(e.remarks)).filter(Boolean))].slice(0, 5),
    };
  });

  return {
    schema: "ozk.edari-unresolved-lines.v1",
    readOnly: true,
    snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile },
    fromDate: from,
    openingVouchers, lineOverrides: lineOverrides.length, employeeParties: [...cfg.employeeParties],
    totals: {
      credit: { count: rows.filter((r) => r.side === "credit").length, usd: r2(rows.filter((r) => r.side === "credit").reduce((t, r) => t + r.amountUsd, 0)) },
      debit: { count: rows.filter((r) => r.side === "debit").length, usd: r2(rows.filter((r) => r.side === "debit").reduce((t, r) => t + r.amountUsd, 0)) },
      withSuggestion: rows.filter((r) => r.suggestion.kind).length,
    },
    rows,
    opening,
  };
}

const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const cell = (v) => s(v).replace(/\|/g, "/").replace(/\s+/g, " ");

function toMarkdown(r) {
  const out = [];
  out.push("# أسطر الزبائن غير المحسومة (قراءة فقط)", "");
  out.push(`- اللقطة: ${r.snapshot.finishedAt}. الفترة من ${r.fromDate}. قيود الافتتاح: ${r.openingVouchers.join("، ") || "—"}. أدلة الأمين: ${r.lineOverrides} سطراً.`);
  out.push(`- دائن غير محسوم: ${r.totals.credit.count} سطراً، ${fmt(r.totals.credit.usd)}$. مدين غير محسوم: ${r.totals.debit.count} سطراً، ${fmt(r.totals.debit.usd)}$. لها اقتراح من دليل السند: ${r.totals.withSuggestion}.`, "");
  for (const side of ["credit", "debit"]) {
    const list = r.rows.filter((x) => x.side === side);
    out.push(`## ${side === "credit" ? "الأسطر الدائنة (تخفّض دين الزبون)" : "الأسطر المدينة (تزيد دين الزبون)"}`, "");
    out.push("| # | الزبون | الرمز | السند | التاريخ | المبلغ $ | الحساب المقابل | البيان | مرحّل | التصنيف المقترح | السبب |", "|---|---|---|---|---|---|---|---|---|---|---|");
    list.forEach((x, i) => {
      const contra = x.contra ? `${x.contra.accountName} (${x.contra.accountCode})` : `بلا مقابل في السطر؛ السند ${x.voucher.lines} سطراً`;
      out.push(`| ${i + 1} | ${cell(x.customer)} | ${x.customerCode} | ${x.voucherNo} | ${x.date} | ${fmt(x.amountUsd)} | ${cell(contra)} | ${cell(x.remarks)} | ${x.posted ? "نعم" : "لا"} | ${x.suggestion.kind || "— (قرارك)"} | ${cell(x.suggestion.reason)} |`);
    });
    out.push("");
  }
  out.push("## أسطر كل سند", "");
  const seen = new Set();
  for (const x of r.rows) {
    if (seen.has(x.voucherNo)) continue;
    seen.add(x.voucherNo);
    out.push(`### السند ${x.voucherNo} — ${x.date} — ${x.voucher.lines} سطراً، مدين ${fmt(x.voucher.debitUsd)}$ / دائن ${fmt(x.voucher.creditUsd)}$`, "");
    out.push("| الحساب | الرمز | الصنف | الجانب | المبلغ $ | البيان |", "|---|---|---|---|---|---|");
    const own = r.rows.filter((y) => y.voucherNo === x.voucherNo);
    for (const y of own) out.push(`| **${cell(y.customer)}** (غير محسوم) | ${y.customerCode} | customer | ${y.side} | ${fmt(y.amountUsd)} | ${cell(y.remarks)} |`);
    for (const l of x.voucher.shown) if (!own.some((y) => y.customerSeq && l.accountCode === y.customerCode && l.amountUsd === y.amountUsd && l.side === y.side)) {
      out.push(`| ${cell(l.accountName)} | ${l.accountCode} | ${l.accountClass} | ${l.side} | ${fmt(l.amountUsd)} | ${cell(l.remarks)} |`);
    }
    if (x.voucher.lines > MAX_LINES) out.push(`| … | | | | | ${x.voucher.lines - MAX_LINES} سطراً إضافياً لم تُعرض |`);
    out.push("");
  }
  out.push("## قيود الافتتاح المرشّحة", "");
  out.push("| السند | التاريخ | الأسطر | مرحّل | مدين $ | دائن $ | حسابات | أسطر زبائن | مدين الزبائن $ | دائن الزبائن $ | البيان |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const o of r.opening) {
    out.push(`| ${o.voucherNo} | ${o.dates.join("، ")} | ${o.lines} | ${o.posted === null ? "—" : o.posted ? "نعم" : `لا (${o.unposted})`} | ${fmt(o.debitUsd)} | ${fmt(o.creditUsd)} | ${o.accounts} | ${o.customerLines} | ${fmt(o.customerDebitUsd)} | ${fmt(o.customerCreditUsd)} | ${cell(o.remarks.join(" / "))} |`);
  }
  out.push("");
  return out.join("\n");
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["snapshot", "out", "md"]) if (!out[need]) throw new Error(`--${need} required`);
  return out;
}

async function main(argv) {
  const a = args(argv);
  const overrides = a["line-overrides"] ? readJson(a["line-overrides"]) : [];
  const manifest = readJson(require("path").join(a.snapshot, "manifest.json"));
  const report = await unresolvedLines({
    snapshotDir: a.snapshot,
    openingVouchers: a["opening-vouchers"] ? a["opening-vouchers"].split(",").map(s).filter(Boolean) : [],
    lineOverrides: Array.isArray(overrides) ? overrides : overrides.rows || [],
    // ساعة اللقطة نفسها: نسخة محفوظة لا تُرفض لقدمها، والفترة تُحسب من وقتها.
    now: Date.parse(manifest.finishedAt || manifest.startedAt) + 60 * 1000,
  });
  fs.writeFileSync(a.out, JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(a.md, "﻿" + toMarkdown(report), "utf8");
  process.stdout.write(JSON.stringify({ totals: report.totals, opening: report.opening.length }) + "\n");
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });
}

module.exports = { unresolvedLines, toMarkdown };
