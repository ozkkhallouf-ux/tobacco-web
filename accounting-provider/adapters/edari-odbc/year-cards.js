"use strict";
// بطاقات سنة مالية واحدة لصفحة الربط، من لقطة قراءة (items_raw, item_groups_raw, accounts_raw, masters_raw). نقي.
//
// شجرة الحسابات تختلف بين السنتين والإداري يعيد استعمال المعرّف نفسه لحساب آخر (83 = زبائن ليرة في 2026، وصناديق الدولار
// في 2027). لذلك تُؤخذ المجموعات من fiscal-years.json لكل سنة، ومعرّف لا يحمل الرمز المسجَّل معه يوقف السنة كلها.
// activity: آخر دفعة وفاتورة وحركة لكل حساب (closingActivity)، للسنة الأقدم وحدها.
// openingLocked: السنة بدأت حركاتها، فرصيدها الحالي لم يعد افتتاحياً: لا يُرسل رصيد، ويبقى المحفوظ في الخادم.

const { accounts, ledger } = require("./normalize");
const { createLineKindClassifier } = require("../../lib/edari-line-kinds");

const text = (v) => (v === undefined || v === null ? "" : String(v).trim());
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

function cardError(code, message) {
  const e = new Error(`year cards: ${message}`);
  e.code = code;
  return e;
}

function groupsOf(chart, raw, year) {
  if (!chart || !Array.isArray(chart.cash) || !Array.isArray(chart.parties) || !Array.isArray(chart.balanceRoots) || !chart.currency) throw cardError("CHART_MISSING", `${year}: chart is not configured`);
  const bySeq = new Map(raw.accounts_raw.map((r) => [text(r.Seq), r]));
  const check = (g) => {
    const r = bySeq.get(text(g.seq));
    if (!r || text(r.Num) !== text(g.code)) throw cardError("CHART_CHANGED", `${year}: account ${g.seq} should be code ${g.code}, found ${r ? text(r.Num) : "nothing"}`);
    return text(g.seq);
  };
  return { cash: new Set(chart.cash.map(check)), parties: new Set(chart.parties.map(check)), roots: new Set(chart.balanceRoots.map(check)) };
}

function yearCards(raw, year, chart, { openingLocked = false, activity = null } = {}) {
  for (const k of ["items_raw", "item_groups_raw", "accounts_raw", "masters_raw"]) if (!Array.isArray(raw[k])) throw cardError("SNAPSHOT_INCOMPLETE", `${year}: ${k} missing`);
  const groups = groupsOf(chart, raw, year);
  const itemGroups = new Map(raw.item_groups_raw.map((g) => [text(g.G_seq), text(g.G_name)]));
  const accountNames = new Map(raw.accounts_raw.map((r) => [text(r.Seq), text(r.Name1)]));
  const cards = [];
  const add = (entity, seq, code, name, rest) => cards.push({ entity, seq: text(seq), code: text(code) || null, name: text(name), ...rest });

  for (const r of raw.items_raw) {
    const factor = Number(r.UFactor2);
    add("item", r.Seq, r.Num, r.Name1, { grp: itemGroups.get(text(r.Group1)) || null, unit: text(r.Unt1) || null, unit2: text(r.Unt2) || null, factor: factor > 0 ? factor : null });
  }
  for (const a of accounts({ ...raw, chart: { currency: chart.currency } })) {
    const entity = a.ancestors.some((m) => groups.cash.has(m)) ? "cashbox" : a.ancestors.some((m) => groups.parties.has(m)) ? "party" : null;
    // المجموعة المسجَّلة الفارغة ليست حساباً.
    if (!entity && (groups.cash.has(a.account_id) || groups.parties.has(a.account_id))) continue;
    // حسابات النتيجة (مصاريف، إيرادات، مبيعات...) تُقفل بنهاية السنة: لا رصيد يُرحَّل ولا يُسوّى.
    const nature = a.ancestors.some((m) => groups.roots.has(m)) ? "balance" : "nominal";
    const rest = { grp: accountNames.get(a.master) || null, currency: a.currency, nature, ...(activity && entity !== "cashbox" && nature === "balance" ? { activity: activity.get(a.account_id) || null } : {}) };
    if (nature === "nominal" && !entity) { add("account", a.account_id, a.code, a.name, rest); continue; }
    // بعملة البطاقة نفسها. حساب بالليرة بلا رصيد بالليرة = غير معروف، لا معادل الدولار.
    const balance = a.currency === "USD" ? a.book_balance : a.currency === "SYP" ? a.book_balance_native : null;
    add(entity || "account", a.account_id, a.code, a.name, { ...rest, ...(openingLocked ? {} : { balance: balance === null ? null : round(balance, 4) }) });
  }
  // Type 2 = مستودع. هويته رقمه (Num) لأنه ما تحمله أسطر الحركات، لا معرّف السجل.
  for (const r of raw.masters_raw) if (Number(r.Type) === 2) add("store", r.Num, r.Num, r.Name, {});

  const seen = new Set();
  for (const c of cards) {
    const k = `${c.entity}|${c.seq}`;
    if (!/^[0-9]+$/.test(c.seq) || !c.name) throw cardError("CARD_INVALID", `${year}: ${k} has no id or name`);
    if (seen.has(k)) throw cardError("CARD_DUPLICATE", `${year}: ${k} appears twice`);
    seen.add(k);
  }
  for (const entity of ["item", "party", "cashbox", "store"]) if (!cards.some((c) => c.entity === entity)) throw cardError("CARDS_EMPTY", `${year}: no ${entity} cards`);
  return cards;
}

// آخر دفعة وآخر فاتورة وآخر حركة لكل حساب من دفتر السنة. التصنيف نفسه المعتمد في كشف الزبائن (edari-line-kinds).
// الدفعة = سطر مقابله صندوق فعلاً: دائن لغير المورد (قبض)، ومدين للمورد (دفع). حسم أو شطب أو نقل دين ليس دفعة.
// قيود الافتتاح المعتمدة بأرقامها ليست حركة. since = أول تاريخ في الدفتر: ما قبله غير معروف، لا «لم يدفع أبداً».
function closingActivity(raw, chart, mapping) {
  const scoped = { ...raw, chart: { currency: chart.currency } };
  const accs = accounts(scoped);
  const suppliers = new Set(chart.parties.filter((g) => g.kind === "supplier").map((g) => text(g.seq)));
  const kindBySeq = new Map(chart.parties.map((g) => [text(g.seq), g.kind]));
  const parties = accs.flatMap((a) => { const g = a.ancestors.find((m) => kindBySeq.has(m)); return g ? [{ partyId: a.account_id, kind: kindBySeq.get(g) }] : []; });
  const supplier = new Set(accs.filter((a) => a.ancestors.some((m) => suppliers.has(m))).map((a) => a.account_id));
  const lines = ledger(scoped).map((e) => ({ entryId: e.entry_id, voucherNo: e.voucher_no, date: text(e.date).slice(0, 10), accountId: e.account_id, contraId: e.contra_id, debit: e.debit, amount: e.amount, amountUsd: e.amount_usd, currency: e.currency, billKind: e.bill_kind, billSeq: e.bill_seq, forBill: e.for_bill }));
  const heads = raw.invoice_heads_raw.map((h) => ({ doc_id: text(h.Seq), book_code: `${text(h.Kind)}:${text(h.Book)}` }));
  const classify = createLineKindClassifier({ accounts: accs, parties, heads, ledger: lines, mapping });
  const opening = new Set((mapping.lineKinds && mapping.lineKinds.openingVouchers || []).map(text));
  const out = new Map();
  let since = null;
  for (const e of lines) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) continue;
    if (!since || e.date < since) since = e.date;
    if (!out.has(e.accountId)) out.set(e.accountId, { last_payment: null, last_payment_amount: null, last_payment_currency: null, last_invoice: null, last_move: null });
    const a = out.get(e.accountId), voucher = classify.isVoucher(e);
    if (voucher && opening.has(text(e.voucherNo))) continue;
    if (!a.last_move || e.date > a.last_move) a.last_move = e.date;
    if (!voucher && ["sale", "purchase"].includes((classify.bookOf(e) || {}).kind) && (!a.last_invoice || e.date > a.last_invoice)) a.last_invoice = e.date;
    if (e.debit !== supplier.has(e.accountId) || classify.contraClass(e) !== "cash") continue;
    const currency = chart.currency[Number(e.currency || 0)] || null;
    // عدة دفعات في اليوم الأخير نفسه وبالعملة نفسها تُجمع؛ بعملة أخرى تبقى الأحدث قيداً.
    if (a.last_payment === e.date && a.last_payment_currency === currency) a.last_payment_amount = round(a.last_payment_amount + e.amount, 4);
    else if (!a.last_payment || e.date >= a.last_payment) Object.assign(a, { last_payment: e.date, last_payment_amount: round(e.amount, 4), last_payment_currency: currency });
  }
  for (const a of accs) out.set(a.account_id, { ...(out.get(a.account_id) || { last_payment: null, last_payment_amount: null, last_payment_currency: null, last_invoice: null, last_move: null }), since });
  return out;
}

// لقطة المخزون: كمية كل مادة بوحدتها الأولى في كل المستودعات، وكلفتها الوسطية وقتها. مجموع المستودعات يجب أن يساوي إجمالي الإداري.
function stockRows(raw, year) {
  const by = new Map(), known = new Set(raw.items_raw.map((r) => text(r.Seq)));
  for (const r of raw.stock_by_store) {
    if (!known.has(text(r.Mat))) throw cardError("STOCK_ORPHAN", `${year}: stock of item ${text(r.Mat)} has no card`);
    const stores = by.get(text(r.Mat)) || {};
    stores[text(r.Mst)] = round(Number(r.Qty), 4);
    by.set(text(r.Mat), stores);
  }
  return raw.items_raw.map((r) => {
    const stores = by.get(text(r.Seq)) || {}, qty = round(Object.values(stores).reduce((a, b) => a + b, 0), 4);
    if (!(Math.abs(qty - Number(r.CurTot1 || 0)) <= 0.001)) throw cardError("STOCK_MISMATCH", `${year}: item ${text(r.Seq)} stores do not add up to its total`);
    const factor = Number(r.UFactor2), cost = Number(r.CurAvrg);
    return { seq: text(r.Seq), code: text(r.Num) || null, name: text(r.Name1), unit: text(r.Unt1) || null, unit2: text(r.Unt2) || null, factor: factor > 0 ? factor : null, cost: cost > 0 ? round(cost, 6) : null, qty, stores };
  }).sort((a, b) => Number(a.seq) - Number(b.seq));
}

module.exports = { yearCards, closingActivity, stockRows };
