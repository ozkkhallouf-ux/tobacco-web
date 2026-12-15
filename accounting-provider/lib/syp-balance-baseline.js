"use strict";
// خط أساس أرصدة حسابات الليرة عند التحويل من الأمين إلى الإداري (تحقيق رصيد حساب ليرة، طلب عمر 2026-12-15).
//
// لماذا: تاريخ حسابات الليرة نُقل إلى الإداري بأسطر دولار (Curr=0، السعر في البيان)، والإداري يقيّم سطر الدولار
// على حساب الليرة بسعر ثابت في CTot، فرصيد الليرة الرسمي لـ39 من 44 زبون ليرة فعلي لا يساوي رصيده في الأمين عند
// التجميد. لا يُطبع رصيد ليرة لحساب تاريخه بعملة أخرى إلا إذا طابق رسميُّه الآن − حركاته بالليرة منذ التحويل
// رصيدَ الأمين بعملة الحساب عند التجميد (ledger-running.js: verifySypBaseline). وإلا «تعذّر التحقق».
//
// الملف محلي على الجهاز (فيه أسماء وأرصدة)، لا في Git، ويعتمده المالك:
//   { "schema": "ozk.syp-balance-baseline.v1", "cutoverDate": "2026-12-10", "approvedBy": "...", "approvedAt": "...",
//     "accounts": [ { "seq": "500", "name": "...", "ameenNative": 3000000, "corrections": ["7777"] } ] }
// corrections: أرقام قيود اليومية (رقم القيد) تصحّح فرق النقل لا حركات تجارية؛ لا تُدرج إلا بقرار المالك.

const fs = require("fs");
const crypto = require("crypto");

const SCHEMA = "ozk.syp-balance-baseline.v1";
const s = (v) => String(v == null ? "" : v).trim();

function parseSypBaseline(raw) {
  if (!raw || raw.schema !== SCHEMA || !Array.isArray(raw.accounts)) throw new Error(`syp baseline: ${SCHEMA} with accounts[] required`);
  const cutoverDate = s(raw.cutoverDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoverDate)) throw new Error("syp baseline: cutoverDate yyyy-MM-dd required");
  // مقترح غير معتمد لا يُستعمل للطباعة أبداً.
  if (!s(raw.approvedBy) || !Number.isFinite(Date.parse(s(raw.approvedAt)))) throw new Error("syp baseline: owner approval (approvedBy, approvedAt) required");
  const map = new Map();
  for (const a of raw.accounts) {
    const seq = s(a && a.seq);
    if (!/^\d+$/.test(seq)) throw new Error("syp baseline: Edari Seq numbers only");
    if (map.has(seq)) throw new Error(`syp baseline: duplicate account ${seq}`);
    const ameenNative = Number(a.ameenNative);
    if (a.ameenNative === null || a.ameenNative === undefined || a.ameenNative === "" || !Number.isFinite(ameenNative)) throw new Error(`syp baseline: account ${seq} ameenNative must be a number`);
    const corrections = Array.isArray(a.corrections) ? a.corrections.map(s) : [];
    if (corrections.some((x) => !/^\d+$/.test(x))) throw new Error(`syp baseline: account ${seq} corrections must be entry numbers`);
    map.set(seq, Object.freeze({ cutoverDate, ameenNative, corrections: Object.freeze(corrections) }));
  }
  return map;
}

// حماية الملف من التعديل غير المصرح به (شرط عمر 2026-12-15): الإعداد يثبّت بصمة SHA-256 للملف المعتمد
// (sypBalanceBaselineSha256)، وأي ملف بلا بصمة مثبّتة أو ببصمة مختلفة يُرفض كله. على الجهاز: كتابة المجلد للمدير
// وSYSTEM فقط. البصمة على البايتات كما هي (مع BOM إن وُجد).
function sypBaselineSha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function checkSypBaselineBytes(bytes, sha256) {
  const pin = s(sha256).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pin)) throw new Error("syp baseline: pinned sha256 required (sypBalanceBaselineSha256)");
  const got = sypBaselineSha256(bytes);
  if (got !== pin) throw new Error(`syp baseline: sha256 mismatch (file ${got.slice(0, 12)}…, pinned ${pin.slice(0, 12)}…)`);
  return JSON.parse(Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, ""));
}

// file فارغ ⇒ null (لا خط أساس: كل حساب ليرة بتاريخ منقول «تعذّر التحقق»). ملف تالف أو بصمة لا تطابق ⇒ خطأ صريح.
function readSypBaseline(file, { sha256 = null, readFile = fs.readFileSync } = {}) {
  if (!file) return null;
  return parseSypBaseline(checkSypBaselineBytes(readFile(file), sha256));
}

// للعمال: لا يوقف ملفٌّ مرفوض الطباعة، بل يصير كل رصيد ليرة بتاريخ منقول «تعذّر التحقق» بسبب صريح
// (syp_baseline_file_rejected) يصل في التنبيه، ويُسجَّل السبب مرة عند التحميل.
function loadSypBaseline(file, { sha256 = null, readFile = fs.readFileSync, log = () => {} } = {}) {
  if (!file) return null;
  try { return readSypBaseline(file, { sha256, readFile }); } catch (err) {
    log(`syp baseline rejected: ${err.message}`);
    const rejected = new Map();
    rejected.rejected = err.message;
    return rejected;
  }
}

// مقترح خط أساس للمراجعة (لا يُستعمل قبل اعتماد المالك): حسابات الإداري بالليرة (Acur=2) المربوطة بزبون أمين
// بالليرة في خريطة الهوية المعتمدة، ورصيده بعملته عند التجميد. لا يُدرج: حساب أمين بعملة أخرى، أو فيه أسطر بعملة
// أخرى (رصيده بعملته غير صافٍ)، أو غير مربوط. corrections: Map(seq → [أرقام قيود]) من قرار المالك وحده.
// excludeSeqs: حسابات الكاش العامة (no-balance-parties) لا تدخل خط الأساس أصلاً: لا رصيد لها على أي إيصال.
// كل صف يحمل مصدره (رمز الأمين ومعرّف حسابه وعملته وتاريخ آخر حركة فيه) للمراجعة الفردية؛ المحلّل يتجاهل الحقول الإضافية.
function proposeSypBaseline({ ameenFreeze, identityRows, accountsRaw, cutoverDate, corrections = new Map(), sypCode = "ل.س.", excludeSeqs = null }) {
  const ameen = new Map((ameenFreeze || []).map((r) => [s(r.customer_guid).toLowerCase(), r]));
  const accounts = new Map((accountsRaw || []).map((a) => [s(a.Seq), a]));
  const out = [], held = [];
  for (const row of identityRows || []) {
    if (row.entity !== "party" || row.status !== "approved") continue;
    const seq = s(row.edariId), acc = accounts.get(seq);
    if (!acc || Number(acc.Acur) !== 2) continue;
    if (excludeSeqs && excludeSeqs.has(seq)) continue;
    const am = ameen.get(s(row.ameenId).toLowerCase());
    const name = s(acc.Name1);
    if (!am) { held.push({ seq, name, reason: "ameen_customer_missing" }); continue; }
    if (s(am.currency_code) !== sypCode) { held.push({ seq, name, reason: "ameen_account_not_syp" }); continue; }
    if (Number(am.other_ccy_lines) > 0) { held.push({ seq, name, reason: "ameen_other_currency_lines" }); continue; }
    out.push({
      seq, name, edariCode: s(acc.Num), ameenCode: s(am.code), ameenAccountGuid: s(am.account_guid), ameenCurrency: "SYP",
      ameenLastMove: am.last_date ? s(am.last_date).slice(0, 10) : null, ameenNative: Math.round((Number(am.bal_native) || 0) * 100) / 100, // ضجيج القسمة على CurrencyVal في الأمين
      corrections: [...(corrections.get(seq) || [])].map(s),
    });
  }
  out.sort((a, b) => Number(a.seq) - Number(b.seq));
  return { doc: { schema: SCHEMA, cutoverDate, approvedBy: null, approvedAt: null, accounts: out }, held };
}

// ─── التحقق: هل يطابق الرصيد الرسمي بالليرة خطَّ الأساس؟ ─────────────────────────────────
// list: أسطر دفتر الحساب المحتسبة (بشكل normalize.ledger: date, voucher_no, debit, amount, currency).
// baseline: { cutoverDate, ameenNative, corrections }. الرسمي الآن − (أسطر الليرة منذ يوم التحويل عدا قيود التصحيح)
// يجب أن يساوي رصيد الأمين بعملة الحساب عند التجميد (± ليرة). سطر بعملة أخرى منذ التحويل ⇒ لا تحقق.
// القيود المصحّحة (فرق النقل) تُعدّ من التاريخ المنقول لا من حركات ما بعد التحويل. يرجع { ok, reason?, claimedAtCutover? }.
const BASELINE_TOLERANCE_SYP = 1;
function verifySypBaseline(list, { officialNative, baseline, currencyByCurr }) {
  if (!baseline) return { ok: false, reason: "syp_history_unverified_no_baseline" };
  const cut = s(baseline.cutoverDate);
  const ameen = Number(baseline.ameenNative);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cut) || !Number.isFinite(ameen)) return { ok: false, reason: "syp_baseline_invalid" };
  const corrections = new Set((baseline.corrections || []).map((x) => s(x)));
  // التصحيح المعتمد يُحتسب مرة واحدة فقط ضمن التاريخ المنقول: يجب أن يكون قيداً موجوداً فعلاً على هذا الحساب،
  // بالليرة، ومؤرخاً يوم التحويل أو بعده (قبل ذلك هو أصلاً من التاريخ فذكره يوحي بخطأ). وإلا لا تحقق.
  for (const no of corrections) {
    const hits = (list || []).filter((e) => s(e.voucher_no) === no);
    if (!hits.length) return { ok: false, reason: "syp_baseline_correction_missing" };
    for (const e of hits) {
      const ccy = (currencyByCurr || {})[s(e.currency) || "0"];
      if (!ccy || String(ccy).toUpperCase() !== "SYP" || s(e.date).slice(0, 10) < cut) return { ok: false, reason: "syp_baseline_correction_invalid" };
    }
  }
  // الأسطر قبل يوم التحويل لا تُجمع أبداً هنا: هي داخل الرسمي وداخل رصيد الأمين معاً، فجمعها ازدواج.
  let post = 0;
  for (const e of list || []) {
    if (s(e.date).slice(0, 10) < cut || corrections.has(s(e.voucher_no))) continue;
    const ccy = (currencyByCurr || {})[s(e.currency) || "0"];
    if (!ccy || String(ccy).toUpperCase() !== "SYP") return { ok: false, reason: "foreign_currency_after_cutover" };
    post += (e.debit ? 1 : -1) * Number(e.amount);
  }
  const claimed = Number(officialNative) - post;
  if (!Number.isFinite(claimed) || Math.abs(claimed - ameen) > BASELINE_TOLERANCE_SYP) return { ok: false, reason: "syp_baseline_mismatch", claimedAtCutover: claimed };
  return { ok: true, claimedAtCutover: claimed };
}

module.exports = { SCHEMA, parseSypBaseline, readSypBaseline, loadSypBaseline, sypBaselineSha256, checkSypBaselineBytes, proposeSypBaseline, verifySypBaseline, BASELINE_TOLERANCE_SYP };
