// ============================================================================
// منظومة الرقابة — التكامل بين المشاريع الخمسة (محرك نقي، بلا شبكة ولا DOM).
//
// ما يربطه:
//   • الأولويات الموحّدة: طابور التنبيهات (control_alert_outbox) + ما تحسبه المحركات الآن (تعهدات متأخرة،
//     عجز سيولة، ربحية غير مطابقة، أثر مخالفات مؤكدة) في قائمة واحدة مرتبة بالخطورة، بلا تكرار:
//     المفتاح نفسه (dedupeKey) الذي يكتبه العامل في الطابور ⇒ البند المحسوب والمخزَّن بند واحد.
//   • الزبون من كل الزوايا: ربح × سلوك سداد × ذمة × أثر المخالفات المؤكدة، مع إشارات قرار
//     (لا تغيّر أي حد ائتماني ولا رصيد — عرض فقط).
//   • الوثيقة: تعديل الفاتورة (سجل الرقابة) ↔ مخالفات البيع ↔ أثرها على الربح (docLinks).
//   • حالة كل مشروع: متاح/غير مطبّق/ناقص، فلا يُعرض رقم مشروع غير مكتمل كأنه نهائي.
//
// قواعد ثابتة: لا خلط عملات (الذمم المربوطة بالربح حسابات دولار فقط)، لا رقم من بيانات ناقصة،
// والأولوية لا تُرسل شيئاً — الإرسال يبقى عبر control_alerts_flush المطفأ افتراضياً.
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore) || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-integration: control-core.js must load first");
  const { round, num, str } = core;

  const DEFAULTS = Object.freeze({ salesImpactHighUsd: 100, erodeShare: 0.1, goodKeepRate: 0.7, topN: 50 });
  const DOMAINS = Object.freeze(["audit", "sales", "promises", "cash", "profit", "integration"]);
  const DOMAIN_LABELS = Object.freeze({ audit: "سجل الرقابة", sales: "مخالفات البيع", promises: "تعهدات السداد", cash: "السيولة", profit: "الربحية", integration: "التكامل" });
  const SEVERITY_RANK = Object.freeze({ info: 0, low: 1, medium: 2, high: 3, critical: 4 });
  const FLAG_LABELS = Object.freeze({
    good_payer_high_profit: "ربح عالٍ والتزام جيد",
    low_profit_high_receivable: "ربح منخفض وذمة عالية",
    violations_erode_profit: "مخالفات مؤكدة تأكل الربح",
    broken_promises_with_debt: "تعهدات منقوضة وعليه دين",
    overdue_promises: "أقساط متأخرة",
    incomplete_profit: "ربح ناقص البيانات"
  });
  const FLAG_WEIGHT = Object.freeze({
    broken_promises_with_debt: 5, violations_erode_profit: 4, low_profit_high_receivable: 3, overdue_promises: 2,
    incomplete_profit: 1, good_payer_high_profit: 0
  });

  const rank = (s) => (Object.prototype.hasOwnProperty.call(SEVERITY_RANK, s) ? SEVERITY_RANK[s] : -1);
  const median = (xs) => {
    const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!s.length) return null;
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  // ---------------------------------------------------------------------------
  // الأولويات الموحّدة.
  //   outbox: صفوف control_alerts_feed (dedupe_key, domain, severity, title, body, ref, status, created_at)
  //   computed: { promises: reminderAlerts(...), cash: alerts(...) } بالشكل {dedupeKey, severity, title, body, ref}
  //   profit: نتيجة analyze (اختياري)، sales: control_sales_summary (اختياري)
  // ---------------------------------------------------------------------------
  function priorities({ outbox = [], computed = {}, profit = null, sales = null, period = null, options } = {}) {
    const o = { ...DEFAULTS, ...options };
    const byKey = new Map();
    const add = (item) => {
      if (!item.key || rank(item.severity) < 0 || !DOMAINS.includes(item.domain)) return;
      const prev = byKey.get(item.key);
      if (!prev) { byKey.set(item.key, item); return; }
      // البند نفسه من مصدرين: يبقى واحداً، بأعلى خطورة، ويحمل حالة الطابور إن وُجد فيه.
      prev.sources = [...new Set([...prev.sources, ...item.sources])];
      if (rank(item.severity) > rank(prev.severity)) { prev.severity = item.severity; prev.title = item.title; prev.body = item.body; }
      prev.queueStatus = prev.queueStatus || item.queueStatus || null;
    };
    for (const r of outbox || []) {
      if (r.status === "sent" || r.status === "suppressed") continue; // ما أُرسل أو أُخمد ليس أولوية مفتوحة
      add({ key: str(r.dedupe_key), domain: r.domain, severity: r.severity, title: str(r.title), body: str(r.body), ref: r.ref || null,
        sources: ["queue"], queueStatus: r.status || "pending", at: r.created_at || null });
    }
    for (const [domain, list] of Object.entries(computed || {})) {
      for (const a of list || []) add({ key: str(a.dedupeKey), domain, severity: a.severity, title: str(a.title), body: str(a.body), ref: a.ref || null, sources: ["live"], queueStatus: null, at: null });
    }
    const tag = period && period.from && period.to ? `${period.from}:${period.to}` : "period";
    if (profit) {
      if (profit.status === "mismatch") {
        for (const d of (profit.reconciliation || []).filter((x) => x.status === "mismatch")) {
          add({ key: `profit:mismatch:${d.day}`, domain: "profit", severity: "medium", title: `الربحية لا تطابق تقرير الإداري يوم ${d.day}`,
            body: (d.diffs || []).map((x) => `${x.field}: ${x.ours} مقابل ${x.theirs}`).join("؛ "), ref: { day: d.day }, sources: ["live"], queueStatus: null, at: null });
        }
      } else if (profit.status === "incomplete") {
        add({ key: `profit:incomplete:${tag}`, domain: "profit", severity: "low", title: "الربحية ناقصة: أسطر بلا كلفة أو بلا سعر صرف",
          body: `بلا كلفة ${profit.totals ? profit.totals.missingCostLines : "?"} · بلا سعر صرف ${profit.totals ? profit.totals.missingFxLines : "?"}`, ref: period, sources: ["live"], queueStatus: null, at: null });
      }
    }
    if (sales && Number.isFinite(num(sales.confirmedImpactUsd, NaN)) && num(sales.confirmedImpactUsd, 0) < 0) {
      const lost = -num(sales.confirmedImpactUsd, 0);
      add({ key: `sales:impact:${tag}`, domain: "sales", severity: lost >= o.salesImpactHighUsd ? "high" : "medium",
        title: `مخالفات بيع مؤكدة تخفض الربح ${round(lost, 2)} $`, body: `${num(sales.total, 0)} بنداً في الفترة؛ منها متكرر ${num(sales.recurring, 0)}.`,
        ref: period, sources: ["live"], queueStatus: null, at: null });
    }
    const order = (d) => DOMAINS.indexOf(d);
    return [...byKey.values()].sort((a, b) => rank(b.severity) - rank(a.severity) || order(a.domain) - order(b.domain) || a.key.localeCompare(b.key));
  }

  // ملخص الطابور: عدد لكل مجال × خطورة × حالة (من counts الدالة أو من الصفوف).
  function feedSummary(counts) {
    const out = {};
    for (const d of DOMAINS) out[d] = { pending: 0, sent: 0, suppressed: 0, highPending: 0 };
    for (const c of counts || []) {
      const d = out[c.domain];
      if (!d) continue;
      const n = num(c.count, 0);
      if (Object.prototype.hasOwnProperty.call(d, c.status)) d[c.status] += n;
      if (c.status === "pending" && rank(c.severity) >= SEVERITY_RANK.high) d.highPending += n;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // الزبون من كل الزوايا. profitParties = analyze(...).dims.party، customers = evaluate(...).customers،
  // violations = control_sales_summary.dims.party، receivables = ذمم الدولار [{partyId, balanceUsd}].
  // ---------------------------------------------------------------------------
  function customer360({ profitParties = [], customers = [], violations = [], receivables = [], options } = {}) {
    const o = { ...DEFAULTS, ...options };
    const m = new Map();
    const row = (id, label) => {
      const k = str(id);
      if (!k) return null;
      if (!m.has(k)) m.set(k, { partyId: k, label: label || k, netSalesUsd: null, grossProfitUsd: null, marginPct: null, profitComplete: null,
        keepRate: null, reliable: false, overdue: 0, broken: 0, receivableUsd: null, violationImpactUsd: 0, violationCount: 0 });
      const r = m.get(k);
      if (label && r.label === k) r.label = label;
      return r;
    };
    for (const p of profitParties || []) {
      const r = row(p.key, p.label);
      if (!r) continue;
      r.netSalesUsd = num(p.netSalesUsd, null);
      r.grossProfitUsd = p.grossProfitUsd === null || p.grossProfitUsd === undefined ? null : num(p.grossProfitUsd, null);
      r.marginPct = p.marginPct === null || p.marginPct === undefined ? null : num(p.marginPct, null);
      r.profitComplete = r.grossProfitUsd !== null;
    }
    for (const c of customers || []) {
      const r = row(c.partyId, c.partyName);
      if (!r) continue;
      r.reliable = Boolean(c.reliable);
      r.keepRate = c.reliable ? num(c.keepRateEstimate, null) : null;
      r.overdue = num(c.overdue, 0);
      r.broken = num(c.broken, 0);
    }
    for (const v of violations || []) {
      const r = row(v.key, v.label);
      if (!r) continue;
      r.violationImpactUsd = round(num(v.confirmedImpactUsd, 0), 2);
      r.violationCount = num(v.confirmed, 0);
    }
    for (const x of receivables || []) {
      const r = m.get(str(x.partyId)); // الذمة وحدها لا تُنشئ صفاً: الربط للزبائن ذوي النشاط
      if (r) r.receivableUsd = round(num(x.balanceUsd, 0), 2);
    }
    const rows = [...m.values()];
    const gpMedian = median(rows.map((r) => r.grossProfitUsd).filter((x) => x !== null));
    const recvMedian = median(rows.map((r) => r.receivableUsd).filter((x) => x !== null && x > 0));
    for (const r of rows) {
      const flags = [];
      if (r.profitComplete === false) flags.push("incomplete_profit");
      if (gpMedian !== null && r.grossProfitUsd !== null && r.grossProfitUsd >= gpMedian && r.keepRate !== null && r.keepRate >= o.goodKeepRate) flags.push("good_payer_high_profit");
      if (gpMedian !== null && recvMedian !== null && r.grossProfitUsd !== null && r.grossProfitUsd < gpMedian && r.receivableUsd !== null && r.receivableUsd >= recvMedian) flags.push("low_profit_high_receivable");
      const lost = -Math.min(0, r.violationImpactUsd);
      if (lost > 0 && r.grossProfitUsd !== null && (r.grossProfitUsd <= 0 || lost >= o.erodeShare * r.grossProfitUsd)) flags.push("violations_erode_profit");
      if (r.broken > 0 && r.receivableUsd !== null && r.receivableUsd > 0) flags.push("broken_promises_with_debt");
      if (r.overdue > 0) flags.push("overdue_promises");
      r.flags = flags;
      r.riskScore = flags.reduce((s, f) => s + (FLAG_WEIGHT[f] || 0), 0);
    }
    return rows.sort((a, b) => b.riskScore - a.riskScore || num(b.receivableUsd, 0) - num(a.receivableUsd, 0) || a.partyId.localeCompare(b.partyId)).slice(0, o.topN * 4);
  }

  // ---------------------------------------------------------------------------
  // الوثيقة: control_doc_links → ملخص الربط.
  // ---------------------------------------------------------------------------
  function docLinks(data) {
    if (!data) return null;
    const audit = data.audit || [];
    const sales = data.sales || [];
    const confirmed = sales.filter((s) => s.effective_class === "confirmed" || (!s.effective_class && s.classification === "confirmed"));
    // بلا عدّ مزدوج: مخالفتان مؤكدتان على السطر نفسه (تحت الكلفة + تحت المعتمد) = نقص إيراد واحد ⇒ الأسوأ فقط.
    const worstByLine = new Map();
    for (const f of confirmed) {
      const v = Math.min(0, num(f.impact_usd, 0));
      const k = str(f.line_id) ? `line:${str(f.line_id)}` : `finding:${str(f.finding_key)}`;
      worstByLine.set(k, Math.min(worstByLine.has(k) ? worstByLine.get(k) : 0, v));
    }
    const lost = [...worstByLine.values()].reduce((s, v) => s + v, 0);
    const editImpact = audit.reduce((s, e) => s + num(e.impact_usd, 0), 0);
    return {
      docKey: str(data.docKey),
      salesAvailable: data.salesAvailable !== false,
      auditCount: audit.length,
      editImpactUsd: round(editImpact, 2),
      salesCount: sales.length,
      confirmedCount: confirmed.length,
      lostProfitUsd: round(-lost, 2),
      // تعديل الفاتورة بعد البيع ثم مخالفة مؤكدة على الوثيقة نفسها: يستحق المراجعة معاً.
      editedAndViolated: audit.some((e) => e.event_type !== "created") && confirmed.length > 0,
      audit, sales
    };
  }

  // ---------------------------------------------------------------------------
  // حالة كل مشروع (لا رقم من مشروع غير مكتمل كأنه نهائي).
  // ---------------------------------------------------------------------------
  function domainStatus({ audit, sales, promises, cash, profit } = {}) {
    const s = (available, complete, note) => ({ available: Boolean(available), complete: Boolean(available && complete), note: note || "" });
    return {
      audit: s(audit && audit.ok, true, audit && audit.ok ? "" : (audit && audit.error) || "غير متاح"),
      sales: s(sales && sales.ok, true, sales && sales.ok ? "" : (sales && sales.error) || "غير متاح"),
      promises: s(promises && promises.ok, promises && promises.ok && !(promises.needsReview > 0), promises && promises.ok ? (promises.needsReview > 0 ? `${promises.needsReview} قسط يحتاج مراجعة` : "") : (promises && promises.error) || "غير متاح"),
      cash: s(cash && cash.ok, cash && cash.complete, cash && cash.ok ? (cash.complete ? "" : "التوقع ناقص البيانات") : (cash && cash.error) || "غير متاح"),
      profit: s(profit && profit.ok, profit && profit.final, profit && profit.ok ? (profit.final ? "" : profit.statusLabel || "غير نهائي") : (profit && profit.error) || "غير متاح")
    };
  }

  const api = Object.freeze({ DEFAULTS, DOMAINS, DOMAIN_LABELS, FLAG_LABELS, SEVERITY_RANK, priorities, feedSummary, customer360, docLinks, domainStatus });
  if (typeof window !== "undefined") window.ozkControlIntegration = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlIntegration = api;
})();
