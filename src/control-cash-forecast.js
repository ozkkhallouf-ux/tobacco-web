// ============================================================================
// منظومة الرقابة — المشروع 4: التنبؤ بالسيولة (محرك نقي، بلا شبكة ولا DOM).
//
// المراجع: OCA mis_builder_cash_flow (أعمدة فعلي/متوقع منفصلة)، D365 Cash flow forecasting
// (مصادر متعددة بتواريخ متوقعة)، SAP Cash Management (مستويات اليقين).
//
// قواعد ثابتة:
//   • عملتان منفصلتان تماماً (USD / SYP): لا تحويل ولا جمع بينهما في أي رقم.
//   • ثلاث طبقات منفصلة: فعلي (أرصدة الصناديق)، متوقع (تدفقات بتاريخ واحتمال من السجل)،
//     غير مؤكد (مبالغ بلا سجل يسمح بتقدير احتمال) — الأخيرة لا تدخل السيناريو الأساسي.
//   • لا احتساب مزدوج: ذمة الزبون المغطاة بتعهد تُحسب مرة واحدة عبر التعهد، والباقي فقط
//     يدخل كذمة بمعدل تحصيل الزبون.
//   • مؤكد مقابل مخطط: بنود المالك تحمل status (confirmed / planned) وتُعرض منفصلة.
//   • السيناريوهات من السجل لا من نسب ثابتة: احتمال الوفاء بالتعهد Beta(ملتزم+1، غير ملتزم+1)
//     والسيناريو المتحفظ/المتفائل = المتوسط ∓ انحراف معياري واحد. معدل التحصيل من سندات القبض
//     الفعلية في نافذة القراءة، وتشتّته بعدد السندات.
//   • نقص البيانات يُعلن في completeness ولا يُخفى (صندوق بلا رصيد، ديون موردين بلا جدول…).
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore) || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-cash-forecast: control-core.js must load first");
  const { addDays, daysBetween, isDay, round } = core;

  const CURRENCIES = ["USD", "SYP"];
  const SCENARIOS = ["conservative", "base", "optimistic"];
  const SCENARIO_LABELS = { conservative: "متحفظ", base: "أساسي", optimistic: "متفائل" };
  const HORIZONS = [7, 14, 30, 60];
  const KIND_LABELS = {
    supplier_due: "مستحق مورد", planned_purchase: "مشتريات مخططة", fixed_expense: "مصروف ثابت",
    variable_expense: "مصروف متغيّر", commitment: "التزام إداري", other_inflow: "وارد آخر"
  };
  const DEFAULTS = Object.freeze({
    horizonDays: 60,
    overdueShiftDays: 3,      // قسط متأخر غير مسدد يُتوقع بعد asOf بهذه الأيام
    notKeptFactor: 0.5,       // قسط غير ملتزم به: نصف احتمال الزبون
    defaultPromiseProbability: null, // زبون بلا تعهدات محسومة ⇒ غير مؤكد (لا يدخل الأساسي)
    collectionWindowDays: 60,
    minReceiptsForRate: 2,    // أقل من سندين في النافذة ⇒ لا معدل تحصيل موثوق ⇒ غير مؤكد
    staleReceiptsHours: 36
  });

  const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const ccy = (c) => (String(c || "").toUpperCase() === "SYP" ? "SYP" : String(c || "").toUpperCase() === "USD" ? "USD" : "");

  // احتمال الوفاء بالتعهد من سجل الزبون: Beta(kept+1, broken+late+1).
  function promiseProbability(stat) {
    if (!stat || !(stat.resolved > 0)) return null;
    const a = stat.kept + 1;
    const b = stat.resolved - stat.kept + 1;
    const mean = a / (a + b);
    const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
    return { base: mean, conservative: clamp01(mean - sd), optimistic: clamp01(mean + sd), sample: stat.resolved };
  }

  function emptyDays(asOf, horizon) {
    const out = [];
    for (let i = 1; i <= horizon; i += 1) {
      out.push({ day: addDays(asOf, i), inPromises: { conservative: 0, base: 0, optimistic: 0 }, inReceivables: { conservative: 0, base: 0, optimistic: 0 }, inOther: 0, outConfirmed: 0, outPlanned: 0, uncertainIn: 0 });
    }
    return out;
  }

  function expandItem(item, asOf, horizon) {
    const out = [];
    const start = item.date;
    if (!isDay(start)) return out;
    const until = isDay(item.until) ? item.until : addDays(asOf, horizon);
    const step = item.recurrence === "weekly" ? 7 : item.recurrence === "monthly" ? "m" : 0;
    let d = start;
    let guard = 0;
    while (d <= until && guard < 400) {
      guard += 1;
      if (d > asOf && d <= addDays(asOf, horizon)) out.push(d);
      if (!step) break;
      if (step === "m") {
        const [y, m] = d.split("-").map(Number);
        const next = new Date(Date.UTC(y, m, 1));
        const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
        const sd = Number(start.slice(8, 10));
        d = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(sd, last)).padStart(2, "0")}`;
      } else d = addDays(d, step);
    }
    return out;
  }

  // المدخلات:
  //   asOf: يوم الأساس (دمشق). boxes: [{code,name,currency,balance}] بعملة الصندوق.
  //   installments: مخرجات ozkControlCollections.evaluate().installments؛ customers: مخرجاتها customers.
  //   receivables: [{partyId,name,currency,balance}] رصيد الزبون بعملة حسابه (موجب = عليه).
  //   collections: [{partyId,currency,collected,receipts}] سندات القبض في نافذة collectionWindowDays.
  //   suppliers: [{partyId,name,currency,balance}] (سالب = علينا).
  //   items: بنود المالك [{id,kind,label,currency,amount,date,recurrence,until,status,partyId}].
  //   safety: {USD, SYP}. simulate: { purchases:[{currency,amount,day,label}], delays:[{partyId,days}] }.
  //   receiptsObservedAt / nowIso: لإعلان تقادم بيانات القبض.
  function forecast(input = {}) {
    const o = { ...DEFAULTS, ...input.options };
    const asOf = input.asOf;
    if (!isDay(asOf)) throw new Error("control-cash-forecast: asOf required");
    const horizon = Math.max(7, Math.min(120, Number(o.horizonDays) || 60));
    const sim = input.simulate || {};
    const delayOf = new Map((sim.delays || []).map((d) => [String(d.partyId), Math.max(0, Math.round(Number(d.days) || 0))]));
    const statByParty = new Map((input.customers || []).map((c) => [String(c.partyId), c]));
    const completeness = [];
    const result = { asOf, horizon, currencies: {}, completeness, options: o, simulated: Boolean((sim.purchases || []).length || (sim.delays || []).length) };

    if (input.receiptsObservedAt && input.nowIso) {
      const hours = (Date.parse(input.nowIso) - Date.parse(input.receiptsObservedAt)) / 3600000;
      if (Number.isFinite(hours) && hours > o.staleReceiptsHours) completeness.push({ code: "RECEIPTS_STALE", hours: round(hours, 1) });
    } else if (!input.receiptsObservedAt) completeness.push({ code: "RECEIPTS_UNKNOWN" });

    for (const c of CURRENCIES) {
      const days = emptyDays(asOf, horizon);
      const at = (d) => { const i = daysBetween(asOf, d) - 1; return i >= 0 && i < horizon ? days[i] : null; };
      const boxes = (input.boxes || []).filter((b) => ccy(b.currency) === c);
      const missingBoxes = boxes.filter((b) => !Number.isFinite(num(b.balance)));
      const opening = round(boxes.reduce((a, b) => a + (Number.isFinite(num(b.balance)) ? num(b.balance) : 0), 0), 2);
      if (!boxes.length) completeness.push({ code: "NO_CASH_BOXES", currency: c });
      if (missingBoxes.length) completeness.push({ code: "BOX_BALANCE_MISSING", currency: c, codes: missingBoxes.map((b) => String(b.code)) });

      // 1) التعهدات: المتبقي × احتمال الزبون، بتاريخ الاستحقاق (المتأخر بعد overdueShiftDays).
      // سقف الدين الحالي: الدين قد ينقص بمرتجع أو حسم أو تسوية لا بسند قبض، فيبقى التعهد «مفتوحاً» في التحصيل
      // بأكثر من دين الزبون. لا يُتوقَّع وارد يتجاوز رصيد الزبون الحالي بعملته: يوزَّع الرصيد على أقساطه من
      // الأقدم استحقاقاً، والزائد يُعلن PROMISES_EXCEED_DEBT للمراجعة ولا يدخل أي سيناريو. زبون بلا ذمة موجبة
      // بهذه العملة ⇒ سقفه صفر. بلا بيانات ذمم أصلاً ⇒ لا تحقق ممكن ⇒ RECEIVABLES_UNKNOWN (غير مكتمل).
      const receivablesKnown = Array.isArray(input.receivables);
      const debtLeft = new Map();
      if (receivablesKnown) {
        for (const r of input.receivables) {
          if (ccy(r.currency) !== c) continue;
          const bal = num(r.balance);
          if (bal > 0) debtLeft.set(String(r.partyId), (debtLeft.get(String(r.partyId)) || 0) + bal);
        }
      }
      const openInst = (input.installments || [])
        .filter((i) => ccy(i.currency) === c && !i.reviewNeeded
          && ["pending", "due_today", "partially_paid", "overdue", "not_kept"].includes(i.status) && num(i.remaining) > 0)
        .sort((a, b) => String(a.dueDate || "").localeCompare(String(b.dueDate || "")) || String(a.id).localeCompare(String(b.id)));
      const excessByParty = new Map();
      const promiseOpen = new Map();
      const uncertain = { promises: 0, receivables: 0 };
      for (const i of openInst) {
        let rem = num(i.remaining);
        if (receivablesKnown) {
          const left = debtLeft.get(String(i.partyId)) || 0;
          const allowed = Math.min(rem, left);
          debtLeft.set(String(i.partyId), left - allowed);
          if (rem - allowed > 0.005) excessByParty.set(String(i.partyId), (excessByParty.get(String(i.partyId)) || 0) + rem - allowed);
          rem = allowed;
        }
        if (!(rem > 1e-9)) continue;
        promiseOpen.set(String(i.partyId), (promiseOpen.get(String(i.partyId)) || 0) + rem);
        let day = i.dueDate > asOf ? i.dueDate : addDays(asOf, o.overdueShiftDays);
        day = addDays(day, delayOf.get(String(i.partyId)) || 0);
        const p = promiseProbability(statByParty.get(String(i.partyId)));
        const slot = at(day);
        if (!p) { uncertain.promises += rem; if (slot) slot.uncertainIn += rem; continue; }
        const factor = i.status === "not_kept" ? o.notKeptFactor : 1;
        if (!slot) continue; // خارج الأفق
        for (const s of SCENARIOS) slot.inPromises[s] += rem * p[s] * factor;
      }

      if (!receivablesKnown && openInst.length) completeness.push({ code: "RECEIVABLES_UNKNOWN", currency: c });
      if (excessByParty.size) {
        const amount = [...excessByParty.values()].reduce((a, v) => a + v, 0);
        completeness.push({ code: "PROMISES_EXCEED_DEBT", currency: c, amount: round(amount, 2), parties: [...excessByParty.keys()] });
      }

      // 2) الذمم غير المغطاة بتعهد: (الرصيد − متبقي التعهدات) × معدل تحصيل الزبون اليومي من السجل.
      const collByParty = new Map((input.collections || []).filter((x) => ccy(x.currency) === c).map((x) => [String(x.partyId), x]));
      let receivableTotal = 0, coveredByPromises = 0;
      for (const r of input.receivables || []) {
        if (ccy(r.currency) !== c) continue;
        const bal = num(r.balance);
        if (!(bal > 0)) continue;
        receivableTotal += bal;
        const covered = Math.min(bal, promiseOpen.get(String(r.partyId)) || 0);
        coveredByPromises += covered;
        const uncovered = bal - covered;
        if (uncovered <= 1e-9) continue;
        const hist = collByParty.get(String(r.partyId));
        const n = hist ? Number(hist.receipts) || 0 : 0;
        if (!hist || n < o.minReceiptsForRate || !(num(hist.collected) > 0)) { uncertain.receivables += uncovered; continue; }
        const monthly = clamp01((num(hist.collected) / o.collectionWindowDays) * 30 / bal);
        const spread = monthly / Math.sqrt(n);
        const rates = { conservative: clamp01(monthly - spread), base: monthly, optimistic: clamp01(monthly + spread) };
        const shift = delayOf.get(String(r.partyId)) || 0;
        for (const s of SCENARIOS) {
          let left = uncovered;
          const daily = (uncovered * rates[s]) / 30;
          for (let k = 1 + shift; k <= horizon && left > 1e-9; k += 1) {
            const take = Math.min(daily, left);
            days[k - 1].inReceivables[s] += take;
            left -= take;
          }
        }
      }

      // 3) بنود المالك: موردون/مشتريات/مصاريف/التزامات (خارج)، ووارد آخر (داخل).
      const supplierScheduled = new Map();
      // بند لمرة واحدة حلّ موعده (اليوم أو قبله) ولم يُلغَ: لا علامة سداد في نموذج البنود، والرصيد الافتتاحي لا يثبت
      // خروجه. فلا يُسقط بصمت: يُنقل إلى اليوم الأول (صادر بحالته؛ الوارد المتأخر «غير مؤكد» لا داخلاً) ويُعلن
      // COMMITMENTS_PAST_DUE ليُلغي المالك ما سُدّد فعلاً. البنود المتكررة: الحالات الماضية تبقى خارج التوقع.
      const pastDue = [];
      for (const it of input.items || []) {
        if (ccy(it.currency) !== c || it.cancelled) continue;
        const amount = num(it.amount);
        if (!(amount > 0)) continue;
        const oneTime = !["weekly", "monthly"].includes(it.recurrence);
        if (oneTime && isDay(it.date) && it.date <= asOf) {
          const slot = days[0];
          pastDue.push(String(it.id));
          if (it.kind === "other_inflow") slot.uncertainIn += amount;
          else {
            if (it.status === "confirmed") slot.outConfirmed += amount; else slot.outPlanned += amount;
            if (it.kind === "supplier_due" && it.partyId) supplierScheduled.set(String(it.partyId), (supplierScheduled.get(String(it.partyId)) || 0) + amount);
          }
          continue;
        }
        for (const d of expandItem(it, asOf, horizon)) {
          const slot = at(d);
          if (!slot) continue;
          if (it.kind === "other_inflow") { if (it.status === "confirmed") slot.inOther += amount; else slot.uncertainIn += amount; continue; }
          if (it.status === "confirmed") slot.outConfirmed += amount; else slot.outPlanned += amount;
          if (it.kind === "supplier_due" && it.partyId) supplierScheduled.set(String(it.partyId), (supplierScheduled.get(String(it.partyId)) || 0) + amount);
        }
      }
      for (const p of sim.purchases || []) {
        if (ccy(p.currency) !== c) continue;
        const slot = at(p.day);
        if (slot && num(p.amount) > 0) slot.outPlanned += num(p.amount);
      }
      let unscheduledSupplierDues = 0;
      for (const s of input.suppliers || []) {
        if (ccy(s.currency) !== c) continue;
        const owed = -num(s.balance);
        if (!(owed > 0)) continue;
        unscheduledSupplierDues += Math.max(0, owed - (supplierScheduled.get(String(s.partyId)) || 0));
      }
      if (pastDue.length) completeness.push({ code: "COMMITMENTS_PAST_DUE", currency: c, codes: pastDue });
      if (unscheduledSupplierDues > 0.005) completeness.push({ code: "SUPPLIER_DUES_UNSCHEDULED", currency: c, amount: round(unscheduledSupplierDues, 2) });

      // 4) الأرصدة اليومية لكل سيناريو.
      const series = {};
      for (const s of SCENARIOS) {
        let bal = opening;
        series[s] = days.map((d) => {
          bal += d.inPromises[s] + d.inReceivables[s] + d.inOther - d.outConfirmed - d.outPlanned;
          return round(bal, 2);
        });
      }
      const safety = Number.isFinite(num(input.safety && input.safety[c])) ? num(input.safety[c]) : 0;
      const horizons = {};
      for (const h of HORIZONS.filter((x) => x <= horizon)) {
        horizons[h] = {};
        for (const s of SCENARIOS) {
          const slice = series[s].slice(0, h);
          let min = Infinity, minDay = null, firstBelowSafety = null, firstShortage = null, shortageDays = 0;
          slice.forEach((v, idx) => {
            if (v < min) { min = v; minDay = days[idx].day; }
            if (v < safety && !firstBelowSafety) firstBelowSafety = days[idx].day;
            if (v < 0) { shortageDays += 1; if (!firstShortage) firstShortage = days[idx].day; }
          });
          const sum = (f) => round(days.slice(0, h).reduce((a, d) => a + f(d), 0), 2);
          horizons[h][s] = {
            closing: slice[slice.length - 1], minBalance: round(min, 2), minDay, firstBelowSafety, firstShortage, shortageDays,
            amountToCollect: round(Math.max(0, safety - min), 2),
            purchaseCapacity: round(Math.max(0, min - safety), 2),
            inflow: sum((d) => d.inPromises[s] + d.inReceivables[s] + d.inOther),
            inPromises: sum((d) => d.inPromises[s]), inReceivables: sum((d) => d.inReceivables[s]),
            outConfirmed: sum((d) => d.outConfirmed), outPlanned: sum((d) => d.outPlanned)
          };
        }
      }
      result.currencies[c] = {
        currency: c, opening, safety, boxes: boxes.map((b) => ({ code: String(b.code), name: b.name || String(b.code), balance: Number.isFinite(num(b.balance)) ? num(b.balance) : null })),
        receivableTotal: round(receivableTotal, 2), coveredByPromises: round(coveredByPromises, 2),
        uncertain: { promises: round(uncertain.promises, 2), receivables: round(uncertain.receivables, 2) },
        unscheduledSupplierDues: round(unscheduledSupplierDues, 2),
        days: days.map((d, idx) => ({
          day: d.day, inPromisesBase: round(d.inPromises.base, 2), inReceivablesBase: round(d.inReceivables.base, 2), inOther: round(d.inOther, 2),
          outConfirmed: round(d.outConfirmed, 2), outPlanned: round(d.outPlanned, 2), uncertainIn: round(d.uncertainIn, 2),
          conservative: series.conservative[idx], base: series.base[idx], optimistic: series.optimistic[idx]
        })),
        horizons
      };
    }
    result.complete = !completeness.some((x) => ["NO_CASH_BOXES", "BOX_BALANCE_MISSING", "RECEIPTS_STALE", "RECEIPTS_UNKNOWN", "RECEIVABLES_UNKNOWN"].includes(x.code));
    return result;
  }

  // تنبيهات مبكرة: لكل عملة أول يوم تحت حد الأمان في السيناريو الأساسي (14 يوماً) أو أول عجز
  // في المتحفظ (7 أيام). المفتاح يحمل اليوم، فلا يتكرر التنبيه ما بقي اليوم نفسه.
  function alerts(result) {
    const out = [];
    if (!result || !result.currencies) return out;
    for (const c of Object.values(result.currencies)) {
      const b14 = c.horizons[14] && c.horizons[14].base;
      const c7 = c.horizons[7] && c.horizons[7].conservative;
      if (b14 && b14.firstShortage) {
        out.push({ dedupeKey: `cash:${c.currency}:shortage:${b14.firstShortage}`, severity: "critical", title: `عجز سيولة متوقع (${c.currency})`, body: `السيناريو الأساسي: رصيد سالب ابتداءً من ${b14.firstShortage}؛ أدنى رصيد ${b14.minBalance}.`, ref: { currency: c.currency, day: b14.firstShortage } });
      } else if (b14 && b14.firstBelowSafety) {
        out.push({ dedupeKey: `cash:${c.currency}:safety:${b14.firstBelowSafety}`, severity: "high", title: `السيولة تحت حد الأمان (${c.currency})`, body: `السيناريو الأساسي: تحت ${c.safety} ابتداءً من ${b14.firstBelowSafety}؛ المطلوب تحصيله ${b14.amountToCollect}.`, ref: { currency: c.currency, day: b14.firstBelowSafety } });
      } else if (c7 && c7.firstShortage) {
        out.push({ dedupeKey: `cash:${c.currency}:conservative:${c7.firstShortage}`, severity: "medium", title: `خطر عجز في السيناريو المتحفظ (${c.currency})`, body: `أول عجز محتمل ${c7.firstShortage}.`, ref: { currency: c.currency, day: c7.firstShortage } });
      }
    }
    return out;
  }

  // دقة التوقعات السابقة: لقطة محفوظة [{madeOn, currency, day, base}] مقابل الأرصدة الفعلية
  // [{day, currency, closing}]. MAPE والانحياز لكل مدى؛ يوم بلا رصيد فعلي لا يُحسب.
  function accuracy(snapshots, actuals) {
    const act = new Map((actuals || []).filter((a) => Number.isFinite(num(a.closing))).map((a) => [`${ccy(a.currency)}|${a.day}`, num(a.closing)]));
    const buckets = { "1-7": [], "8-14": [], "15-30": [], "31-60": [] };
    for (const s of snapshots || []) {
      const real = act.get(`${ccy(s.currency)}|${s.day}`);
      if (real === undefined || !Number.isFinite(num(s.base))) continue;
      const lead = daysBetween(s.madeOn, s.day);
      const key = lead <= 7 ? "1-7" : lead <= 14 ? "8-14" : lead <= 30 ? "15-30" : lead <= 60 ? "31-60" : null;
      if (!key || lead < 1) continue;
      buckets[key].push({ err: num(s.base) - real, ape: Math.abs(real) > 1e-9 ? Math.abs(num(s.base) - real) / Math.abs(real) : null, currency: ccy(s.currency) });
    }
    const out = {};
    for (const [k, list] of Object.entries(buckets)) {
      const apes = list.map((x) => x.ape).filter((x) => x !== null);
      out[k] = {
        n: list.length,
        mape: apes.length ? round((apes.reduce((a, x) => a + x, 0) / apes.length) * 100, 1) : null,
        biasByCurrency: Object.fromEntries(CURRENCIES.map((c) => {
          const l = list.filter((x) => x.currency === c);
          return [c, l.length ? round(l.reduce((a, x) => a + x.err, 0) / l.length, 2) : null];
        }))
      };
    }
    return out;
  }

  // صفوف لقطة للحفظ (السيناريو الأساسي فقط، للقياس لاحقاً).
  function snapshotRows(result) {
    const rows = [];
    for (const c of Object.values((result && result.currencies) || {})) {
      for (const d of c.days) rows.push({ currency: c.currency, day: d.day, base: d.base, conservative: d.conservative, optimistic: d.optimistic });
    }
    return rows;
  }

  const api = Object.freeze({ DEFAULTS, CURRENCIES, SCENARIOS, SCENARIO_LABELS, HORIZONS, KIND_LABELS, promiseProbability, expandItem, forecast, alerts, accuracy, snapshotRows });
  if (typeof window !== "undefined") window.ozkControlCashForecast = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlCashForecast = api;
})();
