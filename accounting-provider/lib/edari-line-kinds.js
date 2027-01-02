"use strict";
// نوع كل سطر في دفتر حركات الزبائن من الإداري (lineKind، عقد v1 نفسه في tools/push-customer-movements.ps1)، كي يعود
// الحد الائتماني الذكي (customer-credit-snapshot) للعمل بعد تحويل الذمم: المحرّك مغلق (auto_credit_disabled) ما لم
// يحمل التقرير summary.lineKinds = "v1"، لأن دفتراً بلا نوع يخلط الحسم والمشتريات بالدفعات.
//
// التصنيف من العلاقات المحاسبية وحدها، لا من نص الملاحظة (كالأمين):
//   * سطر فاتورة (BillKind ≠ 0): نوع الفاتورة من رأسها (book_code ← mapping.books) + جانب السطر + الحساب المقابل.
//   * سطر سند (BillKind = 0): الحساب المقابل في سطر القيد، أو — لقيد مركب بلا مقابل — سطر صندوق معاكس مطابق المبلغ
//     في المستند نفسه (أو مجموع مطابق)؛ مطابقة صندوق وحسم معاً = ملتبس ⇒ unknown.
//   * ما لا يثبت نوعه = unknown (الموقع يعدّه غير محسوم: لا سحب ولا دفعة، والحساب بلا حد آلي إن كان مادياً).
//
// الاستعمال في المنتِج مشروط بـmapping.lineKinds.verified = true مع دليل قراءة على الجهاز (أداة
// workers/edari-line-kinds-evidence.js)؛ بدونه يبقى lineKind فارغاً والعلامة null كما كان (fail closed).

// آباء المجموعات في الشجرة (Seq)، القيم الافتراضية نفسها في المحوّل (DEFAULT_MASTERS؛ اختبار يثبت التطابق).
const { isVoucherLine } = require("./edari-voucher-unit");
const DEFAULT_MASTERS = Object.freeze({ cash: ["7"], expenses: ["44"] });

const s = (v) => String(v == null ? "" : v).trim();
const MONEY = 0.01;

// كل مجموعات الحسابات بالرمز (Num) أو بالأب في الشجرة (Seq)، من الإعداد نفسه الذي تستعمله بقية التقارير.
function lineKindConfig(mapping = {}) {
  const lk = mapping.lineKinds || {};
  const ja = mapping.journalAdjustments || {};
  const dm = mapping.dailyMovement || {};
  const masters = mapping.accountMasters || {};
  return {
    cashMasters: (masters.cash || DEFAULT_MASTERS.cash).map(s),
    expenseMasters: (masters.expenses || DEFAULT_MASTERS.expenses).map(s),
    // فروقات الصندوق: تسوية لا دفعة (كـ135 في الأمين).
    cashDiffCodes: (lk.cashDiffCodes || dm.liquidityExcludedCodes || []).map(s),
    // الحسم الممنوح بسند يدوي.
    discountCodes: (lk.discountCodes || ja.discountAccountCodes || []).map(s),
    // حسم رأس الفاتورة: يولّده الإداري قيداً على مصروف الحسم بالمبلغ نفسه (invoiceDiscountExpenseEvidence).
    invoiceDiscountCodes: (lk.invoiceDiscountCodes || ja.invoiceDiscountExpenseCodes || []).map(s),
    // الإضافة/التدوير: تسوية.
    extraCodes: (lk.extraCodes || ja.extraAccountCodes || []).map(s),
    // قيود الافتتاح/الترحيل بأرقامها، قائمة صريحة يعتمدها المالك (كنوع القيد «افتتاح» في الأمين). لا استنتاج
    // من التاريخ أو الملاحظة: سند خارج القائمة يبقى على قواعده.
    openingVouchers: new Set((lk.openingVouchers || []).map(s).filter(Boolean)),
    // حسابات رواتب وسلف الموظفين المسجّلة تحت شجرة الموردين في الإداري (قرار المالك 2026-12-13): نقل دين الزبون إليها
    // ليس سداداً، فتُعامل كمقابل مصروف (تسوية تُنقص الدين بلا احتساب دفعة). قائمة صريحة برقم الحساب (Seq)، لا بالاسم.
    employeeParties: new Set((lk.employeeParties || []).map((x) => s(x && typeof x === "object" ? x.seq : x)).filter(Boolean)),
    // أسطر سندات معتمدة من المالك بدليلها (مثل تصنيف الأمين المحفوظ لسندات استوردناها منه): التاريخ + رمز الحساب + الجانب
    // + المبلغ بالدولار ⇒ النوع. لا تمسّ إلا سطر سند لم يثبت نوعه بالقواعد (unknown/other)؛ ما ثبت لا يُستبدل.
    lineOverrides: (lk.lineOverrides || []).map(normalizeOverride),
    books: mapping.books || {},
  };
}

const OVERRIDE_KINDS = new Set(["sale_payment", "payment", "receipt", "discount", "return", "purchase", "purchase_payment",
  "purchase_return", "payment_out", "opening", "debt_transfer", "adjustment"]);
function normalizeOverride(o = {}) {
  const r = { date: s(o.date).slice(0, 10), accountCode: s(o.accountCode), side: s(o.side), amountUsd: Number(o.amountUsd), kind: s(o.kind) };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !r.accountCode || !["debit", "credit"].includes(r.side)
    || !(r.amountUsd > 0) || !OVERRIDE_KINDS.has(r.kind)) throw new Error(`bad line override ${JSON.stringify(o)}`);
  // سطر واحد في الإداري يجمع حركتين في الأمين (مثل دفعة + تسوية في اليوم نفسه): parts تقسمه بمبالغ الأمين
  // نفسها، ومجموعها يساوي السطر بالضبط، فلا احتساب مزدوج ولا مبلغ مخترع. kind يبقى نوع أكبر جزء للعرض.
  if (o.parts != null) {
    const parts = Array.isArray(o.parts) ? o.parts.map((x) => ({ kind: s(x && x.kind), amountUsd: Number(x && x.amountUsd) })) : [];
    const sum = parts.reduce((a, x) => a + x.amountUsd, 0);
    // نقل الدين يحتاج سطر طرف معاكس بمبلغه هو (الخيار A)، فلا يدخل جزءاً من سطر مقسوم.
    if (parts.length < 2 || parts.some((x) => !OVERRIDE_KINDS.has(x.kind) || x.kind === "debt_transfer" || !(x.amountUsd > 0))
      || Math.abs(sum - r.amountUsd) > MONEY)
      throw new Error(`bad line override parts ${JSON.stringify(o)}`);
    r.parts = parts;
  }
  // نقل دين أكّده المالك نصاً حين يجمع الإداري سطر الطرف المقابل مع حركات أخرى (مثل المجتهد 1,000 داخل سطر
  // مانشستر 5,000 = 1,000 تحويل + 4,000 دفعة في الأمين): لا يُشترط سطر معاكس بالمبلغ نفسه، والسبب إلزامي.
  if (o.ownerConfirmed != null) {
    if (r.kind !== "debt_transfer" || !s(o.ownerConfirmed)) throw new Error(`bad line override ownerConfirmed ${JSON.stringify(o)}`);
    r.ownerConfirmed = s(o.ownerConfirmed);
  }
  return r;
}

function lineKindsVerified(mapping = {}) {
  const lk = mapping.lineKinds;
  return !!(lk && lk.verified === true && s(lk.evidence));
}

// أسطر المالك (lineOverrides) بيانات إنتاج: لا تدخل المستودع. تُحفظ ملفاً محلياً على الجهاز
// (EdariReportPublisher\reference\line-kinds-overrides.json) والمستودع يثبّت بصمته SHA-256 وحدها
// (mapping.lineKinds.overridesSha256). بصمة مثبّتة + ملف غائب أو مختلف ⇒ لا مصنِّف إطلاقاً (fail closed: بلا lineKinds،
// فيبقى الحد الذكي مطفأً) مع سبب صريح؛ لا تصنيف جزئي بلا أدلة المالك.
// النتيجة: { enabled, reason, mapping } — mapping مع lineOverrides من الملف حين يُقبل.
function resolveLineKinds(mapping = {}, overridesText = null) {
  if (!lineKindsVerified(mapping)) return { enabled: false, reason: "not_verified", mapping };
  const lk = mapping.lineKinds;
  const pin = s(lk.overridesSha256).toLowerCase();
  if (!pin) return { enabled: true, reason: null, mapping };
  if (overridesText == null) return { enabled: false, reason: "overrides_missing", mapping };
  const text = String(overridesText).replace(/^\uFEFF/, "");
  const got = require("crypto").createHash("sha256").update(text, "utf8").digest("hex");
  if (got !== pin) return { enabled: false, reason: "overrides_hash_mismatch", mapping, sha256: got };
  let rows;
  try {
    const body = JSON.parse(text);
    rows = Array.isArray(body) ? body : body && Array.isArray(body.rows) ? body.rows : null;
    if (!rows) throw new Error("no rows");
    rows.forEach(normalizeOverride);
  } catch (e) {
    return { enabled: false, reason: "overrides_invalid", mapping, error: String(e && e.message || e).slice(0, 200) };
  }
  return { enabled: true, reason: null, sha256: got, rows: rows.length, mapping: { ...mapping, lineKinds: { ...lk, lineOverrides: rows } } };
}

// accounts: normalize.accounts (account_id, code, ancestors). parties: getParties() (partyId, kind).
// heads: رؤوس الفواتير (doc_id, book_code). ledger: getLedger() كاملاً (كل الحسابات) لقراءة القيد المركب.
function createLineKindClassifier({ accounts = [], parties = [], heads = [], ledger = [], mapping = {} } = {}) {
  const cfg = lineKindConfig(mapping);
  const acc = new Map(accounts.map((a) => [s(a.account_id), { code: s(a.code), ancestors: (a.ancestors || []).map(s) }]));
  const partyKind = new Map(parties.map((p) => [s(p.partyId), s(p.kind)]));
  const bookOf = new Map(heads.map((h) => [s(h.doc_id), cfg.books[s(h.book_code)] || null]));
  // سند من «وحدة السندات» في الإداري: BillKind 1/2 وBillSeq لا يقابل أي رأس في File15n (كل الرؤوس في اللقطة).
  // هو سند قبض/دفع لا فاتورة شراء (التعريف نفسه في adapter.receipts، #536)، فيُصنَّف كالسند (BillKind 0).
  // منذ 2026-12-17 الحكم بـForBill = 2 (lib/edari-voucher-unit.js): رقم السند صار يصادف رؤوس فواتير قديمة؛
  // التعريف بالرؤوس احتياط للقطة بلا ForBill فقط.
  const isVoucher = (e) => isVoucherLine(e, (seq) => !!s(seq) && bookOf.has(s(seq)));
  const codeOf = (id) => (acc.get(s(id)) || {}).code || "";
  const under = (id, masters) => { const a = acc.get(s(id)); return !!a && a.ancestors.some((m) => masters.includes(m)); };
  const isCashDiff = (id) => cfg.cashDiffCodes.includes(codeOf(id));
  const isCash = (id) => !!s(id) && under(id, cfg.cashMasters) && !isCashDiff(id);
  const isEmployee = (id) => cfg.employeeParties.has(s(id));
  const isParty = (id) => partyKind.has(s(id)) && !isEmployee(id);
  const hasCode = (id, list) => !!s(id) && list.includes(codeOf(id));

  // أسطر كل مستند: الفاتورة برقم رأسها، والسند برقمه.
  const docKey = (e) => (!isVoucher(e) && s(e.billSeq) ? `b:${s(e.billSeq)}` : `v:${s(e.voucherNo)}`);
  const byDoc = new Map();
  for (const e of ledger) { const k = docKey(e); if (!byDoc.has(k)) byDoc.set(k, []); byDoc.get(k).push(e); }
  // سطر معاكس في المستند نفسه على حساب يحقق الشرط (وبالمبلغ نفسه إن طُلب).
  const opposite = (e, test, sameAmount) => (byDoc.get(docKey(e)) || []).some((o) => o !== e && !!o.debit !== !!e.debit && test(o.accountId)
    && (!sameAmount || Math.abs(Number(o.amountUsd) - Number(e.amountUsd)) <= MONEY));

  const noContra = (e) => { const c = s(e.contraId); return !c || c === "0"; };
  const amt = (e) => Number(e.amountUsd) || 0;
  // حسم الرأس في قيد مركب: سطر مصروف الحسم المعاكس بالمبلغ نفسه.
  const invoiceDiscountMatch = (e) => opposite(e, (id) => hasCode(id, cfg.invoiceDiscountCodes), true);
  // دفعة في قيد مركب: وجود صندوق في المستند لا يكفي (مستند واحد قد يجمع دفعة وحسماً). الدليل سطر صندوق معاكس
  // بالمبلغ نفسه، أو أن مجموع أسطر الصندوق المعاكسة يساوي مجموع أسطر الجانب نفسه بلا مقابل (غير الصناديق وغير
  // الحسم المطابق) — قبض واحد من عدة زبائن. غير ذلك لا دليل.
  function cashMatch(e) {
    const lines = byDoc.get(docKey(e)) || [];
    const cash = lines.filter((o) => o !== e && !!o.debit !== !!e.debit && isCash(o.accountId));
    if (!cash.length) return false;
    if (cash.some((o) => Math.abs(amt(o) - amt(e)) <= MONEY)) return true;
    const peers = lines.filter((o) => !!o.debit === !!e.debit && noContra(o) && !isCash(o.accountId) && !invoiceDiscountMatch(o));
    if (!peers.includes(e)) return false;
    const sum = (xs) => xs.reduce((t, o) => t + amt(o), 0);
    return Math.abs(sum(peers) - sum(cash)) <= MONEY;
  }

  // المقابل: حقل الحساب المقابل في السطر، وإلا (قيد مركب) سطر معاكس مطابق المبلغ في المستند؛ إن طابق صندوقاً وحسماً
  // معاً فالعلاقة ملتبسة (ambiguous ⇒ unknown)، لا ترجيح.
  function contraClass(e) {
    const c = s(e.contraId);
    if (c && c !== "0") {
      if (isCashDiff(c)) return "cash_diff";
      if (isCash(c)) return "cash";
      if (hasCode(c, cfg.invoiceDiscountCodes)) return "invoice_discount";
      if (hasCode(c, cfg.discountCodes)) return "discount";
      if (hasCode(c, cfg.extraCodes)) return "extra";
      if (isEmployee(c)) return "employee";
      if (isParty(c)) return "party";
      if (under(c, cfg.expenseMasters)) return "expense";
      return acc.has(c) ? "account" : "missing";
    }
    const disc = invoiceDiscountMatch(e);
    const cash = cashMatch(e);
    if (disc && cash) return "ambiguous";
    if (disc) return "invoice_discount";
    if (cash) return "cash";
    return "none";
  }

  const overrideHit = (e) => {
    const code = codeOf(e.accountId);
    const side = e.debit ? "debit" : "credit";
    const day = s(e.date).slice(0, 10);
    const hits = cfg.lineOverrides.filter((o) => o.date === day && o.accountCode === code && o.side === side && Math.abs(o.amountUsd - amt(e)) <= MONEY);
    // تطابقان بنوعين أو تقسيمين مختلفين = ملتبس، لا ترجيح.
    const sig = (o) => o.kind + JSON.stringify(o.parts || null) + (o.ownerConfirmed ? "!" : "");
    return hits.length && hits.every((o) => sig(o) === sig(hits[0])) ? hits[0] : null;
  };

  function classify(e) {
    if (isVoucher(e) && cfg.openingVouchers.has(s(e.voucherNo))) return "opening";
    const kind = classifyByRules(e);
    if ((kind === "unknown" || kind === "other") && isVoucher(e) && cfg.lineOverrides.length) {
      const hit = overrideHit(e);
      const o = hit ? hit.kind : null;
      // نقل الدين سداد فقط إلى حساب زبون أو مورد (قرار المالك 2026-12-13، الخيار A): يلزم سطر طرف معاكس بالمبلغ نفسه
      // في السند نفسه، إلا ما أكّده المالك نصاً (ownerConfirmed). التحويل إلى مصاريف أو سلفة موظف يبقى غير محسوم.
      if (o === "debt_transfer" && !hit.ownerConfirmed && !opposite(e, isParty, true)) return kind;
      return o || kind;
    }
    return kind;
  }

  function classifyByRules(e) {
    const contra = contraClass(e);
    const debit = !!e.debit;
    if (!isVoucher(e)) {
      const book = s(e.billSeq) ? bookOf.get(s(e.billSeq)) : null;
      if (!book) return "unknown";
      switch (book.kind) {
        case "sale":
          if (contra === "invoice_discount" || contra === "discount") return debit ? "adjustment" : "discount";
          if (contra === "cash") return debit ? "unknown" : "sale_payment";
          if (contra === "extra") return "adjustment";
          return debit && (contra === "account" || contra === "none") ? "sale" : "unknown";
        case "sale_return":
          if (contra === "cash") return "unknown";
          return !debit && (contra === "account" || contra === "none") ? "return" : "unknown";
        case "purchase":
          if (contra === "cash") return debit ? "purchase_payment" : "unknown";
          return !debit && (contra === "account" || contra === "none") ? "purchase" : "unknown";
        case "purchase_return":
          return debit && (contra === "account" || contra === "none") ? "purchase_return" : "unknown";
        case "other":
          return "adjustment";
        default:
          return "unknown";
      }
    }
    switch (contra) {
      // القبض دفعة زبون فقط على حساب زبون (كتعريف الأرصدة)؛ الصرف من الصندوق للحساب payment_out.
      case "cash": return debit ? "payment_out" : ["customer", "personal"].includes(partyKind.get(s(e.accountId))) ? "payment" : "other";
      case "cash_diff": return "adjustment";
      case "discount":
      case "invoice_discount": return debit ? "adjustment" : "discount";
      case "extra": return "adjustment";
      case "party": return "debt_transfer";
      case "expense":
      case "employee": return "adjustment";
      case "account": return "other";
      default: return "unknown";
    }
  }
  // أجزاء سطر مقسوم بقرار المالك، فقط حين يكون التصنيف نفسه من التجاوز (سطر سند غير محسوم بالقواعد).
  classify.partsOf = (e) => {
    if (!cfg.lineOverrides.length || !isVoucher(e) || cfg.openingVouchers.has(s(e.voucherNo))) return null;
    const kind = classifyByRules(e);
    if (kind !== "unknown" && kind !== "other") return null;
    const o = overrideHit(e);
    return o && o.parts ? o.parts.map((x) => ({ ...x })) : null;
  };
  classify.contraClass = contraClass;
  classify.bookOf = (e) => (!isVoucher(e) && s(e.billSeq) ? bookOf.get(s(e.billSeq)) || null : null);
  classify.isVoucher = isVoucher;
  classify.docKey = docKey;
  return classify;
}

module.exports = { createLineKindClassifier, lineKindConfig, lineKindsVerified, resolveLineKinds, DEFAULT_MASTERS };
