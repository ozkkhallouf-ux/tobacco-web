"use strict";
// صفوف أرصدة الزبائن والموردين من الإداري بشكل استعلام الأمين نفسه (tools/ameen-customer-balances-query.sql)،
// لتمرّ على Build-CustomerBalanceReport في ameen-sync-agent.ps1 كما هي: الموقع وتنبيهات الحد وتيليغرام
// وتقرير الذمم تبقى على المفاتيح الحالية (customerGuid للأمين)، والمصدر وحده يتغيّر.
//
// المصادر (كلها مخرجات المحوّل، لا جداول):
//   parties      getParties()   { partyId, code, name, kind: customer|supplier, currency }
//   balances     getBalances()  { accountId, balance (USD) } — الرصيد الرسمي (ميزان المراجعة)
//   ledger       getLedger()    أسطر القيود المعتمدة (المرحّلة وغير المرحّلة حسب ledgerIncludesUnposted)
//   cashAccountIds  معرّفات حسابات الصناديق (getCashMovement().cashboxes[].accountId)
//   lastInvoices    اختياري: { partyId → { lastSale, lastPurchase, lastSaleUsd, lastPurchaseUsd } } من الفواتير (القيمة صافية بالدولار). غيابه = علامة lastActivity فارغة،
//                   فيعرض الموقع «بانتظار المزامنة» بدل «لا توجد فواتير» الكاذبة.
//   ameenParties آخر تقرير أرصدة من الأمين { customerGuid, customerAccountGuid, name, creditLimit } — منه حد
//                الائتمان والمفاتيح فقط (حد الإداري غير مثبت بعد)، كي لا يتغيّر مفتاح أي زبون على الموقع.
//   mapResult    ناتج identity-map.validateMap؛ المعتمَد (approved) وحده، الكيان party.
//
// لا تقرير ناقص: زبون أمين بلا ربط معتمد، أو حساب إداري برصيد غير صفري لا يعود لزبون أمين، يوقف البناء كله.
// تقرير ناقص كان سيُظهر مديناً على أنه «بلا رصيد» ويُسقط تنبيه تجاوز الحد.

const { resolve, reverse } = require("./identity-map");
const { MONEY_TOLERANCE } = require("./comparator");
const { isVoucherLine } = require("./edari-voucher-unit");

const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const WINDOW_DAYS = 90;
const RECENT_PAYMENTS = 40;
const RECENT_MOVEMENTS = 10;

const desc = (a, b) => (s(a.date) < s(b.date) ? 1 : s(a.date) > s(b.date) ? -1 : Number(b.entryId) - Number(a.entryId));

function windowStart(now) {
  const d = new Date(now);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - WINDOW_DAYS * 86400000;
  return new Date(day).toISOString().slice(0, 10);
}

function buildEdariBalanceRows({ parties, balances, ledger, cashAccountIds, lastInvoices = null, ameenParties, mapResult, now = Date.now(), native = false, excludedPartyIds = [], invoiceHeadIds = null } = {}) {
  if (!mapResult || !mapResult.ok) return { ok: false, rows: [], problems: [{ kind: "MAP_INVALID", errors: (mapResult && mapResult.errors) || [] }] };
  if (!Array.isArray(cashAccountIds)) throw new Error("cashAccountIds must be an explicit array");
  const cash = new Set(cashAccountIds.map(s));
  // سند = قيد يومية (BillKind 0)، أو سند قبض/دفع من «وحدة السندات» في الإداري: BillKind 1/2 وBillSeq بلا رأس فاتورة
  // (التعريف نفسه في adapter.receipts، #536). بلا قائمة الرؤوس (invoiceHeadIds = null) يبقى التعريف القديم (BillKind 0).
  const heads = invoiceHeadIds ? new Set([...invoiceHeadIds].map(s)) : null;
  // سطر وحدة السندات يُعرف بـForBill = 2 (lib/edari-voucher-unit.js)؛ الرؤوس احتياط للقطة بلا ForBill فقط.
  const isVoucher = (e) => isVoucherLine(e, heads ? (seq) => heads.has(seq) : null);
  const partyById = new Map((parties || []).map((p) => [s(p.partyId), p]));
  const balById = new Map((balances || []).map((b) => [s(b.accountId), Number(b.balance)]));
  // الرصيد بعملة الحساب (getBalances: accountCurrency + balanceNative). غائب ⇒ الأعمدة null كما كانت.
  const nativeById = new Map((balances || []).map((b) => [s(b.accountId), { ccy: s(b.accountCurrency).toUpperCase(), value: b.balanceNative == null ? NaN : Number(b.balanceNative) }]));
  const byAccount = new Map();
  for (const e of ledger || []) {
    const k = s(e.accountId);
    if (!partyById.has(k)) continue;
    if (!byAccount.has(k)) byAccount.set(k, []);
    byAccount.get(k).push(e);
  }
  const from = windowStart(now);
  const problems = [];
  const rows = [];
  const used = new Set();

  if (native) return buildNative();

  for (const ap of ameenParties || []) {
    const guid = s(ap.customerGuid).toLowerCase();
    if (!guid) { problems.push({ kind: "NO_AMEEN_GUID", name: s(ap.name) }); continue; }
    let id;
    try {
      id = s(resolve(mapResult, "party", guid));
    } catch (err) {
      problems.push({ kind: err.code || "UNMAPPED", customerGuid: guid, name: s(ap.name) });
      continue;
    }
    // حساب إداري مدمج من عدة أطراف أمين (many_to_one): لا قاعدة توزيع معتمدة لرصيده ودفعاته، فنسخه كاملاً
    // لكل طرف يضاعف الرصيد. يُرفض حتى يقرّر المالك قاعدة توزيع.
    try {
      reverse(mapResult, "party", id);
    } catch (err) {
      problems.push({ kind: err.code === "AMBIGUOUS_REVERSE" ? "MERGED_TARGET" : err.code || "UNMAPPED", customerGuid: guid, edariId: id });
      continue;
    }
    const p = partyById.get(id);
    if (!p) { problems.push({ kind: "EDARI_PARTY_MISSING", customerGuid: guid, edariId: id }); continue; }
    if (!balById.has(id) || !Number.isFinite(balById.get(id))) { problems.push({ kind: "EDARI_BALANCE_MISSING", edariId: id }); continue; }
    used.add(id);
    rows.push(rowFor({ id, p, guid, name: s(ap.name) || s(p.name), accountGuid: s(ap.customerAccountGuid).toLowerCase(), limit: Number(ap.creditLimit) || 0 }));
  }
  return finish();

  // صف بشكل استعلام الأمين لحساب إداري واحد. guid/accountGuid: مفتاح الموقع، limit: حد الائتمان المعروف.
  function rowFor({ id, p, guid, name, accountGuid, limit }) {
    const supplier = s(p.kind) === "supplier";
    const lines = (byAccount.get(id) || []).filter((e) => e.date).sort(desc);
    // القبض من الزبون: سطر دائن في سند (لا فاتورة) مقابله صندوق. الدفع للمورد: مرآته (مدين). الحسم والتسويات خارجها
    // بنيوياً لأن مقابلها ليس صندوقاً — تعريف payment_lines في استعلام الأمين نفسه.
    const isPayment = (e) => isVoucher(e) && e.contraId && cash.has(s(e.contraId)) && (supplier ? e.debit : !e.debit);
    const pays = lines.filter(isPayment);
    const cashLines = lines.filter((e) => isVoucher(e) && e.contraId && cash.has(s(e.contraId)));
    const balance = balById.get(id);
    const inv = lastInvoices ? lastInvoices[id] || {} : null;
    return {
      customer_name: name,
      balance: r3(balance),
      credit_limit: r3(limit),
      remaining_limit: r3(limit - balance),
      last_payment_amount: pays[0] ? r3(pays[0].amountUsd) : 0,
      last_payment_date: pays[0] ? pays[0].date : null,
      last_payment_notes: pays[0] ? s(pays[0].remarks) : "",
      recent_payments_json: JSON.stringify(pays.slice(0, RECENT_PAYMENTS).map((e) => ({ amount: r3(e.amountUsd), date: e.date, notes: s(e.remarks), number: s(e.voucherNo) }))),
      payments_in_window: pays.filter((e) => e.date >= from).length,
      payments_window_start: from,
      recent_movements_json: JSON.stringify(lines.slice(0, RECENT_MOVEMENTS).map((e) => ({
        debit: e.debit ? r3(e.amountUsd) : 0, credit: e.debit ? 0 : r3(e.amountUsd), date: e.date, notes: s(e.remarks), number: s(e.voucherNo), type: isVoucher(e) ? 0 : 1,
      }))),
      customer_guid: guid,
      customer_account_guid: accountGuid,
      account_code: s(p.code),
      is_supplier: supplier ? 1 : 0,
      account_class: supplier ? "supplier" : "customer",
      // بعملة الحساب الأصلية (طلب عمر 2026-12-15): حساب الليرة برصيده بالليرة من الإداري (CTot1 − CTot2) بالرمز نفسه
      // الذي كان يرسله الأمين («ل.س.»)، فيعرضه الموقع ويجمعه مع حسابات عملته وحدها. balance (دولار) لا يتغيّر.
      // عملة أو رصيد غير معروفين ⇒ null فيرجع المستهلك إلى balance، لا صفر.
      ...accountCurrencyColumns(nativeById.get(id), balance),
      last_sale_invoice_date: inv ? inv.lastSale || null : null,
      last_purchase_invoice_date: inv ? inv.lastPurchase || null : null,
      last_sale_invoice_amount: inv ? inv.lastSaleUsd ?? null : null,
      last_purchase_invoice_amount: inv ? inv.lastPurchaseUsd ?? null : null,
      last_receipt_date: (cashLines.find((e) => !e.debit) || {}).date || null,
      last_disbursement_date: (cashLines.find((e) => e.debit) || {}).date || null,
    };
  }

  function finish(extra = {}) {
    if (!native) {
      for (const [id] of partyById) {
        if (used.has(id)) continue;
        const b = balById.get(id);
        if (Number.isFinite(b) && Math.abs(b) > MONEY_TOLERANCE) problems.push({ kind: "EDARI_BALANCE_UNCLAIMED", edariId: id, balance: r3(b) });
      }
    }
    if (!rows.length && !problems.length) problems.push({ kind: "NO_PARTIES" });
    if (problems.length) return { ok: false, rows: [], problems, ...extra };
    // علامة lastActivity في Build-CustomerBalanceReport تُرفع بوجود الأعمدة؛ بلا فواتير لا تُرسل الأعمدة أصلاً.
    if (!lastInvoices) for (const r of rows) { delete r.last_sale_invoice_date; delete r.last_purchase_invoice_date; delete r.last_sale_invoice_amount; delete r.last_purchase_invoice_amount; delete r.last_receipt_date; delete r.last_disbursement_date; }
    return { ok: true, rows, problems: [], ...extra };
  }

  // الإداري المصدر الوحيد (قرار المالك 2026-12-13): كل زبون ومورد في الإداري كما هو، بلا شرط ربط مع الأمين.
  //   * حساب له ربط معتمد واحد ⇒ يبقى على customerGuid الأمين وحسابه وحد ائتمانه من آخر تقرير أمين (إن وُجد)،
  //     فلا ينقطع حد الائتمان ولا كشف الحساب ولا الفواتير. الاسم والرصيد والدفعات من الإداري.
  //   * غير ذلك ⇒ customerGuid = "edari-party:<id>" (المفتاح نفسه في تقرير الفواتير)، حدّه 0 («بلا حد»).
  //   * معرّف أمين واحد لا يُعطى لحسابين: الثاني يأخذ معرّف الإداري.
  //   * حساب بلا رصيد رسمي في الإداري لا يُخترع له صفر: يُترك ويُذكر في warnings.
  function buildNative() {
    const ameenByGuid = new Map((ameenParties || []).map((ap) => [s(ap.customerGuid).toLowerCase(), ap]));
    const warnings = [];
    const usedGuids = new Set();
    const excluded = new Set((excludedPartyIds || []).map(s));
    for (const [id, p] of partyById) {
      if (excluded.has(id)) continue; // صندوق مسجّل كطرف (قرار المالك)، ليس زبوناً
      if (!balById.has(id) || !Number.isFinite(balById.get(id))) { warnings.push({ kind: "EDARI_BALANCE_MISSING", edariId: id, name: s(p.name) }); continue; }
      let guid = ameenPartyGuidOf(mapResult, id);
      if (guid && usedGuids.has(guid)) { warnings.push({ kind: "AMEEN_GUID_SHARED", edariId: id, customerGuid: guid }); guid = ""; }
      const ap = guid ? ameenByGuid.get(guid) : null;
      const key = guid || PARTY_NS + id;
      usedGuids.add(key);
      used.add(id);
      rows.push(rowFor({
        id, p, guid: key, name: s(p.name) || (ap && s(ap.name)) || `حساب الإداري ${id}`,
        accountGuid: (ap && s(ap.customerAccountGuid).toLowerCase()) || key, limit: ap ? Number(ap.creditLimit) || 0 : 0,
      }));
    }
    for (const [guid, ap] of ameenByGuid) if (guid && !usedGuids.has(guid)) warnings.push({ kind: "AMEEN_ONLY_PARTY", customerGuid: guid, name: s(ap.name) });
    return finish({ warnings, native: { parties: rows.length, nativeKeys: rows.filter((r) => r.customer_guid.startsWith(PARTY_NS)).length } });
  }
}

const PARTY_NS = "edari-party:";
// رموز عملة الحساب كما في تقرير الأمين (my000.Code)، كي لا يتغيّر تجميع الموقع لكل عملة.
const ACCOUNT_CCY_CODE = Object.freeze({ USD: "$", SYP: "ل.س." });

function accountCurrencyColumns(native, balanceUsd) {
  const ccy = native && native.ccy;
  if (ccy === "USD") return { account_currency: ACCOUNT_CCY_CODE.USD, account_currency_is_base: 1, balance_account_ccy: r3(balanceUsd) };
  if (ccy === "SYP" && Number.isFinite(native.value)) return { account_currency: ACCOUNT_CCY_CODE.SYP, account_currency_is_base: 0, balance_account_ccy: r3(native.value) };
  return { account_currency: null, account_currency_is_base: null, balance_account_ccy: null };
}

// معرّف الأمين للحساب إن كان له ربط معتمد واحد، وإلا "" (UNMAPPED أو ربط مدموج). أي خطأ آخر يُرمى.
function ameenPartyGuidOf(mapResult, edariId) {
  try {
    return s(reverse(mapResult, "party", edariId)).toLowerCase();
  } catch (err) {
    if (err.code === "UNMAPPED" || err.code === "AMBIGUOUS_REVERSE") return "";
    throw err;
  }
}

module.exports = { buildEdariBalanceRows, ameenPartyGuidOf, PARTY_NS, WINDOW_DAYS, RECENT_PAYMENTS };
