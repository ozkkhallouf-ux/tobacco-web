// ============================================================================
// واجهة «ذكاء الزبائن» — عرض فقط فوق مخرج src/customer-intelligence.js.
//
// لا حساب تجاري هنا إطلاقاً: كل رقم يظهر على الشاشة يأتي جاهزاً من طبقة الحساب
// الـdeterministic. هذه الطبقة تجلب وتعرض وترتّب وتبحث فقط، فلا يوجد مصدر ثانٍ
// للحقيقة يتباعد عن الأول.
//
// الوصول: مسار المالك فقط (`OWNER_ONLY_ROUTES` في src/app.js). بيانات الأرصدة
// وحدود الائتمان ومبيعات الزبائن محمية عند القاعدة بـ`is_staff()` وبسياسة
// `deny_inventory_counter_access`، والبوابة هنا تضيّق لا توسّع.
// ============================================================================
(function () {
  "use strict";

  const ROUTE = "customerIntel";
  const REFRESH_MS = 120000;

  let intel = null;
  let loading = false;
  let lastError = null;
  // تاريخ الحد اختياري: فشل قراءته (مثلاً قبل تطبيق الـmigration) لا يُسقط الشاشة،
  // فيعمل المحرك بسلوك STEP 1 ويُعرض السبب.
  let historyError = null;
  let lastUpdatedAt = null;
  let refreshTimer = null;
  // حفظ الحد المعتمد يدوياً (المالك): رسالة آخر محاولة لكل زبون.
  let approvedSave = { customerId: null, busy: false, message: "", tone: "" };

  const view = {
    search: "",
    segment: "all",
    sortKey: "netSales30d",
    sortDir: "desc",
    selectedId: null,
    includeSuppliers: false,
    columnsOpen: false,
    // اختيار الزبون من الجدول ينقل الشاشة إلى تفاصيله بعد الرسم.
    revealDetail: false,
    revealSmart: false,
    // نافذة «لماذا لا يوجد حد؟» لزبون واحد (طلب المالك 2026-12-20).
    explainId: null,
    explainColumn: null
  };

  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const money = (value, currency = "USD") => (isNumber(value) ? `${value.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${currency}` : "—");
  // الكمية بوحدة مفهومة: الكرتونة أولاً إن عُرف معاملها، والكروز بين قوسين.
  // المحرك يقدّم الرقمين (netQty بالوحدة الأولى، netQtyUnit2 بالثانية) — هنا تنسيق فقط.
  const itemQuantity = (item) => {
    const format = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });
    const unit1 = item.unit1 ? ` ${escape(item.unit1)}` : "";
    if (isNumber(item.netQtyUnit2) && item.unit2) {
      return `<bdi>${format(item.netQtyUnit2)} ${escape(item.unit2)}</bdi> <span class="muted">(<bdi>${format(item.netQty)}${unit1}</bdi>)</span>`;
    }
    return `<bdi>${format(item.netQty)}${unit1}</bdi>`;
  };
  const percent = (value) => (isNumber(value) ? `${value > 0 ? "+" : ""}${value.toFixed(1)}%` : "—");
  const count = (value) => (isNumber(value) ? value.toLocaleString("en-US") : "—");
  const day = (value) => (value ? escape(value) : "—");

  const SEGMENT_LABELS = {
    vip: "زبون رئيسي (VIP)",
    regular: "منتظم",
    declining: "متراجع",
    inactive: "متوقف",
    new: "جديد",
    reactivated: "عاد للنشاط",
    at_risk_debt: "خطر مديونية",
    dormant: "بلا شراء هذه الفترة",
    insufficient_data: "بيانات غير كافية"
  };

  const FLAG_LABELS = {
    vip: "VIP",
    vip_ranking_unreliable: "عيّنة صغيرة لترتيب VIP",
    declining: "تراجع",
    growing: "نمو",
    inactive: "متوقف",
    at_risk_churn: "تأخّر عن نمطه",
    reactivated: "عاد للنشاط",
    new: "جديد",
    possibly_new: "ربما جديد",
    no_purchases_in_window: "بلا فواتير بالنافذة",
    insufficient_history: "تاريخ غير كافٍ",
    cadence_unknown: "نمط الشراء غير محسوب",
    returns_exceed_sales: "مرتجعاته تفوق مبيعاته",
    over_credit_limit: "تجاوز حد الائتمان",
    near_credit_limit: "قريب من حد الائتمان",
    credit_limit_unknown: "بلا حد ائتمان محدد",
    credit_balance_unknown: "الرصيد غير متاح",
    credit_delinquent: "متعثّر: الائتمان موقوف",
    credit_inactive: "غير نشط: بلا حد",
    credit_low_data: "بيانات غير كافية",
    credit_smoothed: "حد منعَّم أسبوعياً",
    key_customer: "زبون مهم",
    key_customer_absent: "زبون مهم غائب",
    credit_not_customer: "ليس زبون مبيعات: بلا حد",
    credit_needs_review: "حد الائتمان غير متاح: يحتاج مراجعة",
    credit_insufficient_data: "الحد يحتاج مراجعة: بيانات غير كافية",
    credit_mixed_role: "دور مختلط (زبون ومورد)",
    old_debt_collection: "تحصيل دين قديم",
    ambiguous_identity: "اسم ملتبس بين معرّفين",
    mixed_currency: "فواتير بأكثر من عملة",
    stale_data: "مصدر غير حديث",
    supplier_account: "حساب مورد"
  };

  const FLAG_TONE = {
    over_credit_limit: "danger",
    inactive: "danger",
    returns_exceed_sales: "danger",
    ambiguous_identity: "danger",
    mixed_currency: "danger",
    declining: "warn",
    near_credit_limit: "warn",
    at_risk_churn: "warn",
    stale_data: "warn",
    insufficient_history: "warn",
    cadence_unknown: "warn",
    credit_limit_unknown: "warn",
    credit_balance_unknown: "warn",
    credit_delinquent: "danger",
    credit_low_data: "warn",
    credit_needs_review: "warn",
    credit_insufficient_data: "warn",
    credit_mixed_role: "warn",
    old_debt_collection: "warn",
    vip: "good",
    growing: "good",
    reactivated: "good",
    new: "good"
  };

  const FILTERS = [
    { id: "all", label: "الكل" },
    { id: "vip", label: "VIP" },
    { id: "declining", label: "متراجعون" },
    { id: "inactive", label: "متوقفون" },
    { id: "reactivated", label: "عادوا للنشاط" },
    { id: "new", label: "جدد" },
    { id: "credit", label: "خطر ائتمان" },
    { id: "attention", label: "يحتاج متابعة" },
    { id: "insufficient", label: "بيانات غير كافية" }
  ];

  // أعمدة الجدول. الثمانية الأولى (default) هي العرض الافتراضي بترتيب المالك (2026-10-25)،
  // والبقية اختيارية يظهرها من «تخصيص الأعمدة». كل خلية تُرسم بدالتها، والعنوان المختصر
  // يحمل الوصف الكامل في title. الاسم لا يُخفى: هو مدخل التفاصيل.
  const COLUMNS = [
    { key: "customerName", label: "الزبون", title: "اسم الزبون — اضغطه لفتح التفاصيل", type: "text", default: true, locked: true, cell: (row) => nameCell(row) },
    { key: "netSales30d", label: "مبيعات 30 يوماً", title: "صافي مبيعات آخر 30 يوماً", type: "number", default: true, currency: (row) => row.currency, cell: (row) => amountCell(row.netSales30d, row.currency) },
    { key: "trendPercent", label: "التغير %", title: "آخر 30 يوماً مقارنة بالثلاثين السابقة", type: "number", default: true, cell: (row) => trendCell(row) },
    { key: "currentBalance", label: "الرصيد", title: "الرصيد الحالي بذمة الزبون", type: "number", default: true, currency: (row) => creditCurrencyOf(row), cell: (row) => amountCell(row.balanceDisplay ?? row.currentBalance, creditCurrencyOf(row)) },
    { key: "creditLimitDisplay", label: "الحد المقترح", title: "الحد الائتماني المقترح (محرك v6)", type: "number", default: true, currency: (row) => row.creditCurrency || BASE, cell: (row) => proposedCell(row) },
    { key: "smartLimit", label: "الحد الذكي", title: "الحد الذكي: من القدرة الفعلية على السداد، يتحدّث يومياً — اضغطه لتفاصيل الاحتساب (بالدولار)", type: "number", default: true, currency: () => BASE, cell: (row) => smartCell(row) },
    { key: "availableCredit", label: "المتاح", title: "المتاح قبل الوصول إلى الحد الفعّال", type: "number", default: true, currency: (row) => creditCurrencyOf(row), cell: (row) => amountCell(row.availableCredit, creditCurrencyOf(row)) },
    { key: "creditUsagePercent", label: "الاستخدام", title: "نسبة الرصيد من الحد الفعّال", type: "number", default: true, cell: (row) => usageCell(row) },
    { key: "overLimitAmount", label: "التجاوز", title: "المبلغ الزائد عن الحد الفعّال", type: "number", default: true, currency: (row) => creditCurrencyOf(row), cell: (row) => overCell(row) },
    { key: "approvedLimit", label: "الحد المعتمد", title: "الحد المعتمد يدوياً (بالدولار)", type: "number", cell: (row) => amountCell(approvedLimitOf(row), BASE) },
    { key: "primarySegment", label: "التصنيف", type: "text", cell: (row) => `<td><span class="ci-segment ${escape(row.primarySegment)}">${escape(SEGMENT_LABELS[row.primarySegment] || row.primarySegment)}</span></td>` },
    { key: "netSalesPrevious30d", label: "الفترة السابقة", title: "صافي مبيعات الثلاثين يوماً السابقة", type: "number", currency: (row) => row.currency, cell: (row) => amountCell(row.netSalesPrevious30d, row.currency) },
    { key: "lastPurchaseAt", label: "آخر شراء", type: "text", cell: (row) => `<td dir="ltr">${day(row.lastPurchaseAt)}</td>` },
    { key: "daysSinceLastPurchase", label: "أيام منذ آخر شراء", type: "number", cell: (row) => `<td dir="ltr">${count(row.daysSinceLastPurchase)}</td>` },
    { key: "riskScore", label: "الخطر", title: "درجة الخطر واتجاهها", type: "number", cell: (row) => `<td dir="ltr">${count(row.riskScore)} ${riskTrendBadge(row)}</td>` },
    { key: "flags", label: "التنبيهات", type: "none", cell: (row) => `<td class="ci-flags">${flagChips(row.flags, 3)}</td>` }
  ];
  const DEFAULT_COLUMNS = COLUMNS.filter((column) => column.default).map((column) => column.key);

  // --------------------------------------------------------------------------
  // تفضيل الأعمدة لكل مستخدم على هذا الجهاز: قائمة مفاتيح أعمدة فقط، بلا أي رقم أو
  // اسم زبون، فلا تتسرّب بيانات مالية عبر التخزين المحلي. التخزين قد يكون محجوباً
  // (تصفّح خاص) فيبقى العرض الافتراضي.
  // --------------------------------------------------------------------------
  const COLUMNS_STORAGE_PREFIX = "ozk_customer_intel_columns:v1";
  let columnPrefs = { userId: undefined, keys: DEFAULT_COLUMNS };

  const columnsStorageKey = (userId) => `${COLUMNS_STORAGE_PREFIX}:${userId || "anon"}`;

  function sanitizeColumnKeys(keys) {
    if (!Array.isArray(keys)) return DEFAULT_COLUMNS;
    const wanted = new Set(keys.filter((key) => typeof key === "string"));
    const chosen = COLUMNS.filter((column) => column.locked || wanted.has(column.key)).map((column) => column.key);
    return chosen.length > 1 ? chosen : DEFAULT_COLUMNS;
  }

  // التخزين قد يكون محجوباً (تصفّح خاص) أو تالفاً؛ عندها يبقى العرض الافتراضي.
  function readStoredColumns(userId) {
    try {
      return JSON.parse(localStorage.getItem(columnsStorageKey(userId)) || "null")?.columns;
    } catch {
      return null;
    }
  }

  function visibleColumnKeys() {
    const userId = state?.session?.id;
    if (columnPrefs.userId !== userId) {
      columnPrefs = { userId, keys: sanitizeColumnKeys(readStoredColumns(userId)) };
    }
    return columnPrefs.keys;
  }

  function saveColumnKeys(keys) {
    const userId = state?.session?.id;
    const clean = sanitizeColumnKeys(keys);
    columnPrefs = { userId, keys: clean };
    try {
      if (clean.join() === DEFAULT_COLUMNS.join()) localStorage.removeItem(columnsStorageKey(userId));
      else localStorage.setItem(columnsStorageKey(userId), JSON.stringify({ columns: clean }));
    } catch {
      // التخزين محجوب: يبقى الاختيار لهذه الجلسة فقط.
    }
  }

  const visibleColumns = () => {
    const keys = new Set(visibleColumnKeys());
    return COLUMNS.filter((column) => keys.has(column.key));
  };

  // --------------------------------------------------------------------------
  // جلب البيانات — نفس دوال الوصول القائمة، بلا استعلام جديد ولا مفتاح خدمة.
  // --------------------------------------------------------------------------
  async function loadIntel() {
    if (loading || !state?.session || !window.ozkCanAccessRoute?.(ROUTE)) return;
    loading = true;
    lastError = null;
    render();
    try {
      const data = window.tobaccoData || {};
      const engine = window.ozkCustomerIntelligence;
      if (!engine) throw new Error("طبقة ذكاء الزبائن غير محمّلة.");

      // نافذة جلب أوسع قليلاً من lookbackDays؛ المحرك يقصّها بدقة على يوم المرجع.
      const sinceDate = new Date(Date.now() - (engine.CONFIG.creditHistory.lookbackDays + 2) * 86400000).toISOString().slice(0, 10);
      historyError = null;
      const [invoicesReport, balanceReports, movementsReport, creditLimits, historyRows] = await Promise.all([
        data.getCustomerInvoicesReport ? data.getCustomerInvoicesReport() : null,
        data.listCustomerBalanceReports ? data.listCustomerBalanceReports() : [],
        data.getCustomerMovementsReport ? data.getCustomerMovementsReport() : null,
        data.listCustomerCreditLimits ? data.listCustomerCreditLimits() : [],
        data.listCustomerCreditHistory
          ? data.listCustomerCreditHistory({ sinceDate }).catch((error) => {
            historyError = String(error?.message || error || "تعذّر قراءة تاريخ الحد.");
            return undefined;
          })
          : undefined
      ]);

      intel = engine.build({
        invoicesReport,
        balancesReport: Array.isArray(balanceReports) ? balanceReports[0] : balanceReports,
        movementsReport,
        creditLimits,
        creditHistory: historyRows
      });
      lastUpdatedAt = new Date();
    } catch (error) {
      lastError = String(error?.message || error || "تعذّر تحميل ذكاء الزبائن.");
      console.error("[OZK Customer Intelligence]", error);
    } finally {
      loading = false;
      if (state?.route === ROUTE) render();
    }
  }

  // --------------------------------------------------------------------------
  // ترشيح وترتيب (عرض فقط)
  // --------------------------------------------------------------------------
  // رصيد مدين بلا حد موثوق: يُراجَع ضمن خطر الائتمان (لا يختفي التنبيه لأن الرقم غير موثوق).
  const insufficientWithBalance = (row) => row.flags.includes("credit_insufficient_data") && isNumber(row.currentBalance) && row.currentBalance > 0;
  const CREDIT_ATTENTION_FLAGS = ["over_credit_limit", "near_credit_limit", "credit_delinquent"];
  const creditAttention = (row) => CREDIT_ATTENTION_FLAGS.some((flag) => row.flags.includes(flag)) || insufficientWithBalance(row);

  function matchesFilter(row) {
    const has = (flag) => row.flags.includes(flag);
    switch (view.segment) {
      case "vip": return has("vip");
      case "declining": return has("declining");
      case "inactive": return has("inactive");
      case "reactivated": return has("reactivated");
      case "new": return has("new") || has("possibly_new");
      case "credit": return creditAttention(row);
      case "attention": return creditAttention(row) || has("declining") || has("inactive") || has("at_risk_churn");
      case "insufficient": return row.primarySegment === "insufficient_data";
      default: return true;
    }
  }

  function sortValue(row, key) {
    if (key === "trendPercent") return row.purchaseTrend?.percent;
    if (key === "approvedLimit") return approvedLimitOf(row);
    if (key === "currentBalance") return row.balanceDisplay ?? row.currentBalance;
    if (key === "smartLimit") return smartLimitOf(row);
    return row[key];
  }

  // المحرك لا يحوّل المبالغ بين العملات (يرتّب كل عملة في فوجها)، فالترتيب بعمود مبالغ
  // يجمع صفوف كل عملة معاً — الدولار أولاً — ولا يضع 48 مليون ليرة فوق 77 ألف دولار.
  const currencyRank = (code) => (code === BASE ? "" : String(code || "~"));
  const sortCurrency = (column, row) => (column.currency ? currencyRank(column.currency(row)) : "");

  function visibleRows() {
    if (!intel) return [];
    const needle = window.ozkCustomerIntelligence.normalizeName(view.search);
    const column = COLUMNS.find((entry) => entry.key === view.sortKey) || COLUMNS[0];
    const direction = view.sortDir === "asc" ? 1 : -1;

    return intel.customers
      .filter((row) => view.includeSuppliers || !row.isSupplier)
      .filter((row) => !needle || row.customerKey.includes(needle))
      .filter(matchesFilter)
      .slice()
      .sort((a, b) => {
        const byCurrency = sortCurrency(column, a).localeCompare(sortCurrency(column, b));
        if (byCurrency) return byCurrency;
        const left = sortValue(a, view.sortKey);
        const right = sortValue(b, view.sortKey);
        if (column.type === "number") {
          // القيم غير المتاحة (null) تبقى في الأسفل مهما كان اتجاه الترتيب،
          // فلا تتصدّر شاشةَ قرارٍ صفوفٌ لا رقم لها أصلاً.
          const leftMissing = !isNumber(left);
          const rightMissing = !isNumber(right);
          if (leftMissing && rightMissing) return String(a.customerId).localeCompare(String(b.customerId));
          if (leftMissing) return 1;
          if (rightMissing) return -1;
          return (left - right) * direction || String(a.customerId).localeCompare(String(b.customerId));
        }
        return String(left ?? "").localeCompare(String(right ?? ""), "ar") * direction
          || String(a.customerId).localeCompare(String(b.customerId));
      });
  }

  // --------------------------------------------------------------------------
  // أجزاء العرض
  // --------------------------------------------------------------------------
  function flagChips(flags, limit = 0) {
    // «يحتاج مراجعة: بيانات غير كافية» يغني عن وسم البيانات القليلة نفسه.
    const shown = flags.includes("credit_insufficient_data") ? flags.filter((flag) => flag !== "credit_low_data") : flags;
    const list = limit > 0 ? shown.slice(0, limit) : shown;
    const extra = limit > 0 && shown.length > limit ? `<span class="ci-chip">+${shown.length - limit}</span>` : "";
    return list
      .map((flag) => `<span class="ci-chip ${escape(FLAG_TONE[flag] || "")}">${escape(FLAG_LABELS[flag] || flag)}</span>`)
      .join("") + extra;
  }

  function freshnessLine() {
    const sources = intel?.sourcesFreshness || {};
    const label = { invoices: "الفواتير", balances: "الأرصدة", movements: "الحركات" };
    const parts = Object.entries(sources).map(([name, entry]) => {
      const age = entry.ageMinutes === null ? "غير معروف" : `${entry.ageMinutes} دقيقة`;
      const tone = entry.state === "fresh" ? "good" : "warn";
      return `<span class="ci-chip ${tone}">${escape(label[name] || name)}: ${escape(age)}</span>`;
    });
    return parts.join("");
  }

  function summaryCards() {
    const s = intel.summary;
    const cards = [
      { label: "زبائن نشطون (30 يوم)", value: count(s.activeCustomers), hint: `من أصل ${count(s.totalCustomers)} زبون` },
      { label: "VIP", value: count(s.vipCount), hint: intel.dataAvailability.vipRankingReliable ? `أعلى ${Math.round(intel.config.vipTopShare * 100)}% نسبياً` : "العيّنة أصغر من أن ترتَّب" },
      { label: "متراجعون", value: count(s.decliningCount), hint: `انخفاض ${Math.abs(intel.config.declineTrendPercent)}% أو أكثر` },
      { label: "متوقفون", value: count(s.inactiveCount), hint: "تجاوزوا ضعف نمطهم المعتاد" },
      { label: "عادوا للنشاط", value: count(s.reactivatedCount), hint: "اشتروا بعد انقطاع طويل" },
      { label: "خطر ائتمان", value: count(s.overCreditLimitCount + s.nearCreditLimitCount + (s.delinquentCreditCount || 0)), hint: `${count(s.overCreditLimitCount)} متجاوز · ${count(s.nearCreditLimitCount)} قريب · ${count(s.delinquentCreditCount || 0)} متعثّر` }
    ];
    return cards.map((card) => `<article class="ci-card"><small>${escape(card.label)}</small><strong>${card.value}</strong><span>${escape(card.hint)}</span></article>`).join("");
  }

  function tableHead(columns) {
    return columns.map((column) => {
      const title = column.title ? ` title="${escape(column.title)}"` : "";
      if (column.type === "none") return `<th${title}>${escape(column.label)}</th>`;
      const active = view.sortKey === column.key;
      const arrow = active ? (view.sortDir === "asc" ? "▲" : "▼") : "";
      const sorted = active ? ` aria-sort="${view.sortDir === "asc" ? "ascending" : "descending"}"` : "";
      return `<th class="ci-col-${escape(column.key)}"${sorted}><button type="button" class="ci-sort ${active ? "active" : ""}" data-ci-sort="${escape(column.key)}"${title}>${escape(column.label)}${arrow ? ` <span aria-hidden="true">${arrow}</span>` : ""}</button></th>`;
    }).join("");
  }

  function columnsPicker() {
    const shown = new Set(visibleColumnKeys());
    const isDefault = visibleColumnKeys().join() === DEFAULT_COLUMNS.join();
    const boxes = COLUMNS.filter((column) => !column.locked).map((column) => `<label class="ci-column-option"><input type="checkbox" data-ci-column="${escape(column.key)}" ${shown.has(column.key) ? "checked" : ""}> ${escape(column.label)}${column.default ? "" : ` <span class="muted">(اختياري)</span>`}</label>`).join("");
    return `<details class="ci-columns" data-ci-columns ${view.columnsOpen ? "open" : ""}>
        <summary>تخصيص الأعمدة${isDefault ? "" : ` <span class="ci-basis">مخصّص</span>`}</summary>
        <div class="ci-column-list">${boxes}</div>
        <button type="button" class="button secondary" data-ci-columns-reset ${isDefault ? "disabled" : ""}>استعادة العرض الافتراضي</button>
      </details>`;
  }

  // اتجاه الخطر كما حسبه المحرك من آخر 7 لقطات — عرض فقط.
  const RISK_TREND = {
    up: { arrow: "↑", tone: "bad", label: "الخطر صاعد" },
    down: { arrow: "↓", tone: "good", label: "الخطر نازل" },
    flat: { arrow: "→", tone: "", label: "الخطر ثابت" }
  };
  function riskTrendBadge(row) {
    const trend = RISK_TREND[row.creditHistory?.riskTrend?.direction];
    if (!trend) return "";
    const delta = row.creditHistory.riskTrend.delta;
    return `<span class="ci-trend ${trend.tone}" title="${escape(`${trend.label}: ${delta > 0 ? "+" : ""}${delta} درجة على ${row.creditHistory.riskTrend.points} لقطات`)}">${trend.arrow}</span>`;
  }

  // --------------------------------------------------------------------------
  // خلايا الجدول المضغوط. المبالغ بلا رمز عملة حين تكون بالدولار (ملاحظة واحدة فوق
  // الجدول تقول ذلك)، ويظهر الرمز بجانب الرقم فقط حين تختلف العملة — فلا يُخلط
  // مبلغ بالليرة بمبلغ بالدولار. الحالة غير الرقمية بنص قصير، والنص الكامل في title.
  // --------------------------------------------------------------------------
  const creditCurrencyOf = (row) => row.balanceCurrency || row.creditCurrency || BASE;
  // كسر صغير سالب يُقرَّب إلى «‎-0» في Intl؛ الصفر يُعرض صفراً.
  const plainNumber = (value) => (Math.round(value) || 0).toLocaleString("en-US");
  const amountText = (value, currency) => (isNumber(value)
    ? `<bdi dir="ltr">${plainNumber(value)}</bdi>${currency && currency !== BASE ? ` <small class="ci-ccy">${escape(currency)}</small>` : ""}`
    : `<span class="muted">—</span>`);
  const amountCell = (value, currency, className = "") => `<td class="ci-num ${className}">${amountText(value, currency)}</td>`;
  const statusCell = (short, full, className = "") => `<td class="ci-status ${className}" title="${escape(full || short)}">${escape(short)}</td>`;
  // الحد المعتمد بالدولار كما يحفظه المالك (والصفر منه قرار صريح)، أو null.
  const approvedLimitOf = (row) => {
    const limit = row.approvedCredit?.limit;
    return isNumber(limit) && limit >= 0 ? limit : null;
  };

  // نص قصير لحالات الائتمان بلا رقم داخل الجدول؛ النص الكامل في CREDIT_STATUS_TEXT.
  const SHORT_STATUS_TEXT = {
    unknown_limit: "بلا حد",
    unknown_balance: "رصيد غير متاح",
    delinquent: "موقوف",
    inactive_no_limit: "غير نشط",
    prepaid: "رصيد دائن",
    not_customer: "ليس زبوناً",
    stale_balance: "غير متاح",
    awaiting_typed_source: "غير متاح",
    stale_invoices: "غير متاح",
    accounting_day_mismatch: "غير متاح",
    missing_rate: "غير متاح",
    needs_review: "يحتاج مراجعة",
    insufficient_data: "يحتاج مراجعة",
    old_debt_collection: "تحصيل دين"
  };

  const TREND_STATE_TEXT = { new_activity: "نشاط جديد", no_activity: "لا حركة", insufficient_data: "غير كافٍ", no_positive_baseline: "بلا أساس" };

  function nameCell(row) {
    const selected = view.selectedId === row.customerId;
    return `<td class="ci-name"><button type="button" class="ci-name-link" data-ci-open="${escape(row.customerId)}" aria-expanded="${selected}" title="عرض تفاصيل ${escape(row.customerName)}">${escape(row.customerName)}</button></td>`;
  }

  function trendCell(row) {
    const trend = row.purchaseTrend?.percent;
    if (!isNumber(trend)) return `<td class="ci-num muted">${escape(TREND_STATE_TEXT[row.purchaseTrend?.state] || "—")}</td>`;
    const tone = trend < 0 ? "bad" : trend > 0 ? "good" : "";
    return `<td class="ci-num ${tone}"><bdi dir="ltr">${escape(percent(trend))}</bdi></td>`;
  }

  // خانة بلا رقم ولها تفسير من المحرك: زرّ يفتح نافذة السبب والإجراء (لا عبارة عامة بلا تفسير).
  const explainCell = (row, column, short, full) => `<td class="ci-status muted"><button type="button" class="ci-smart-link ci-explain-link" data-ci-explain="${escape(row.customerId)}" data-ci-explain-column="${column}" title="${escape(`${full || short} — اضغط لمعرفة السبب والإجراء`)}">${escape(short)}</button></td>`;

  function proposedCell(row) {
    if (isNumber(row.creditLimitDisplay)) return amountCell(row.creditLimitDisplay, row.creditCurrency || BASE);
    const full = PROPOSED_STATUS_TEXT[row.creditStatus] || CREDIT_STATUS_TEXT[row.creditStatus] || "غير متاح";
    const short = SHORT_STATUS_TEXT[row.creditStatus] || full;
    return row.creditReview?.proposed ? explainCell(row, "proposed", short, full) : statusCell(short, full, "muted");
  }

  // الحد الذكي بالدولار: رقم المحرك المقرَّب كما هو (صفر للمتعثّر وغير النشط)، أو null بلا رقم.
  const smartLimitOf = (row) => (isNumber(row.smartCredit?.limit) ? row.smartCredit.limit : null);
  const SMART_SHORT_TEXT = {
    prepaid: "دفع مسبق",
    insufficient: "غير كافٍ",
    not_customer: "ليس زبوناً",
    needs_review: "يحتاج مراجعة",
    unavailable: "غير متاح"
  };
  const SMART_DIRECTION = { up: { mark: "▲", tone: "good", label: "ارتفع" }, down: { mark: "▼", tone: "bad", label: "انخفض" } };

  // الخلية زرّ يفتح التفاصيل على قسم الحد الذكي (لوحة المفاتيح تصله بـTab).
  function smartCell(row) {
    const smart = row.smartCredit;
    const id = escape(row.customerId);
    if (!smart) return amountCell(null);
    const limit = smartLimitOf(row);
    if (limit === null && row.creditReview?.smart) {
      const short = SMART_SHORT_TEXT[smart.status] || smart.label || "غير متاح";
      return explainCell(row, "smart", short, `الحد الذكي: ${smart.label || short}`);
    }
    const direction = SMART_DIRECTION[smart.change?.direction];
    const arrow = direction ? ` <span class="ci-smart-dir ${direction.tone}" aria-label="${direction.label}">${direction.mark}</span>` : "";
    const title = `الحد الذكي: ${smart.label || ""} — اضغط لتفاصيل الاحتساب`;
    const content = limit !== null ? `${amountText(limit, BASE)}${arrow}` : escape(SMART_SHORT_TEXT[smart.status] || smart.label || "غير متاح");
    const tone = limit !== null ? (smart.status === "delinquent" ? "bad" : "") : "muted";
    return `<td class="ci-num ci-smart ${tone}"><button type="button" class="ci-smart-link" data-ci-smart="${id}" title="${escape(title)}">${content}</button></td>`;
  }

  // الاستخدام على الحد الفعّال: المعتمد يدوياً أولاً ثم المقترح الموثوق (قرار المالك 2026-10-25).
  // حد فعّال صفر لا يُقسَم عليه: وصف صريح، والتجاوز في عموده كامل الرصيد.
  function usageCell(row) {
    const basisTag = row.limitBasis === "approved" ? ` <span class="ci-basis" title="محسوب على الحد المعتمد يدوياً: ${escape(plainNumber(approvedLimitOf(row) ?? 0))} USD">معتمد</span>` : "";
    if (isNumber(row.creditUsagePercent)) {
      // اللون من التجاوز نفسه لا من الحالة: المتعثّر يبقى «متعثّراً» وقد يكون متجاوزاً أيضاً.
      const tone = isNumber(row.overLimitAmount) && row.overLimitAmount > 0 ? "bad" : row.creditStatus === "near_limit" ? "warn" : "";
      return `<td class="ci-num ${tone}"><bdi dir="ltr">${Math.round(row.creditUsagePercent)}%</bdi>${basisTag}</td>`;
    }
    if (row.effectiveLimit === 0) {
      const text = row.limitBasis === "approved" ? "بلا آجل" : "حد صفر";
      return `<td class="ci-status" title="الحد الفعّال صفر: لا تُحسب نسبة، وكل رصيد مدين تجاوز">${text}${basisTag}</td>`;
    }
    const full = CREDIT_STATUS_TEXT[row.creditStatus];
    return full ? statusCell(SHORT_STATUS_TEXT[row.creditStatus] || full, full, "muted") : amountCell(null);
  }

  function overCell(row) {
    const over = row.overLimitAmount;
    if (isNumber(over) && over > 0) return amountCell(over, creditCurrencyOf(row), "bad");
    return isNumber(over) ? `<td class="ci-num muted"><bdi dir="ltr">0</bdi></td>` : amountCell(null);
  }

  // عند الترتيب بعمود مبالغ: سطر فاصل قبل كل فوج عملة غير الدولار.
  function tableBody(rows, columns) {
    const currencyOf = COLUMNS.find((entry) => entry.key === view.sortKey)?.currency;
    let previous = null;
    return rows.map((row) => {
      const code = currencyOf ? currencyOf(row) || BASE : null;
      const divider = code && previous !== null && code !== previous
        ? `<tr class="ci-group"><td colspan="${columns.length}">حسابات بعملة ${escape(code)} — مرتبة وحدها، لا تُقارن أرقامها بالدولار</td></tr>` : "";
      previous = code;
      return divider + tableRow(row, columns);
    }).join("");
  }

  function tableRow(row, columns) {
    return `
      <tr class="ci-row ${view.selectedId === row.customerId ? "selected" : ""}" data-ci-customer="${escape(row.customerId)}">
        ${columns.map((column) => column.cell(row)).join("")}
      </tr>`;
  }

  const CREDIT_STATUS_TEXT = {
    unknown_limit: "بلا حد",
    unknown_balance: "رصيد غير متاح",
    delinquent: "موقوف (متعثّر)",
    inactive_no_limit: "غير نشط",
    prepaid: "رصيد دائن",
    not_customer: "ليس زبون مبيعات",
    stale_balance: "غير متاح: الرصيد غير حديث",
    awaiting_typed_source: "غير متاح: بانتظار مصدر حركات موسوم",
    stale_invoices: "غير متاح: الفواتير غير حديثة",
    accounting_day_mismatch: "غير متاح: يوم المحاسبة غير متطابق",
    missing_rate: "غير متاح: لا سعر صرف لعملة الحساب",
    needs_review: "غير متاح: يحتاج مراجعة",
    insufficient_data: "يحتاج مراجعة",
    old_debt_collection: "تحصيل دين قديم"
  };
  // نص خانة «الحد المقترح» حين لا رقم.
  const PROPOSED_STATUS_TEXT = {
    insufficient_data: "يحتاج مراجعة",
    needs_review: "يحتاج مراجعة",
    not_customer: "ليس زبوناً تجارياً",
    prepaid: "لا تعرّض (دفع مسبق)",
    unknown_limit: "غير محدد"
  };
  const AUTO_STATUS_TEXT = {
    normal: "آلي",
    low_data: "يحتاج مراجعة: بيانات غير كافية",
    delinquent: "آلي: موقوف للتعثّر",
    inactive: "آلي: لا حد (غير نشط)",
    prepaid: "آلي: لا تعرّض (دفع مسبق)",
    non_customer: "لا حد: ليس زبون مبيعات",
    needs_review: "حد الائتمان غير متاح: الحساب يحتاج مراجعة نوع الحركة"
  };
  const CYCLE_BASIS_TEXT = {
    fifo_median: "وسيط أيام السداد الفعلية",
    payment_interval: "وسيط الفاصل بين الدفعات",
    portfolio_median: "وسيط المحفظة (بيانات قليلة)"
  };

  // --------------------------------------------------------------------------
  // نافذة التفسير (طلب المالك 2026-12-20): السبب الحقيقي، الناقص/المتعارض، أثر المشتريات والدفعات والمرتجعات،
  // الإجراء المطلوب، وهل يُحتسب الحد تلقائياً — كلها من row.creditReview كما بناه المحرك، بلا إعادة حساب.
  // --------------------------------------------------------------------------
  function sourceLine() {
    const label = intel?.dataProvider?.label;
    return label ? `تحليل قراءة-فقط فوق بيانات ${label}.` : "تحليل قراءة-فقط فوق بيانات المحاسبة المزامَنة.";
  }

  const ROLE_TEXT = {
    customer: "زبون مبيعات",
    dual: "حساب مزدوج النشاط (زبون نشتري منه أحياناً)",
    supplier_dominant: "مورد فعلي بالأساس",
    mixed_listed: "حساب مختلط مدرج يدوياً للمراجعة",
    not_customer: "ليس زبون مبيعات آجلة",
    unknown: "لا دفتر حساب"
  };
  const AUTO_TEXT = {
    after_data: "نعم، تلقائياً حين تكتمل البيانات — لا يحتاج إجراءً.",
    after_fix: "نعم، تلقائياً بعد معالجة السبب المذكور.",
    no: "لا: يحتاج قرار المالك (حد يدوي أو تصنيف الحساب)."
  };
  const ACTIVITY_ROWS = [
    ["sales", "المبيعات (فواتير البيع)"],
    ["returns", "مرتجعات المبيعات"],
    ["cashPayments", "الدفعات النقدية"],
    ["debtTransfersPaid", "نقل دين إلى حساب آخر (سداد)"],
    ["purchases", "مشترياتنا منه"],
    ["purchasesPaidOrReturned", "ما دفعناه له نقداً أو أرجعناه من مشترياتنا"],
    ["purchaseOffsetSettled", "مقاصّة مشتريات خُصمت من دينه (تسوية، ليست دفعة)"],
    ["discountsAdjustments", "حسومات وتسويات (صافي)"],
    ["openingNet", "قيود افتتاحية (صافي مدين)"],
    ["unresolved", "حركات غير مصنّفة"]
  ];

  function explainSection(title, part) {
    if (!part) return "";
    const missing = part.missing?.length ? `<p><strong>البيانات الناقصة:</strong></p><ul class="ci-why">${part.missing.map((m) => `<li>${escape(m)}</li>`).join("")}</ul>` : "";
    const reasons = part.reasons?.length ? `<ul class="ci-why">${part.reasons.map((r) => `<li>${escape(r)}</li>`).join("")}</ul>` : "";
    return `<div class="ci-explain-part"><h4>${escape(title)}: ${escape(part.title || "")}</h4>${reasons}${missing}
      ${part.action ? `<p><strong>الإجراء المطلوب:</strong> ${escape(part.action)}</p>` : ""}
      <p><strong>الاحتساب التلقائي:</strong> ${escape(AUTO_TEXT[part.auto] || "—")}</p></div>`;
  }

  function explainActivity(activity) {
    if (!activity) return `<p class="muted">لا دفتر حركات لهذا الحساب في نافذة التقرير.</p>`;
    const rows = ACTIVITY_ROWS.filter(([key]) => isNumber(activity[key]) && Math.abs(activity[key]) >= 0.5)
      .map(([key, label]) => `<tr><td>${escape(label)}</td><td dir="ltr">${money(activity[key], BASE)}</td></tr>`).join("");
    return rows
      ? `<div class="ci-mini-wrap"><table class="ci-mini"><thead><tr><th>من دفتر الحساب (آخر 92 يوماً تقريباً)</th><th>المبلغ</th></tr></thead><tbody>${rows}</tbody></table></div>
        <p class="muted">المشتريات منه تُخصم من دينه تسويةً ولا تُعدّ دفعة نقدية؛ والمرتجعات تُنقص السحب ولا تُعدّ دفعة.</p>`
      : `<p class="muted">لا حركات في نافذة التقرير.</p>`;
  }

  function explainModal() {
    if (!view.explainId || !intel) return "";
    const row = intel.customers.find((entry) => entry.customerId === view.explainId);
    const review = row?.creditReview;
    if (!review) return "";
    const order = view.explainColumn === "smart" ? [["الحد الذكي", review.smart], ["الحد المقترح", review.proposed]] : [["الحد المقترح", review.proposed], ["الحد الذكي", review.smart]];
    const approved = review.approvedLimit !== null && review.approvedLimit !== undefined
      ? `<p class="ci-change good">الحد المعتمد يدوياً: <bdi dir="ltr">${money(review.approvedLimit, BASE)}</bdi> — ${escape(review.approvedNote || "")}</p>` : "";
    return `
      <div class="ci-explain-backdrop" data-ci-explain-modal>
        <div class="ci-explain" role="dialog" aria-modal="true" aria-labelledby="ci-explain-title">
          <div class="ci-explain-head">
            <h3 id="ci-explain-title">لماذا لا يوجد حد؟ — ${escape(row.customerName)}</h3>
            <button type="button" class="button secondary" data-ci-explain-close aria-label="إغلاق">✕</button>
          </div>
          <p class="muted">نوع الحساب: <strong>${escape(ROLE_TEXT[review.role] || review.role || "—")}</strong> · الرصيد الحالي: <bdi dir="ltr">${money(row.balanceDisplay ?? row.currentBalance, row.balanceCurrency || BASE)}</bdi></p>
          ${approved}
          ${order.map(([title, part]) => explainSection(title, part)).join("")}
          <h4>أثر المشتريات والدفعات والمرتجعات</h4>
          ${explainActivity(review.activity)}
          <div class="ci-explain-actions">
            <button type="button" class="button secondary" data-ci-explain-detail>عرض تفاصيل الاحتساب</button>
            <button type="button" class="button" data-ci-explain-close>إغلاق</button>
          </div>
        </div>
      </div>`;
  }

  // مصادر بلا حد معروض: نص ثابت.
  const UNAVAILABLE_LIMIT_TEXT = {
    stale: "غير متاح (تقرير الأرصدة غير حديث)",
    untyped: "غير متاح (بانتظار تقرير حركات موسوم بالنوع)",
    stale_invoices: "غير متاح (تقرير الفواتير غير حديث)",
    day_mismatch: "غير متاح (المصادر على يومين محاسبيين مختلفين)",
    missing_rate: "غير متاح (لا سعر صرف لعملة الحساب)"
  };

  function creditLimitText(row) {
    const auto = row.autoCredit;
    if (row.creditLimitSource === "auto") {
      const label = AUTO_STATUS_TEXT[auto?.status] || "آلي";
      return row.creditLimitDisplay === null ? escape(label) : `${money(row.creditLimitDisplay, row.creditCurrency || "USD")} (${escape(label)} — مقترح)`;
    }
    if (UNAVAILABLE_LIMIT_TEXT[row.creditLimitSource]) return UNAVAILABLE_LIMIT_TEXT[row.creditLimitSource];
    if (row.creditLimitSource === "ameen") return `${money(row.creditLimitDisplay ?? row.creditLimit, row.creditCurrency || "USD")} (من الأمين — لا دفتر حساب للحساب الآلي)`;
    return "غير محدد";
  }

  // مكوّنات الحد المقترح كما حسبها المحرك — عرض فقط، بلا إعادة حساب.
  const num = (value, digits = 2) => (isNumber(value) ? value.toLocaleString("en-US", { maximumFractionDigits: digits }) : "—");
  const share = (value) => (isNumber(value) ? `${Math.round(value * 100)}%` : "—");
  const CAPPED_BY_TEXT = {
    coverage: "سقف التغطية (التحصيل أقل من 90%)",
    low_data: "سقف البيانات القليلة",
    precaution: "السقف الاحترازي (1.5× الاحتياج الطبيعي)"
  };

  // «لماذا هذا الحد؟» — كل رقم من مخرج المحرك. المبالغ بعملة الأساس (الدولار) كما يحسبها الدفتر.
  const BASE = "USD";
  const factList = (facts) => `<dl class="ci-facts">${facts.map(([label, value]) => `<div><dt>${escape(label)}</dt><dd dir="auto">${value}</dd></div>`).join("")}</dl>`;
  const sinceText = (date, days) => (date ? `${day(date)}${isNumber(days) ? ` (منذ ${days} يوماً)` : ""}` : "—");

  function drawTable(draws) {
    if (!Array.isArray(draws) || !draws.length) return "";
    const cells = (key, missing) => draws.map((d) => `<td dir="ltr">${d.covered ? money(d[key], BASE) : missing}</td>`).join("");
    return `<div class="ci-mini-wrap"><table class="ci-mini"><thead><tr><th>السحب (فواتير البيع)</th>${draws.map((d) => `<th>آخر ${d.days} يوماً</th>`).join("")}</tr></thead><tbody>
        <tr><td>الإجمالي</td>${cells("total", "غير مغطى")}</tr>
        <tr><td>المتوسط اليومي</td>${cells("daily", "—")}</tr>
        <tr><td>المتوسط الشهري</td>${cells("monthly", "—")}</tr>
      </tbody></table></div>`;
  }

  function behaviourFacts(pb) {
    if (!pb) return [];
    return [
      ["فواتير مسددة فعلاً", count(pb.settledCount)],
      ["انتظام الدفع", isNumber(pb.onTimeShare) ? `${share(pb.onTimeShare)} من قيمتها سُدِّد خلال ${num(pb.dueDays, 1)} يوماً` : "غير محسوب (لا فواتير مسددة)"],
      ["متوسط التأخير بعد الاستحقاق", isNumber(pb.averageDelayDays) ? `${num(pb.averageDelayDays, 1)} يوماً (${count(pb.lateCount)} فاتورة متأخرة)` : "—"]
    ];
  }

  function proposalFacts(row, auto) {
    const facts = [];
    if (isNumber(auto.cycleDays)) facts.push(["دورة السداد الفعلية", `${num(auto.cycleDays, 1)} يوماً (${escape(CYCLE_BASIS_TEXT[auto.cycleBasis] || auto.cycleBasis || "—")})`]);
    facts.push(...behaviourFacts(auto.paymentBehaviour));
    if (isNumber(auto.coverage)) facts.push(["تغطية الدفع (60 يوماً)", share(auto.coverage)]);
    if (isNumber(auto.overdueAmount)) facts.push([`الرصيد المتأخر (أقدم من ${num(auto.overdueAfterDays, 0)} يوماً)`, `<bdi dir="ltr">${money(auto.overdueAmount, BASE)}</bdi>`]);
    if (isNumber(auto.oldestOpenDays)) facts.push(["أقدم دين مفتوح", `${auto.oldestOpenDays} يوماً`]);
    facts.push(["آخر شراء", sinceText(row.lastPurchaseAt, row.daysSinceLastPurchase)]);
    facts.push(["آخر دفعة", auto.lastPaymentDate ? sinceText(auto.lastPaymentDate, auto.daysSinceLastPayment) : "لا دفعة في الدفتر"]);
    return facts;
  }

  function formulaResult(auto) {
    if (auto.status === "low_data") return "<strong>يحتاج مراجعة</strong> — البيانات لا تكفي لرقم موثوق، فلا يُعرض الحد المحافظ المحسوب.";
    const smoothed = auto.smoothing?.applied && isNumber(auto.limitBaseRaw) ? ` (بعد التنعيم الأسبوعي؛ قبله ${money(auto.limitBaseRaw, BASE)})` : "";
    return `<strong dir="ltr">${money(auto.limitBase, BASE)}</strong>${smoothed}`;
  }

  function formulaBlock(auto) {
    if (!isNumber(auto.velocity) || !isNumber(auto.exposureCycleDays) || !isNumber(auto.quality)) return "";
    const caps = auto.cappedBy ? ` × ${escape(CAPPED_BY_TEXT[auto.cappedBy] || auto.cappedBy)}` : "";
    const need = auto.status === "low_data" ? ""
      : `<p class="muted">الاحتياج الطبيعي = السحب اليومي × دورة السداد الفعلية = <bdi dir="ltr">${money(auto.naturalNeed, BASE)}</bdi>، والسقف الاحترازي (1.5×) = <bdi dir="ltr">${money(auto.precautionaryCap, BASE)}</bdi>. الحد المعروض مقرَّب تجارياً للأسفل.</p>`;
    return `<p class="ci-formula">الحد المقترح = السحب اليومي <bdi dir="ltr">${money(auto.velocity, BASE)}</bdi> × الدورة المتوقعة <bdi dir="ltr">${num(auto.exposureCycleDays, 1)}</bdi> يوماً × معامل انتظام الدفع <bdi dir="ltr">${num(auto.quality, 3)}</bdi> × معامل المخاطر <bdi dir="ltr">${num(auto.riskFactor, 3)}</bdi> = ${formulaResult(auto)}</p>
        <p class="muted">معامل الانتظام Q من التغطية (${share(auto.coverageScore)}) والانضباط (${num(auto.punctuality, 2)}) ومخاطر الرصيد (${num(auto.risk, 2)}). معامل المخاطر = الاتجاه (${num(auto.trend, 3)})${caps}.</p>
        ${need}`;
  }

  function rateLine(rate) {
    if (!rate) return "";
    const source = rate.basis === "customer_latest_invoice" ? "آخر فاتورة للزبون" : "آخر فاتورة بهذه العملة في المحفظة";
    return `<p class="muted">حساب بعملة ${escape(rate.currency)}: التحويل بسعر <bdi dir="ltr">${num(1 / rate.rate, 0)}</bdi> ${escape(rate.currency)} للدولار من ${source} بتاريخ ${day(rate.date)}.</p>`;
  }

  // الحالات التي تعرض ملاحظات المحرك في «لماذا» أعلى اللوحة لا تكررها هنا.
  const NOTES_SHOWN_ABOVE = new Set(["delinquent", "inactive_no_limit", "not_customer", "needs_review", "insufficient_data"]);
  const FIFO_NOTE = `<p class="muted ci-note">الدورة وأيام السداد بطريقة FIFO: كل دفعة تسدّد أقدم فاتورة مفتوحة، فالدفعة الجزئية لا تُغلق الفاتورة، والفواتير المتزامنة تُسدَّد بترتيبها، ومدة الانقطاع عن الشراء بلا دين لا تُحسب دورة سداد.</p>`;

  function proposalSection(row) {
    const auto = row.autoCredit;
    if (!auto) return "";
    const notes = !NOTES_SHOWN_ABOVE.has(row.creditStatus) && (auto.notes || []).length
      ? `<ul class="ci-why">${auto.notes.map((note) => `<li>${escape(note)}</li>`).join("")}</ul>` : "";
    return `<div class="ci-proposal"><h4>لماذا هذا الحد المقترح؟</h4>${drawTable(auto.drawAverages)}${formulaBlock(auto)}${factList(proposalFacts(row, auto))}${FIFO_NOTE}${rateLine(row.exchangeRate)}${notes}</div>`;
  }

  // الحد المعتمد: ما يحفظه المالك يدوياً (customer_credit_limits، بالدولار كصفحة الأرصدة). المقترح
  // لا يُحفظ تلقائياً أبداً، ولا يُكتب أي حد إلى الأمين.
  const proposedText = (row) => (isNumber(row.creditLimitDisplay)
    ? money(row.creditLimitDisplay, row.creditCurrency || BASE)
    : escape(PROPOSED_STATUS_TEXT[row.creditStatus] || CREDIT_STATUS_TEXT[row.creditStatus] || "غير متاح"));

  const LIMIT_BASIS_TEXT = { approved: "الحد المعتمد يدوياً", auto: "الحد المقترح", ameen: "حد الأمين" };

  function approvedLines(approved) {
    if (!approved || !isNumber(approved.limit) || approved.limit < 0) return [`<p class="muted">لا حد معتمد يدوياً لهذا الزبون، فالاستخدام والتجاوز على الحد المقترح.</p>`];
    const updated = approved.updatedAt ? ` <span class="muted">آخر تعديل ${escape(approved.updatedAt.slice(0, 10))}</span>` : "";
    const byName = approved.matchedBy === "name" ? ` <span class="muted">(مربوط بالاسم)</span>` : "";
    const usage = isNumber(approved.usagePercent) ? `${Math.round(approved.usagePercent)}%` : "—";
    const diff = isNumber(approved.proposedMinusApproved)
      ? ` · المقترح ${approved.proposedMinusApproved >= 0 ? "أعلى" : "أقل"} بـ ${money(Math.abs(approved.proposedMinusApproved), BASE)}` : "";
    const zero = approved.limit === 0 ? ` <span class="muted">(قرار صريح: بلا آجل)</span>` : "";
    return [
      `<p>الحد المعتمد (المالك): <strong dir="ltr">${money(approved.limit, BASE)}</strong>${zero}${updated}${byName}</p>`,
      `<p class="muted">مقابل الحد المعتمد: الاستخدام ${usage} · المتاح ${money(approved.availableCredit, BASE)} · التجاوز ${money(approved.overLimitAmount, BASE)}${diff}</p>`
    ];
  }

  function approvedForm(row) {
    if (!row.customerGuid || !window.tobaccoData?.upsertCustomerCreditLimit) {
      return `<p class="muted ci-note">${row.customerGuid ? "تعديل الحد غير متاح في هذه الجلسة." : "لا معرّف أمين لهذا السجل، فلا يُحفظ له حد من هنا."}</p>`;
    }
    const saveState = approvedSave.customerId === row.customerId ? approvedSave : {};
    return `
      <form class="ci-approve" data-ci-approve="${escape(row.customerId)}">
        <label>اعتماد حد يدوياً (بالدولار)
          <input type="number" name="approvedLimit" min="0" step="any" inputmode="decimal" value="${escape(approvedPrefill(row))}" dir="ltr" required>
        </label>
        <button class="button" type="submit" ${saveState.busy ? "disabled" : ""}>${saveState.busy ? "جاري الحفظ…" : "حفظ الحد المعتمد"}</button>
      </form>
      <p class="muted ci-note">الحفظ يكتب إلى حدود الزبائن في الموقع (نفس حد صفحة الأرصدة) ولا يغيّر شيئاً في الأمين.</p>
      ${saveMessage(saveState)}`;
  }

  // القيمة الأولية: الحد المعتمد الحالي (والصفر منه)، وإلا المقترح، وإلا فارغ.
  function approvedPrefill(row) {
    const approved = row.approvedCredit;
    if (isNumber(approved?.limit) && approved.limit >= 0) return approved.limit;
    return isNumber(row.creditLimit) ? Math.round(row.creditLimit) : "";
  }

  const saveMessage = (state) => (state.message ? `<p class="ci-${state.tone === "error" ? "warning" : "change good"}">${escape(state.message)}</p>` : "");

  function approvedSection(row) {
    const ameen = isNumber(row.ameenCreditLimit) ? `<p class="muted">حد الأمين (قراءة فقط): ${money(row.ameenCreditLimit, BASE)}</p>` : "";
    return `<div class="ci-approved"><h4>الحد المقترح والحد المعتمد</h4><p>الحد المقترح: <strong>${proposedText(row)}</strong> — حساب آلي، غير معتمد.</p>${approvedLines(row.approvedCredit).join("")}${ameen}${approvedForm(row)}</div>`;
  }

  const SMOOTHING_TEXT = {
    no_history: "لا لقطة سابقة بعد: الحد المحسوب كما هو.",
    no_numeric_baseline: "اللقطة المرجعية بلا حد رقمي (متعثّر أو غير نشط): الحد المحسوب كما هو.",
    within_bounds: "التغيير ضمن حدود التنعيم الأسبوعي.",
    capped_increase: "الحد محصور بسقف الارتفاع الأسبوعي.",
    capped_decrease: "الحد محصور بسقف النزول الأسبوعي."
  };

  // تاريخ الحد كما حسبه المحرك: آخر لقطة، وسبب التغيير، والتنعيم، واتجاه الخطر — عرض فقط.
  // بيانات غير كافية: لا أرقام حد (ولا حدود التنعيم) — «يحتاج مراجعة» فقط.
  const smoothingVisible = (row, smoothing) => Boolean(smoothing && SMOOTHING_TEXT[smoothing.reason]) && row.autoCredit?.status !== "low_data";

  function historySection(row) {
    const history = row.creditHistory;
    if (!history) {
      return historyError ? `<p class="muted ci-note">تاريخ الحد غير متاح: ${escape(historyError)}</p>` : "";
    }
    const lines = [];
    if (history.change) lines.push(`<p class="ci-change ${history.change.direction === "down" ? "bad" : history.change.direction === "up" ? "good" : ""}">${escape(history.change.text)}</p>`);
    if (history.previous) {
      lines.push(`<p class="muted">آخر لقطة: ${day(history.previous.date)} · الحد ${money(history.previous.creditLimitDisplay, history.previous.creditCurrency || "USD")}</p>`);
    } else {
      lines.push(`<p class="muted">لا لقطة سابقة لهذا الزبون بعد.</p>`);
    }
    const smoothing = history.smoothing;
    if (smoothingVisible(row, smoothing)) {
      const baseline = smoothing.baselineDate ? ` (المرجع ${escape(smoothing.baselineDate)}${isNumber(smoothing.minLimitBase) ? `: بين ${money(smoothing.minLimitBase)} و${money(smoothing.maxLimitBase)}` : ""})` : "";
      lines.push(`<p class="muted">التنعيم الأسبوعي: ${escape(SMOOTHING_TEXT[smoothing.reason])}${baseline}${isNumber(row.autoCredit?.limitBaseRaw) && smoothing.applied ? ` — الحد المحسوب قبل التنعيم ${money(row.autoCredit.limitBaseRaw)}` : ""}</p>`);
    }
    const trend = history.riskTrend;
    if (trend && RISK_TREND[trend.direction]) {
      lines.push(`<p class="muted">اتجاه الخطر: ${riskTrendBadge(row)} ${escape(RISK_TREND[trend.direction].label)} (${trend.delta > 0 ? "+" : ""}${escape(trend.delta)} درجة من ${escape(trend.fromDate)} إلى ${escape(trend.toDate)}، ${count(trend.points)} لقطات)</p>`);
    }
    return `<div class="ci-history"><h4>تاريخ الحد</h4>${lines.join("")}</div>`;
  }

  // الحد الذكي: كل رقم من مخرج المحرك (smartCredit) — عرض فقط، بلا إعادة حساب.
  const SMART_SMOOTHING_TEXT = {
    no_history: "أول احتساب: لا لقطة سابقة للحد الذكي بعد.",
    no_numeric_baseline: "اللقطة السابقة بلا حد ذكي رقمي: الحد المحسوب كما هو.",
    within_bounds: "التغيير عن آخر لقطة ضمن حدود التنعيم اليومي.",
    deadband: "التغيّر أقل من 5% عن آخر لقطة، فبقي الحد ثابتاً لمنع التذبذب.",
    capped_increase: "الارتفاع محصور بـ +10% يومياً.",
    capped_decrease: "الانخفاض محصور بـ −20% يومياً."
  };
  const SMART_EFFECT_TEXT = { up: "يرفع الحد", down: "يخفض الحد", neutral: "محايد" };

  function smartWindowsTable(inputs) {
    const windows = inputs?.windows;
    if (!Array.isArray(windows) || !windows.length) return "";
    const cells = (key) => windows.map((w) => `<td dir="ltr">${w.covered ? money(w[key], BASE) : "غير مغطى"}</td>`).join("");
    return `<div class="ci-mini-wrap"><table class="ci-mini"><thead><tr><th>من الدفتر</th>${windows.map((w) => `<th>آخر ${w.days} يوماً</th>`).join("")}</tr></thead><tbody>
        <tr><td>السحب (فواتير البيع)</td>${cells("draw")}</tr>
        <tr><td>المرتجعات</td>${cells("returns")}</tr>
        <tr><td>صافي السحب</td>${cells("net")}</tr>
        <tr><td>الدفعات الحقيقية</td>${cells("payments")}</tr>
      </tbody></table></div>`;
  }

  function smartFactorsTable(smart) {
    if (!smart.factors?.length) return "";
    const rows = smart.factors.map((factor) => `<tr><td>${escape(factor.label)}</td><td dir="ltr">${share(factor.score)}</td><td class="${factor.effect === "up" ? "good" : factor.effect === "down" ? "bad" : "muted"}">${escape(SMART_EFFECT_TEXT[factor.effect] || "")}</td></tr>`).join("");
    return `<div class="ci-mini-wrap"><table class="ci-mini"><thead><tr><th>العامل</th><th>الدرجة</th><th>الأثر</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function smartFormula(smart) {
    const c = smart.components;
    if (!c) return "";
    return `<p class="ci-formula">الحد الذكي = القدرة الشهرية على السداد <bdi dir="ltr">${money(c.capacityMonthly, BASE)}</bdi> ÷ 30 × الأفق <bdi dir="ltr">${num(c.horizonDays, 1)}</bdi> يوماً × مضاعف السلوك <bdi dir="ltr">${num(c.multiplier, 3)}</bdi> × عامل المرتجعات <bdi dir="ltr">${num(c.returnsFactor, 2)}</bdi> × عامل التأخر <bdi dir="ltr">${num(c.overdueFactor, 2)}</bdi> = <bdi dir="ltr">${money(c.formula, BASE)}</bdi>، بسقف دفعاته الفعلية <bdi dir="ltr">${money(c.paymentCap, BASE)}</bdi> ⇒ <strong dir="ltr">${money(smart.limitRaw, BASE)}</strong> قبل التنعيم والتقريب.</p>
        <p class="muted">القدرة الشهرية = الأقل بين متوسط الدفعات الشهري (<bdi dir="ltr">${money(c.paymentMonthly, BASE)}</bdi>) و1.25× متوسط صافي السحب الشهري (<bdi dir="ltr">${money(c.netDrawMonthly, BASE)}</bdi>)، مرجّحة على 30 و60 و90 يوماً. الأفق = الأسرع بين دورة السداد (${num(c.cycleDays, 1)} يوماً) ودوران الذمم (${num(c.dsoDays, 1)} يوماً)، محصوراً بحدود المحفظة${isNumber(c.horizonMeasuredDays) && c.horizonMeasuredDays > c.horizonDays + 0.05 ? `؛ وما زاد على وسيط المحفظة (${num(c.portfolioMedianDays, 1)} يوماً) يُكتسب بالسداد الكامل في موعده (${share(c.horizonEarnedShare)})، فصار ${num(c.horizonDays, 1)} بدل ${num(c.horizonMeasuredDays, 1)}` : ""}.</p>`;
  }

  function smartSection(row) {
    const smart = row.smartCredit;
    if (!smart) return "";
    const limit = smartLimitOf(row);
    const headline = limit !== null ? `<strong dir="ltr">${money(limit, BASE)}</strong> (${escape(smart.label)})` : `<strong>${escape(smart.label || "غير متاح")}</strong> — لا رقم بلا بيانات كافية`;
    const lines = [`<p>الحد الذكي: ${headline}</p>`];
    if (smart.change) lines.push(`<p class="ci-change ${smart.change.direction === "down" ? "bad" : smart.change.direction === "up" ? "good" : ""}">${escape(smart.change.text)}${smart.change.previousDate ? ` <span class="muted">(مقارنة بلقطة ${escape(smart.change.previousDate)})</span>` : ""}</p>`);
    const updated = [`آخر تحديث: ${day(smart.updatedAt)}`];
    if (smart.computedAt) updated.push(`احتُسب ${escape(String(smart.computedAt).slice(0, 16).replace("T", " "))} UTC`);
    if (smart.dataAsOf) updated.push(`بيانات الدفتر حتى ${escape(String(smart.dataAsOf).slice(0, 16).replace("T", " "))} UTC`);
    lines.push(`<p class="muted">${updated.join(" · ")} — يُعاد الاحتساب تلقائياً مع كل تحديث للبيانات.</p>`);
    lines.push(smartWindowsTable(smart.inputs), smartFormula(smart), smartFactorsTable(smart));
    if (smart.smoothing && SMART_SMOOTHING_TEXT[smart.smoothing.reason]) lines.push(`<p class="muted">التنعيم اليومي: ${escape(SMART_SMOOTHING_TEXT[smart.smoothing.reason])}</p>`);
    if ((smart.notes || []).length) lines.push(`<ul class="ci-why">${smart.notes.map((note) => `<li>${escape(note)}</li>`).join("")}</ul>`);
    lines.push(`<p class="muted ci-note">الحد الذكي للاسترشاد فقط: لا يغيّر الحد المقترح ولا الحد المعتمد، ولا يدخل الاستخدام أو المتاح أو التجاوز، ولا يُكتب إلى الأمين.</p>`);
    return `<div class="ci-smart-detail" id="ci-smart-detail"><h4>الحد الذكي — كيف احتُسب؟</h4>${lines.join("")}</div>`;
  }

  const LIMIT_STATUS_TEXT = { normal: "ضمن الحد", near_limit: "قريب من الحد", over_limit: "متجاوز للحد" };

  function creditFacts(row) {
    const amountCurrency = row.balanceCurrency || row.creditCurrency || "USD";
    return [
      ["الرصيد الحالي", money(row.balanceDisplay ?? row.currentBalance, amountCurrency)],
      ["الحد المقترح", creditLimitText(row)],
      ["الحد الذكي", isNumber(smartLimitOf(row)) ? money(smartLimitOf(row), BASE) : escape(row.smartCredit?.label || "—")],
      ["حالة الحد", escape(LIMIT_STATUS_TEXT[row.creditStatus] || CREDIT_STATUS_TEXT[row.creditStatus] || "—")],
      ["أساس الاستخدام والتجاوز", LIMIT_BASIS_TEXT[row.limitBasis] || "لا حد يُقاس عليه"],
      ["الحد الفعّال", row.effectiveLimit === 0 ? "صفر (بلا آجل)" : money(row.effectiveLimit, amountCurrency)],
      ["المتاح من الحد", money(row.availableCredit, amountCurrency)],
      ["نسبة استخدام الحد", isNumber(row.creditUsagePercent) ? `${row.creditUsagePercent}%` : (CREDIT_STATUS_TEXT[row.creditStatus] || "—")],
      ["مقدار التجاوز", money(row.overLimitAmount, amountCurrency)]
    ];
  }

  function detailPanel() {
    const row = intel.customers.find((entry) => entry.customerId === view.selectedId);
    if (!row) return `<section class="panel ci-detail"><h3>تفاصيل الزبون</h3><p class="muted">اختر زبوناً من الجدول لعرض تحليله.</p></section>`;

    const items = row.topItems.length
      ? `<ol class="ci-items">${row.topItems.map((item) => `<li><span>${escape(item.itemName || "صنف")}</span><span>${item.valueVerified ? `<span dir="ltr">${money(item.netValue, row.currency)}</span>` : `<span title="سطر بلا وحدة إدخال من الأمين — القيمة غير مؤكدة">قيمة غير مؤكدة</span>`} · ${itemQuantity(item)}</span></li>`).join("")}</ol>`
      : `<p class="muted">لا أصناف ضمن النافذة المتاحة.</p>`;

    const identityNote = row.customerGuid
      ? `معرّف الأمين: <code dir="ltr">${escape(row.customerGuid)}</code>`
      : "لا يوجد معرّف أمين لهذا السجل — الربط بالاسم المطبَّع فقط.";

    // تفاصيل الزبون مجمّعة بعناوين: كل ما كان أعمدةً في الجدول قبل التبسيط موجود هنا.
    const factGroups = [
      ["المبيعات والنشاط", [
        ["آخر شراء", `${day(row.lastPurchaseAt)}${isNumber(row.daysSinceLastPurchase) ? ` (منذ ${row.daysSinceLastPurchase} يوماً)` : ""}`],
        ["أول شراء مرصود", day(row.firstPurchaseAt)],
        ["صافي مبيعات 30 يوم", money(row.netSales30d, row.currency)],
        ["صافي الفترة السابقة", money(row.netSalesPrevious30d, row.currency)],
        ["التغير", isNumber(row.purchaseTrend.percent) ? percent(row.purchaseTrend.percent) : escape(TREND_STATE_TEXT[row.purchaseTrend?.state] || "—")],
        ["مبيعات قبل المرتجعات", money(row.sales30d, row.currency)],
        ["المرتجعات (30 يوم)", money(row.returns30d, row.currency)],
        ["عدد الفواتير (30 يوم)", count(row.invoiceCount30d)],
        ["عدد الفواتير (السابقة)", count(row.invoiceCountPrevious30d)],
        ["متوسط الفاتورة", money(row.averageInvoice30d, row.currency)],
        ["نمط الشراء المعتاد", row.cadenceTrusted ? `كل ${row.typicalGapDays} يوماً` : "غير محسوب (تاريخ غير كافٍ)"],
        ["حد اعتبار التوقف", `${row.inactiveThresholdDays} يوماً`]
      ]],
      ["الائتمان", creditFacts(row)],
      ["التصنيف والمخاطر", [
        ["التصنيف", escape(SEGMENT_LABELS[row.primarySegment] || row.primarySegment)],
        ["درجة النشاط", count(row.activityScore)],
        ["درجة القيمة", count(row.valueScore)],
        ["درجة الخطر", `${count(row.riskScore)} ${riskTrendBadge(row)}`]
      ]]
    ];

    return `
      <section class="panel ci-detail">
        <div class="ci-detail-head">
          <div>
            <h3>${escape(row.customerName)}</h3>
            <p class="muted">${identityNote}</p>
          </div>
          <span class="ci-segment ${escape(row.primarySegment)}">${escape(SEGMENT_LABELS[row.primarySegment] || row.primarySegment)}</span>
        </div>
        <div class="ci-flag-row">${flagChips(row.flags)}</div>
        <ul class="ci-why">${row.explanation.map((line) => `<li>${escape(line)}</li>`).join("")}</ul>
        ${approvedSection(row)}
        ${proposalSection(row)}
        ${smartSection(row)}
        ${historySection(row)}
        ${factGroups.map(([title, facts]) => `<h4>${escape(title)}</h4>${factList(facts)}`).join("")}
        <h4>أهم الأصناف (${escape(intel.window.previousStartDate)} → ${escape(intel.window.referenceDate)})</h4>
        ${items}
        <p class="muted ci-note">${row.topItemsIdentity === "item_name" ? "تجميع الأصناف بالاسم المطبَّع — تقرير الفواتير لا يحمل معرّف مادة بعد." : "تجميع الأصناف بمعرّف المادة من الأمين."}</p>
      </section>`;
  }

  // `shell()` و`state` و`render` و`app` و`setRoute` و`allowedRoutes` كلها معرّفة
  // في src/app.js بالنطاق العام للسكربتات الكلاسيكية — نفس ما تعتمده
  // command-center.js وdecision-engine.js. لا نستدعي baseRender() على مسارنا
  // لأن `pages` في app.js لا تعرف هذا المسار (وستُلقي TypeError).
  function page() {
    if (!state?.session) return shell(`<section class="panel"><h2>ذكاء الزبائن</h2><p class="muted">سجّل الدخول أولاً.</p></section>`);
    if (!window.ozkCanAccessRoute?.(ROUTE)) return shell(`<section class="panel"><h2>غير متاح</h2><p class="muted">ذكاء الزبائن متاح لحساب المالك فقط.</p></section>`);
    if (!intel) {
      return shell(`<section class="panel wide customer-intel"><h2>🎯 ذكاء الزبائن</h2><p class="muted">${loading ? "جاري تحليل بيانات الزبائن…" : escape(lastError || "لم تُحمّل البيانات بعد.")}</p><button class="button" type="button" data-action="ci-refresh">${loading ? "جاري التحميل…" : "تحميل"}</button></section>`);
    }

    const rows = visibleRows();
    const columns = visibleColumns();
    const updated = lastUpdatedAt ? lastUpdatedAt.toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" }) : "—";
    const staleWarning = intel.staleData
      ? `<p class="ci-warning">⚠️ أحد مصادر البيانات ليس حديثاً بما يكفي. الأرقام معروضة كما هي، ولا تُبنى عليها قرارات عالية الثقة قبل نجاح المزامنة.</p>`
      : "";
    const coverageWarning = intel.window.previousWindowCovered
      ? ""
      : `<p class="ci-warning">⚠️ نافذة البيانات (${count(intel.dataAvailability.coverageDays)} يوماً) لا تغطي الفترة السابقة كاملة، فنِسَب التغيّر معطّلة عمداً بدل عرض رقم مضلِّل.</p>`;
    const ambiguityWarning = intel.summary.ambiguousIdentityCount > 0
      ? `<p class="ci-warning">⚠️ ${count(intel.summary.ambiguousIdentityCount)} سجل يتشارك الاسم نفسه بمعرّفات مختلفة في الأمين. لم تُدمج ولم تُنسب لها مبيعات (${count(intel.dataAvailability.unresolvedAmbiguousInvoiceRows)} فاتورة غير منسوبة).</p>`
      : "";

    return shell(`
      <section class="panel wide customer-intel">
        <div class="ci-hero">
          <div>
            <span class="ci-kicker">OZK BUSINESS OS · CUSTOMER INTELLIGENCE</span>
            <h2>🎯 ذكاء الزبائن</h2>
            <p class="muted">${escape(sourceLine())} النافذة الحالية ${escape(intel.window.currentStartDate)} → ${escape(intel.window.referenceDate)}، والمقارنة مع ${escape(intel.window.previousStartDate)} → ${escape(intel.window.previousEndDate)}.</p>
          </div>
          <button class="button secondary" type="button" data-action="ci-refresh" ${loading ? "disabled" : ""}>${loading ? "جاري التحديث…" : "تحديث"}</button>
        </div>
        <div class="ci-meta"><span>آخر تحديث: <strong>${escape(updated)}</strong></span><span>حداثة المصادر:</span>${freshnessLine()}</div>
        ${staleWarning}${coverageWarning}${ambiguityWarning}
        ${lastError ? `<p class="ci-warning">${escape(lastError)}</p>` : ""}
        <div class="ci-cards">${summaryCards()}</div>
      </section>

      <section class="panel wide customer-intel">
        <div class="ci-controls">
          <input class="ci-search" type="search" placeholder="🔍 ابحث باسم الزبون…" value="${escape(view.search)}" data-ci-search dir="auto">
          <div class="ci-filters">${FILTERS.map((filter) => `<button type="button" class="button secondary ${view.segment === filter.id ? "active" : ""}" data-ci-filter="${escape(filter.id)}">${escape(filter.label)}</button>`).join("")}</div>
          <label class="ci-toggle"><input type="checkbox" data-ci-suppliers ${view.includeSuppliers ? "checked" : ""}> إظهار حسابات الموردين</label>
        </div>
        <div class="ci-table-meta">
          <p class="muted">${count(rows.length)} سجل معروض · المبالغ بالدولار ما لم يُذكر رمز عملة أخرى بجانب الرقم · «معتمد» = الاستخدام محسوب على الحد المعتمد يدوياً.</p>
          ${columnsPicker()}
        </div>
        <div class="ci-table-wrap">
          <table class="ci-table">
            <thead><tr>${tableHead(columns)}</tr></thead>
            <tbody>${rows.length ? tableBody(rows, columns) : `<tr><td colspan="${columns.length}" class="muted">لا نتائج مطابقة.</td></tr>`}</tbody>
          </table>
        </div>
      </section>

      ${detailPanel()}
      ${explainModal()}`);
  }

  // --------------------------------------------------------------------------
  // الربط
  // --------------------------------------------------------------------------
  function bind() {
    app.querySelectorAll("[data-route]").forEach((button) => button.addEventListener("click", (event) => {
      event.preventDefault();
      setRoute(button.dataset.route);
    }));
    // الشاشة تتجاوز baseRender() بعد رسم shell()، فبدون هذا الربط تبقى أزرار
    // الغلاف (خروج/سمة/تثبيت) بلا مستمع — نفس ربط render() في app.js.
    app.querySelector("[data-action='toggle-theme']")?.addEventListener("click", () => {
      state.darkMode = !state.darkMode;
      applyTheme();
      render();
    });
    app.querySelector("[data-action='retry-startup']")?.addEventListener("click", () => { window.location.reload(); });
    app.querySelector("[data-action='install']")?.addEventListener("click", installApp);
    app.querySelector("[data-action='logout']")?.addEventListener("click", logout);
    app.querySelector("[data-action='ci-refresh']")?.addEventListener("click", loadIntel);

    const search = app.querySelector("[data-ci-search]");
    if (search) {
      search.addEventListener("input", () => {
        view.search = search.value;
        render();
        const next = app.querySelector("[data-ci-search]");
        if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
      });
    }

    app.querySelectorAll("[data-ci-filter]").forEach((button) => button.addEventListener("click", () => {
      view.segment = button.dataset.ciFilter;
      render();
    }));

    app.querySelector("[data-ci-suppliers]")?.addEventListener("change", (event) => {
      view.includeSuppliers = Boolean(event.target.checked);
      render();
    });

    app.querySelectorAll("[data-ci-sort]").forEach((button) => button.addEventListener("click", () => {
      const key = button.dataset.ciSort;
      if (view.sortKey === key) view.sortDir = view.sortDir === "asc" ? "desc" : "asc";
      else { view.sortKey = key; view.sortDir = key === "customerName" || key === "lastPurchaseAt" ? "asc" : "desc"; }
      render();
    }));

    app.querySelectorAll("[data-ci-approve]").forEach((form) => form.addEventListener("submit", (event) => {
      event.preventDefault();
      saveApprovedLimit(form);
    }));

    // الاسم زرّ (لوحة المفاتيح تصله بـTab)، والصف كله يفتح التفاصيل بالفأرة أيضاً.
    app.querySelectorAll("[data-ci-customer]").forEach((row) => row.addEventListener("click", () => {
      view.selectedId = row.dataset.ciCustomer;
      view.revealDetail = true;
      render();
    }));

    // «يحتاج مراجعة» / «غير كافٍ» / «غير متاح»: نافذة السبب والإجراء.
    app.querySelectorAll("[data-ci-explain]").forEach((button) => button.addEventListener("click", (event) => {
      event.stopPropagation();
      view.explainId = button.dataset.ciExplain;
      view.explainColumn = button.dataset.ciExplainColumn || null;
      render();
    }));
    const closeExplain = () => {
      const id = view.explainId;
      view.explainId = null;
      view.explainColumn = null;
      render();
      app.querySelector(`[data-ci-explain="${CSS.escape(id || "")}"]`)?.focus();
    };
    const modal = app.querySelector("[data-ci-explain-modal]");
    if (modal) {
      modal.querySelectorAll("[data-ci-explain-close]").forEach((button) => button.addEventListener("click", closeExplain));
      modal.addEventListener("click", (event) => { if (event.target === modal) closeExplain(); });
      modal.addEventListener("keydown", (event) => { if (event.key === "Escape") closeExplain(); });
      modal.querySelector("[data-ci-explain-detail]")?.addEventListener("click", () => {
        view.selectedId = view.explainId;
        view.revealSmart = view.explainColumn === "smart";
        view.revealDetail = view.explainColumn !== "smart";
        view.explainId = null;
        view.explainColumn = null;
        render();
      });
      modal.querySelector("[data-ci-explain-close]")?.focus();
    }

    // خلية الحد الذكي: تفتح التفاصيل على قسم احتسابه.
    app.querySelectorAll("[data-ci-smart]").forEach((button) => button.addEventListener("click", (event) => {
      event.stopPropagation();
      view.selectedId = button.dataset.ciSmart;
      view.revealSmart = true;
      render();
    }));

    const picker = app.querySelector("[data-ci-columns]");
    if (picker) picker.addEventListener("toggle", () => { view.columnsOpen = picker.open; });
    app.querySelectorAll("[data-ci-column]").forEach((box) => box.addEventListener("change", () => {
      const key = box.dataset.ciColumn;
      const others = visibleColumnKeys().filter((entry) => entry !== key);
      saveColumnKeys(box.checked ? [...others, key] : others);
      render();
    }));
    app.querySelector("[data-ci-columns-reset]")?.addEventListener("click", () => {
      saveColumnKeys(DEFAULT_COLUMNS);
      render();
    });

    if (view.revealSmart) {
      view.revealSmart = false;
      (app.querySelector("#ci-smart-detail") || app.querySelector(".ci-detail"))?.scrollIntoView({ block: "start", behavior: "smooth" });
    } else if (view.revealDetail) {
      view.revealDetail = false;
      app.querySelector(".ci-detail")?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }

  function approvableRow(form) {
    if (approvedSave.busy || !window.ozkCanAccessRoute?.(ROUTE)) return null;
    const row = intel?.customers.find((entry) => entry.customerId === form.dataset.ciApprove);
    return row?.customerGuid ? row : null;
  }

  function approvedInputValue(form) {
    const value = Number(String(new FormData(form).get("approvedLimit") ?? "").replace(/,/g, ""));
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  const approvalNote = (row) => `اعتماد من ذكاء الزبائن (المقترح عندها: ${isNumber(row.creditLimit) ? Math.round(row.creditLimit) : "غير متاح"})`;

  // حفظ الحد المعتمد بضغطة المالك وحده — نفس دالة صفحة الأرصدة (upsertCustomerCreditLimit).
  async function saveApprovedLimit(form) {
    const row = approvableRow(form);
    if (!row) return;
    const value = approvedInputValue(form);
    if (value === null) {
      approvedSave = { customerId: row.customerId, busy: false, message: "أدخل رقماً صحيحاً (صفر أو أكثر).", tone: "error" };
      render();
      return;
    }
    approvedSave = { customerId: row.customerId, busy: true, message: "", tone: "" };
    render();
    try {
      await window.tobaccoData.upsertCustomerCreditLimit({
        customerKey: window.ozkCustomerIntelligence.normalizeName(row.customerName),
        customerGuid: row.customerGuid,
        customerName: row.customerName,
        creditLimit: value,
        notes: approvalNote(row)
      });
      approvedSave = { customerId: row.customerId, busy: false, message: `حُفظ الحد المعتمد ${value.toLocaleString("en-US")} USD.`, tone: "good" };
      await loadIntel();
    } catch (error) {
      approvedSave = { customerId: row.customerId, busy: false, message: String(error?.message || error || "تعذّر حفظ الحد."), tone: "error" };
    }
    render();
  }

  function addNav() {
    if (!window.ozkCanAccessRoute?.(ROUTE)) {
      document.querySelectorAll(`[data-route="${ROUTE}"]`).forEach((node) => node.remove());
      return;
    }
    if (document.querySelector(`[data-route="${ROUTE}"]`)) return;
    const nav = document.querySelector("aside .sidebar nav, aside nav, .sidebar nav");
    if (!nav) return;
    const template = nav.querySelector("[data-route]");
    const button = document.createElement(template?.tagName === "A" ? "a" : "button");
    button.className = template?.className || "nav-link";
    button.textContent = "🎯 ذكاء الزبائن";
    button.dataset.route = ROUTE;
    if (button.tagName === "A") button.href = "?route=customerIntel";
    button.addEventListener("click", (event) => { event.preventDefault(); setRoute(ROUTE); });
    nav.insertBefore(button, nav.firstChild);
  }

  function syncTimer() {
    // تسجيل الخروج: نمسح intel فوراً حتى لا تتسرّب بيانات الزبائن عبر snapshot().
    if (!state?.session) intel = null;
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (state?.route === ROUTE && state?.session && window.ozkCanAccessRoute?.(ROUTE)) {
      refreshTimer = setInterval(loadIntel, REFRESH_MS);
      // أول دخول للمسار من الشريط الجانبي لا يمرّ بمُهيّئ الوحدة، فبدون هذا
      // السطر تبقى الشاشة على «لم تُحمّل البيانات بعد» حتى يضغط المستخدم زراً.
      // (نفس ما يفعله decision-engine.js في syncRefreshTimer.)
      if (!intel && !loading) queueMicrotask(loadIntel);
    }
  }

  try {
    allowedRoutes.add(ROUTE);
    if (new URLSearchParams(window.location.search).get("route") === ROUTE && window.ozkCanAccessRoute?.(ROUTE)) state.route = ROUTE;

    const baseRender = render;
    render = function customerIntelAwareRender() {
      if (state.route === ROUTE && window.ozkCanAccessRoute?.(ROUTE)) {
        app.innerHTML = page();
        bind();
        addNav();
        syncTimer();
        return;
      }
      baseRender();
      addNav();
      syncTimer();
    };

    window.ozkCustomerIntelligenceView = Object.freeze({
      ROUTE,
      refresh: loadIntel,
      // نتحقّق من الصلاحية عند كل استدعاء لا عند التحميل فقط — يمنع وصول حساب
      // آخر أو جلسة منتهية إلى بيانات الزبائن عبر الـAPI البرمجي.
      snapshot: () => (window.ozkCanAccessRoute?.(ROUTE) ? intel : null),
      coworkPayload: () => (intel && window.ozkCanAccessRoute?.(ROUTE) ? window.ozkCustomerIntelligence.buildCoworkPayload(intel) : null),
      alertDrafts: () => (intel && window.ozkCanAccessRoute?.(ROUTE) ? window.ozkCustomerIntelligence.buildAlertDrafts(intel) : [])
    });

    render();
    if (state?.route === ROUTE && window.ozkCanAccessRoute?.(ROUTE)) setTimeout(loadIntel, 0);
  } catch (error) {
    console.error("[OZK Customer Intelligence View Init]", error);
  }
})();
