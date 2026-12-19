// ============================================================================
// «تحليل المبيعات» — شاشة المالك لكميات المبيعات حسب المجموعة والصنف وربطها بالمخزون.
//
// عرض فقط: كل رقم من دالتين للمالك في القاعدة (الهجرة 58، control_sales_assert_reader: المالك المثبّت وحده)
//   control_sales_analytics_meta()  ← أبعاد المواد من الإداري + آخر مرور ناجح + أحدث تقرير مخزون من الإداري
//   control_sales_analytics_facts() ← مجاميع الكميات المرحّلة (المادة × القناة × النوع) لفترة، مع التغطية
// والحساب في src/sales-analytics.js (نقي ومختبر). لا مبالغ ولا كلفة ولا أسماء زبائن هنا.
//
// الأمان: مسار المالك (`OWNER_ONLY_ROUTES` في src/app.js) والقاعدة تفرض الصلاحية مستقلة عن الواجهة. لا تخزين دائم
// للنتائج (لا تخزين متصفح دائم ولا Service Worker: طلبات Supabase خارج نطاق الكاش)، وتُمسح الذاكرة عند الخروج أو
// تبديل الحساب. ECharts نسخة محلية مثبّتة تُحمَّل عند فتح الصفحة فقط، بلا CDN.
// ============================================================================
(function () {
  "use strict";

  const ROUTE = "salesAnalytics";
  const ECHARTS_SRC = "public/vendor/echarts-6.1.0/echarts.min.js";
  const ECHARTS_SRI = "sha384-C2iskrW/uPW46KzOjrvJIQo4YkV8lkD+QS0CrDN18IIPIpT/g2USu8bTP3nvmIAD";
  const MAX_TREND_SERIES = 8;
  const MAX_HEAT_ROWS = 20;
  const SA = () => window.ozkSalesAnalytics;

  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
  const qty = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d }));
  const allowed = () => Boolean(state?.session) && Boolean(window.ozkCanAccessRoute?.(ROUTE));
  const sessionId = () => String(state?.session?.id || state?.session?.email || "");

  function initialView() {
    const today = SA() ? SA().damascusToday() : new Date().toISOString().slice(0, 10);
    const [y, m] = today.split("-").map(Number);
    return {
      mode: "month", year: y, month: m, from: "", to: "", compare: "previous", channel: "all", unit: "unit2",
      group: "", sortBy: "cur", chartUnit: "", drill: null, level: "group", search: "", tableSort: { key: "cur", dir: "desc" }
    };
  }
  let view = initialView();
  const emptyData = () => ({ meta: null, cur: null, prev: null, last30: null, trend: null, loading: false, error: "", chartsError: "", p: null, loadedFor: "" });
  let data = emptyData();
  let owner = "";
  let seq = 0;

  // ------------------------------------------------------------------ البيانات
  function friendlyError(error) {
    const message = String(error?.message || error || "");
    if (/control_not_installed|could not find the function|schema cache|PGRST202/i.test(message)) {
      return "تحليل المبيعات غير مفعّل بعد على قاعدة البيانات (الهجرة 58 مقترحة ولم تُطبَّق). لا بيانات لعرضها.";
    }
    if (/owner_only|42501|permission/i.test(message)) return "هذه الشاشة لحساب المالك فقط.";
    if (/bad_range/i.test(message)) return "الفترة المختارة أطول من المسموح (800 يوم).";
    return message || "تعذّر التحميل.";
  }
  async function rpc(name, params) {
    if (!window.tobaccoData?.controlRpc) throw new Error("طبقة البيانات لا تدعم تحليل المبيعات.");
    return window.tobaccoData.controlRpc(name, params || {});
  }
  const facts = (from, to, grain = "total") => rpc("control_sales_analytics_facts", { p_from: from, p_to: to, p_grain: grain });

  function currentPeriods() {
    const today = SA().damascusToday();
    return { today, p: SA().periods({ mode: view.mode, year: view.year, month: view.month, from: view.from, to: view.to, compare: view.compare, today }) };
  }

  async function load({ withMeta = false } = {}) {
    if (!allowed() || !SA()) return;
    const mine = ++seq;
    data.loading = true;
    data.error = "";
    render();
    try {
      const { today, p } = currentPeriods();
      const lastComplete = SA().addDays(today, -1);
      const trendFrom = `${view.mode === "range" ? Number(p.current.from.slice(0, 4)) - 1 : view.year - 1}-12-01`;
      const trendYear = view.mode === "range" ? Number(p.current.from.slice(0, 4)) : view.year;
      const trendTo = `${trendYear}-12-31` > lastComplete ? lastComplete : `${trendYear}-12-31`;
      const tasks = [
        withMeta || !data.meta ? rpc("control_sales_analytics_meta", {}) : Promise.resolve(data.meta),
        p.current.empty ? Promise.resolve(null) : facts(p.current.from, p.current.to),
        p.compare && !p.current.empty ? facts(p.compare.from, p.compare.to) : Promise.resolve(null),
        facts(SA().addDays(lastComplete, -(SA().STOCK_WINDOW_DAYS - 1)), lastComplete),
        trendTo >= trendFrom ? facts(trendFrom, trendTo, "month") : Promise.resolve(null)
      ];
      const [meta, cur, prev, last30, trend] = await Promise.all(tasks);
      if (mine !== seq || !allowed() || owner !== sessionId()) return; // استجابة قديمة بعد تغيير الفلاتر أو الحساب
      Object.assign(data, { meta, cur, prev, last30, trend: trend ? { resp: trend, year: trendYear } : null, p, error: "", loadedFor: owner });
    } catch (error) {
      if (mine !== seq) return;
      data.error = friendlyError(error);
    } finally {
      if (mine === seq) {
        data.loading = false;
        render();
      }
    }
  }

  // ------------------------------------------------------------------ الحساب
  function computed() {
    if (!data.meta || !data.p || data.p.current.empty) return null;
    const groups = view.group ? new Set([view.group]) : null;
    const base = { items: data.meta.items, unitHistory: data.meta.unitHistory, stock: data.meta.stock, unitMode: view.unit, channel: view.channel };
    const result = SA().analyze({ ...base, groups, cur: data.cur, prev: data.prev, last30: data.last30, p: data.p });
    let trend = null, heat = null;
    if (data.trend) {
      const today = SA().damascusToday();
      const opts = { resp: data.trend.resp, items: data.meta.items, today, unitMode: view.unit, channel: view.channel, unitHistory: data.meta.unitHistory };
      trend = SA().monthlyTrend({ ...opts, year: data.trend.year });
      const before = SA().monthlyTrend({ ...opts, year: data.trend.year - 1 });
      const dec = new Map();
      for (const s of before.series) {
        const same = trend.series.find((t) => t.groupKey === s.groupKey);
        dec.set(s.groupKey, same && same.unit === s.unit ? s.values[11] : null);
      }
      if (groups) trend.series = trend.series.filter((s) => groups.has(s.groupKey));
      heat = SA().heatmap(trend, dec);
    }
    const units = [...new Set(result.groups.map((g) => g.unit))];
    const chartUnit = units.includes(view.chartUnit) ? view.chartUnit : (result.totals[0] || {}).unit || units[0] || "";
    return { ...result, trend, heat, units, chartUnit };
  }

  // ------------------------------------------------------------------ الرسم (HTML)
  const MONTH_OPTIONS = () => SA().MONTHS_AR.map((n, i) => `<option value="${i + 1}" ${view.month === i + 1 ? "selected" : ""}>${escape(n)}</option>`).join("");
  function yearOptions() {
    const now = Number(SA().damascusToday().slice(0, 4));
    const years = [];
    for (let y = Math.max(2026, now - 4); y <= now; y++) years.push(y);
    if (!years.includes(view.year)) years.push(view.year);
    return years.map((y) => `<option value="${y}" ${view.year === y ? "selected" : ""}>${y}</option>`).join("");
  }
  function groupOptions() {
    const seen = new Map();
    for (const it of (data.meta && data.meta.items) || []) {
      const k = it.groupId ? String(it.groupId) : SA().NONE_GROUP;
      if (!seen.has(k)) seen.set(k, it.groupId ? (it.groupName || `مجموعة ${it.groupId}`) : SA().NONE_GROUP_LABEL);
    }
    const list = [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1], "ar"));
    return `<option value="">كل المجموعات</option>${list.map(([k, n]) => `<option value="${escape(k)}" ${view.group === k ? "selected" : ""}>${escape(n)}</option>`).join("")}`;
  }
  const sel = (name, options) => `<select data-sa-filter="${name}">${options.map(([v, l]) => `<option value="${escape(v)}" ${String(view[name]) === String(v) ? "selected" : ""}>${escape(l)}</option>`).join("")}</select>`;

  function filtersBar() {
    const period = view.mode === "month"
      ? `<label>الشهر<select data-sa-filter="month">${MONTH_OPTIONS()}</select></label><label>السنة<select data-sa-filter="year">${yearOptions()}</select></label>`
      : view.mode === "year"
        ? `<label>السنة<select data-sa-filter="year">${yearOptions()}</select></label>`
        : `<label>من<input type="date" data-sa-filter="from" value="${escape(view.from)}"></label><label>إلى<input type="date" data-sa-filter="to" value="${escape(view.to)}"></label>`;
    return `
      <form class="sa-filters" data-sa-form="filters">
        <label>الفترة${sel("mode", [["month", "شهر"], ["year", "سنة"], ["range", "مدة مخصصة"]])}</label>
        ${period}
        <label>المقارنة${sel("compare", [["previous", "بالفترة السابقة"], ["yoy", "بالفترة نفسها من العام الماضي"], ["none", "بلا مقارنة"]])}</label>
        <label>المجموعة<select data-sa-filter="group">${groupOptions()}</select></label>
        <label>نوع البيع${sel("channel", [["all", "جملة ومفرق"], ["wholesale", "جملة"], ["retail", "مفرق"]])}</label>
        <label>الوحدة${sel("unit", [["unit2", "الوحدة الكبرى (كرتونة…)"], ["unit1", "الوحدة الأولى (كروز…)"]])}</label>
        <button class="button" type="submit">تطبيق</button>
        <button class="button secondary" type="button" data-sa-action="refresh" ${data.loading ? "disabled" : ""}>${data.loading ? "جاري التحديث…" : "تحديث"}</button>
      </form>`;
  }

  function syncLine() {
    const meta = data.meta;
    if (!meta) return "";
    const last = meta.lastPass;
    const dt = (v) => (v ? escape(new Date(v).toLocaleString("ar", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })) : "—");
    const cov = meta.coveredDays || {};
    const stock = meta.stock;
    const p = data.p;
    const lines = [
      `آخر مزامنة ناجحة من الإداري: <b>${dt(last && last.finishedAt)}</b> (لقطة ${dt(last && last.snapshotAt)})`,
      `التغطية المتوفرة: <b>${escape(cov.from || "—")}</b> ← <b>${escape(cov.to || "—")}</b> (${qty(cov.count, 0)} يوماً)`,
      stock ? `المخزون من تقرير الإداري بتاريخ <b>${dt(stock.createdAt)}</b> — تاريخ المخزون مستقل عن فترة المبيعات` : "لا تقرير مخزون من الإداري بعد"
    ];
    if (p && !p.current.empty) {
      lines.push(`الفترة: <b>${escape(p.current.label)}</b> ${escape(p.current.from)} ← ${escape(p.current.to)}${p.current.partial ? " (الأيام المكتملة فقط حتى أمس بتوقيت دمشق)" : ""}`);
      if (p.compare) lines.push(`المقارنة مع: <b>${escape(p.compare.label)}</b> ${escape(p.compare.from)} ← ${escape(p.compare.to)}${p.current.partial ? " — نفس عدد الأيام" : ""}`);
    }
    if (meta.runningPass) lines.push("⏳ مرور مزامنة قيد التنفيذ الآن؛ الأرقام من آخر مرور مكتمل.");
    return `<ul class="sa-sync">${lines.map((l) => `<li>${l}</li>`).join("")}</ul>`;
  }

  function coverageNotes(c) {
    const notes = [];
    const cc = c.coverage.current, pc = c.coverage.compare;
    if (data.cur && data.cur.truncated) notes.push("نتيجة الفترة الحالية مقتطعة (أكثر من 60,000 سطر) — ضيّق الفترة.");
    else if (!cc.ok) notes.push(`الفترة الحالية ناقصة التغطية: ${qty(cc.missing, 0)} يوماً بلا بيانات (${escape(cc.firstMissing || "")} ← ${escape(cc.lastMissing || "")}). النمو غير متاح.`);
    if (data.p.compare && !pc.ok) notes.push(`فترة المقارنة ناقصة التغطية${pc.missing ? `: ${qty(pc.missing, 0)} يوماً بلا بيانات` : ""} — «المقارنة غير متاحة» بدل نسبة مضللة.`);
    if (!c.coverage.stock.ok) notes.push("آخر 30 يوماً غير مغطّاة كاملة — أيام تغطية المخزون غير محسوبة.");
    const un = c.kpis.unposted.cur;
    if (un && un.lines > 0) notes.push(`${qty(un.lines, 0)} سطراً من فواتير غير مرحّلة (${qty(un.qty, 0)} بالوحدة الأولى) خارج الأرقام، كتقرير الإداري.`);
    if (c.items.some((r) => r.flags.includes("factor_missing"))) notes.push("مواد بلا معامل تحويل للكرتونة تُعرض بوحدتها الأولى ولا تُجمع مع غيرها.");
    if (c.items.some((r) => r.flags.includes("factor_history"))) notes.push("مواد تغيّر معامل تحويلها خلال الفترة — تُقارن بالوحدة الأولى.");
    if (c.units.length > 1) notes.push(`الكميات بوحدات مختلفة (${c.units.map(escape).join("، ")}) لا تُجمع معاً؛ كل إجمالي وحصة داخل وحدة واحدة.`);
    return notes.length ? `<div class="sa-notes">${notes.map((n) => `<p>⚠️ ${n}</p>`).join("")}</div>` : "";
  }

  const growthBadge = (g) => {
    if (!g) return "—";
    const cls = g.kind === "pct" ? (g.pct > 0 ? "up" : g.pct < 0 ? "down" : "flat") : g.kind === "new" ? "up" : "na";
    return `<span class="sa-g sa-g-${cls}">${escape(g.label)}</span>`;
  };

  function kpiCards(c) {
    const main = c.totals[0];
    const card = (label, value, sub = "") => `<div class="sa-kpi"><span>${escape(label)}</span><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ""}</div>`;
    const groupCard = (label, g) => card(label, g ? escape(g.groupName) : "—", g ? `${qty(g.cur)} ${escape(g.unit)} · ${growthBadge(g.growth)}` : "لا مقارنة صالحة");
    if (!main) return `<div class="sa-kpis">${card("إجمالي المبيعات", "—", "لا حركة في الفترة")}</div>`;
    const other = c.totals.slice(1).map((t) => `${qty(t.cur)} ${escape(t.unit)}`).join(" + ");
    return `
      <div class="sa-kpis">
        ${card("إجمالي المبيع", `${qty(main.curSale)} <em>${escape(main.unit)}</em>`, other ? `وبوحدات أخرى: ${other}` : "")}
        ${card("المرتجعات", `${qty(main.curReturn)} <em>${escape(main.unit)}</em>`)}
        ${card("صافي المبيعات", `${qty(main.cur)} <em>${escape(main.unit)}</em>`, data.p.compare ? `السابقة ${qty(main.prev)}` : "")}
        ${card("نسبة النمو", growthBadge(main.growth))}
        ${groupCard("أكبر مجموعة", c.kpis.topGroup)}
        ${groupCard("الأعلى نمواً", c.kpis.topGrowth)}
        ${groupCard("الأكثر تراجعاً", c.kpis.topDecline)}
      </div>`;
  }

  function unitChips(c) {
    if (c.units.length < 2) return "";
    return `<div class="sa-chips" role="group" aria-label="وحدة الرسوم">${c.units.map((u) => `<button type="button" class="button secondary ${u === c.chartUnit ? "active" : ""}" data-sa-chart-unit="${escape(u)}">${escape(u)}</button>`).join("")}</div>`;
  }

  function flagText(r) {
    const out = [];
    if (r.flags.includes("out_of_stock")) out.push("نافد");
    if (r.flags.includes("decline_maybe_stockout")) out.push("قد يرتبط التراجع بعدم توفر الصنف");
    if (r.flags.includes("weak_movement")) out.push("حركة ضعيفة");
    if (r.flags.includes("factor_missing")) out.push("بلا معامل كرتونة");
    if (r.flags.includes("factor_history")) out.push("تغيّر معامل التحويل");
    return out.join(" · ");
  }

  function table(c) {
    const level = view.drill ? "item" : view.level;
    let rows = level === "group" ? c.groups : c.items.filter((r) => !view.drill || r.groupKey === view.drill);
    rows = SA().search(rows, view.search);
    rows = SA().sortRows(rows, view.tableSort.key, view.tableSort.dir);
    const head = [["name", level === "group" ? "المجموعة" : "الصنف"], ["prev", "السابقة"], ["cur", "الحالية"], ["diff", "الفرق"], ["growth", "التغير"],
      ["share", level === "group" ? "الحصة من OZK" : "الحصة في المجموعة"], ["curReturn", "المرتجع"], ["stock", "المخزون"], ["coverDays", "أيام التغطية"]];
    const th = head.map(([k, l]) => `<th scope="col"><button type="button" data-sa-sort="${k}">${escape(l)}${view.tableSort.key === k ? (view.tableSort.dir === "asc" ? " ▲" : " ▼") : ""}</button></th>`).join("");
    const body = rows.map((r) => {
      const name = level === "group" ? r.groupName : r.name;
      const share = level === "group" ? r.share : r.shareInGroup;
      const note = level === "item" ? flagText(r) : r.otherUnits && r.otherUnits.length ? `وبوحدات أخرى: ${r.otherUnits.map((u) => `${qty(u.cur)} ${u.unit}`).join("، ")}` : "";
      const click = level === "group" ? ` data-sa-drill="${escape(r.groupKey)}" tabindex="0" role="button"` : "";
      return `<tr${click}><th scope="row">${escape(name)}${r.code ? ` <small>${escape(r.code)}</small>` : ""}<small class="sa-unit">${escape(r.unit)}</small>${note ? `<small class="sa-flag">${escape(note)}</small>` : ""}</th>
        <td>${qty(r.prev)}</td><td>${qty(r.cur)}</td><td>${qty(r.diff)}</td><td>${growthBadge(r.growth)}</td><td>${share === null || share === undefined ? "—" : `${qty(share)}%`}</td>
        <td>${qty(r.curReturn)}</td><td>${qty(r.stock)}</td><td>${r.coverDays === null || r.coverDays === undefined ? "—" : qty(r.coverDays, 0)}</td></tr>`;
    }).join("");
    return `
      <section class="panel wide sa-table-panel">
        <div class="sa-table-head">
          <h3>${level === "group" ? "جدول المجموعات" : "جدول الأصناف"}</h3>
          ${view.drill ? "" : `<div class="sa-chips">${[["group", "المجموعات"], ["item", "الأصناف"]].map(([k, l]) => `<button type="button" class="button secondary ${view.level === k ? "active" : ""}" data-sa-level="${k}">${l}</button>`).join("")}</div>`}
          <input type="search" placeholder="بحث بالاسم أو الرمز" value="${escape(view.search)}" data-sa-search aria-label="بحث">
          <button class="button secondary" type="button" data-sa-action="export" ${rows.length ? "" : "disabled"}>تصدير Excel</button>
        </div>
        <div class="sa-table-wrap"><table class="sa-table"><thead><tr>${th}</tr></thead><tbody>${body || `<tr><td colspan="9" class="muted">لا نتائج.</td></tr>`}</tbody></table></div>
        <p class="muted">الكميات بالوحدة الظاهرة تحت كل اسم. المخزون من تقرير الإداري الأحدث بعد استثناء المستودعات المعتمدة. أيام التغطية = المخزون ÷ متوسط صافي الخروج اليومي (مع البونص) لآخر 30 يوماً مكتملة.</p>
      </section>`;
  }

  function chartsBlock(c) {
    const drillGroup = view.drill ? c.groups.find((g) => g.groupKey === view.drill) : null;
    const textTrend = c.trend ? `<details class="sa-alt"><summary>عرض الاتجاه نصياً</summary><div class="sa-table-wrap"><table class="sa-table"><thead><tr><th>المجموعة</th>${c.trend.months.map((m) => `<th>${escape(m.label)}</th>`).join("")}</tr></thead><tbody>
      ${c.trend.series.filter((s) => s.unit === c.chartUnit).slice(0, MAX_TREND_SERIES).map((s) => `<tr><th>${escape(s.groupName)}</th>${s.values.map((v) => `<td>${v === null ? "غير متاح" : qty(v)}</td>`).join("")}</tr>`).join("")}
      </tbody></table></div></details>` : "";
    const negative = (c.totals.find((t) => t.unit === c.chartUnit) || {}).negative;
    if (drillGroup) {
      return `
        <section class="panel wide sa-chart-panel">
          <div class="sa-chart-head"><button type="button" class="button secondary" data-sa-action="back">→ رجوع إلى المجموعات</button>
            <h3>أصناف ${escape(drillGroup.groupName)} <small>(${escape(drillGroup.unit)})</small></h3></div>
          <div class="sa-chart sa-chart-tall" data-sa-chart="items" role="img" aria-label="مقارنة أصناف المجموعة بين الفترتين"></div>
        </section>`;
    }
    return `
      <section class="panel wide sa-chart-panel">
        <div class="sa-chart-head"><h3>مقارنة المجموعات بين الفترتين</h3>
          <div class="sa-chips">${[["cur", "حسب الكمية"], ["growth", "الأعلى نمواً"], ["decline", "الأكثر تراجعاً"]].map(([k, l]) => `<button type="button" class="button secondary ${view.sortBy === k ? "active" : ""}" data-sa-sort-by="${k}">${l}</button>`).join("")}</div>
          ${unitChips(c)}</div>
        <p class="muted">اضغط على مجموعة لعرض أصنافها.</p>
        <div class="sa-chart sa-chart-tall" data-sa-chart="groups" role="img" aria-label="مقارنة كميات المجموعات بين الفترتين"></div>
      </section>
      <div class="sa-grid">
        <section class="panel sa-chart-panel"><h3>الاتجاه الشهري ${c.trend ? escape(c.trend.months[0].ym.slice(0, 4)) : ""}</h3>
          <div class="sa-chart" data-sa-chart="trend" role="img" aria-label="اتجاه صافي المبيعات الشهري للمجموعات"></div>
          <p class="muted">الأشهر بلا تغطية تظهر فراغاً «غير متاح» وليست صفراً.</p>${textTrend}</section>
        <section class="panel sa-chart-panel"><h3>الحصة من مبيعات OZK <small>(${escape(c.chartUnit)})</small></h3>
          <div class="sa-chart" data-sa-chart="share" role="img" aria-label="حصة كل مجموعة من صافي المبيعات"></div>
          ${negative ? `<p class="muted">يوجد صافٍ سالب لمجموعة — الدائري مضلل، فالعرض بأعمدة موجبة/سالبة.</p>` : ""}</section>
      </div>
      <section class="panel wide sa-chart-panel"><h3>خريطة النمو الشهري (مقارنة كل شهر بسابقه)</h3>
        <div class="sa-chart sa-chart-heat" data-sa-chart="heat" role="img" aria-label="نمو كل مجموعة شهراً بشهر"></div>
        <p class="muted">أخضر نمو، أحمر تراجع، رمادي غير متاح. كل خلية تحمل قيمتها نصاً.</p></section>`;
  }

  function page() {
    if (!state?.session) return shell(`<section class="panel"><h2>تحليل المبيعات</h2><p class="muted">سجّل الدخول أولاً.</p></section>`);
    if (!allowed()) return shell(`<section class="panel"><h2>غير متاح</h2><p class="muted">تحليل المبيعات متاح لحساب المالك فقط.</p></section>`);
    const header = `
      <section class="panel wide sales-analytics">
        <div class="sa-hero"><div><span class="sa-kicker">OZK · SALES ANALYTICS &amp; INVENTORY</span>
          <h2>📊 تحليل المبيعات</h2>
          <p class="muted">كميات المبيعات المرحّلة من الإداري حسب المجموعة والصنف، صافي = البيع − المرتجع، والبونص منفصل. لا مبالغ ولا أسماء زبائن.</p></div></div>
        ${filtersBar()}
        ${syncLine()}
      </section>`;
    if (data.error) return shell(`${header}<section class="panel wide"><p class="sa-error">${escape(data.error)}</p><button class="button" type="button" data-sa-action="refresh">إعادة المحاولة</button></section>`);
    if (!data.meta) return shell(`${header}<section class="panel wide"><p class="muted">${data.loading ? "جاري التحميل…" : "لا بيانات بعد."}</p></section>`);
    if (!data.meta.lastPass) return shell(`${header}<section class="panel wide"><p class="muted">لم تكتمل أي مزامنة لكميات المبيعات من الإداري بعد. لا أرقام لعرضها.</p></section>`);
    if (data.p && data.p.current.empty) return shell(`${header}<section class="panel wide"><p class="muted">لا أيام مكتملة في الفترة المختارة بعد (اليوم الجاري لا يُحتسب).</p></section>`);
    const c = computed();
    if (!c) return shell(`${header}<section class="panel wide"><p class="muted">جاري التحميل…</p></section>`);
    data.lastComputed = c;
    return shell(`${header}
      <section class="panel wide">${kpiCards(c)}${coverageNotes(c)}</section>
      ${data.chartsError ? `<section class="panel wide"><p class="sa-error">${escape(data.chartsError)} — الجداول أدناه تعرض الأرقام نفسها.</p></section>` : chartsBlock(c)}
      ${table(c)}`);
  }

  // ------------------------------------------------------------------ ECharts
  let echartsPromise = null;
  function loadECharts() {
    if (window.echarts) return Promise.resolve(window.echarts);
    if (echartsPromise) return echartsPromise;
    echartsPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = ECHARTS_SRC;
      script.integrity = ECHARTS_SRI;
      script.async = true;
      script.dataset.saVendor = "echarts";
      script.onload = () => (window.echarts ? resolve(window.echarts) : reject(new Error("echarts_missing")));
      script.onerror = () => { echartsPromise = null; script.remove(); reject(new Error("echarts_load_failed")); };
      document.head.appendChild(script);
    });
    return echartsPromise;
  }

  const charts = new Map();
  let resizeObserver = null;
  function disposeCharts() {
    if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
    for (const chart of charts.values()) { try { chart.dispose(); } catch (_) { /* already gone */ } }
    charts.clear();
  }

  function palette() {
    const css = getComputedStyle(document.documentElement);
    const v = (name, fallback) => (css.getPropertyValue(name) || "").trim() || fallback;
    return { ink: v("--ink", "#fff6dd"), muted: v("--muted", "#bba779"), line: v("--line", "#46361f"), primary: v("--primary", "#d7a83f"),
      accent: v("--accent", "#f2cf78"), danger: v("--danger", "#ff7468"), surface: v("--surface", "#14100b"), good: state.darkMode ? "#5cc98a" : "#2e8b57" };
  }

  function baseOption(col) {
    return { color: [col.primary, "#4e9a8a", "#c2603b", "#7f8fbf", "#a8b84b", "#b0728f", col.accent, "#5c7f5a", "#9c6b3a"],
      textStyle: { fontFamily: "Cairo, system-ui, sans-serif", color: col.ink }, animationDuration: 300,
      tooltip: { confine: true, backgroundColor: col.surface, borderColor: col.line, textStyle: { color: col.ink, fontFamily: "Cairo, system-ui, sans-serif" } } };
  }
  const short = (s, n = 18) => { const t = String(s || ""); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

  function barsOption(rows, col, { prevLabel, curLabel, keyField }) {
    const names = rows.map((r) => r.groupName || r.name);
    const n = rows.length;
    return {
      ...baseOption(col),
      legend: { top: 0, textStyle: { color: col.ink }, data: [prevLabel, curLabel].filter(Boolean) },
      grid: { top: 32, bottom: 24, left: 8, right: 8, containLabel: true },
      tooltip: { ...baseOption(col).tooltip, trigger: "axis", axisPointer: { type: "shadow" },
        formatter: (items) => {
          const r = rows[items[0].dataIndex];
          return `${escape(r.groupName || r.name)} (${escape(r.unit)})<br>${prevLabel ? `${escape(prevLabel)}: ${qty(r.prev)}<br>` : ""}${escape(curLabel)}: ${qty(r.cur)}<br>${escape(r.growth.label)}`;
        } },
      xAxis: { type: "value", inverse: true, axisLabel: { color: col.muted }, splitLine: { lineStyle: { color: col.line } } },
      yAxis: { type: "category", data: names, inverse: true, position: "right", axisLabel: { color: col.ink, formatter: (v) => short(v), width: 130, overflow: "truncate" } },
      dataZoom: n > 12 ? [{ type: "inside", yAxisIndex: 0, startValue: 0, endValue: 11, zoomOnMouseWheel: false, moveOnMouseWheel: true }, { type: "slider", yAxisIndex: 0, startValue: 0, endValue: 11, width: 14, left: 0, showDetail: false }] : [],
      series: [
        ...(prevLabel ? [{ name: prevLabel, type: "bar", data: rows.map((r) => ({ value: r.prev, key: r[keyField] })), itemStyle: { color: col.muted }, barGap: "10%" }] : []),
        { name: curLabel, type: "bar", data: rows.map((r) => ({ value: r.cur, key: r[keyField] })), itemStyle: { color: col.primary },
          label: { show: true, position: "left", color: col.ink, fontSize: 11, formatter: (p) => { const r = rows[p.dataIndex]; return `${qty(r.cur)}${r.growth.kind === "pct" || r.growth.kind === "new" ? ` · ${r.growth.label}` : ""}`; } } }
      ]
    };
  }

  function sortedGroups(c) {
    const rows = c.groups.filter((g) => g.unit === c.chartUnit);
    const pctOf = (g) => (g.growth.kind === "pct" ? g.growth.pct : g.growth.kind === "new" ? Infinity : null);
    if (view.sortBy === "growth") return rows.filter((g) => pctOf(g) !== null).sort((a, b) => pctOf(b) - pctOf(a)).concat(rows.filter((g) => pctOf(g) === null));
    if (view.sortBy === "decline") return rows.filter((g) => pctOf(g) !== null).sort((a, b) => pctOf(a) - pctOf(b)).concat(rows.filter((g) => pctOf(g) === null));
    return [...rows].sort((a, b) => b.cur - a.cur);
  }

  function trendOption(c, col) {
    const series = c.trend.series.filter((s) => s.unit === c.chartUnit).slice(0, MAX_TREND_SERIES);
    return {
      ...baseOption(col),
      legend: { type: "scroll", top: 0, textStyle: { color: col.ink }, formatter: (n) => short(n, 14) },
      grid: { top: 36, bottom: 28, left: 8, right: 8, containLabel: true },
      tooltip: { ...baseOption(col).tooltip, trigger: "axis", valueFormatter: (v) => (v === null || v === undefined ? "غير متاح" : `${qty(v)} ${c.chartUnit}`) },
      xAxis: { type: "category", data: c.trend.months.map((m) => m.label), inverse: true, axisLabel: { color: col.muted, rotate: 40 } },
      yAxis: { type: "value", position: "right", axisLabel: { color: col.muted }, splitLine: { lineStyle: { color: col.line } } },
      series: series.map((s) => ({ name: s.groupName, type: "line", data: s.values, connectNulls: false, symbolSize: 6 }))
    };
  }

  function shareOption(c, col) {
    const rows = c.groups.filter((g) => g.unit === c.chartUnit).sort((a, b) => b.cur - a.cur);
    const negative = rows.some((g) => g.cur < 0);
    if (negative || !rows.some((g) => g.cur > 0)) {
      return { ...baseOption(col), grid: { top: 8, bottom: 8, left: 8, right: 8, containLabel: true },
        xAxis: { type: "value", inverse: true, axisLabel: { color: col.muted }, splitLine: { lineStyle: { color: col.line } } },
        yAxis: { type: "category", data: rows.map((g) => g.groupName), inverse: true, position: "right", axisLabel: { color: col.ink, formatter: (v) => short(v) } },
        series: [{ type: "bar", data: rows.map((g) => ({ value: g.cur, itemStyle: { color: g.cur < 0 ? col.danger : col.primary } })), label: { show: true, position: "left", color: col.ink, formatter: (p) => qty(p.value) } }] };
    }
    const top = rows.slice(0, 9);
    const rest = rows.slice(9).reduce((a, g) => a + g.cur, 0);
    const pie = top.map((g) => ({ name: g.groupName, value: g.cur }));
    if (rest > 0) pie.push({ name: "مجموعات أخرى", value: Math.round(rest * 1000) / 1000 });
    return { ...baseOption(col),
      tooltip: { ...baseOption(col).tooltip, trigger: "item", formatter: (p) => `${escape(p.name)}: ${qty(p.value)} ${escape(c.chartUnit)} (${qty(p.percent)}%)` },
      series: [{ type: "pie", radius: ["38%", "70%"], center: ["50%", "54%"], data: pie, label: { color: col.ink, formatter: (p) => `${short(p.name, 12)}\n${qty(p.percent)}%`, fontSize: 11 } }] };
  }

  function heatOption(c, col) {
    const rows = c.heat.filter((h) => h.unit === c.chartUnit).slice(0, MAX_HEAT_ROWS);
    const months = c.trend.months.map((m) => m.label);
    const cells = [];
    const gaps = []; // غير متاح: سلسلة منفصلة رمادية خارج مقياس الألوان
    rows.forEach((h, y) => h.cells.forEach((cell, x) => {
      const g = cell.growth;
      const v = g.kind === "pct" ? Math.max(-100, Math.min(100, g.pct)) : g.kind === "new" ? 100 : g.kind === "no_movement" ? 0 : null;
      (v === null ? gaps : cells).push({ value: [x, y, v === null ? 0 : v], label: g.kind === "unavailable" ? "—" : g.label });
    }));
    return {
      ...baseOption(col),
      grid: { top: 8, bottom: 56, left: 8, right: 8, containLabel: true },
      tooltip: { ...baseOption(col).tooltip, formatter: (p) => `${escape(rows[p.value[1]].groupName)} — ${escape(months[p.value[0]])}<br>${escape(p.data.label === "—" ? "غير متاح" : p.data.label)}` },
      xAxis: { type: "category", data: months, inverse: true, axisLabel: { color: col.muted, rotate: 40 }, splitArea: { show: false } },
      yAxis: { type: "category", data: rows.map((h) => h.groupName), inverse: true, position: "right", axisLabel: { color: col.ink, formatter: (v) => short(v) } },
      visualMap: { seriesIndex: 0, min: -100, max: 100, calculable: false, orient: "horizontal", left: "center", bottom: 0, itemHeight: 120, text: ["نمو", "تراجع"], textStyle: { color: col.muted },
        inRange: { color: [col.danger, col.surface, col.good] }, outOfRange: { color: col.line } },
      series: [{ type: "heatmap", data: cells, label: { show: true, color: col.ink, fontSize: 10, formatter: (p) => p.data.label }, itemStyle: { borderColor: col.surface, borderWidth: 1 } },
        { type: "heatmap", data: gaps, label: { show: true, color: col.muted, fontSize: 10, formatter: () => "غير متاح" }, itemStyle: { color: col.line, borderColor: col.surface, borderWidth: 1 } }]
    };
  }

  async function mountCharts() {
    disposeCharts();
    if (state.route !== ROUTE || !allowed() || data.chartsError) return;
    const nodes = [...document.querySelectorAll("[data-sa-chart]")];
    const c = data.lastComputed;
    if (!nodes.length || !c) return;
    let echarts;
    try {
      echarts = await loadECharts();
    } catch (_) {
      data.chartsError = "تعذّر تحميل مكتبة الرسوم المحلية";
      render();
      return;
    }
    if (state.route !== ROUTE || !nodes[0].isConnected || data.lastComputed !== c) return; // رسم أحدث حلّ محله
    const col = palette();
    const prevLabel = data.p.compare ? `السابقة: ${data.p.compare.label}` : null;
    const curLabel = `الحالية: ${data.p.current.label}`;
    resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => charts.forEach((ch) => ch.resize())) : null;
    for (const node of nodes) {
      const kind = node.dataset.saChart;
      let option = null;
      if (kind === "groups") option = barsOption(sortedGroups(c), col, { prevLabel, curLabel, keyField: "groupKey" });
      else if (kind === "items") {
        const g = c.groups.find((x) => x.groupKey === view.drill);
        const rows = c.items.filter((r) => r.groupKey === view.drill && (!g || r.unit === g.unit)).sort((a, b) => b.cur - a.cur);
        option = barsOption(rows, col, { prevLabel, curLabel, keyField: "itemKey" });
      } else if (kind === "trend" && c.trend) option = trendOption(c, col);
      else if (kind === "share") option = shareOption(c, col);
      else if (kind === "heat" && c.heat) option = heatOption(c, col);
      if (!option) { node.textContent = "لا بيانات للرسم."; continue; }
      const chart = echarts.init(node, null, { renderer: "canvas" });
      chart.setOption(option);
      if (kind === "groups") chart.on("click", (p) => { if (p.data && p.data.key) drill(p.data.key); });
      charts.set(kind, chart);
      resizeObserver?.observe(node);
    }
  }

  // ------------------------------------------------------------------ الأحداث (مستمعات مفوَّضة مرة واحدة)
  function drill(groupKey) {
    view.drill = groupKey;
    view.tableSort = { key: "cur", dir: "desc" };
    render();
    document.querySelector(".sa-chart-panel")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }

  function readFilters(form) {
    form.querySelectorAll("[data-sa-filter]").forEach((input) => {
      const k = input.dataset.saFilter;
      view[k] = ["year", "month"].includes(k) ? Number(input.value) : input.value;
    });
  }

  function exportExcel() {
    const c = data.lastComputed;
    if (!c || !window.XLSX) return;
    const level = view.drill ? "item" : view.level;
    let rows = level === "group" ? c.groups : c.items.filter((r) => !view.drill || r.groupKey === view.drill);
    rows = SA().sortRows(SA().search(rows, view.search), view.tableSort.key, view.tableSort.dir);
    const sheet = window.XLSX.utils.aoa_to_sheet(SA().exportTable(rows, { level }));
    const book = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(book, sheet, level === "group" ? "groups" : "items");
    window.XLSX.writeFile(book, `ozk-sales-analytics-${data.p.current.from}-${data.p.current.to}.xlsx`);
  }

  function onClick(event) {
    if (state?.route !== ROUTE || !allowed()) return;
    const t = event.target.closest?.("[data-sa-action],[data-sa-drill],[data-sa-sort],[data-sa-sort-by],[data-sa-level],[data-sa-chart-unit]");
    if (!t) return;
    if (t.dataset.saAction === "refresh") load({ withMeta: true });
    else if (t.dataset.saAction === "back") { view.drill = null; render(); }
    else if (t.dataset.saAction === "export") exportExcel();
    else if (t.dataset.saDrill) drill(t.dataset.saDrill);
    else if (t.dataset.saSort) {
      const k = t.dataset.saSort;
      view.tableSort = { key: k, dir: view.tableSort.key === k && view.tableSort.dir === "desc" ? "asc" : "desc" };
      render();
    } else if (t.dataset.saSortBy) { view.sortBy = t.dataset.saSortBy; render(); }
    else if (t.dataset.saLevel) { view.level = t.dataset.saLevel; render(); }
    else if (t.dataset.saChartUnit) { view.chartUnit = t.dataset.saChartUnit; render(); }
  }
  function onKey(event) {
    if (state?.route !== ROUTE || event.key !== "Enter") return;
    const row = event.target.closest?.("[data-sa-drill]");
    if (row) drill(row.dataset.saDrill);
  }
  function onSubmit(event) {
    if (state?.route !== ROUTE || !allowed()) return;
    const form = event.target.closest?.("[data-sa-form='filters']");
    if (!form) return;
    event.preventDefault();
    readFilters(form);
    if (view.mode === "range" && (!view.from || !view.to || view.to < view.from)) { data.error = "اختر بداية ونهاية صحيحتين للمدة."; render(); return; }
    view.drill = null;
    load();
  }
  let searchTimer = null;
  function onInput(event) {
    if (state?.route !== ROUTE) return;
    const input = event.target.closest?.("[data-sa-search]");
    if (!input) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      view.search = input.value;
      render();
      const again = document.querySelector("[data-sa-search]");
      if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
    }, 250);
  }

  // أزرار الغلاف (shell) التي يربطها render() الأصلي في src/app.js؛ هذه الصفحة تستبدل #app فتربطها بنفسها، وأهمها
  // تسجيل الخروج (logout() يمسح الجلسة، ثم syncData هنا يمسح نتائج التحليل).
  function bindShell() {
    const fn = (name) => (typeof globalThis[name] === "function" ? globalThis[name] : null);
    app.querySelectorAll("[data-route]").forEach((button) => button.addEventListener("click", (event) => { event.preventDefault(); setRoute(button.dataset.route); }));
    app.querySelector("[data-action='toggle-theme']")?.addEventListener("click", () => { state.darkMode = !state.darkMode; applyTheme(); render(); });
    app.querySelector("[data-action='retry-startup']")?.addEventListener("click", () => { window.location.reload(); });
    const on = (selector, name) => { const handler = fn(name); if (handler) app.querySelector(selector)?.addEventListener("click", () => handler()); };
    on("[data-action='logout']", "logout");
    on("[data-action='install']", "installApp");
    on("[data-action='enable-notif']", "requestNotifPermission");
    on("[data-action='snooze-notif']", "snoozeNotifPrompt");
    on("[data-action='reenable-push']", "reenableOwnerPush");
    app.querySelector("[data-form='global-search']")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const q = String(event.currentTarget.elements.q?.value || "").trim();
      state.globalSearch = q;
      if (q) setRoute("search");
    });
  }

  function addNav() {
    if (!allowed()) { document.querySelectorAll(`[data-route="${ROUTE}"]`).forEach((node) => node.remove()); return; }
    if (document.querySelector(`[data-route="${ROUTE}"]`)) return;
    const nav = document.querySelector("aside .sidebar nav, aside nav, .sidebar nav");
    if (!nav) return;
    const template = nav.querySelector("[data-route]");
    const button = document.createElement(template?.tagName === "A" ? "a" : "button");
    button.className = (template?.className || "nav-link").replace(/\bactive\b/, "").trim();
    if (state.route === ROUTE) button.classList.add("active");
    button.textContent = "📊 تحليل المبيعات";
    button.title = "كميات المبيعات حسب المجموعة والصنف والنمو والمخزون";
    button.dataset.route = ROUTE;
    if (button.tagName === "A") button.href = `?route=${ROUTE}`;
    button.addEventListener("click", (event) => { event.preventDefault(); setRoute(ROUTE); });
    const control = nav.querySelector('[data-route="control"]');
    nav.insertBefore(button, control ? control.nextSibling : nav.firstChild);
  }

  // الخروج أو تبديل الحساب: لا تبقى أي نتيجة تحليلية في الذاكرة.
  function clearAll() {
    seq += 1; // يُبطل أي استجابة في الطريق
    disposeCharts();
    data = emptyData();
    view = initialView();
  }
  function syncData() {
    const id = state?.session ? sessionId() : "";
    if (id !== owner) { clearAll(); owner = id; }
    if (!id) return;
    if (state.route === ROUTE && allowed() && !data.meta && !data.loading && !data.error) queueMicrotask(() => load({ withMeta: true }));
  }

  try {
    allowedRoutes.add(ROUTE);
    if (new URLSearchParams(window.location.search).get("route") === ROUTE && window.ozkCanAccessRoute?.(ROUTE)) state.route = ROUTE;
    app.addEventListener("click", onClick);
    app.addEventListener("keydown", onKey);
    app.addEventListener("submit", onSubmit);
    app.addEventListener("input", onInput);

    const baseRender = render;
    render = function salesAnalyticsAwareRender() {
      if (state.route === ROUTE && allowed()) {
        syncData();
        app.innerHTML = page();
        bindShell();
        addNav();
        queueMicrotask(mountCharts);
        return;
      }
      disposeCharts();
      baseRender();
      addNav();
      syncData();
    };

    window.ozkSalesAnalyticsView = Object.freeze({ ROUTE, refresh: () => load({ withMeta: true }), _state: () => ({ view: { ...view }, loading: data.loading, hasData: Boolean(data.meta), charts: charts.size }) });
    render();
  } catch (error) {
    console.error("[OZK Sales Analytics Init]", error);
  }
})();
