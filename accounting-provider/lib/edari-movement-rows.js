"use strict";
// دفتر حركات الزبائن من الإداري بشكل تقرير الأمين نفسه (tools/push-customer-movements.ps1 ← inventory_reports
// source=ameen_customer_movements)، كي يبقى كشف الحساب الرسمي في الموقع وزر PDF وربط الفاتورة بقيدها وذكاء الزبائن
// على المفاتيح الحالية بعد تحويل مجال الذمم. بدونه يبقى الموقع على آخر دفتر أمين ويطابقه مع أرصدة وفواتير الإداري
// الأحدث (مراجعة Codex على f135f85f).
//
// المصادر (مخرجات المحوّل، لا جداول):
//   parties   getParties()   { partyId, code, name, kind }
//   balances  getBalances()  { accountId, balance } — الرصيد الرسمي (Tot1 − Tot2) الآن
//   ledger    getLedger()    أسطر الدفتر المحتسبة (المرحّلة، وغير المرحّلة حسب ledgerIncludesUnposted)
//   ameenParties آخر تقرير أرصدة الأمين { customerGuid, name }: منه المفتاح والاسم فقط، كتقرير الأرصدة.
//   mapResult    identity-map.validateMap؛ المعتمَد وحده، الكيان party.
//
// العنصر لكل زبون (كما في الأمين): { name, customerGuid, openingBalance, closingBalance, movements[], truncated }
// والحركة: { date, debit, credit, notes, billGuid, balance, balanceChrono, docNew, docPrev, lineKind }.
//   * الترتيب: التاريخ ثم رقم السطر (Seq) — ترتيب دفتر الإداري. balance = balanceChrono (لا قاعدة «المدين قبل
//     الدائن» الخاصة بكشف الأمين؛ الكشف يطابق الإداري لا الأمين).
//   * الرصيد المتحرك يُبنى من الرصيد الرسمي رجوعاً: الختامي = Tot1 − Tot2، والافتتاحي = الرسمي − مجموع أسطر
//     الفترة. فالكشف يغلق على رصيد البطاقة نفسه دائماً ولا يُفترض الافتتاحي صفراً.
//   * billGuid = "edari:<BillSeq>" لسطر مولَّد من فاتورة (مفتاح المستند الموحّد نفسه في تقرير الفواتير)، وإلا "".
//     الموقع لا يربط فاتورة بقيدها إلا إن ساوى مبلغ القيد قيمة الفاتورة، فربط خاطئ يُرفض هناك.
//   * docPrev/docNew: رصيد قبل وبعد المستند كاملاً (أسطر الفاتورة أو السند نفسه على الحساب) إن تتالت أسطره؛ وإلا
//     رصيد السطر وحده، كحارس الأمين للقيود بلا سند.
//   * lineKind: من lib/edari-line-kinds.js حين يمرّر المنتِج المصنِّف (classify) — وهو لا يمرّره إلا بعد دليل قراءة
//     معتمد (mapping.lineKinds.verified)؛ عندها العلامة lineKinds = "v1". بلا مصنِّف: lineKind فارغ والعلامة null.
//     billLinks = null دائماً: الإداري لا يثبت بعد ربط المرتجع بفاتورته، والموقع بلا العلامة لا يربط
//     (src/app.js: RETURN_LINK_MARKER) بدل ربط كاذب.
//
// fail closed، لا تقرير ناقص: زبون أمين بلا ربط معتمد، حساب إداري مدمج من عدة أطراف، رصيد رسمي غائب، سطر بلا تاريخ
// على حساب زبون، أو حساب إداري برصيد أو حركة في الفترة لا يعود لزبون أمين ⇒ الحمولة كلها مرفوضة.

const { resolve, reverse } = require("./identity-map");
const { MONEY_TOLERANCE } = require("./comparator");
const { ameenPartyGuidOf, PARTY_NS } = require("./edari-balance-rows");
const { invoiceSeqOf } = require("./edari-voucher-unit");

const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const PERIOD_DAYS = 92;
const MAX_PER_CUSTOMER = 300;
const NOTES_MAX = 70;

const chrono = (a, b) => (s(a.date) < s(b.date) ? -1 : s(a.date) > s(b.date) ? 1 : Number(a.entryId) - Number(b.entryId));
const effect = (e) => (e.debit ? 1 : -1) * Number(e.amountUsd);
// سطر وحدة السندات (ForBill = 2) سند برقم قيده: BillSeq فيه رقم السند لا رأس فاتورة (lib/edari-voucher-unit.js).
const docKey = (e) => (invoiceSeqOf(e) ? `bill:${invoiceSeqOf(e)}` : `voucher:${s(e.voucherNo)}`);

function periodStart(now, days = PERIOD_DAYS) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - days * 86400000).toISOString().slice(0, 10);
}

// أسطر حساب واحد مرتبة زمنياً + رصيده الرسمي ⇒ حركات بشكل الأمين ورصيد أول الفترة.
function accountMovements(lines, official, from, classify = null) {
  const all = [...lines].sort(chrono);
  // الرصيد بعد كل سطر، رجوعاً من الرسمي.
  const after = new Array(all.length);
  let run = official;
  for (let i = all.length - 1; i >= 0; i--) { after[i] = run; run -= effect(all[i]); }
  const first = all.findIndex((e) => e.date >= from);
  const start = first < 0 ? all.length : first;
  const opening = start < all.length ? after[start] - effect(all[start]) : official;

  // حدود كل مستند على الحساب: متتالٍ ⇒ رصيد قبله وبعده كاملاً؛ متقطّع ⇒ لا تجميع.
  const span = new Map();
  all.forEach((e, i) => { const k = docKey(e); const v = span.get(k); if (v) { v.last = i; v.count++; } else span.set(k, { first: i, last: i, count: 1 }); });
  const movements = [];
  for (let i = start; i < all.length; i++) {
    const e = all[i];
    const v = span.get(docKey(e));
    const contiguous = v.last - v.first + 1 === v.count;
    const amount = r3(e.amountUsd);
    const parts = classify && classify.partsOf ? classify.partsOf(e) : null;
    if (parts) {
      // سطر مقسوم: حركة لكل جزء بالترتيب، والرصيد يتدرّج حتى رصيد السطر الكامل نفسه.
      let bal = after[i] - effect(e);
      parts.forEach((p, n) => {
        const pa = r3(p.amountUsd);
        bal = n === parts.length - 1 ? after[i] : bal + (e.debit ? 1 : -1) * pa;
        movements.push({
          date: e.date, debit: e.debit ? pa : 0, credit: e.debit ? 0 : pa, notes: s(e.remarks).slice(0, NOTES_MAX),
          billGuid: "", balance: r3(bal), balanceChrono: r3(bal),
          docNew: r3(contiguous ? after[v.last] : after[i]),
          docPrev: r3(contiguous ? after[v.first] - effect(all[v.first]) : after[i] - effect(e)),
          lineKind: p.kind,
        });
      });
      continue;
    }
    movements.push({
      date: e.date,
      debit: e.debit ? amount : 0,
      credit: e.debit ? 0 : amount,
      notes: s(e.remarks).slice(0, NOTES_MAX),
      billGuid: invoiceSeqOf(e) ? `edari:${invoiceSeqOf(e)}` : "",
      balance: r3(after[i]),
      balanceChrono: r3(after[i]),
      docNew: r3(contiguous ? after[v.last] : after[i]),
      docPrev: r3(contiguous ? after[v.first] - effect(all[v.first]) : after[i] - effect(e)),
      lineKind: classify ? classify(e) : "",
    });
  }
  return { opening, movements };
}

function buildEdariMovementRows({ parties, balances, ledger, ameenParties, mapResult, now = Date.now(), periodDays = PERIOD_DAYS, maxPerCustomer = MAX_PER_CUSTOMER, native = false, excludedPartyIds = [], classify = null } = {}) {
  if (!mapResult || !mapResult.ok) return { ok: false, items: [], problems: [{ kind: "MAP_INVALID", errors: (mapResult && mapResult.errors) || [] }] };
  const partyById = new Map((parties || []).map((p) => [s(p.partyId), p]));
  const balById = new Map((balances || []).map((b) => [s(b.accountId), Number(b.balance)]));
  const byAccount = new Map();
  const problems = [];
  for (const e of ledger || []) {
    const k = s(e.accountId);
    if (!partyById.has(k)) continue;
    if (!e.date) { problems.push({ kind: "UNDATED_LEDGER_LINE", edariId: k, entryId: s(e.entryId), voucherNo: s(e.voucherNo) }); continue; }
    if (!byAccount.has(k)) byAccount.set(k, []);
    byAccount.get(k).push(e);
  }
  const from = periodStart(now, periodDays);
  const items = [];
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
    const item = itemFor(id, s(ap.name) || s(p.name), guid);
    if (item) items.push(item);
  }
  return finish();

  function itemFor(id, name, guid) {
    const official = balById.get(id);
    const { opening, movements } = accountMovements(byAccount.get(id) || [], official, from, classify);
    if (Math.abs(opening) <= MONEY_TOLERANCE && !movements.length) return null;
    const truncated = movements.length > maxPerCustomer;
    const shown = truncated ? movements.slice(-maxPerCustomer) : movements;
    return {
      name,
      customerGuid: guid,
      // كالأمين: الافتتاحي = رصيد ما قبل أول حركة معروضة، فيصحّ بعد الاقتطاع أيضاً.
      openingBalance: r3(shown.length ? shown[0].balance - (shown[0].debit - shown[0].credit) : opening),
      closingBalance: r3(official),
      movements: shown,
      truncated,
    };
  }

  // الإداري المصدر الوحيد (قرار المالك 2026-12-13): كل حساب زبون/مورد في الإداري، بمفتاح الأمين إن كان له ربط
  // معتمد واحد وإلا "edari-party:<id>" — المفتاح نفسه الذي يعطيه تقرير الأرصدة الأصلي لنفس الحساب.
  function buildNative() {
    const warnings = [];
    const usedGuids = new Set();
    const excluded = new Set((excludedPartyIds || []).map(s));
    for (const [id, p] of partyById) {
      if (excluded.has(id)) continue; // صندوق مسجّل كطرف (قرار المالك)، ليس زبوناً
      if (!balById.has(id) || !Number.isFinite(balById.get(id))) { warnings.push({ kind: "EDARI_BALANCE_MISSING", edariId: id }); continue; }
      let guid = ameenPartyGuidOf(mapResult, id);
      if (guid && usedGuids.has(guid)) guid = "";
      const key = guid || PARTY_NS + id;
      usedGuids.add(key);
      used.add(id);
      const item = itemFor(id, s(p.name) || `حساب الإداري ${id}`, key);
      if (item) items.push(item);
    }
    return finish({ warnings });
  }

  function finish(extra = {}) {
    if (!native) for (const [id] of partyById) {
      if (used.has(id)) continue;
      const b = balById.get(id);
      const inPeriod = (byAccount.get(id) || []).some((e) => e.date >= from);
      if ((Number.isFinite(b) && Math.abs(b) > MONEY_TOLERANCE) || inPeriod) problems.push({ kind: "EDARI_ACCOUNT_UNCLAIMED", edariId: id, balance: Number.isFinite(b) ? r3(b) : null });
    }
    if (!items.length && !problems.length) problems.push({ kind: "NO_PARTIES" });
    if (problems.length) return { ok: false, items: [], problems, ...extra };
    return {
      ok: true,
      problems: [],
      ...extra,
      summary: {
        periodDays, fromDate: from, customers: items.length, maxPerCustomer, syncedAt: new Date(now).toISOString(),
        billLinks: null, lineKinds: classify ? "v1" : null,
      },
      items,
    };
  }
}

module.exports = { buildEdariMovementRows, accountMovements, periodStart, PERIOD_DAYS, MAX_PER_CUSTOMER };
