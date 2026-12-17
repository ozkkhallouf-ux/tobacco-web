// ============================================================================
// المشروع 2 — امتثال المبيعات الفعلية وسلامة الأسعار (رقابة فقط).
//
// يقارن كل سطر بيع فعلي من الإداري بالسعر المعتمد الساري **بتاريخ البيع**، ويصنّف
// المخالفة ويحسب أثرها المالي بالدولار. لا يعدّل أي فاتورة ولا سعراً ولا رصيداً.
//
// المراجع (تصميم مستقل، بلا نسخ كود):
//   • ERPNext Pricing Rule: القاعدة الأدق نطاقاً تغلب، ونافذة صلاحية من/إلى.
//   • Odoo sale_margin: الهامش = صافي السطر − الكلفة وقت البيع (purchase_price).
//   • OCA base_exception: المخالفة سجل مستقل يُراجَع ويُستثنى، لا يمنع الوثيقة.
//
// المدخلات:
//   saleLines: أسطر control-canonical.js (عامل مزوّد المحاسبة) (kind sale|sale_return،
//     channel wholesale|retail، price بعملة الفاتورة لكل وحدة أولى، rate = $ لكل وحدة عملة،
//     headDiscountShare بعملة الفاتورة، unitCostUsd = OCurAvrg وقت البيع أو null، unit2Factor).
//   config: {
//     approvedPrices: { [itemId]: { wholesale: [{ from, price }], retail: [...] } }  // $ لكل وحدة أولى؛ from = ISO أو يوم
//     priceObservedSince: ISO — أول رصد موثوق لسجل الأسعار (قبلها: «محتمل» لا «مؤكد»)
//     fxRates: [{ from: "YYYY-MM-DD" | "", sypPerUsd }]   // "" = الأساسي
//     tolerances: انظر DEFAULTS
//   }
//
// التصنيفات: confirmed | possible | needs_review | approved_exception | insufficient_data
// (approved_exception تطبّقه القاعدة عند القراءة من استثناءات المالك؛ المحرك لا يخترعه.)
//
// التوثيق: docs/control-suite/DESIGN.md §4 المشروع 2.
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore)
    || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-sales-compliance: load src/control-core.js first");
  const { canonicalJson, sha256Hex, round, num, str, damascusDay, weekKey, monthKey, isDay, addDays } = core;

  const DEFAULTS = Object.freeze({
    pricePct: 0.01,        // انحراف مقبول عن السعر المعتمد (تقريب)
    priceAbsUsd: 0.011,    // انحراف مطلق مقبول بالدولار لكل وحدة (تقريب سنتات)
    costPct: 0,            // البيع تحت الكلفة بأي مقدار = مخالفة
    discountPct: 0.05,     // حسم رأس فوق 5% من قيمة السطر = غير معتاد
    fxPct: 0.005,          // انحراف سعر صرف الفاتورة عن المعتمد
    factorPct: 0.02,       // مطابقة «سعر كرتونة على وحدة» أو العكس
    recurringMin: 3,       // تكرار نفس المخالفة (مادة/طرف/نوع) خلال recurringDays
    recurringDays: 30,
    maxLines: 200000,
    // مخالفة «عالية» أثرها المعروف دون هذا الحد (بالدولار، قيمة مطلقة) تُخفَّض إلى «متوسطة»: تبقى في التقارير
    // والواجهة كما هي، لكنها لا تدخل طابور التنبيهات (الحد الأدنى للتنبيه «عالية»). الأثر غير المعروف يبقى «عالياً».
    highMinImpactUsd: 5
  });

  const TYPES = Object.freeze({
    zero_price: { label: "سعر صفري", severity: "high" },
    below_cost: { label: "بيع تحت الكلفة", severity: "high" },
    below_approved: { label: "أقل من السعر المعتمد", severity: "medium" },
    above_approved: { label: "أعلى من السعر المعتمد", severity: "medium" },
    unit_factor_error: { label: "خطأ وحدة/معامل كرتونة", severity: "high" },
    channel_misuse: { label: "سعر مفرق على جملة أو العكس", severity: "medium" },
    stale_price: { label: "سعر قديم بعد تغيير المعتمد", severity: "medium" },
    unusual_discount: { label: "حسم غير معتاد", severity: "medium" },
    fx_mismatch: { label: "سعر صرف مخالف للمعتمد", severity: "high" },
    missing_approved_price: { label: "لا سعر معتمد للمقارنة", severity: "low" },
    missing_cost: { label: "كلفة غير موثوقة", severity: "info" }
  });

  const CLASSES = Object.freeze({
    confirmed: "مخالفة مؤكدة",
    possible: "مخالفة محتملة",
    needs_review: "تحتاج مراجعة",
    approved_exception: "استثناء معتمد",
    insufficient_data: "بيانات غير كافية"
  });

  const opts = (config) => ({ ...DEFAULTS, ...(config && config.tolerances) });
  const dayOf = (v) => (isDay(str(v).slice(0, 10)) ? str(v).slice(0, 10) : damascusDay(v));

  // السعر المعتمد الساري يوم البيع: آخر سجل from ≤ اليوم. السجل المؤرخ بيوم البيع نفسه
  // يُقبل مع السابق (يوم التغيير بلا وقت ⇒ كلاهما مقبول، نفس قاعدة الإداري لسعر الصرف).
  function priceAt(history, day) {
    const list = (Array.isArray(history) ? history : [])
      .map((h) => ({ from: dayOf(h.from) || "", price: num(h.price, NaN) }))
      .filter((h) => Number.isFinite(h.price))
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    if (!list.length) return { status: "unknown", accepted: [], previous: [] };
    const applicable = list.filter((h) => h.from <= day);
    if (!applicable.length) return { status: "before_history", accepted: [list[0].price], previous: [] };
    const latest = applicable[applicable.length - 1];
    const accepted = [latest.price];
    let previous = applicable.slice(0, -1).map((h) => h.price);
    if (latest.from === day && applicable.length > 1) {
      accepted.push(applicable[applicable.length - 2].price);
      previous = applicable.slice(0, -2).map((h) => h.price);
    }
    return { status: "known", accepted: [...new Set(accepted)], previous: [...new Set(previous)], effectiveFrom: latest.from };
  }

  function fxAt(rates, day) {
    const list = (Array.isArray(rates) ? rates : [])
      .map((r) => ({ from: r.from ? dayOf(r.from) || "" : "", rate: num(r.sypPerUsd, NaN) }))
      .filter((r) => Number.isFinite(r.rate) && r.rate > 0)
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    const applicable = list.filter((r) => r.from <= day);
    if (!applicable.length) return null;
    const latest = applicable[applicable.length - 1];
    const accepted = [latest.rate];
    if (latest.from === day && applicable.length > 1) accepted.push(applicable[applicable.length - 2].rate);
    return accepted;
  }

  const within = (a, b, pct, abs = 0) => Math.abs(a - b) <= Math.max(Math.abs(b) * pct, abs);
  const closestTo = (value, list) => list.reduce((best, x) => (Math.abs(x - value) < Math.abs(best - value) ? x : best), list[0]);

  function findingKey(line, type) {
    return sha256Hex(canonicalJson(["ozk-control-sales-v1", str(line.docKey), str(line.lineId), type]));
  }

  function makeFinding(line, type, cls, data) {
    const t = TYPES[type];
    return {
      findingKey: findingKey(line, type),
      type, typeLabel: t.label, classification: cls, severity: data.severity || t.severity,
      docKey: str(line.docKey), lineId: str(line.lineId) || null, docNumber: str(line.number) || null,
      date: dayOf(line.date), channel: line.channel || null, kind: line.kind,
      partyId: line.partyId || null, partyName: line.partyName || null,
      itemId: str(line.itemId) || null, itemCode: line.itemCode || null, itemName: line.itemName || null,
      groupId: line.groupId || null, groupName: line.groupName || null,
      currency: line.currency || null, qty: num(line.qty), bonus: num(line.bonus),
      actualUnitUsd: data.actualUnitUsd ?? null, expectedUnitUsd: data.expectedUnitUsd ?? null,
      deviationPct: data.deviationPct ?? null,
      impactUsd: data.impactUsd === null || data.impactUsd === undefined ? null : round(data.impactUsd, 2),
      reason: data.reason, posted: line.posted !== false,
      actor: null, actorEvidence: "not_available_in_source"
    };
  }

  // يقيّم سطراً واحداً ويرجع مخالفاته (قد تتعدد: تحت الكلفة + تحت المعتمد مثلاً).
  function evaluateLine(line, config, o, fxCache) {
    const out = [];
    const day = dayOf(line.date);
    const qty = num(line.qty);
    if (line.kind !== "sale" || !(qty > 0) || !day) return out; // المرتجعات والبونص الصافي خارج فحص السعر
    const rate = num(line.rate, NaN);
    const currency = line.currency;
    if (!currency || !Number.isFinite(rate) || rate <= 0) {
      out.push(makeFinding(line, "missing_approved_price", "insufficient_data", { reason: "عملة الفاتورة أو سعر صرفها غير معروف — لا مقارنة." }));
      return out;
    }
    const price = num(line.price);
    const unitUsd = round(price * rate, 6);
    const discountUsd = num(line.headDiscountShare) * rate;
    const netUnitUsd = round((price * qty * rate - discountUsd) / qty, 6);
    const history = config.approvedPrices && config.approvedPrices[str(line.itemId)];
    const level = line.channel === "retail" ? "retail" : "wholesale";
    const other = level === "retail" ? "wholesale" : "retail";
    const at = priceAt(history && history[level], day);
    const otherAt = priceAt(history && history[other], day);
    const observedSince = config.priceObservedSince ? dayOf(config.priceObservedSince) : null;
    const historyCovers = at.status === "known" && (!observedSince || observedSince <= day);
    const baseClass = historyCovers ? "confirmed" : "possible";

    // 1) السعر الصفري: لا يُسامَح بالتقريب.
    if (price <= 0) {
      const expected = at.accepted.length ? at.accepted[0] : null;
      out.push(makeFinding(line, "zero_price", expected === null ? "needs_review" : "confirmed", {
        actualUnitUsd: 0, expectedUnitUsd: expected, impactUsd: expected === null ? null : -expected * qty,
        reason: "سطر بيع بكمية موجبة وسعر صفر. البونص يُسجَّل في حقل البونص لا بسعر صفري."
      }));
      return out;
    }

    // 2) تحت الكلفة وقت البيع (OCurAvrg). كلفة غائبة ⇒ لا حكم.
    const cost = line.unitCostUsd === null || line.unitCostUsd === undefined ? null : num(line.unitCostUsd, null);
    if (cost !== null && cost > 0 && netUnitUsd < cost * (1 - o.costPct) - 1e-9) {
      out.push(makeFinding(line, "below_cost", "confirmed", {
        actualUnitUsd: netUnitUsd, expectedUnitUsd: cost, deviationPct: round((netUnitUsd - cost) / cost * 100, 2),
        impactUsd: (netUnitUsd - cost) * qty,
        reason: "صافي سعر الوحدة بعد الحسم أقل من كلفتها وقت البيع في الإداري."
      }));
    } else if (cost === null) {
      out.push(makeFinding(line, "missing_cost", "insufficient_data", { severity: "info", actualUnitUsd: netUnitUsd, reason: "لا كلفة موثوقة للسطر وقت البيع؛ فحص الكلفة معطّل لهذا السطر." }));
    }

    // 3) حسم غير معتاد.
    const lineGrossUsd = price * qty * rate;
    if (lineGrossUsd > 0 && discountUsd / lineGrossUsd > o.discountPct + 1e-9) {
      out.push(makeFinding(line, "unusual_discount", "needs_review", {
        actualUnitUsd: netUnitUsd, expectedUnitUsd: unitUsd, deviationPct: round(-discountUsd / lineGrossUsd * 100, 2),
        impactUsd: -discountUsd, reason: `حسم الفاتورة الموزّع على السطر ${round(discountUsd / lineGrossUsd * 100, 2)}% (الحد ${round(o.discountPct * 100, 2)}%).`
      }));
    }

    // 4) مقارنة بالسعر المعتمد.
    if (at.status === "unknown" || !at.accepted.some((p) => p > 0)) {
      out.push(makeFinding(line, "missing_approved_price", "insufficient_data", { actualUnitUsd: unitUsd, reason: "لا سعر معتمد مسجّل لهذه المادة في هذه القناة." }));
      return out;
    }
    const accepted = at.accepted.filter((p) => p > 0);
    if (accepted.some((p) => within(unitUsd, p, o.pricePct, o.priceAbsUsd))) return out; // مطابق
    const expected = closestTo(unitUsd, accepted);
    const factor = num(line.unit2Factor, 0);
    const devPct = round((unitUsd - expected) / expected * 100, 2);

    // 4أ) خطأ معامل: سعر كرتونة على وحدة أو العكس.
    if (factor > 1 && (within(unitUsd, expected * factor, o.factorPct) || within(unitUsd, expected / factor, o.factorPct))) {
      out.push(makeFinding(line, "unit_factor_error", baseClass, {
        actualUnitUsd: unitUsd, expectedUnitUsd: expected, deviationPct: devPct, impactUsd: (unitUsd - expected) * qty,
        reason: `السعر يساوي المعتمد ${unitUsd > expected ? "مضروباً" : "مقسوماً"} بمعامل الكرتونة (${factor}) — على الأرجح خطأ وحدة.`
      }));
      return out;
    }
    // 4ب) سعر القناة الأخرى.
    const otherPrices = otherAt.accepted.filter((p) => p > 0);
    if (otherPrices.some((p) => within(unitUsd, p, o.pricePct, o.priceAbsUsd))) {
      out.push(makeFinding(line, "channel_misuse", "possible", {
        actualUnitUsd: unitUsd, expectedUnitUsd: expected, deviationPct: devPct, impactUsd: (unitUsd - expected) * qty,
        reason: `السعر مطابق لسعر ${other === "retail" ? "المفرق" : "الجملة"} المعتمد على فاتورة ${level === "retail" ? "مفرق" : "جملة"}.`
      }));
      return out;
    }
    // 4ج) سعر قديم: مطابق لسعر معتمد سابق.
    if (at.previous.some((p) => p > 0 && within(unitUsd, p, o.pricePct, o.priceAbsUsd))) {
      out.push(makeFinding(line, "stale_price", baseClass, {
        actualUnitUsd: unitUsd, expectedUnitUsd: expected, deviationPct: devPct, impactUsd: (unitUsd - expected) * qty,
        reason: `السعر مطابق لسعر معتمد سابق؛ المعتمد الساري منذ ${at.effectiveFrom || "—"} هو ${expected}.`
      }));
      return out;
    }
    const type = unitUsd < expected ? "below_approved" : "above_approved";
    out.push(makeFinding(line, type, baseClass, {
      actualUnitUsd: unitUsd, expectedUnitUsd: expected, deviationPct: devPct, impactUsd: (unitUsd - expected) * qty,
      reason: historyCovers ? `انحراف ${devPct}% عن السعر المعتمد الساري يوم البيع.` : `انحراف ${devPct}% عن أقدم سعر معتمد مرصود؛ البيع قبل بداية سجل الأسعار فالحكم محتمل.`
    }));
    return out;
  }

  // سعر صرف الفاتورة بالليرة مقابل المعتمد في الإداري ليوم الفاتورة (مخالفة واحدة للفاتورة).
  function evaluateInvoiceFx(lines, config, o) {
    const first = lines[0];
    if (!first || first.currency !== "SYP" || first.kind !== "sale") return null;
    const rate = num(first.rate, NaN);
    if (!(rate > 0)) return null;
    const day = dayOf(first.date);
    const accepted = fxAt(config.fxRates, day);
    const invoiceSyp = 1 / rate;
    const totalSyp = lines.reduce((a, l) => a + num(l.price) * num(l.qty) - num(l.headDiscountShare), 0);
    const line = { ...first, lineId: "" };
    if (!accepted) return makeFinding(line, "fx_mismatch", "insufficient_data", { severity: "low", reason: "لا سعر صرف معتمد في الإداري لتاريخ الفاتورة." });
    if (accepted.some((r) => within(invoiceSyp, r, o.fxPct))) return null;
    const expected = closestTo(invoiceSyp, accepted);
    // الأثر بالدولار: قيمة الفاتورة بالليرة محوّلة بسعر الفاتورة ناقص المحوّلة بالمعتمد.
    return makeFinding(line, "fx_mismatch", "confirmed", {
      actualUnitUsd: round(invoiceSyp, 3), expectedUnitUsd: round(expected, 3), deviationPct: round((invoiceSyp - expected) / expected * 100, 2),
      impactUsd: totalSyp / invoiceSyp - totalSyp / expected,
      reason: `سعر صرف الفاتورة ${round(invoiceSyp, 2)} ل.س/$ والمعتمد ${round(expected, 2)}.`
    });
  }

  function markRecurring(findings, o) {
    const groups = new Map();
    for (const f of findings) {
      if (f.classification === "insufficient_data" || f.type === "missing_cost") continue;
      const key = `${f.type}|${f.itemId || ""}|${f.partyId || ""}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      for (let i = 0; i < list.length; i += 1) {
        const from = addDays(list[i].date, -o.recurringDays + 1);
        const count = list.filter((x) => x.date >= from && x.date <= list[i].date).length;
        list[i].recurringCount = count;
        list[i].recurring = count >= o.recurringMin;
      }
    }
    for (const f of findings) if (f.recurring === undefined) { f.recurring = false; f.recurringCount = 1; }
  }

  // الأثر المالي بلا عدّ مزدوج: سطر واحد قد يحمل مخالفتين لنقص الإيراد نفسه (تحت الكلفة + تحت المعتمد). كل المخالفات
  // تبقى للمراجعة، لكن أثر السطر = أسوأ مخالفة مؤكدة فيه، و«المحتمل» = الزيادة فوقها فقط (أسوأ المؤكد والمحتمل − المؤكد).
  // مخالفة بلا سطر (سعر صرف الفاتورة) تُحسب كما هي. classOf يسمح بالتصنيف الفعلي بعد الاستثناءات.
  // فاتورة غير مرحّلة (posted=false) مسودة: مخالفاتها تبقى للمراجعة لكن أثرها صفر في الأثر المحقَّق (كما يستبعدها محرك
  // الربحية)، ويُعرض منفصلاً في unpostedImpactUsd.
  function countedImpacts(findings, classOf = (f) => f.classification) {
    const out = new Map();
    const lines = new Map();
    for (const f of findings) {
      const cls = classOf(f);
      if (cls !== "confirmed" && cls !== "possible") continue;
      if (f.posted === false) { out.set(f, 0); continue; }
      if (!str(f.lineId)) { out.set(f, num(f.impactUsd)); continue; }
      const k = `${str(f.docKey)}|${str(f.lineId)}`;
      if (!lines.has(k)) lines.set(k, []);
      lines.get(k).push(f);
    }
    const worst = (list) => list.reduce((b, f) => (b === null || num(f.impactUsd) < num(b.impactUsd) || (num(f.impactUsd) === num(b.impactUsd) && str(f.findingKey) < str(b.findingKey)) ? f : b), null);
    for (const list of lines.values()) {
      for (const f of list) out.set(f, 0);
      const c = worst(list.filter((f) => classOf(f) === "confirmed"));
      const p = worst(list.filter((f) => classOf(f) === "possible"));
      const cv = c ? num(c.impactUsd) : null;
      if (c) out.set(c, cv);
      if (p) out.set(p, cv === null ? num(p.impactUsd) : Math.min(num(p.impactUsd), cv) - cv);
    }
    return out;
  }

  function aggregate(findings, keyOf, counted = countedImpacts(findings)) {
    const map = new Map();
    for (const f of findings) {
      const k = keyOf(f);
      if (k === null || k === undefined || k === "") continue;
      if (!map.has(k)) map.set(k, { key: k, count: 0, confirmed: 0, possible: 0, impactUsd: 0, lossUsd: 0 });
      const a = map.get(k);
      a.count += 1;
      if (f.classification === "confirmed") a.confirmed += 1;
      if (f.classification === "possible") a.possible += 1;
      if (f.classification === "confirmed" || f.classification === "possible") {
        const v = counted.has(f) ? counted.get(f) : num(f.impactUsd);
        a.impactUsd = round(a.impactUsd + v, 2);
        if (v < 0) a.lossUsd = round(a.lossUsd + v, 2);
      }
    }
    return [...map.values()].sort((a, b) => a.lossUsd - b.lossUsd || b.count - a.count);
  }

  function summarizeFindings(findings) {
    const counted = findings.filter((f) => f.type !== "missing_cost");
    const byClass = {};
    const byType = {};
    for (const f of counted) {
      byClass[f.classification] = (byClass[f.classification] || 0) + 1;
      byType[f.type] = (byType[f.type] || 0) + 1;
    }
    const imp = countedImpacts(counted);
    const unposted = counted.filter((f) => f.posted === false);
    const draftImp = countedImpacts(unposted.map((f) => ({ ...f, posted: true })));
    const unpostedImpactUsd = round([...draftImp.values()].reduce((a, v) => a + v, 0), 2);
    const sumImpact = (cls) => round(counted.filter((f) => f.classification === cls).reduce((a, f) => a + (imp.has(f) ? imp.get(f) : 0), 0), 2);
    const agg = (keyOf) => aggregate(counted, keyOf, imp);
    return {
      total: counted.length, byClass, byType,
      confirmedImpactUsd: sumImpact("confirmed"), possibleImpactUsd: sumImpact("possible"),
      unpostedFindings: unposted.length, unpostedImpactUsd,
      missingCostLines: findings.length - counted.length,
      byDay: agg((f) => f.date), byWeek: agg((f) => weekKey(f.date)), byMonth: agg((f) => monthKey(f.date)),
      byParty: agg((f) => f.partyId), byItem: agg((f) => f.itemId), byGroup: agg((f) => f.groupId),
      byChannel: agg((f) => f.channel),
      // الموظف غير متاح في مصدر الإداري ⇒ لا تجميع بالموظف بدل اختراع اسم.
      byActor: [], actorAvailable: false,
      recurring: counted.filter((f) => f.recurring).length
    };
  }

  function evaluateLines(saleLines, config) {
    const cfg = config || {};
    const o = opts(cfg);
    const lines = Array.isArray(saleLines) ? saleLines : [];
    if (lines.length > o.maxLines) return { ok: false, error: "too_many_lines", findings: [], summary: summarizeFindings([]) };
    const findings = [];
    const byDoc = new Map();
    for (const line of lines) {
      for (const f of evaluateLine(line, cfg, o)) findings.push(f);
      const k = str(line.docKey);
      if (!byDoc.has(k)) byDoc.set(k, []);
      byDoc.get(k).push(line);
    }
    for (const docLines of byDoc.values()) {
      const f = evaluateInvoiceFx(docLines, cfg, o);
      if (f) findings.push(f);
    }
    // مفتاح فريد لكل (وثيقة، سطر، نوع): سطران مكرران في المدخلات = خطأ مدخلات لا مخالفتان.
    const seen = new Set();
    const unique = [];
    for (const f of findings) { if (!seen.has(f.findingKey)) { seen.add(f.findingKey); unique.push(f); } }
    markRecurring(unique, o);
    const minHigh = Math.abs(num(o.highMinImpactUsd));
    for (const f of unique) {
      if (f.severity === "high" && f.impactUsd !== null && Math.abs(f.impactUsd) < minHigh) f.severity = "medium";
    }
    unique.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || num(a.impactUsd) - num(b.impactUsd));
    return { ok: true, findings: unique, summary: summarizeFindings(unique), tolerances: o };
  }

  // يبني جدول الأسعار المعتمدة من أرصاد متتالية لبطاقات الإداري (SellPr1 جملة، SellPr2 مفرق)
  // ويحفظه في حالة أداة الفحص. لا يكتب سجلاً إلا عند تغيّر القيمة.
  function updatePriceHistory(history, items, observedAt) {
    const next = JSON.parse(JSON.stringify(history || {}));
    const day = dayOf(observedAt);
    for (const it of items || []) {
      const id = str(it.itemId);
      if (!id) continue;
      if (!next[id]) next[id] = { wholesale: [], retail: [] };
      for (const level of ["wholesale", "retail"]) {
        const value = num(it[level], NaN);
        if (!Number.isFinite(value)) continue;
        const list = next[id][level];
        const last = list[list.length - 1];
        if (!last || Math.abs(num(last.price) - value) > 1e-9) list.push({ from: day, price: round(value, 6) });
      }
    }
    return next;
  }

  const api = Object.freeze({
    DEFAULTS, TYPES, CLASSES, priceAt, fxAt, evaluateLine: (line, config) => evaluateLine(line, config || {}, opts(config)),
    evaluateLines, summarizeFindings, aggregate, countedImpacts, updatePriceHistory, findingKey
  });
  if (typeof window !== "undefined") window.ozkControlSalesCompliance = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlSalesCompliance = api;
})();
