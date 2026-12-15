"use strict";
// رصيد الزبون على فاتورة الإداري (السابق والجديد) — مصدر واحد للطباعة الآلية (80mm وA4) وإعادة طباعة الكاشير
// وأداة A4 اليدوية، كي تعطي الفاتورة نفسها الرصيدين نفسيهما في كل مرة (طلب عمر 2026-12-15، البند 2).
//
// القواعد (طلب عمر 2026-12-15):
//   * الرصيد عند الفاتورة من دفتر الإداري وحده (partyAccount.atInvoiceNative، من محوّل الإداري: ledger-running.js)
//     بعملة الحساب الأصلية: حساب الليرة بالليرة كما في كشفه، لا الدولار × سعر اليوم.
//   * حساب بالدولار على فاتورة بالليرة: الدولار × سعر الفاتورة نفسها (ثابت في رأسها، فإعادة الطباعة تعطي الرقم نفسه).
//   * حساب بالليرة على فاتورة بالدولار: لا سعر معتمداً للتحويل ⇒ «تعذّر التحقق».
//   * حسابات الكاش العامة (no-balance-parties.json، بمعرّف الحساب Seq لا بالاسم) بلا سطر رصيد أصلاً.
//   * كل زبون فعلي آخر: الرصيدان ولو صفراً، أو — إن تعذّر الإثبات — لا رقم أبداً بل عبارة صريحة على الإيصال
//     (UNVERIFIED_NOTICE) وتسجيل وتنبيه للمالك من العامل (unverified: true).

const { verifySypBaseline } = require("./syp-balance-baseline");

const UNVERIFIED_NOTICE = "تعذّر التحقق من الرصيد";

const s = (v) => String(v == null ? "" : v).trim();

function unverified(reason, accountCurrency = null) {
  return { found: false, unverified: true, reason, accountCurrency };
}

// حساب ليرة بتاريخ منقول بعملة أخرى: سبب الرفض، أو null إن طابق خطَّ الأساس المعتمد (أو لا حاجة له).
function historyCheck(pa, sypBaseline) {
  const proof = pa.atInvoiceNative;
  if (!proof || !proof.needsBaseline) return null;
  if (sypBaseline && sypBaseline.rejected) return "syp_baseline_file_rejected";
  const h = proof.history;
  if (!h) return "syp_history_unverified";
  const v = verifySypBaseline(h.lines, { officialNative: h.officialNative, baseline: sypBaseline ? sypBaseline.get(s(pa.seq)) || null : null, currencyByCurr: h.currencyByCurr });
  return v.ok ? null : v.reason;
}

// item: { canonical, partyAccount } من buildCanonicalInvoices. noBalance: Set أرقام Seq لحسابات الكاش.
// sypBaseline: Map(Seq → خط أساس) من lib/syp-balance-baseline.js (ملف محلي يعتمده المالك)، أو null.
function invoiceBalanceAt(item, noBalance = null, sypBaseline = null) {
  const pa = item.partyAccount || {};
  if (noBalance && noBalance.has(s(pa.seq))) return { found: false, hidden: true };
  const proof = pa.atInvoiceNative;
  if (!proof) return unverified("balance_unproven_no_ledger", pa.currency || null);
  if (!proof.proven) return unverified(proof.reason || "balance_unproven", proof.currency || pa.currency || null);
  const hist = historyCheck(pa, sypBaseline);
  if (hist) return unverified(hist, proof.currency);
  const c = item.canonical;
  const invCcy = s(c.currency).toUpperCase();
  const acc = s(proof.currency).toUpperCase();
  let conv;
  if (acc === invCcy) conv = (x) => x;
  else if (acc === "USD" && invCcy === "SYP" && Number(c.rate) > 0) conv = (x) => x * Number(c.rate);
  else return unverified("account_currency_differs_from_invoice", acc);
  const current = conv(Number(proof.current));
  const previous = conv(Number(proof.previous));
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return unverified("balance_not_finite", acc);
  return { found: true, value: current, current, previous, source: "ledger", accountCurrency: acc };
}

// رصيد «الآن» بعملة الحساب للمعاينة وحدها (لا ورق): الحالي = الرسمي الآن، والسابق = الحالي − أثر الفاتورة.
function previewBalanceNow(item, noBalance = null, sypBaseline = null) {
  const pa = item.partyAccount || {};
  if (noBalance && noBalance.has(s(pa.seq))) return { found: false, hidden: true };
  const c = item.canonical;
  const invCcy = s(c.currency).toUpperCase();
  const acc = s(pa.currency).toUpperCase();
  let now;
  const hist = historyCheck(pa, sypBaseline);
  if (hist) return unverified(hist, acc || null);
  if (acc && acc === invCcy) now = Number(pa.balanceNative);
  else if (acc === "USD" && invCcy === "SYP") now = Number(pa.balanceNative) * Number(c.rate);
  else return unverified("account_currency_differs_from_invoice", acc || null);
  if (!Number.isFinite(now)) return unverified("balance_not_finite", acc);
  const effect = (c.total - c.discount + c.extra - c.paid) * (c.kind === "sale_return" ? -1 : 1);
  return { found: true, value: now, current: now, previous: now - effect, accountCurrency: acc };
}

// العرض والطباعة فقط (قرار عمر 2026-12-15، البند 4): رصيد على فاتورة بالليرة يُقرَّب لأقرب ليرة صحيحة؛ الحساب
// الداخلي (invoiceBalanceAt والإثبات وخط الأساس) يبقى بكامل دقته. نسخة جديدة، الأصل لا يتغيّر. الدولار كما هو.
function balanceForPrint(balance, canonical) {
  if (!balance || balance.found !== true || s(canonical && canonical.currency).toUpperCase() !== "SYP") return balance;
  const r = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x)) + 0 : x);
  return { ...balance, value: r(balance.value), current: r(balance.current), previous: r(balance.previous), displayRounded: true };
}

// سطر واحد يُسجَّل ويُرسل للمالك حين يتعذّر إثبات رصيد زبون فعلي على فاتورة.
function unverifiedAlert(item, balance, { path: via }) {
  const c = item.canonical, pa = item.partyAccount || {};
  return {
    at: new Date().toISOString(), via, number: c.number, docId: c.docId, date: c.date, channel: c.channel,
    partySeq: s(pa.seq), partyName: s(pa.name), accountCurrency: balance.accountCurrency || pa.currency || null, reason: balance.reason,
    message: `⚠️ تعذّر التحقق من رصيد الزبون «${s(pa.name)}» على الفاتورة ${c.number} (${c.date}) — طُبع الإيصال بلا رصيد مع عبارة «تعذّر التحقق». السبب: ${balance.reason}. راجع كشف الحساب في الإداري.`,
  };
}

// يضيف عبارة «تعذّر التحقق» إلى البيان (الرسّام الحي يطبع Description سطراً «البيان: …»؛ لا تغيير في الرسّام).
function withUnverifiedNotice(description) {
  const d = s(description);
  return d && d !== "-" ? `${d} | ${UNVERIFIED_NOTICE}` : UNVERIFIED_NOTICE;
}

module.exports = { UNVERIFIED_NOTICE, invoiceBalanceAt, balanceForPrint, previewBalanceNow, unverifiedAlert, withUnverifiedNotice };
