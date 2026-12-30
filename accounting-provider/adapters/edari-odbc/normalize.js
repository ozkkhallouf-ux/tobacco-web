"use strict";
// تحويل لقطة الإداري الخام (أسماء جداول وحقول NexusDB كما هي) إلى الصفوف المحايدة التي يقرؤها
// adapter.js. كل قاعدة هنا مثبتة بقراءة على OZK2026 (C:\OZK-MIG\edari-connect-study، phase L،
// 2026-12-02): أرصدة File11n مطابقة لإعادة الحساب من القيود 385/385 ولميزان المراجعة المصدَّر من
// الواجهة، ومجموع مخزون المستودعات = File13n.CurTot1 في 447/447، وإجمالي كل فاتورة = مجموع أسطرها
// 11,890/11,890.
//
// لماذا SELECT * للجداول ذات الحقول العربية: إسقاط حقل نصي عربي بالاسم يفشل في مشغّل Devart
// ("Source string data is too wide")، وCAST يفسد الترميز. فاللقطة تأخذ الصف كاملاً، والانتقاء هنا.

const KIND_SIGN = Object.freeze({ 0: 1, 1: 1, 2: -1, 3: 1, 4: -1, 5: 1, 6: -1, 7: 1, 8: -1 });
const MASTER_TYPE = Object.freeze({ currency: 1, store: 2, book: 4 });

const str = (v) => (v == null ? "" : String(v).trim());
const numOr = (v, d) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
// طابع زمني من اللقطة: يجب أن يحمل الإزاحة (+03:00 ...). بلا إزاحة = غير معروف، فلا يُبنى عليه
// قرار إصدار (لو قُرئ وقت الإداري المحلي على أنه UTC لطُبعت فواتير أُنشئت قبل التحويل بساعات).
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// 1899-12-30 00:00 هو «التاريخ الفارغ» في الإداري (393 سطراً ورأسان، phase M2): ليس وقتاً حقيقياً.
const SENTINEL = /^1899-12-30T00:00:00/;
const zoned = (v) => (ZONED.test(str(v)) && !SENTINEL.test(str(v)) ? str(v) : null);
const ms = (v) => { const z = zoned(v); return z ? Date.parse(z) : NaN; };
const later = (a, b) => (!Number.isFinite(ms(b)) || ms(a) >= ms(b) ? a : b);
const truthy = (v) => v === true || v === 1 || /^(true|1|-1)$/i.test(str(v));

function need(raw, name) {
  const rows = raw[name];
  if (!Array.isArray(rows)) throw new Error(`snapshot: ${name} missing`);
  return rows;
}

function stores(raw) {
  return need(raw, "masters_raw").filter((r) => Number(r.Type) === MASTER_TYPE.store).map((r) => ({ storeSeq: str(r.Seq), num: str(r.Num), name: str(r.Name) }));
}

// مجموعة المادة: File13n.Group1 = FileAGrp.G_seq، والاسم FileAGrp.G_name (قراءة OZK2026 2026-12-14: 52 مجموعة،
// كل المواد الـ450 لها Group1 يقابل مجموعة، بلا تسلسل هرمي؛ الأسماء مطابقة حرفياً لمجموعات الأمين).
// لقطة بلا item_groups_raw (لقطات قديمة أو ملفات تشكيل أخرى) ⇒ group_name "" بلا تخمين، ويبقى احتياط المرجع.
function groupNames(raw) {
  const rows = raw.item_groups_raw;
  if (!Array.isArray(rows)) return null;
  const m = new Map();
  for (const g of rows) {
    const seq = str(g.G_seq);
    if (seq) m.set(seq, str(g.G_name));
  }
  return m;
}

function items(raw) {
  const groups = groupNames(raw);
  return need(raw, "items_raw").map((r) => ({
    item_id: str(r.Seq), code: str(r.Num), name: str(r.Name1),
    unit1_name: str(r.Unt1), unit2_name: str(r.Unt2), unit2_factor: numOr(r.UFactor2, null),
    unit3_name: "", unit3_factor: null,
    group_id: str(r.Group1), group_name: groups ? groups.get(str(r.Group1)) || "" : "",
  }));
}

// المستويات الخمسة كما هي، بلا افتراض أن الصفر «غير مستخدم». وحدة SellPrN غير مثبتة بعد ⇒ unit2 = null.
function prices(raw) {
  const out = [];
  for (const r of need(raw, "items_raw")) {
    for (let level = 1; level <= 5; level++) out.push({ item_id: str(r.Seq), level, unit1_price: numOr(r[`SellPr${level}`], 0), unit2_price: null, unit3_price: null });
  }
  return out;
}

// المخزون لكل مستودع من الحركات (Mst = رقم المستودع في الأسطر).
function stock(raw) {
  return need(raw, "stock_by_store").map((r) => ({ item_id: str(r.Mat), store_id: str(r.Mst), qty: numOr(r.Qty, 0) }));
}

// إجمالي المادة كما يحفظه الإداري؛ للتحقق المتقاطع مع مجموع المستودعات.
function itemTotals(raw) {
  return need(raw, "items_raw").map((r) => ({ item_id: str(r.Seq), code: str(r.Num), total: numOr(r.CurTot1, 0), avgCost: numOr(r.CurAvrg, null), lastCost: numOr(r.Last, null) }));
}

// الحسابات الفرعية وحدها (SubCount=0). الرصيد = Tot1 − Tot2 (موجب = مدين)، ويشمل القيود غير المرحّلة
// تماماً كما يعرضه ميزان المراجعة في واجهة الإداري.
function balances(raw) {
  const currencyOf = chartOf(raw).currency;
  return need(raw, "accounts_raw").filter((r) => Number(r.SubCount) === 0).map((r) => ({
    account_id: str(r.Seq), code: str(r.Num), name: str(r.Name1),
    balance: Math.round((numOr(r.Tot1, 0) - numOr(r.Tot2, 0)) * 1e6) / 1e6, currency: "USD",
    // بعملة الحساب (طلب عمر 2026-12-15): حساب الليرة CTot1 − CTot2 كما في كشفه بالإداري، والدولار = balance.
    // عملة أو حقول غائبة ⇒ null (لا يُخترع رصيد، ويبقى المستهلك على balance).
    account_currency: currencyOf[numOr(r.Acur, -1)] || null,
    balance_native: currencyOf[numOr(r.Acur, -1)] === "USD" ? Math.round((numOr(r.Tot1, 0) - numOr(r.Tot2, 0)) * 1e6) / 1e6
      : currencyOf[numOr(r.Acur, -1)] === "SYP" && (r.CTot1 != null || r.CTot2 != null) ? Math.round((numOr(r.CTot1, 0) - numOr(r.CTot2, 0)) * 1e4) / 1e4 : null,
  }));
}

// File11n: Master يحدد الحساب الأب. 82 زبائن دولار، 83 زبائن ليرة، 31 موردون، 7 صناديق،
// 44 مصاريف. Acur: 0 دولار، 2 ليرة. الأوراق فقط (SubCount = 0).
const ACCOUNT_CURRENCY = Object.freeze({ 0: "USD", 2: "SYP" });
const PARTY_MASTER = Object.freeze({ 82: "customer", 83: "customer", 31: "supplier" });
// شجرة الشركة التي أُخذت منها اللقطة: { currency, partyMaster }. الأرقام أعلاه لشركة 2026 وحدها؛ شركة كل سنة لها شجرتها
// ورموز عملاتها (83 في 2027 صناديق لا زبائن، والليرة 1 لا 2)، ويرفقها محمّل اللقطة من fiscal-years.json (attachChart).
const DEFAULT_CHART = Object.freeze({ currency: ACCOUNT_CURRENCY, partyMaster: PARTY_MASTER });
const chartOf = (raw) => (raw && raw.chart) || DEFAULT_CHART;
// ancestors: سلسلة الآباء كاملة (Master → Master الأب ...)، لأن الصندوق أو الزبون قد يقع تحت حساب
// فرعي من الأب المعرّف (7 أو 82 ...) لا تحته مباشرة؛ الأب المباشر وحده أسقط صناديق من الحركة.
function accounts(raw) {
  const currencyOf = chartOf(raw).currency;
  const all = need(raw, "accounts_raw");
  const parentOf = new Map(all.map((r) => [str(r.Seq), str(r.Master)]));
  const chain = (seq) => {
    const out = [];
    let cur = parentOf.get(seq);
    while (cur && cur !== "0" && !out.includes(cur) && out.length < 32) { out.push(cur); cur = parentOf.get(cur); }
    return out;
  };
  const has = (r, f) => r[f] !== undefined && r[f] !== null && r[f] !== "";
  return all.filter((r) => Number(r.SubCount) === 0).map((r) => ({
    account_id: str(r.Seq), code: str(r.Num), name: str(r.Name1), master: str(r.Master), ancestors: chain(str(r.Seq)),
    currency: currencyOf[numOr(r.Acur, -1)] || null,
    // الرصيد الافتتاحي في بطاقة الحساب (Bal، وCBal بعملة الحساب) ليس قيداً في File12n، ورصيد الإداري الرسمي
    // Tot1 − Tot2 = مجموع كل أسطر File12n (المؤرَّخة وغير المؤرَّخة) − Bal: مثبت على OZK2026 2026-12-13 في 394/394
    // حساباً، و51/51 بعملة الحساب (CTot1 − CTot2 = أسطر العملة − CBal). فالسالب مدين: الافتتاحي = −Bal.
    // حقل غائب ⇒ null (لقطة قديمة أو اختبار) فلا يُخترع رصيد.
    opening_balance: has(r, "Bal") ? -numOr(r.Bal, 0) : null,
    opening_balance_native: has(r, "CBal") ? -numOr(r.CBal, 0) : null,
    book_balance: has(r, "Tot1") || has(r, "Tot2") ? Math.round((numOr(r.Tot1, 0) - numOr(r.Tot2, 0)) * 1e6) / 1e6 : null,
    book_balance_native: has(r, "CTot1") || has(r, "CTot2") ? Math.round((numOr(r.CTot1, 0) - numOr(r.CTot2, 0)) * 1e4) / 1e4 : null,
  }));
}
function parties(raw) {
  const { partyMaster } = chartOf(raw);
  const kindOf = (a) => partyMaster[a.ancestors.find((m) => partyMaster[m])];
  return accounts(raw).filter((a) => kindOf(a)).map((a) => ({
    account_id: a.account_id, code: a.code, name: a.name, kind: kindOf(a), currency: a.currency,
  }));
}

// File12n: سطر قيد لكل حساب. Dept = مدين، Two = الحساب المقابل، BillKind 0 = سند (لا فاتورة).
// المبلغ بالدولار = Am × Equal. التاريخ 1899-12-30 = بلا تاريخ.
function ledger(raw) {
  return need(raw, "ledger_raw").map((r) => {
    const created = zoned(r.DtCreated), modified = zoned(r.DtModified);
    const cur = created && modified ? later(modified, created) : modified || created;
    const amount = numOr(r.Am, 0), rate = numOr(r.Equal, 1);
    return {
      entry_id: str(r.Seq), voucher_no: str(r.Num), date: SENTINEL.test(str(r.Date)) ? null : (str(r.Date) || null),
      account_id: str(r.Acc), contra_id: str(r.Two) || null, debit: truthy(r.Dept),
      amount, rate, amount_usd: Math.round(amount * rate * 1e6) / 1e6, currency: str(r.Curr) || null,
      bill_kind: numOr(r.BillKind, 0), bill_seq: str(r.BillSeq) || null, bill_no: str(r.BillNum) || null,
      // ForBill: 1 سطر فاتورة، 2 سطر من وحدة السندات (BillSeq رقم السند لا رأس فاتورة). غائب ⇒ null.
      for_bill: r.ForBill == null || str(r.ForBill) === "" ? null : numOr(r.ForBill, null),
      remarks: str(r.Exp1) || str(r.Remarks) || null, posted: !truthy(r.UnPosted),
      created_at: created, updated_at: modified, cursor: cur ? new Date(ms(cur)).toISOString() : "",
    };
  });
}

function watermark(raw) {
  const r = need(raw, "lines_watermark")[0] || {};
  const a = zoned(r.MaxCreated), b = zoned(r.MaxModified);
  if (!a && !b) return null;
  if (!a || !b) return a || b;
  return later(a, b);
}

function headsOf(raw) {
  if (Array.isArray(raw.invoice_heads_raw)) return raw.invoice_heads_raw;
  if (Array.isArray(raw.invoice_heads_changed)) return raw.invoice_heads_changed;
  throw new Error("snapshot: invoice heads missing");
}

// رؤوس File15n بلا طوابع زمنية؛ الفاتورة «متغيرة» إن تغيّر أحد أسطرها (DtCreated/DtModified).
// cursor الفاتورة = أحدث طابع في أسطرها.
function invoices(raw) {
  const lines = need(raw, "invoice_lines_changed");
  const byBill = new Map();
  for (const l of lines) {
    const k = str(l.BillSeq);
    if (!byBill.has(k)) byBill.set(k, []);
    byBill.get(k).push(l);
  }
  const heads = headsOf(raw).filter((h) => byBill.has(str(h.Seq)));
  // extra: 0 عن قصد — رأس فاتورة الإداري لا يحمل حقل إضافة؛ التدوير/الإضافة يُحتسب من سندات الحساب 333 اليدوية
  // (journalAdjustments في الربح اليومي)، فوضعه هنا يكرّره.
  const outHeads = heads.map((h) => {
    const ls = byBill.get(str(h.Seq));
    let cursor = null, created = null;
    for (const l of ls) {
      for (const t of [zoned(l.DtCreated), zoned(l.DtModified)]) if (t && (!cursor || ms(t) > ms(cursor))) cursor = t;
      const c = zoned(l.DtCreated);
      if (c && (!created || ms(c) < ms(created))) created = c;
    }
    return {
      doc_id: str(h.Seq), number: str(h.Num), book_code: `${numOr(h.Kind, -1)}:${numOr(h.Book, 0)}`, date: h.Date,
      party_id: str(h.Two) || null, party_name: null, store_id: null, currency: str(h.curr) || "1", rate: numOr(h.Equa, 1),
      total: numOr(h.Total, 0), discount: numOr(h.DisCnt, 0) + numOr(h.Discnt2, 0), extra: 0, paid: 0,
      posted: !truthy(h.UnPosted), created_at: created, updated_at: cursor, cursor: cursor ? new Date(ms(cursor)).toISOString() : "", remarks: str(h.remarks),
    };
  });
  const outLines = lines.map((l) => ({
    doc_id: str(l.BillSeq), line_no: numOr(l.Seq, 0), item_id: str(l.Mat), unit: str(l.OUnt) || "1", unit_factor: 1,
    qty: numOr(l.Quant, 0), price: numOr(l.Price, 0), discount: 0, extra: 0, store_id: str(l.Mst) || null,
    unit_cost: numOr(l.OCurAvrg, null), bonus: numOr(l.OBonus, 0), sign: KIND_SIGN[numOr(l.Kind, -1)] ?? null,
  }));
  return { heads: outHeads, lines: outLines };
}

// بصمة كل فاتورة (أسطر + رأس) لكشف الجديد والمعدّل والمحذوف دون طوابع زمنية في الرؤوس.
// المجاميع من استعلام invoice_fingerprint (مرور كامل)، أو تُحسب من الأسطر نفسها في المرور
// التزايدي — بالصيغة نفسها وبتقريب ثابت، فتتساوى البصمتان لنفس الفاتورة.
const r6 = (x) => Math.round(Number(x || 0) * 1e6) / 1e6;
function aggregatesFromLines(lines) {
  const m = new Map();
  for (const l of lines) {
    const k = str(l.BillSeq);
    const a = m.get(k) || { NLines: 0, Amt: 0, Qty: 0, MaxVer: 0 };
    a.NLines += 1;
    a.Amt += numOr(l.Quant, 0) * numOr(l.Price, 0);
    a.Qty += numOr(l.Quant, 0) + numOr(l.OBonus, 0);
    a.MaxVer = Math.max(a.MaxVer, numOr(l.Version, 0));
    m.set(k, a);
  }
  return m;
}
function fingerprints(raw) {
  const crypto = require("crypto");
  const agg = Array.isArray(raw.invoice_fingerprint)
    ? new Map(raw.invoice_fingerprint.map((r) => [str(r.BillSeq), r]))
    : aggregatesFromLines(need(raw, "invoice_lines_changed"));
  const out = new Map();
  for (const h of headsOf(raw)) {
    const k = str(h.Seq);
    const a = agg.get(k) || {};
    const body = JSON.stringify([h.Num, h.Kind, h.Book, str(h.Date), h.Two, h.curr, h.Equa, h.DisCnt, h.Discnt2, h.Total, truthy(h.UnPosted), str(h.remarks), Number(a.NLines || 0), r6(a.Amt), r6(a.Qty), Number(a.MaxVer || 0)]);
    out.set(k, crypto.createHash("sha256").update(body).digest("hex"));
  }
  return out;
}

// يقارن بصمتين (Map docId → hash): new / changed / deleted.
function diffFingerprints(prev, next) {
  const res = { added: [], changed: [], deleted: [] };
  for (const [k, h] of next) {
    if (!prev.has(k)) res.added.push(k);
    else if (prev.get(k) !== h) res.changed.push(k);
  }
  for (const k of prev.keys()) if (!next.has(k)) res.deleted.push(k);
  return res;
}

// يبني runQuery لـadapter.js من لقطة خام: { items_raw: [...], ... }.
function runQueryFromRaw(raw) {
  let inv = null, led = null;
  return async (name) => {
    switch (name) {
      case "items": return items(raw);
      case "prices": return prices(raw);
      case "stock": return stock(raw);
      case "balances": return balances(raw);
      case "invoices_changed": return (inv ||= invoices(raw)).heads;
      case "invoice_lines": return (inv ||= invoices(raw)).lines;
      case "parties": return parties(raw);
      case "accounts": return accounts(raw);
      case "ledger": return (led ||= ledger(raw));
      // File17n كما هو (Curr، Date، Equal = دولار لكل وحدة): سعر الليرة المعتمد في الإداري. لقطة بلا الجدول ⇒ [].
      case "currency_rates": return Array.isArray(raw.currency_rates) ? raw.currency_rates : [];
      default: throw new Error(`no normalized query ${name}`);
    }
  };
}

module.exports = { chartOf, zoned, aggregatesFromLines, KIND_SIGN, MASTER_TYPE, stores, items, prices, stock, itemTotals, balances, accounts, parties, ledger, ACCOUNT_CURRENCY, PARTY_MASTER, watermark, invoices, fingerprints, diffFingerprints, runQueryFromRaw };
