// ============================================================================
// منظومة الرقابة — المشروع 5: الربحية والهوامش (محرك نقي، بلا شبكة ولا DOM).
//
// المراجع: ERPNext Gross Profit (الربح لكل سطر من كلفة وقت البيع)، Odoo sale_margin (هامش السطر والوثيقة)،
// SAP Margin Analysis (تفكيك بأبعاد متعددة ومخطط مساهمة).
//
// قواعد ثابتة:
//   • الكلفة = كلفة السطر وقت البيع من الإداري (OCurAvrg، $ لكل وحدة أولى) × (الكمية + البونص): البونص كلفة
//     حقيقية بلا إيراد، كما يحسبها تقرير الربح اليومي للإداري (getDailyProfit).
//   • المبالغ بالدولار بسعر صرف الفاتورة نفسها (Equa) — سعر الصرف التاريخي يوم البيع، لا سعر اليوم.
//   • المرتجع يُطرح (إشارة سالبة) ويُعرض منفصلاً؛ الحسم موزّع على الأسطر بنسبة مبلغها (headDiscountShare).
//   • المرحّل وحده يدخل الأرقام (كتقرير الإداري)؛ غير المرحّل يُعدّ ويُعلن.
//   • الربح الإجمالي ≠ الصافي: الصافي يحتاج المصاريف وتسويات الحسم/التدوير اليدوية اليومية، ومصدرها تقرير
//     الربح اليومي (ameen_daily_profit من الإداري) لا الأسطر. يوم بلا تقرير مطابق ⇒ لا صافي.
//   • لا مؤشر على بيانات ناقصة: مجموعة فيها سطر بلا كلفة أو بلا سعر صرف ⇒ الربح والهامش null مع التغطية.
//   • لا رقم «نهائي» قبل المطابقة: الفترة «مؤكدة» فقط إن طابقت أسطرها تقرير الإداري لكل يوم فيها.
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore) || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-profitability: control-core.js must load first");
  const { canonicalJson, sha256Hex, round, num, str, isDay, weekKey, monthKey } = core;

  const DEFAULTS = Object.freeze({ reconcileToleranceUsd: 0.05, reconcileTolerancePct: 0.001, topN: 50, maxReconcileDays: 400 });
  const STATUS_LABELS = Object.freeze({
    confirmed: "مؤكد (مطابق لتقرير الإداري)",
    unreconciled: "غير مؤكد — لم يُطابق تقرير الإداري",
    mismatch: "غير مؤكد — يخالف تقرير الإداري",
    incomplete: "ناقص — أسطر بلا كلفة أو بلا سعر صرف"
  });

  const KEY_FIELDS = ["day", "partyId", "itemId", "channel", "kind", "posted"];
  function factKey(f) {
    return sha256Hex(canonicalJson(["ozk-control-profit-v1", ...KEY_FIELDS.map((k) => (k === "posted" ? Boolean(f[k]) : str(f[k])))]));
  }

  // أسطر البيع الموحّدة (control-canonical.js saleLines) ← حقائق يومية (يوم × زبون × مادة × قناة × نوع × مرحّل).
  function buildFacts(saleLines, { fromDay } = {}) {
    const map = new Map();
    const problems = [];
    for (const l of saleLines || []) {
      const day = str(l.date);
      if (!isDay(day) || (fromDay && day < fromDay)) continue;
      if (l.kind !== "sale" && l.kind !== "sale_return") continue;
      const sign = l.kind === "sale_return" ? -1 : 1;
      const rate = num(l.rate, 0);
      const fxOk = Boolean(l.currency) && rate > 0;
      if (!fxOk) problems.push({ code: "MISSING_FX", docKey: l.docKey, lineId: l.lineId });
      const k = [day, str(l.partyId), str(l.itemId), str(l.channel), l.kind, l.posted !== false].join("|");
      if (!map.has(k)) {
        map.set(k, {
          day, partyId: str(l.partyId) || null, partyName: l.partyName || null, itemId: str(l.itemId) || null, itemName: l.itemName || null,
          itemCode: l.itemCode || null, groupId: l.groupId == null ? null : str(l.groupId), groupName: l.groupName || null,
          channel: l.channel || null, kind: l.kind, posted: l.posted !== false,
          lines: 0, qty: 0, bonusQty: 0, grossUsd: 0, discountUsd: 0, cogsUsd: 0, costedLines: 0, missingCostLines: 0, missingFxLines: 0
        });
      }
      const f = map.get(k);
      f.lines += 1;
      f.qty += sign * num(l.qty, 0);
      f.bonusQty += sign * num(l.bonus, 0);
      if (!fxOk) { f.missingFxLines += 1; continue; }
      f.grossUsd += sign * num(l.lineGross, 0) * rate;
      f.discountUsd += sign * num(l.headDiscountShare, 0) * rate;
      const uc = l.unitCostUsd == null ? null : num(l.unitCostUsd, NaN);
      if (uc === null || !Number.isFinite(uc) || uc <= 0) f.missingCostLines += 1;
      else { f.cogsUsd += sign * (num(l.qty, 0) + num(l.bonus, 0)) * uc; f.costedLines += 1; }
    }
    const facts = [...map.values()].map((f) => {
      const out = { ...f };
      for (const k of ["qty", "bonusQty"]) out[k] = round(out[k], 6);
      for (const k of ["grossUsd", "discountUsd", "cogsUsd"]) out[k] = round(out[k], 4);
      out.factKey = factKey(out);
      return out;
    }).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.factKey < b.factKey ? -1 : 1));
    return { facts, problems };
  }

  function emptyAgg() {
    return { lines: 0, qty: 0, salesGrossUsd: 0, returnsUsd: 0, discountUsd: 0, salesCogsUsd: 0, returnsCogsUsd: 0, missingCostLines: 0, missingFxLines: 0, unpostedLines: 0 };
  }
  function addFact(a, f) {
    a.lines += f.lines;
    if (!f.posted) { a.unpostedLines += f.lines; return; }
    a.qty += num(f.qty, 0);
    a.missingCostLines += f.missingCostLines;
    a.missingFxLines += f.missingFxLines;
    if (f.kind === "sale") { a.salesGrossUsd += num(f.grossUsd, 0); a.discountUsd += num(f.discountUsd, 0); a.salesCogsUsd += num(f.cogsUsd, 0); }
    else { a.returnsUsd += -num(f.grossUsd, 0) - -num(f.discountUsd, 0); a.returnsCogsUsd += -num(f.cogsUsd, 0); }
  }
  // KPIs لمجموعة: لا ربح ولا هامش إن كان فيها سطر بلا كلفة أو بلا سعر صرف.
  function kpis(a) {
    const netSales = a.salesGrossUsd - a.discountUsd - a.returnsUsd;
    const cogs = a.salesCogsUsd - a.returnsCogsUsd;
    const complete = a.missingCostLines === 0 && a.missingFxLines === 0;
    const gp = complete ? netSales - cogs : null;
    return {
      lines: a.lines, qty: round(a.qty, 4), unpostedLines: a.unpostedLines,
      salesGrossUsd: round(a.salesGrossUsd, 2), discountUsd: round(a.discountUsd, 2), returnsUsd: round(a.returnsUsd, 2),
      netSalesUsd: round(netSales, 2), cogsUsd: complete ? round(cogs, 2) : null,
      grossProfitUsd: gp === null ? null : round(gp, 2),
      marginPct: gp === null || netSales <= 1e-9 ? null : round((gp / netSales) * 100, 2),
      discountImpactPct: a.salesGrossUsd > 0 ? round((a.discountUsd / a.salesGrossUsd) * 100, 2) : null,
      returnsImpactPct: a.salesGrossUsd > 0 ? round((a.returnsUsd / a.salesGrossUsd) * 100, 2) : null,
      missingCostLines: a.missingCostLines, missingFxLines: a.missingFxLines, complete
    };
  }

  const DIMS = {
    party: (f) => [f.partyId || "?", f.partyName || f.partyId || "؟"],
    item: (f) => [f.itemId || "?", f.itemName || f.itemCode || f.itemId || "؟"],
    group: (f) => [f.groupId || "?", f.groupName || "بلا مجموعة"],
    channel: (f) => [f.channel || "?", f.channel === "wholesale" ? "جملة" : f.channel === "retail" ? "مفرق" : "غير محدد"],
    kind: (f) => [f.kind, f.kind === "sale_return" ? "مرتجع" : "بيع"],
    day: (f) => [f.day, f.day],
    week: (f) => [weekKey(f.day), weekKey(f.day)],
    month: (f) => [monthKey(f.day), monthKey(f.day)]
  };

  function groupBy(facts, dim) {
    const keyOf = DIMS[dim];
    if (!keyOf) throw new Error(`control-profitability: unknown dim ${dim}`);
    const m = new Map();
    for (const f of facts) {
      const [key, label] = keyOf(f);
      if (!m.has(key)) m.set(key, { key, label, agg: emptyAgg() });
      addFact(m.get(key).agg, f);
    }
    return [...m.values()].map((x) => ({ key: x.key, label: x.label, ...kpis(x.agg) }));
  }

  const median = (arr) => {
    const s = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!s.length) return null;
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };

  // مصفوفة مبيعات × هامش (حول الوسيط): نجوم، مبيعات عالية بهامش منخفض، هامش عالٍ بمبيعات منخفضة، ضعيف.
  // الصفوف بلا هامش (ناقصة) خارج المصفوفة.
  function matrix(rows) {
    const usable = rows.filter((r) => r.marginPct !== null && r.netSalesUsd > 0);
    const ms = median(usable.map((r) => r.netSalesUsd));
    const mm = median(usable.map((r) => r.marginPct));
    const out = { medianSalesUsd: ms === null ? null : round(ms, 2), medianMarginPct: mm === null ? null : round(mm, 2), star: [], highSalesLowMargin: [], highMarginLowSales: [], weak: [] };
    if (ms === null) return out;
    for (const r of usable) {
      const hs = r.netSalesUsd >= ms, hm = r.marginPct >= mm;
      (hs && hm ? out.star : hs ? out.highSalesLowMargin : hm ? out.highMarginLowSales : out.weak).push(r);
    }
    for (const k of ["star", "highSalesLowMargin", "highMarginLowSales", "weak"]) out[k].sort((a, b) => b.netSalesUsd - a.netSalesUsd);
    return out;
  }

  // مطابقة يوم بيوم مع تقرير الربح اليومي للإداري (أسطر مرحّلة فقط). الفرق المسموح: max(مطلق، نسبي).
  // الأيام المطلوبة = كل يوم في الفترة [from,to] (إن حُدِّدت) ∪ أيام البيع ∪ أيام التقارير داخلها: يوم مصاريف بلا مبيعات
  // يدخل الصافي، ويوم بلا تقرير يمنع الحكم النهائي بدل أن يُسقط بصمت.
  function periodDays(from, to, maxDays) {
    if (!isDay(from) || !isDay(to) || from > to) return [];
    const out = [];
    for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end && out.length <= maxDays; t += 86400000) {
      out.push(new Date(t).toISOString().slice(0, 10));
    }
    return out;
  }

  function reconcile(facts, reports, o, range = {}) {
    const { from, to } = range;
    const inside = (d) => (!from || d >= from) && (!to || d <= to);
    const byDay = new Map();
    for (const f of facts) {
      if (!byDay.has(f.day)) byDay.set(f.day, emptyAgg());
      addFact(byDay.get(f.day), f);
    }
    const repByDay = new Map((reports || []).filter((r) => isDay(str(r.report_date)) && inside(str(r.report_date))).map((r) => [str(r.report_date), r]));
    const days = [...new Set([...byDay.keys(), ...repByDay.keys(), ...periodDays(from, to, o.maxReconcileDays)])].sort();
    return days.map((d) => {
      const a = byDay.get(d) || emptyAgg();
      const rep = repByDay.get(d);
      const ours = {
        salesGrossUsd: round(a.salesGrossUsd, 4), salesCogsUsd: round(a.salesCogsUsd, 4), discountsFromHeadsUsd: round(a.discountUsd, 4),
        returnsUsd: round(a.returnsUsd, 4), returnsCogsUsd: round(a.returnsCogsUsd, 4)
      };
      if (!rep) return { day: d, status: "unreconciled", ours, reason: "لا تقرير ربح يومي من الإداري لهذا اليوم" };
      if (String(rep.source || rep.provider || "").toLowerCase() !== "edari") return { day: d, status: "unreconciled", ours, reason: "تقرير اليوم ليس من الإداري" };
      const theirs = {
        salesGrossUsd: num(rep.sales_gross, NaN), salesCogsUsd: num(rep.sales_cost, NaN),
        discountsFromHeadsUsd: num(rep.discounts_from_heads ?? rep.discounts, NaN), returnsUsd: num(rep.returns, NaN), returnsCogsUsd: num(rep.returns_cost, NaN)
      };
      const diffs = [];
      for (const k of Object.keys(ours)) {
        const t = theirs[k];
        if (!Number.isFinite(t)) { diffs.push({ field: k, ours: ours[k], theirs: null }); continue; }
        const tol = Math.max(o.reconcileToleranceUsd, Math.abs(t) * o.reconcileTolerancePct);
        if (Math.abs(ours[k] - t) > tol) diffs.push({ field: k, ours: ours[k], theirs: round(t, 4) });
      }
      const missingCost = num(rep.missing_cost_lines, 0) > 0 || a.missingCostLines > 0 || a.missingFxLines > 0;
      // تقرير يعلن نفسه ناقصاً (complete=false، أو فواتير بيع بلا تاريخ استبعدها المنتِج) لا يؤكد يوماً: الطرفان قد
      // يتطابقان لأنهما أسقطا الفواتير نفسها، فالتطابق هنا لا يثبت اكتمال المبيعات.
      const undated = num(rep.undated_sale_bills, 0);
      const reportIncomplete = rep.complete === false || undated > 0;
      const adjustments = {
        journalDiscountsUsd: round(num(rep.discounts_from_journal, 0), 2), journalExtrasUsd: round(num(rep.extras_from_journal, 0), 2),
        expensesUsd: Number.isFinite(num(rep.expenses, NaN)) ? round(num(rep.expenses, 0), 2) : null,
        grossProfitUsd: Number.isFinite(num(rep.gross_profit, NaN)) ? round(num(rep.gross_profit, 0), 2) : null,
        netProfitUsd: Number.isFinite(num(rep.net_profit, NaN)) ? round(num(rep.net_profit, 0), 2) : null
      };
      const status = diffs.length ? "mismatch" : missingCost || reportIncomplete ? "incomplete" : "confirmed";
      const reason = diffs.length ? "فرق مع تقرير الإداري" : missingCost ? "أسطر بلا كلفة"
        : reportIncomplete ? (undated > 0 ? `تقرير الإداري ناقص: ${undated} فاتورة بيع بلا تاريخ` : "تقرير الإداري معلَن ناقصاً") : "";
      return { day: d, status, ours, diffs, adjustments, reason };
    });
  }

  // التحليل الكامل لفترة. extras (اختيارية): customers (سجل الالتزام بالتعهدات)، receivables [{partyId, balanceUsd}]،
  // violations [{partyId,itemId,impactUsd,classification}] (المؤكدة فقط تُحسب أثراً)، reports (تقارير الربح اليومي).
  function analyze(facts, { from, to, reports = [], customers = [], receivables = [], violations = [], options } = {}) {
    const o = { ...DEFAULTS, ...options };
    const inRange = (facts || []).filter((f) => (!from || f.day >= from) && (!to || f.day <= to));
    const total = emptyAgg();
    for (const f of inRange) addFact(total, f);
    const totals = kpis(total);
    const rec = reconcile(inRange, reports, o, { from, to });
    const anyMismatch = rec.some((r) => r.status === "mismatch");
    const allConfirmed = rec.length > 0 && rec.every((r) => r.status === "confirmed");
    const status = !totals.complete ? "incomplete" : anyMismatch ? "mismatch" : allConfirmed ? "confirmed" : "unreconciled";
    // الصافي فقط إن كانت كل الأيام مؤكدة ولكل يوم مصاريف وربح إجمالي من التقرير.
    let net = null;
    if (allConfirmed && rec.every((r) => r.adjustments && r.adjustments.netProfitUsd !== null && r.adjustments.expensesUsd !== null)) {
      net = {
        journalDiscountsUsd: round(rec.reduce((s, r) => s + r.adjustments.journalDiscountsUsd, 0), 2),
        journalExtrasUsd: round(rec.reduce((s, r) => s + r.adjustments.journalExtrasUsd, 0), 2),
        expensesUsd: round(rec.reduce((s, r) => s + r.adjustments.expensesUsd, 0), 2),
        grossProfitAfterAdjustmentsUsd: round(rec.reduce((s, r) => s + r.adjustments.grossProfitUsd, 0), 2),
        netProfitUsd: round(rec.reduce((s, r) => s + r.adjustments.netProfitUsd, 0), 2)
      };
    }
    const dims = {};
    for (const d of Object.keys(DIMS)) dims[d] = groupBy(inRange, d).sort((a, b) => b.netSalesUsd - a.netSalesUsd);
    const avgMargin = (() => {
      const m = dims.item.filter((r) => r.marginPct !== null && r.netSalesUsd > 0);
      return m.length ? round(m.reduce((s, r) => s + r.marginPct, 0) / m.length, 2) : null;
    })();

    // الربحية × سلوك السداد × الذمم (الزبائن ذوو الربح المكتمل فقط).
    const statByParty = new Map((customers || []).map((c) => [str(c.partyId), c]));
    const recvByParty = new Map((receivables || []).map((r) => [str(r.partyId), num(r.balanceUsd, 0)]));
    const parties = dims.party.filter((r) => r.grossProfitUsd !== null).map((r) => {
      const st = statByParty.get(r.key);
      return { ...r, keepRate: st && st.reliable ? st.keepRateEstimate : null, receivableUsd: recvByParty.has(r.key) ? round(recvByParty.get(r.key), 2) : null };
    });
    const gpMedian = median(parties.map((p) => p.grossProfitUsd));
    const recvMedian = median(parties.map((p) => p.receivableUsd).filter((x) => x !== null && x > 0));
    const goodPayers = gpMedian === null ? [] : parties.filter((p) => p.grossProfitUsd >= gpMedian && p.keepRate !== null && p.keepRate >= 0.7).sort((a, b) => b.grossProfitUsd - a.grossProfitUsd).slice(0, o.topN);
    const lowProfitHighReceivables = gpMedian === null || recvMedian === null ? [] : parties.filter((p) => p.grossProfitUsd < gpMedian && p.receivableUsd !== null && p.receivableUsd >= recvMedian).sort((a, b) => b.receivableUsd - a.receivableUsd).slice(0, o.topN);

    // أثر المخالفات المؤكدة على الربح (P2): مجموع impactUsd السالب = ربح ضائع.
    const confirmed = (violations || []).filter((v) => v.classification === "confirmed" && Number.isFinite(num(v.impactUsd, NaN)));
    const lost = confirmed.reduce((s, v) => s + Math.min(0, num(v.impactUsd, 0)), 0);
    const violationsImpact = {
      count: confirmed.length, lostProfitUsd: round(-lost, 2),
      grossProfitIfCompliantUsd: totals.grossProfitUsd === null ? null : round(totals.grossProfitUsd - lost, 2),
      byParty: aggregateImpact(confirmed, "partyId"), byItem: aggregateImpact(confirmed, "itemId")
    };

    return {
      from: from || null, to: to || null, status, statusLabel: STATUS_LABELS[status],
      totals: { ...totals, averageItemMarginPct: avgMargin, contributionUsd: totals.grossProfitUsd },
      net, reconciliation: rec, dims,
      matrix: { items: matrix(dims.item), customers: matrix(dims.party) },
      customers: { goodPayers, lowProfitHighReceivables },
      violationsImpact,
      final: status === "confirmed"
    };
  }

  function aggregateImpact(list, field) {
    const m = new Map();
    for (const v of list) {
      const k = str(v[field]) || "?";
      m.set(k, (m.get(k) || 0) + Math.min(0, num(v.impactUsd, 0)));
    }
    return [...m.entries()].map(([key, v]) => ({ key, lostProfitUsd: round(-v, 2) })).sort((a, b) => b.lostProfitUsd - a.lostProfitUsd);
  }

  const api = Object.freeze({ DEFAULTS, STATUS_LABELS, DIMS: Object.keys(DIMS), factKey, buildFacts, groupBy, kpis, matrix, reconcile, analyze });
  if (typeof window !== "undefined") window.ozkControlProfitability = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlProfitability = api;
})();
