"use strict";
// بطاقات سنة مالية واحدة لصفحة الربط، من لقطة قراءة (items_raw, item_groups_raw, accounts_raw, masters_raw). نقي.
//
// شجرة الحسابات تختلف بين السنتين والإداري يعيد استعمال المعرّف نفسه لحساب آخر (83 = زبائن ليرة في 2026، وصناديق الدولار
// في 2027). لذلك تُؤخذ المجموعات من fiscal-years.json لكل سنة، ومعرّف لا يحمل الرمز المسجَّل معه يوقف السنة كلها.
// openingLocked: السنة بدأت حركاتها، فرصيدها الحالي لم يعد افتتاحياً: لا يُرسل رصيد، ويبقى المحفوظ في الخادم.

const { accounts } = require("./normalize");

const text = (v) => (v === undefined || v === null ? "" : String(v).trim());
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

function cardError(code, message) {
  const e = new Error(`year cards: ${message}`);
  e.code = code;
  return e;
}

function groupsOf(chart, raw, year) {
  if (!chart || !Array.isArray(chart.cash) || !Array.isArray(chart.parties) || !chart.currency) throw cardError("CHART_MISSING", `${year}: chart is not configured`);
  const bySeq = new Map(raw.accounts_raw.map((r) => [text(r.Seq), r]));
  const check = (g) => {
    const r = bySeq.get(text(g.seq));
    if (!r || text(r.Num) !== text(g.code)) throw cardError("CHART_CHANGED", `${year}: account ${g.seq} should be code ${g.code}, found ${r ? text(r.Num) : "nothing"}`);
    return text(g.seq);
  };
  return { cash: new Set(chart.cash.map(check)), parties: new Set(chart.parties.map(check)) };
}

function yearCards(raw, year, chart, { openingLocked = false } = {}) {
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
    // بقية دليل الحسابات (مصاريف، إيرادات، رأس مال...): بلا رصيد لأن الربط لا يحتاجه؛ والمجموعة المسجَّلة الفارغة ليست حساباً.
    if (!entity) {
      if (!groups.cash.has(a.account_id) && !groups.parties.has(a.account_id)) add("account", a.account_id, a.code, a.name, { grp: accountNames.get(a.master) || null, currency: a.currency });
      continue;
    }
    // بعملة البطاقة نفسها. حساب بالليرة بلا رصيد بالليرة = غير معروف، لا معادل الدولار.
    const balance = a.currency === "USD" ? a.book_balance : a.currency === "SYP" ? a.book_balance_native : null;
    add(entity, a.account_id, a.code, a.name, { grp: accountNames.get(a.master) || null, currency: a.currency, ...(openingLocked ? {} : { balance: balance === null ? null : round(balance, 4) }) });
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

module.exports = { yearCards };
