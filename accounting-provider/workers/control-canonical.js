"use strict";
// لقطة الإداري الخام ← مدخلات منظومة الرقابة (قراءة فقط؛ لا يكتب شيئاً في أي مكان).
//
// يبني من لقطة edari-snapshot.ps1 (الملف الشخصي full) ثلاثة أشياء:
//   1. documents: وثائق موحّدة لسجل الرقابة (src/control-audit-trail.js):
//      • invoice:<File15n.Seq>   رأس + أسطر file14n بالمعرّف الثابت (Seq السطر).
//      • voucher:u<BillKind>:<BillSeq>  سندات وحدة السندات (ForBill = 2؛ 1 قبض، 2 دفع) — #554.
//      • voucher:j<Num>          قيود يومية يدوية (BillKind 0).
//      • fx:<Curr>:<Date|base>   أسعار الصرف (File17n)، مع تنبيه مراقب الإعدادات القائم (edari-settings-guard).
//      أسطر الدفتر المولّدة من الفواتير (ForBill = 1) لا تُعدّ سنداً: الفاتورة نفسها مراقبة.
//   2. saleLines: أسطر البيع والمرتجع للمشروعين 2 و5 (كلفة السطر وقت البيع OCurAvrg، القناة من دفتر الفاتورة).
//   3. receipts: سندات القبض من وحدة السندات (للمشروع 3: مطابقة التعهدات).
//
// اكتمال المرور: complete = true فقط إذا كانت اللقطة profile = full ويبدأ نطاقها (since) قبل بداية النافذة،
// أي أن كل رأس وكل سطر في النافذة مقروء. أي لقطة أخرى (incremental، fingerprint بلا أسطر، فشل جزئي) ⇒
// complete = false، فلا يُعلن أي حذف (ضابط المشروع 1).
//
// الموظف المسؤول: لا حقل «مستخدم» مثبت في File15n/file14n حتى اليوم. mapping.control.actorField (غائب افتراضياً)
// يُضبط فقط بعد قراءة على الجهاز تثبت العمود ودلالته؛ قبل ذلك actor = null دائماً.

const normalize = require("../adapters/edari-odbc/normalize");
const { isVoucherUnitLine } = require("../lib/edari-voucher-unit");
const { evaluateEdariSettings } = require("../lib/edari-settings-guard");
const { BOOK_NAMES } = require("../lib/edari-daily-summary");

const s = (v) => (v == null ? "" : String(v).trim());
const n = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const r6 = (x) => Math.round(Number(x) * 1e6) / 1e6;
// أسعار الصرف ($ لكل ليرة ≈ 0.00007) لا تُقرَّب لست منازل: 1/14000 تصير 0.000071 فينحرف كل مبلغ محوّل ~0.6%.
// تُحفظ بـ12 رقماً معنوياً (حتمية تكفي لإزالة ضجيج الفاصلة العائمة)، والتقريب على المبالغ الناتجة فقط.
const rp = (x) => { const v = Number(x); return Number.isFinite(v) ? Number(v.toPrecision(12)) : v; };
const day = (v) => { const t = s(v).slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(t) && t !== "1899-12-30" ? t : null; };

function currencyOf(mapping, curr) {
  const map = (mapping && mapping.print && mapping.print.currencyByCurr) || { 0: "USD", 2: "SYP" };
  return map[s(curr)] || null;
}

// مرور كامل = لقطة full بلا حدّ زمني على أجسام الفواتير. استعلام invoice_lines_changed يرشّح الأسطر بطوابع
// الإدخال/التعديل (DtCreated/DtModified) لا بتاريخ الفاتورة المحاسبي، فـsince ≥ fromDay لا يكفي: فاتورة مؤرخة
// داخل النافذة ومُدخلة قبل since يصل رأسها بلا جسمها فتبدو «حُذفت أسطرها». الحد المقبول هو حدّ edari-snapshot.ps1
// نفسه لغير المحدود (since ≤ 1900-01-02، الافتراضي 1900-01-01). fromDay يبقى في التوقيع للتوافق.
const UNBOUNDED_SINCE = Date.parse("1900-01-02T00:00:00Z");
function snapshotIsComplete(manifest, _fromDay) {
  if (!manifest || manifest.profile !== "full") return false;
  const since = Date.parse(s(manifest.since) || "1900-01-01");
  if (!Number.isFinite(since)) return false;
  return since <= UNBOUNDED_SINCE;
}

// latest changed/created timestamp among rows (ISO with offset), or null.
function latestStamp(rows, fields) {
  let best = null;
  for (const r of rows) for (const f of fields) {
    const z = normalize.zoned(r[f]);
    if (z && (!best || Date.parse(z) > Date.parse(best))) best = z;
  }
  return best ? new Date(Date.parse(best)).toISOString() : null;
}

function buildInvoices(raw, mapping, ctx) {
  const heads = Array.isArray(raw.invoice_heads_raw) ? raw.invoice_heads_raw : (Array.isArray(raw.invoice_heads_changed) ? raw.invoice_heads_changed : []);
  // لقطة بلا أجسام الفواتير (profile fingerprint: رؤوس + بصمات فقط) لا تُقارن أبداً: افتراض أسطر فارغة يجعل كل
  // فاتورة سليمة «معدّلة بحذف كل أسطرها» فتُنشر أحداث ونسخ زائفة دائمة. لا وثائق فواتير منها إطلاقاً.
  if (!Array.isArray(raw.invoice_lines_changed)) {
    return { documents: [], saleLines: [], problems: heads.length ? [{ code: "INVOICE_BODIES_MISSING", heads: heads.length }] : [] };
  }
  const lines = raw.invoice_lines_changed;
  const linesByBill = new Map();
  for (const l of lines) {
    const k = s(l.BillSeq);
    if (!linesByBill.has(k)) linesByBill.set(k, []);
    linesByBill.get(k).push(l);
  }
  const actorField = mapping && mapping.control && mapping.control.actorField ? s(mapping.control.actorField) : "";
  const actorEvidence = mapping && mapping.control && mapping.control.actorEvidence ? s(mapping.control.actorEvidence) : "";
  const documents = [];
  const saleLines = [];
  const problems = [];
  for (const h of heads) {
    const seq = s(h.Seq);
    const date = day(h.Date);
    if (!seq) continue;
    // خارج النافذة: يُستبعد، إلا وثيقة كانت متتبَّعة داخل النافذة في المرور السابق (رُجّع تاريخها): تبقى وثيقة تدقيق
    // كي يُرى «تغيّر التاريخ» بدل اختفاء يُعلن «حذفاً» زائفاً. لا أسطر بيع منها (حقائق يوم قديم جزئية خارج النطاق).
    const outOfWindow = Boolean(ctx.fromDay && (!date || date < ctx.fromDay));
    if (outOfWindow && !ctx.trackedInWindow.has(`invoice:${seq}`)) continue;
    const book = `${n(h.Kind, -1)}:${n(h.Book, 0)}`;
    const bookInfo = (mapping && mapping.books && mapping.books[book]) || null;
    const currency = currencyOf(mapping, h.curr);
    const rate = n(h.Equa, currency === "USD" ? 1 : 0);
    const ls = linesByBill.get(seq) || [];
    // مرور غير كامل (incremental) يحمل أسطر الفواتير المتغيّرة وحدها: رأس بلا أسطر مقروءة هنا جسمه غير معروف، فلا وثيقة.
    if (!ctx.bodiesComplete && !ls.length) continue;
    const party = ctx.accounts.get(s(h.Two)) || null;
    const total = n(h.Total);
    const discount = n(h.DisCnt) + n(h.Discnt2);
    const amountUsd = currency && rate > 0 ? r6(total * rate) : null;
    const docLines = ls.map((l) => {
      const item = ctx.items.get(s(l.Mat)) || {};
      return {
        id: s(l.Seq), itemId: s(l.Mat), label: item.name || `مادة ${s(l.Mat)}`,
        qty: r6(n(l.Quant)), price: r6(n(l.Price)), bonus: r6(n(l.OBonus)), unit: s(l.OUnt) || "0", storeId: s(l.Mst) || null,
        // اسم المستودع للعرض فقط (يبدأ بـ"_" ⇒ خارج البصمة والفرق).
        _store: (mapping && mapping.stores && s(l.Mst) && mapping.stores[s(l.Mst)]) || null,
        _unitCost: l.OCurAvrg == null ? null : r6(n(l.OCurAvrg))
      };
    });
    const actor = actorField && actorEvidence && s(h[actorField]) ? s(h[actorField]) : null;
    documents.push({
      docKey: `invoice:${seq}`, kind: "invoice", number: s(h.Num), date, partyId: s(h.Two) || null, partyName: party ? party.name : null,
      header: { book, docType: bookInfo ? bookInfo.kind : "unknown", currency, rate: rp(rate), discount: r6(discount), total: r6(total), posted: !/^(true|1|-1)$/i.test(s(h.UnPosted)), remarks: s(h.remarks) },
      lines: docLines,
      meta: {
        amountUsd, changedAt: latestStamp(ls, ["DtModified", "DtCreated"]), changedAtEvidence: ls.length ? "edari_line_timestamp" : null,
        actor, actorEvidence: actor ? actorEvidence : null, channel: bookInfo ? bookInfo.channel : null,
        // اسم الدفتر (مبيعات، مناقلة إدخال، إخراج...) للعرض والتنبيه فقط؛ meta خارج البصمة.
        docLabel: BOOK_NAMES[book] || null
      }
    });
    if (!outOfWindow && bookInfo && (bookInfo.kind === "sale" || bookInfo.kind === "sale_return")) {
      if (!currency) problems.push({ code: "CURRENCY_UNMAPPED", docKey: `invoice:${seq}`, curr: s(h.curr) });
      const gross = ls.reduce((a, l) => a + n(l.Quant) * n(l.Price), 0);
      for (const l of ls) {
        const item = ctx.items.get(s(l.Mat)) || {};
        const lineGross = n(l.Quant) * n(l.Price);
        saleLines.push({
          docKey: `invoice:${seq}`, lineId: s(l.Seq), number: s(h.Num), date, kind: bookInfo.kind, channel: bookInfo.channel,
          partyId: s(h.Two) || null, partyName: party ? party.name : null,
          itemId: s(l.Mat), itemCode: item.code || null, itemName: item.name || null, groupId: item.group_id || null, groupName: item.group_name || null,
          unit2Factor: item.unit2_factor, qty: r6(n(l.Quant)), bonus: r6(n(l.OBonus)), price: r6(n(l.Price)), unitIndex: s(l.OUnt) || "0",
          currency, rate: rp(rate), lineGross: r6(lineGross),
          // الحسم بنسبة السطر من إجمالي الفاتورة (توزيع ERPNext/Odoo على أساس المبلغ). فاتورة إجماليها صفر ⇒ لا توزيع.
          headDiscountShare: gross > 0 ? r6(discount * (lineGross / gross)) : 0,
          unitCostUsd: l.OCurAvrg == null || n(l.OCurAvrg) <= 0 ? null : r6(n(l.OCurAvrg)),
          posted: !/^(true|1|-1)$/i.test(s(h.UnPosted))
        });
      }
    }
  }
  return { documents, saleLines, problems };
}

function buildVouchers(ledgerRows, ctx) {
  const groups = new Map();
  for (const e of ledgerRows) {
    const unit = isVoucherUnitLine(e);
    if (!unit && n(e.bill_kind) !== 0) continue; // سطر مولّد من فاتورة
    const key = unit ? `voucher:u${n(e.bill_kind)}:${s(e.bill_seq)}` : `voucher:j${s(e.voucher_no)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const documents = [];
  const receipts = [];
  const problems = [];
  for (const [key, rows] of groups) {
    const date = rows.map((r) => r.date).filter(Boolean).sort()[0] || null;
    // كالفواتير: سند رُجّع تاريخه خارج النافذة وكان متتبَّعاً داخلها يبقى وثيقة (تغيّر تاريخ لا حذف)، وسنداته تُنشر
    // بتاريخها الجديد كي لا يُعلَّم السند «غائباً» في القاعدة وهو موجود (التعهدات تقرأ التاريخي منها).
    if (ctx.fromDay && (!date || day(date) < ctx.fromDay) && !ctx.trackedInWindow.has(key)) continue;
    const unitKind = key.startsWith("voucher:u1:") ? "receipt" : key.startsWith("voucher:u2:") ? "payment" : "journal";
    // الطرف: في القبض الحساب الدائن غير النقدي، وفي الدفع المدين غير النقدي. القيد اليومي بلا طرف واحد.
    const side = unitKind === "receipt" ? rows.find((r) => !r.debit && !ctx.cashCodes.has(ctx.codeOf(r.account_id)))
      : unitKind === "payment" ? rows.find((r) => r.debit && !ctx.cashCodes.has(ctx.codeOf(r.account_id))) : null;
    const party = side ? ctx.accounts.get(s(side.account_id)) : null;
    const totalUsd = r6(rows.filter((r) => r.debit).reduce((a, r) => a + n(r.amount_usd), 0));
    documents.push({
      docKey: key, kind: "voucher", number: s(rows[0].voucher_no), date: day(date), partyId: side ? s(side.account_id) : null, partyName: party ? party.name : null,
      header: { docType: unitKind, posted: rows.every((r) => r.posted) },
      lines: rows.map((r) => ({ id: s(r.entry_id), label: (ctx.accounts.get(s(r.account_id)) || {}).name || s(r.account_id), accountId: s(r.account_id), debit: !!r.debit, amount: r6(n(r.amount)), currency: s(r.currency), rate: rp(n(r.rate)) })),
      meta: { amountUsd: totalUsd, changedAt: rows.map((r) => r.cursor).filter(Boolean).sort().pop() || null, changedAtEvidence: "edari_line_timestamp" }
    });
    if (unitKind === "receipt") {
      for (const r of rows) {
        if (r.debit || ctx.cashCodes.has(ctx.codeOf(r.account_id))) continue;
        const acc = ctx.accounts.get(s(r.account_id)) || {};
        // العملة هي عملة الحركة نفسها (Curr) لا عملة الحساب: `amount` مقوَّم بها، و`amount_usd` بعد التحويل.
        // سند بالليرة على حساب دولار يبقى بالليرة ⇒ مطابقة التعهدات لا تخلط العملات (يظهر «يحتاج مطابقة يدوية»).
        const currency = currencyOf(ctx.mapping, r.currency);
        if (!currency) { problems.push({ code: "RECEIPT_CURRENCY_UNMAPPED", receiptKey: `${key}:${s(r.entry_id)}`, curr: s(r.currency) }); continue; }
        receipts.push({
          receiptKey: `${key}:${s(r.entry_id)}`, voucherKey: key, voucherNo: s(r.voucher_no), partyId: s(r.account_id), partyName: acc.name || null,
          date: day(r.date), currency, accountCurrency: acc.currency || null, amount: r6(n(r.amount)), amountUsd: r6(n(r.amount_usd)), posted: !!r.posted
        });
      }
    }
  }
  return { documents, receipts, problems };
}

function buildFxDocuments(raw, ctx) {
  const rates = Array.isArray(raw.currency_rates) ? raw.currency_rates : [];
  if (!rates.length) return [];
  let alerts = [];
  try { alerts = evaluateEdariSettings({ checkedAt: ctx.nowIso, rates, users: [] }).alerts.filter((a) => a.kind !== "users_unreadable"); } catch (_) { alerts = []; }
  const alertBySeq = new Map();
  for (const a of alerts) {
    const m = /^edari-guard:(base|daily|jump):([^:]+):/.exec(a.dedupeKey || "");
    if (m) alertBySeq.set(m[2], { severity: a.kind === "base_rate_changed" ? "critical" : "high", reason: a.message });
  }
  return rates.map((r) => {
    const d = day(r.Date);
    return {
      docKey: `fx:${s(r.Curr)}:${d || "base"}`, kind: "fx_rate", number: s(r.Seq), date: d, partyId: null, partyName: null,
      header: { currency: s(r.Curr), value: rp(n(r.Equal)) }, lines: [],
      meta: { alert: alertBySeq.get(s(r.Seq)) || null }
    };
  });
}

// raw: لقطة normalize؛ manifest: manifest.json اللقطة؛ opts: { mapping, fromDay, nowIso, trackedInWindow }
function buildControlInputs(raw, manifest, opts) {
  const mapping = opts.mapping || {};
  const fromDay = opts.fromDay;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s(fromDay))) throw new Error("control-canonical: fromDay required");
  const accList = Array.isArray(raw.accounts_raw) ? normalize.accounts(raw) : [];
  const accounts = new Map(accList.map((a) => [a.account_id, a]));
  const codeById = new Map(accList.map((a) => [a.account_id, a.code]));
  const cashCodes = new Set(((mapping.dailyMovement && mapping.dailyMovement.cashboxGroups) || []).flatMap((g) => g.codes || []));
  const items = new Map((Array.isArray(raw.items_raw) ? normalize.items(raw) : []).map((i) => [i.item_id, i]));
  // وثائق كانت داخل النافذة في المرور السابق (من حالة التدقيق): opts.trackedInWindow (Set أو مصفوفة).
  const trackedInWindow = new Set(opts.trackedInWindow || []);
  const ctx = { fromDay, mapping, trackedInWindow, bodiesComplete: snapshotIsComplete(manifest, fromDay) && Array.isArray(raw.invoice_lines_changed), nowIso: opts.nowIso || new Date().toISOString(), accounts, items, cashCodes, codeOf: (id) => codeById.get(s(id)) || "" };

  const inv = buildInvoices(raw, mapping, ctx);
  const ledgerRows = Array.isArray(raw.ledger_raw) ? normalize.ledger(raw) : [];
  const vou = buildVouchers(ledgerRows, ctx);
  const fx = buildFxDocuments(raw, ctx);
  const hasLedger = Array.isArray(raw.ledger_raw);
  const complete = snapshotIsComplete(manifest, fromDay) && Array.isArray(raw.invoice_heads_raw) && Array.isArray(raw.invoice_lines_changed) && hasLedger;
  const kinds = ["invoice", ...(hasLedger ? ["voucher"] : []), ...(fx.length ? ["fx_rate"] : [])];
  // المشروع 2: أرصاد الأسعار المعتمدة الحالية (SellPr1 جملة، SellPr2 مفرق — بالدولار لكل وحدة أولى، كما
  // يكتبها مسار الأسعار المعتمد price-write-plan) وأسعار صرف الليرة المؤرخة (Equal = $ لكل ليرة).
  const priceObservations = (Array.isArray(raw.items_raw) ? raw.items_raw : []).map((r) => ({
    itemId: s(r.Seq), wholesale: r.SellPr1 == null || r.SellPr1 === "" ? null : n(r.SellPr1), retail: r.SellPr2 == null || r.SellPr2 === "" ? null : n(r.SellPr2)
  })).filter((o) => o.itemId);
  const sypCurr = Object.entries((mapping.print && mapping.print.currencyByCurr) || { 2: "SYP" }).filter(([, c]) => c === "SYP").map(([k]) => k);
  const fxRates = sypCurr.length === 1
    ? (Array.isArray(raw.currency_rates) ? raw.currency_rates : [])
      .filter((r) => s(r.Curr) === sypCurr[0] && n(r.Equal) > 0)
      .map((r) => ({ from: day(r.Date) || "", sypPerUsd: Math.round((1 / n(r.Equal)) * 1000) / 1000 }))
    : [];
  // المشروعان 3 و4: الأطراف (زبائن/موردون) برصيدها الرسمي Tot1−Tot2 بالدولار، وبعملة الحساب إن توفّرت.
  // لقطة بلا accounts_raw ⇒ قائمة فارغة (لا اختراع).
  const balanceById = new Map((Array.isArray(raw.accounts_raw) ? normalize.balances(raw) : []).map((b) => [b.account_id, b]));
  const parties = (Array.isArray(raw.accounts_raw) ? normalize.parties(raw) : []).map((p) => {
    const b = balanceById.get(p.account_id) || {};
    return {
      partyId: p.account_id, code: p.code, name: p.name, kind: p.kind,
      accountCurrency: b.account_currency || p.currency || null,
      balanceUsd: b.balance == null ? null : b.balance,
      balanceNative: b.balance_native == null ? null : b.balance_native
    };
  });
  // المشروع 4: أرصدة الصناديق الفعلية (مجموعات الصناديق المعتمدة، بلا المستبعد كفروقات الصندوق). الرصيد بعملة
  // الصندوق: الدولاري Tot1−Tot2، والسوري CTot1−CTot2؛ غياب الحقل ⇒ null (لا صفر).
  const dm = mapping.dailyMovement || {};
  const excludedBoxes = new Set((dm.liquidityExcludedCodes || []).map(String));
  const cashBoxes = accList.filter((a) => cashCodes.has(a.code) && !excludedBoxes.has(a.code)).map((a) => ({
    code: a.code, name: a.name, currency: a.currency,
    balance: a.currency === "SYP" ? (a.book_balance_native == null ? null : a.book_balance_native) : (a.book_balance == null ? null : a.book_balance)
  })).filter((b) => b.currency === "USD" || b.currency === "SYP");
  return {
    parties,
    cashBoxes,
    priceObservations,
    fxRates,
    pass: { observedAt: ctx.nowIso, complete, scope: { fromDay, kinds }, documents: [...inv.documents, ...vou.documents, ...fx], source: "edari" },
    saleLines: inv.saleLines,
    receipts: vou.receipts,
    problems: [...inv.problems, ...vou.problems]
  };
}

module.exports = { buildControlInputs, snapshotIsComplete };
