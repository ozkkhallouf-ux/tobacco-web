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
//   lastInvoices    اختياري: { partyId → { lastSale, lastPurchase } } من الفواتير. غيابه = علامة lastActivity فارغة،
//                   فيعرض الموقع «بانتظار المزامنة» بدل «لا توجد فواتير» الكاذبة.
//   ameenParties آخر تقرير أرصدة من الأمين { customerGuid, customerAccountGuid, name, creditLimit } — منه حد
//                الائتمان والمفاتيح فقط (حد الإداري غير مثبت بعد)، كي لا يتغيّر مفتاح أي زبون على الموقع.
//   mapResult    ناتج identity-map.validateMap؛ المعتمَد (approved) وحده، الكيان party.
//
// لا تقرير ناقص: زبون أمين بلا ربط معتمد، أو حساب إداري برصيد غير صفري لا يعود لزبون أمين، يوقف البناء كله.
// تقرير ناقص كان سيُظهر مديناً على أنه «بلا رصيد» ويُسقط تنبيه تجاوز الحد.

const { resolve, reverse } = require("./identity-map");
const { MONEY_TOLERANCE } = require("./comparator");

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

function buildEdariBalanceRows({ parties, balances, ledger, cashAccountIds, lastInvoices = null, ameenParties, mapResult, now = Date.now() } = {}) {
  if (!mapResult || !mapResult.ok) return { ok: false, rows: [], problems: [{ kind: "MAP_INVALID", errors: (mapResult && mapResult.errors) || [] }] };
  if (!Array.isArray(cashAccountIds)) throw new Error("cashAccountIds must be an explicit array");
  const cash = new Set(cashAccountIds.map(s));
  const partyById = new Map((parties || []).map((p) => [s(p.partyId), p]));
  const balById = new Map((balances || []).map((b) => [s(b.accountId), Number(b.balance)]));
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
    const supplier = s(p.kind) === "supplier";
    const lines = (byAccount.get(id) || []).filter((e) => e.date).sort(desc);
    // القبض من الزبون: سطر دائن في سند (لا فاتورة) مقابله صندوق. الدفع للمورد: مرآته (مدين). الحسم والتسويات خارجها
    // بنيوياً لأن مقابلها ليس صندوقاً — تعريف payment_lines في استعلام الأمين نفسه.
    const isPayment = (e) => e.billKind === 0 && e.contraId && cash.has(s(e.contraId)) && (supplier ? e.debit : !e.debit);
    const pays = lines.filter(isPayment);
    const cashLines = lines.filter((e) => e.billKind === 0 && e.contraId && cash.has(s(e.contraId)));
    const balance = balById.get(id);
    const limit = Number(ap.creditLimit) || 0;
    const inv = lastInvoices ? lastInvoices[id] || {} : null;
    rows.push({
      customer_name: s(ap.name) || s(p.name),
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
        debit: e.debit ? r3(e.amountUsd) : 0, credit: e.debit ? 0 : r3(e.amountUsd), date: e.date, notes: s(e.remarks), number: s(e.voucherNo), type: e.billKind === 0 ? 0 : 1,
      }))),
      customer_guid: guid,
      customer_account_guid: s(ap.customerAccountGuid).toLowerCase(),
      account_code: s(p.code),
      is_supplier: supplier ? 1 : 0,
      account_class: supplier ? "supplier" : "customer",
      // بعملة الحساب: غير مثبت للإداري بعد ⇒ null («غير معروف») فيرجع المستهلك إلى balance، لا صفر.
      account_currency: null,
      account_currency_is_base: null,
      balance_account_ccy: null,
      last_sale_invoice_date: inv ? inv.lastSale || null : null,
      last_purchase_invoice_date: inv ? inv.lastPurchase || null : null,
      last_receipt_date: (cashLines.find((e) => !e.debit) || {}).date || null,
      last_disbursement_date: (cashLines.find((e) => e.debit) || {}).date || null,
    });
  }
  for (const [id] of partyById) {
    if (used.has(id)) continue;
    const b = balById.get(id);
    if (Number.isFinite(b) && Math.abs(b) > MONEY_TOLERANCE) problems.push({ kind: "EDARI_BALANCE_UNCLAIMED", edariId: id, balance: r3(b) });
  }
  if (!rows.length && !problems.length) problems.push({ kind: "NO_PARTIES" });
  if (problems.length) return { ok: false, rows: [], problems };
  // علامة lastActivity في Build-CustomerBalanceReport تُرفع بوجود الأعمدة؛ بلا فواتير لا تُرسل الأعمدة أصلاً.
  if (!lastInvoices) for (const r of rows) { delete r.last_sale_invoice_date; delete r.last_purchase_invoice_date; delete r.last_receipt_date; delete r.last_disbursement_date; }
  return { ok: true, rows, problems: [] };
}

module.exports = { buildEdariBalanceRows, WINDOW_DAYS };
