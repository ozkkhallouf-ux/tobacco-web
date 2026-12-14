"use strict";
// سندات القبض والدفع من الإداري لعامل الأرشفة + تيليغرام (طلب المالك 2026-12-12) — قراءة فقط.
//
// الإداري لا يحفظ «نوع سند»: السند قيد يومية في File12n بلا فاتورة (BillKind = 0). التصنيف والرصيد والقالب هي
// نفسها حرفياً لأداة A4 اليدوية (tools/manual-a4-print/lib/voucher-source.js وvoucher-html.js)، تُستورد ولا تُنسخ:
//   • سند قبض: صندوق واحد مدين وحساب واحد دائن. • سند دفع: صندوق واحد دائن وحساب واحد مدين.
//   • مناقلة بين صندوقين، صرافة، قيد بلا صندوق، قيد بعدة حسابات مقابلة، قيد فاتورة ⇒ ليس سنداً ولا يُرسل.
//   • منقول من الأمين (AMN-… أو وسم «أمين») أو قبل وقت التحويل ⇒ لا يُرسل أبداً.
//
// سندات «وحدة السندات» (ForBill=2، BillKind 1=قبض R.V و2=دفع P.V، منذ #540) تدخل الرصد فقط بالخيار unit (مفتاح
// العامل vouchersUnit، افتراضياً مطفأ): بلا الخيار تبقى المجموعة قيود اليومية وحدها حرفياً كما كانت.
//
// الرصد بالبصمة كالفواتير (edari-sync-state.js): رؤوس القيود بلا «وقت تعديل» موثوق، والحذف لا يترك أثراً. بصمة كل
// رقم قيد = أسطره كما خُزّنت (بلا طوابع الوقت المتحركة). أول دورة = خط أساس فقط: كل القيود الموجودة تاريخية.

const crypto = require("crypto");
const path = require("path");

const A4 = path.join(__dirname, "..", "..", "tools", "manual-a4-print", "lib");
const voucherLib = require(path.join(A4, "voucher-source"));
const { buildVoucherHtml } = require(path.join(A4, "voucher-html"));

const DOC_TYPE_BY_KIND = Object.freeze({ receipt: "receipt", payment: "payment_voucher" });
const str = (v) => (v == null ? "" : String(v).trim());

// سطر من «وحدة السندات»: ForBill=2 ونوع سند قبض أو دفع. الشكل الكامل (نوع واحد، رقم سند واحد...) يحسمه التصنيف.
function isUnitRow(r) {
  return Number(r.ForBill || 0) === 2 && [1, 2].includes(Number(r.BillKind || 0));
}

// أسطر قيود اليومية التي ليست من فاتورة (ومع unit: أسطر وحدة السندات)، مجمّعة برقم القيد (File12n.Num).
function voucherRows(snap, { unit = false } = {}) {
  if (!Array.isArray(snap && snap.ledger_raw)) throw new Error("edari archive vouchers: ledger_raw missing (full snapshot required)");
  const byNum = new Map();
  for (const r of snap.ledger_raw) {
    if (Number(r.BillKind || 0) !== 0 && !(unit && isUnitRow(r))) continue;
    const num = str(r.Num);
    if (!/^[0-9]{1,9}$/.test(num) || num === "0") continue;
    if (!byNum.has(num)) byNum.set(num, []);
    byNum.get(num).push(r);
  }
  return byNum;
}

// بصمة قيد: ما يُطبع ويؤثر على الحساب كما خُزّن، بلا DtCreated/DtModified (تتغيّر بلا تغيير في المحتوى).
function voucherFingerprint(rows) {
  const norm = rows.map((r) => [str(r.Seq), str(r.Acc), str(r.Two), str(r.Dept), str(r.Am), str(r.Curr), str(r.Equal), str(r.Date), str(r.UnPosted), str(r.Exp1), str(r.Remarks)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return crypto.createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}

// مرجع المحتوى لتعديلات السندات التاريخية: ما يُطبع ويؤثر على الحساب بلا Seq ولا طوابع الوقت، فإعادة حفظ القيد
// بلا تغيير (أسطر بأرقام Seq جديدة) لا تُعدّ «تعديلاً فعلياً» ولا تُرسل (قرار المالك 2026-12-13: لا إعادة لما لم يتغيّر).
function voucherContent(rows) {
  const norm = rows.map((r) => JSON.stringify([str(r.Acc), str(r.Two), str(r.Dept), str(r.Am), str(r.Curr), str(r.Equal), str(r.Date), str(r.UnPosted), str(r.Exp1), str(r.Remarks)])).sort();
  return crypto.createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}
function contents(snap, opts = {}) {
  const out = {};
  for (const [num, rows] of voucherRows(snap, opts)) out[num] = voucherContent(rows);
  return out;
}

function fingerprints(snap, opts = {}) {
  const out = {};
  for (const [num, rows] of voucherRows(snap, opts)) out[num] = voucherFingerprint(rows);
  return out;
}

// قيود وحدة السندات وحدها (لخط أساسها المنفصل): كل رقم قيد كل أسطره من الوحدة.
function unitNumbers(snap) {
  const all = voucherRows(snap, { unit: true });
  return [...all.keys()].filter((num) => all.get(num).every(isUnitRow));
}

// الفرق مع آخر دورة: جديد، ومعدّل، ومحذوف (بالأرقام).
function diff(prev, cur) {
  const added = [], changed = [], deleted = [];
  for (const [num, fp] of Object.entries(cur)) {
    if (!(num in prev)) added.push(num);
    else if (prev[num] !== fp) changed.push(num);
  }
  for (const num of Object.keys(prev)) if (!(num in cur)) deleted.push(num);
  return { added, changed, deleted };
}

// قرار قيد واحد بقاعدة أداة A4 نفسها. يرجع { printable, kind, voucher, balance, html, blockReason, docType }.
// الجديد بوقت الإنشاء وحده (قرار المالك 2026-12-12 17:17Z): بوابة الأداة تقارن التاريخ المحاسبي أيضاً بيوم التحويل،
// فتُستدعى بحدّ زمني قديم جداً (بواباتها الأخرى كما هي: منقول، بلا تاريخ، سنة أخرى، صندوق...) ثم يُقارَن أقدم وقت
// إنشاء لأسطر القيد بوقت التحويل هنا. التاريخ المحاسبي الأصلي يبقى في السند كما هو.
const OPEN_BOUND = "1970-01-01T00:00:00Z";
function createdBefore(rows, cutoverAt) {
  const t = rows.map((r) => Date.parse(r.DtCreated || ""));
  if (!t.length || t.some((x) => !Number.isFinite(x))) return "unknown_created";
  return Math.min(...t) < Date.parse(cutoverAt) ? "before_cutover" : null;
}
// ignoreCreated: تعديل فعلي لسند سابق لخط الأساس (قرار المالك 2026-12-13) — لا شرط وقت إنشاء؛ بقية البوابات كما هي.
function classify(snap, num, { cutoverAt, mapping, noBalance, ignoreCreated = false, unit = false }) {
  if (!cutoverAt || !Number.isFinite(Date.parse(cutoverAt))) return { printable: false, kind: "no_cutover", blockReason: "no_cutover" };
  const items = voucherLib.classifyVouchers({ ...snap, voucher_lines_by_number: snap.ledger_raw }, { number: num, cutoverAt: OPEN_BOUND, mapping });
  if (!items.length) return { printable: false, kind: "missing", blockReason: "not_found" };
  const item = items[0];
  if (item.kind === "migrated" || item.kind === "undated" || item.kind === "other_year" || item.kind === "invoice") {
    return { printable: false, kind: item.kind, posted: item.isPosted, blockReason: item.blockReason };
  }
  if (!unit && item.source === "voucher_unit") return { printable: false, kind: "unit_disabled", blockReason: "unit_disabled" };
  const early = ignoreCreated ? null : createdBefore(voucherRows(snap, { unit }).get(str(num)) || [], cutoverAt);
  if (early) return { printable: false, kind: early, posted: item.isPosted, blockReason: early };
  if (!item.printable) return { printable: false, kind: item.kind, posted: item.isPosted, blockReason: item.blockReason };
  const balance = voucherLib.voucherBalance(snap, item, { noBalance, includesUnposted: true });
  const v = item.voucher;
  const rows = voucherRows(snap, { unit }).get(str(num)) || [];
  const created = rows.map((r) => r.DtCreated).filter(Boolean).sort()[0] || null;
  return {
    printable: true, kind: v.kind, posted: v.posted, voucher: v, balance, createdAt: created,
    docType: DOC_TYPE_BY_KIND[v.kind], html: buildVoucherHtml(v, balance),
  };
}

module.exports = { DOC_TYPE_BY_KIND, isUnitRow, unitNumbers, voucherRows, voucherFingerprint, voucherContent, contents, fingerprints, diff, classify };
