#!/usr/bin/env node
// ============================================================================
// معاينة تسوية كسور أرصدة الزبائن بالدولار (طلب عمر 2026-12-19) — قراءة ومعاينة فقط.
//
// لا يكتب على الإداري ولا الأمين ولا Supabase، ولا يتصل بأي شبكة أو قاعدة بيانات: يقرأ ملف تقرير أرصدة مُصدَّراً
// (JSON: مصفوفة items كما في inventory_reports.items، أو كائن فيه items) ويكتب ملفات معاينة فقط.
//
// لكل زبون بالدولار (accountClass=customer وحسابه بالدولار؛ الموردون والصناديق وحسابات الليرة مستثناة بالكامل):
//   الرصيد، الرصيد بعد حذف الكسر (الدالة المركزية src/customer-usd-money.js نفسها)، الكسر، وقيد التسوية المقترح:
//     رصيد مدين بكسر (100.75)  ⇒ دائن الزبون 0.75 / مدين «حساب فروقات التقريب والتسوية»
//     رصيد دائن بكسر (-44.72) ⇒ مدين الزبون 0.72 / دائن «حساب فروقات التقريب والتسوية»
// منع التكرار: التسوية تُحسب دائماً من الرصيد الحالي؛ حساب سُوّي فصار رصيده عدداً صحيحاً كسره 0 فلا قيد له. فإعادة
// المعاينة بعد التنفيذ تعطي صفراً، ولا يُعتمد على سجل خارجي.
// تحذيرات: الرصيد القريب جداً من الدولار التالي (كسر ≥ 0.99) — الحذف يُفقد قرابة دولار ويحتاج قرار عمر؛ ودقة
// المصدر (التقرير المنشور بثلاث منازل) — القيد الفعلي يُحسب من دفتر الإداري لحظة التنفيذ لا من هذه المعاينة.
//
// الاستعمال: node tools/customer-usd-fractions/settlement-preview.mjs --input report.json --out <مجلد> [--as-of <ISO>]
// المخرجات: settlement-preview.csv و settlement-preview.json و settlement-preview.md (بالعربية).
// ============================================================================
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const money = require("../ameen-autoprint/customer-usd-money.js").load();

export const NEAR_NEXT_DOLLAR = 0.99;
const r6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

// زبون بالدولار: نفس قاعدة الموقع (customerUsdWholeApplies) وتيليغرام وSQL.
export function isUsdCustomer(e) {
  if (!e || typeof e !== "object") return false;
  if (e.accountCurrencyIsBase === false) return false;
  const cls = String(e.accountClass ?? "").trim();
  if (cls) return cls === "customer";
  return e.isSupplier !== true;
}

export function previewSettlement(items, { asOf = null } = {}) {
  if (!Array.isArray(items)) throw new Error("items must be an array");
  const rows = [];
  let skippedNonUsd = 0;
  let invalid = 0;
  for (const e of items) {
    if (!isUsdCustomer(e)) { skippedNonUsd += 1; continue; }
    const balance = Number(e.balance);
    if (e.balance === null || e.balance === undefined || e.balance === "" || !Number.isFinite(balance)) { invalid += 1; continue; }
    const fraction = money.fraction(balance);
    const printed = money.truncate(balance);
    const decimals = (String(e.balance).split(".")[1] || "").length;
    rows.push({
      key: String(e.customerGuid || e.key || e.code || e.name || ""),
      name: String(e.name || ""),
      code: String(e.code || e.accountCode || ""),
      balance: r6(balance),
      printed,
      fraction,
      side: balance > 0 ? "debit" : balance < 0 ? "credit" : "zero",
      // القيد المقترح على حساب الزبون: عكس الكسر نفسه.
      customerDebit: fraction < 0 ? r6(-fraction) : 0,
      customerCredit: fraction > 0 ? r6(fraction) : 0,
      becomesZero: printed === 0 && balance !== 0,
      nearNextDollar: Math.abs(fraction) >= NEAR_NEXT_DOLLAR,
      sourceDecimals: decimals
    });
  }
  const withFraction = rows.filter((r) => r.fraction !== 0);
  const sum = (list, f) => r6(list.reduce((a, r) => a + f(r), 0));
  const summary = {
    asOf,
    usdCustomers: rows.length,
    skippedNonUsd,
    invalid,
    withFraction: withFraction.length,
    debitFractionAccounts: withFraction.filter((r) => r.fraction > 0).length,
    debitFractionTotal: sum(withFraction.filter((r) => r.fraction > 0), (r) => r.fraction),
    creditFractionAccounts: withFraction.filter((r) => r.fraction < 0).length,
    creditFractionTotal: sum(withFraction.filter((r) => r.fraction < 0), (r) => r.fraction),
    netFraction: sum(withFraction, (r) => r.fraction),
    grossFraction: sum(withFraction, (r) => Math.abs(r.fraction)),
    becomesZero: withFraction.filter((r) => r.becomesZero).length,
    becomesZeroTotal: sum(withFraction.filter((r) => r.becomesZero), (r) => r.balance),
    nearNextDollar: withFraction.filter((r) => r.nearNextDollar).length,
    alreadyWhole: rows.length - withFraction.length,
    maxSourceDecimals: rows.reduce((a, r) => Math.max(a, r.sourceDecimals), 0),
    // أثر القيد على حساب فروقات التقريب: مدين بمجموع كسور المدينين ودائن بمجموع كسور الدائنين ⇒ صافيه = netFraction مديناً.
    roundingAccountDebit: sum(withFraction.filter((r) => r.fraction > 0), (r) => r.fraction),
    roundingAccountCredit: sum(withFraction.filter((r) => r.fraction < 0), (r) => -r.fraction),
    totalBalanceBefore: sum(rows, (r) => r.balance),
    totalBalanceAfter: rows.reduce((a, r) => a + r.printed, 0)
  };
  withFraction.sort((a, b) => Math.abs(b.fraction) - Math.abs(a.fraction) || a.name.localeCompare(b.name, "ar"));
  return { summary, rows: withFraction };
}

const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows) {
  const head = ["name", "code", "key", "balance", "printed", "fraction", "side", "customer_debit", "customer_credit", "becomes_zero", "near_next_dollar", "source_decimals"];
  const lines = rows.map((r) => [r.name, r.code, r.key, r.balance, r.printed, r.fraction, r.side, r.customerDebit, r.customerCredit, r.becomesZero, r.nearNextDollar, r.sourceDecimals].map(csvCell).join(","));
  return `\ufeff${head.join(",")}\n${lines.join("\n")}\n`;
}

export function toMarkdown({ summary: s, rows }) {
  const f = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 3 });
  const lines = [
    "# معاينة تسوية كسور أرصدة الزبائن بالدولار (معاينة فقط — لا تنفيذ)",
    "",
    `- وقت المصدر: ${s.asOf || "غير محدد"}`,
    `- زبائن بالدولار: ${s.usdCustomers} (مستثنى: ${s.skippedNonUsd} مورد/ليرة/غير زبون، و${s.invalid} بلا رصيد صالح)`,
    `- حسابات فيها كسر: ${s.withFraction}، منها مدينة ${s.debitFractionAccounts} (مجموع كسورها ${f(s.debitFractionTotal)} $) ودائنة ${s.creditFractionAccounts} (${f(s.creditFractionTotal)} $)`,
    `- صافي الكسور: ${f(s.netFraction)} $ — مجموعها المطلق: ${f(s.grossFraction)} $`,
    `- حسابات تصبح صفراً: ${s.becomesZero} (مجموع أرصدتها ${f(s.becomesZeroTotal)} $)`,
    `- حسابات قريبة جداً من الدولار التالي (كسر ≥ ${NEAR_NEXT_DOLLAR}): ${s.nearNextDollar} — تحتاج قرار عمر`,
    `- أثر القيد على «فروقات التقريب والتسوية»: مدين ${f(s.roundingAccountDebit)} $ / دائن ${f(s.roundingAccountCredit)} $`,
    `- مجموع الأرصدة قبل: ${f(s.totalBalanceBefore)} $ — بعد: ${f(s.totalBalanceAfter)} $`,
    `- دقة المصدر: حتى ${s.maxSourceDecimals} منازل؛ القيد الفعلي يُحسب من دفتر الإداري لحظة التنفيذ.`,
    "",
    "| الزبون | الرمز | الرصيد | بعد الحذف | الكسر | مدين الزبون | دائن الزبون | ملاحظة |",
    "|---|---|---:|---:|---:|---:|---:|---|"
  ];
  for (const r of rows) {
    const note = [r.becomesZero ? "يصبح صفراً" : "", r.nearNextDollar ? "قريب من الدولار التالي" : ""].filter(Boolean).join("، ");
    lines.push(`| ${r.name.replace(/\|/g, "/")} | ${r.code} | ${f(r.balance)} | ${money.format(r.balance)} | ${f(r.fraction)} | ${r.customerDebit ? f(r.customerDebit) : ""} | ${r.customerCredit ? f(r.customerCredit) : ""} | ${note} |`);
  }
  return `${lines.join("\n")}\n`;
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const input = arg("--input");
  const out = arg("--out");
  if (!input || !out) {
    console.error("usage: settlement-preview.mjs --input <report.json> --out <dir> [--as-of <ISO>]");
    process.exit(2);
  }
  const parsed = JSON.parse(readFileSync(input, "utf8"));
  const items = Array.isArray(parsed) ? parsed : parsed.items;
  const result = previewSettlement(items, { asOf: arg("--as-of") || parsed.created_at || null });
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "settlement-preview.csv"), toCsv(result.rows));
  writeFileSync(path.join(out, "settlement-preview.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(path.join(out, "settlement-preview.md"), toMarkdown(result));
  console.log(JSON.stringify(result.summary));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
