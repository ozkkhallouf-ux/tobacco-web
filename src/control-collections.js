// ============================================================================
// المشروع 3 — تعهدات السداد والتحصيل (Promise to Pay & Collections).
//
// التعهد ليس قبضاً: لا يمسّ أي رصيد، ولا يُجمع مع الذمم كأنه مال مستلم. المحرك
// يطابق التعهدات بسندات القبض **الفعلية** من الإداري ويحسب حالتها.
//
// المراجع (تصميم مستقل، بلا نسخ كود):
//   • SAP Promise to Pay: التعهد يُقيَّم عند موعده بأيام سماح؛ ما لم يُسدَّد كاملاً بعدها
//     «غير ملتزم به» (Broken)، والجزئي «ملتزم جزئياً»؛ المكسور لا يبقى نشطاً.
//   • SAP Collections / OCA account_credit_control: مستويات حسب أيام التأخير، وقائمة عمل يومية.
//   • ERPNext Dunning: التذكير مرة لكل مستوى، لا تكرار.
//
// قواعد المطابقة (حتمية):
//   • نفس الزبون ونفس العملة فقط. تعهد بعملة تخالف عملة حساب الزبون ⇒ «تحتاج مراجعة» بلا مطابقة آلية.
//   • سند قبض مرحّل، بتاريخ لا يسبق يوم إنشاء التعهد. غير المرحّل يُعرض «بانتظار الترحيل» ولا يُحتسب.
//   • FIFO: كل سند يُوزَّع بالترتيب الزمني على أقدم قسط مفتوح استحقاقاً؛ السند الواحد لا يُحتسب مرتين أبداً
//     (مجموع ما يُخصَّص من سند ≤ قيمته)، وما يبقى منه «دفعة غير مرتبطة بتعهد».
//   • الأقساط الملغاة أو المؤجَّلة (rescheduled) لا تأخذ أي تخصيص؛ تبقى في السجل بتاريخها السابق.
//
// الحالات: pending | due_today | partially_paid | fully_paid | overdue | not_kept | rescheduled | cancelled
//
// التوثيق: docs/control-suite/DESIGN.md §4 المشروع 3.
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore)
    || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-collections: load src/control-core.js first");
  const { round, num, str, damascusDay, daysBetween, addDays, isDay, betaRate } = core;

  const DEFAULTS = Object.freeze({
    graceDays: 0,        // أيام سماح بعد الموعد قبل اعتبار السداد متأخراً
    breakAfterDays: 7,   // بعد الموعد + السماح + هذه المدة بلا سداد كامل ⇒ «غير ملتزم به»
    toleranceUsd: 0.5,   // فرق تقريب مقبول لاعتبار القسط مسدداً بالكامل (بالدولار)
    toleranceSyp: 50,    // وبالليرة الجديدة (شركة 2027 وما بعدها)
    toleranceSypOld: 5000, // وبالليرة القديمة: التعهدات المنشأة قبل newSypFrom
    newSypFrom: "2027-01-01",
    upcomingDays: 7,
    minSample: 2         // أقل عدد أقساط محسومة لاعتماد نسبة الالتزام في ترتيب «الأسوأ»
  });

  const STATUS_LABELS = Object.freeze({
    pending: "قيد الانتظار", due_today: "يستحق اليوم", partially_paid: "مدفوع جزئياً", fully_paid: "مدفوع بالكامل",
    overdue: "متأخر", not_kept: "غير ملتزم به", rescheduled: "أعيدت جدولته", cancelled: "ملغى"
  });

  const opts = (o) => ({ ...DEFAULTS, ...o });
  const dayOf = (v) => (isDay(str(v).slice(0, 10)) ? str(v).slice(0, 10) : damascusDay(v));
  const tol = (i, o) => (i.currency !== "SYP" ? o.toleranceUsd : i.chainDay < o.newSypFrom ? o.toleranceSypOld : o.toleranceSyp);

  // installments: [{ id, promiseId, partyId, partyName, currency, amount, dueDate, createdAt, state: active|cancelled|rescheduled,
  //                 rescheduledTo?, rescheduledFrom?, responsible?, accountCurrency? }]
  // receipts: [{ receiptKey, partyId, date, currency, amount, amountUsd, posted }]
  function evaluate({ installments, receipts, today, options } = {}) {
    const o = opts(options);
    const now = dayOf(today);
    if (!now) throw new Error("control-collections: today required");
    const list = (installments || []).map((i) => ({
      ...i, id: str(i.id), partyId: str(i.partyId), currency: str(i.currency), amount: num(i.amount),
      dueDate: dayOf(i.dueDate), createdDay: dayOf(i.createdAt) || dayOf(i.dueDate), state: i.state || "active"
    }));
    const problems = [];
    const seenIds = new Set();
    for (const i of list) {
      if (seenIds.has(i.id)) problems.push({ code: "DUPLICATE_INSTALLMENT", id: i.id });
      seenIds.add(i.id);
      if (!(i.amount > 0) || !i.dueDate || !["USD", "SYP"].includes(i.currency)) problems.push({ code: "INVALID_INSTALLMENT", id: i.id });
    }
    if (problems.length) return { ok: false, problems, installments: [], unlinkedReceipts: [], customers: [], today: now };

    // سلسلة إعادة الجدولة: القسط البديل يرث من أصل السلسلة يوم الإنشاء (فالسند الذي دُفع قبل الجدولة يبقى له)
    // وترتيب الاستحقاق (فلا يأخذ قسطٌ آخر السند المدفوع للأصل). المبلغ الكلي للبديل يشمل ما دُفع.
    const byId = new Map(list.map((i) => [i.id, i]));
    for (const i of list) {
      let root = i;
      for (let n = 0; n < 50 && root.rescheduledFrom && byId.has(str(root.rescheduledFrom)) && str(root.rescheduledFrom) !== root.id; n += 1) root = byId.get(str(root.rescheduledFrom));
      i.chainDay = root.createdDay;
      i.chainDue = root.dueDate;
    }
    const byKey = new Map();
    for (const i of list) {
      i.allocated = 0;
      i.allocations = [];
      i.reviewNeeded = Boolean(i.accountCurrency && i.accountCurrency !== i.currency);
      if (i.state !== "active" || i.reviewNeeded) continue;
      const k = `${i.partyId}|${i.currency}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(i);
    }
    const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    for (const arr of byKey.values()) arr.sort((a, b) => cmp(a.chainDue, b.chainDue) || cmp(a.chainDay, b.chainDay) || cmp(a.dueDate, b.dueDate) || (a.id < b.id ? -1 : 1));

    const seenReceipts = new Set();
    const rs = (receipts || []).filter((r) => {
      const key = str(r.receiptKey);
      if (!key || seenReceipts.has(key)) return false; // السند الواحد مرة واحدة حتى لو تكرر في المدخلات
      seenReceipts.add(key);
      return true;
    }).map((r) => ({ ...r, receiptKey: str(r.receiptKey), partyId: str(r.partyId), currency: str(r.currency), amount: num(r.amount), date: dayOf(r.date), remaining: num(r.amount) }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.receiptKey < b.receiptKey ? -1 : 1));

    const pendingPosting = [];
    for (const r of rs) {
      const arr = byKey.get(`${r.partyId}|${r.currency}`);
      if (!arr || !(r.amount > 0) || !r.date) continue;
      if (r.posted === false) { pendingPosting.push(r); continue; }
      for (const i of arr) {
        if (r.remaining <= 1e-9) break;
        if (i.chainDay > r.date) continue; // سند قبل إنشاء التعهد (أصل السلسلة) لا يسدّده
        const open = i.amount - i.allocated;
        if (open <= 1e-9) continue;
        const take = Math.min(open, r.remaining);
        i.allocated = round(i.allocated + take, 6);
        r.remaining = round(r.remaining - take, 6);
        i.allocations.push({ receiptKey: r.receiptKey, date: r.date, amount: round(take, 6) });
      }
    }

    for (const i of list) {
      const t = tol(i, o);
      const paidFull = i.allocated >= i.amount - t;
      const completedDate = paidFull && i.allocations.length ? i.allocations[i.allocations.length - 1].date : null;
      const lateLimit = addDays(i.dueDate, o.graceDays);
      const breakDay = addDays(lateLimit, o.breakAfterDays);
      i.paid = round(i.allocated, 2);
      i.remaining = round(Math.max(0, i.amount - i.allocated), 2);
      i.completedDate = completedDate;
      i.pendingPostingAmount = round(pendingPosting.filter((r) => r.partyId === i.partyId && r.currency === i.currency && r.date >= i.chainDay).reduce((a, r) => a + r.amount, 0), 2);
      if (i.state === "cancelled") { i.status = "cancelled"; i.kept = null; i.delayDays = null; continue; }
      if (i.state === "rescheduled") { i.status = "rescheduled"; i.kept = null; i.delayDays = null; continue; }
      if (i.reviewNeeded) { i.status = now > lateLimit ? "overdue" : now === i.dueDate ? "due_today" : "pending"; i.kept = null; i.delayDays = now > i.dueDate ? daysBetween(i.dueDate, now) : 0; continue; }
      if (paidFull) {
        i.status = "fully_paid";
        i.delayDays = Math.max(0, daysBetween(i.dueDate, completedDate));
        i.kept = completedDate <= lateLimit;
      } else if (now > breakDay) {
        i.status = "not_kept"; i.kept = false; i.delayDays = daysBetween(i.dueDate, now);
      } else if (now > lateLimit) {
        i.status = "overdue"; i.kept = null; i.delayDays = daysBetween(i.dueDate, now);
      } else if (now === i.dueDate) {
        i.status = i.allocated > 0 ? "partially_paid" : "due_today"; i.kept = null; i.delayDays = 0;
      } else {
        i.status = i.allocated > 0 ? "partially_paid" : "pending"; i.kept = null; i.delayDays = 0;
      }
      i.daysToDue = daysBetween(now, i.dueDate);
    }

    const unlinkedReceipts = rs.filter((r) => r.posted !== false && r.remaining > 1e-6 && byKey.has(`${r.partyId}|${r.currency}`))
      .map((r) => ({ receiptKey: r.receiptKey, partyId: r.partyId, date: r.date, currency: r.currency, unallocated: round(r.remaining, 2) }));

    const out = list.map((i) => ({
      id: i.id, promiseId: i.promiseId === undefined ? null : str(i.promiseId), partyId: i.partyId, partyName: i.partyName || null,
      currency: i.currency, amount: round(i.amount, 2), dueDate: i.dueDate, createdDay: i.createdDay, responsible: i.responsible || null,
      status: i.status, statusLabel: STATUS_LABELS[i.status], kept: i.kept, delayDays: i.delayDays, daysToDue: i.daysToDue ?? null,
      paid: i.paid, remaining: i.status === "cancelled" || i.status === "rescheduled" ? 0 : i.remaining, completedDate: i.completedDate,
      allocations: i.allocations, reviewNeeded: i.reviewNeeded, pendingPostingAmount: i.pendingPostingAmount,
      rescheduledTo: i.rescheduledTo || null
    }));
    return { ok: true, problems: [], today: now, installments: out, unlinkedReceipts, customers: customerStats(out, o), priorities: priorities(out, o), options: o };
  }

  // نسبة الالتزام: الأقساط المحسومة فقط (مدفوع بالكامل أو غير ملتزم به). المسدد متأخراً ليس التزاماً.
  // التقدير البيزي Beta(1,1) يمنع حكماً قاطعاً على زبون بقسط واحد.
  function customerStats(installments, o) {
    const map = new Map();
    for (const i of installments) {
      if (!map.has(i.partyId)) map.set(i.partyId, { partyId: i.partyId, partyName: i.partyName, resolved: 0, kept: 0, late: 0, broken: 0, rescheduled: 0, cancelled: 0, open: { USD: 0, SYP: 0 }, overdue: { USD: 0, SYP: 0 }, maxDelayDays: 0, delaySum: 0, delayN: 0 });
      const c = map.get(i.partyId);
      if (i.status === "fully_paid") { c.resolved += 1; if (i.kept) c.kept += 1; else c.late += 1; c.delaySum += i.delayDays; c.delayN += 1; }
      if (i.status === "not_kept") { c.resolved += 1; c.broken += 1; }
      if (i.status === "rescheduled") c.rescheduled += 1;
      if (i.status === "cancelled") c.cancelled += 1;
      if (["pending", "due_today", "partially_paid", "overdue", "not_kept"].includes(i.status)) c.open[i.currency] = round(c.open[i.currency] + i.remaining, 2);
      if (["overdue", "not_kept"].includes(i.status)) {
        c.overdue[i.currency] = round(c.overdue[i.currency] + i.remaining, 2);
        c.maxDelayDays = Math.max(c.maxDelayDays, i.delayDays || 0);
      }
    }
    return [...map.values()].map((c) => {
      const rate = betaRate(c.kept, c.resolved);
      return {
        partyId: c.partyId, partyName: c.partyName, resolved: c.resolved, kept: c.kept, paidLate: c.late, broken: c.broken,
        rescheduled: c.rescheduled, cancelled: c.cancelled, keepRate: c.resolved ? round(c.kept / c.resolved, 4) : null,
        keepRateEstimate: round(rate.rate, 4), reliable: c.resolved >= o.minSample,
        avgDelayDays: c.delayN ? round(c.delaySum / c.delayN, 1) : null, maxDelayDays: c.maxDelayDays,
        open: c.open, overdue: c.overdue
      };
    }).sort((a, b) => (a.reliable === b.reliable ? a.keepRateEstimate - b.keepRateEstimate : a.reliable ? -1 : 1) || b.broken - a.broken);
  }

  // أولويات اليوم: المتأخر وغير الملتزم أولاً (الأكبر مبلغاً ثم الأقدم)، ثم المستحق اليوم، ثم القادم خلال أيام.
  // لا جمع بين عملتين: الترتيب داخل كل مجموعة بالمبلغ الأصلي مع العملة ظاهرة.
  function priorities(installments, o) {
    const pick = (statuses) => installments.filter((i) => statuses.includes(i.status) && !i.reviewNeeded);
    const byAmount = (a, b) => (b.delayDays || 0) - (a.delayDays || 0) || b.remaining - a.remaining;
    return {
      overdue: pick(["not_kept", "overdue"]).sort(byAmount),
      dueToday: pick(["due_today"]).concat(installments.filter((i) => i.status === "partially_paid" && i.daysToDue === 0)).sort((a, b) => b.remaining - a.remaining),
      upcoming: pick(["pending", "partially_paid"]).filter((i) => i.daysToDue > 0 && i.daysToDue <= o.upcomingDays).sort((a, b) => a.daysToDue - b.daysToDue || b.remaining - a.remaining),
      needsReview: installments.filter((i) => i.reviewNeeded)
    };
  }

  // تنبيهات التذكير: مستوى واحد لكل قسط وحالة (Dunning): يستحق اليوم، متأخر، غير ملتزم به.
  // المفتاح يمنع التكرار عبر التشغيلات.
  function reminderAlerts(result) {
    const out = [];
    if (!result || !result.ok) return out;
    for (const i of result.installments) {
      if (!["due_today", "overdue", "not_kept"].includes(i.status) || i.reviewNeeded) continue;
      const severity = i.status === "not_kept" ? "high" : i.status === "overdue" ? "medium" : "low";
      out.push({
        dedupeKey: `promise:${i.id}:${i.status}`,
        severity,
        title: `تعهد سداد ${STATUS_LABELS[i.status]}: ${i.partyName || i.partyId}`,
        body: `المتبقي ${i.remaining} ${i.currency} من ${i.amount} — الموعد ${i.dueDate}${i.delayDays ? ` (تأخير ${i.delayDays} يوماً)` : ""}`,
        ref: { installmentId: i.id, promiseId: i.promiseId }
      });
    }
    return out;
  }

  // إشارات للعرض بجانب الحد الائتماني الذكي — لا تغيّر أي حد (قرار المالك وحده).
  function customerSignals(result) {
    const out = {};
    for (const c of (result && result.customers) || []) {
      out[c.partyId] = { keepRate: c.keepRate, keepRateEstimate: c.keepRateEstimate, reliable: c.reliable, broken: c.broken, overdue: c.overdue, advisoryOnly: true };
    }
    return out;
  }

  const api = Object.freeze({ DEFAULTS, STATUS_LABELS, evaluate, customerStats, priorities, reminderAlerts, customerSignals });
  if (typeof window !== "undefined") window.ozkControlCollections = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlCollections = api;
})();
