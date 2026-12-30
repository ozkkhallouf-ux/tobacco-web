#!/usr/bin/env node
"use strict";
// رسالة للمالك وحده عند تسجيل أي مصروف في الإداري (طلب المالك 2026-12-22) — قراءة فقط، بلا شبكة.
//
// يشغّله run-edari-archive.ps1 على لقطة الدورة نفسها، حين يوجد الملف expense-alerts.flag وحده. يطبع notices بعقد إشعارات
// الأرشيف نفسه ({key, text})، ويرسلها المشغّل عبر send-telegram-notification.ps1 إلى بوت الإدارة. لا صلة له ببوت الموظفين:
// المصاريف لا تصل مجموعة الموظفين أبداً.
//
// المصروف = سطر دفتر (File12n) على حساب تحت شجرة المصاريف (accountMasters.expenses، افتراضياً 44)، المصدر نفسه لمصاريف
// الملخص اليومي. قيود الفواتير (حسم الفاتورة على 4111) والمنقول من الأمين لا تُعدّ مصروفاً جديداً.
// أول تشغيل = خط أساس: لا رسالة عن أي مصروف سابق. بعده: جديد، ومعدّل، ومحذوف (لما سبق إبلاغه وحده).
// كل تغيير ينتظر أن يثبت في لقطتين متتاليتين كي لا يُبلَّغ قيد نصف محفوظ.

const { activeMappingFile } = require("../lib/fiscal-year");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const normalize = require("../adapters/edari-odbc/normalize");
const { parseAmeenMigrationTag } = require("../lib/ameen-migration-tag");
const { isVoucherLine } = require("../lib/edari-voucher-unit");

const STATE_DIR = path.join(process.env.ProgramData || process.env.PROGRAMDATA || path.join(os.homedir(), ".ozk"), "OZK-TOBACCO", "EdariArchive");
const CONFIRM_MS = 45_000;
const NOTICE_WINDOW_MS = 3 * 86_400_000; // كنافذة إشعارات الأرشيف؛ مفتاح الخادم يمنع التكرار خلالها
const MASS_DELETE_LIMIT = 5;
const migrated = (r) => [r.Remarks, r.Exp1].some((x) => /^\s*AMN-/i.test(String(x || "")) || parseAmeenMigrationTag(x));
const money = (n, iso) => `${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${iso === "USD" ? "$" : iso === "SYP" ? "ل.س" : iso}`;
const r2 = (x) => Math.round(x * 100) / 100;

// كل قيد فيه مصروف ⇒ { num, date, posted, lines: [{account, iso, amount (مدين − دائن), usd}], from, remarks }.
// الأسطر بترتيب رقمها في الدفتر: الاستعلام بلا ORDER BY، وترتيب الصفوف يختلف من موصل لآخر، والبصمة تشمل الترتيب
// (تبديل الموصل 2026-12-30 أرسل خمسة «مصروف معدّل» لقيود لم تتغيّر). rowOrder: ترتيب اللقطة، لترقية البصمات القديمة وحدها.
function expenseEntries(snap, mapping, { rowOrder = false } = {}) {
  const accounts = new Map(normalize.accounts(snap).map((a) => [a.account_id, a]));
  const curr = normalize.chartOf(snap).currency;
  const masters = ((mapping.accountMasters || {}).expenses || ["44"]).map(String);
  const isExpense = (l) => (accounts.get(l.account_id) || { ancestors: [] }).ancestors.some((m) => masters.includes(m));
  const nameOf = (l) => (accounts.get(l.account_id) || {}).name || `حساب ${l.account_id}`;
  const skip = new Set(snap.ledger_raw.filter(migrated).map((r) => String(r.Num).trim()));
  const byNum = new Map();
  for (const l of normalize.ledger(snap)) {
    // قيد يومية أو سند من وحدة السندات؛ قيد الفاتورة ليس مصروفاً أدخله أحد. بلا تاريخ = قيد افتتاحي.
    if (!isVoucherLine(l) || !l.date || skip.has(l.voucher_no) || !/^[1-9]\d{0,8}$/.test(l.voucher_no)) continue;
    if (!byNum.has(l.voucher_no)) byNum.set(l.voucher_no, []);
    byNum.get(l.voucher_no).push(l);
  }
  const out = new Map();
  for (const [num, own] of byNum) {
    if (!rowOrder) own.sort((a, b) => Number(a.entry_id) - Number(b.entry_id));
    const exp = own.filter(isExpense);
    if (!exp.length) continue;
    const byAcc = new Map();
    for (const l of exp) {
      const iso = curr[Number(l.currency || 0)] || `عملة ${l.currency}`;
      const key = `${l.account_id}|${iso}`;
      const x = byAcc.get(key) || { account: nameOf(l), iso, amount: 0, usd: 0 };
      const sign = l.debit ? 1 : -1;
      x.amount += sign * l.amount;
      x.usd += sign * l.amount_usd;
      byAcc.set(key, x);
    }
    out.set(num, {
      num, date: own[0].date.slice(0, 10), posted: own.every((l) => l.posted),
      lines: [...byAcc.values()].map((x) => ({ ...x, amount: r2(x.amount), usd: r2(x.usd) })),
      from: [...new Set(own.filter((l) => !isExpense(l)).map(nameOf))].slice(0, 3).join("، "),
      remarks: [...new Set(own.map((l) => l.remarks).filter(Boolean))].join(" — ").slice(0, 200),
    });
  }
  return out;
}

const TITLES = Object.freeze({ new: "💸 مصروف جديد في الإداري", edited: "✏️ مصروف معدّل في الإداري", deleted: "🗑️ مصروف أُلغي في الإداري" });
function noticeText(kind, e) {
  const R = "\u200F";
  const lines = [TITLES[kind]];
  for (const l of e.lines) {
    const usd = l.iso === "USD" ? "" : ` (≈ \u2066${money(l.usd, "USD")}\u2069)`;
    lines.push(`• \u2068${l.account}\u2069: \u2066${money(l.amount, l.iso)}\u2069${usd}${l.amount < 0 ? " (تخفيض مصروف)" : ""}`);
  }
  if (e.from) lines.push(`من: \u2068${e.from}\u2069`);
  if (e.remarks) lines.push(`البيان: \u2068${e.remarks}\u2069`);
  lines.push(`القيد: \u2066${e.num}\u2069 — \u2066${e.date}\u2069${e.posted ? "" : " — غير مرحّل"}`);
  return lines.map((l) => R + l).join("\n");
}

// state: { baselinedAt, order: 2 (بصمات بترتيب الدفتر), known: {num: {h, e, told}}, seen: {num: {h, since}}, notices: [{key, text, at}] }
function advance(state, current, { now, years, rowOrder = null }) {
  // الترحيل وحده ليس تعديلاً: ترحيل مصاريف الأسبوع دفعة واحدة لا يولّد سيل رسائل.
  const hash = ({ posted, ...e }) => crypto.createHash("sha256").update(JSON.stringify(e)).digest("hex").slice(0, 24);
  const cur = new Map([...current].map(([n, e]) => [n, { h: hash(e), e }]));
  if (!state.baselinedAt) {
    return { baselinedAt: new Date(now).toISOString(), order: 2, known: Object.fromEntries([...cur].map(([n, c]) => [n, { h: c.h }])), seen: {}, notices: [] };
  }
  const known = { ...state.known };
  // ترقية صامتة مرة واحدة: بصمة قديمة تطابق القيد نفسه بترتيب اللقطة = لم يتغيّر، فتُستبدل بلا رسالة. غير المطابق تعديل حقيقي.
  if (state.order !== 2 && rowOrder) {
    for (const [num, e] of rowOrder) if (known[num] && cur.has(num) && known[num].h === hash(e)) known[num] = { ...known[num], h: cur.get(num).h };
  }
  const seen = {};
  const notices = state.notices.filter((n) => now - Date.parse(n.at) <= NOTICE_WINDOW_MS);
  const add = (kind, num, h, e) => notices.push({ key: `edari-expense-${kind}-${e.date.slice(0, 4)}-${num}-${h}`, text: noticeText(kind, e), at: new Date(now).toISOString() });
  const settled = (num, h) => {
    const s = (state.seen || {})[num];
    if (s && s.h === h && now - s.since >= CONFIRM_MS) return true;
    seen[num] = s && s.h === h ? s : { h, since: now };
    return false;
  };
  for (const [num, c] of cur) {
    const k = known[num];
    if ((k && k.h === c.h) || !settled(num, c.h)) continue;
    add(k ? "edited" : "new", num, c.h, c.e);
    known[num] = { h: c.h, e: c.e, told: true };
  }
  const gone = Object.keys(known).filter((num) => !cur.has(num) && known[num].e && years.has(known[num].e.date.slice(0, 4)) && settled(num, "gone"));
  // حذف جماعي مفاجئ: لقطة ناقصة على الأرجح، فلا سيل رسائل. يبقى قيد الانتظار ويُبلَّغ حين يعود العدد طبيعياً.
  if (gone.length > MASS_DELETE_LIMIT) for (const num of gone) seen[num] = { h: "gone", since: now };
  else for (const num of gone) { add("deleted", num, known[num].h, known[num].e); delete known[num]; }
  return { ...state, order: 2, known, seen, notices };
}

function run({ snap, mapping, stateFile, now = Date.now() }) {
  let state = {};
  // ملف تالف يرمي: خط أساس صامت جديد كان سيُضيع مصاريف بلا تبليغ.
  if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const next = advance(state, expenseEntries(snap, mapping), { rowOrder: state.order === 2 ? null : expenseEntries(snap, mapping, { rowOrder: true }), now, years: new Set(snap.ledger_raw.map((r) => String(r.Date || "").slice(0, 4))) });
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(next));
  fs.renameSync(`${stateFile}.tmp`, stateFile);
  return { status: state.baselinedAt ? "ok" : "baseline", known: Object.keys(next.known).length, notices: next.notices.map(({ key, text }) => ({ key, text })) };
}

if (require.main === module) {
  try {
    const i = process.argv.indexOf("--snap");
    if (i < 0) throw new Error("--snap required");
    const { loadSnapshot } = require("./edari-shadow-sync");
    const mapping = require(activeMappingFile());
    console.log(JSON.stringify(run({ snap: loadSnapshot(process.argv[i + 1]).raw, mapping, stateFile: path.join(process.env.OZK_EDARI_EXPENSE_STATE || path.join(STATE_DIR, "expenses"), "state.json") })));
  } catch (e) {
    console.error(e && e.message);
    process.exit(1);
  }
}

module.exports = { expenseEntries, noticeText, advance, run, CONFIRM_MS };
