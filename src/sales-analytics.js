// ============================================================================
// «تحليل المبيعات» للمالك — محرك الحساب (نقي: بلا شبكة ولا DOM ولا ذكاء اصطناعي).
//
// المصدر: حقائق الكميات اليومية من الإداري (control_sales_facts، الهجرة 58) عبر control_sales_analytics_facts،
// وأبعاد المواد وأحدث تقرير مخزون من الإداري عبر control_sales_analytics_meta. كل الكميات الواردة بالوحدة الأولى.
//
// قواعد ثابتة (مختبرة في scripts/check-sales-analytics.mjs):
//   • صافي المبيعات الكمية = البيع − المرتجع. صافي خروج البضاعة = صافي المبيعات + (بونص البيع − بونص المرتجع).
//   • المرحّل وحده في الأرقام (كتقرير الإداري)؛ غير المرحّل يُعلن منفصلاً.
//   • لا جمع لوحدات مختلفة: كل إجمالي وحصة داخل اسم وحدة واحد. الوحدة الثانية فقط لمادة معاملها > 1 ووحدتاها
//     مسمّاتان باسمين مختلفين؛ غير ذلك تبقى بوحدتها الأولى وتُعلَّم.
//   • النمو = (الحالية − السابقة) ÷ السابقة × 100، إلا: سابقة صفر وحالية موجبة ⇒ «مبيعات جديدة»؛ الاثنتان صفر
//     ومغطّاتان ⇒ «لا حركة»؛ سابقة سالبة ⇒ فرق الكمية بلا نسبة؛ أي فترة ناقصة التغطية ⇒ «المقارنة غير متاحة».
//   • الشهر الجاري: الأيام المكتملة فقط (حتى أمس بتوقيت دمشق) مقابل المدة نفسها من الفترة المقارنة.
//   • شهر بلا تغطية = غير متاح (null) لا صفر.
//   • أيام التغطية = المخزون ÷ متوسط صافي الخروج اليومي لآخر 30 يوماً مكتملة مغطّاة؛ بلا معدل موجب موثوق ⇒ لا رقم.
// ============================================================================
(function (root) {
  "use strict";

  const TZ = "Asia/Damascus";
  const NONE_GROUP = "__unclassified__";
  const NONE_GROUP_LABEL = "غير مصنّف";
  const MONTHS_AR = ["كانون الثاني", "شباط", "آذار", "نيسان", "أيار", "حزيران", "تموز", "آب", "أيلول", "تشرين الأول", "تشرين الثاني", "كانون الأول"];
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const STOCK_WINDOW_DAYS = 30;
  const WEAK_COVER_DAYS = 180;

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const round = (v, d = 3) => { const f = 10 ** d; return Math.round(num(v) * f) / f; };

  // ---------------------------------------------------------------- التواريخ
  const dayFormatter = (() => {
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }); } catch (_) { return null; }
  })();
  function damascusToday(now = new Date()) {
    const d = now instanceof Date ? now : new Date(now);
    if (dayFormatter) return dayFormatter.format(d);
    return new Date(d.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  }
  function addDays(day, n) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function daysBetween(from, to) { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1; }
  function daysInMonth(year, month) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }
  function monthStart(ym) { return `${ym}-01`; }
  function monthEnd(ym) { const [y, m] = ym.split("-").map(Number); return `${ym}-${String(daysInMonth(y, m)).padStart(2, "0")}`; }
  function shiftMonth(ym, n) {
    const [y, m] = ym.split("-").map(Number);
    const t = y * 12 + (m - 1) + n;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
  }
  function monthLabel(ym) { const [y, m] = ym.split("-").map(Number); return `${MONTHS_AR[m - 1]} ${y}`; }
  // اليوم نفسه في سنة أخرى؛ 29 شباط ← 28 شباط في سنة غير كبيسة.
  function shiftYear(day, n) {
    const [y, m, d] = day.split("-").map(Number);
    const dd = Math.min(d, daysInMonth(y + n, m));
    return `${y + n}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  }

  // ---------------------------------------------------------------- الفترات
  // mode: month | year | range. compare: previous | yoy | none. today: يوم دمشق الحالي (غير مكتمل).
  function periods({ mode = "month", year, month, from, to, compare = "previous", today }) {
    if (!DAY_RE.test(String(today || ""))) throw new Error("periods: today required");
    const lastComplete = addDays(today, -1);
    let cur;
    if (mode === "month") {
      const ym = `${year}-${String(month).padStart(2, "0")}`;
      const start = monthStart(ym);
      const end = monthEnd(ym);
      const partial = end > lastComplete;
      cur = { from: start, to: partial ? lastComplete : end, label: monthLabel(ym), partial, nominalTo: end, ym };
    } else if (mode === "year") {
      const end = `${year}-12-31`;
      const partial = end > lastComplete;
      cur = { from: `${year}-01-01`, to: partial ? lastComplete : end, label: `سنة ${year}`, partial, nominalTo: end };
    } else {
      if (!DAY_RE.test(String(from || "")) || !DAY_RE.test(String(to || "")) || to < from) throw new Error("periods: bad range");
      const partial = to > lastComplete;
      cur = { from, to: partial ? lastComplete : to, label: `${from} ← ${to}`, partial, nominalTo: to };
    }
    if (cur.to < cur.from) return { current: { ...cur, empty: true, days: 0 }, compare: null, lastComplete };
    cur.days = daysBetween(cur.from, cur.to);
    let cmp = null;
    if (compare === "yoy") {
      cmp = { from: shiftYear(cur.from, -1), to: shiftYear(cur.to, -1) };
      cmp.label = mode === "month" ? monthLabel(shiftMonth(cur.ym, -12)) : mode === "year" ? `سنة ${year - 1}` : `${cmp.from} ← ${cmp.to}`;
    } else if (compare === "previous") {
      if (mode === "month") {
        const pm = shiftMonth(cur.ym, -1);
        const span = cur.partial ? Math.min(cur.days, daysInMonth(...pm.split("-").map(Number))) : daysInMonth(...pm.split("-").map(Number));
        cmp = { from: monthStart(pm), to: addDays(monthStart(pm), span - 1), label: monthLabel(pm) };
      } else if (mode === "year") {
        cmp = { from: `${year - 1}-01-01`, to: shiftYear(cur.to, -1), label: `سنة ${year - 1}` };
      } else {
        cmp = { from: addDays(cur.from, -cur.days), to: addDays(cur.from, -1) };
        cmp.label = `${cmp.from} ← ${cmp.to}`;
      }
    }
    if (cmp) { cmp.days = daysBetween(cmp.from, cmp.to); cmp.partialMatch = cur.partial; }
    return { current: cur, compare: cmp, lastComplete };
  }

  // ---------------------------------------------------------------- التغطية
  // resp: جواب control_sales_analytics_facts. التغطية الكاملة = لا يوم ناقص داخل [from, to].
  function coverage(resp, from = resp && resp.from, to = resp && resp.to) {
    if (!resp || resp.truncated) return { ok: false, missing: null, reason: resp && resp.truncated ? "truncated" : "no_data" };
    const missing = (resp.missingDays || []).map(String).filter((d) => d >= from && d <= to);
    return { ok: missing.length === 0, missing: missing.length, firstMissing: missing[0] || null, lastMissing: missing[missing.length - 1] || null };
  }

  // ---------------------------------------------------------------- النمو
  function growth(cur, prev, { curOk = true, prevOk = true } = {}) {
    if (!curOk || !prevOk || !isNum(cur) || !isNum(prev)) return { kind: "unavailable", pct: null, diff: null, label: "المقارنة غير متاحة" };
    const diff = round(cur - prev);
    if (prev < 0) return { kind: "negative_base", pct: null, diff, label: "الأساس سالب — النسبة غير صالحة" };
    if (prev === 0 && cur === 0) return { kind: "no_movement", pct: null, diff: 0, label: "لا حركة" };
    if (prev === 0) return { kind: cur > 0 ? "new" : "negative_new", pct: null, diff, label: cur > 0 ? "مبيعات جديدة" : "صافٍ سالب جديد" };
    const pct = round(((cur - prev) / prev) * 100, 1);
    return { kind: "pct", pct, diff, label: `${pct > 0 ? "+" : ""}${pct.toLocaleString("en-US", { maximumFractionDigits: 1 })}%` };
  }

  // ---------------------------------------------------------------- الوحدات
  function convertible(item) {
    return !!item && item.unitStatus === "ok" && Number(item.unit2Factor) > 1 && !!item.unit2Name && item.unit2Name !== item.unit1Name;
  }
  // سجل المعامل لكل مادة (من control_sales_item_units حين تغيّر أكثر من مرة).
  function historyIndex(unitHistory) {
    const m = new Map();
    for (const h of unitHistory || []) {
      const k = String(h.itemKey);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push({ factor: Number(h.unit2Factor) || null, unit2Name: h.unit2Name || null, status: h.unitStatus, day: String(h.observedAt || "").slice(0, 10) });
    }
    for (const list of m.values()) list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    return m;
  }
  // المعامل الصالح لفترة: آخر رصد قبل نهايتها. فترة يقع داخلها تغيّر، أو تسبق أول رصد مع وجود تغيّر لاحق ⇒ تحذير.
  function factorFor(item, history, period) {
    const base = convertible(item) ? Number(item.unit2Factor) : null;
    const list = history && history.get(String(item.itemKey));
    if (!list || list.length < 2) return { factor: base, warning: null };
    const at = list.filter((h) => h.day <= period.to).pop();
    const changedInside = list.some((h, i) => i > 0 && h.day > period.from && h.day <= period.to && h.factor !== list[i - 1].factor);
    if (!at) return { factor: list[0].factor > 1 ? list[0].factor : null, warning: "factor_before_first_observation" };
    return { factor: at.factor > 1 ? at.factor : null, warning: changedInside ? "factor_changed_in_period" : null };
  }
  // كمية بالوحدة الأولى ← وحدة العرض. unitMode: unit1 | unit2. أي تحذير تاريخي للمعامل (تغيّر داخل الفترة، أو فترة تسبق
  // أول رصد) يرجع فعلياً إلى الوحدة الأولى: لا قسمة كمية فترة كاملة على معامل لم يكن سارياً على كل أيامها.
  function displayUnit(item, unitMode, factorInfo) {
    if (unitMode === "unit2" && convertible(item) && factorInfo && !factorInfo.warning && factorInfo.factor > 1) return { unit: item.unit2Name, factor: factorInfo.factor, converted: true };
    return { unit: (item && item.unit1Name) || "وحدة غير معروفة", factor: 1, converted: false };
  }

  // ---------------------------------------------------------------- التجميع
  // rows: [period, itemKey, channel, kind, qty, bonus, zero, lines, docs]. channel: all | wholesale | retail.
  function aggregate(rows, { channel = "all", period = null } = {}) {
    const m = new Map();
    for (const r of rows || []) {
      if (period !== null && String(r[0]) !== period) continue;
      if (channel !== "all" && r[2] !== channel) continue;
      const k = String(r[1]);
      const a = m.get(k) || { sale: 0, ret: 0, bonusSale: 0, bonusRet: 0, zeroSale: 0, lines: 0 };
      if (r[3] === "sale") { a.sale += num(r[4]); a.bonusSale += num(r[5]); a.zeroSale += num(r[6]); }
      else if (r[3] === "sale_return") { a.ret += num(r[4]); a.bonusRet += num(r[5]); }
      a.lines += num(r[7]);
      m.set(k, a);
    }
    return m;
  }
  const net = (a) => (a ? a.sale - a.ret : 0);
  const outflow = (a) => (a ? a.sale - a.ret + a.bonusSale - a.bonusRet : 0);

  function groupKeyOf(item) { return item && item.groupId ? String(item.groupId) : NONE_GROUP; }
  function groupNameOf(item) { return item && item.groupId ? (item.groupName || `مجموعة ${item.groupId}`) : NONE_GROUP_LABEL; }

  // التحليل الكامل لفترة ومقارنتها. ctx: { items, unitHistory, stock, unitMode, channel, groups (Set أو null) }
  // cur/prev/last30: جوابات control_sales_analytics_facts (grain total) أو null. p: ناتج periods().
  function analyze({ items, unitHistory, stock, unitMode = "unit2", channel = "all", groups = null, cur, prev, last30, p }) {
    const history = historyIndex(unitHistory);
    const curCov = coverage(cur, p.current.from, p.current.to);
    const prevCov = p.compare ? coverage(prev, p.compare.from, p.compare.to) : { ok: false, missing: null, reason: "none" };
    const stockWindow = last30 ? { from: last30.from, to: last30.to } : null;
    const stockCov = last30 ? coverage(last30) : { ok: false };
    const aCur = aggregate(cur && cur.rows, { channel });
    const aPrev = aggregate(prev && prev.rows, { channel });
    // المخزون لا يتأثر بفلتر القناة، ومعدل الخروج للتغطية من كل القنوات (البضاعة تخرج من المخزون نفسه).
    const aOut = aggregate(last30 && last30.rows, { channel: "all" });
    const stockBy = new Map(((stock && stock.items) || []).map((s) => [String(s.k), Number(s.q)]));
    const byKey = new Map((items || []).map((i) => [String(i.itemKey), i]));
    for (const k of new Set([...aCur.keys(), ...aPrev.keys()])) {
      if (!byKey.has(k)) byKey.set(k, { itemKey: k, name: null, code: null, groupId: null, unit1Name: null, unitStatus: "single" });
    }
    const itemRows = [];
    for (const it of byKey.values()) {
      const gk = groupKeyOf(it);
      if (groups && groups.size && !groups.has(gk)) continue;
      const c = aCur.get(it.itemKey), pr = aPrev.get(it.itemKey), o = aOut.get(it.itemKey);
      const hasStock = stockBy.has(it.itemKey);
      if (!c && !pr && !(hasStock && stockBy.get(it.itemKey) !== 0)) continue;
      const fCur = factorFor(it, history, p.current);
      const fPrev = p.compare ? factorFor(it, history, p.compare) : fCur;
      const du = displayUnit(it, unitMode, fCur);
      const duPrev = displayUnit(it, unitMode, fPrev);
      // فترتان بمعاملين مختلفين ⇒ لا مقارنة بالوحدة الثانية لهذه المادة (تُعرض بالأولى).
      const mismatch = du.converted !== duPrev.converted || du.factor !== duPrev.factor;
      const unit = mismatch ? displayUnit(it, "unit1") : du;
      const conv = (q) => round(q / unit.factor);
      const curNet = conv(net(c));
      const prevNet = conv(net(pr));
      const stockQty = hasStock ? conv(stockBy.get(it.itemKey)) : null;
      const out30 = o ? conv(outflow(o)) : 0;
      const avgDaily = stockCov.ok && out30 > 0 ? out30 / STOCK_WINDOW_DAYS : null;
      let coverDays = null;
      if (stockQty !== null && avgDaily) coverDays = stockQty > 0 ? round(stockQty / avgDaily, 0) : 0;
      const g = growth(curNet, prevNet, { curOk: curCov.ok, prevOk: prevCov.ok });
      const flags = [];
      if (stockQty !== null && stockQty <= 0) flags.push("out_of_stock");
      if (stockQty !== null && stockQty <= 0 && (g.kind === "pct" && g.pct < 0)) flags.push("decline_maybe_stockout");
      if (stockCov.ok && stockQty !== null && stockQty > 0 && (out30 <= 0 || (coverDays !== null && coverDays > WEAK_COVER_DAYS))) flags.push("weak_movement");
      if (mismatch || fCur.warning || fPrev.warning) flags.push("factor_history");
      if (unitMode === "unit2" && !unit.converted && it.unitStatus === "factor_missing") flags.push("factor_missing");
      itemRows.push({
        itemKey: it.itemKey, code: it.code || null, name: it.name || `مادة ${it.itemKey}`, groupKey: gk, groupName: groupNameOf(it), unit: unit.unit, converted: unit.converted,
        cur: curNet, prev: p.compare ? prevNet : null, curSale: conv(c ? c.sale : 0), curReturn: conv(c ? c.ret : 0), curBonus: conv(c ? c.bonusSale - c.bonusRet : 0),
        curZero: conv(c ? c.zeroSale : 0), prevReturn: conv(pr ? pr.ret : 0), diff: g.diff, growth: g, stock: stockQty, out30: stockCov.ok ? out30 : null,
        avgDaily: avgDaily === null ? null : round(avgDaily, 3), coverDays, flags
      });
    }
    // المجموعات: مجموع أصنافها لكل وحدة. الوحدة الرئيسية: المحوَّلة إلى الوحدة المطلوبة أولاً، ثم الأكثر أصنافاً،
    // ثم الأكبر كمية (لا مقارنة كميات بين وحدتين مختلفتين إلا كترجيح أخير).
    const gm = new Map();
    for (const r of itemRows) {
      const g = gm.get(r.groupKey) || { groupKey: r.groupKey, groupName: r.groupName, units: new Map(), items: 0 };
      const u = g.units.get(r.unit) || { cur: 0, prev: 0, curReturn: 0, curSale: 0, stock: 0, stockKnown: 0, out30: 0, items: 0, converted: r.converted };
      u.cur += r.cur; u.prev += num(r.prev); u.curReturn += r.curReturn; u.curSale += r.curSale; u.items += 1;
      if (r.stock !== null) { u.stock += r.stock; u.stockKnown += 1; }
      if (r.out30 !== null) u.out30 += r.out30;
      g.units.set(r.unit, u); g.items += 1;
      gm.set(r.groupKey, g);
    }
    const groupRows = [...gm.values()].map((g) => {
      const units = [...g.units.entries()].map(([unit, u]) => ({ unit, ...u }));
      units.sort((a, b) => (b.converted === a.converted ? 0 : b.converted ? 1 : -1) || b.items - a.items || Math.abs(b.cur) - Math.abs(a.cur) || Math.abs(b.prev) - Math.abs(a.prev));
      const main = units[0];
      const gr = growth(round(main.cur), round(main.prev), { curOk: curCov.ok, prevOk: prevCov.ok });
      const avgDaily = stockCov.ok && main.out30 > 0 ? main.out30 / STOCK_WINDOW_DAYS : null;
      return {
        groupKey: g.groupKey, groupName: g.groupName, unit: main.unit, otherUnits: units.slice(1).map((u) => ({ unit: u.unit, cur: round(u.cur), prev: p.compare ? round(u.prev) : null, items: u.items })),
        cur: round(main.cur), prev: p.compare ? round(main.prev) : null, curSale: round(main.curSale), curReturn: round(main.curReturn), diff: gr.diff, growth: gr,
        stock: main.stockKnown ? round(main.stock) : null, avgDaily: avgDaily === null ? null : round(avgDaily, 3),
        coverDays: avgDaily && main.stockKnown ? (main.stock > 0 ? round(main.stock / avgDaily, 0) : 0) : null, items: g.items
      };
    });
    // الحصة داخل كل وحدة: صافي المجموعة ÷ مجموع الصافي لكل المجموعات بالوحدة نفسها. صافٍ سالب ⇒ الدائري مضلل.
    // المجاميع من الأصناف مباشرة (كل وحدة وحدها) كي لا تسقط وحدة غير رئيسية في مجموعتها.
    const totals = new Map();
    for (const r of itemRows) {
      const t = totals.get(r.unit) || { unit: r.unit, cur: 0, prev: 0, curSale: 0, curReturn: 0, negative: false, groups: 0 };
      t.cur += r.cur; t.prev += num(r.prev); t.curSale += r.curSale; t.curReturn += r.curReturn;
      totals.set(r.unit, t);
    }
    for (const g of groupRows) {
      const t = totals.get(g.unit);
      t.groups += 1;
      if (g.cur < 0) t.negative = true;
    }
    // الحصة من مبيعات OZK تُحسب للوحدة الرئيسية (الأكبر) وحدها؛ مجموعة بوحدة أخرى لا تُنسب إلى مجموع لا يشملها.
    const mainUnit = [...totals.values()].sort((a, b) => Math.abs(b.cur) - Math.abs(a.cur))[0];
    for (const g of groupRows) {
      const t = totals.get(g.unit);
      g.share = t === mainUnit && t.cur > 0 && g.cur >= 0 && !t.negative ? round((g.cur / t.cur) * 100, 1) : null;
    }
    for (const r of itemRows) {
      const g = groupRows.find((x) => x.groupKey === r.groupKey);
      r.shareInGroup = g && g.unit === r.unit && g.cur > 0 && r.cur >= 0 ? round((r.cur / g.cur) * 100, 1) : null;
    }
    const totalList = [...totals.values()].map((t) => ({ ...t, cur: round(t.cur), prev: round(t.prev), curSale: round(t.curSale), curReturn: round(t.curReturn),
      growth: growth(round(t.cur), round(t.prev), { curOk: curCov.ok, prevOk: prevCov.ok }) }))
      .sort((a, b) => Math.abs(b.cur) - Math.abs(a.cur));
    const ranked = groupRows.filter((g) => g.growth.kind === "pct");
    const kpis = {
      totals: totalList,
      unposted: { cur: cur && cur.unposted ? { lines: num(cur.unposted.lines), qty: num(cur.unposted.qty) } : null },
      topGroup: groupRows.length ? [...groupRows].filter((g) => g.unit === (totalList[0] || {}).unit).sort((a, b) => b.cur - a.cur)[0] || null : null,
      topGrowth: ranked.length ? [...ranked].sort((a, b) => b.growth.pct - a.growth.pct)[0] : null,
      topDecline: ranked.length ? [...ranked].sort((a, b) => a.growth.pct - b.growth.pct)[0] : null
    };
    if (kpis.topDecline && kpis.topDecline.growth.pct >= 0) kpis.topDecline = null;
    if (kpis.topGrowth && kpis.topGrowth.growth.pct <= 0) kpis.topGrowth = null;
    return { groups: groupRows, items: itemRows, totals: totalList, kpis, coverage: { current: curCov, compare: prevCov, stock: stockCov, stockWindow } };
  }

  // ---------------------------------------------------------------- الاتجاه السنوي والخريطة الحرارية
  // resp: جواب grain=month لسنة كاملة. شهر مستقبلي أو بلا تغطية كاملة لأيامه المكتملة ⇒ null.
  function monthlyTrend({ resp, items, year, today, unitMode = "unit2", channel = "all", unitHistory }) {
    const history = historyIndex(unitHistory);
    const lastComplete = addDays(today, -1);
    const months = [];
    for (let m = 1; m <= 12; m++) {
      const ym = `${year}-${String(m).padStart(2, "0")}`;
      const from = monthStart(ym);
      const nominal = monthEnd(ym);
      const to = nominal > lastComplete ? lastComplete : nominal;
      const cov = to < from ? { ok: false, missing: null } : coverage(resp, from, to);
      months.push({ ym, label: MONTHS_AR[m - 1], from, to, available: cov.ok && to >= from, partial: nominal > lastComplete && to >= from });
    }
    const byKey = new Map((items || []).map((i) => [String(i.itemKey), i]));
    const series = new Map(); // groupKey -> { name, unit, values[12] }
    const perMonth = months.map((mo) => (mo.available ? aggregate(resp && resp.rows, { channel, period: mo.ym }) : null));
    // وحدة المجموعة: الوحدة الرئيسية على كامل السنة (بالحجم).
    const unitVotes = new Map();
    perMonth.forEach((agg, idx) => {
      if (!agg) return;
      for (const [k, a] of agg) {
        const it = byKey.get(k) || { itemKey: k, groupId: null, unitStatus: "single", unit1Name: null };
        const du = displayUnit(it, unitMode, factorFor(it, history, months[idx]));
        const gk = groupKeyOf(it);
        const s = series.get(gk) || { groupKey: gk, groupName: groupNameOf(it), byUnit: new Map() };
        const arr = s.byUnit.get(du.unit) || new Array(12).fill(0);
        arr[idx] += net(a) / du.factor;
        s.byUnit.set(du.unit, arr);
        series.set(gk, s);
        const vk = `${gk}|${du.unit}`;
        unitVotes.set(vk, (unitVotes.get(vk) || 0) + Math.abs(net(a) / du.factor));
      }
    });
    const out = [];
    for (const s of series.values()) {
      let best = null, bestVote = -1;
      for (const unit of s.byUnit.keys()) { const v = unitVotes.get(`${s.groupKey}|${unit}`) || 0; if (v > bestVote) { best = unit; bestVote = v; } }
      const arr = s.byUnit.get(best);
      out.push({ groupKey: s.groupKey, groupName: s.groupName, unit: best, values: months.map((mo, i) => (mo.available ? round(arr[i]) : null)),
        otherUnits: [...s.byUnit.keys()].filter((u) => u !== best), total: round(arr.reduce((a, v, i) => a + (months[i].available ? v : 0), 0)) });
    }
    out.sort((a, b) => b.total - a.total);
    return { months, series: out };
  }

  // نمو كل شهر عن الشهر السابق له لكل مجموعة. أول شهر يحتاج ديسمبر السنة السابقة (prevDecember: قيمة أو null).
  function heatmap(trend, prevDecember = new Map()) {
    return trend.series.map((s) => ({
      groupKey: s.groupKey, groupName: s.groupName, unit: s.unit,
      cells: s.values.map((v, i) => {
        const prevV = i === 0 ? (prevDecember.has(s.groupKey) ? prevDecember.get(s.groupKey) : null) : s.values[i - 1];
        const g = growth(v, prevV, { curOk: v !== null, prevOk: prevV !== null });
        return { month: trend.months[i].ym, value: v, growth: g };
      })
    }));
  }

  // ---------------------------------------------------------------- الجدول والتصدير
  function sortRows(rows, key, dir = "desc") {
    const val = (r) => {
      if (key === "growth") return r.growth && r.growth.kind === "pct" ? r.growth.pct : r.growth && r.growth.kind === "new" ? Infinity : -Infinity;
      if (key === "name") return r.name || r.groupName || "";
      const v = r[key];
      return v === null || v === undefined ? -Infinity : v;
    };
    const sign = dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (typeof x === "string" || typeof y === "string") return sign * String(x).localeCompare(String(y), "ar");
      return x === y ? 0 : x > y ? sign : -sign;
    });
  }
  const normalizeSearch = (t) => String(t || "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").toLowerCase().trim();
  function search(rows, term) {
    const q = normalizeSearch(term);
    if (!q) return rows;
    return rows.filter((r) => normalizeSearch(`${r.name || ""} ${r.groupName || ""} ${r.code || ""}`).includes(q));
  }
  function exportTable(rows, { level = "group" } = {}) {
    const header = [level === "group" ? "المجموعة" : "الصنف", "الوحدة", "كمية الفترة السابقة", "كمية الفترة الحالية", "فرق الكمية", "نسبة التغير", "الحصة من مبيعات OZK %", "المرتجعات", "المخزون الحالي", "أيام تغطية المخزون"];
    const body = rows.map((r) => [
      level === "group" ? r.groupName : r.name, r.unit, r.prev, r.cur, r.diff, r.growth ? r.growth.label : "",
      level === "group" ? r.share : r.shareInGroup, r.curReturn, r.stock, r.coverDays
    ]);
    return [header, ...body];
  }

  const api = Object.freeze({
    TZ, NONE_GROUP, NONE_GROUP_LABEL, MONTHS_AR, STOCK_WINDOW_DAYS, WEAK_COVER_DAYS,
    damascusToday, addDays, daysBetween, daysInMonth, shiftMonth, shiftYear, monthLabel, monthStart, monthEnd,
    periods, coverage, growth, convertible, historyIndex, factorFor, displayUnit, aggregate, net, outflow,
    analyze, monthlyTrend, heatmap, sortRows, search, exportTable
  });
  root.ozkSalesAnalytics = api;
})(typeof window !== "undefined" ? window : globalThis);
