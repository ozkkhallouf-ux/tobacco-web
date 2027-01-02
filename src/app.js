const appConfig = window.appConfig;
const roadmapItems = window.roadmapItems;
const monitoringCards = window.monitoringCards;
const remoteServices = window.remoteServices;
const dataStore = window.tobaccoData;
const RECON_PENDING_SAVE_KEY_PREFIX = "ozk_recon_pending_save";

// مفتاح localStorage منفصل لكل مستخدم — جهازان يستعملان نفس المتصفح (أو
// نفس المستخدم بعد تسجيل خروج/دخول بحساب آخر) يجب ألا يتشاركا idempotency
// key بصمة أحدهما، وإلا أعاد أحدهما استعمال مفتاح الآخر بالخطأ.
function reconPendingSaveKey(userId) {
  return `${RECON_PENDING_SAVE_KEY_PREFIX}:${userId || "anon"}`;
}

function safeErrorMessage(error) {
  const msg = String(error?.message ?? "");
  console.error("[OZK Error]", msg);
  if (/لا توجد جلسة|سجل الدخول|كلمة المرور|البريد|تأكيد|مصادقة/.test(msg)) return msg;
  if (/لا يمكن حفظ|لا توجد أسعار|لا توجد طلبات|لا يوجد جرد/.test(msg)) return msg;
  if (/fetch|ECONNREFUSED|ENOTFOUND|network|Failed to fetch/i.test(msg))
    return "تعذر الاتصال بالخادم. تحقق من اتصالك بالإنترنت.";
  if (/401|403|unauthorized|permission|denied/i.test(msg))
    return "ليس لديك صلاحية لتنفيذ هذه العملية.";
  if (/pgrst|postgres|supabase|relation|column|database|sql/i.test(msg))
    return "حدث خطأ في قاعدة البيانات. حاول مجدداً أو تواصل مع الدعم.";
  if (msg.length > 120 || /Error:|\.js:\d+|at \w+\s/i.test(msg))
    return "حدث خطأ غير متوقع. حاول مجدداً.";
  return msg || "حدث خطأ غير متوقع.";
}

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    };
    return entities[char];
  });
}

function formValue(form, name) {
  return String(new FormData(form).get(name) || "").trim();
}

function csvCell(value) {
  const text = String(value ?? "").replace(/\r?\n/g, " ").replace(/"/g, '""');
  return `"${text}"`;
}

function normalizeItemName(value) {
  const normalized = String(value ?? "")
    .trim()
    .replace(/^\d{2,}\s*[-–—]\s*/u, "")
    .replace(/[ـًٌٍَُِّْ]/gu, "")
    .replace(/[إأآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  // الاسمان القديمان في الموقع يقابلان الاسمين الجديدين في الأمين.
  // إبقاء alias هنا يمنع انقطاع المخزون أو السعر عند وجود سجل قديم في Supabase.
  const aliases = new Map([
    ["كابتن بلاك كوين ازرق", "كابتن بلاك كور ازرق جديد"],
    ["كابتن بلاك كوين اسود", "كابتن بلاك كور اسود جديد"]
  ]);
  return aliases.get(normalized) || normalized;
}

function normalizeNumericText(value, options = {}) {
  const { allowNegative = true, allowDecimal = true } = options;
  let text = String(value ?? "")
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٫،]/g, ".")
    .replace(/\s+/g, "")
    .trim();

  const commaCount = (text.match(/,/g) || []).length;
  if (allowDecimal && !text.includes(".") && commaCount === 1) {
    const [, decimalPart = ""] = text.split(",");
    if (/^\d{1,2}$/.test(decimalPart)) {
      text = text.replace(",", ".");
    }
  }

  text = text.replace(/,/g, "").replace(/[^\d.-]/g, "");
  const isNegative = allowNegative && text.includes("-");
  text = text.replace(/-/g, "");

  if (!allowDecimal) {
    text = text.replace(/\./g, "");
  } else {
    const parts = text.split(".");
    text = `${parts.shift() || ""}${parts.length ? `.${parts.join("")}` : ""}`;
    if (text.startsWith(".")) text = `0${text}`;
  }

  return isNegative && text ? `-${text}` : text;
}

function toNumber(value) {
  const text = normalizeNumericText(value);
  if (!text) return 0;
  const number = Number(text);
  return Number.isFinite(number) ? number : 0;
}

function roundPrice(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number)) return 0;
  return Math.round((number + Number.EPSILON) * 1000) / 1000;
}

function toPositivePrice(value) {
  return Math.max(0, roundPrice(toNumber(value)));
}

function samePrice(left, right) {
  return Math.abs(roundPrice(left) - roundPrice(right)) <= 0.005;
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function formatDateTime(value) {
  if (!value) return "غير معروف";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-GB-u-ca-gregory-nu-latn", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

function formatDate(value) {
  if (!value) return "غير متوفر";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-GB-u-ca-gregory-nu-latn", {
    dateStyle: "medium"
  }).format(date);
}

function sourceLabel(source) {
  return (
    {
      ameen_sql_agent: "مزامنة مباشرة من الأمين",
      ameen_excel: "ملف إكسل من الأمين"
    }[source] || source || "غير معروف"
  );
}

function minutesSince(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
}

function syncFreshnessLabel(value) {
  const minutes = minutesSince(value);
  if (minutes === null) return "لم يتم تحديد وقت المزامنة";
  if (minutes <= 2) return "محدث الآن";
  if (minutes < 60) return `قبل ${minutes} دقيقة`;
  return `قبل ${Math.round(minutes / 60)} ساعة`;
}

const allowedRoutes = new Set(["overview", "login", "requests", "ameen", "balances", "pricing", "remote", "monitoring", "payments", "purchases", "sales", "warehouses", "inventoryRecon", "smartInventory", "staff", "search", "ai", "dashboard", "dailySummary"]);

const customerPriceContacts = [
  { label: "هاتف المبيعات", value: "0985000771" },
  { label: "واتساب", value: "0984000662" },
  { label: "رقم المركز", value: "0994092038" }
];

function initialRoute() {
  const requestedRoute = new URLSearchParams(window.location.search).get("route");
  return allowedRoutes.has(requestedRoute) ? requestedRoute : "overview";
}

const state = {
  route: initialRoute(),
  installPrompt: null,
  completed: new Set(readJson("completed-items", [])),
  session: null,
  requests: [],
  inventoryReports: [],
  customerBalanceReports: [],
  customerMovementsReport: null,
  customerInvoicesReport: null,
  customerInvoicesBaseReport: null,
  liveInvoicesBase: null,
  liveInvoicesSignature: "",
  liveInvoicesPrices: null,
  liveInvoicesBalances: null,
  liveInvoicesStats: null,
  liveInvoicesMerged: null,
  liveInvoicesLoadGen: 0,
  invoiceSeriesReport: null,   // آخر رقم فاتورة لكل سلسلة ترقيم في الأمين
  customerWhatsapp: [],
  broadcastType: "",
  broadcastText: "",
  customerCreditLimits: [],
  customerLimitError: null,
  approvedPriceItems: [],
  edariPriceSync: null,
  approvedPriceError: null,
  itemCosts: [],
  // "idle" قبل أول تحميل · "ok" · "error" · "not_owner" — يميّز فشل التحميل عن «لا تكلفة».
  itemCostsStatus: "idle",
  itemCostsError: null,
  priceAudit: {
    belowOpen: false,
    unpricedOpen: false,
    unverifiableOpen: false,
    belowQuery: "",
    belowSort: "lossPercentDesc",
    unpricedQuery: "",
    unpricedSort: "groupAsc"
  },
  paymentRecords: {},
  paymentError: null,
  lastInventoryRefresh: null,
  priceExport: null,
  ameenSearch: "",
  ameenFilter: "alerts",
  ameenSort: "qtyAsc",
  pricingSearch: "",
  bulletinStatus: null,
  customerSearch: "",
  customerFilter: "debit_balance",
  customerSort: "balanceDesc",
  selectedCustomerKey: "",
  dailyMovement: null,
  dailyMovementDate: "",
  dailyMovementLoading: false,
  dailyMovementError: null,
  dmFetchedFor: null,
  // «السيولة الحالية» في الملخص اليومي: أحدث تقرير حركة (لا يتبع التاريخ المختار).
  // يبقى آخر تقرير ناجح عند فشل التحديث — الفشل لا يصير رصيداً صفرياً.
  liquidityReport: null,
  liquidityLoading: false,
  liquidityError: null,
  liquidityCheckedAt: 0,
  // رسم «حركة المبيعات اليومية» (src/daily-sales-chart.js): شهر معروض + ذاكرة لكل شهر.
  salesChartMonth: "",
  salesChartCache: {},
  salesChartLoading: "",
  salesChartError: null,
  loading: true,
  // ثلاث حالات إقلاع منفصلة، ولا تُعرض «تعذر الاتصال» إلا بدليل (classifyStartupOutcome):
  startupDegraded: false,  // فشل اتصال فعلي رصده عميل Supabase
  startupSlow: false,      // التحميل تجاوز STARTUP_TIMEOUT_MS بلا أي فشل اتصال
  startupAppError: false,  // استثناء في الواجهة نفسها لا علاقة له بالقاعدة
  notice: null,
  passwordResetMode: new URLSearchParams(window.location.search).get("recovery") === "code",
  passwordResetEmail: "",
  aiMessages: [],
  aiProvider: "claude",
  aiLoading: false,
  aiSettingsOpen: false,
  // ===== فاتورة مبيعات (route: sales) — نواة MVP =====
  salesMode: readJson("sales-mode", "jumla"),        // "jumla" جملة/دولار | "mufrak" مفرق/سوري
  salesCustomer: "",                                    // فارغ = زبون نقدي
  salesPayMethod: "cash",                               // "cash" نقدي | "credit" أجل
  salesDiscount: "",
  salesPaid: "",
  salesInvoiceNo: "",
  salesInvoiceNoMode: "",  // الوضع الذي حُسب له الرقم — تبديل الوضع يبدّل السلسلة
  salesSavedNo: "",
  salesSaving: false,
  salesInfoKey: "",        // مفتاح الصنف المفتوحة بطاقته (فارغ = مغلقة)
  salesHistoryOpen: false, // شاشة «الفواتير السابقة» مفتوحة بدل نموذج الفاتورة
  salesHistoryQuery: "",   // بحث القائمة (اسم زبون أو رقم فاتورة)
  salesHistoryFocus: false, // أعِد التركيز لحقل البحث بعد إعادة الرسم
  itemDetails: null,       // خريطة مفتاح ← تفاصيل (تكلفة/مستودعات) من تقرير الأمين
  itemDetailsAt: "",       // وقت التقرير — يُعرض كي يعرف المستخدم حداثة الأرقام
  itemDetailsProvider: "", // edari | ameen — مصدر تقرير المستودعات المعروض
  salesRows: [{ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false }],
  // ===== فاتورة مشتريات (route: purchases) — مسودة/معتمدة/بانتظار مزامنة/مُزامَنة/فشلت =====
  purchaseInvoices: [],
  poItemSnapshots: [],     // تخزين مؤقت للقطة أصناف الأمين (فارغة عملياً حتى تفعيل push-purchase-item-snapshot.ps1)
  poItemSnapshotsAt: "",
  poSupplierQuery: "",
  poSupplierKey: "",       // supplier_ameen_code إن وُجد — لا يوجد لائحة موردين حقيقية بعد
  poSupplierGuid: "",
  poDate: "",
  poNotes: "",
  poCurrency: "USD",       // USD | SYP — بلا تحويل ضمني إطلاقاً
  poPayMethod: "credit",   // cash نقدي | credit آجل
  poRegisterPayment: false,
  poPaymentAmount: "",
  poPaymentDate: "",
  poPaymentAccount: "",
  poPaymentError: "",
  poRows: [{ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false }],
  poInfoKey: "",           // مفتاح الصنف المفتوحة بطاقته
  poSaving: false,
  poOpenId: "",
  poCorrectionOpenId: "",  // فاتورة "مُزامَنة" قيد إجراء تصحيحي
  poCorrectionNote: "",
  // ===== فواتير مشتريات الأمين — عرض قراءة فقط (لا علاقة بنموذج المسودة أعلاه) =====
  poAmeenReport: null,     // آخر تقرير مشتريات من الإداري في جدول ameen_purchase_invoice_reports المحمي (الهجرة 74)
  poAmeenSupplierQuery: "",
  poAmeenSupplierName: "", // المورد المختار حالياً للتصفح
  poAmeenNavIndex: 0,      // فهرس الفاتورة الحالية ضمن فواتير المورد المختار (0 = الأحدث)
  poAmeenItemQuery: "",    // بحث داخل بنود الفاتورة الحالية برقم/اسم المادة
  // ===== الجرد الشهري (route: inventoryRecon) — تسجيلي فقط: لا يغيّر مخزوناً أو حساباً =====
  reconSessions: [],
  // لا مستودع افتراضي ثابت — يُختار من قائمة مستودعات الأمين الحقيقية فقط
  // (state.reconWarehouses)، بمفتاح GUID. لا يوجد "جملة"/"مركز" مخترَع.
  reconWarehouseKey: "",
  reconWarehouseName: "",
  reconWarehouses: [],            // [{warehouseKey, warehouseName, createdAt}] من listReconWarehouses()
  reconWarehousesLoading: false,
  reconSessionDate: "",
  reconSessionMonth: "",
  reconNotes: "",
  reconRows: [],
  reconRowQuery: "",
  reconSaving: false,
  reconOpenId: "",
  reconWarehouseStockMap: null,   // itemKey -> qty من تقرير مخزون المستودع الموثوق (null = غير متوفر بعد)
  reconWarehouseStockItems: null, // مصفوفة أصناف المستودع نفسه (name/number/unit/qty) — null = لا تقرير، [] = تقرير فارغ
  reconWarehouseStockLoading: false,
  reconWarehouseStockGeneratedAt: null, // وقت توليد التقرير (summary.generated_at) — لكشف التقادم
  // ===== المستودعات والمناقلات (عرض قراءة فقط من Ameen) =====
  warehouseReports: {},
  warehouseSelectedKey: "",
  warehouseSearch: "",
  warehouseShowZero: false,
  warehouseTransferReport: null,
  warehouseLoading: false,
  // الإذن الحقيقي يُقرأ فوراً، مستقلاً عن تحميل البيانات. كانت القيمة مكتوبة
  // "default" ولا تُقرأ إلا في آخر boot()، فظهر شريط التفعيل طوال الإقلاع لمن
  // منح الإذن أو رفضه، وبقي ظاهراً إلى الأبد إن لم يكتمل الإقلاع.
  notifPermission: readNotifPermission(),
  // المالك بإذن ممنوح ولا اشتراك Push على هذا الجهاز (بعد خروج سابق مثلاً): يُعرض زر «إعادة التفعيل».
  ownerPushMissing: false,
  seenRequestIds: new Set(),
  globalSearch: "",
  syriaCurrency: "USD",
  syriaExchangeRate: readJson("syria-exchange-rate", 0), // 0 = غير معروف بعد: لا حساب بالليرة حتى يصل السعر المعتمد
  syriaRateConfirmed: false,
  bulletinPdfTheme: readJson("bulletin-pdf-theme", "dark") === "light" ? "light" : "dark",
  openSections: {},
  priceMode: readJson("price-mode", "jumla"),
  // تصحيحات تصنيف النشرة (عامة/وزاري) المحفوظة في Supabase — src/bulletin-classification.js
  bulletinClassifications: [],
  bulletinClassificationsStatus: "idle",
  bulletinClassificationsError: null,
  // ظهور الأصناف في نشرة الأسعار (عام/مخفي) — src/bulletin-visibility.js
  // الجدول الكامل (أسماء/أسباب)، مقيّد بالمالك عبر RLS — لشاشة الإدارة فقط.
  bulletinVisibility: [],
  bulletinVisibilityStatus: "idle",
  bulletinVisibilityError: null,
  // معرّفات الأصناف التي يُحفظ ظهورها الآن (تعطيل الزرين)، ونتيجة آخر حفظ على بطاقتها.
  bulletinVisibilitySaving: new Set(),
  bulletinVisibilityFeedback: null,
  // نافذة bulletin_hidden_items_feed العامة (item_key فقط) — هذا هو المصدر
  // الذي تُفلتَر النشرة الفعلية (معاينة وتصدير) عليه، لأنه يُقرأ بلا شرط صلاحية
  // أو جلسة، بعكس الجدول أعلاه. null تعني لم يُحمَّل بثقة بعد (يمنع التوليد).
  publicBulletinHidden: null,
  publicBulletinHiddenStatus: "idle",
  publicBulletinHiddenError: null,
  pricingVisibilityFilter: readJson("pricing-visibility-filter", "all"),
  showExchangeModal: false,
  pricePreview: null
};

const app = document.querySelector("#app");

function enterPasswordRecovery() {
  if (!dataStore.isPasswordRecovery?.()) return;
  state.route = "login";
  state.notice = null;
  render();
}

dataStore.onPasswordRecovery?.(enterPasswordRecovery);

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  state.installPrompt = event;
  render();
});

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => {
    // التسجيل من الجذر ليغطي النطاق الموقع كاملاً؛ التسجيل القديم بنطاق public/ يُزال
    navigator.serviceWorker.getRegistrations()
      .then((regs) => regs.forEach((reg) => { if (reg.scope.includes("/public/")) reg.unregister(); }))
      .catch(() => {});
    // `updateViaCache:"none"` إلزامي هنا وليس تحسيناً: ملف الجذر مجرّد غلاف من
    // أربعة أسطر يستورد public/service-worker.js ولا يتغيّر بين النشرات أبداً.
    // القيمة الافتراضية "imports" تجلب الملف المستورَد عبر كاش HTTP، وGitHub
    // Pages يرسل max-age=600، فيقارن المتصفح غلافاً ثابتاً بنسخة مخبّأة من
    // المنطق ويستنتج «لا جديد» — فلا install ولا activate ولا تحديث للكاش طوال
    // عشر دقائق بعد كل نشر. قِيس عملياً: مع الافتراضي طلب المتصفح الغلاف خمس
    // مرات ولم يطلب الملف المستورَد ولا مرة.
    navigator.serviceWorker.register("service-worker.js", { updateViaCache: "none" }).catch(() => {});
  });
}

function setNotice(type, text) {
  state.notice = { type, text };
}

// رسالة يجب أن **تُرى**. لوحة الرسائل تُرسم أعلى `<main>` مباشرةً، والأزرار التي
// قد تفشل (تصدير فاتورة من بطاقة زبون أو من أرشيف الفواتير) تقع بعد مئات
// البكسلات من التمرير — فكان الخطأ يُضبط ويُرسم ولا يراه أحد، وتُقرأ النتيجة
// «الزر لا يفعل شيئاً ولا يظهر خطأ». هنا نرسم ثم نُظهر اللوحة فعلياً.
function showNoticeNow(type, text) {
  setNotice(type, text);
  render();
  const panel = document.querySelector(".message-panel");
  if (panel && typeof panel.scrollIntoView === "function") {
    panel.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function notifSupported() {
  return "Notification" in window;
}

function readNotifPermission() {
  try {
    return notifSupported() ? Notification.permission : "denied";
  } catch {
    return "denied";
  }
}

// «لاحقاً» يُحفظ في هذا المتصفح وحده (الإذن نفسه لكل جهاز ومتصفح أصلاً).
const NOTIF_SNOOZE_KEY = "notif-prompt-snoozed-until";
const NOTIF_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;

function notifPromptSnoozed(now = Date.now()) {
  const until = Number(readJson(NOTIF_SNOOZE_KEY, 0));
  return Number.isFinite(until) && until > now;
}

function snoozeNotifPrompt() {
  writeJson(NOTIF_SNOOZE_KEY, Date.now() + NOTIF_SNOOZE_MS);
  render();
}

// طلب إذن واحد لكل نقرة. كان app.js وweb-push.js يستدعيان
// Notification.requestPermission() معاً على النقرة نفسها. الآن المسار واحد:
// ozkWebPush.enable() يطلب الإذن ثم يسجّل اشتراك Push، ويُستدعى مباشرة داخل
// النقرة لأن iPhone يشترط ذلك. نقرة ثانية أثناء الطلب تعيد الوعد نفسه.
let notifPermissionRequest = null;

function requestNotifPermission() {
  if (!notifSupported()) return Promise.resolve();
  if (notifPermissionRequest) return notifPermissionRequest;
  if (readNotifPermission() !== "default") {
    state.notifPermission = readNotifPermission();
    render();
    return Promise.resolve();
  }
  const push = window.ozkWebPush;
  const viaPush = Boolean(push?.supported?.());
  let pending;
  try {
    pending = viaPush ? push.enable() : Notification.requestPermission();
  } catch (error) {
    pending = Promise.reject(error);
  }
  notifPermissionRequest = Promise.resolve(pending)
    .then(
      () => {
        if (readNotifPermission() === "granted") setNotice("success", "تم تفعيل الإشعارات على هذا الجهاز.");
      },
      (error) => {
        const permission = readNotifPermission();
        if (permission === "granted") {
          // الإذن ممنوح والإشعارات المحلية تعمل، لكن تسجيل الجهاز لإشعارات Push فشل.
          setNotice("error", `سُمح بالإشعارات، لكن تعذّر تسجيل هذا الجهاز لإشعارات الطلبات: ${safeErrorMessage(error)}`);
        } else if (permission === "denied") {
          setNotice("error", "رُفض إذن الإشعارات. يمكن تغييره من إعدادات الموقع في المتصفح.");
        }
      }
    )
    .finally(() => {
      notifPermissionRequest = null;
      state.notifPermission = readNotifPermission();
      render();
    });
  render();
  return notifPermissionRequest;
}

// الخروج يلغي اشتراك Push على الجهاز، والإذن يبقى ممنوحاً، فلا يظهر شريط «تفعيل» (يشترط default).
// بلا هذا الزر يفقد المالك إشعاراته على جهازه الشخصي بصمت بعد أول خروج ودخول.
function ownerPushReenableBanner() {
  const busy = Boolean(ownerPushReenableRequest);
  return `
    <section class="notice-panel warning notif-banner" data-owner-push-missing>
      <span><strong>إشعارات المالك متوقفة على هذا الجهاز</strong> — أُلغيت عند تسجيل الخروج. أعد تفعيلها إن كان هذا جهازك الشخصي.</span>
      <span class="notif-banner-actions">
        <button class="button primary" type="button" data-action="reenable-push"${busy ? " disabled" : ""}>إعادة تفعيل الإشعارات</button>
        <button class="button secondary" type="button" data-action="snooze-notif">لاحقاً</button>
      </span>
    </section>
  `;
}

let ownerPushReenableRequest = null;

// enable() مباشرة داخل النقرة (شرط iPhone)، ولا اشتراك صامت بلا نقرة.
function reenableOwnerPush() {
  const push = window.ozkWebPush;
  if (ownerPushReenableRequest || !push?.enable) return ownerPushReenableRequest || Promise.resolve();
  let pending;
  try {
    pending = push.enable();
  } catch (error) {
    pending = Promise.reject(error);
  }
  ownerPushReenableRequest = Promise.resolve(pending)
    .then(
      () => {
        state.ownerPushMissing = false;
        setNotice("success", "أُعيد تفعيل الإشعارات على هذا الجهاز.");
      },
      (error) => setNotice("error", `تعذّرت إعادة تفعيل الإشعارات: ${safeErrorMessage(error)}`)
    )
    .finally(() => {
      ownerPushReenableRequest = null;
      state.notifPermission = readNotifPermission();
      render();
    });
  render();
  return ownerPushReenableRequest;
}

// بعد كل تغيّر للجلسة: يستكمل فصل خروج لم يكتمل (وتنظيف حساب غير مالك إن فُعّل في الإعدادات)،
// ثم يحدّث حالة زر «إعادة التفعيل». لا يرمي ولا يؤخّر الإقلاع.
function syncPushWithSession() {
  const push = window.ozkWebPush;
  if (!push?.syncSession) return Promise.resolve();
  const signedIn = Boolean(state.session);
  return Promise.resolve()
    .then(() => push.syncSession({ signedIn, owner: signedIn && isOwner() }))
    .catch(() => {})
    .then(refreshOwnerPushStatus);
}

async function refreshOwnerPushStatus() {
  const push = window.ozkWebPush;
  let missing = false;
  if (state.session && isOwner() && push?.supported?.() && readNotifPermission() === "granted") {
    try {
      missing = !(await push.status()).subscribed;
    } catch {
      missing = false;
    }
  }
  if (state.ownerPushMissing !== missing) {
    state.ownerPushMissing = missing;
    render();
  }
}

// قبل كل signOut: نداء الخادم لإلغاء صف هذا الجهاز يحتاج الجلسة. disable() بمهلة ولا يرمي،
// والـtry هنا احتياط: فشل الفصل لا يمنع الخروج أبداً.
async function detachPushBeforeSignOut() {
  try {
    await window.ozkWebPush?.disable?.();
  } catch {}
}

// إشعار محلي من الصفحة. عبر Service Worker أولاً: `new Notification` يرمي
// TypeError («Illegal constructor») على Chrome أندرويد، وكان ذلك يقع داخل
// try الإقلاع فيُعرض «تعذر الاتصال بقاعدة البيانات». getRegistration لا
// `ready` — فـready لا يُحسم أبداً إن لم يُسجَّل عامل. لا ترمي أبداً.
function showLocalNotification(title, opts) {
  if (readNotifPermission() !== "granted") return Promise.resolve(false);
  const direct = () => {
    try {
      new Notification(title, opts);
      return true;
    } catch {
      return false;
    }
  };
  const registration = navigator.serviceWorker?.getRegistration
    ? navigator.serviceWorker.getRegistration()
    : Promise.resolve(null);
  return Promise.resolve(registration)
    .then((reg) => (reg?.showNotification ? reg.showNotification(title, opts).then(() => true) : direct()))
    .catch(direct);
}

function fireRequestNotif(customerName) {
  const opts = { body: `طلب جديد من ${customerName}`, icon: "public/icons/app-icon.png", dir: "rtl", lang: "ar" };
  return showLocalNotification("OZK TOBACCO", opts);
}

function applyTheme() {
  document.documentElement.dataset.theme = state.darkMode ? "dark" : "light";
  writeJson("dark-mode", state.darkMode);
}

let shortcutsInitialized = false;
function initKeyboardShortcuts() {
  if (shortcutsInitialized) return;
  shortcutsInitialized = true;
  document.addEventListener("keydown", (event) => {
    const typing = document.activeElement?.matches("input, textarea, select, [contenteditable]");
    // مخرج مضمون من معاينة النشرة: مهما حدث بالتخطيط أو بحجم الشاشة يبقى
    // Escape قادراً على إغلاقها، فلا يُحبس المستخدم داخلها أبداً.
    if (event.key === "Escape" && state.pricePreview?.open) {
      event.preventDefault();
      closePricePreview();
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      // كل قيمة هنا يجب أن تكون صفحة مسجّلة فعلاً في pages وفي allowedRoutes،
      // وإلا رمى الرسم TypeError صامتاً. يحرسه scripts/check-keyboard-shortcut-routes.mjs.
      const routeMap = { "1": "overview", "2": "dashboard", "3": "requests", "4": "ameen", "5": "pricing", "7": "purchases", "8": "balances", "9": "sales" };
      const target = routeMap[event.key];
      if (target) {
        event.preventDefault();
        if ((target === "dashboard" || target === "purchases" || target === "sales") && !state.session) return;
        setRoute(target);
        render();
        return;
      }
      if (event.key === "t" || event.key === "T") {
        event.preventDefault();
        state.darkMode = !state.darkMode;
        applyTheme();
        render();
        return;
      }
    }
    if (!typing) {
      if (event.key === "/" && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        app.querySelector(".search-input")?.focus();
      }
      if (event.key === "Escape") {
        if (state.aiSettingsOpen) { state.aiSettingsOpen = false; render(); }
        else if (state.selectedCustomerKey) { state.selectedCustomerKey = ""; render(); }
      }
    }
  });
}

function notifPermissionBanner() {
  if (!state.session || !notifSupported()) return "";
  if (notifPromptSnoozed()) return "";
  if (state.notifPermission === "granted" && state.ownerPushMissing && isOwner()) return ownerPushReenableBanner();
  if (state.notifPermission !== "default") return "";
  const busy = Boolean(notifPermissionRequest);
  return `
    <section class="notice-panel warning notif-banner">
      <span><strong>إشعارات الطلبات</strong> — فعّل الإشعارات لتصلك تنبيهات فورية عند وصول طلب جديد.</span>
      <span class="notif-banner-actions">
        <button class="button primary" type="button" data-action="enable-notif"${busy ? " disabled" : ""}>تفعيل</button>
        <button class="button secondary" type="button" data-action="snooze-notif">لاحقاً</button>
      </span>
    </section>
  `;
}

// بعد هذه المدة تُفتح الواجهة بما وصل. تجاوزها وحده يعني «بطء» لا «فشل اتصال».
const STARTUP_TIMEOUT_MS = 12000;

// قرار حالة الإقلاع، نقي ومنفصل كي يُختبر. «تعذر الاتصال» يحتاج دليلاً:
// رفض fetch أو 5xx رصده عميل Supabase منذ بدء الإقلاع، أو المتصفح نفسه
// يقول إنه بلا شبكة. الاستثناء بلا فشل شبكة خطأ واجهة، والمهلة وحدها بطء.
function classifyStartupOutcome({ finished, timedOut, error, connectivityFailures, offline }) {
  if (Number(connectivityFailures) > 0 || offline) return "connection";
  if (error) return "app-error";
  if (!finished && timedOut) return "slow";
  return "ok";
}

function connectivityFailuresSince(before) {
  const now = dataStore.connectivitySnapshot?.();
  if (!now || !before) return 0;
  return (now.networkFailures - before.networkFailures) + (now.serverErrors - before.serverErrors);
}

// عدّادات الطلبات منذ بدء الإقلاع، أرقاماً فقط (للقياس).
function connectivityMetricsSince(before) {
  const now = dataStore.connectivitySnapshot?.();
  if (!now || !before) return {};
  return {
    okResponses: now.ok - before.ok,
    networkFailures: now.networkFailures - before.networkFailures,
    serverErrors: now.serverErrors - before.serverErrors
  };
}

function applyStartupOutcome(outcome) {
  state.startupDegraded = outcome === "connection";
  state.startupSlow = outcome === "slow";
  state.startupAppError = outcome === "app-error";
}

// قياس آمن إلى Sentry: المفاتيح أسماء مراحل ثابتة من الكود والقيم أرقام فقط
// (مدد بالمللي ثانية وعدّادات طلبات)، ونوع الخطأ اسم صنفه فقط. لا نصوص خطأ ولا
// عناوين ولا أسماء ولا مبالغ — فلا شيء مالي أو شخصي يغادر الجهاز بهذا المسار.
// الاستثناء الحقيقي نفسه يُرسَل captureException فيمرّ بتنقية beforeSend.
function reportStartupDiagnostic(outcome, metrics, error) {
  try {
    const sentry = window.Sentry;
    if (!sentry || typeof sentry.captureMessage !== "function") return;
    const extra = {};
    for (const [key, value] of Object.entries(metrics || {})) {
      if (/^[A-Za-z]{1,32}$/.test(key) && Number.isFinite(value)) extra[key] = Math.round(value);
    }
    const errorType = /^[A-Za-z]{1,40}$/.test(String(error?.name || "")) ? error.name : error ? "Error" : "none";
    const level = outcome === "slow" || outcome === "late" ? "warning" : "error";
    sentry.captureMessage(`startup:${outcome}`, { level, tags: { startup_outcome: outcome, startup_error_type: errorType }, extra });
    if (error && outcome === "app-error" && typeof sentry.captureException === "function") sentry.captureException(error);
  } catch {}
}

// يجمع كل مرحلة ومدتها. allSettled كي لا ينتهي الإقلاع قبل أن تكتمل كل
// المراحل حتى لو رمت إحداها، ثم يُعاد أول خطأ.
async function runStartupPhases(phases, timings) {
  const results = await Promise.allSettled(Object.entries(phases).map(async ([name, run]) => {
    const started = performance.now();
    try {
      await run();
    } finally {
      timings[name] = performance.now() - started;
    }
  }));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

async function boot() {
  applyTheme();
  initKeyboardShortcuts();
  state.loading = true;
  state.notifPermission = readNotifPermission();
  applyStartupOutcome("ok");
  const startedAt = performance.now();
  const connectivityAtStart = dataStore.connectivitySnapshot?.() || null;
  const timings = {};
  let timedOut = false;
  let startupError = null;
  const startupTimeout = window.setTimeout(() => {
    if (!state.loading) return;
    timedOut = true;
    if (!state.session) state.route = "overview";
    state.loading = false;
    const outcome = classifyStartupOutcome({
      finished: false,
      timedOut: true,
      connectivityFailures: connectivityFailuresSince(connectivityAtStart),
      offline: navigator.onLine === false
    });
    applyStartupOutcome(outcome);
    reportStartupDiagnostic(outcome === "connection" ? "connection" : "slow", {
      ...timings,
      ...connectivityMetricsSince(connectivityAtStart),
      elapsedMs: performance.now() - startedAt,
      timeoutMs: STARTUP_TIMEOUT_MS
    });
    render();
  }, STARTUP_TIMEOUT_MS);

  try {
    if (dataStore.isPasswordRecovery?.()) state.route = "login";
    await loadPublishedExchangeRate();
    await refreshSession();
    if (dataStore.isPasswordRecovery?.()) {
      state.route = "login";
      return;
    }
    // Counter accounts receive only the smart-inventory RPC payload. Do not
    // start any legacy loader that could place Ameen stock, prices, balances,
    // invoices or reconciliation differences in browser state.
    if (isInventoryCounter()) {
      state.route = "smartInventory";
      window.__ozkSession = state.session;
      await window.SmartInventory?.load(state.session);
      return;
    }
    // المصادر مستقلة فتُحمَّل معاً بدل تسلسل ~15 طلباً. كل دالة تبتلع خطأها
    // وتضبط حالتها الخاصة كما كانت. المستودعات وحدها تعتمد على قائمة
    // المستودعات من الجرد الشهري فتبقى متسلسلة داخل مرحلتها.
    await runStartupPhases({
      requests: loadRequests,
      inventory: loadInventoryReports,
      balances: loadCustomerBalanceReports,
      creditLimits: loadCustomerCreditLimits,
      prices: loadApprovedPriceItems,
      // بلا شرط جلسة عمداً — بعكس بقية هذه المراحل: موظف غير مالك أو زائر
      // مسجَّل يفتح معاينة/تصدير النشرة يحتاج هذه النسخة محمَّلة منذ الإقلاع
      // (راجع prepareBulletinItems/loadPublicBulletinHidden).
      publicHiddenItems: loadPublicBulletinHidden,
      profiles: loadCustomerProfiles,
      purchases: loadPurchaseInvoices,
      warehouses: async () => {
        await loadReconSessions();
        await loadWarehouseDashboard();
      }
    }, timings);
    state.seenRequestIds = new Set(state.requests.map((r) => r.id));
  } catch (error) {
    startupError = error;
    console.error("[OZK Startup]", error);
  } finally {
    window.clearTimeout(startupTimeout);
    state.loading = false;
    state.notifPermission = readNotifPermission();
    const outcome = classifyStartupOutcome({
      finished: true,
      timedOut,
      error: startupError,
      connectivityFailures: connectivityFailuresSince(connectivityAtStart),
      offline: navigator.onLine === false
    });
    applyStartupOutcome(outcome);
    const metrics = {
      ...timings,
      totalMs: performance.now() - startedAt,
      timeoutMs: STARTUP_TIMEOUT_MS,
      ...connectivityMetricsSince(connectivityAtStart)
    };
    if (outcome !== "ok") reportStartupDiagnostic(outcome, metrics, startupError);
    else if (timedOut) reportStartupDiagnostic("late", metrics);
    render();
  }
  // تنبيه الديون بعد اكتمال الإقلاع وخارج try: إشعار لا يجوز أن يغيّر حالة الاتصال.
  if (state.session && !isInventoryCounter()) {
    try {
      const overdue = overdueCustomers();
      if (overdue.length > 0) fireOverdueNotif(overdue.length);
    } catch (error) {
      console.error("[OZK Overdue notification]", error);
    }
  }
}

// مصدر الحقيقة الوحيد لسعر الصرف: جدول Supabase bulletin_exchange_rate (عبر
// dataStore.getSyriaExchangeRate). لا ملف JSON، ولا قيمة "معلّقة" منفصلة —
// المعاينة وPDF يقرآن نفس هذه القيمة دائماً.
async function loadPublishedExchangeRate() {
  try {
    const rate = await dataStore.getSyriaExchangeRate();
    if (Number.isFinite(rate) && rate > 0) {
      state.syriaExchangeRate = rate;
      lastPersistedSyriaExchangeRate = rate;
      writeJson("syria-exchange-rate", rate);
    }
  } catch {}
}

async function refreshSession() {
  try {
    state.session = await dataStore.getSession();
    window.__ozkSession = state.session;
    if (isInventoryCounter()) state.route = "smartInventory";
    else if (!canAccessRoute(state.route)) state.route = "overview";
  } catch (error) {
    state.session = null;
    setNotice("error", safeErrorMessage(error));
  }
  syncPushWithSession();
}

async function loadRequests() {
  try {
    if (dataStore.isConfigured() && !state.session) {
      state.requests = [];
      return;
    }
    state.requests = await dataStore.listRequests();
  } catch (error) {
    state.requests = dataStore.defaultRequests;
    setNotice("error", safeErrorMessage(error));
  }
}

async function loadInventoryReports() {
  try {
    if (dataStore.isConfigured() && !state.session) {
      state.inventoryReports = [];
      state.lastInventoryRefresh = null;
      state.itemCosts = [];
      return;
    }
    state.inventoryReports = await dataStore.listInventoryReports();
    state.lastInventoryRefresh = new Date().toISOString();
    await loadItemCosts();
  } catch (error) {
    // فشل التحميل (شبكة/جلسة) ليس «لا مخزون»: تصفير القائمة صامتاً كان يُظهر النشرة وتسعير الوزاري
    // فارغين («لا توجد أصناف بمخزون موجب») كأنها حقيقة. نُبقي آخر تحميل ناجح بوقته الأصلي ونُعلن الفشل.
    if (!Array.isArray(state.inventoryReports)) state.inventoryReports = [];
    setNotice("error", `تعذّر تحديث تقرير المخزون (${safeErrorMessage(error)}). ${state.inventoryReports.length ? "المعروض من آخر تحميل ناجح" : "لا مخزون محمّل"} — أعد تحميل الصفحة.`);
  }
}

async function loadPurchaseInvoices() {
  try {
    if (dataStore.isConfigured() && !state.session) {
      state.purchaseInvoices = [];
      return;
    }
    state.purchaseInvoices = dataStore.listPurchaseInvoices ? await dataStore.listPurchaseInvoices() : [];
  } catch {
    state.purchaseInvoices = [];
  }
  try {
    state.poItemSnapshots = dataStore.listItemSnapshots ? await dataStore.listItemSnapshots() : [];
    state.poItemSnapshotsAt = state.poItemSnapshots.length ? new Date().toISOString() : "";
  } catch {
    state.poItemSnapshots = [];
    state.poItemSnapshotsAt = "";
  }
}

async function loadReconSessions() {
  try {
    if (dataStore.isConfigured() && !state.session) {
      state.reconSessions = [];
      return;
    }
    state.reconSessions = dataStore.listReconSessions ? await dataStore.listReconSessions() : [];
  } catch {
    state.reconSessions = [];
  }
  await loadReconWarehouses();
  await loadReconWarehouseStock(state.reconWarehouseKey);
}

// قائمة المستودعات الحقيقية (GUID + اسم) من آخر تقارير ameen_warehouse_stock —
// لا خيار "الكل" هنا عمداً؛ الجرد الفعلي يجب أن يبقى بمستودع فعلي واحد كل مرة.
async function loadReconWarehouses() {
  state.reconWarehousesLoading = true;
  try {
    state.reconWarehouses = dataStore.listReconWarehouses ? await dataStore.listReconWarehouses() : [];
  } catch {
    state.reconWarehouses = [];
  } finally {
    state.reconWarehousesLoading = false;
  }
  const stillValid = state.reconWarehouses.some((w) => w.warehouseKey === state.reconWarehouseKey);
  if (!stillValid) {
    const first = state.reconWarehouses[0];
    state.reconWarehouseKey = first ? first.warehouseKey : "";
    state.reconWarehouseName = first ? first.warehouseName : "";
  }
}

// يبني قائمة أصناف المستودع نفسه (وخريطة itemKey → كمية) من أحدث تقرير مخزون موثوق.
// يبقيان null إن لم يوجد تقرير بعد (لا سكريبت سحب فعلي حتى الآن) — لا تُخترَع كمية صفرية
// بديلة، ولا يُرجع الجرد إلى مخزون النشرة العام (قد يشمل أصنافاً غير موجودة بهذا المستودع
// أصلاً أو بكمية مختلفة عن المستودع المختار).
async function loadReconWarehouseStock(warehouseKey) {
  state.reconWarehouseStockMap = null;
  state.reconWarehouseStockItems = null;
  state.reconWarehouseStockReportId = null;
  state.reconWarehouseStockGeneratedAt = null;
  if (!warehouseKey || !dataStore.getLatestWarehouseStockReport) return;
  state.reconWarehouseStockLoading = true;
  try {
    const report = await dataStore.getLatestWarehouseStockReport(warehouseKey);
    const items = report && Array.isArray(report.items) ? report.items : [];
    if (report) {
      state.reconWarehouseStockGeneratedAt =
        (report.summary && report.summary.generated_at) || report.created_at || null;
    }
    if (report && items.length) {
      const map = {};
      const list = [];
      items.forEach((it) => {
        const key = it.itemKey || it.item_key;
        if (!key) return;
        const qty = Number(it.qty ?? it.stockQty ?? it.stock_qty ?? 0);
        map[key] = qty;
        list.push({
          itemKey: key,
          itemName: it.itemName || it.item_name || key,
          itemNumber: it.itemNumber || it.item_number || it.itemCode || it.item_code || "",
          unitName: it.unitName || it.unit_name || it.unit1Name || "",
          qty
        });
      });
      state.reconWarehouseStockMap = map;
      state.reconWarehouseStockItems = list;
      state.reconWarehouseStockReportId = report.id || null;
    } else if (report) {
      state.reconWarehouseStockItems = []; // تقرير موجود لكن بلا أصناف — لا يوجد ما يُضاف
      state.reconWarehouseStockReportId = report.id || null;
    }
  } catch {
    state.reconWarehouseStockMap = null;
    state.reconWarehouseStockItems = null;
    state.reconWarehouseStockReportId = null;
  } finally {
    state.reconWarehouseStockLoading = false;
  }
}

async function loadWarehouseDashboard() {
  if (!state.session) {
    state.warehouseReports = {};
    state.warehouseTransferReport = null;
    return;
  }
  state.warehouseLoading = true;
  try {
    if (!state.reconWarehouses.length) await loadReconWarehouses();
    const reports = dataStore.listLatestWarehouseStockReports
      ? await dataStore.listLatestWarehouseStockReports()
      : [];
    const entries = reports.map((report) => [report?.summary?.warehouseKey, report]);
    state.warehouseReports = Object.fromEntries(entries.filter(([, report]) => report));
    if (!state.reconWarehouses.some((w) => w.warehouseKey === state.warehouseSelectedKey)) {
      state.warehouseSelectedKey = state.reconWarehouses[0]?.warehouseKey || "";
    }
  } catch (error) {
    state.warehouseReports = {};
    setNotice("error", safeErrorMessage(error));
  }
  try {
    state.warehouseTransferReport = dataStore.getLatestWarehouseTransferReport
      ? await dataStore.getLatestWarehouseTransferReport()
      : null;
  } catch {
    // يسمح بعرض المخزون حتى قبل تطبيق جدول المناقلات الجديد أو عند تعذره.
    state.warehouseTransferReport = null;
  }
  state.warehouseLoading = false;
}

async function loadDailyMovement(date, { quiet = false } = {}) {
  const target = date || state.dailyMovementDate || todayIsoDate();
  if (quiet) {
    // تحديث دوري صامت للملخص اليومي: لا «جاري التحميل» ولا مسح للمعروض، ورسم فقط إن
    // وصل تقرير أحدث. الفشل يُبقي آخر تقرير ظاهراً كما هو.
    if (state.dailyMovementLoading || target !== state.dailyMovementDate) return;
    try {
      const rep = dataStore.getDailyMovementReport ? await dataStore.getDailyMovementReport(target) : null;
      if (rep && target === state.dailyMovementDate && rep.id !== state.dailyMovement?.id) {
        state.dailyMovement = rep;
        state.dailyMovementError = null;
        renderAfterPeriodicRefresh();
      }
    } catch {}
    return;
  }
  state.dailyMovementDate = target;
  state.dailyMovementLoading = true;
  state.dailyMovementError = null;
  state.dmFetchedFor = target;
  render();
  try {
    state.dailyMovement = dataStore.getDailyMovementReport
      ? await dataStore.getDailyMovementReport(target)
      : null;
  } catch (error) {
    state.dailyMovement = null;
    state.dailyMovementError = safeErrorMessage(error);
  } finally {
    state.dailyMovementLoading = false;
    render();
  }
}

// ── رسم «حركة المبيعات اليومية» ────────────────────────────────────────────
// المنطق والرسم في src/daily-sales-chart.js؛ هنا الجلب والذاكرة فقط. طلب واحد
// لكل شهر، والشهر الجاري وحده يُحدَّث (بعد SALES_CHART_TTL_MS أو مع زر تحديث
// ملخص الحركة اليومية)، والأشهر المنقضية تبقى من الذاكرة.
const SALES_CHART_TTL_MS = 5 * 60 * 1000;

function salesChartCurrentMonth() {
  const chart = window.ozkDailySalesChart;
  return chart ? chart.monthKeyOf(chart.damascusToday()) : "";
}

async function loadSalesChartMonth(monthKey, { force = false } = {}) {
  const chart = window.ozkDailySalesChart;
  const range = chart?.monthRange(monthKey);
  if (!range || !isOwner() || !dataStore.getDailySalesSeries) return;
  if (state.salesChartLoading === monthKey) return;
  const cached = state.salesChartCache[monthKey];
  const isCurrent = monthKey === salesChartCurrentMonth();
  if (cached && !force && (!isCurrent || Date.now() - cached.fetchedAt < SALES_CHART_TTL_MS)) return;
  // فشلٌ حديث لنفس الشهر لا يُعاد تلقائياً مع كل render (لا حلقة طلبات)؛ زر التحديث يتجاوزه.
  const failed = state.salesChartError;
  if (!force && failed && failed.month === monthKey && Date.now() - failed.at < SALES_CHART_TTL_MS) return;
  state.salesChartLoading = monthKey;
  state.salesChartError = null;
  render();
  try {
    const rows = await dataStore.getDailySalesSeries(range.from, range.to);
    state.salesChartCache = { ...state.salesChartCache, [monthKey]: { rows, fetchedAt: Date.now() } };
  } catch (error) {
    state.salesChartError = { month: monthKey, at: Date.now(), message: safeErrorMessage(error) };
  } finally {
    state.salesChartLoading = "";
    render();
  }
}

function salesChartNavMarkup(chart, monthKey, currentMonth) {
  return `
    <div class="dsc-nav">
      <button class="button secondary mini-button" type="button" data-action="sales-chart-prev" aria-label="الشهر السابق">→</button>
      <span class="dsc-month">${escapeHtml(chart.monthLabel(monthKey))}</span>
      <button class="button secondary mini-button" type="button" data-action="sales-chart-next" aria-label="الشهر التالي"${monthKey >= currentMonth ? " disabled" : ""}>←</button>
      ${monthKey !== currentMonth ? '<button class="button secondary mini-button" type="button" data-action="sales-chart-today">الشهر الحالي</button>' : ""}
    </div>`;
}

function salesChartKpisMarkup(chart, stats, isCurrentMonth) {
  if (!stats.knownDays) return "";
  const shortDate = (iso) => { const p = String(iso || "").split("-"); return p.length === 3 ? `${Number(p[2])}/${Number(p[1])}` : ""; };
  const kpi = (label, value, sub) => `<div class="dsc-kpi"><div class="dsc-kpi-l">${label}</div><div class="dsc-kpi-v">${escapeHtml(value)}</div>${sub ? `<div class="dsc-kpi-s" dir="auto">${escapeHtml(sub)}</div>` : ""}</div>`;
  return `<div class="dsc-kpis">
        ${kpi("إجمالي الشهر", chart.formatUsd(stats.total), `أيام البيانات: ${stats.knownDays}`)}
        ${kpi(isCurrentMonth ? "المتوسط اليومي حتى اليوم" : "المتوسط اليومي", chart.formatUsd(stats.average), "")}
        ${kpi("أعلى يوم", chart.formatUsd(stats.max.value), shortDate(stats.max.date))}
        ${stats.minPositive
          ? kpi("أدنى مبيع فعلي", chart.formatUsd(stats.minPositive.value), shortDate(stats.minPositive.date))
          : kpi("أدنى مبيع فعلي", "لا توجد مبيعات", "")}
      </div>`;
}

function salesChartPendingMarkup(monthKey, loading) {
  const failed = state.salesChartError?.month === monthKey ? state.salesChartError : null;
  return failed && !loading
    ? `<div class="report-status">تعذّر تحميل المبيعات: ${escapeHtml(failed.message)}</div>`
    : `<p class="muted dsc-note">جاري تحميل مبيعات الشهر…</p>`;
}

function salesChartBodyMarkup(month, stats) {
  if (stats.knownDays) {
    return `<div class="dsc-chart"><div class="dsc-canvas" data-dsc-canvas tabindex="0" dir="ltr" aria-label="رسم المبيعات اليومية — مرّر أو اضغط على يوم، أو استعمل الأسهم"></div><div class="dsc-tip" data-dsc-tip hidden></div></div>`;
  }
  const allFuture = month.days.every((d) => d.state === "future");
  return `<div class="report-status">${allFuture ? "هذا الشهر لم يبدأ بعد." : "لا تتوفر بيانات مبيعات لهذا الشهر."}</div>`;
}

function dailySalesChartSection() {
  const chart = window.ozkDailySalesChart;
  if (!chart) return "";
  if (!isOwner()) {
    return `<div class="dsc-panel"><div class="dsc-title">📈 حركة المبيعات اليومية</div><p class="muted dsc-note">قيم المبيعات بالدولار متاحة لحساب المالك فقط.</p></div>`;
  }
  const today = chart.damascusToday();
  const currentMonth = chart.monthKeyOf(today);
  const monthKey = state.salesChartMonth || currentMonth;
  const cached = state.salesChartCache[monthKey];
  const loading = state.salesChartLoading === monthKey;
  const header = `<div class="dsc-head"><div class="dsc-title">📈 حركة المبيعات اليومية</div>${salesChartNavMarkup(chart, monthKey, currentMonth)}</div>`;
  if (!cached) return `<div class="dsc-panel">${header}${salesChartPendingMarkup(monthKey, loading)}</div>`;
  // أيام الأمين بعد التجميد تُعامل «بلا بيانات» في الرسم والمؤشرات، لا صفراً.
  const liveRows = liveSalesRows(cached.rows);
  const month = chart.buildMonth(liveRows, monthKey, today);
  const stats = chart.monthStats(month);
  const frozenInMonth = month.days.some((d) => d.state === "missing" && d.date >= AMEEN_FROZEN_SINCE_ISO);
  const frozenNote = frozenInMonth
    ? `<p class="muted dsc-note ds-frozen">الأيام من ${escapeHtml(shortIsoDate(AMEEN_FROZEN_SINCE_ISO))} غير متاحة (ليست صفراً): ${escapeHtml(frozenSourceText())}</p>`
    : "";
  const missingNote = stats.missingDays
    ? ` · <span class="dsc-legend-missing"></span> ${stats.missingDays} ${stats.missingDays === 1 ? "يوم" : "أيام"} بلا بيانات (ليست صفراً)`
    : "";
  return `
    <div class="dsc-panel" data-dsc-host data-dsc-month="${escapeHtml(monthKey)}">
      ${header}
      ${salesChartKpisMarkup(chart, stats, monthKey === currentMonth)}
      ${salesChartBodyMarkup(month, stats)}
      <p class="muted dsc-note">صافي المبيعات بالدولار من الأمين (مبيعات − حسومات − مرتجعات، بلا دفعات ولا مصاريف) بتوقيت دمشق${loading ? " · جاري التحديث…" : ""}${missingNote}</p>
      ${frozenNote}
    </div>`;
}

// التكلفة للمدير فقط — تُجلب من جدول item_costs المحمي (RLS = is_owner)
const OWNER_EMAILS = ["ozkkhallouf@gmail.com", "ozkkhalouf@gmail.com"];
const OWNER_ONLY_ROUTES = new Set(["decision", "command", "customerIntel", "dailySummary", "control", "salesAnalytics"]);
const SMART_INVENTORY_ROLES = new Set(["owner", "inventory_counter"]);
function isOwner() {
  const email = String(state.session?.email || "").trim().toLowerCase();
  return state.session?.accessRole === "owner" || OWNER_EMAILS.includes(email);
}
function isInventoryCounter() {
  return state.session?.accessRole === "inventory_counter";
}
function canAccessRoute(route) {
  const requested = String(route || "");
  if (isInventoryCounter()) return requested === "smartInventory";
  if (requested === "smartInventory") return SMART_INVENTORY_ROLES.has(state.session?.accessRole);
  return !OWNER_ONLY_ROUTES.has(requested) || isOwner();
}
window.ozkCanAccessRoute = canAccessRoute;

async function loadItemCosts() {
  try {
    if (!isOwner() || !dataStore.listItemCosts) {
      state.itemCosts = [];
      state.itemCostsStatus = isOwner() ? "error" : "not_owner";
      state.itemCostsError = null;
      return;
    }
    state.itemCosts = await dataStore.listItemCosts();
    state.itemCostsStatus = "ok";
    state.itemCostsError = null;
  } catch (error) {
    state.itemCosts = [];
    state.itemCostsStatus = "error";
    state.itemCostsError = safeErrorMessage(error);
  }
}

let _costIndexRef = null;
let _costIndex = new Map();
function itemCostIndex() {
  if (_costIndexRef === state.itemCosts) return _costIndex;
  const map = new Map();
  (state.itemCosts || []).forEach((row) => {
    if (!row) return;
    if (row.item_guid) map.set("g:" + String(row.item_guid).toUpperCase(), row);
    if (row.item_name) map.set("n:" + normalizeItemName(row.item_name), row);
  });
  _costIndexRef = state.itemCosts;
  _costIndex = map;
  return map;
}
function itemCostFor(item) {
  if (!isOwner() || !item) return null;
  const idx = itemCostIndex();
  if (item.itemGuid) {
    const byGuid = idx.get("g:" + String(item.itemGuid).toUpperCase());
    if (byGuid) return byGuid;
  }
  const byName = idx.get("n:" + normalizeItemName(item.name || item.key || ""));
  return byName || null;
}

// ===== واتساب: إرسال وصل/فاتورة رسمية للزبون =====
// (SITE_BASE أُزيل هنا — كان يشير لدومين GitHub Pages القديم fhwvtqdc2q-svg.github.io
// المهجور منذ اعتماد ozktobacco.com، ولم يكن مستخدَماً في أي مكان بالملف أصلاً.)

async function loadCustomerWhatsapp() {
  try {
    state.customerWhatsapp = dataStore.listCustomerWhatsapp ? await dataStore.listCustomerWhatsapp() : [];
  } catch {
    state.customerWhatsapp = [];
  }
}

// مطابقة ذكية لاسم الزبون: تطابق تام أولاً، ثم "اسم بداية الآخر"، ثم "يحتوي".
// تحلّ مشكلة اختلاف الاسم المختصر عن الاسم الكامل (مثل «مركز الحرية» مقابل «مركز الحرية / حي تشرين»).
function smartNameMatch(list, getName, name) {
  const nm = normalizeItemName(name || "");
  if (!nm || !Array.isArray(list)) return null;
  const norm = (x) => normalizeItemName(getName(x) || "");
  let row = list.find((x) => norm(x) === nm);
  if (row) return row;
  const pref = list.filter((x) => { const n = norm(x); return n && (n.startsWith(nm) || nm.startsWith(n)); });
  if (pref.length) return pref[0];
  const cont = list.filter((x) => { const n = norm(x); return n && (n.includes(nm) || nm.includes(n)); });
  return cont.length ? cont[0] : null;
}

function findWhatsappByName(name) {
  return smartNameMatch(state.customerWhatsapp || [], (c) => c.customer_name, name);
}

function findBalanceCustomerByText(text) {
  return smartNameMatch(latestCustomerBalanceItems() || [], (it) => it.name, text);
}

function whatsappFor(item) {
  if (!item) return null;
  const list = state.customerWhatsapp || [];
  const guid = item.customerGuid || item.customerAccountGuid;
  let row = guid ? list.find((c) => c.customer_guid === guid) : null;
  if (!row) row = findWhatsappByName(item.name);
  return row || null;
}

function customerCurrencyOverride(item) {
  if (!item) return "";
  const map = readJson("customer-currency-overrides", {});
  const val = map ? map[customerKey(item)] : "";
  return val === "$" || val === "ل.س" ? val : "";
}

function setCustomerCurrencyOverride(item, cur) {
  if (!item) return;
  const map = readJson("customer-currency-overrides", {}) || {};
  map[customerKey(item)] = cur;
  writeJson("customer-currency-overrides", map);
}

function customerCurrency(item) {
  const ov = customerCurrencyOverride(item);
  if (ov) return ov;
  const w = whatsappFor(item);
  const c = String((w && w.currency) || "").trim().toLowerCase();
  if (c.includes("ليرة") || c.includes("ل.س") || c.includes("syp") || c.includes("pound")) return "ل.س";
  return "$";
}

// تقرير مزامنة الذمم يرسل رصيد ac000 بعملة الأساس (الدولار) لكل الزبائن.
// لا نعيد تحويله حسب عملة الفاتورة أو إعداد الوصل كي لا نصغّر حساباً دولارياً خطأً.
function customerBalanceSortValue(item) {
  return customerDebtValue(item);
}

// حارس تصدير المستندات: نقرتان سريعتان تنتجان رقمَي سند مختلفين للحركة نفسها.
let voucherExportBusy = false;

// وقت مختصر «يوم-شهر ساعة:دقيقة» لوسم حداثة رقم مطبوع.
function shortDateTime(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 16).replace("T", " ");
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}-${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function docNumber(prefix) {
  return prefix + "-" + todayIsoDate().replace(/-/g, "") + "-" + String(Math.floor(1000 + Math.random() * 9000));
}

async function sendReceiptWhatsapp(item, amount, date, notes) {
  const w = whatsappFor(item);
  const cur = customerCurrency(item);
  const amt = Number(amount) || 0;
  const balanceAfter = customerBalance(item) - amt;
  const doc = {
    t: "receipt",
    no: docNumber("R"),
    date: date || todayIsoDate(),
    name: item.name || "",
    phone: w ? w.phone_number : "",
    amount: amt,
    balance: balanceAfter,
    cur: cur,
    notes: notes || ""
  };
  try {
    await dataStore.createSharedDocument(doc);
  } catch (e) {
    setNotice("error", "تعذّر حفظ الوصل: " + (e.message || ""));
    return;
  }
  // واتساب أُلغي — الوصل يُحفظ بالنظام/الأرشيف (أساس الرفع التلقائي إلى Google Drive لاحقاً)
  setNotice("success", "تم حفظ الوصل بالنظام والأرشيف ✓");
}

// لوحة الإرسال الجماعي حسب التصنيف
function whatsappBroadcastPanel() {
  // واتساب أُلغي بالكامل — لوحة الإرسال الجماعي معطّلة (التحويل إلى Google Drive)
  return "";
  const list = state.customerWhatsapp || [];
  const types = [...new Set(list.map((c) => (c.customer_type || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ar"));
  if (!types.length) return "";
  const sel = state.broadcastType || "";
  const inGroup = sel ? list.filter((c) => (c.customer_type || "").trim() === sel && c.phone_number) : [];
  const rowStyle = "display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 4px;border-bottom:1px solid var(--line)";
  const rows = inGroup
    .map((c) => `<div style="${rowStyle}"><span>${escapeHtml(c.customer_name || "")}</span><span class="muted" dir="ltr" style="font-size:.8rem">${escapeHtml(c.phone_number)}</span><button class="button secondary mini-button" type="button" data-bc-send="${escapeHtml(c.phone_number)}">📲 إرسال</button></div>`)
    .join("");
  return `
    <details class="panel" style="margin:12px 0" ${sel ? "open" : ""}>
      <summary style="cursor:pointer;font-weight:800">📲 إرسال جماعي للزبائن حسب التصنيف</summary>
      <div style="margin-top:10px;display:grid;gap:10px">
        <label>التصنيف
          <select data-bc-type>
            <option value="">— اختر تصنيف —</option>
            ${types.map((t) => `<option value="${escapeHtml(t)}" ${t === sel ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
          </select>
        </label>
        <label>نص الرسالة
          <textarea data-bc-text rows="3" placeholder="اكتب الرسالة (مثلاً: رابط نشرة الأسعار، أو تنبيه)...">${escapeHtml(state.broadcastText || "")}</textarea>
        </label>
        ${sel
          ? `<p class="muted">${inGroup.length} زبون بتصنيف «${escapeHtml(sel)}». اضغط «إرسال» جنب كل زبون — بيفتح واتساب جاهز بالرسالة.</p>${rows || '<p class="muted">لا يوجد زبائن بأرقام في هذا التصنيف.</p>'}`
          : '<p class="muted">اختر تصنيف لعرض زبائنه.</p>'}
      </div>
    </details>`;
}

async function loadCustomerBalanceReports() {
  try {
    if (dataStore.isConfigured() && !state.session) {
      state.customerBalanceReports = [];
      return;
    }
    state.customerBalanceReports = dataStore.listCustomerBalanceReports
      ? await dataStore.listCustomerBalanceReports()
      : [];
  } catch {
    state.customerBalanceReports = [];
  }
  try {
    state.customerMovementsReport = dataStore.getCustomerMovementsReport
      ? await dataStore.getCustomerMovementsReport()
      : null;
  } catch {
    state.customerMovementsReport = null;
  }
  try {
    state.customerInvoicesBaseReport = dataStore.getCustomerInvoicesReport
      ? await dataStore.getCustomerInvoicesReport()
      : null;
  } catch {
    state.customerInvoicesBaseReport = null;
  }
  // لا تُعرض اللقطة غير المدموجة هنا: مؤقّتا 60ث و10ث يطلقان loadLiveInvoices معاً،
  // وتعيين التقرير للقطة قبل الدمج يمسح فاتورة فورية (1178/1195) إن فشل الجلب أو
  // اكتمل دمج قديم بعد لقطة أحدث. الدمج يكتب التقرير؛ وإن لم يكن هناك تقرير بعد
  // (أول تحميل فشل الجلب الفوري) نعرض اللقطة حتى لا تبقى الشاشة بلا فواتير.
  await loadLiveInvoices();
  if (!state.customerInvoicesReport) state.customerInvoicesReport = state.customerInvoicesBaseReport;
  try {
    state.poAmeenReport = dataStore.getPurchaseInvoicesAmeenReport
      ? await dataStore.getPurchaseInvoicesAmeenReport()
      : null;
  } catch {
    state.poAmeenReport = null;
  }
  try {
    state.invoiceSeriesReport = dataStore.getInvoiceSeriesReport
      ? await dataStore.getInvoiceSeriesReport()
      : null;
  } catch {
    state.invoiceSeriesReport = null;
  }
  await loadCustomerWhatsapp();
}

// ===== التحديث الدوري وخانات البحث =====
// التحديث الدوري (الفواتير الفورية كل 10 ث والتقارير كل دقيقة) كان يتوقف كلياً ما دام
// المؤشر في أي خانة إدخال، حتى القراءة نفسها. فمن يكتب اسم الزبون في بحث «أرصدة الزبائن»
// ويبقى المؤشر فيها لا تصله البيانات الجديدة، وحين يفتح الزبون تُرسم له النسخة القديمة
// (عمر 2026-11-03: فاتورة 1178 وصلت السيرفر بثانيتين ولم تظهر). خانة البحث لا تحمل إدخالاً
// يضيع: قيمتها في state. فصار التحديث يقرأ دائماً، ويحدّث قائمة النتائج وحدها تحت الخانة
// (نفس دالة الكتابة في البحث) دون أن يمسّ الخانة نفسها ولا لوحة المفاتيح على الهاتف.
// حقول النماذج الأخرى (سعر، حد ائتمان، دفعة...) تبقى محمية كما كانت: لا تحديث أثناء الكتابة.
// وبطاقة الزبون المفتوحة فوق القائمة تتحدّث معها (أرقامها وفواتيرها ودفعاتها)، وإلا بقي
// الرصيد الجديد في القائمة والفاتورة غائبة عن البطاقة (عمر 2026-11-05، فاتورة 1195).
const LIVE_REFRESH_SEARCH_UPDATERS = {
  "data-customer-search": () => { updateCustomerBalanceResults(); refreshCustomerDetailPanelData(); },
  "data-ameen-search": () => updateAmeenBrowserResults()
};

function focusedSearchAttr(el = document.activeElement) {
  if (!el || el.tagName !== "INPUT") return "";
  return Object.keys(LIVE_REFRESH_SEARCH_UPDATERS).find((attr) => el.hasAttribute(attr)) || "";
}

function isEditingFormField(el = document.activeElement) {
  if (!el || !(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) return false;
  return !focusedSearchAttr(el);
}

// إعادة رسم بعد تحديث دوري: كاملة عادةً، وقائمة النتائج وحدها إن كان المؤشر في خانة بحث.
function renderAfterPeriodicRefresh() {
  const attr = focusedSearchAttr();
  if (attr) { LIVE_REFRESH_SEARCH_UPDATERS[attr](); return; }
  render();
}

// تحديث جزئي لبطاقة الزبون المفتوحة: أرقامها وقوائم الفواتير والمرتجعات والدفعات فقط.
// رأس البطاقة ونموذج تسجيل الدفعة لا يُمسّان، فلا يضيع مبلغ مكتوب ولا تركيز.
function refreshCustomerDetailPanelData() {
  const panel = app.querySelector("[data-customer-detail-panel]");
  if (!panel || !state.selectedCustomerKey) return;
  const item = selectedCustomer(latestCustomerBalanceItems());
  if (!item) return;
  const holder = document.createElement("div");
  holder.innerHTML = customerDetailsPanel(item);
  for (const selector of [".customer-detail-metrics", ".customer-detail-grid"]) {
    const current = panel.querySelector(selector);
    const fresh = holder.querySelector(selector);
    if (!current || !fresh || current.innerHTML === fresh.innerHTML) continue;
    current.replaceWith(fresh);
    bindMovementDocButtons(fresh);
  }
}

// ===== الفواتير الفورية (ameen_invoices) فوق تقرير الفواتير =====
// وكيل أحداث الفواتير يرفع كل فاتورة جديدة أو معدّلة أو محذوفة خلال ثوانٍ. هنا تُدمج
// فوق لقطة التقرير (src/live-invoices.js): الأحدث يفوز، والنسخة الفورية لا تُقبل إلا
// إن طابق مجموع أسطرها إجمالي الفاتورة في الأمين. عرض فقط — لا كتابة على أي جدول.
// `state.customerInvoicesBaseReport` اللقطة كما وصلت، و`state.customerInvoicesReport`
// الناتج المدموج الذي تقرؤه كل الشاشات. فشل القراءة الفورية يُبقي الدمج السابق كما هو.
// مؤقّتا 10ث و60ث (ومعهما وصول لائحة الأسعار) يطلقان هذه الدالة معاً: رقم الجيل يتجاهل
// نتيجة أقدم اكتملت بعد لقطة أحدث، فلا تُمسح فاتورة دخلت التقرير الجديد فقط.
async function loadLiveInvoices() {
  const base = state.customerInvoicesBaseReport;
  const engine = window.ozkLiveInvoices;
  if (!base) return false;
  const gen = (state.liveInvoicesLoadGen = (state.liveInvoicesLoadGen || 0) + 1);
  if (!engine || !dataStore.listLiveAmeenInvoices) {
    if (gen === state.liveInvoicesLoadGen && !state.customerInvoicesReport) {
      state.customerInvoicesReport = base;
    }
    return false;
  }
  let rows;
  try {
    rows = await dataStore.listLiveAmeenInvoices(engine.liveFetchSince(base, Date.now()));
  } catch {
    return false;
  }
  if (gen !== state.liveInvoicesLoadGen || base !== state.customerInvoicesBaseReport) return false;
  const signature = rows.map((r) => `${r.bill_guid}:${r.source_seq}`).join("|");
  // مدخلات الدمج كلها في مفتاح الذاكرة: اللقطة والصفوف ولائحة الأسعار (دليل المواد
  // الاحتياطي) والأرصدة (أسماء المجموعات الجديدة). عند الدخول تُحمَّل الأسعار بعد
  // الفواتير، فصف رُفض بـunknown_item يجب أن يُعاد دمجه حين تصل اللائحة.
  const prices = state.approvedPriceItems;
  const balances = (state.customerBalanceReports && state.customerBalanceReports[0]) || null;
  if (base === state.liveInvoicesBase && signature === state.liveInvoicesSignature
    && prices === state.liveInvoicesPrices && balances === state.liveInvoicesBalances) {
    if (state.liveInvoicesMerged && state.customerInvoicesReport !== state.liveInvoicesMerged) {
      state.customerInvoicesReport = state.liveInvoicesMerged;
      return true;
    }
    return false;
  }
  const { report, stats } = engine.mergeLiveInvoices(base, rows, {
    priceItems: state.approvedPriceItems,
    balanceItems: latestCustomerBalanceItems()
  });
  if (gen !== state.liveInvoicesLoadGen || base !== state.customerInvoicesBaseReport) return false;
  state.liveInvoicesBase = base;
  state.liveInvoicesSignature = signature;
  state.liveInvoicesPrices = prices;
  state.liveInvoicesBalances = balances;
  state.liveInvoicesMerged = report;
  state.customerInvoicesReport = report;
  state.liveInvoicesStats = stats;
  return true;
}

// ===== هوية الزبون والفاتورة: المعرّف أولاً، الاسم احتياطاً =====
//
// **العطل المُثبت (2026-09-05):** أُعيدت تسمية الحساب `500d8ef6-3563-…` في
// الأمين من «لؤي زهية الضاحية» إلى «لؤي خلوف المحترم / الضاحية» الساعة 10:26.
// تقريرا الأرصدة والحركات (مزامنة كل دقيقة و30 دقيقة) حملا الاسم الجديد فوراً،
// بينما بقي تقرير الفواتير (مزامنة كل ساعة) على الاسم القديم حتى 10:53. وفي
// تلك النافذة كانت الفواتير مربوطة بالاسم وحده، فانقطع الربط تماماً: ظهرت
// «لا توجد فواتير لهذا الزبون» في كشف الحساب، وفشل زر «فاتورة PDF».
//
// الاسم في الأمين نصٌّ قابل للتعديل في كل لحظة، وهو في تقرير الفواتير مأخوذ من
// حقل مختلف أصلاً (`bu000.Cust_Name` لقطةً على رأس الفاتورة) عن مصدر الأرصدة
// (`cu000.CustomerName` اسم الحساب). فاتّخاذه هوية خطأ بنيوي لا حادث عابر.
// الهوية هنا `customerGuid`، والاسم لا يبقى إلا احتياطاً للتقارير القديمة.

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

// معرّف مطبَّع؛ فارغ إن غاب أو كان صفرياً. الأمين يكتب GUID صفرياً بدل NULL
// (كل قيود `ameen_customer_movements` بلا استثناء تحمل الصفري اليوم)، فمعاملة
// الصفري كمعرّف صالح تُنتج «مطابقة قطعية» على قيمة لا تعني شيئاً.
function normGuid(value) {
  const g = String(value ?? "").trim().toLowerCase();
  return !g || g === ZERO_GUID ? "" : g;
}

// يوحّد مدخل الهوية: عنصر تقرير الأرصدة (يحمل customerGuid) أو اسم نصّي.
// الاسم وحده يُرفع إلى معرّف عبر تقرير الأرصدة متى أمكن، فيصير كل المسارات
// على هوية واحدة حتى حين يُمرَّر إليها نص.
function customerIdentity(nameOrItem) {
  if (nameOrItem && typeof nameOrItem === "object") {
    return {
      item: nameOrItem,
      guid: normGuid(nameOrItem.customerGuid),
      name: String(nameOrItem.name || "").trim()
    };
  }
  const name = String(nameOrItem || "").trim();
  const item = name ? smartNameMatch(latestCustomerBalanceItems(), (it) => it.name, name) : null;
  return { item, guid: normGuid(item?.customerGuid), name };
}

// كل مجموعات الفواتير في التقرير (مجموعة لكل زبون).
function customerInvoiceEntries() {
  const report = state.customerInvoicesReport;
  return report && Array.isArray(report.items) ? report.items : [];
}

// مجموعات الفواتير «اليتيمة»: اسمها لا يطابق أي زبون في تقرير الأرصدة، أي لا
// حساب قائماً بهذا الاسم. تنشأ لأن `bu000.Cust_Name` **لقطة نصّية على رأس كل
// فاتورة**، فإعادة تسمية حساب في الأمين تُحدِّث نصّ بعض الفواتير دون بعض،
// فتنشطر فواتير الزبون الواحد على اسمين. الحالة المقيسة 2026-09-05: فواتير
// الحساب 500d8ef6 موزّعة على «لؤي خلوف المحترم / الضاحية» و«لؤي زهية الضاحية».
//
// **لا تُنسب هذه المجموعات لأحد هنا، ولا تُخمَّن ملكيتها.** جُرّبت نسبتها بمطابقة
// دفتر الحساب (تاريخ + مبلغ + جهة) ورُفضت بعد قياس على بيانات الإنتاج: 12 من 864
// زوج (تاريخ، مبلغ مدين) يتشاركه أكثر من زبون — 1.4%. ومجموعة بفاتورة واحدة
// تُطابَق بزوج واحد فقط، فيكفي أن يغيب دفتر المالك الحقيقي عن اللقطة (تأخّر
// مزامنة الحركات ~25 دقيقة، أو اقتطاع `MaxMovementsPerCustomer`) ليصير زبون
// آخر «المرشّح الوحيد» فتُنسب إليه فاتورة ليست له — بأصنافها وأسعارها، وتُصدَّر
// PDF باسمه. خطأ محاسبي في ورقة تُسلَّم للزبون أسوأ من فاتورة غائبة تُشرح صراحةً.
//
// الحلّ الجذري في المصدر لا في الواجهة: `push-customer-invoices.ps1` صار يجمّع
// بـ`customerGuid`، فتعود المجموعة واحدة بلا أي استدلال. وحتى تصل تلك المزامنة،
// نُظهر تحذيراً **لا ينسب شيئاً لأحد** بدل التخمين الصامت.

// ذاكرة مؤقتة مربوطة **بهويّة كائنات التقارير نفسها**: كشف اليتامى يقارن كل
// مجموعة فواتير بكل زبون (77 × 300 مطابقة اسم على بيانات الإنتاج)، ويُستدعى داخل
// الرسم مرات كثيرة. المفتاح هو هوية الكائن لا نسخة منه: أي تحميل جديد للتقارير
// يُبطل الذاكرة تلقائياً، فلا يمكن أن تُعرض نتيجة محسوبة على تقرير قديم.
let _invoiceIdentityCache = null;
function invoiceIdentityCache() {
  const invoicesReport = state.customerInvoicesReport;
  const balancesReport = (state.customerBalanceReports && state.customerBalanceReports[0]) || null;
  const movementsReport = state.customerMovementsReport;
  const cached = _invoiceIdentityCache;
  if (cached
    && cached.invoicesReport === invoicesReport
    && cached.balancesReport === balancesReport
    && cached.movementsReport === movementsReport) return cached;
  _invoiceIdentityCache = { invoicesReport, balancesReport, movementsReport, orphans: null };
  return _invoiceIdentityCache;
}

function orphanInvoiceEntries() {
  const cache = invoiceIdentityCache();
  if (cache.orphans) return cache.orphans;
  const balances = latestCustomerBalanceItems();
  cache.orphans = customerInvoiceEntries().filter((entry) => !smartNameMatch(balances, (b) => b.name, entry?.name));
  return cache.orphans;
}

// تحذير عام عن انشطار محتمل — بلا نسبة أي فاتورة لأي زبون. يظهر فقط حين يعجز
// التقرير عن الربط بالهوية (بلا `customerGuid`) وفيه مجموعة باسم لا حساب له.
function invoiceIdentityWarning() {
  const entries = customerInvoiceEntries();
  if (!entries.length) return "";
  if (entries.some((entry) => normGuid(entry?.customerGuid))) return "";
  const orphans = orphanInvoiceEntries();
  if (!orphans.length) return "";
  const names = orphans.map((entry) => String(entry?.name || "").trim()).filter(Boolean);
  return `تقرير الفواتير لا يحمل معرّف الحساب، وفيه ${orphans.length} مجموعة باسم لا حساب له اليوم${
    names.length ? ` (${names.join("، ")})` : ""
  } — غالباً حساب أُعيدت تسميته في الأمين. فواتير تلك المجموعات لا تُنسب لأحد هنا عمداً؛ شغّل مزامنة الفواتير المحدَّثة على Windows ليعود الربط بالمعرّف.`;
}

// مجموعة فواتير زبون محدّد بهويته: بالمعرّف أولاً ثم بالاسم.
function customerInvoiceEntryFor(nameOrItem) {
  const entries = customerInvoiceEntries();
  if (!entries.length) return null;
  const { guid, name } = customerIdentity(nameOrItem);

  // المعرّف — الهوية الوحيدة التي لا تتغيّر بإعادة تسمية الحساب. متاح فقط في
  // التقارير التي رفعتها نسخة `push-customer-invoices.ps1` بعد إضافته.
  if (guid) {
    const byGuid = entries.find((entry) => normGuid(entry?.customerGuid) === guid);
    if (byGuid) return byGuid;
  }
  // تقرير الإداري: المعرّف وحده. زبون الإداري غير المربوط بحساب أمين معتمد مفتاحه "edari-party:<Seq>"،
  // ومطابقته بالاسم مع بطاقة أمين تخمين قد يُلصق فواتير زبون بزبون آخر وتُصدَّر له. فلا احتياط بالاسم هنا.
  if (customerInvoicesFromEdari()) return null;
  // الاسم — التقارير القديمة (وفواتير بلا حساب زبون).
  return (name ? smartNameMatch(entries, (entry) => entry.name, name) : null) || null;
}

function customerInvoicesFromEdari(report = state.customerInvoicesReport) {
  return String(report?.summary?.provider || "").toLowerCase() === "edari";
}

// الأمين مجمّد للقراءة منذ تحويل المحاسبة إلى الإداري (قرار المالك 2026-12-10). ما دامت فواتير الموقع من الإداري
// وأرصدة البطاقات ما زالت من تقرير أمين (لا يحمل summary.provider = "edari")، فرصيد البطاقة رصيدُ الأمين عند
// التجميد لا رصيدٌ حالي: لا يشمل فواتير الإداري ولا دفعاته. يُسمّى كذلك في كل موضع يعرضه، ولا يُخلط بأرصدة
// الفاتورة (السابق/الجديد) التي تأتي من دفتر الإداري.
const AMEEN_FROZEN_SINCE_LABEL = "10/12/2026";
function balancesFromFrozenAmeen(balanceReport = state.customerBalanceReports[0], invoicesReport = state.customerInvoicesReport) {
  return !!balanceReport && customerInvoicesFromEdari(invoicesReport)
    && String(balanceReport.summary?.provider || "").toLowerCase() !== "edari";
}
function cardBalanceLabel(defaultLabel = "الرصيد الحالي") {
  return balancesFromFrozenAmeen() ? `رصيد الأمين المجمّد (منذ ${AMEEN_FROZEN_SINCE_LABEL})` : defaultLabel;
}
function frozenAmeenBalanceNote() {
  return balancesFromFrozenAmeen()
    ? `أرصدة الزبائن هنا من الأمين المجمّد منذ ${AMEEN_FROZEN_SINCE_LABEL}، ولا تشمل فواتير الإداري ودفعاته بعده؛ فلا تُقرأ رصيداً حالياً. رصيدا «قبل/بعد» على فاتورة الإداري من دفتر الإداري نفسه.`
    : "";
}

// تقرير فواتير الإداري الذي عُزل منه مستند مرفوض أو أكثر: الفواتير السليمة تُعرض، والنقص يُقال صراحةً.
function invoicesIncompleteWarning(report = state.customerInvoicesReport) {
  const summary = report?.summary || {};
  if (!customerInvoicesFromEdari(report) || summary.complete !== false) return "";
  const docs = Array.isArray(summary.refusedDocuments) ? summary.refusedDocuments : [];
  const count = Number(summary.refusedCount || docs.length || 0);
  const nums = docs.slice(0, 5).map((d) => d.number).filter(Boolean).join("، ");
  return `تقرير الفواتير غير مكتمل: ${count} مستند في الإداري رُفض ولم يُعرض${nums ? ` (${nums}${count > 5 ? "…" : ""})` : ""}. بقية الفواتير سليمة ومعروضة، ولا يُبنى أي رقم للمستند المرفوض.`;
}

const EDARI_LEDGER_SPLIT_REFUSAL = "هذا القيد من دفتر الأمين المجمّد، والفواتير من الإداري: لا تُربط فاتورة إداري بقيد أمين، ولم يُصدَّر أي PDF. صدّر الفاتورة من قائمة الفواتير، فرصيداها من دفتر الإداري.";

function customerInvoicesIncompleteNote(nameOrItem) {
  const entry = customerInvoiceEntryFor(nameOrItem);
  const n = Number(entry?.refusedBills || 0);
  const notes = [];
  if (entry?.incomplete && n > 0) notes.push(`لهذا الزبون ${n} فاتورة مرفوضة في الإداري لم تُعرض — القائمة ناقصة.`);
  // سقف المنتِج (200 فاتورة للزبون، كتقرير الأمين): الأقدم ضمن الفترة لا يُرسل، فيُقال ذلك صراحةً.
  if (entry?.truncated === true) {
    const shown = Array.isArray(entry.invoices) ? entry.invoices.length : 0;
    notes.push(`تُعرض أحدث ${shown} فاتورة فقط لهذا الزبون ضمن الفترة؛ الأقدم منها غير معروض.`);
  }
  return notes.join(" ");
}

// فواتير زبون محدّد مع محتوياتها (من تقرير ameen_customer_invoices) — مجموعته
// بهويته فقط، بلا أي استدلال. يقبل عنصر الأرصدة (مفضَّل، يحمل المعرّف) أو الاسم
// نصّاً (توافقاً مع المسارات القديمة).
function customerInvoicesFor(nameOrItem) {
  const entry = customerInvoiceEntryFor(nameOrItem);
  return entry && Array.isArray(entry.invoices) ? entry.invoices : [];
}

// فاتورة بمعرّفها في كامل التقرير — لا داخل مجموعة زبون واحد. معرّف الفاتورة
// (`bu000.GUID`) فريد على مستوى الأمين كله، فالبحث به لا يحتاج معرفة الزبون
// أصلاً؛ وهذا ما يجعل زر «فاتورة PDF» يصمد حين يكون اسم الزبون في تقرير
// الفواتير قديماً. يعيد { invoice, entry } أو null.
function invoiceByGuid(guid) {
  const g = normGuid(guid);
  if (!g) return null;
  for (const entry of customerInvoiceEntries()) {
    const invoices = Array.isArray(entry?.invoices) ? entry.invoices : [];
    const invoice = invoices.find((inv) => normGuid(inv?.guid) === g);
    if (invoice) return { invoice, entry };
  }
  return null;
}

// تأخّر مزامنة الفواتير خلف مزامنة الأرصدة بالدقائق (أو null إن تعذّر الحساب).
// تقرير الأرصدة يُرفع كل دقيقة وتقرير الفواتير كل ربع ساعة على أحسن تقدير، فكل
// فاتورة أُدخلت داخل هذا الفارق موجودة في الدفتر وغائبة عن تفاصيل الفواتير.
// هذا رقم يُعرض للمستخدم، فلا يُختلق: null تعني «لا أعرف» ولا تُطبع صفراً.
function invoiceSyncLagMinutes() {
  const invoicesAt = reportSyncedAt(state.customerInvoicesReport);
  const balancesAt = reportSyncedAt(state.customerBalanceReports?.[0]);
  if (!invoicesAt || !balancesAt) return null;
  const invoicesMs = new Date(invoicesAt).getTime();
  const balancesMs = new Date(balancesAt).getTime();
  if (!Number.isFinite(invoicesMs) || !Number.isFinite(balancesMs)) return null;
  const lag = Math.round((balancesMs - invoicesMs) / 60000);
  return lag > 0 ? lag : 0;
}

// سبب غياب فواتير زبون — بصيغة تُعرض للمستخدم بدل رسالة واحدة تخلط الأسباب.
//   no_report      : لم تصل مزامنة الفواتير إطلاقاً.
//   stale          : وصلت لكنها أقدم من دفتر الحساب، فالفاتورة الجديدة لم تدخلها بعد.
//   none_in_window : مزامنة حديثة ولا فواتير لهذا الزبون خلال نافذة التقرير.
function customerInvoicesStatus(nameOrItem) {
  const invoices = customerInvoicesFor(nameOrItem);
  const lag = invoiceSyncLagMinutes();
  if (!state.customerInvoicesReport) return { status: "no_report", invoices, lag };
  if (invoices.length) return { status: "ok", invoices, lag };
  return { status: lag !== null && lag >= 2 ? "stale" : "none_in_window", invoices, lag };
}

// نص جاهز لغياب الفواتير — مصدر واحد لكل الشاشات كي لا تتناقض الرسائل.
function customerInvoicesEmptyText(nameOrItem) {
  const { status, lag } = customerInvoicesStatus(nameOrItem);
  const windowDays = Math.max(1, Number(state.customerInvoicesReport?.summary?.periodDays || 60));
  if (status === "no_report") return "لم تصل مزامنة تفاصيل الفواتير بعد.";
  // حالة «ok»: للزبون فواتير في التقرير لكن ليس المطلوبة — تُستدعى من مسار فشل
  // التصدير، فلا يجوز أن تقول «لا توجد فواتير» وهي موجودة.
  if (status === "ok") {
    return lag !== null && lag >= 2
      ? `آخر مزامنة لتفاصيل الفواتير أقدم من دفتر الحساب بـ${lag} دقيقة، وهذه الفاتورة ليست فيها.`
      : "هذه الفاتورة غير موجودة في آخر مزامنة لتفاصيل الفواتير.";
  }
  if (status === "stale") {
    return `مزامنة تفاصيل الفواتير أقدم من دفتر الحساب بـ${lag} دقيقة — أي فاتورة أُدخلت بعدها تظهر في الحركات ولا تظهر هنا حتى المزامنة التالية.`;
  }
  if (customerInvoicesFromEdari() && !customerIdentity(nameOrItem).guid) {
    return "فواتير الإداري تُربط بالزبون بمعرّف حسابه وحده، وهذا الزبون بلا معرّف — لا تُنسب له فواتير بالاسم.";
  }
  if (customerInvoicesFromEdari()) {
    return `لا فواتير دولار لهذا الزبون في الإداري خلال آخر ${windowDays} يوماً، أو أن حسابه لم يُربط بعد بحسابه في الإداري — فواتير غير المربوطين تظهر في «الفواتير السابقة» باسمهم في الإداري.`;
  }
  return `لا توجد فواتير لهذا الزبون خلال آخر ${windowDays} يوماً.`;
}

// ═══ مرتجع المبيعات: ربط قطعي بقيده عبر er000، بلا أي تخمين ═══
//
// **العطل المُثبت (2026-09-22، قراءة من الأمين وتقرير الإنتاج):** سطر الزبون في قيد
// المرتجع يحمل BiGUID صفرياً، فكان المرتجع يُطابق بقيد دائن بفرق مبلغ أقل من 1$ ثم بالمبلغ
// وحده بلا تاريخ — فالتقط سندات قبض فعلية (قبض 20.00 مقابل مرتجع 19.80 بنفس اليوم،
// وثلاث قبضات 4.85/3.37/3.55 مقابل مرتجع 4.226) وطبعها «فاتورة مرتجع».
//
// الأمين يربط قيد كل فاتورة بها في er000. `push-customer-movements.ps1` ينقل هذا الربط
// لقيود مرتجع المبيعات وحدها في `billGuid` (سطر الدائن وسطر حسمه معاً)، ويَسِم التقرير
// بـ`summary.billLinks`. فالقاعدة هنا: المرتجع = قيد يحمل معرّف فاتورة مرتجع. لا تاريخ
// ولا مبلغ يجعل قيداً مرتجعاً، ولا يتحوّل سند قبض إلى مرتجع أبداً.
const RETURN_LINK_MARKER = "er000-return-v1";

function movementsReportLinksReturns() {
  return state.customerMovementsReport?.summary?.billLinks === RETURN_LINK_MARKER;
}

// ربط سطر حركة بمرتجع مبيعات: { guid, found } أو null. `found` فارغ حين تغيب تفاصيل
// المرتجع عن تقرير الفواتير (نافذته 60 يوماً ونافذة الحركات 92، أو تأخّر مزامنة) — وفي
// تقرير موسوم لا يحمل معرّفاً إلا قيد مرتجع، فهو مرتجع مؤكَّد بلا تفاصيل.
function movementReturnLink(movement) {
  const g = normGuid(movement?.billGuid);
  if (!g) return null;
  const found = invoiceByGuid(g);
  if (found) return found.invoice && found.invoice.isReturn ? { guid: g, found } : null;
  return movementsReportLinksReturns() ? { guid: g, found: null } : null;
}

// تصنيف قيد دائن على حساب الزبون:
//   return          — مرتجع مربوط بتفاصيله (invoice).
//   return-pending  — مرتجع مربوط، تفاصيله لم تُزامَن: لا مستند، ولا سند قبض.
//   unclassified    — لا يجوز الحكم (تقرير بلا ربط ومرتجع فعلي بنفس اليوم والمبلغ، أو
//                     مرتجع لزبون آخر): لا مستند إطلاقاً بدل مستند خاطئ.
//   invoice-discount — سطر حسم فاتورة بيع على سند قيدها نفسه (invoice): ليس سند قبض.
//   receipt         — سند قبض.
// `fromLinkedLedger`: الصف نفسه من تقرير الحركات الكامل الموسوم بالربط. العلامة وصف لصفوف
// ذلك التقرير وحده؛ صفوف `recentMovements` في تقرير الأرصدة (الاحتياط حين لا يحمل التقرير
// الكامل صفوف الزبون) لا تحمل billGuid أصلاً، فغياب معرّفها لا يعني أنها ليست مرتجعاً.
function creditMovementKind(customer, movement, fromLinkedLedger) {
  const credit = Number(movement?.credit || 0);
  if (!(credit > 0)) return { kind: "none" };
  const link = movementReturnLink(movement);
  if (link) {
    if (!link.found) return { kind: "return-pending" };
    const custGuid = customerIdentity(customer).guid;
    const invGuid = normGuid(link.found.invoice?.customerGuid) || normGuid(link.found.entry?.customerGuid);
    if (custGuid && invGuid && custGuid !== invGuid) return { kind: "unclassified" };
    return { kind: "return", invoice: link.found.invoice };
  }
  const discounted = invoiceDiscountCreditLine(customer, movement);
  if (discounted) return { kind: "invoice-discount", invoice: discounted };
  if (fromLinkedLedger === true && movementsReportLinksReturns()) return { kind: "receipt" };
  // تقرير قديم بلا ربط: التاريخ والمبلغ لا يجعلان القيد مرتجعاً، لكنهما يمنعان طبعه سند
  // قبض حين يطابق مرتجعاً فعلياً تماماً — يبقى بلا مستند حتى تصل المزامنة الجديدة.
  const d = String(movement?.date || "").slice(0, 10);
  const candidate = customerInvoicesFor(customer).some((x) => x && x.isReturn
    && String(x.date || "").slice(0, 10) === d
    && Math.abs(Number(x.total || 0) - credit) < 0.01);
  return { kind: candidate ? "unclassified" : "receipt" };
}

// نفس علامة push-customer-movements.ps1 / محرك الحد. بلاها لا نُخفي مديناً: الصف لا يحمل نوعاً.
const LINE_KINDS_MARKER = "v1";

function movementsReportHasLineKinds() {
  return state.customerMovementsReport?.summary?.lineKinds === LINE_KINDS_MARKER;
}

// تصنيف سطر مدين في لوحة الزبون. العطل (2026-10-01): كل مدين كان «فاتورة»، فظهرت
// حركة صندوق خارجة (lineKind payment_out — مدين على الزبون مقابل صندوق، والرصيد
// يرتفع) داخل الفواتير وزرّها يبحث عن فاتورة بيع. الملاحظة لا تُصنِّف. تقرير بلا
// lineKinds:v1 يُبقي السلوك السابق لأن النوع غير معروف.
//   sale         — فاتورة بيع.
//   payment-out  — دفعة نقدية من الصندوق، ليست بيعاً. تُعرض مع سندات القبض.
//   return-part  — سطر مدين من قيد مرتجع.
//   none         — ليس مديناً.
function debitMovementKind(movement, typedLedger) {
  const debit = Number(movement?.debit || 0);
  if (!(debit > 0)) return { kind: "none" };
  if (movementReturnLink(movement)) return { kind: "return-part" };
  const lineKind = String(movement?.lineKind || movement?.line_kind || "");
  if (typedLedger === true && lineKind === "payment_out" && !(Number(movement?.credit || 0) > 0)) {
    return { kind: "payment-out" };
  }
  return { kind: "sale" };
}

// مستند زر السطر المدين. payment_out صرف من الصندوق (مدين على الزبون، والرصيد يرتفع):
// سند صرف، لا فاتورة بيع ولا سند قبض. لا أصناف ولا بحث بالمبلغ. الملاحظة لا تُصنِّف.
function debitMovementDocumentType(movement, typedLedger) {
  const kind = debitMovementKind(movement, typedLedger).kind;
  if (kind === "payment-out") return "payment";
  if (kind === "sale") return "invoice";
  return null;
}

function movementDocTypeFromButton(lineKind, debit, credit) {
  return debitMovementDocumentType({
    debit,
    credit,
    lineKind: lineKind || "",
    billGuid: ""
  }, lineKind === "payment_out");
}

function customerPaymentRowAmount(row) {
  return row && row._payKind === "payment-out" ? Number(row.debit || 0) : Number(row?.credit || 0);
}

// رصيد السند من القيد المخزَّن. سند القبض يسمّي السطر «بعد الدفعة». سند الصرف
// (payment_out) يترك التسمية لقالب السند: «الرصيد بعد الصرف». ومع الرصيد المخزَّن
// يُطبع الرصيد الحالي إن وُجد تقرير محمَّل، حتى لا يُقرأ رصيد صفحة قديمة على أنه
// رصيد اللحظة.
function fillReceiptVoucherBalance(opts, item, storedDocNew) {
  if (storedDocNew !== null && Number.isFinite(storedDocNew)) {
    opts.balance = roundPrice(storedDocNew);
    if (opts.type !== "payment") opts.balanceLabel = "الرصيد بعد الدفعة";
    const current = customerBalance(item);
    if (Number.isFinite(current)) {
      opts.currentBalance = roundPrice(current);
      opts.currentBalanceAt = reportSyncedAt(state.customerBalanceReports[0]);
      // رصيد البطاقة من الأمين المجمّد يُسمّى كذلك على السند (cardBalanceLabel).
      if (balancesFromFrozenAmeen()) opts.currentBalanceLabel = cardBalanceLabel();
    }
    return opts;
  }
  opts.balance = customerBalance(item);
  opts.balanceLabel = cardBalanceLabel();
  return opts;
}

function exportMovementReceipt(base, item, amount, storedDocNew, voucherType) {
  const disbursement = voucherType === "payment";
  // دفتر الحركات بالدولار (en000). عملة عرض الزبون لا تُعيد تسمية هذه الأرقام.
  exportVoucherPdf(fillReceiptVoucherBalance(
    {
      ...base,
      type: disbursement ? "payment" : "receipt",
      cur: disbursement ? "$" : base.cur,
      customerLedger: disbursement,
      amount,
      no: docNumber(disbursement ? "PV" : "R")
    },
    item,
    storedDocNew
  ));
}

function customerReceiptDocButton(row, rowsLinked) {
  const cashOut = !!(row && row._payKind === "payment-out");
  const amount = escapeHtml(String(customerPaymentRowAmount(row)));
  const attrs = [
    `data-line-kind="${cashOut ? "payment_out" : ""}"`,
    `data-debit="${cashOut ? amount : "0"}"`,
    `data-credit="${cashOut ? "0" : amount}"`,
    `data-date="${escapeHtml(row?.date || "")}"`,
    `data-notes="${escapeHtml(row?.notes || "")}"`,
    `data-balance="${optionalDataValue(row?.balance)}"`,
    `data-balance-chrono="${optionalDataValue(row?.balanceChrono)}"`,
    `data-doc-new="${optionalDataValue(row?.docNew)}"`,
    `data-doc-prev="${optionalDataValue(row?.docPrev)}"`,
    `data-ledger-linked="${rowsLinked ? "1" : ""}"`
  ];
  const open = '<button class="button secondary mini-button" type="button" data-action="gen-movement-doc"';
  const label = cashOut ? "سند صرف PDF" : "سند قبض PDF";
  return `${open} ${attrs.join(" ")} style="margin-top:6px">📄 ${label}</button>`;
}

// سندات القبض الدائنة + حركات الصندوق الخارجة، الأحدث أولاً. بلا علامة النوع لا تُضاف
// الحركة الخارجة: تبقى في الفواتير كما كان كي لا يختفي مدين تقرير قديم.
function customerCashPaymentRows(receiptMoves, movements, typedLedger) {
  const cashOut = (Array.isArray(movements) ? movements : [])
    .filter((m) => debitMovementKind(m, typedLedger).kind === "payment-out")
    .map((m) => ({ ...m, _payKind: "payment-out" }));
  const receipts = (Array.isArray(receiptMoves) ? receiptMoves : [])
    .map((m) => ({ ...m, _payKind: "receipt" }));
  return [...receipts, ...cashOut].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
}

// سطر الحسم الدائن لفاتورة بيع. الأمين يقيّد حسم الفاتورة (TotalDisc) دائناً على الزبون
// **داخل سند قيد الفاتورة نفسه**، فهو ليس سند قبض. شاهد 2026-09-23 (فاتورة 830): مدين
// 34,360.328 ودائن 0.33 على سند واحد (docPrev 0 ← docNew 34,359.998) وبلا billGuid، لأن
// الربط القطعي محصور بالمرتجعات — فكان السطر الدائن يُعرض «دفعة: 0.33» في سندات القبض.
// الإثبات من القيد لا بالتخمين: سطر مدين بنفس التاريخ ونفس رصيدَي السند (docPrev/docNew
// يُحسبان لسند القيد كاملاً، فسند قبض مستقل لا يشاركهما)، وفاتورة بيع واحدة بقيمة ذلك
// المدين يساوي حسمُها هذا الدائن. دفعة الفاتورة (FirstPay) بنفس المبلغ تجعله مبهماً ⇒ null.
function invoiceDiscountCreditLine(customer, movement) {
  const credit = Number(movement?.credit || 0);
  if (!(credit > 0) || Number(movement?.debit || 0) > 0) return null;
  const has = (v) => v !== undefined && v !== null && v !== "";
  if (!has(movement?.docPrev) || !has(movement?.docNew)) return null;
  const moves = customerFullMovements(customer)?.movements;
  if (!Array.isArray(moves)) return null;
  const dayOf = (x) => String(x?.date || "").slice(0, 10);
  const d = dayOf(movement);
  const same = (a, b) => Math.abs(roundPrice(a) - roundPrice(b)) < 0.0005;
  const sameDoc = (a, b) => has(a) && same(a, b);
  const onSameEntry = (m) => sameDoc(m?.docPrev, movement.docPrev) && sameDoc(m?.docNew, movement.docNew);
  const isPlainDebit = (m) => Number(m?.debit || 0) > 0 && !(Number(m?.credit || 0) > 0);
  const siblings = moves.filter((m) => isPlainDebit(m) && dayOf(m) === d && onSameEntry(m) && !movementReturnLink(m));
  if (siblings.length !== 1) return null;
  const debit = Number(siblings[0].debit);
  const matchesEntry = (x) => same(x.total, debit) && same(x.discount, credit);
  const invs = customerInvoicesFor(customer).filter((x) => x && !x.isReturn && dayOf(x) === d && matchesEntry(x));
  if (invs.length !== 1 || same(invs[0].payment, credit)) return null;
  return invs[0];
}

// القيد الدائن لمرتجع بمعرّف فاتورته — على كامل تقرير الحركات لا داخل زبون بالاسم:
// المعرّف فريد، فلا يلتقط حساباً يتداخل اسمه بالبادئة. null إن غاب أو تعدّد.
function returnMovementForBill(billGuid) {
  const g = normGuid(billGuid);
  if (!g) return null;
  const items = Array.isArray(state.customerMovementsReport?.items) ? state.customerMovementsReport.items : [];
  let hit = null;
  for (const item of items) {
    for (const m of (Array.isArray(item?.movements) ? item.movements : [])) {
      if (normGuid(m?.billGuid) !== g || !(Number(m?.credit || 0) > 0)) continue;
      if (hit) return null;
      hit = { movement: m, item };
    }
  }
  return hit;
}

// أرصدة مستند المرتجع من قيده (docPrev/docNew للسند كاملاً، فيشملان سطر الحسم).
// القاعدة الوحيدة المثبتة من القيود (#32: دائن 420.02 + مدين 0.02 على الزبون):
//   الرصيد الجديد = السابق − قيمة المرتجع + حسمه
// وأي حالة لم يثبت معناها المحاسبي (دفعة/استرداد نقدي، مرتجع بلا حساب زبون، معادلة
// لا تُغلق — ومنها «الإضافة») تُطبع بلا أي سطر رصيد مع تحذير، لا بتخمين.
function returnLedgerBalances(inv, docPrev, docNew) {
  if (!inv || !inv.isReturn) return { warning: "ليس مرتجعاً." };
  if (!normGuid(inv.customerGuid)) return { warning: "مرتجع بلا حساب زبون — لا رصيد له." };
  if (Number(inv.payment || 0) > 0.009) {
    return { warning: "على المرتجع دفعة/استرداد نقدي، ودلالته المحاسبية غير مثبتة — لم يُطبع أي رصيد." };
  }
  const missing = (x) => x === undefined || x === null || x === "";
  const prev = Number(docPrev);
  const next = Number(docNew);
  if (missing(docPrev) || missing(docNew) || !Number.isFinite(prev) || !Number.isFinite(next)) {
    return { warning: "قيد المرتجع بلا أرصدة مخزَّنة — لم يُطبع أي رصيد." };
  }
  const discount = Math.max(0, Number(inv.discount || 0));
  const residual = roundPrice(prev - Number(inv.total || 0) + discount - next);
  if (Math.abs(residual) > 0.009) {
    return { warning: `رصيد المرتجع لا يُغلق مع قيمته وحسمه (فرق ${formatMoney(residual)}) — لم يُطبع أي رصيد.` };
  }
  return { prevBalance: roundPrice(prev), newBalance: roundPrice(next), discount: roundPrice(discount) };
}

function applyReturnLedger(opts, inv, docPrev, docNew) {
  const r = returnLedgerBalances(inv, docPrev, docNew);
  if (r.warning) {
    opts.ledgerWarning = r.warning;
    return opts;
  }
  opts.prevBalance = r.prevBalance;
  opts.newBalance = r.newBalance;
  if (r.discount > 0.009) opts.discount = r.discount;
  return opts;
}

// ===== فاتورة من الإداري (summary.provider = "edari"، guid "edari:<Seq>") =====
// رصيدا «قبل/بعد» يأتيان مع الفاتورة نفسها من دفتر الإداري (balanceProof = "edari_ledger"، يثبتهما المنتِج
// بأسطر قيد الفاتورة في File12n)، لا من دفتر الأمين المجمّد ولا من بطاقة زبون مطابقة بالاسم: فاتورة الإداري
// لا قيد لها في دفتر الأمين، ومطابقة الاسم قد تُلصق رصيد زبون آخر بورقة تُسلَّم للزبون.
// المعادلة يجب أن تُغلق بالأرقام نفسها التي ستُطبع، وإلا لا مستند:
//   بيع:    الجديد = السابق + القيمة − الحسم − دفعة الزبون
//   مرتجع:  الجديد = السابق − القيمة + الحسم (دفعة/استرداد على المرتجع غير مثبت المعنى ⇒ بلا رصيد، كمسار الأمين)
// بلا إثبات (unproven): الفاتورة تُصدَّر بلا أي سطر رصيد — الصمت أصدق من رقم بلا دليل.
const EDARI_BALANCE_TOLERANCE = 0.02;

function isEdariInvoice(inv) {
  return String(inv?.provider || "").toLowerCase() === "edari" || String(inv?.guid || "").toLowerCase().startsWith("edari:");
}

// رقم الأمين القديم لفاتورة منقولة: الإداري أعاد ترقيم كل المنقول، والزبون يحمل أوراقاً بأرقام الأمين.
function invoiceAmeenRefNote(inv) {
  const ref = String(inv?.ameenRef || "").trim();
  return inv?.migratedFromAmeen && ref ? ` (رقم الأمين القديم ${ref})` : "";
}

// سطر مصدر تقرير الفواتير: الإداري أم الأمين، وما لم يُربط بحساب أمين معتمد (يُعرض مستقلاً لا يُلصق بزبون آخر).
function invoicesSourceNote(report = state.customerInvoicesReport) {
  const summary = report?.summary || {};
  if (String(summary.provider || "").toLowerCase() !== "edari") return "";
  const unmapped = Array.isArray(summary.unmappedParties) ? summary.unmappedParties.length : 0;
  const nonUsd = Number(summary.excludedNonUsd || 0);
  const parts = ["المصدر: الإداري — فواتير الدولار وحدها، بأرقام الإداري."];
  if (unmapped > 0) parts.push(`${unmapped} زبون بلا ربط معتمد بحساب الأمين: فواتيرهم تظهر في هذه القائمة باسمهم في الإداري، ولا تُربط ببطاقة أي زبون آخر.`);
  if (nonUsd > 0) parts.push(`${nonUsd} فاتورة بعملة غير الدولار (مفرق الليرة) غير معروضة هنا.`);
  const nonCustomer = Number(summary.excludedNonCustomer || 0);
  if (nonCustomer > 0) parts.push(`${nonCustomer} فاتورة على حساب ليس زبوناً (صندوق مبيعات) غير معروضة هنا.`);
  return parts.join(" ");
}

function edariInvoiceDocFields(inv) {
  const total = Number(inv?.total || 0);
  const discount = Math.max(0, roundPrice(Number(inv?.discount || 0)));
  const payment = Math.max(0, roundPrice(Number(inv?.payment || 0)));
  const isRet = inv?.isReturn === true;
  const fields = {};
  if (isRet && payment > 0.009) {
    return { fields, warning: "على المرتجع دفعة/استرداد نقدي، ودلالته المحاسبية غير مثبتة — لم يُطبع أي رصيد." };
  }
  const prev = Number(inv?.prevBalance);
  const next = Number(inv?.newBalance);
  const proven = inv?.balanceProof === "edari_ledger" && Number.isFinite(prev) && Number.isFinite(next)
    && inv?.prevBalance !== null && inv?.newBalance !== null && inv?.prevBalance !== "" && inv?.newBalance !== "";
  if (!proven) {
    // غياب إثبات الرصيد لا يُبطل حسم الفاتورة ودفعتها المثبتين في رأسها: يُطبعان سطرين مستقلين بلا أي رصيد.
    if (discount > 0.009) fields.discount = discount;
    if (!isRet && payment > 0.009) fields.payment = payment;
    if (fields.discount || fields.payment) fields.headerAmountsOnly = true;
    return { fields, warning: "رصيد الحساب عند هذه الفاتورة غير مثبت من دفتر الإداري — لم يُطبع أي رصيد." };
  }
  const expected = isRet ? prev - total + discount : prev + total - discount - payment;
  if (Math.abs(expected - next) > EDARI_BALANCE_TOLERANCE) {
    return {
      fields,
      refusal: `أرصدة الفاتورة ${inv?.number || ""} في دفتر الإداري لا تُغلق مع قيمتها وحسمها ودفعتها (فرق ${formatMoney(roundPrice(next - expected))}). لم يُصدَّر أي PDF كي لا يحمل المستند رقماً خاطئاً.`
    };
  }
  fields.prevBalance = roundPrice(prev);
  fields.newBalance = roundPrice(next);
  if (discount > 0.009) fields.discount = discount;
  if (!isRet && payment > 0.009) fields.payment = payment;
  return { fields };
}

// مسار «تصدير فاتورة المرتجع» من قوائم الفواتير: قيد المرتجع بمعرّف فاتورته، ثم أرصدته.
// غيابه لا يُفسَّر بتخمين: ثلاثة أسباب مختلفة، ولكلٍّ تحذيره، وكلها بلا سطر رصيد.
function applyReturnLedgerForBill(opts, inv) {
  const hit = returnMovementForBill(inv?.guid);
  if (!hit) {
    opts.ledgerWarning = !movementsReportLinksReturns()
      ? "ربط المرتجع بقيده لم يصل بعد من مزامنة Windows."
      : (movementsReportCovers(inv?.date)
        ? "المرتجع غير مسجَّل على ذمة الزبون في دفتر الحركات، ودلالته المحاسبية غير مثبتة."
        : "تاريخ المرتجع خارج نافذة دفتر الحركات.");
    return opts;
  }
  const hitGuid = normGuid(hit.item?.customerGuid);
  const invGuid = normGuid(inv?.customerGuid);
  if (hitGuid && invGuid && hitGuid !== invGuid) {
    opts.ledgerWarning = "قيد المرتجع مسجَّل على حساب زبون آخر.";
    return opts;
  }
  return applyReturnLedger(opts, inv, hit.movement.docPrev, hit.movement.docNew);
}

// ═══ حسم أساس سعر كل سطر بمطابقة إجمالي الفاتورة (الرقم الموثوق الوحيد) ═══
//
// **العطل المُثبت (فاتورة #733 بتاريخ 2026-09-13):** عمود إجمالي السطر القادم من
// الأمين (`lineTotal`) يساوي `Price × Qty` و`Qty` بالوحدة الصغرى (كروز) بينما
// `Price` نفسه سعر الوحدة الكبرى (كرتونة) — فكرتونة واحدة سعرها 286$ طُبعت
// 14,300$ (286 × 50). فلا `lineTotal` ولا `lineTotalSource` كافيان للحكم: القيمة
// «من الأمين» نفسها مبنية على وحدة خاطئة.
//
// ولا يكفي كذلك حسم أساس واحد لكل الفاتورة: في #733 أربعة أسطر مسعّرة بالكرتونة
// وسطر واحد (غلواز قصير أصفر، 8.04$ سعر الكروز) مسعّر بالكروز، فلا مجموع
// `price × qty` ولا مجموع `price × qtyUnits` يطابق الإجمالي 1163.6$ — الخلطة
// وحدها تطابقه (286 + 290 + 308 + 159 + 120.6).
//
// لذلك لكل سطر مرشّحان فقط، `price × qty` (أساس الكروز) و`price × qtyUnits`
// (أساس الكرتونة)، ونبحث عن التوزيع الذي مجموعه يساوي إجمالي الفاتورة. التطابق
// دليل حسابي على الأساس، ولا يعتمد على اسم صنف ولا على استثناء لصنف بعينه.
//
// **قيس على بيانات الجهاز الحقيقية** (آخر تقرير `ameen_customer_invoices`، 669
// فاتورة): 308 فاتورة مجموع `lineTotal` فيها يطابق الإجمالي فتبقى كما هي بلا
// مساس، و361 لا تطابق — منها 162 يحسمها أساس واحد و199 تحتاج الخلطة. والـ361
// كلها فُحصت سطراً بسطر بالكود الحقيقي: 361 توزيعاً، 358 منها مجموعه مضبوط
// تماماً و3 داخل هامش التقريب (أسوأ فرق 0.022$)، و351 بحلٍّ وحيد. ولا سطر واحد
// قيمته أكبر من إجمالي فاتورته، وسعر الوحدة المعروض × الكمية المعروضة = قيمة
// السطر في كل سطر. وفروق المجموع في البيانات كلها إما صفر/تقريب أو انفجار وحدة؛
// ولا فاتورة واحدة فرقها حسم رأس فاتورة (الثلاث الملتبسة #373 و#187 و#330 فرق
// كل منها يساوي بالضبط مجموع فروق أسطرها المقروءة بالوحدة الخطأ).
//
// هامش التطابق يتبع خطأ التمثيل لا نسبة من الإجمالي: `qtyUnits` مدوّرة إلى ثلاث
// خانات في أداة الرفع، فخطؤها الأقصى لكل سطر 0.0005 × السعر.
function invoiceBasisTolerance(lines) {
  let sumPrice = 0;
  for (const line of lines) sumPrice += Math.abs(Number(line?.price || 0));
  return Math.max(0.05, 0.0006 * sumPrice);
}

// قيمتا السطر الممكنتان. `switchable = false` يعني لا خيار (كمية بوحدة واحدة فقط،
// أو سعر صفر، أو معامل وحدة = 1) فيُثبَّت السطر على قيمته الوحيدة ولا يدخل البحث.
function invoiceLineCandidates(line) {
  const price = Number(line?.price || 0);
  const qty = Number(line?.qty || 0);
  const qtyUnits = Number(line?.qtyUnits || 0);
  const unit1 = price * qty;
  const unit2 = price * qtyUnits;
  return {
    unit1,
    unit2,
    hasUnit1: qty > 0,
    hasUnit2: qtyUnits > 0,
    switchable: qty > 0 && qtyUnits > 0 && Math.abs(unit1 - unit2) > 1e-9
  };
}

// سقف خطوات البحث. البحث مقلّم بالفروق مرتّبةً تنازلياً وبمجاميع اللاحقة، فينتهي
// عملياً بمئات الخطوات (180 فاتورة حقيقية في 30 مللي ثانية)؛ السقف حماية من
// فاتورة شاذة لا أكثر، وتجاوزه يعني «لا حكم» فيبقى السلوك القديم.
const INVOICE_BASIS_SEARCH_BUDGET = 200000;

// «مضبوط» = نصف قرش. المبالغ بثلاث خانات عشرية، فأي فرق أصغر خطأ عائم لا أكثر.
const INVOICE_BASIS_EXACT_TOLERANCE = 0.005;

// الخطة محسوبة لكل مصفوفة أسطر مرة واحدة: مسارات الطباعة تبني كائن فاتورة جديداً
// لكل سطر (`{ total, lines }` داخل `map`) بينما مصفوفة الأسطر نفسها ثابتة.
const INVOICE_BASIS_PLAN_CACHE = new WeakMap();

// خطة أساس أسطر الفاتورة (`Map` من السطر إلى "unit1"/"unit2"/"stored")، أو `null`
// حين لا حكم قاطع فيبقى السلوك القديم كما هو تماماً.
//
// «لا حكم» يعني أحد ثلاثة: لا إجمالي موثوق للفاتورة، أو مجموع القيم المخزَّنة
// يطابق الإجمالي أصلاً (فالمخزَّن موثوق ولا سبب لتجاهله)، أو لا يوجد توزيع
// مرشّحات يطابق الإجمالي. لا يُخمَّن أساس بلا مطابقة.
//
// حين يطابق أكثر من توزيع (10 فواتير من 361) نختار الوحيد المحسوم ترتيبياً:
// الأسطر ذات الفرق الأكبر بين المرشّحين تُقرأ بأساس الكرتونة.
//
// **تحقّق مستقل على لائحة الأسعار المعتمدة** (`approved_price_items`): سعر السطر
// يطابق `unit1_price` أو `unit2_price` وبينهما معامل 10–50، فاللائحة أوراكل
// مستقل تماماً عن الحساب. على مواضع التأرجح الفعلية في الفواتير العشر (202 سطراً):
// 201 سطراً أساسه المطبَّق يطابق اللائحة، صفر مخالف، وسطر واحد بلا حكم صريح
// («مزايا سبيشل مكس» في #163: سعره 10$ مقابل `unit1_price = 5.917` و
// `unit2_price = 142` — أقرب إلى الكروز بـ8.4 أضعاف لكن خارج نطاق التأكيد
// الصارم). وخطة اللائحة نفسها تُجمِّع إلى إجمالي الفاتورة بالضبط في 8 من الـ10
// (والاثنتان الباقيتان فيهما سطر بلا سجل في اللائحة إطلاقاً).
function invoiceLineBasisPlan(inv) {
  const lines = Array.isArray(inv?.lines) ? inv.lines : null;
  const total = Number(inv?.total || 0);
  if (!lines || !lines.length || !(total > 0)) return null;
  const cached = INVOICE_BASIS_PLAN_CACHE.get(lines);
  if (cached && cached.total === total) return cached.plan;
  const plan = computeInvoiceLineBasisPlan(lines, total);
  INVOICE_BASIS_PLAN_CACHE.set(lines, { total, plan });
  return plan;
}

function computeInvoiceLineBasisPlan(lines, total) {
  const tol = invoiceBasisTolerance(lines);

  // مجموع القيم المخزَّنة يطابق الإجمالي ⇒ المخزَّن موثوق لهذه الفاتورة فلا نمسّها.
  // يشترط أن يحمل **كل** سطر قيمة مخزَّنة، وإلا فالمجموع منقوص ومقارنته بلا معنى.
  // الصفر قيمة مخزَّنة صحيحة لا قيمة غائبة: بيانات الجهاز فيها أسطر سعرها صفر
  // (`price = 0`) وقيمتها صفر، ورفضها يُخرج فاتورة سليمة كاملةً من هذه البوابة
  // ويرميها في البحث بلا سبب (فاتورة #102 مثلاً: مجموعها المخزَّن يطابق إجماليها
  // 522.633$ بالضبط وفيها سطر صفري واحد).
  let storedSum = 0;
  let storedComplete = true;
  for (const line of lines) {
    const stored = Number(line?.lineTotal);
    if (!Number.isFinite(stored) || stored < 0) { storedComplete = false; break; }
    storedSum += stored;
  }
  if (storedComplete && Math.abs(storedSum - total) <= tol) return null;

  // كل سطر قابل للتبديل يبدأ بأساس الكرتونة، والمثبَّت يأخذ قيمته الوحيدة. ثم
  // نبحث عن مجموعة الأسطر التي تُقرأ بأساس الكروز فيطابق المجموع الإجمالي.
  const basis = new Map();
  const buckets = new Map();
  let base = 0;
  for (const line of lines) {
    // سطر بوحدة إدخال صريحة قيمته معروفة يقيناً: يدخل المجموع ثابتاً ولا يدخل البحث.
    const explicit = invoiceLineInputUnit(line);
    if (explicit) {
      basis.set(line, "explicit");
      base += Number(line?.price || 0) * Number(line?.qty || 0) / explicit.factor;
      continue;
    }
    const candidates = invoiceLineCandidates(line);
    if (!candidates.switchable) {
      if (candidates.hasUnit2) { basis.set(line, "unit2"); base += candidates.unit2; }
      else if (candidates.hasUnit1) { basis.set(line, "unit1"); base += candidates.unit1; }
      // سطر بلا كمية بأي وحدة: لا مرشّح محسوب له، فتبقى قيمته المخزَّنة كما هي.
      else { basis.set(line, "stored"); base += Number(line?.lineTotal || 0); }
      continue;
    }
    basis.set(line, "unit2");
    base += candidates.unit2;
    // الأسطر المتطابقة في المرشّحين تُجمَّع: أيّها يُقرأ بالكروز لا يغيّر المجموع،
    // فالبحث على «كم سطراً من المجموعة» لا «أيّ سطر» — يقلّص البحث ويمنع تعدّد
    // حلول لا فرق بينها إلا تبديل مواضع متكافئة.
    const key = `${candidates.unit1.toFixed(6)}|${candidates.unit2.toFixed(6)}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.lines.push(line);
    else buckets.set(key, { delta: candidates.unit1 - candidates.unit2, lines: [line] });
  }

  const target = total - base;
  if (Math.abs(target) <= tol) return basis;

  const groups = [...buckets.values()].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const count = groups.length;
  if (!count) return null;

  // حدّا ما تستطيعه المجموعات المتبقية، للتقليم: لا معنى لمتابعة فرع المتبقّي فيه
  // خارج مدى مجاميعها الممكنة.
  const suffixMax = new Array(count + 1).fill(0);
  const suffixMin = new Array(count + 1).fill(0);
  for (let i = count - 1; i >= 0; i -= 1) {
    const span = groups[i].delta * groups[i].lines.length;
    suffixMax[i] = suffixMax[i + 1] + Math.max(0, span);
    suffixMin[i] = suffixMin[i + 1] + Math.min(0, span);
  }

  const picks = new Array(count).fill(0);
  let steps = 0;
  const searchWithin = (limit) => {
    const walk = (index, remaining) => {
      steps += 1;
      if (steps > INVOICE_BASIS_SEARCH_BUDGET) return "budget";
      if (Math.abs(remaining) <= limit) return "found";
      if (index >= count) return null;
      if (remaining > suffixMax[index] + limit || remaining < suffixMin[index] - limit) return null;
      const group = groups[index];
      for (let taken = 0; taken <= group.lines.length; taken += 1) {
        picks[index] = taken;
        const outcome = walk(index + 1, remaining - group.delta * taken);
        if (outcome) return outcome;
      }
      picks[index] = 0;
      return null;
    };
    return walk(0, target);
  };

  // التوزيع المضبوط أولاً، وهامش التقريب احتياطاً فقط.
  //
  // **العطل الذي يعالجه (فاتورة #698، 57 سطراً):** الهامش يكبر بعدد الأسطر
  // (0.0006 × مجموع الأسعار = 3.644$ هنا)، فقَبِل أول توزيع يقع داخله وكان
  // بعيداً 3.234$ عن الإجمالي — رغم وجود توزيع مضبوط تماماً. نتيجته أن سطر «تي
  // اس سليم فضي» (سعره 3.3$ سعر كروز) قُرئ كرتونةً فصارت قيمته 0.066$ بدل 3.3$.
  // تحقّق على لائحة الأسعار المعتمدة: `unit1_price = 3.3` و`unit2_price = 165`.
  // فالهامش يُسمح به حين لا يوجد توزيع مضبوط (تقريب `qtyUnits` إلى ثلاث خانات
  // يمنع التطابق التام في أصناف معاملها 12 أو 24)، لا قبل أن يُجرَّب المضبوط.
  let outcome = searchWithin(INVOICE_BASIS_EXACT_TOLERANCE);
  if (outcome !== "found" && outcome !== "budget" && tol > INVOICE_BASIS_EXACT_TOLERANCE) {
    picks.fill(0);
    outcome = searchWithin(tol);
  }
  if (outcome !== "found") return null;

  groups.forEach((group, index) => {
    for (let i = 0; i < picks[index]; i += 1) basis.set(group.lines[i], "unit1");
  });
  return basis;
}

// وحدة إدخال السطر الصريحة من الأمين، أو `null` حين لا تكون متاحة أو صالحة.
//
// مُثبتة قراءةً على AmnDb002 (2026-09-27): `bi000.Unity` رقم الوحدة التي أُدخل بها السطر
// (1 = `unit1`، 2 = `unit2`، 3 = `unit3`)، و`Qty` مخزَّنة دائماً بالوحدة الأولى، و`Price`
// سعر الوحدة التي يحددها `Unity`. فالكمية المعروضة `qty ÷ factor`، والسعر `price` كما هو،
// والقيمة `price × qty ÷ factor`. طابقت `bu000.Total` في 200/200 فاتورة بيع حديثة، و24 منها
// تخلط الوحدتين في الفاتورة نفسها — فالوحدة لكل سطر، ولا أساس سعر واحد للفاتورة.
//
// فاتورة 830 شاهدها: «دفيدوف سليم غولد» 10 كروز × 22$ للكروز = 220 (Unity = 1)، كانت
// تُطبع 0.333 كرتونة × 22 $ / كرتونة = 7.326 لأن التخمين قرأ سعر الكروز سعرَ كرتونة.
//
// الأسطر القديمة (رُفعت قبل `inputUnit`) ترجع `null` فتبقى على منطق التخمين كما هو.
// ووحدة ثانية أو ثالثة بلا اسم أو بمعامل غير موجب لا تُقبل: القسمة عليها تختلق كمية.
function invoiceLineInputUnit(line) {
  const index = Number(line?.inputUnit);
  if (index === 1) return { index, unit: String(line?.unit1 || "").trim(), factor: 1 };
  if (index !== 2 && index !== 3) return null;
  const unit = String((index === 2 ? line?.unit2 : line?.unit3) || "").trim();
  const factor = Number(index === 2 ? line?.unit2Fact : line?.unit3Fact);
  if (!unit || !Number.isFinite(factor) || !(factor > 0)) return null;
  return { index, unit, factor };
}

// قيمة السطر الفعلية، عموداً مستقلاً عن سعر الوحدة.
// **العطل الأول الذي عالجه هذا العمود:** المستند كان يعرض «سعر الوحدة» وحده، وهو
// سعر الوحدة الكبرى (سعر الكرتونة 403)، فيُقرأ على أنه قيمة السطر. نصف كرتونة
// قيمتها 201.50 لا 403. السعر يبقى سعر وحدة، والقيمة تصير عموداً مستقلاً.
//
// ترتيب مصادر القيمة بعد إصلاح #733 (2026-09-13):
//   1) خطة الفاتورة (`invoiceLineBasisPlan`) حين تكون قاطعة — وهي وحدها المسنودة
//      بمطابقة إجمالي الفاتورة، الرقم الموثوق الوحيد من الأمين.
//   2) القيمة المخزَّنة `stored` (Qty × Price كما سجّله الأمين لهذا السطر) حين لا
//      خطة: هي محسوبة سطراً بسطر بخلاف `invoicePriceBasis` التي تحسم أساساً
//      واحداً لكل الفاتورة وقد تُخطئ سطراً أساسه مختلف عن غالبية الفاتورة.
//   3) إعادة الحساب حسب `invoicePriceBasis` حين لا خطة ولا قيمة مخزَّنة موثوقة.
//
// `stored` ليس مصدر حقيقة مطلقاً: الخطة تتقدّم عليه لأن العمود القادم من الأمين قد
// يكون هو نفسه `Price × Qty` بوحدتين مختلطتين (تفصيل العطل فوق `invoiceBasisTolerance`).
//
// لكن حين `line.lineTotalSource === "derived"` فإن `stored` ليس إجمالياً
// حقيقياً من الأمين، بل Qty×Price محسوبة بأداة الرفع نفسها كـfallback (حين لا
// يوجد عمود إجمالي على bi000 بمخطط الأمين لهذا التنصيب) — وهي إذن مطابقة
// حسابياً لـprice×qty بالتعريف، بصرف النظر عن كون `Price` فعلياً سعر الوحدة1
// أو الوحدة2. الثقة بها هنا تُعيد بالضبط العطل الذي يعالجه هذا الملف (قيمة
// سطر مبنية على سعر الوحدة الخطأ)، فلا نستخدمها ونعيد الحساب حسب أساس السعر
// الصحيح (`invoicePriceBasis`) كما لو لم تكن `stored` موجودة أصلاً. الفواتير
// القديمة بلا `lineTotalSource` (رُفعت قبل إضافة هذا الحقل) تبقى كما كانت:
// `stored` يُعتمَد مباشرة، توافقاً رجعياً.
//
// **وحدة الإدخال الصريحة تتقدّم على كل ما سبق** (`invoiceLineInputUnit`): حين يحمل
// السطر `inputUnit` لا يبقى شيء يُخمَّن، وكل المسارات أعلاه احتياط للأسطر القديمة وحدها.
function invoiceLineTotalValue(line, inv) {
  const price = Number(line?.price || 0);
  const qty = Number(line?.qty || 0);
  const qtyUnits = Number(line?.qtyUnits || 0);
  const stored = Number(line?.lineTotal || 0);
  const source = line?.lineTotalSource;
  const explicit = invoiceLineInputUnit(line);
  if (explicit) return roundPrice(price * qty / explicit.factor);
  // خطة الفاتورة أولاً: هي الحكم الوحيد المسنود بمطابقة إجمالي الفاتورة، فتتقدّم
  // على القيمة المخزَّنة (التي قد تكون هي نفسها محسوبة بالوحدة الخطأ).
  const planned = invoiceLineBasisPlan(inv)?.get(line);
  if (planned === "unit1") return roundPrice(price * qty);
  if (planned === "unit2") return roundPrice(price * qtyUnits);
  if (stored > 0 && source !== "derived") return roundPrice(stored);
  if (inv && qtyUnits > 0 && invoicePriceBasis(inv) === "unit2") {
    return roundPrice(price * qtyUnits);
  }
  return roundPrice(price * qty);
}

function invoiceLineValueText(line, inv) {
  const value = invoiceLineTotalValue(line, inv);
  return value > 0 ? formatMoney(value) : "—";
}

// كمية سطر الفاتورة أجزاءً مفصولة (نفضّل الوحدة الأكبر إن وُجدت): القيمة ووحدتها،
// ثم قيمة التوضيح ووحدته. القواعد هي نفسها التي كانت في `invoiceLineQty` حرفاً بحرف
// — لم يتغيّر شرط ولا تحويل ولا معامل، إنما فُصل الناتج كي يستطيع قالب الفاتورة
// رسم كل جزء في عنصر مستقل. السبب في `scripts/check-invoice-quantity-render.mjs`:
// محرّك الرسم على الهاتف يعيد ترتيب أي عقدة نصّية تخلط رقماً وعربياً.
// كمية الوحدة الصغرى الكسرية (الأمين يسجّل العلب المفردة أعشارَ كروز: 107.6) تُعرض
// بوحدتها كما هي؛ تحويلها يطبع كسر كرتونة لا معنى له (2.152). مرتجع #37 على iPhone.
// قاعدة واحدة للكمية (`invoiceLineQtyParts`) وللسعر (`invoiceLinePrice`) كي تتبع وحدةُ
// السعر وحدةَ الكمية المعروضة.
function invoiceLineFractionalUnit1(line) {
  const qty = Number(line?.qty || 0);
  return qty > 0 && Boolean(String(line?.unit1 || "").trim()) && Math.abs(qty - Math.round(qty)) > 1e-9;
}

function invoiceLineQtyParts(line) {
  const u1 = String(line?.unit1 || "").trim();
  const u2 = String(line?.unit2 || "").trim();
  const qty = Number(line?.qty || 0);
  const qtyUnits = Number(line?.qtyUnits || 0);
  // الوحدة التي بِيع بها السطر فعلاً، وكمية الوحدة الأولى توضيحاً حين تختلف عنها.
  const explicit = invoiceLineInputUnit(line);
  if (explicit && qty > 0) {
    const hasDetail = explicit.index !== 1 && Boolean(u1) && u1 !== explicit.unit;
    return {
      value: formatMoney(roundPrice(qty / explicit.factor)),
      unit: explicit.unit,
      detailValue: hasDetail ? formatMoney(qty) : "",
      detailUnit: hasDetail ? u1 : ""
    };
  }
  if (qtyUnits > 0 && u2 && !invoiceLineFractionalUnit1(line)) {
    const hasDetail = qty > 0 && u1 && (qty !== qtyUnits || u1 !== u2);
    return {
      value: formatMoney(qtyUnits),
      unit: u2,
      detailValue: hasDetail ? formatMoney(qty) : "",
      detailUnit: hasDetail ? u1 : ""
    };
  }
  if (qty > 0) return { value: formatMoney(qty), unit: u1, detailValue: "", detailUnit: "" };
  return { value: "—", unit: "", detailValue: "", detailUnit: "" };
}

// كمية سطر الفاتورة بشكل مقروء (نفضّل الوحدة الأكبر إن وُجدت).
// النص المسطّح كما كان تماماً — تستعمله الشاشة والقالب القديم (المرتجع والسندان).
function invoiceLineQty(line) {
  const p = invoiceLineQtyParts(line);
  const main = `${p.value} ${p.unit}`.trim();
  return p.detailValue ? `${main} (${p.detailValue} ${p.detailUnit})` : main;
}

// الأمين يسجّل سعر السطر بحسب طريقة إدخال الفاتورة: بعض الفواتير أسعارها للكرتونة
// وبعضها للكروز (الوحدة الأساسية) — يختلف من فاتورة لأخرى. نحسم أساس السعر لكل فاتورة
// بمطابقة مجموع (السعر × الكمية) بكلا الأساسين مع إجمالي الفاتورة (الرقم الموثوق من الأمين):
// الأقرب للإجمالي هو الأساس الصحيح. يرجع "unit1" (كروز) أو "unit2" (كرتونة/شرحة/طرد).
function invoicePriceBasis(inv) {
  const lines = Array.isArray(inv?.lines) ? inv.lines : [];
  const total = Number(inv?.total || 0);
  if (!(total > 0) || !lines.length) return "unit2";
  let sumBase = 0, sumUnits = 0;
  for (const l of lines) {
    const p = Number(l?.price || 0);
    sumBase += p * Number(l?.qty || 0);
    sumUnits += p * Number(l?.qtyUnits || 0);
  }
  return Math.abs(sumBase - total) <= Math.abs(sumUnits - total) ? "unit1" : "unit2";
}

// أساس سعر هذا السطر بعينه (وليس الفاتورة كلها): نقارن القيمة المخزَّنة من
// الأمين (`stored`) مع price×qty (أساس unit1/كروز) ومع price×qtyUnits (أساس
// unit2/كرتونة-شرحة) ونختار الأقرب. الأساس قد يختلف من سطر لآخر ضمن نفس
// الفاتورة (بعض الأصناف كرتونة كاملة، وبعضها كمية جزئية بسعر الكروز)، لذا لا
// يصح تعميم أساس واحد (`invoicePriceBasis`) على كل الأسطر. تعيد "unit1"،
// "unit2"، أو null حين لا تتوفر قيمة مخزَّنة موثوقة للمقارنة.
//
// `line.lineTotalSource === "derived"` يعني أن `stored` مُصنَّعة بأداة الرفع
// نفسها كـQty×Price (fallback عند غياب عمود إجمالي حقيقي على bi000)، لا
// إجمالياً حقيقياً من الأمين. في هذه الحالة ستكون `diffBase` صفراً دائماً
// بالتعريف (لأن stored = price×qty أصلاً)، ما يفرض "unit1" زوراً على كل سطر
// كهذا بصرف النظر عن وحدته الحقيقية — فنعيد null صراحةً لنترك الحسم لأساس
// الفاتورة العام (`invoicePriceBasis`) بدل الوثوق بمقارنة لا معنى لها.
function invoiceLineBasis(line) {
  if (line?.lineTotalSource === "derived") return null;
  const price = Number(line?.price || 0);
  const stored = Number(line?.lineTotal || 0);
  if (!(price > 0) || !(stored > 0)) return null;
  const qty = Number(line?.qty || 0);
  const qtyUnits = Number(line?.qtyUnits || 0);
  const diffBase = qty > 0 ? Math.abs(price * qty - stored) : Infinity;
  const diffUnits = qtyUnits > 0 ? Math.abs(price * qtyUnits - stored) : Infinity;
  if (!Number.isFinite(diffBase) && !Number.isFinite(diffUnits)) return null;
  return diffBase <= diffUnits ? "unit1" : "unit2";
}

// سعر الوحدة معروضاً دائماً بالوحدة الكبرى (كرتونة/شرحة/طرد): إن كان أساس سعر
// هذا السطر تحديداً هو الكروز نضرب بمعامل الوحدة (كمية الكروز ÷ كمية الكراتين
// لنفس السطر)، وإلا نعرضه كما هو. نفضّل `invoiceLineBasis` (حسم لكل سطر على
// حدة) على `invoicePriceBasis` (حسم لكل الفاتورة)، ولا نلجأ للأخيرة إلا حين
// لا توجد قيمة مخزَّنة لهذا السطر تحديداً للمقارنة عليها. نواة حسم الوحدة
// رقماً — مصدر واحد لكل من يحتاج سعر سطر الفاتورة (العرض في كشف الحساب،
// وآخر سعر للزبون في بطاقة الصنف). تعيد { price, unit, converted } أو null.
function invoiceLineUnitPrice(line, inv) {
  const price = Number(line?.price || 0);
  if (!(price > 0)) return null;
  const u1 = String(line?.unit1 || "").trim();
  const u2 = String(line?.unit2 || "").trim();
  const qty = Number(line?.qty || 0);
  const qtyUnits = Number(line?.qtyUnits || 0);
  // وحدة الإدخال الصريحة: السعر سعرها كما سجّله الأمين، بلا تحويل ولا تخمين.
  const explicit = invoiceLineInputUnit(line);
  if (explicit) return { price, unit: explicit.unit, converted: false };
  const factor = qty > 0 && qtyUnits > 0 ? qty / qtyUnits : 0;
  // خطة الفاتورة تتقدّم على `invoiceLineBasis`: الأخيرة تحسم من القيمة المخزَّنة،
  // وحين لا تطابق القيم المخزَّنة إجمالي الفاتورة فهي ليست دليلاً — الوثوق بها هنا
  // يطبع 14,300$ «سعر الكرتونة» بدل 286$ في فاتورة #733.
  const planned = invoiceLineBasisPlan(inv)?.get(line);
  const basis = (planned === "unit1" || planned === "unit2" ? planned : null)
    || invoiceLineBasis(line)
    || (inv ? invoicePriceBasis(inv) : "unit2");
  if (u2 && factor > 0 && basis === "unit1") {
    return { price: roundPrice(price * factor), unit: u2, converted: true };
  }
  return { price, unit: qtyUnits > 0 && u2 ? u2 : u1, converted: false };
}

function invoiceLinePrice(line, inv) {
  const resolved = invoiceLineUnitPrice(line, inv);
  if (!resolved) return "—";
  let { price, unit } = resolved;
  // الكروز الكسري يُطبع بالكروز (`invoiceLineFractionalUnit1`)، فسعر الكرتونة بجانبه لا
  // يطابق ضربُه القيمة (107.6 كروز × 640 $ / كرتونة). نعرض سعر الكروز لنفس السطر. عرض فقط:
  // `invoiceLineUnitPrice` والقيمة (`invoiceLineValueText`) كما هما. مرتجع #37، Codex على #264.
  const u1 = String(line?.unit1 || "").trim();
  const qtyUnits = Number(line?.qtyUnits || 0);
  if (!invoiceLineInputUnit(line) && invoiceLineFractionalUnit1(line) && qtyUnits > 0 && unit !== u1) {
    price = roundPrice(resolved.converted ? Number(line.price) : resolved.price * qtyUnits / Number(line.qty));
    unit = u1;
  }
  return `${formatMoney(price)} $${unit ? " / " + unit : ""}`;
}

async function loadCustomerCreditLimits() {
  try {
    state.customerLimitError = null;
    if (dataStore.isConfigured() && !state.session) {
      state.customerCreditLimits = [];
      return;
    }
    state.customerCreditLimits = dataStore.listCustomerCreditLimits
      ? await dataStore.listCustomerCreditLimits()
      : [];
  } catch (error) {
    // **لا نمسح الحدود المحمَّلة عند فشل التحديث.** مسحها يجعل كل زبون يظهر
    // «بلا حد»، فتختفي تنبيهات التجاوز والاقتراب من شاشة الزبائن ومن لوحة
    // القيادة معاً — وهو غياب لا يميّزه الناظر عن «لا حدود مضبوطة أصلاً».
    // الاحتفاظ بآخر نسخة ناجحة يُبقي التنبيه قائماً، ولافتة الخطأ أعلى الشاشة
    // تقول صراحةً إن الأرقام قد تكون قديمة.
    state.customerLimitError = safeErrorMessage(error);
  }
}

async function loadApprovedPriceItems() {
  try {
    state.approvedPriceError = null;
    if (dataStore.isConfigured() && !state.session) {
      state.approvedPriceItems = [];
      return;
    }
    state.approvedPriceItems = dataStore.listApprovedPriceItems ? await dataStore.listApprovedPriceItems() : [];
  } catch (error) {
    state.approvedPriceItems = [];
    state.approvedPriceError = safeErrorMessage(error);
  }
  await loadBulletinClassifications();
  await loadBulletinVisibility();
  await loadEdariPriceSync();
  // لائحة الأسعار احتياط دليل المواد للفواتير الفورية: وصولها يعيد الدمج فوراً.
  await loadLiveInvoices();
}

// ── حالة مزامنة الأسعار إلى الإداري (الهجرة 50) ─────────────────────────────────────────────────
// شارة صغيرة على بطاقة التسعير فقط حين يوجد سطر للمادة خلال 30 يوماً: تمت / بانتظار / تعذرت.
// null = الدالة غير متاحة (قبل الهجرة أو غير موظف) ⇒ لا شارة، ويبقى شريط الأمين القديم كما هو.
async function loadEdariPriceSync() {
  const rows = dataStore.listEdariPriceSyncStatus ? await dataStore.listEdariPriceSyncStatus() : null;
  state.edariPriceSync = Array.isArray(rows)
    ? new Map(rows.map((r) => [String(r.item_guid || "").toUpperCase(), r]))
    : null;
  return state.edariPriceSync;
}

const EDARI_SYNC_REASONS = Object.freeze({
  EXCLUDED_BY_OWNER: "مستثناة من الكتابة بقرار المالك",
  FACTOR_MISMATCH: "عامل التحويل في الموقع يختلف عن الإداري",
  ITEM_NOT_FOUND: "المادة غير موجودة في الإداري",
  NO_IDENTITY: "المادة بلا رمز في الموقع",
  CURRENCY_MISMATCH: "عملة المبيع في الإداري ليست الدولار",
  READBACK_MISMATCH: "القيمة في الإداري لم تطابق بعد الكتابة",
  EDARI_READ: "تعذّر الوصول إلى الإداري، ستُعاد المحاولة تلقائياً"
});

function edariSyncReason(error) {
  const text = String(error || "");
  const key = Object.keys(EDARI_SYNC_REASONS).find((k) => text.includes(k));
  return key ? EDARI_SYNC_REASONS[key] : text;
}

function pricingEdariSyncLine(item) {
  if (!(state.edariPriceSync instanceof Map)) return "";
  const guid = String(item.approvedPrice?.itemGuid || item.itemGuid || "").toUpperCase();
  const row = guid ? state.edariPriceSync.get(guid) : null;
  if (!row) return "";
  if (row.status === "synced") {
    return `<small class="muted" title="${escapeHtml(row.processed_at ? `آخر مزامنة: ${formatDateTime(row.processed_at)}` : "")}">✅ تمت المزامنة مع الإداري</small>`;
  }
  if (row.status === "pending") {
    const reason = row.last_error ? ` — ${edariSyncReason(row.last_error)}` : "";
    return `<small class="muted">⏳ بانتظار المزامنة مع الإداري${escapeHtml(reason)}</small>`;
  }
  return `<small style="color:var(--danger)">⚠️ تعذرت المزامنة مع الإداري${row.status === "partial" ? " جزئياً" : ""}: ${escapeHtml(edariSyncReason(row.last_error))}</small>`;
}

// بعد حفظ سعر: تُقرأ الحالة كل 3 ثوانٍ حتى لا يبقى المحفوظ معلّقاً (حد أقصى دقيقتان)، وتُرسم الصفحة عند التغيّر فقط.
let edariSyncFollowTimer = null;
function followEdariPriceSync(guids, startedAt = Date.now()) {
  const keys = (guids || []).map((g) => String(g || "").toUpperCase()).filter(Boolean);
  if (!keys.length || !(state.edariPriceSync instanceof Map)) return;
  if (edariSyncFollowTimer) clearTimeout(edariSyncFollowTimer);
  edariSyncFollowTimer = setTimeout(async () => {
    edariSyncFollowTimer = null;
    const before = keys.map((k) => state.edariPriceSync?.get(k)?.status || "").join(",");
    await loadEdariPriceSync();
    const now = keys.map((k) => state.edariPriceSync?.get(k)?.status || "").join(",");
    if (now !== before && state.route === "pricing") render();
    const stillPending = keys.some((k) => { const st = state.edariPriceSync?.get(k)?.status; return !st || st === "pending"; });
    if (stillPending && Date.now() - startedAt < 120000) followEdariPriceSync(keys, startedAt);
  }, 3000);
}

// تصحيحات تصنيف النشرة: فشل التحميل لا يُسقط الصفحة — يبقى التصنيف على
// التصحيحات المؤكدة المثبّتة وقاعدة الاسم، ويُعلن السبب في قسم الوزاري.
async function loadBulletinClassifications() {
  if (!dataStore.listItemBulletinClassifications || (dataStore.isConfigured() && !state.session)) {
    state.bulletinClassifications = [];
    state.bulletinClassificationsStatus = "idle";
    state.bulletinClassificationsError = null;
    return;
  }
  try {
    const result = await dataStore.listItemBulletinClassifications();
    state.bulletinClassifications = result.rows || [];
    state.bulletinClassificationsStatus = result.available === false ? "not_installed" : "ok";
    state.bulletinClassificationsError = null;
  } catch (error) {
    state.bulletinClassifications = [];
    state.bulletinClassificationsStatus = "error";
    state.bulletinClassificationsError = safeErrorMessage(error);
  }
}

// ظهور الأصناف في نشرة الأسعار: فشل التحميل لا يُسقط الصفحة، والسبب يظهر في
// رسالة الخطأ. فشل التحديث يُبقي آخر حالة مقروءة بنجاح: مسحها كان يعرض كل صنف
// مخفي «ظاهر للزبائن» كذباً. وإن لم تنجح أي قراءة بعد فالكل ظاهر (الافتراضي).
// الرقم المتسلسل يمنع قراءة بدأت قبل حفظٍ ووصلت بعده من إرجاع الحالة القديمة.
let bulletinVisibilitySeq = 0;
async function loadBulletinVisibility() {
  const seq = ++bulletinVisibilitySeq;
  if (!dataStore.listItemBulletinVisibility || (dataStore.isConfigured() && !state.session)) {
    state.bulletinVisibility = [];
    state.bulletinVisibilityStatus = "idle";
    state.bulletinVisibilityError = null;
    return;
  }
  try {
    const result = await dataStore.listItemBulletinVisibility();
    if (seq !== bulletinVisibilitySeq) return;
    state.bulletinVisibility = result.rows || [];
    state.bulletinVisibilityStatus = result.available === false ? "not_installed" : "ok";
    state.bulletinVisibilityError = null;
  } catch (error) {
    if (seq !== bulletinVisibilitySeq) return;
    state.bulletinVisibilityStatus = "error";
    state.bulletinVisibilityError = safeErrorMessage(error);
  }
}

// نسخة محلية موثوقة من نافذة bulletin_hidden_items_feed العامة — بنفس منطق
// ذاكرة التخزين المؤقت لمولّد النشرات المستقل (scripts/generate-price-lists.mjs)
// حرفياً: نجاح القراءة يُحدّث النسخة المحفوظة، وفشلها يرتدّ إليها إن كانت أحدث
// من 14 يوماً، وغياب أي نسخة صالحة يمنع توليد نشرة جديدة كلياً (لا إظهار تلقائي).
const PUBLIC_HIDDEN_CACHE_KEY = "ozk_public_bulletin_hidden_cache";
const PUBLIC_HIDDEN_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function readBulletinHiddenCache() {
  const parsed = readJson(PUBLIC_HIDDEN_CACHE_KEY, null);
  if (!parsed || !Array.isArray(parsed.rows)) return null;
  const rowsValid = parsed.rows.every((row) => row && typeof row.item_key === "string" && row.item_key.trim());
  if (!rowsValid) return null;
  const savedAtMs = Date.parse(parsed.savedAt || "");
  if (!Number.isFinite(savedAtMs)) return null;
  if (Date.now() - savedAtMs > PUBLIC_HIDDEN_CACHE_MAX_AGE_MS) return null;
  return { rows: parsed.rows, savedAt: parsed.savedAt };
}

function writeBulletinHiddenCache(rows) {
  writeJson(PUBLIC_HIDDEN_CACHE_KEY, { rows, savedAt: new Date().toISOString() });
}

// الأصناف المخفية عن الزبائن فعلياً — من النافذة العامة بلا شرط جلسة، بعكس
// state.bulletinVisibility أعلاه (مقيّد بالمالك، لشاشة الإدارة فقط). فشل القراءة
// هنا لا يجوز أن يُظهر كل الأصناف تلقائياً: نرتدّ لآخر نسخة موثوقة، وبغيابها
// نوقف توليد النشرة (state.publicBulletinHidden يبقى null) مع تنبيه صريح للمالك.
async function loadPublicBulletinHidden() {
  if (!dataStore.listPublicBulletinHiddenKeys) {
    state.publicBulletinHidden = [];
    state.publicBulletinHiddenStatus = "idle";
    state.publicBulletinHiddenError = null;
    return;
  }
  try {
    const result = await dataStore.listPublicBulletinHiddenKeys();
    if (result.available === false) {
      // النافذة غير مفعّلة بعد (قبل تطبيق Migration 30) — لا أصناف مخفية، ظاهرة كلها كالعادة.
      state.publicBulletinHidden = [];
      state.publicBulletinHiddenStatus = "not_installed";
      state.publicBulletinHiddenError = null;
      return;
    }
    state.publicBulletinHidden = result.rows || [];
    state.publicBulletinHiddenStatus = "ok";
    state.publicBulletinHiddenError = null;
    writeBulletinHiddenCache(state.publicBulletinHidden);
  } catch (error) {
    const cached = readBulletinHiddenCache();
    if (cached) {
      state.publicBulletinHidden = cached.rows;
      state.publicBulletinHiddenStatus = "degraded";
      state.publicBulletinHiddenError =
        `تعذّر تحديث إعدادات إخفاء الأصناف؛ استُخدمت آخر نسخة موثوقة بتاريخ ${cached.savedAt} ` +
        `(${cached.rows.length} صنفاً مخفياً). راجع الاتصال بقاعدة البيانات في أقرب فرصة.`;
    } else {
      // لا نسخة موثوقة على الإطلاق: يُمنع توليد نشرة جديدة كلياً كي لا تُسرّب صنفاً
      // أخفاه المالك عمداً. prepareBulletinItems يتحقق من هذا الحقل ويرفض التوليد.
      state.publicBulletinHidden = null;
      state.publicBulletinHiddenStatus = "blocked";
      state.publicBulletinHiddenError = safeErrorMessage(error);
    }
  }
}

async function loadPaymentRecords(customerKey) {
  if (!customerKey || !state.session) return;
  try {
    state.paymentLoading = true;
    const records = await dataStore.listPaymentRecords(customerKey);
    state.paymentRecords = { ...state.paymentRecords, [customerKey]: records };
    state.paymentLoading = false;
    state.paymentError = null;
    render();
  } catch (error) {
    state.paymentLoading = false;
    state.paymentError = error.message;
    render();
  }
}

async function loadCustomerProfiles() {
  try {
    state.customerProfiles = await dataStore.listCustomerProfiles();
  } catch {}
}

function customerProfile(key) {
  return state.customerProfiles.find((p) => p.customerKey === key) || null;
}

async function printOverdueReport() {
  const overdue = overdueCustomers();
  if (!overdue.length) {
    setNotice("error", "لا يوجد زبائن متأخرون حالياً.");
    render();
    return;
  }
  const now = new Date().toLocaleDateString("ar-SA-u-ca-gregory", { year: "numeric", month: "long", day: "numeric" });
  const rows = overdue.map((item, i) => `
    <tr style="background:${i % 2 === 0 ? "#fff" : "#fdf8ee"}">
      <td style="padding:8px 10px;border:1px solid #d8c890;text-align:center">${i + 1}</td>
      <td style="padding:8px 10px;border:1px solid #d8c890">${escapeHtml(item.customer_name || item.name || "—")}</td>
      <td style="padding:8px 10px;border:1px solid #d8c890;direction:ltr;text-align:left;font-family:var(--ozk-font,monospace);font-variant-numeric:tabular-nums">${escapeHtml(customerBalanceDisplay(item))}</td>
      <td style="padding:8px 10px;border:1px solid #d8c890;text-align:center;color:${item.daysSince === null ? "#888" : item.daysSince >= 7 ? "#b00" : "#9a6000"};font-weight:bold">${item.daysSince === null ? "—" : item.daysSince + " يوم"}</td>
    </tr>`).join("");
  const html = `
    <div dir="rtl" style="font-family:var(--ozk-font,Tahoma,Arial,sans-serif);line-height:var(--ozk-doc-line-height,normal);color:#221808;padding:20px">
      <div style="text-align:center;margin-bottom:20px;border-bottom:2px solid #d7a83f;padding-bottom:16px">
        <h2 style="margin:0 0 4px;font-size:1.4rem">OZK TOBACCO</h2>
        <h3 style="margin:0;font-size:1.1rem;color:#6b4e10">تقرير الزبائن المتأخرين عن الدفع</h3>
        <p style="margin:8px 0 0;font-size:0.85rem;color:#888">التاريخ: ${now}</p>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:0.9rem">
        <thead>
          <tr style="background:#d7a83f;color:#1a1000">
            <th style="padding:9px 10px;border:1px solid #b8892a;width:40px">#</th>
            <th style="padding:9px 10px;border:1px solid #b8892a;text-align:right">اسم الزبون</th>
            <th style="padding:9px 10px;border:1px solid #b8892a;text-align:right">الرصيد</th>
            <th style="padding:9px 10px;border:1px solid #b8892a;text-align:center">أيام بلا دفعة</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin-top:16px;font-size:0.82rem;color:#888">المجموع: ${overdue.length} زبون / أكثر من 7 أيام: ${overdue.filter((x) => x.daysSince !== null && x.daysSince >= 7).length}</p>
    </div>`;
  // الاسم من القاعدة المركزية (كان بالإنكليزية بينما نسخته المؤرشفة بالعربية).
  const overdueArchiveMeta = { title: "تقرير الزبائن المتأخرين", date: todayIsoDate() };
  const filename = documentFileName("other_report", overdueArchiveMeta);
  if (isHandheldDevice()) {
    try {
      const blob = await createPortablePdfBlob(html, filename, {
        margin: [10, 15, 10, 15],
        width: 760,
        image: { type: "jpeg", quality: 0.95 }
      });
      presentPortablePdf(blob, filename, "تقرير الزبائن المتأخرين");
      setNotice("success", "تم تجهيز التقرير كملف PDF. اضغط «مشاركة / حفظ في الملفات».");
    } catch (error) {
      setNotice("error", "تعذّر إنشاء ملف PDF: " + safeErrorMessage(error));
    }
    render();
    return;
  }

  // الكمبيوتر: نفس مسار طباعة Chrome الأصلي لبقية التقارير (exportReportPdf ←
  // printHtmlDocument، ‎@page A4 بهامش 10mm، ويؤرشف نسخة iCloud بنفسه). كان هذا
  // التقرير وحده يحوّل الصفحة إلى صورة بـhtml2pdf حتى على الكمبيوتر، فكان يقسم
  // الصف الأخير بين ورقتين (القص على ارتفاع الصورة لا على حدود الصفوف) ويسقط
  // html2canvas المسافات العربية («بالجملةونصف»، «32يوم») — والطباعة الأصلية
  // تحترم tr{page-break-inside:avoid} وتكرّر رأس الجدول وترسم النص كما هو.
  await exportReportPdf(html, { docType: "other_report", meta: overdueArchiveMeta });
}

function setRoute(route, clearNotice = true) {
  const requestedRoute = String(route || "overview");
  const safeFallback = isInventoryCounter() ? "smartInventory" : "overview";
  state.route = canAccessRoute(requestedRoute) ? requestedRoute : safeFallback;
  if (state.route !== requestedRoute) {
    setNotice("error", isInventoryCounter() ? "حساب موظف الجرد مخصص للجرد فقط." : "ليست لديك صلاحية لهذه الصفحة.");
    clearNotice = false;
  }
  // أرشيف الفواتير شاشة عابرة داخل صفحة المبيعات: أي تنقّل يعيدك إلى النموذج
  // لا إلى الأرشيف، كي لا تفتح «فاتورة مبيعات» فتجد قائمة الفواتير القديمة.
  state.salesHistoryOpen = false;
  cancelSalesHistorySearch();
  window.OzkSalesPriceRequests?.close();
  if (clearNotice) state.notice = null;
  if (state.route === "smartInventory" && state.session) window.SmartInventory?.load(state.session);
  render();
}

function toggleItem(id) {
  if (state.completed.has(id)) {
    state.completed.delete(id);
  } else {
    state.completed.add(id);
  }
  writeJson("completed-items", [...state.completed]);
  render();
}

async function saveSession(form, action) {
  try {
    const input = {
      name: formValue(form, "name"),
      role: formValue(form, "role"),
      email: formValue(form, "email"),
      password: formValue(form, "password")
    };

    const result = action === "signup" ? await dataStore.signUp(input) : await dataStore.signIn(input);
    state.session = result.session || (await dataStore.getSession());
    window.__ozkSession = state.session;
    syncPushWithSession();

    if (result.needsEmailConfirmation) {
      setNotice("success", "تم إنشاء الحساب. إذا كان تأكيد البريد مفعلا في Supabase، افتح البريد ثم سجل الدخول.");
    } else {
      setNotice("success", dataStore.isConfigured() ? "تم تسجيل الدخول عبر Supabase." : "تم تسجيل الدخول التجريبي محليا.");
    }

    if (isInventoryCounter()) {
      state.route = "smartInventory";
      await window.SmartInventory?.load(state.session, true);
      setNotice("success", "تم تسجيل الدخول إلى الجرد الذكي.");
      render();
      return;
    }
    await loadRequests();
    await loadInventoryReports();
    await loadCustomerBalanceReports();
    await loadCustomerCreditLimits();
    await loadApprovedPriceItems();
    await loadPurchaseInvoices();
    setRoute("overview", false);
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    render();
  }
}

async function saveInventoryCounterSession(form) {
  try {
    const result = await dataStore.signInInventoryCounter({
      username: formValue(form, "username"),
      password: formValue(form, "password"),
      deviceId: window.SmartInventory?.deviceId?.() || ""
    });
    state.session = result.session || (await dataStore.getSession());
    window.__ozkSession = state.session;
    if (state.session?.accessRole !== "inventory_counter") throw new Error("هذا الحساب ليس حساب موظف جرد.");
    syncPushWithSession();
    state.route = "smartInventory";
    window.history.replaceState({}, "", `${window.location.pathname}?route=smartInventory`);
    await window.SmartInventory?.load(state.session, true);
    setNotice("success", "تم الدخول. اختر المستودع وابدأ الجرد.");
  } catch (error) { setNotice("error", safeErrorMessage(error)); }
  render();
}

async function requestPasswordReset(form) {
  try {
    const email = formValue(form, "email");
    await dataStore.requestPasswordReset(email);
    state.passwordResetMode = true;
    state.passwordResetEmail = email;
    window.history.replaceState({}, "", `${window.location.pathname}?route=login&recovery=code`);
    setNotice("success", "أرسلنا رمز استعادة إلى البريد. أدخل الرمز كاملاً كما ورد في أحدث رسالة، ثم اختر كلمة مرور جديدة.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

async function saveRecoveredPasswordCode(form) {
  try {
    const email = formValue(form, "email");
    const token = formValue(form, "recoveryCode");
    const password = formValue(form, "password");
    const confirmation = formValue(form, "passwordConfirmation");
    if (password !== confirmation) throw new Error("كلمتا المرور غير متطابقتين.");
    if (!dataStore.isPasswordRecovery?.()) {
      await dataStore.verifyPasswordRecoveryOtp(email, token);
    }
    await dataStore.updateRecoveredPassword(password);
    await detachPushBeforeSignOut();
    await dataStore.signOut();
    state.session = null;
    state.passwordResetMode = false;
    state.passwordResetEmail = "";
    window.history.replaceState({}, "", `${window.location.pathname}?route=login`);
    setNotice("success", "تم تغيير كلمة المرور. سجّل الدخول الآن بكلمة المرور الجديدة.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

async function saveRecoveredPassword(form) {
  try {
    const password = formValue(form, "password");
    const confirmation = formValue(form, "passwordConfirmation");
    if (password !== confirmation) throw new Error("كلمتا المرور غير متطابقتين.");
    await dataStore.updateRecoveredPassword(password);
    await detachPushBeforeSignOut();
    await dataStore.signOut();
    state.session = null;
    window.history.replaceState({}, "", `${window.location.pathname}?route=login`);
    setNotice("success", "تم تغيير كلمة المرور. سجّل الدخول الآن بكلمة المرور الجديدة.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

async function logout() {
  // الإلغاء قبل أي انتظار: لو أُلغي بعد signOut لَبقيت نافذة تنفيذ أثناء
  // الانتظار، ولَما أُلغي إطلاقاً عند فشل الخروج.
  cancelSalesHistorySearch();
  state.salesHistoryOpen = false;
  state.salesHistoryQuery = "";
  try {
    await detachPushBeforeSignOut();
    await dataStore.signOut();
    state.session = null;
    window.__ozkSession = null;
    state.ownerPushMissing = false;
    window.SmartInventory?.reset?.();
    state.route = "login";
    window.history.replaceState({}, "", `${window.location.pathname}?route=login`);
    state.inventoryReports = [];
    state.customerBalanceReports = [];
    state.customerMovementsReport = null;
    state.customerCreditLimits = [];
    state.customerLimitError = null;
    state.approvedPriceItems = [];
    state.approvedPriceError = null;
    state.purchaseInvoices = [];
    syncPushWithSession();
    setNotice("success", "تم تسجيل الخروج.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

async function addRequest(form) {
  try {
    await dataStore.createRequest({
      customer: formValue(form, "customer"),
      channel: formValue(form, "channel"),
      type: formValue(form, "type"),
      note: formValue(form, "note")
    });
    await loadRequests();
    setNotice("success", dataStore.isConfigured() ? "تم حفظ الطلب في Supabase." : "تم حفظ الطلب محليا للتجربة.");
    setRoute("requests", false);
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    if (/سجل الدخول/i.test(error.message)) state.route = "login";
    render();
  }
}

async function updateRequest(id, status) {
  try {
    await dataStore.updateRequestStatus(id, status);
    await loadRequests();
    setNotice("success", "تم تحديث حالة الطلب.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

function exportRequestsForAmeen() {
  if (!state.requests.length) {
    setNotice("error", "لا توجد طلبات لتصديرها.");
    render();
    return;
  }

  const headers = [
    "رقم الطلب",
    "اسم العميل",
    "القناة",
    "نوع الطلب",
    "الحالة",
    "الملاحظة",
    "تاريخ الإنشاء"
  ];
  const rows = state.requests.map((request) => [
    request.publicId || request.id,
    request.customer,
    request.channel,
    request.type,
    request.status,
    request.note,
    request.createdAt || ""
  ]);
  const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `tobacco-ameen-requests-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  setNotice("success", "تم تصدير ملف CSV قابل للفتح في إكسل وتجهيزه كخطوة أولى للتوافق مع الأمين.");
  render();
}

function assertExcelSupport() {
  if (!window.XLSX) {
    throw new Error("مكتبة قراءة إكسل لم تتحمل بعد. حدث الصفحة ثم جرب مرة أخرى.");
  }
}

async function readWorkbookFile(file) {
  assertExcelSupport();
  const buffer = await file.arrayBuffer();
  return window.XLSX.read(buffer, { type: "array", cellDates: true });
}

function sheetRows(workbook, preferredNames = []) {
  const sheetName =
    workbook.SheetNames.find((name) => preferredNames.some((preferred) => name.includes(preferred))) ||
    workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  return {
    sheetName,
    rows: window.XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" })
  };
}

function findHeaderRow(rows) {
  const index = rows.findIndex((row) =>
    row.some((cell) => {
      const text = String(cell ?? "").trim();
      const normalized = normalizeItemName(text);
      return (
        text.includes("اسم المادة") ||
        text === "المادة" ||
        normalized === "item name" ||
        normalized === "item key" ||
        normalized === "material name"
      );
    })
  );
  if (index === -1) throw new Error("لم أجد عمود اسم المادة داخل ملف إكسل.");
  return index;
}

function findColumn(header, candidates) {
  return header.findIndex((cell) => {
    const text = String(cell ?? "").trim();
    const normalizedText = normalizeItemName(text);
    return candidates.some((candidate) => {
      const normalizedCandidate = normalizeItemName(candidate);
      return text.includes(candidate) || (normalizedCandidate && normalizedText.includes(normalizedCandidate));
    });
  });
}

function findPriceColumns(headers) {
  return headers
    .map((header, index) => {
      const text = String(header ?? "").trim();
      const normalized = normalizeItemName(text);
      const isPriceColumn = text.includes("سعر") || /\b(price|sale)\b/i.test(normalized);
      if (!isPriceColumn) return null;

      const isUnit1 =
        /\bunit\s*1\b/i.test(normalized) ||
        normalized.includes("unit1") ||
        normalized.includes("first unit") ||
        normalized.includes("sale price") ||
        normalized.includes("الوحده الاولي") ||
        normalized.includes("الوحده الاولى");
      const isUnit2 =
        /\bunit\s*2\b/i.test(normalized) ||
        normalized.includes("unit2") ||
        normalized.includes("second unit") ||
        normalized.includes("الوحده الثانيه");

      return {
        index,
        header: text,
        unit: isUnit1 && !isUnit2 ? "unit1" : "unit2"
      };
    })
    .filter(Boolean);
}

function aggregateStockItems(rows, headerIndex, threshold) {
  const header = rows[headerIndex].map((cell) => String(cell ?? "").trim());
  const itemIndex = findColumn(header, ["اسم المادة", "المادة", "الصنف"]);
  const totalIndex = findColumn(header, ["الكمية الإجمالية", "الكمية الاجمالية", "إجمالي", "اجمالي"]);

  if (itemIndex < 0) throw new Error("ملف الجرد لا يحتوي على عمود اسم المادة.");
  const itemsByKey = new Map();

  rows.slice(headerIndex + 1).forEach((row) => {
    const name = String(row[itemIndex] ?? "").trim();
    const key = normalizeItemName(name);
    if (!name || !key || key === normalizeItemName("اسم المادة")) return;

    const qty =
      totalIndex >= 0
        ? toNumber(row[totalIndex])
        : row.reduce((sum, cell, index) => (index === itemIndex ? sum : sum + toNumber(cell)), 0);

    const current = itemsByKey.get(key);
    if (current) {
      current.stockQty += qty;
    } else {
      itemsByKey.set(key, {
        key,
        name,
        stockQty: qty,
        status: "active",
        priceListed: false,
        lowThreshold: threshold
      });
    }
  });

  return [...itemsByKey.values()];
}

async function parseStockWorkbook(file, threshold) {
  const workbook = await readWorkbookFile(file);
  const { sheetName, rows } = sheetRows(workbook, ["جرد", "مخزون"]);
  const headerIndex = findHeaderRow(rows);
  const items = aggregateStockItems(rows, headerIndex, threshold);
  if (!items.length) throw new Error("ملف الجرد لا يحتوي على مواد قابلة للقراءة.");
  return { sheetName, items };
}

async function parsePriceWorkbook(file) {
  const workbook = await readWorkbookFile(file);
  const { sheetName, rows } = sheetRows(workbook, ["لائحة", "اسعار", "أسعار"]);
  const headerIndex = findHeaderRow(rows);
  const headers = rows[headerIndex].map((cell) => String(cell ?? "").trim());
  const itemIndex = findColumn(headers, ["اسم المادة", "المادة", "الصنف", "item_name", "item name", "material_name", "material name"]);
  const itemKeyIndex = findColumn(headers, ["item_key", "item key", "مفتاح المادة"]);
  if (itemIndex < 0 && itemKeyIndex < 0) throw new Error("ملف الأسعار لا يحتوي على عمود اسم المادة.");
  const priceColumns = findPriceColumns(headers);
  if (!priceColumns.length) throw new Error("ملف الأسعار لا يحتوي على عمود سعر واضح.");
  const priceIndexes = priceColumns.map((column) => column.index);

  const priceRows = rows
    .slice(headerIndex + 1)
    .map((row) => {
      const nameValue = itemIndex >= 0 ? row[itemIndex] : row[itemKeyIndex];
      const keyValue = itemKeyIndex >= 0 ? row[itemKeyIndex] : nameValue;
      const key = normalizeItemName(keyValue || nameValue);
      const name = String(nameValue ?? keyValue ?? "").trim();
      return {
        key,
        name,
        hasPrice: priceColumns.some((column) => toPositivePrice(row[column.index]) > 0),
        raw: headers.map((_, index) => row[index] ?? "")
      };
    })
    .filter((row) => row.key && row.name && row.key !== normalizeItemName("اسم المادة"));

  if (!priceRows.length) throw new Error("ملف الأسعار لا يحتوي على مواد قابلة للقراءة.");
  return { sheetName, headers, rows: priceRows, priceIndexes, priceColumns };
}

function movementSummary(currentItems, previousReport) {
  const previousItems = Array.isArray(previousReport?.items) ? previousReport.items : [];
  const previousMap = new Map(
    previousItems.map((item) => [item.key || normalizeItemName(item.name), Number(item.stockQty || 0)])
  );

  let activeMovement = 0;
  let staleMovement = 0;
  let restocked = 0;

  currentItems.forEach((item) => {
    if (!previousMap.has(item.key)) return;
    const previousQty = previousMap.get(item.key);
    const delta = Number(item.stockQty || 0) - previousQty;
    if (delta < 0) activeMovement += 1;
    if (delta === 0 && item.stockQty > 0) staleMovement += 1;
    if (delta > 0) restocked += 1;
  });

  return {
    activeMovement,
    staleMovement,
    restocked,
    previousReportDate: previousReport?.report_date || previousReport?.summary?.reportDate || ""
  };
}

function classifyInventoryItems(stockItems, priceRows, threshold) {
  const priceKeys = new Set((priceRows || []).map((row) => row.key));

  return stockItems.map((item) => {
    const priceListed = priceKeys.has(item.key);
    let status = "active";
    if (item.stockQty <= 0) status = "out";
    else if (item.stockQty <= threshold) status = "low";
    else if (priceRows && !priceListed) status = "stale";

    return {
      ...item,
      stockQty: Number(item.stockQty.toFixed(3)),
      status,
      priceListed
    };
  });
}

async function buildInventoryReport(stockFile, priceFile, threshold, previousReport) {
  const stock = await parseStockWorkbook(stockFile, threshold);
  const price = priceFile ? await parsePriceWorkbook(priceFile) : null;
  const availableKeys = new Set(stock.items.filter((item) => item.stockQty > 0).map((item) => item.key));
  const filteredPriceRows = price ? price.rows.filter((row) => availableKeys.has(row.key) && row.hasPrice) : [];
  const excludedPriceRows = price ? price.rows.filter((row) => !availableKeys.has(row.key)) : [];
  const zeroPriceRows = price ? price.rows.filter((row) => availableKeys.has(row.key) && !row.hasPrice) : [];
  const items = classifyInventoryItems(stock.items, price?.rows, threshold);
  const movement = movementSummary(items, previousReport);
  const summary = {
    reportDate: todayIsoDate(),
    stockFileName: stockFile.name,
    priceFileName: priceFile?.name || "",
    totalStockItems: items.length,
    availableItems: items.filter((item) => item.stockQty > 0).length,
    lowStockItems: items.filter((item) => item.status === "low").length,
    outOfStockItems: items.filter((item) => item.status === "out").length,
    staleItems: items.filter((item) => item.status === "stale").length,
    activeItems: items.filter((item) => item.status === "active").length,
    priceRows: price?.rows.length || 0,
    pricedRows: price?.rows.filter((row) => row.hasPrice).length || 0,
    zeroPriceRows: zeroPriceRows.length,
    exportedPriceRows: filteredPriceRows.length,
    excludedPriceRows: excludedPriceRows.length,
    threshold,
    ...movement
  };

  return {
    reportDate: summary.reportDate,
    source: "ameen_excel",
    summary,
    items,
    priceExport: price
      ? {
          sheetName: price.sheetName,
          headers: price.headers,
          rows: filteredPriceRows.map((row) => row.raw)
        }
      : null
  };
}

async function importAmeenReport(form) {
  try {
    const stockFile = form.elements.stock?.files?.[0];
    const priceFile = form.elements.price?.files?.[0] || null;
    const threshold = Math.max(0, toNumber(form.elements.lowThreshold?.value || 50));

    if (!stockFile) throw new Error("اختر ملف جرد الأمين أولا.");
    const report = await buildInventoryReport(stockFile, priceFile, threshold, latestStockReport());
    state.priceExport = report.priceExport;
    await dataStore.createInventoryReport(report);
    await loadInventoryReports();

    setNotice(
      report.summary.zeroPriceRows ? "error" : "success",
      `تم حفظ تقرير الأمين. المواد القريبة من النفاد: ${report.summary.lowStockItems}، المستبعدة من لائحة الأسعار: ${report.summary.excludedPriceRows}، ومواد موجودة لكن بلا سعر: ${report.summary.zeroPriceRows}.`
    );
    setRoute("ameen", false);
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    render();
  }
}

async function refreshAmeenReports() {
  try {
    await loadInventoryReports();
    await loadCustomerBalanceReports();
    await loadCustomerCreditLimits();
    await loadApprovedPriceItems();
    setNotice("success", "تم تحديث تقارير الأمين من Supabase.");
    setRoute("ameen", false);
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    render();
  }
}

async function saveCustomerLimit(form) {
  try {
    const customerName = form.dataset.customerName || "";
    // نطبّع دائماً — حتى مفتاح dataset — كي لا يتكرّر خلل عدم الارتباط
    // الذي جعل حد «مركز شريفة» لا يُطبَّق (ة مقابل ه).
    const customerKeyValue = normalizeItemName(form.dataset.customerKey || customerName);
    // المعرّف هو الهوية. يبقى المفتاح النصّي محفوظاً معه لا بديلاً عنه: تقارير
    // أرصدة قديمة قد تصل بلا معرّف، وعندها لا يبقى إلا الاسم.
    const customerGuidValue = normGuid(form.dataset.customerGuid);
    const creditLimit = Math.max(0, toNumber(formValue(form, "creditLimit")));

    if (!customerKeyValue) throw new Error("لم أستطع تحديد الزبون لحفظ الحد.");

    await dataStore.upsertCustomerCreditLimit({
      customerKey: customerKeyValue,
      customerGuid: customerGuidValue,
      customerName,
      creditLimit,
      notes: formValue(form, "notes")
    });

    await loadCustomerCreditLimits();
    setNotice("success", `تم حفظ الحد المسموح للزبون ${customerName || customerKeyValue}.`);
    render();
  } catch (error) {
    state.customerLimitError = safeErrorMessage(error);
    setNotice("error", state.customerLimitError);
    render();
  }
}

function downloadFilteredPriceList() {
  if (!state.priceExport) {
    setNotice("error", "حلل ملف الأسعار أولا حتى أجهز نسخة المواد المتوفرة فقط.");
    render();
    return;
  }

  if (!state.priceExport.rows.length) {
    setNotice("error", "لا توجد مواد بسعر صالح للتنزيل. ملف الأسعار الحالي يحتوي أسعارا صفرية أو فارغة للمواد المتوفرة.");
    render();
    return;
  }
  writePriceExportWorkbook(state.priceExport, "tobacco-available-prices");
  setNotice("success", "تم تنزيل لائحة أسعار تحتوي فقط المواد الموجودة في المستودع.");
  render();
}

// أحدث تقرير جرد حقيقي: نتعرّف عليه بشكل عناصره (فيها stockQty) لا بترتيبه فقط،
// كي لا يُزيحه تقرير آخر (فواتير/مصاريف/حركات) خُزّن بنفس جدول inventory_reports.
function latestStockReport() {
  const reports = Array.isArray(state.inventoryReports) ? state.inventoryReports : [];
  return reports.find((r) => reportItems(r).some((it) => it && ("stockQty" in it || "stockQtyPositive" in it)))
    || null;
}

function liveAvailableItems() {
  return reportItems(latestStockReport()).filter((item) => itemQty(item) > 0);
}

function writePriceExportWorkbook(priceExport, filePrefix) {
  assertExcelSupport();
  const worksheet = window.XLSX.utils.aoa_to_sheet([priceExport.headers, ...priceExport.rows]);
  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, worksheet, "available-prices");
  window.XLSX.writeFile(workbook, `${filePrefix}-${todayIsoDate()}.xlsx`);
}

function firstPositivePrice(rawRow, priceColumns, unit) {
  for (const column of priceColumns || []) {
    if (unit && column.unit !== unit) continue;
    const price = toPositivePrice(rawRow[column.index]);
    if (price > 0) return price;
  }
  return 0;
}

function normalizePriceForItem(rawRow, priceColumns, unit2Factor) {
  const factor = Math.max(1, toPositivePrice(unit2Factor) || 1);
  const rawUnit2Price = firstPositivePrice(rawRow, priceColumns, "unit2");
  const rawUnit1Price = firstPositivePrice(rawRow, priceColumns, "unit1");

  if (rawUnit2Price > 0) {
    const unit2Price = roundPrice(rawUnit2Price);
    const unit1Price = roundPrice(unit2Price / factor);
    return {
      unit2Price,
      unit1Price,
      salePrice: unit1Price,
      sourceUnit: "unit2",
      wasCorrected: rawUnit1Price > 0 && !samePrice(rawUnit1Price, unit1Price)
    };
  }

  if (rawUnit1Price > 0) {
    const unit1Price = roundPrice(rawUnit1Price);
    return {
      unit2Price: roundPrice(unit1Price * factor),
      unit1Price,
      salePrice: unit1Price,
      sourceUnit: "unit1",
      wasCorrected: factor > 1
    };
  }

  return { unit2Price: 0, unit1Price: 0, salePrice: 0, sourceUnit: "", wasCorrected: false };
}

function correctedPriceRow(rawRow, priceColumns, normalizedPrice) {
  const next = [...rawRow];
  const unit2Column = (priceColumns || []).find((column) => column.unit === "unit2");
  const unit1Column = (priceColumns || []).find((column) => column.unit === "unit1");
  if (unit2Column) next[unit2Column.index] = normalizedPrice.unit2Price;
  if (unit1Column) next[unit1Column.index] = normalizedPrice.unit1Price;
  return next;
}

function uuidOrNull(value) {
  const text = String(value || "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)
    ? text
    : null;
}

function downloadLivePriceTemplate() {
  const latest = latestStockReport();
  const availableItems = liveAvailableItems();
  if (!latest || !availableItems.length) {
    setNotice("error", "لا يوجد جرد حي يحتوي مواد متوفرة لإنشاء قالب تسعير.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = availableItems.map((item) => [
    item.name || "",
    itemQty(item),
    itemUnit2Name(item),
    itemUnit2Factor(item),
    "",
    itemUnit1Name(item),
    statusLabel(item.status),
    reportSyncedAt(latest)
  ]);
  const worksheet = window.XLSX.utils.aoa_to_sheet([
    ["اسم المادة", "الكمية المتوفرة", "سعر البيع", "الحالة", "آخر مزامنة"],
    ...rows
  ]);
  window.XLSX.utils.sheet_add_aoa(
    worksheet,
    [["اسم المادة", "الكمية المتوفرة", "الوحدة الثانية", "عامل التحويل", "سعر الوحدة الثانية", "الوحدة الأولى", "الحالة", "آخر مزامنة"]],
    { origin: "A1" }
  );
  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, worksheet, "price-template");
  window.XLSX.writeFile(workbook, `tobacco-price-template-${todayIsoDate()}.xlsx`);
  setNotice("success", `تم تنزيل قالب تسعير يحتوي ${availableItems.length} مادة متوفرة فقط.`);
  render();
}

async function importLivePriceList(form) {
  try {
    const latest = latestStockReport();
    const availableItems = liveAvailableItems();
    const priceFile = form.elements.livePrice?.files?.[0];

    if (!latest || !availableItems.length) {
      throw new Error("لا يوجد جرد حي يحتوي مواد متوفرة للمطابقة.");
    }
    if (!priceFile) {
      throw new Error("اختر ملف الأسعار بعد التسعير أولا.");
    }

    const price = await parsePriceWorkbook(priceFile);
    const availableKeyOf = (item) => item.key || normalizeItemName(item.name);
    const availableByKey = new Map(availableItems.map((item) => [availableKeyOf(item), item]));
    const availableKeys = new Set(availableByKey.keys());
    // مفاتيح يتصادم عليها أكثر من بطاقة أمين حيّة (أسماء مختلفة تتطابق بعد
    // التطبيع). الـMap أعلاه يحتفظ بآخر بطاقة صامتاً، فلا يجوز اعتبار هويتها
    // «موثوقة» لسطر قد يخصّ البطاقة الأخرى — الهوية الخاطئة تكسر مطابقة متوسط
    // التكلفة وتُسند الصف لبطاقة ليست له. نفس الصنف الذي يرفض
    // tools/pull-item-numbers.ps1 اختياره عشوائياً. (Codex P1 على #259.)
    // اختلاف الهوية وحده تصادم؛ صفّان لنفس البطاقة ليسا كذلك.
    const ambiguousKeys = new Set();
    const guidSeenForKey = new Map();
    for (const item of availableItems) {
      const key = availableKeyOf(item);
      // بلا ?. : السطر السابق يفكّ item بلا شرط داخل availableKeyOf.
      const guid = String(item.itemGuid || "").trim().toUpperCase();
      if (!guidSeenForKey.has(key)) {
        guidSeenForKey.set(key, guid);
      } else if (guidSeenForKey.get(key) !== guid) {
        ambiguousKeys.add(key);
      }
    }
    const filteredRows = price.rows.filter((row) => availableKeys.has(row.key) && row.hasPrice);
    // المفتاح الملتبس يوقف الاستيراد كلّه **قبل أي تنزيل أو حفظ**، ولا يُحفظ
    // بهوية فارغة: تفريغ الهوية هنا لا يفكّ الارتباط أصلاً — مسار الاستبدال
    // يفضّل الهوية المحفوظة لذلك المفتاح، فيُسجَّل سعر البطاقة «ب» واسمها تحت
    // هوية البطاقة «أ». ولا يستطيع حارس ازدواج الحمولة رصده لأن السطر المسعَّر
    // واحد. أي اختيار هنا تخمين، والتخمين في الهوية يكسر مطابقة متوسط التكلفة
    // ويغذّي الأمين بسعر بطاقة ليست صاحبته. (Codex P1 على #259.)
    const ambiguousNames = Array.from(
      new Set(filteredRows.filter((row) => ambiguousKeys.has(row.key)).map((row) => row.name || row.key))
    );
    if (ambiguousNames.length) {
      throw new Error(
        [
          `تعذّر الاستيراد: ${ambiguousNames.length} مادة يتطابق اسمها المطبّع مع أكثر من بطاقة في الأمين، فتعذّر تحديد بطاقتها بيقين. لم يُحفظ شيء ولم يُحذف شيء.`,
          ambiguousNames.slice(0, 10).join(" ، ") + (ambiguousNames.length > 10 ? " …" : ""),
          "وحّد أسماء هذه المواد في الأمين ثم أعد المحاولة."
        ].join("\n")
      );
    }
    const excludedRows = price.rows.filter((row) => !availableKeys.has(row.key));
    const zeroPriceRows = price.rows.filter((row) => availableKeys.has(row.key) && !row.hasPrice);
    let correctedPriceRows = 0;
    const approvedItems = filteredRows.map((row) => {
      const stockItem = availableByKey.get(row.key);
      const unit2Factor = itemUnit2Factor(stockItem);
      const normalizedPrice = normalizePriceForItem(row.raw, price.priceColumns, unit2Factor);
      if (normalizedPrice.wasCorrected) correctedPriceRows += 1;
      row.correctedRaw = correctedPriceRow(row.raw, price.priceColumns, normalizedPrice);
      return {
        itemKey: row.key,
        // هوية بطاقة الأمين من مصدرها الموثوق: صنف الجرد الحي الذي طابق السطر.
        // لماذا تُمرَّر: هذا المسار يستبدل اللائحة كاملة، وأي مفتاح **جديد**
        // (مادة تُسعَّر لأول مرة، أو بطاقة أُعيدت تسميتها فتغيّر مفتاحها
        // المطبّع) لا يجد هويته في صفوف الجدول قبل الحذف، فكان يُدرَج بـ
        // item_guid = NULL. صفّ بلا هوية لا يطابقه push-item-costs.ps1، ولا
        // يستطيع حارس منع الازدواج ربطه ببطاقته — وهي نفس النافذة التي تولد
        // فيها الصفوف المكررة التي عالجها #257. نفس مصدر savePricingItem.
        // والمفاتيح الملتبسة لا تصل إلى هنا إطلاقاً: الاستيراد يرفضها أعلاه.
        itemGuid: stockItem?.itemGuid || "",
        itemCode: stockItem?.itemCode || "",
        itemName: row.name,
        unit1Name: itemUnit1Name(stockItem),
        unit2Name: itemUnit2Name(stockItem),
        unit2Factor,
        unit2Price: normalizedPrice.unit2Price,
        unit1Price: normalizedPrice.unit1Price,
        salePrice: normalizedPrice.salePrice,
        stockQty: itemQty(stockItem),
        stockStatus: stockItem?.status || "active",
        sourceReportId: uuidOrNull(latest.id),
        sourceSyncedAt: reportSyncedAt(latest),
        pricePayload: {
          pricedUnit: normalizedPrice.sourceUnit,
          correctedAutomatically: normalizedPrice.wasCorrected,
          headers: price.headers,
          row: row.raw
        }
      };
    });

    state.priceExport = {
      sheetName: price.sheetName,
      headers: price.headers,
      rows: filteredRows.map((row) => row.correctedRaw || row.raw),
      source: "live_inventory",
      excludedRows: excludedRows.length,
      zeroPriceRows: zeroPriceRows.length
    };

    if (!filteredRows.length) {
      throw new Error("ملف الأسعار لا يحتوي مواد متوفرة بسعر صالح. راجع عمود سعر البيع أو آخر مزامنة جرد.");
    }

    writePriceExportWorkbook(state.priceExport, "tobacco-sale-prices");
    let savedCount = 0;
    let saveWarning = "";
    const saveApprovedPrices = dataStore.replaceApprovedPriceItems || dataStore.upsertApprovedPriceItems;
    if (saveApprovedPrices) {
      try {
        const saved = await saveApprovedPrices.call(dataStore, approvedItems);
        state.approvedPriceItems = saved;
        savedCount = saved.length;
      } catch (saveError) {
        saveWarning = ` تم تنزيل الملف، لكن تعذر حفظ الأسعار لجهاز المحاسبة: ${saveError.message}`;
      }
    }
    const correctionText = correctedPriceRows ? ` وتم تصحيح ${correctedPriceRows} سعر تلقائياً حسب عامل التحويل.` : "";
    setNotice(
      zeroPriceRows.length || saveWarning ? "error" : "success",
      `تم تنزيل لائحة البيع النهائية: ${filteredRows.length} مادة. تم حذف ${excludedRows.length} غير موجودة في المستودع، و${zeroPriceRows.length} موجودة لكن بلا سعر. تم استبدال لائحة المحاسبة بـ ${savedCount} سعر.${correctionText}${saveWarning}`
    );
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

function downloadApprovedPricesForAccounting() {
  const items = state.approvedPriceItems || [];
  if (!items.length) {
    setNotice("error", "لا توجد أسعار معتمدة محفوظة للتصدير إلى المحاسبة.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = items.map((item) => [
    item.itemName || "",
    Number(item.unit2Price || 0),
    item.unit2Name || "",
    Number(item.unit2Factor || 1),
    itemUnit1PriceFromSecondUnit(item),
    item.unit1Name || "",
    Number(item.stockQty || 0),
    item.stockStatus || "",
    item.approvedAt || item.updatedAt || ""
  ]);
  const worksheet = window.XLSX.utils.aoa_to_sheet([
    ["اسم المادة", "سعر البيع", "الكمية", "الحالة", "وقت الاعتماد"],
    ...rows
  ]);
  window.XLSX.utils.sheet_add_aoa(
    worksheet,
    [["اسم المادة", "سعر الوحدة الثانية", "الوحدة الثانية", "عامل التحويل", "سعر الوحدة الأولى", "الوحدة الأولى", "الكمية", "الحالة", "وقت الاعتماد"]],
    { origin: "A1" }
  );
  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, worksheet, "accounting-prices");
  window.XLSX.writeFile(workbook, `tobacco-accounting-prices-${todayIsoDate()}.xlsx`);
  setNotice("success", "تم تنزيل الأسعار المعتمدة للمحاسبة.");
  render();
}

function customerPriceListItems(mode, options) {
  const prices = approvedPriceMap();
  const items = liveAvailableItems()
    .map((item) => {
      const key = item.key || normalizeItemName(item.name);
      const approvedPrice = prices.get(key);
      const pricedItem = { ...item, key, approvedPrice };
      const unit2Price = itemUnit2Price(pricedItem);
      const unit1Price = itemUnit1PriceFromSecondUnit(pricedItem);
      return {
        ...pricedItem,
        groupName: item.groupName || "مواد بدون مجموعة",
        unit1Name: itemUnit1Name(pricedItem),
        unit2Name: itemUnit2Name(pricedItem),
        unit2Factor: itemUnit2Factor(pricedItem),
        unit2Price,
        unit1Price,
        salePrice: unit1Price
      };
    })
    .filter((item) => itemQty(item) > 0 && (item.unit2Price > 0 || item.unit1Price > 0))
    .sort(
      (a, b) =>
        String(a.groupName || "").localeCompare(String(b.groupName || ""), "ar") ||
        String(a.name || "").localeCompare(String(b.name || ""), "ar")
    );
  // `skipMerge` لمن يحتاج الترشيح قبل الدمج (نشرة الجملة تستبعد ما دون وحدة
  // ثانية كاملة أولاً، تماماً كما يفعل المولّد، وإلا قد يسقط الصف المدموج
  // ويختفي صنف صالح كان سيظهر في النشرة).
  if (options && options.skipMerge) return items;
  return consolidateGeneralPriceItems(items, mode);
}

// التصنيف عامة/وزاري من مصدر واحد مشترك مع مولّد النشرات
// (src/bulletin-classification.js): تصحيح المالك بالـGUID ← تصحيح مؤكد مثبّت ← قاعدة الاسم.
let _bulletinIndexRef = null;
let _bulletinIndex = null;
function bulletinOverrideIndex() {
  const engine = window.ozkBulletinClassification;
  if (!engine) return null;
  if (_bulletinIndex && _bulletinIndexRef === state.bulletinClassifications) return _bulletinIndex;
  _bulletinIndexRef = state.bulletinClassifications;
  _bulletinIndex = engine.buildOverrideIndex(state.bulletinClassifications || []);
  return _bulletinIndex;
}

function itemBulletinClassification(item) {
  const engine = window.ozkBulletinClassification;
  if (!engine) throw new Error("src/bulletin-classification.js لم يُحمَّل قبل app.js");
  return engine.classifyItem(item, bulletinOverrideIndex());
}

function isWazariPriceItem(item) {
  return itemBulletinClassification(item).bulletin === "wazari";
}

// ظهور الأصناف في النشرة الموجهة للزبائن — مصدر واحد مشترك مع المولّد
// (src/bulletin-visibility.js). الحالة الافتراضية: ظاهر. غياب الفهرس (الوحدة
// لم تُحمَّل) لا يُعامَل كإخفاء — يعني فقط أن كل الأصناف تبقى ظاهرة.
let _bulletinVisibilityIndexRef = null;
let _bulletinVisibilityIndex = null;
function bulletinVisibilityIndex() {
  const engine = window.ozkBulletinVisibility;
  if (!engine) return null;
  if (_bulletinVisibilityIndex && _bulletinVisibilityIndexRef === state.bulletinVisibility) {
    return _bulletinVisibilityIndex;
  }
  _bulletinVisibilityIndexRef = state.bulletinVisibility;
  _bulletinVisibilityIndex = engine.buildHiddenIndex(state.bulletinVisibility || []);
  return _bulletinVisibilityIndex;
}

function isItemHidden(item) {
  const engine = window.ozkBulletinVisibility;
  if (!engine) return false;
  return engine.isHiddenItem(item, bulletinVisibilityIndex());
}

// فهرس الإخفاء الفعلي للزبائن — من النافذة العامة (state.publicBulletinHidden)
// بلا شرط صلاحية مالك، بعكس bulletinVisibilityIndex أعلاه (للمالك وحده، لعدادات
// شاشة الإدارة فقط). هذا هو المصدر الذي يستعمله prepareBulletinItems فعلياً،
// وإلا يرى أي موظف غير مالك (أو زائر) فهرساً فارغاً صامتاً بسبب RLS فيظهر الصنف
// المخفي في معاينته وتصديره رغم إخفائه عن مولّد النشرات المستقل.
let _publicBulletinHiddenIndexRef = null;
let _publicBulletinHiddenIndex = null;
function publicBulletinHiddenIndex() {
  const engine = window.ozkBulletinVisibility;
  if (!engine) return null;
  if (_publicBulletinHiddenIndex && _publicBulletinHiddenIndexRef === state.publicBulletinHidden) {
    return _publicBulletinHiddenIndex;
  }
  _publicBulletinHiddenIndexRef = state.publicBulletinHidden;
  _publicBulletinHiddenIndex = engine.buildHiddenIndex(state.publicBulletinHidden || []);
  return _publicBulletinHiddenIndex;
}

function isHiddenFromCustomers(item) {
  const engine = window.ozkBulletinVisibility;
  if (!engine) return false;
  // النافذة العامة (publicBulletinHiddenIndex) تُبنى من bulletin_hidden_items_feed
  // التي تكشف item_key فقط بلا item_guid، فـbyGuid فيها فارغ دوماً. isHiddenItem
  // يطابق بالـGUID أولاً إن توفّر في الصنف ويتوقف دون تجربة المفتاح — فتمرير الصنف
  // كما هو (وفيه itemGuid من الأمين) يُسقِط المطابقة بالمفتاح صامتاً. مطابقة الأسماء
  // تماماً كمولّد النشرات المستقل (scripts/generate-price-lists.mjs) بتجريد الصنف من
  // GUID، فيبقى المفتاح/الاسم فقط ليطابق النافذة العامة فعلياً.
  const key = item && (item.itemKey ?? item.item_key ?? item.key ?? item.name ?? item.itemName ?? item.item_name ?? "");
  return engine.isHiddenItem({ itemKey: key }, publicBulletinHiddenIndex());
}

function hasFullSecondUnit(item) {
  const factor = itemUnit2Factor(item);
  return factor > 0 && itemQty(item) / factor >= 1;
}

function shishaPriceLabel(item) {
  const name = normalizeItemName(item.name || item.itemName || "");
  if (name.includes("مزايا")) return name.includes("كف") ? "مزايا كف" : "مزايا مشكل";
  if (name.includes("اسطوره")) return "أسطورة مشكل";
  if (name.includes("معسل روز")) return "روز مشكل";
  if (name.includes("صفوه")) return "صفوة جميع النكهات";
  if (window.ozkBulletinLayout.isFakherSpecialPack(name)) return item.name || item.itemName || "";
  if (name.includes("فاخر")) {
    if (name.includes("اسود") && name.includes("كف")) return "فاخر أسود كف";
    if (name.includes("اسود")) return "فاخر أسود كروز";
    if (name.includes("احمر")) return "فاخر أحمر كروز";
    return "فاخر نكهات";
  }
  return item.name || item.itemName || "";
}

function isGeneralShishaPriceItem(item) {
  const group = normalizeItemName(item.groupName || "");
  const name = normalizeItemName(item.name || item.itemName || "");
  // «فيب فاخر» فيب لا معسل: بطاقته وسعره مستقلان ولا يُدمج مع «فاخر نكهات».
  if (window.ozkBulletinLayout.isVapeItem(name)) return false;
  return ["معسل", "مزايا", "نخله"].some((word) => group.includes(word)) ||
    ["معسل", "مزايا", "نخله", "فاخر", "صفوه", "اسطوره"].some((word) => name.includes(word));
}

// `pool`: كل أصناف المجموعات المتوفرة قبل شرط الشرحة الكاملة؛ منها يُعرف السعر الغالب للسطر المدموج.
function consolidateGeneralPriceItems(items, mode, pool = items) {
  const regular = [];
  const merged = new Map();
  items.filter((item) => !isWazariPriceItem(item)).forEach((item) => {
    const normalizedName = normalizeItemName(item.name || item.itemName || "");
    if (isGeneralShishaPriceItem(item) && /100\s*غ/u.test(normalizedName)) return;
    if (!isGeneralShishaPriceItem(item) || normalizedName.includes("نخله")) {
      regular.push(item);
      return;
    }
    if (window.ozkBulletinLayout.isFakherSpecialPack(normalizedName)) {
      regular.push({ ...item, groupName: "معسل" });
      return;
    }
    const label = shishaPriceLabel(item);
    merged.set(label, [...(merged.get(label) || []), item]);
  });
  const inPool = (label) => pool.filter((item) =>
    !isWazariPriceItem(item) && isGeneralShishaPriceItem(item) &&
    !/100\s*غ/u.test(normalizeItemName(item.name || item.itemName || "")) && shishaPriceLabel(item) === label);
  const mergedLines = [...merged].map(([label, candidates]) => ({
    ...window.ozkBulletinLayout.pickRepresentative(candidates, {
      pool: inPool(label),
      priceOf: (item) => mode === "mufrak" ? itemRetailPrice(item) : Number(itemUnit2Price(item)) || 0,
      unitKeyOf: (item) => `${mode === "mufrak" ? itemUnit1Name(item) : itemUnit2Name(item)}|${itemUnit2Factor(item)}`
    }),
    name: label,
    itemName: label,
    groupName: "معسل",
    sourceKeys: candidates.map((item) => item.key).filter(Boolean)
  }));
  return mergeBulletinNamedGroups([...regular, ...mergedLines], mode);
}

function isMazayaPriceItem(item) {
  const groupName = normalizeItemName(item.groupName || "");
  const itemName = normalizeItemName(item.name || item.itemName || "");
  return groupName.includes("مزايا") || itemName.includes("مزايا");
}

// المزايا 100غ مستبعدة من النشرة (طلب الإدارة): لا تظهر ولا تؤثّر على سعر المزايا
function isMazaya100g(item) {
  return String(item.name || item.itemName || "").includes("100");
}

// دمج أصناف متشابهة في النشرة بسطر واحد (طلب الإدارة) — أضف الاسم القانوني هنا لدمج أي صنف يبدأ به
const BULLETIN_MERGE_NAMES = ["ماستر طويل ورق", "ماستر قصير أزرق"];

function mergeBulletinNamedGroups(items, mode) {
  // القائمة إدارية وصريحة: الاسم الأساسي وما يبدأ به aliases لصنف واحد حتى لو
  // بقيت لهما أسعار قديمة مختلفة. نعتمد بيانات الاسم الأساسي ونحفظ مفاتيح كل
  // aliases كي يؤدي تعديل السطر المدمج إلى توحيد أسعارها في الحفظ التالي.
  const result = [...items];
  BULLETIN_MERGE_NAMES.forEach((display) => {
    const baseN = normalizeItemName(display);
    const named = result
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => {
        const n = normalizeItemName(item.name || item.itemName || "");
      return n === baseN || n.startsWith(baseN + " ");
    });
    if (!named.length) return;
    const exact = named.find(({ item }) => normalizeItemName(item.name || item.itemName || "") === baseN);
    const rep = exact || named[0];
    const anchor = Math.min(...named.map(({ index }) => index));
    result[anchor] = {
      ...rep.item,
      name: display,
      itemName: display,
      sourceKeys: named.map(({ item }) => item.key).filter(Boolean)
    };
    const dropped = named.map(({ index }) => index).filter((index) => index !== anchor);
    dropped.sort((a, b) => b - a).forEach((index) => result.splice(index, 1));
  });
  return result.sort(
    (a, b) =>
      String(a.groupName || "").localeCompare(String(b.groupName || ""), "ar") ||
      String(a.name || "").localeCompare(String(b.name || ""), "ar")
  );
}




// أسعار سطري المزايا: تُؤخذ تلقائيًا من النظام (صفحة الأسعار).
// القيمتان التاليتان احتياطيتان فقط — تُستعمل إذا لم يوجد سعر مُدخَل في النظام.
const MAZAYA_MIX_PRICE = 132;       // مزايا مشكل (شرحة) — احتياطي عند غياب السعر
const MAZAYA_BAHRAINI_PRICE = 135;  // مزايا بحريني (شرحة) — احتياطي عند غياب السعر
const MAZAYA_UNIT2_FACTOR = 12;     // عدد الكروز في شرحة المزايا (لقسمة سعر المفرق على الكروز)

function mergeMazayaPriceItems(items) {
  const allMazaya = items.filter(isMazayaPriceItem);
  if (!allMazaya.length) return items;
  // نستبعد المزايا 100غ نهائيًا من النشرة (لا تظهر ولا تؤثّر على السعر)
  const mazayaItems = allMazaya.filter((it) => !isMazaya100g(it));

  // مزايا مشكل = كل النكهات (أي صنف مزايا ليس بحرينيًا)
  const isBahrainiItem = (it) => normalizeItemName(it.name || it.itemName || "").includes("بحريني");
  const bahrainiItems = mazayaItems.filter(isBahrainiItem);
  const mixItems = mazayaItems.filter((it) => !isBahrainiItem(it));

  // السعر (الجملة) تلقائي من أول صنف مُسعّر؛ والقيمة الثابتة احتياط فقط.
  // نختار صنف المصدر الذي يملك سعر مفرق (retail) حتى يظهر السطر في نشرة المفرق،
  // ونثبّت عدد الكروز بالشرحة = 12 لتُقسم نشرة المفرق على الكروز.
  const base = mazayaItems[0];
  const hasRetailPrice = (it) =>
    Number(it && it.approvedPrice && it.approvedPrice.pricePayload && it.approvedPrice.pricePayload.retail && it.approvedPrice.pricePayload.retail.price) > 0;
  const makeMazayaLine = (name, key, srcItems, fallbackPrice) => {
    const priced = srcItems.find((it) => Number(it.unit2Price) > 0);
    const price = priced ? Number(priced.unit2Price) : fallbackPrice;
    const src = srcItems.find(hasRetailPrice) || priced || srcItems[0] || base;
    return {
      ...src,
      key,
      sourceKeys: srcItems.map((it) => it.key).filter(Boolean),
      name,
      itemName: name,
      groupName: "مزايا",
      unit1Name: "كروز",
      unit1Price: 0,
      unit2Name: "شرحة",
      unit2Factor: MAZAYA_UNIT2_FACTOR,
      unit2Price: price,
      salePrice: price
    };
  };

  const mazayaLines = [];
  if (mixItems.length) mazayaLines.push(makeMazayaLine("مزايا مشكل", "mazaya-mix", mixItems, MAZAYA_MIX_PRICE));
  if (bahrainiItems.length) mazayaLines.push(makeMazayaLine("مزايا بحريني", "mazaya-bahraini", bahrainiItems, MAZAYA_BAHRAINI_PRICE));

  return [...items.filter((item) => !isMazayaPriceItem(item)), ...mazayaLines].sort(
    (a, b) =>
      String(a.groupName || "").localeCompare(String(b.groupName || ""), "ar") ||
      String(a.name || "").localeCompare(String(b.name || ""), "ar")
  );
}

// صنف الأسطورة: سطر واحد بدل كل البنود (طلب الإدارة) — السعر يتبع البيانات تلقائيًا
function isOstoraPriceItem(item) {
  const groupName = normalizeItemName(item.groupName || "");
  const itemName = normalizeItemName(item.name || item.itemName || "");
  return groupName.includes("اسطوره") || itemName.includes("اسطوره");
}

function mergeOstoraPriceItems(items) {
  const ostora = items.filter(isOstoraPriceItem);
  if (!ostora.length) return items;

  const first = ostora.find((it) => it.unit2Price > 0) || ostora[0];
  const ostoraItem = {
    ...first,
    key: "ostora-all",
    sourceKeys: ostora.map((it) => it.key).filter(Boolean),
    name: "معسل الأسطورة",
    itemName: "معسل الأسطورة",
    groupName: "معسل الاسطورة",
    unit1Name: "",
    unit1Price: 0,
    unit2Name: first.unit2Name || "شرحة",
    unit2Factor: first.unit2Factor || 1,
    unit2Price: first.unit2Price > 0 ? first.unit2Price : 0,
    salePrice: first.unit2Price > 0 ? first.unit2Price : first.salePrice
  };

  return [...items.filter((item) => !isOstoraPriceItem(item)), ostoraItem].sort(
    (a, b) =>
      String(a.groupName || "").localeCompare(String(b.groupName || ""), "ar") ||
      String(a.name || "").localeCompare(String(b.name || ""), "ar")
  );
}

function groupCustomerPriceItems(items) {
  const groups = new Map();
  items.forEach((item) => {
    const groupName = item.groupName || "مواد بدون مجموعة";
    if (!groups.has(groupName)) groups.set(groupName, []);
    groups.get(groupName).push(item);
  });
  return [...groups.entries()].map(([name, groupItems]) => ({ name, items: groupItems }));
}

function customerPriceContactMarkup() {
  return customerPriceContacts
    .map(
      (contact) => `
        <span class="price-pdf-contact">
          <b>${escapeHtml(contact.label)}</b>
          ${escapeHtml(contact.value)}
        </span>
      `
    )
    .join("");
}

function pricePdfItem(item) {
  const unit2Label = item.unit2Name || item.unit1Name || "وحدة";
  const unit1Label = item.unit1Name || "حبة";
  const unit2Price = item.unit2Price > 0 ? formatMoney(item.unit2Price) : "";
  const unit1Price = item.unit1Price > 0 ? formatMoney(item.unit1Price) : "";
  const primaryPrice = unit2Price || unit1Price;
  const primaryUnit = unit2Price ? unit2Label : unit1Label;
  const secondaryText = unit2Price && unit1Price ? `${unit1Label}: ${unit1Price}` : "";
  return `
    <div class="price-pdf-item">
      <span class="price-pdf-name">${escapeHtml(item.name || "")}</span>
      <b>${escapeHtml(primaryPrice)}</b>
      <small>${escapeHtml(primaryUnit)}${secondaryText ? ` / ${escapeHtml(secondaryText)}` : ""}</small>
    </div>
  `;
}

function pricePdfItemUnits(item) {
  const nameLength = String(item.name || "").length;
  // الارتفاع الحقيقي ثابت تقريبًا لكل صنف؛ الإضافة فقط عند التفاف الاسم الطويل لسطرين
  return 1 + (nameLength > 42 ? 0.45 : 0);
}

function pricePdfRow(row) {
  if (row.type === "group") {
    return `<h2 class="price-pdf-group-title">${escapeHtml(row.name)}</h2>`;
  }
  return pricePdfItem(row.item);
}

function isSpecialPricePdfGroup(groupName) {
  const normalized = normalizeItemName(groupName || "");
  return ["معسل", "مزايا", "نخلة", "فحم", "ورق", "فيبات", "قداحات", "سلفان"]
    .some((name) => normalized.includes(normalizeItemName(name)));
}

function pricePdfPages(groups) {
  const maxUnits = 47;
  const groupUnits = 1.4;
  const pages = [{ columns: [[], []] }];
  let pageIndex = 0;
  let columnIndex = 0;
  let usedUnits = 0;

  function currentColumn() {
    return pages[pageIndex].columns[columnIndex];
  }

  function nextColumn() {
    columnIndex += 1;
    usedUnits = 0;
    if (columnIndex >= 2) {
      pages.push({ columns: [[], []] });
      pageIndex += 1;
      columnIndex = 0;
    }
  }

  function addRow(row, units) {
    if (usedUnits > 0 && usedUnits + units > maxUnits) nextColumn();
    currentColumn().push(row);
    usedUnits += units;
  }

  groups.filter((group) => !isSpecialPricePdfGroup(group.name)).forEach((group) => {
    let hasGroupTitle = false;
    group.items.forEach((item) => {
      const itemUnits = pricePdfItemUnits(item);
      if (!hasGroupTitle) {
        if (usedUnits > 0 && usedUnits + groupUnits + itemUnits > maxUnits) nextColumn();
        addRow({ type: "group", name: group.name }, groupUnits);
        hasGroupTitle = true;
      } else if (usedUnits > 0 && usedUnits + itemUnits > maxUnits) {
        nextColumn();
        addRow({ type: "group", name: group.name }, groupUnits);
      }
      addRow({ type: "item", item }, itemUnits);
    });
  });

  const specialGroups = groups.filter((group) => isSpecialPricePdfGroup(group.name));
  if (specialGroups.length) {
    const rightNames = ["فحم", "ورق", "فيبات", "قداحات", "سلفان"];
    const right = [];
    const left = [];
    specialGroups.forEach((group) => {
      const target = rightNames.some((name) => normalizeItemName(group.name).includes(normalizeItemName(name)))
        ? right
        : left;
      target.push({ type: "group", name: group.name });
      group.items.forEach((item) => target.push({ type: "item", item }));
    });
    pages.push({ columns: [right, left], special: true });
  }

  const visiblePages = pages.filter((page) => page.columns.some((column) => column.length));
  const lastGeneralPage = [...visiblePages].reverse().find((page) => !page.special);
  if (lastGeneralPage) balanceLastPricePdfPage(lastGeneralPage);
  return visiblePages;
}

// الصفحة العامة الأخيرة قد تحتوي أقل من عمود كامل، فيترك المولد القديم نصف A4 أبيض.
// نقسم صفوفها بين العمودين مع تكرار عنوان المجموعة عند استمرارها في العمود الثاني.
function balanceLastPricePdfPage(page) {
  const rows = [...page.columns[0], ...page.columns[1]];
  const itemCount = rows.filter((row) => row.type === "item").length;
  if (itemCount < 8) return;

  const totalUnits = rows.reduce((sum, row) => sum + (row.type === "group" ? 1.4 : pricePdfItemUnits(row.item)), 0);
  const targetUnits = totalUnits / 2;
  let usedUnits = 0;
  let splitIndex = rows.length;
  let activeGroup = "";
  let splitGroup = "";
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row.type === "group") activeGroup = row.name;
    const units = row.type === "group" ? 1.4 : pricePdfItemUnits(row.item);
    if (usedUnits > 0 && usedUnits + units > targetUnits) {
      splitIndex = index;
      splitGroup = activeGroup;
      break;
    }
    usedUnits += units;
  }
  while (splitIndex < rows.length && rows[splitIndex]?.type === "group") splitIndex++;
  if (splitIndex <= 1 || splitIndex >= rows.length) return;

  const right = rows.slice(0, splitIndex);
  const left = rows.slice(splitIndex);
  if (left[0]?.type === "item" && splitGroup) left.unshift({ type: "group", name: splitGroup });
  page.columns = [right, left];
}

function pricePdfPage(page, index, totalPages, pdfTitle = "قائمة أسعار OZK TOBACCO") {
  const logoSrc = `${window.location.origin}/public/icons/ozk-logo-2026-lockup.png`;
  return `
    <section class="price-pdf-page">
      ${index === 0 ? `
        <header class="price-pdf-header">
          <img class="price-pdf-logo" src="${logoSrc}" alt="OZK TOBACCO" />
          <div class="price-pdf-title-block">
            <h1>${escapeHtml(pdfTitle)}</h1>
            <p>نشرة أسعار الأصناف المتوفرة للزبائن</p>
            <p class="price-pdf-cash">البيع حصراً نقدي</p>
          </div>
          <div class="price-pdf-date">
            <span>تاريخ النشرة</span>
            <b>${escapeHtml(todayIsoDate())}</b>
          </div>
        </header>
        <div class="price-pdf-meta">
          ${customerPriceContactMarkup()}
        </div>
      ` : ""}
      <main class="price-pdf-groups">
        ${page.columns
          .map(
            (column) => `
              <div class="price-pdf-column">
                ${column.map(pricePdfRow).join("")}
              </div>
            `
          )
          .join("")}
      </main>
      <footer class="price-pdf-footer">
        <b>صفحة ${escapeHtml(index + 1)} من ${escapeHtml(totalPages)}</b>
      </footer>
    </section>
  `;
}

function pricePdfBook(groups, pdfTitle = "قائمة أسعار OZK TOBACCO") {
  const pages = pricePdfPages(groups);
  return pages
    .map((page, index) => pricePdfPage(page, index, pages.length, pdfTitle))
    .join("");
}

function normalizedBulletinPdfTheme(theme = state.bulletinPdfTheme) {
  return theme === "light" ? "light" : "dark";
}

function storeBulletinPdfTheme(theme) {
  const normalized = normalizedBulletinPdfTheme(theme);
  state.bulletinPdfTheme = normalized;
  writeJson("bulletin-pdf-theme", normalized);
  return normalized;
}

function freshPublishedBulletinUrl(path) {
  const separator = String(path || "").includes("?") ? "&" : "?";
  return `${path}${separator}fresh=${Date.now()}`;
}

// سعر الصرف رقم قد يحمل كسراً (142.50 لليرة الجديدة): الصحيح بلا كسور، وغيره بخانتين على الأقل. لا يُقرَّب في العرض أبداً.
function formatExchangeRate(value) {
  const rate = Number(value) || 0;
  return rate.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(rate) ? 0 : 2, maximumFractionDigits: 4 });
}

function formatBulletinEnglishInteger(value) {
  const number = Number(value);
  const rounded = Number.isFinite(number) ? Math.round(number) : 0;
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(rounded);
}

// ملاحظة النشرة: نص اختياري لكل صنف (approvedPrice.notes) يُضاف بجانب الاسم في
// النشرة والـPDF بصيغة «الاسم — الملاحظة»، ويُترك الاسم كما هو إن كانت فارغة.
function bulletinItemDisplayName(item) {
  const name = item.name || "";
  const note = String((item.approvedPrice && item.approvedPrice.notes) || "").trim();
  return note ? `${name} — ${note}` : name;
}

// التوزيع كله في القالب المشترك (template.measureLayout) بمحرك src/bulletin-layout.js:
// يقيس كل صف من DOM الحقيقي داخل المجسّ أدناه، ثم يوزّع المجموعات على ثلاثة أعمدة.
// نفس النتيجة تُرسم في المعاينة وتُطبع في الـPDF.
// مقاس صفحة A4 عند 96dpi — المصدر الواحد لهندسة المستندات المطبوعة من الموقع.
const BULLETIN_PAGE_WIDTH_PX = 794;
const BULLETIN_PAGE_HEIGHT_PX = 1123;

// القياس يجب أن يجري بهندسة الطباعة، لا بهندسة الشاشة الحالية. قواعد
// `@media screen and (max-width:720px)` في القالب تُقيَّم على **نافذة العرض**
// لا على عرض العنصر: فعلى iPhone كانت تُصغّر الخطوط وحشوات الصفوف أثناء
// القياس، بينما تُطبع النشرة لاحقاً بأبعاد A4 حيث لا تنطبق تلك القواعد —
// فتخرج الأعمدة المحسوبة أطول من الورقة وتظهر فيوض وقصّ وصفحات زائدة.
// المجس يحمل [data-measure-print] والقالب يستثني هذه النسخة من قواعد الهاتف،
// فيُقاس دائماً بطباعة الطباعة. ويبقى القياس داخل المستند نفسه عمداً: خطوطه
// وأوراق أنماطه محمّلة فعلاً، بينما مستند جديد يبدأ بخطوط غير جاهزة فيقيس
// بأبعاد خط احتياطي وينحرف عن الطباعة الحقيقية.
// **القياس والطباعة يجب أن يستعملا نفس الخط.** ترقيم النشرة يُحسب من ارتفاعات
// تُقاس هنا في مستند التطبيق، ثم تُطبع في إطار طباعة مستقلّ. وخط النشرة يصل
// عبر `@import` من Google Fonts، فقبل وصوله يقيس المجسّ بالخط الاحتياطي
// (Tahoma) وبعده بـAlmarai — والفارق ليس تجميلياً: قياسٌ فعلي على نفس البيانات
// أعطى رأساً 156.375px وعموداً 949px بالاحتياطي مقابل 152.375px و902px بـAlmarai.
//
// إن قِيست الصفحة بخطٍّ ثم طُبعت بآخر، اختلّ الترقيم: لفّ اسمٍ واحد يطيل العمود،
// وتجاوزُ كتلة الأعمدة الأولى لورقتها — ولو ببضعة بكسلات — ينقلها كروم كاملةً
// ويقصّها سفاري (`overflow:hidden`) فتضيع أسعار من نشرة الزبون.
// (ملاحظة Codex P1 على cfcef74.)
//
// فننتظر جهوزية الخط **قبل القياس**، تماماً كما ينتظرها إطار الطباعة قبل
// `print()` في printHtmlDocument. والانتظار محدود بسقف: خطٌّ لا يصل (شبكة
// مقطوعة) يجب ألا يمنع فتح المعاينة ولا التصدير — وعندها يقيس الطرفان
// بالاحتياطي معاً، وهو ما يبقيهما متطابقين أيضاً.
// **وتُرجع القرار الذي وقع فعلاً**، لا مجرّد «انتهى الانتظار». مهلتان مستقلّتان
// (واحدة هنا وأخرى في إطار الطباعة) لا تضمنان اتفاقاً: قد ينتهي انتظار القياس
// بالخط الاحتياطي بينما يصل الخط أثناء انتظار الإطار، فيُقاس بخطٍّ ويُطبع بآخر.
// لذلك يُختم القرار على الترميز نفسه في `bulletinRenderPlan` (السمة
// `data-fallback-font`)، فتحمله نسخةُ الترميز التي تُقاس والتي تُطبع معاً — وهو
// الضمان الوحيد للاتفاق (ملاحظتا Codex P1 على 6508dd7 و20d0c44).
const BULLETIN_FONT_WAIT_CEILING_MS = 3000;
// **هل يرسم المتصفح بخط النشرة فعلاً؟** سؤالٌ لا تُجيب عنه واجهةٌ واحدة:
//   · `document.fonts.check()` يُرجع true أيضاً حين يكون التحميل قد **فشل**
//     (لا شيء «معلّق» بعدها)، فيبدو الخط متاحاً وهو ليس كذلك — أُثبت بحجب
//     Google Fonts عن المستند.
//   · قياس `canvas.measureText` مسارُ مطابقةٍ **منفصل** عن مسار الرسم في DOM،
//     وقد يتأخّر عنه؛ قياسٌ متكرر أعطى نتائج متضاربة بين تشغيلٍ وآخر على نفس
//     الصفحة، فلا يصلح بوابةً.
// الإجابة الصادقة الوحيدة من **نفس المسار الذي يرسم به المتصفح النشرة**: نرسم
// نصّاً في DOM بخط النشرة وبخطّ ضابط ونقارن العرضين. تساويهما يعني أن الخط لم
// يُطبَّق فسقط الرسم إلى الضابط.
//
// والفحص يشمل **كل وزن × كل مجموعة محارف** يطلبها القالب: الأوزان تصل مستقلّةً
// عن بعضها، ومجموعات Google Fonts الفرعية (لاتينية/عربية) تصل مستقلّةً كذلك.
// وصولُ بعضها دون بعض يعني عموداً مقيساً بمقاييس مختلطة، وهو نفس الخلل من باب
// آخر (ملاحظتا Codex P1 على dd324da وadf3f51).
function bulletinFontUsable() {
  const template = window.OZKPriceListTemplate;
  const family = template?.BULLETIN_FONT_FAMILY;
  const weights = template?.BULLETIN_FONT_WEIGHTS;
  const samples = template?.BULLETIN_FONT_SAMPLES;
  if (!family || !Array.isArray(weights) || !weights.length
    || !Array.isArray(samples) || !samples.length || typeof document === "undefined") return false;
  const CONTROL = "monospace";
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:fixed;left:-10000px;top:0;visibility:hidden;pointer-events:none;"
    + "white-space:pre;font-size:40px;line-height:1";
  document.body.appendChild(probe);
  try {
    const widthOf = (fontFamily, weight, text) => {
      probe.style.fontFamily = fontFamily;
      probe.style.fontWeight = String(weight);
      probe.textContent = text;
      return probe.getBoundingClientRect().width;
    };
    return weights.every((weight) => samples.every((sample) => {
      const control = widthOf(CONTROL, weight, sample);
      const candidate = widthOf(`"${family}",${CONTROL}`, weight, sample);
      return Math.abs(candidate - control) > 0.5;
    }));
  } catch {
    return false; // تعذّر القياس: نُثبّت الاحتياطي ولا نخمّن.
  } finally {
    probe.remove();
  }
}

async function awaitBulletinFontReady() {
  const fonts = typeof document !== "undefined" ? document.fonts : null;
  if (!fonts || typeof fonts.ready?.then !== "function") return bulletinFontUsable();
  if (bulletinFontUsable()) return true;
  await Promise.race([
    fonts.ready.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, BULLETIN_FONT_WAIT_CEILING_MS))
  ]);
  return bulletinFontUsable();
}

// آخر توزيع محفوظ بمحتواه: تبديل اللون والتصدير يعيدان بناء البيانات نفسها، فلا يُعاد
// القياس إلا إذا تغيّر شيء مما يُرسم فعلاً (صنف، سعر، وحدة، ترتيب، ترويسة، أو الخط).
let bulletinLayoutMemo = { key: "", layout: null };

function buildMeasuredBulletinLayout(template, groups, renderOptions) {
  const key = JSON.stringify([groups, renderOptions.issueDate, renderOptions.badgeLabelHtml,
    renderOptions.unitLabel, renderOptions.fallbackFontOnly]);
  if (bulletinLayoutMemo.key === key) return bulletinLayoutMemo.layout;
  const probe = document.createElement("div");
  probe.style.cssText = `position:fixed;left:-10000px;top:0;width:${template.PAGE_WIDTH_PX}px;visibility:hidden;pointer-events:none`;
  // الترويسة وحدها تكفي هنا: المجموعات يرسمها القياس بنفسه.
  probe.innerHTML = template.render({ ...renderOptions, groups: [] });
  document.body.appendChild(probe);
  try {
    const layout = template.measureLayout(probe.querySelector(".ozk-price-list"), groups, renderOptions);
    bulletinLayoutMemo = { key, layout };
    return layout;
  } finally {
    probe.remove();
  }
}

// ===== ترتيب النشرة حسب المبيعات =====
//
// المصدر: آخر تقرير ameen_item_sales (الإداري، صافي البيع بعد المرتجع، آخر 30 يوماً).
// قراءة واحدة عند فتح المعاينة، وتبقى صالحة عشر دقائق. تعذّرت القراءة ⇒ آخر ترتيب
// محفوظ في هذا المتصفح (رتب بلا كميات)، وإلا فالتسلسل المعتمد. الترتيب لا يمنع
// النشرة أبداً، ومصدره يُذكر في شريط المعاينة.
const BULLETIN_SALES_TTL_MS = 10 * 60 * 1000;
const BULLETIN_SALES_TIMEOUT_MS = 4000;
const BULLETIN_SALES_RANKS_KEY = "bulletin-sales-ranks";
let bulletinSales = { mode: "none" };

async function loadBulletinSales() {
  if (bulletinSales.mode === "live" && Date.now() - bulletinSales.loadedAt < BULLETIN_SALES_TTL_MS) return;
  const engine = window.ozkBulletinLayout;
  const report = await Promise.race([
    Promise.resolve(dataStore.getLatestItemSalesReport?.()).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), BULLETIN_SALES_TIMEOUT_MS))
  ]);
  const index = engine.buildSalesIndex(report);
  if (index) {
    const toDate = String(index.summary.toDate || report.created_at || "").slice(0, 10);
    bulletinSales = { mode: "live", index, toDate, windowDays: Number(index.summary.windowDays) || 30, loadedAt: Date.now() };
    writeJson(BULLETIN_SALES_RANKS_KEY, {
      toDate, windowDays: bulletinSales.windowDays, ranks: engine.salesRanks(reportItems(latestStockReport()), index)
    });
    return;
  }
  const cached = readJson(BULLETIN_SALES_RANKS_KEY, null);
  bulletinSales = Array.isArray(cached?.ranks) && cached.ranks.length
    ? {
        mode: "cached",
        toDate: cached.toDate,
        windowDays: cached.windowDays,
        ranks: new Map(cached.ranks.map(([guid, groupRank, itemRank]) => [guid, { groupRank, itemRank }]))
      }
    : { mode: "none" };
}

function bulletinSalesNote() {
  const { mode, windowDays, toDate } = bulletinSales;
  if (mode === "live") return `الترتيب حسب مبيعات آخر ${windowDays} يوماً حتى ${toDate}`;
  if (mode === "cached") return `تعذّرت قراءة المبيعات الآن — الترتيب حسب آخر مبيعات موثوقة (${toDate})`;
  return "بيانات المبيعات غير متاحة — الترتيب المعتمد السابق";
}

// معرّفات الأصناف التي يمثّلها سطر النشرة: السطر المدموج يمثّل كل أصنافه (sourceKeys).
function bulletinItemGuids(item, guidByKey) {
  const keys = Array.isArray(item.sourceKeys) && item.sourceKeys.length ? item.sourceKeys : [item.key];
  const guids = keys.map((key) => guidByKey.get(key)).filter(Boolean);
  return guids.length ? guids : [String(item.itemGuid || "").toLowerCase()].filter(Boolean);
}

function orderBulletinGroups(groups) {
  const engine = window.ozkBulletinLayout;
  if (bulletinSales.mode === "none") return window.OZKPriceListTemplate.defaultGroupOrder(groups);
  const guidByKey = new Map(reportItems(latestStockReport()).map((item) =>
    [item.key || normalizeItemName(item.name), String(item.itemGuid || "").toLowerCase()]));
  // أسماء الدمج الإداري مادة واحدة عند الزبون: مبيع السطر يشمل كل أسمائها البديلة، ومنها
  // ما نفد مخزونه فلم يدخل السطر (sourceKeys تحمل المتوفر وحده).
  const aliasKeys = (name) => {
    const base = normalizeItemName(name);
    return [...guidByKey.keys()].filter((key) => key === base || key.startsWith(`${base} `));
  };
  const guidsOf = (item) => bulletinItemGuids(
    BULLETIN_MERGE_NAMES.includes(item.name) ? { ...item, sourceKeys: aliasKeys(item.name) } : item, guidByKey);
  return bulletinSales.mode === "live"
    ? engine.orderGroupsBySales(groups, (item) => engine.salesScoreForGuids(bulletinSales.index, guidsOf(item)))
    : engine.orderGroupsByRank(groups, (item) => engine.bestRank(bulletinSales.ranks, guidsOf(item)));
}

// صفوف النشرة كما تُرسم حرفياً (اسم/وحدة/سعر منسّق). كل ما يظهر في المعاينة
// وفي ملف PDF يمرّ من هنا وحده، فأي مقارنة بينهما تقارن نفس البنية بالضبط.
function bulletinTemplateGroups(dataset) {
  const { items, useSyria } = dataset;
  return orderBulletinGroups(groupCustomerPriceItems(items)).map((group) => ({
    name: group.name,
    items: group.items.map((item) => ({
      name: bulletinItemDisplayName(item),
      unit: item.unit2Name || item.unit1Name || "وحدة",
      price: useSyria
        ? `${formatBulletinEnglishInteger(item.unit2Price)} ل.س`
        : `${Number(item.unit2Price || item.unit1Price || 0).toFixed(2)} $`
    }))
  }));
}

// بصمة البيانات المعروضة فعلاً. المعاينة والتصدير يبنيان كلاهما dataset جديداً
// من نفس المصدر لحظة التنفيذ، وتساوي البصمتين هو ما تفحصه اختبارات الانحدار
// (سعر مادة معدَّل، سعر صرف معدَّل، أو الاثنان معاً).
function bulletinDatasetSignature(dataset) {
  return JSON.stringify({
    useSyria: dataset.useSyria,
    theme: dataset.theme,
    exchangeRate: dataset.exchangeRate,
    groups: bulletinTemplateGroups(dataset).map((group) => [
      group.name,
      group.items.map((item) => [item.name, item.unit, item.price])
    ])
  });
}

// خطة رسم واحدة للنشرة: نفس المجموعات، ونفس خيارات الرسم، و**نفس كائن الـlayout
// المقاس** يُبنى مرة واحدة ثم يُشتقّ منه الرسمُ وعددُ الصفحات معاً.
//
// قبل ذلك كان عدد الصفحات يُحسب بمسار ثانٍ مستقل (template.pageCount بلا ارتفاعات
// مقاسة) فيسقط إلى التقدير القديم layoutGroupsLegacyPages: صفحة رئيسية واحدة +
// صفحة خاصة واحدة = «2 صفحة» دائماً، بينما التصدير يبني layout مقاساً ويُخرج 3.
// المعاينة كانت تكذب على المستخدم بعدد الصفحات. مصدرٌ واحد يُنهي الاختلاف بنيوياً.
function bulletinRenderPlan(dataset) {
  const template = window.OZKPriceListTemplate;
  if (!template) throw new Error("تعذر تحميل تصميم النشرة الجديدة. حدّث الصفحة وجرّب مجدداً.");
  const { useSyria, theme, exchangeRate } = dataset;
  const templateGroups = bulletinTemplateGroups(dataset);
  const syriaFlag = '<span class="new-syria-flag" role="img" aria-label="علم سوريا الجديد"><span class="green"></span><span class="white">★★★</span><span class="black"></span></span>';
  const renderOptions = {
    logoSrc: `${window.location.origin}/public/icons/ozk-logo-2026-lockup.png`,
    issueDate: template.formatArabicIssueDate(new Date()),
    badgeClass: useSyria ? "badge-syp" : "badge-usd",
    // سعر الصرف في الشارة يُقرأ من الـdataset نفسه الذي حُسبت منه أسعار الأصناف،
    // لا من state لحظة الرسم. قراءتهما من مصدرين مختلفين كانت تسمح بخروج نشرة
    // تحمل شارة بسعر صرف جديد وأسعاراً محسوبة بسعر صرف قديم (أو العكس).
    badgeLabelHtml: useSyria
      ? `${syriaFlag} ليرة — مفرق — صرف ${formatExchangeRate(exchangeRate)}`
      : "💵 دولار أمريكي — جملة",
    unitLabel: useSyria ? "سعر المفرق للكروز" : "سعر الكرتونة (جملة)",
    baseUnit: useSyria ? "كروز" : "كرتونة",
    theme: normalizedBulletinPdfTheme(theme)
  };
  // **قرار الخط يُتَّخذ مرة واحدة هنا، ويسافر مع الترميز.** إن لم يكن خط النشرة
  // جاهزاً بكل أوجهه، تُوسَم نسخة الترميز بالسلسلة الاحتياطية — فيقيسها المجسّ
  // بها وتُطبع بها. بلا ذلك يقيس المجسّ بمقاييس مختلطة (ما جهز من الأوجه
  // بـAlmarai والباقي بالاحتياطي) بينما يُطبع المستند بالاحتياطي كاملاً
  // (ملاحظة Codex P1 على 20d0c44).
  renderOptions.fallbackFontOnly = !bulletinFontUsable();
  const layout = buildMeasuredBulletinLayout(template, templateGroups, renderOptions);
  // حارس: كل صف يجب أن يكون له مكان واحد بالضبط في التوزيع. نقص صف = صنف يختفي
  // من نشرة الزبون، فنُبلّغ صراحةً ونمنع التصدير.
  const placed = templateGroups.map(() => 0);
  layout.pages.forEach((page) => page.columns.forEach((column) => column.fragments.forEach((fragment) => {
    placed[fragment.g] += fragment.end - fragment.start;
  })));
  const dropped = templateGroups.filter((group, g) => placed[g] !== group.items.length).map((group) => group.name);
  if (dropped.length) {
    console.error("نشرة الأسعار: مجموعات لم تدخل التوزيع كاملةً:", dropped);
  }
  const markup = template.render({ ...renderOptions, groups: templateGroups, layout });
  return {
    markup,
    pageCount: layout.pages.length,
    dropped,
    layout,
    groups: templateGroups,
    fallbackFont: renderOptions.fallbackFontOnly
  };
}

// غلاف متوافق: يُبقي المستهلكين الحاليين (والفحوص) يطلبون الرسم وحده.
function customerPricePdfMarkup(dataset) {
  return bulletinRenderPlan(dataset).markup;
}

function customerPriceTemplatePageCount(dataset) {
  if (!window.OZKPriceListTemplate) return 0;
  return bulletinRenderPlan(dataset).pageCount;
}

let bulletinPublishTimer = null;

function refreshBulletinStatusNotice() {
  const element = app.querySelector("[data-bulletin-status]");
  if (!element) return;
  if (!state.bulletinStatus) {
    element.hidden = true;
    return;
  }
  element.hidden = false;
  element.className = `bulletin-status ${state.bulletinStatus.type || "muted"}`;
  element.textContent = state.bulletinStatus.msg || "";
}

// تحديث محلي فوري فقط (أثناء الكتابة) — لا يكتب على Supabase. يبقى للمعاينة
// اللحظية فقط؛ الحفظ الفعلي (مصدر الحقيقة) يمر حصراً عبر commitSyriaExchangeRate.
function applySyriaExchangeRateLocally(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  state.syriaExchangeRate = rate;
  writeJson("syria-exchange-rate", rate);
  return rate;
}

// ترقيم تسلسلي لعمليات حفظ سعر الصرف. تغييران متتاليان سريعان (A ثم B) قد
// يعود ردّاهما بترتيب معكوس، وكان رد A المتأخر يكتب A فوق B في state — فيخرج
// PDF بسعر صرف سابق رغم أن آخر ما أكّده المستخدم هو B. نتجاهل رد أي عملية
// تجاوزتها عملية أحدث.
let syriaExchangeRateCommitSeq = 0;

// الترقيم وحده يحمي state فقط، لا ترتيب الكتابة على الخادم: لو انطلقت كتابتا
// A وB معاً فقد تصل B أولاً وA بعدها، فيستقرّ Supabase على A بينما تعرض
// الواجهة B — والنشر الآلي يقرأ Supabase فيبني النشرة على سعر قديم. لذلك
// نُسلسل الكتابة: لا تبدأ عملية قبل انتهاء سابقتها، فيطابق ترتيب الخادم
// ترتيب تأكيد المستخدم بالضبط.
let syriaExchangeRateWriteChain = Promise.resolve();
// آخر قيمة حُفظت فعلاً على الخادم — إليها نعود إذا فشل الحفظ، كي لا تبقى
// قيمة غير محفوظة معروضة وكأنها معتمدة.
let lastPersistedSyriaExchangeRate = null;
// نتيجة آخر عملية حفظ انتهت في الطابور: رقمها التسلسلي، ونجاحها، وقيمتها.
// المتأخرون يقرأون هذه بدل state المحلية، لأن state قد تعرض قيمة أحدث ما زالت
// مطوّبة في الطابور ولم تصل الخادم بعد.
let syriaExchangeRateLastOutcome = { seq: 0, ok: false, value: null, error: null };

// ينتظر استقرار طابور الكتابة كاملاً ثم يُرجع القيمة المعتمدة فعلاً على الخادم.
// قد تُطوَّب عمليات جديدة أثناء الانتظار، فنكرر حتى لا يتبدّل الطابور. وإن كانت
// آخر عملية قد فشلت فلا قيمة معتمدة إطلاقاً: نرمي خطأها كي لا ينطلق نشر على
// سعر لم يُحفظ.
async function settledSyriaExchangeRate() {
  let awaited = null;
  while (awaited !== syriaExchangeRateWriteChain) {
    awaited = syriaExchangeRateWriteChain;
    await awaited;
  }
  const outcome = syriaExchangeRateLastOutcome;
  if (!outcome.ok) throw outcome.error || new Error("تعذر حفظ سعر الصرف");
  applySyriaExchangeRateLocally(outcome.value);
  return outcome.value;
}

// الحفظ الفعلي لسعر الصرف: يكتب على جدول Supabase bulletin_exchange_rate —
// المصدر الوحيد للحقيقة الذي تقرأ منه المعاينة وPDF والنشر الآلي جميعاً.
async function commitSyriaExchangeRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  const seq = ++syriaExchangeRateCommitSeq;
  applySyriaExchangeRateLocally(rate);
  const write = syriaExchangeRateWriteChain.then(() => dataStore.setSyriaExchangeRate(rate));
  // فشل عملية لا يكسر الطابور: من بعدها ينتظر انتهاءها ثم ينطلق. ويسجّل الطابور
  // نتيجة كل عملية كي يعرف المتأخرون هل اعتُمدت آخر قيمة فعلاً أم فشلت.
  syriaExchangeRateWriteChain = write.then(
    (result) => {
      const persisted = Number(result);
      if (Number.isFinite(persisted) && persisted > 0) lastPersistedSyriaExchangeRate = persisted;
      syriaExchangeRateLastOutcome = { seq, ok: true, value: persisted, error: null };
    },
    (error) => {
      syriaExchangeRateLastOutcome = { seq, ok: false, value: null, error };
    }
  );
  let saved;
  try {
    saved = await write;
  } catch (error) {
    // لم يصل شيء إلى الخادم. إن كنا آخر ما أكّده المستخدم نعود إلى آخر قيمة
    // محفوظة فعلاً؛ وإن سبقتنا عملية أحدث فهي صاحبة الكلمة ولا نلمس state.
    if (seq === syriaExchangeRateCommitSeq && lastPersistedSyriaExchangeRate !== null) {
      applySyriaExchangeRateLocally(lastPersistedSyriaExchangeRate);
    }
    throw error;
  }
  // عملية أحدث سبقتنا: قيمتها قد تكون ما زالت مطوّبة في الطابور ولم تصل الخادم.
  // إرجاع state المحلية هنا كان يسمح لـpublishBulletin بإطلاق الـworkflow — وهو
  // يقرأ السعر من Supabase — بينما الخادم ما زال على قيمتنا القديمة. لذلك ننتظر
  // استقرار الطابور ونُرجع ما اعتُمد فعلاً، أو نرمي إن فشلت الأحدث.
  if (seq !== syriaExchangeRateCommitSeq) return settledSyriaExchangeRate();
  applySyriaExchangeRateLocally(saved);
  return saved;
}

// نلتقط قيمة الحقل المرئية قبل أي حفظ قد يعيد رسم صفحة التسعير.
// بهذا تبقى المعاينة وPDF والنشر على نفس سعر الصرف الذي كتبه المستخدم الآن.
async function capturePublishedExchangeRate() {
  const rateInput = app.querySelector("[data-published-exchange-rate]");
  return commitSyriaExchangeRate(rateInput?.value ?? state.syriaExchangeRate);
}

function scheduleBulletinPublish(options = {}) {
  clearTimeout(bulletinPublishTimer);
  const label = options.label || "السعر";
  if (!localStorage.getItem("gh_publish_token")) {
    state.bulletinStatus = options.cloudFallback === false
      ? { type: "muted", msg: `حُفظ ${label} على هذا الجهاز. اضغط «اعتماد ونشر» لتطبيقه على النشرة العامة.` }
      : { type: "success", msg: `حُفظ ${label} — ستلتقطه السحابة تلقائياً خلال 15 دقيقة. زر «اعتماد ونشر» يبقى للنشر الفوري فقط.` };
    refreshBulletinStatusNotice();
    return;
  }
  state.bulletinStatus = { type: "muted", msg: `حُفظ ${label} — ستُحدّث النشرة تلقائياً بعد انتهاء تعديلاتك.` };
  refreshBulletinStatusNotice();
  bulletinPublishTimer = setTimeout(() => publishBulletin({ storedTokenOnly: true }), 15000);
}

function dispatchBulletinWorkflow(token) {
  const REPO = "ozkkhallouf-ux/tobacco-web";
  const WORKFLOW = "generate-price-lists.yml";
  return fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/vnd.github+json",
      },
      // لا حقل rate هنا عمداً — الـworkflow يقرأ سعر الصرف من Supabase
      // (bulletin_exchange_rate) مباشرة، وcommitSyriaExchangeRate هو ما يحدّده.
      body: JSON.stringify({ ref: "main" }),
    }
  );
}

async function publishBulletin(options = {}) {
  clearTimeout(bulletinPublishTimer);
  let rate;
  try {
    rate = await capturePublishedExchangeRate();
  } catch (error) {
    setNotice("error", `تعذر حفظ سعر الصرف: ${safeErrorMessage(error)}`);
    render();
    return;
  }
  if (rate === null) {
    setNotice("error", "أدخل سعر صرف صحيح قبل نشر النشرة.");
    render();
    return;
  }

  let token = localStorage.getItem("gh_publish_token");
  if (!token) {
    if (options.storedTokenOnly) return;
    token = prompt("أدخل GitHub Token لنشر النشرة (يُحفظ مرة واحدة على هذا الجهاز):");
    if (!token) return;
    localStorage.setItem("gh_publish_token", token.trim());
  }

  state.bulletinStatus = { type: "muted", msg: "⏳ جارٍ إرسال طلب التوليد..." };
  render();

  try {
    const resp = await dispatchBulletinWorkflow(token);

    if (resp.status === 204) {
      state.bulletinStatus = {
        type: "success",
        msg: `✅ تم إرسال سعر الصرف ${formatExchangeRate(rate)} — ستتولد النسختان الداكنة والفاتحة خلال دقيقتين، وبعدها افتح الروابط العلوية.`,
      };
    } else if (resp.status === 401 || resp.status === 403) {
      localStorage.removeItem("gh_publish_token");
      state.bulletinStatus = { type: "error", msg: "❌ Token غير صحيح أو منتهي — أعد المحاولة وأدخل token جديد." };
    } else {
      state.bulletinStatus = { type: "error", msg: `❌ خطأ ${resp.status} — تحقق من صلاحيات Token.` };
    }
  } catch {
    state.bulletinStatus = { type: "error", msg: "❌ تعذر الاتصال بـ GitHub. تحقق من الإنترنت." };
  }
  render();
}

// يجهّز عناصر النشرة (مع التحقق وتحويل العملة). دالة **خالصة من أي أثر جانبي**:
// لا setNotice ولا render — كانت تستدعي render() من داخلها، فأصبح استدعاؤها من
// داخل render() (وهو ما تحتاجه المعاينة الحيّة) استدعاءً متكرراً بلا نهاية.
// `exchangeRate` يُمرَّر صراحةً ولا يُقرأ من state هنا، كي تُحسب أسعار المفرق
// وشارة سعر الصرف من رقم واحد بعينه لا من قراءتين منفصلتين قد تختلفان.
function prepareBulletinItems(useSyria = false, exchangeRate = Number(state.syriaExchangeRate) || 0) {
  const latest = latestStockReport();
  // الوضع من نوع النشرة المصدَّرة لا من تبويب الصفحة: تصدير نشرة السوري
  // والصفحة على وضع الجملة كان يدمج بقرار الوضع الخاطئ.
  const bulletinMode = useSyria ? "mufrak" : "jumla";
  // بوابة الأمان: state.publicBulletinHidden يساوي null حين تعذّرت قراءة
  // الأصناف المخفية عن الزبائن ولا توجد نسخة محلية موثوقة يُركن إليها (راجع
  // loadPublicBulletinHidden). التوليد يتوقف هنا كلياً بدل إظهار كل الأصناف
  // تلقائياً — فقد يكون من بينها صنف أخفاه المالك عمداً. لا أثر على المخزون أو المبيعات.
  if (state.publicBulletinHidden === null) {
    return {
      ok: false,
      message:
        "تعذّر تحديث إعدادات إخفاء الأصناف عن الزبائن ولا توجد نسخة موثوقة محفوظة. " +
        "توليد النشرة متوقف مؤقتاً كي لا يُظهر صنفاً مخفياً عمداً — تحقق من الاتصال وحدّث الصفحة."
    };
  }

  // الترشيح أولاً ثم الدمج: النشرة تُبنى من الأصناف المؤهَّلة وحدها.
  let items = customerPriceListItems(bulletinMode, { skipMerge: true });

  // إخفاء المالك قبل أي تفرّع (وزاري/عام، دولار/سوري) — نفس الترتيب ونفس
  // المصدر المشترك (src/bulletin-visibility.js) الذي يستعمله مولّد النشرات
  // المستقل (scripts/generate-price-lists.mjs). المصدر هنا عمداً النافذة
  // العامة (isHiddenFromCustomers عبر state.publicBulletinHidden) لا الجدول
  // المقيَّد بالمالك (isItemHidden) — وإلا يرى أي موظف غير مالك فهرساً فارغاً
  // صامتاً بسبب RLS فيظهر له الصنف المخفي في معاينته وتصديره (ملاحظة Codex P1
  // على PR #443، الجزء المتعلق بغير المالك). لا أثر على المخزون أو approved_price_items.
  items = items.filter((item) => !isHiddenFromCustomers(item));

  // الترشيح الكامل قبل الدمج في النشرتين، كترتيب المولّد حرفياً:
  // الجملة تستبعد ما دون وحدة ثانية كاملة، والسوري يستبعد ما لا سعر مفرق له.
  // بدون ترشيح السوري أولاً قد يُختار ممثّل بلا سعر مفرق فتسقط المجموعة كلها
  // لاحقاً رغم وجود صنف مسعّر فيها.
  const available = items;
  if (useSyria) items = items.filter((item) => itemRetailPrice(item) > 0);
  else items = items.filter(hasFullSecondUnit);
  items = consolidateGeneralPriceItems(items, bulletinMode, available);

  if (useSyria) {
    // نشرة المفرّق: سعر المفرق يُدخل بسعر الكرتونة بالدولار → يقسم على عدد الكروز ثم × سعر الصرف
    const rate = Number(exchangeRate) || 0;
    items = items
      .map((item) => {
        const retail = itemRetailPrice(item);
        const factor = itemUnit2Factor(item);
        return { ...item, unit2Price: Math.round((retail / factor) * rate), unit2Name: item.unit1Name || "كروز", unit2Factor: 1, unit1Price: 0, unit1Name: "" };
      })
      .filter((item) => item.unit2Price > 0);
  } else {
    // نشرة الجملة: سعر الكرتونة (الوحدة الثانية) بالدولار
    items = items
      .map((item) => {
        const whole = item.unit2Price > 0 ? item.unit2Price : item.unit1Price;
        const wholeName = item.unit2Price > 0 ? (item.unit2Name || "كرتونة") : (item.unit1Name || "وحدة");
        return { ...item, unit2Price: whole, unit2Name: wholeName, unit2Factor: 1, unit1Price: 0, unit1Name: "" };
      })
      .filter((item) => item.unit2Price > 0);
  }

  if (!latest || !items.length) return { ok: false, message: "لا توجد مواد متوفرة ومُسعّرة لإنشاء نشرة PDF." };
  if (!window.OZKPriceListTemplate) return { ok: false, message: "تصميم النشرة الجديدة لم يتحمّل. حدّث الصفحة وجرّب مرة أخرى." };
  return { ok: true, items, latest };
}

// **مصدر الحقيقة الوحيد للنشرة.** يُعاد تنفيذها كاملةً في كل مرة تُرسم فيها
// المعاينة وفي كل مرة يُصدَّر فيها PDF، فتُقرأ الأسعار المعتمدة وسعر الصرف من
// state الحالي في تلك اللحظة وتُشتقّ منهما أسعار النشرة من جديد.
//
// العطل الذي تُغلقه: كانت المعاينة تُجمّد `items` داخل state.pricePreview عند
// الفتح، ويُصدَّر PDF لاحقاً من تلك اللقطة — فأي تعديل لسعر مادة أو لسعر الصرف
// بعد فتح المعاينة كان يظهر في الواجهة ولا يصل إلى الملف. لا لقطة بعد الآن:
// لا يمكن للتصدير أن يستعمل بيانات أقدم من المعاينة لأنه يبنيها هو بنفسه.
function buildBulletinDataset(useSyria = false, theme = state.bulletinPdfTheme) {
  const exchangeRate = Number(state.syriaExchangeRate) || 0;
  if (useSyria && !(exchangeRate > 0)) {
    return { ok: false, message: "أدخل سعر صرف صحيحاً أكبر من صفر قبل معاينة النشرة السورية." };
  }
  const prepared = prepareBulletinItems(useSyria, exchangeRate);
  if (!prepared.ok) return prepared;
  return {
    ok: true,
    dataset: {
      useSyria,
      theme: normalizedBulletinPdfTheme(theme),
      exchangeRate,
      items: prepared.items,
      latest: prepared.latest
    }
  };
}

// يفتح معاينة النشرة قبل التصدير. لا يخزّن أي بيانات نشرة في state — فقط
// اختيار النوع والثيم؛ البيانات تُبنى عند كل رسم من buildBulletinDataset.
async function openPricePreview(useSyria = false, theme = state.bulletinPdfTheme) {
  if (useSyria && !state.syriaRateConfirmed) {
    state.showExchangeModal = true;
    render();
    return;
  }
  state.syriaRateConfirmed = false;
  // تحديث فهرس الإخفاء العام قبل كل فتح معاينة — يضمن أن المعاينة والتصدير
  // اللاحق (exportPricePreview، متزامن ولا يستطيع الانتظار بنفسه) يستعملان
  // أحدث حالة متاحة بدل ما حُمِّل عند بدء التشغيل فقط.
  // والمبيعات للترتيب. الترقيم يُقاس عند كل رسم للمعاينة، فلا نرسمها قبل أن يجهز الخط.
  await Promise.all([loadPublicBulletinHidden(), loadBulletinSales(), awaitBulletinFontReady()]);
  const built = buildBulletinDataset(useSyria, theme);
  if (!built.ok) {
    setNotice("error", built.message);
    render();
    return;
  }
  bindPricePreviewHistory();
  let historyEntry = false;
  try {
    if (typeof history !== "undefined" && typeof history.pushState === "function") {
      history.pushState({ ozkPricePreview: true }, "");
      historyEntry = true;
    }
  } catch {
    // بعض بيئات العرض تمنع pushState — الإغلاق يبقى متاحاً بالزر وبـEscape.
  }
  // printStatus: null قبل أي محاولة · "opened" بعد فتح ورقة نظام الطباعة ·
  // "blocked" حين يرفض المتصفح فتحها (حجب نوافذ/طباعة) فيظهر زر إعادة المحاولة.
  state.pricePreview = { open: true, useSyria, theme: storeBulletinPdfTheme(theme), historyEntry, printStatus: null };
  render();
}

function pricingRowTimestamp(row) {
  const value = row?.updatedAt || row?.approvedAt || row?.updated_at || row?.approved_at || row?.createdAt || row?.created_at || "";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function newestApprovedPriceForKeys(keys) {
  const wanted = new Set((keys || []).filter(Boolean));
  return (state.approvedPriceItems || []).reduce((newest, row) => {
    if (!wanted.has(row.itemKey)) return newest;
    return !newest || pricingRowTimestamp(row) > pricingRowTimestamp(newest) ? row : newest;
  }, null);
}

function pricingFormNeedsSave(form) {
  if (form.dataset.dirty === "true") return true;
  let sourceKeys = [];
  try {
    sourceKeys = JSON.parse(form.dataset.sourceKeys || "[]").filter(Boolean);
  } catch {
    sourceKeys = [];
  }
  const saved = newestApprovedPriceForKeys([form.dataset.itemKey || "", ...sourceKeys]);
  const wholesaleText = formValue(form, "wholesalePrice");
  const retailText = formValue(form, "retailPrice");
  const wholesale = toPositivePrice(wholesaleText);
  const retail = toPositivePrice(retailText);
  return (wholesaleText !== "" && !samePrice(wholesale, Number(saved?.unit2Price || 0))) ||
    (retailText !== "" && !samePrice(retail, Number(saved?.pricePayload?.retail?.price || 0)));
}

// الطباعة وPDF يجب أن يعكسا ما كتبه المستخدم الآن، حتى لو لم يطلق المتصفح
// حدث input أو انتقل المستخدم مباشرةً من الحقل إلى زر المعاينة.
async function savePendingPricingEdits() {
  const pendingForms = [...app.querySelectorAll("[data-form='pricing-item']")].filter(pricingFormNeedsSave);
  for (const form of pendingForms) {
    const saved = await savePricingItem(form);
    if (!saved) return false;
  }
  // نبني المعاينة من تأكيد القاعدة بعد الحفظ، لا من نسخة state سابقة.
  await loadApprovedPriceItems();
  return true;
}

async function openFreshPricePreview(useSyria = false, theme = state.bulletinPdfTheme) {
  // يجب التقاط السعر قبل savePendingPricingEdits لأن حفظ صنف واحد قد يستدعي
  // render ويستبدل الحقل المرئي بنسخة state القديمة.
  //
  // `capturePublishedExchangeRate` دالة async: كانت تُستدعى بلا await ويُقارن
  // ناتجها بـnull — والناتج Promise دائماً، فالشرط لا يتحقق أبداً (سعر صرف صفر
  // أو فارغ كان يمرّ)، والأخطر أن كتابة السعر الجديدة كانت تنتهي **بعد** بناء
  // النشرة أحياناً فتُبنى على السعر القديم. الآن ننتظر التثبيت فعلياً قبل أي
  // بناء بيانات.
  if (useSyria && app.querySelector("[data-published-exchange-rate]")) {
    let rate;
    try {
      rate = await capturePublishedExchangeRate();
    } catch (error) {
      setNotice("error", `تعذر حفظ سعر الصرف: ${safeErrorMessage(error)}`);
      render();
      return;
    }
    if (rate === null) {
      setNotice("error", "أدخل سعر صرف صحيحاً أكبر من صفر قبل معاينة النشرة السورية.");
      render();
      return;
    }
    state.syriaRateConfirmed = true;
  }
  if (!(await savePendingPricingEdits())) {
    if (useSyria) state.syriaRateConfirmed = false;
    return;
  }
  await openPricePreview(useSyria, theme);
}

// إغلاق المعاينة يُسقط أيضاً مدخل التاريخ الذي أضافه فتحها، فيرجع زر «رجوع»
// في المتصفح/الهاتف إلى الشاشة السابقة لا إلى المعاينة من جديد.
// إطار الطباعة المخفي يبقى في الصفحة حتى afterprint أو حتى المهلة الاحتياطية
// (60 ثانية) — وعلى iOS كثيراً ما لا يصل afterprint. إغلاق المعاينة يعني أن
// المستخدم انتهى، فنُسقط الإطار فوراً بدل تركه ومعه مستند النشرة كاملاً بالذاكرة.
// حذفُ الإطار وحده لا يكفي: حجز عنوان الطباعة يُحرَّر في `cleanup` الخاص به،
// و`cleanup` لا يصل إلا عبر `afterprint` أو السقف الاحتياطي — وكلاهما لا
// يُجدَّل إلا **بعد** أن تُستدعى الطباعة فعلاً. فإغلاق المعاينة على الهاتف قبل
// ذلك (زر رجوع أو إغلاق خلال أول ربع ثانية) كان يترك اسم المستند — واسم الزبون
// معه — في عنوان التبويب إلى أن تُعاد الطباعة أو تُحمَّل الصفحة من جديد.
function removePrintFrame() {
  document.querySelectorAll("iframe[data-print-frame]").forEach((frame) => {
    if (typeof frame.ozkPrintCleanup === "function") frame.ozkPrintCleanup();
    frame.remove();
  });
}

function closePricePreview() {
  if (!state.pricePreview) return;
  const cameFromHistory = state.pricePreview.historyEntry === true;
  state.pricePreview = null;
  removePrintFrame();
  if (cameFromHistory && typeof history !== "undefined" && typeof history.back === "function") {
    history.back();
  }
  render();
}

// زر «رجوع» في المتصفح وإيماءة الرجوع في الهاتف يجب أن يُغلقا المعاينة بدل
// الخروج من التطبيق كله. فتح المعاينة يدفع مدخل تاريخ واحداً، والرجوع يلتقطه.
let pricePreviewHistoryBound = false;
function bindPricePreviewHistory() {
  if (pricePreviewHistoryBound || typeof window === "undefined") return;
  pricePreviewHistoryBound = true;
  window.addEventListener("popstate", () => {
    if (!state.pricePreview?.open) return;
    state.pricePreview = null;
    // نفس تنظيف closePricePreview — هذا المسار لا يمرّ بها (مدخل التاريخ استُهلك).
    removePrintFrame();
    render();
  });
}

// عنوان النشرة/الملف. يتولّد من نوع النشرة وتاريخ التصدير الفعلي — لا اسم ثابت.
// شريط توضيحي داخل المعاينة. الحفظ والمشاركة يحدثان في **نافذة النظام** التي
// تفتحها الطباعة الأصلية، وهذا ما لا يعرفه المستخدم على الهاتف: بلا هذا الشرح
// تبدو النقرة وكأنها لم تفعل شيئاً. وعند الحجب نعرض السبب وزر إعادة محاولة بدل
// ترك الشاشة صامتة.
function bulletinPrintHintMarkup(printStatus) {
  if (printStatus === "blocked") {
    return `
          <div class="price-preview-hint is-blocked" role="alert">
            <span>\u26a0\ufe0f المتصفح منع فتح نافذة الطباعة. اسمح بالنوافذ المنبثقة لهذا الموقع ثم أعد المحاولة.</span>
            <button class="button primary" type="button" data-action="retry-price-print">إعادة المحاولة</button>
          </div>`;
  }
  if (printStatus === "opened") {
    return `
          <div class="price-preview-hint is-open" role="status">
            <span>\u2705 فُتحت نافذة النظام. اختر منها «حفظ بصيغة PDF» للحفظ في الملفات، أو زر المشاركة لإرسالها. إن لم تظهر، اضغط «حفظ / مشاركة PDF» مجدداً.</span>
          </div>`;
  }
  return `
          <div class="price-preview-hint" role="note">
            <span>\u2139\ufe0f زر «حفظ / مشاركة PDF» يفتح نافذة الطباعة في نظامك — ومنها تختار «حفظ بصيغة PDF» أو المشاركة. لا يجري التنزيل داخل الصفحة.</span>
          </div>`;
}

function bulletinDocumentTitle(dataset) {
  return dataset.useSyria ? "نشرة المفرّق (ليرة)" : "نشرة الجملة (دولار)";
}

function bulletinCurrencyCode(dataset) {
  return dataset && dataset.useSyria ? "SYP" : "USD";
}

// اسم ملف النشرة من القاعدة المركزية نفسها (`archiveDocumentTitle`) لا من صيغة
// مستقلة هنا: صيغتان لنفس المستند تنحرفان عن بعضهما عند أول تعديل.
function bulletinDocumentFilename(dataset) {
  return archiveDocumentTitle("price_list", {
    currency: bulletinCurrencyCode(dataset),
    date: todayIsoDate()
  });
}

// تصدير النشرة إلى PDF عبر **طباعة المتصفح الأصلية** («حفظ بصيغة PDF»).
//
// لماذا لا html2canvas/html2pdf: المسار السابق كان يرسم النشرة على canvas ثم
// يقصّها إلى صفحات، وثبت بالقياس الفعلي (Chromium وWebKit، فاتح وداكن، هاتف
// وسطح مكتب) أنه يفشل بثلاث طرق متزامنة لا يمكن ترقيعها:
//   1. `foreignObjectRendering:true` يُسلسل القالب إلى SVG يُحمَّل كصورة data:
//      — وهو سياق معزول لا يُحمّل أي مورد خارجي ولا أي stylesheet خارج الشجرة
//      المُسلسَلة. لذلك سقط الشعار وخط Almarai، وفي مسار الهاتف (الذي كان يمرّر
//      <section> وحده دون وسم <style> المجاور) سقط الـCSS كله فخرجت صفحة
//      **بيضاء بنص أسود مع شريط أسود** — عين عطل «نصف الصفحة أسود ونصفها أبيض».
//   2. حساب المقاس في نفس المسار يعتمد `Math.max(windowWidth, width)`، فأي
//      نافذة أعرض من 794px تُنتج SVG أعرض من الـcanvas ثم يُرسم مقصوصاً: عمود
//      واحد ضيّق و~40% من الصفحة فارغ.
//   3. إيقاف `foreignObjectRendering` يُصلح المقاس لكنه يكسر تشكيل الحروف
//      العربية (تخرج مفكّكة معكوسة الترتيب).
// أضف إلى ذلك أن `margin-top:8px` + `min-height:1123px` كانا يدفعان كل صفحة
// ثانوية ~8.5px خلف حدّ الورقة، فيحشر html2pdf **ورقة فارغة كاملة** بعد كل
// صفحة (قياس فعلي: 6 صفحات لمحتوى 4 صفحات، الثالثة والخامسة فارغتان).
//
// الطباعة الأصلية لا تعاني أياً من ذلك: التشكيل العربي من محرك المتصفح نفسه،
// وفواصل الصفحات من `break-before:page` فلا تظهر صفحات بيضاء، والخلفية الداكنة
// تُرسم من html/body عبر documentBackgroundCss. وهي نفس الطريقة التي يستعملها
// `scripts/generate-pdfs.mjs` لتوليد النشرات المنشورة (وهي التي تخرج سليمة).
function exportBulletinPdf(dataset) {
  const template = window.OZKPriceListTemplate;
  if (!template) {
    setNotice("error", "تصميم النشرة الجديدة لم يتحمّل. حدّث الصفحة وجرّب مرة أخرى.");
    render();
    return false;
  }
  // فرق مقصود: `title` نصّ بشري للتنبيه على الشاشة («نشرة الجملة (دولار)»)،
  // و`fileTitle` هو اسم الملف. كان الأول يُمرَّر إلى printHtmlDocument فيدهس
  // الثاني داخل `withDocumentTitle` — فيُحسب اسم الملف الصحيح ثم يُرمى.
  const title = bulletinDocumentTitle(dataset);
  const fileTitle = bulletinDocumentFilename(dataset);
  const plan = bulletinRenderPlan(dataset);
  // نشرة ناقصة أسوأ من نشرة متأخّرة: لو أفلتت مجموعة من التوزيع فأصنافها تختفي
  // من الملف الذي يصل الزبون بلا أي أثر. نرفض التصدير ونسمّي المجموعة صراحةً.
  if (plan.dropped.length) {
    setNotice("error", `تعذّر التصدير: مجموعات لم تدخل التوزيع وستختفي أصنافها — ${plan.dropped.join("، ")}.`);
    render();
    return false;
  }
  const documentHtml = template.printDocument({
    theme: dataset.theme,
    title: fileTitle,
    // نفس ناتج خطة الرسم التي تعرضها المعاينة حرفياً.
    // قرار الخط مختوم داخل الترميز نفسه (`data-fallback-font`)، فما يُطبع هو
    // ما قِيس بالضبط بلا وسيطٍ إضافي هنا.
    bodyHtml: plan.markup
  });
  // الحفظ والمشاركة يجريان داخل **نافذة النظام** التي تفتحها الطباعة الأصلية،
  // لا داخل الصفحة: لا نولّد Blob ولا نستعمل navigator.share({files}) ولا نقدّم
  // تنزيلاً مباشراً. مسار الـBlob القديم (تحويل الـDOM إلى لوحة رسم) هو نفسه
  // سبب عطل PDF على الهاتف، فلا يُعاد. الوصف الدقيق: «مشاركة/حفظ عبر نافذة النظام».
  if (state.pricePreview) state.pricePreview.printStatus = "opened";
  printHtmlDocument(documentHtml, {
    title: fileTitle,
    archive: { docType: "price_list", meta: { date: todayIsoDate(), currency: bulletinCurrencyCode(dataset) } },
    onError: () => {
      // حجب الطباعة/النوافذ: نُبقي المعاينة مفتوحة ونعرض سبباً واضحاً وزر إعادة
      // محاولة، بدل إغلاق الشاشة وترك المستخدم بلا مخرج ولا تفسير.
      if (state.pricePreview) state.pricePreview.printStatus = "blocked";
      setNotice("error", "المتصفح منع فتح نافذة الطباعة. اضغط «إعادة المحاولة».");
      render();
    }
  });
  setNotice("success", `${title}: ${dataset.items.length} صنف — اختر «حفظ بصيغة PDF» أو «مشاركة» من نافذة النظام.`);
  return true;
}

// تصدير من شاشة المعاينة. **يُعاد بناء البيانات هنا من جديد** بدل استعمال أي
// لقطة محفوظة عند فتح المعاينة — هذا ما يضمن أن سعر مادة عُدِّل أو سعر صرف
// تغيّر قبل الضغط مباشرةً يصل إلى الملف كما يصل إلى الشاشة.
function exportPricePreview() {
  const preview = state.pricePreview;
  if (!preview) return;
  // **لا انتظار هنا.** فتحُ المعاينة انتظر جهوزية الخط قبل أول قياس، فحين يصل
  // المستخدم إلى هذا الزر تكون الحالة مستقرّة؛ وإعادة انتظارها عند كل ضغطة
  // تُضيف حتى ثلاث ثوانٍ صامتة بين الضغط وفتح ورقة الطباعة — ضررٌ حقيقي على
  // هاتف بطيء بلا مكسب. والاتفاق بين القياس والطباعة يأتي من `bulletinRenderPlan`
  // الذي يختم قرار الخط على الترميز، فيُقاس ويُطبع بنفسه.
  const built = buildBulletinDataset(preview.useSyria, preview.theme);
  if (!built.ok) {
    setNotice("error", built.message);
    render();
    return;
  }
  if (!exportBulletinPdf(built.dataset)) return;
  // **لا نُغلق المعاينة هنا.** نافذة نظام الطباعة تفتح فوق الصفحة، وإغلاق
  // المعاينة تحتها كان يترك المستخدم — بعد أن يُلغي أو يُنهي الحفظ — على شاشة
  // أخرى بلا أي أثر لما جرى، ويجعل «إعادة المحاولة» بعد الحجب مستحيلة أصلاً.
  // تبقى مفتوحة وتعرض حالتها، والخروج بزر «رجوع» أو Escape أو رجوع المتصفح.
  render();
}

function setPricePreviewTheme(theme) {
  if (!state.pricePreview) return;
  state.pricePreview.theme = storeBulletinPdfTheme(theme);
  render();
}

function approvedPriceMap() {
  return new Map((state.approvedPriceItems || []).filter((item) => item.itemKey).map((item) => [item.itemKey, item]));
}

function isSameIsoDay(value, isoDay = todayIsoDate()) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10) === isoDay;
  return date.toISOString().slice(0, 10) === isoDay;
}

function pricingWorklistItems({ ignoreSearch = false } = {}) {
  const prices = approvedPriceMap();
  const query = normalizeItemName(state.pricingSearch);
  return liveAvailableItems()
    .map((item) => {
      const key = item.key || normalizeItemName(item.name);
      const price = prices.get(key);
      return {
        ...item,
        key,
        itemGuid: item.itemGuid || price?.itemGuid || "",
        approvedPrice: price,
        salePrice: Number(price?.salePrice || 0),
        unit1Name: item.unit1Name || price?.unit1Name || "",
        unit2Name: item.unit2Name || price?.unit2Name || item.unit1Name || "",
        unit2Factor: itemUnit2Factor({ ...item, approvedPrice: price }),
        unit2Price: itemUnit2Price({ ...item, approvedPrice: price }),
        hasApprovedPrice: Boolean(price && (Number(price.salePrice || 0) > 0 || Number(price.unit2Price || 0) > 0))
      };
    })
    .filter((item) => {
      if (ignoreSearch || !query) return true;
      return String(item.key || "").includes(query) || normalizeItemName(item.name).includes(query);
    })
    .sort((a, b) => Number(a.hasApprovedPrice) - Number(b.hasApprovedPrice) || String(a.name || "").localeCompare(String(b.name || ""), "ar"));
}

// قائمة تسعير الوزاري: كل صنف وزاري فعلي بمخزون موجب في آخر جرد، بلا دمج ولا
// حد كرتونة (الحد يحكم ظهوره بنشرة الجملة فقط ويُعرض على البطاقة). غير المسعّر أولاً.
function wazariPricingWorklistItems() {
  return pricingWorklistItems({ ignoreSearch: true })
    .filter((item) => isWazariPriceItem(item))
    .map((item) => ({ ...item, sourceKeys: [] }));
}

// قائمة العمل داخل الموقع تطابق النشرة العامة: الوزاري منفصل والدمج ظاهر كما يراه الزبون.
// حد الوحدة الثانية يخص الجملة فقط؛ المفرق السوري يبقى متاحاً لأي مخزون موجب حسب القاعدة المعتمدة.
function generalPricingWorklistItems() {
  const allItems = pricingWorklistItems({ ignoreSearch: true });
  const items = pricingWorklistItems()
    .filter((item) => state.priceMode === "mufrak" ? itemQty(item) > 0 : hasFullSecondUnit(item));
  const consolidated = consolidateGeneralPriceItems(
    items,
    state.priceMode === "mufrak" ? "mufrak" : "jumla",
    allItems.filter((item) => itemQty(item) > 0)
  );

  // شرط الكرتونة الكاملة يحدد ظهور الصنف في نشرة الجملة فقط، ولا يجوز أن
  // يمنع تحديث سعر بقية أصناف المجموعة المدمجة ذات المخزون الموجب.
  return consolidated.map((item) => {
    if (!Array.isArray(item.sourceKeys) || !item.sourceKeys.length) return item;
    const label = normalizeItemName(item.name || item.itemName || "");
    const groupKeys = allItems
      .filter((candidate) => {
        const candidateName = normalizeItemName(candidate.name || candidate.itemName || "");
        return !isWazariPriceItem(candidate) &&
          isGeneralShishaPriceItem(candidate) &&
          !/100\s*غ/u.test(candidateName) &&
          normalizeItemName(shishaPriceLabel(candidate)) === label;
      })
      .map((candidate) => candidate.key)
      .filter(Boolean);
    return { ...item, sourceKeys: [...new Set([...item.sourceKeys, ...groupKeys])] };
  });
}

// فلتر العرض (الكل/الظاهرة/المخفية) داخل شاشة إدارة النشرة فقط — لا يغيّر قائمة
// العمل نفسها ولا يستبعد صنفاً من المزامنة أو التعديل، فالصنف المخفي يبقى قابلاً
// للإظهار دوماً من نفس الشاشة. الأصناف المدموجة بلا GUID واحد تُحسب «ظاهرة»
// لأنه لا يوجد تحكم إخفاء فردي عليها (نفس ما تعرضه pricingVisibilityLine).
function applyPricingVisibilityFilter(items, filter) {
  if (filter !== "shown" && filter !== "hidden") return items;
  return items.filter((item) => {
    const merged = Array.isArray(item.sourceKeys) && item.sourceKeys.length > 0;
    const hidden = merged ? false : isItemHidden(item);
    return filter === "hidden" ? hidden : !hidden;
  });
}

function pricingVisibilityCounts(items) {
  let hidden = 0;
  items.forEach((item) => {
    const merged = Array.isArray(item.sourceKeys) && item.sourceKeys.length > 0;
    if (!merged && isItemHidden(item)) hidden += 1;
  });
  return { hidden, shown: items.length - hidden, total: items.length };
}

function downloadDailyPricingWorklist() {
  const latest = latestStockReport();
  const items = generalPricingWorklistItems();
  if (!latest || !items.length) {
    setNotice("error", "لا توجد مواد متوفرة لإنشاء قائمة تسعير اليوم.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = items.map((item) => [
    item.name || "",
    itemQty(item),
    itemUnit2Name(item),
    itemUnit2Factor(item),
    item.unit2Price > 0 ? item.unit2Price : "",
    item.salePrice > 0 ? item.salePrice : "",
    itemUnit1Name(item),
    item.hasApprovedPrice ? "سعر معتمد" : "بحاجة تسعير",
    item.approvedPrice?.approvedAt || item.approvedPrice?.updatedAt || "",
    reportSyncedAt(latest)
  ]);
  const worksheet = window.XLSX.utils.aoa_to_sheet([
    ["اسم المادة", "الكمية المتوفرة", "سعر البيع", "حالة التسعير", "آخر اعتماد", "آخر مزامنة جرد"],
    ...rows
  ]);
  window.XLSX.utils.sheet_add_aoa(
    worksheet,
    [["اسم المادة", "الكمية المتوفرة", "الوحدة الثانية", "عامل التحويل", "سعر الوحدة الثانية", "سعر الوحدة الأولى", "الوحدة الأولى", "حالة التسعير", "آخر اعتماد", "آخر مزامنة جرد"]],
    { origin: "A1" }
  );
  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, worksheet, "daily-pricing");
  window.XLSX.writeFile(workbook, `tobacco-daily-pricing-${todayIsoDate()}.xlsx`);
  setNotice("success", `تم تنزيل قائمة تسعير اليوم: ${items.length} مادة.`);
  render();
}

async function savePricingItem(form) {
  try {
    const latest = latestStockReport();
    const itemKey = form.dataset.itemKey || "";
    const sourceKeys = JSON.parse(form.dataset.sourceKeys || "[]").filter(Boolean);
    const itemName = form.dataset.itemName || "";
    const latestItem = reportItems(latest).find((item) => {
      const key = item.key || normalizeItemName(item.name);
      return key === itemKey || sourceKeys.includes(key);
    });
    const unit1Name = form.dataset.unit1Name || itemUnit1Name(latestItem) || "";
    const unit2Name = form.dataset.unit2Name || itemUnit2Name(latestItem) || unit1Name;
    const formUnit2Factor = toNumber(form.dataset.unit2Factor || 0);
    const liveUnit2Factor = itemUnit2Factor(latestItem);
    const unit2Factor = Math.max(1, liveUnit2Factor > 1 ? liveUnit2Factor : formUnit2Factor || 1);
    const wholesaleText = formValue(form, "wholesalePrice");
    const retailText = formValue(form, "retailPrice");
    const wholesaleProvided = wholesaleText !== "";
    const retailProvided = retailText !== "";
    const enteredWholesale = toPositivePrice(wholesaleText);
    const enteredRetail = toPositivePrice(retailText);
    // ملاحظة النشرة: نص اختياري يُطبَّق على كل أصناف السطر (كما تُطبَّق الأسعار
    // على aliases الصنف نفسه)، ويحل محل القيمة السابقة كاملةً — تفريغ الخانة يمسحها.
    const bulletinNoteText = formValue(form, "bulletinNote").trim().slice(0, 200);
    const stockQty = toNumber(form.dataset.stockQty);
    const stockStatus = form.dataset.stockStatus || "active";

    if ((!wholesaleProvided || enteredWholesale <= 0) && (!retailProvided || enteredRetail <= 0)) {
      throw new Error("اكتب سعر الجملة أو سعر المفرق بقيمة أكبر من صفر.");
    }
    if (!latest) throw new Error("لا يوجد جرد حي للمطابقة.");
    if (!itemKey || !itemName) throw new Error("لا يمكن حفظ السعر بدون مادة واضحة.");
    if (latestItem && itemUnit2FactorMissing(latestItem)) {
      throw new Error(`عامل ${unit2Name} غير معرّف في بطاقة الإداري لـ«${itemName}». عرّفه هناك أولاً، وإلا يُكتب سعر ${unit2Name} سعراً لل${unit1Name} الواحد.`);
    }
    if (!dataStore.upsertApprovedPriceItems) throw new Error("حفظ الأسعار غير مفعل في قاعدة البيانات.");

    const requestedKeys = sourceKeys.length ? sourceKeys : [itemKey];
    const normalizedTargets = new Set(requestedKeys.map(normalizeItemName));
    // وحّد كل aliases القديمة للاسم نفسه (همزة/تاء مربوطة/نقاط) بالسعر الجديد.
    // بذلك لا تستطيع مزامنة المخزون إعادة سعر قديم إلى النشرة لاحقاً.
    const aliasKeys = (state.approvedPriceItems || [])
      .filter((price) => normalizedTargets.has(normalizeItemName(price.itemKey)) || normalizedTargets.has(normalizeItemName(price.itemName)))
      .map((price) => price.itemKey)
      .filter(Boolean);
    const targetKeys = [...new Set([...requestedKeys, ...aliasKeys])];
    const records = targetKeys.map((targetKey) => {
      // مطابقة المفتاح أولاً بالمطابقة الحرفية ثم بالتطبيع (همزة/تاء مربوطة/نقاط).
      // لا نسقط أبداً على الصنف المدمج (latestItem) إلا لمفتاح الصنف المطلوب نفسه:
      // السقوط عليه لبقية أصناف السطر المدمج ينسخ اسمه ووحدته ومخزونه فوقها
      // (عطل «معسل مزايا بولو» 2026-07-25 الذي شوّه ثمانية أصناف مزايا).
      const liveItems = reportItems(latest);
      const normalizedTarget = normalizeItemName(targetKey);
      // عند تصادم التطبيع (صنفان مختلفان يتطابقان بعد التطبيع) لا نختار أحدهما
      // عشوائياً: نتركهما معاً ونعتمد على الصف المحفوظ، كما في قاعدة رفض
      // التصادمات غير المحسومة في pull-item-numbers.ps1.
      const normalizedMatches = liveItems.filter((item) => normalizeItemName(item.key || item.name) === normalizedTarget
        || normalizeItemName(item.name) === normalizedTarget);
      const sourceItem = liveItems.find((item) => (item.key || normalizeItemName(item.name)) === targetKey)
        || (normalizedMatches.length === 1 ? normalizedMatches[0] : null)
        || (targetKey === itemKey ? latestItem : null);
      const sourceExisting = approvedPriceMap().get(targetKey);
      // مفتاح تابع مجهول تماماً (لا في الجرد الحي ولا في الأسعار المحفوظة) لا
      // يُنشأ له صف: أي بيانات نكتبها له ستكون بيانات السطر المدمج المصطنعة.
      if (!sourceItem && !sourceExisting && targetKey !== itemKey) return null;
      // عند غياب الصنف من الجرد الحي نُبقي بيانات صفّه المحفوظ كما هي ولا نغيّر إلا السعر.
      const sourceFactor = Math.max(1, sourceItem
        ? itemUnit2Factor(sourceItem)
        : Number(sourceExisting?.unit2Factor) || unit2Factor);
      const sourceExistingWholesale = Number(sourceExisting?.unit2Price || 0);
      const sourceExistingRetail = Number(sourceExisting?.pricePayload?.retail?.price || 0);
      const sourceUnit2Price = wholesaleProvided ? enteredWholesale : sourceExistingWholesale;
      const sourceRetailPrice = retailProvided ? enteredRetail : sourceExistingRetail;
      if (sourceUnit2Price <= 0 && sourceRetailPrice <= 0) return null;
      // sale_price يبقى سعراً مرجعياً للوحدة الأولى. سعر المفرق المستقل محفوظ
      // حصراً في price_payload.retail.price وتقرأه نشرة السوري مباشرة.
      const sourceSalePrice = roundPrice(
        (sourceUnit2Price > 0 ? sourceUnit2Price : sourceRetailPrice) / sourceFactor
      );
      const existingPayload = sourceExisting?.pricePayload || {};
      const sourcePayload = {
        ...existingPayload,
        ...(retailProvided
          ? { retail: { ...(existingPayload.retail || {}), price: enteredRetail } }
          : {}),
        source: "phone_pricing_page",
        ...(wholesaleProvided ? { pricedUnit: "unit2" } : {}),
        pricedDate: todayIsoDate()
      };
      return {
        itemKey: targetKey,
        // هوية بطاقة الأمين من مصدرها الموثوق: الجرد الحي أولاً ثم الصف المحفوظ.
        // لماذا تُمرَّر: حارس منع الازدواج (src/price-guid-conflict.js) كان يحلّ
        // الهوية بالاسم المطبّع وحده، فتفلت منه **إعادة التسمية الجوهرية** —
        // اسم جديد لا يطابق القديم بعد التطبيع فيُنشأ صف ثانٍ لنفس البطاقة، ثم
        // تختمهما مهمة أرقام الأصناف بنفس GUID فيعود الازدواج (Codex P1 على
        // PR #257؛ وهو ما وقع فعلاً في 13005/13006 كابتن بلاك «كوين» ← «كور»).
        itemGuid: sourceItem?.itemGuid || sourceExisting?.itemGuid || "",
        itemCode: sourceItem?.itemCode || sourceExisting?.itemCode || "",
        itemName: sourceItem?.name || sourceExisting?.itemName || itemName,
        unit1Name: (sourceItem ? itemUnit1Name(sourceItem) : sourceExisting?.unit1Name) || unit1Name,
        unit2Name: (sourceItem ? itemUnit2Name(sourceItem) : sourceExisting?.unit2Name) || unit2Name,
        unit2Factor: sourceFactor,
        unit2Price: sourceUnit2Price,
        unit1Price: sourceSalePrice,
        salePrice: sourceSalePrice,
        stockQty: sourceItem ? itemQty(sourceItem) : Number(sourceExisting?.stockQty || 0),
        stockStatus: (sourceItem ? sourceItem.status : sourceExisting?.stockStatus) || stockStatus,
        sourceReportId: uuidOrNull(latest.id),
        sourceSyncedAt: reportSyncedAt(latest),
        pricePayload: sourcePayload,
        notes: bulletinNoteText
      };
    }).filter(Boolean);
    if (!records.length) throw new Error("لم يُعثر على الصنف في الجرد الحي ولا في الأسعار المحفوظة. حدّث الجرد ثم أعد المحاولة.");
    const saved = await dataStore.upsertApprovedPriceItems(records);

    if (!saved || !Array.isArray(saved)) {
      throw new Error("لم يتم استقبال تأكيد الحفظ من قاعدة البيانات. تأكد من الاتصال والصلاحيات.");
    }

    const priceMap = approvedPriceMap();
    saved.forEach((item) => priceMap.set(item.itemKey, item));
    state.approvedPriceItems = [...priceMap.values()].sort((a, b) => String(a.itemName || "").localeCompare(String(b.itemName || ""), "ar"));
    const mergedLabel = records.length > 1 ? ` على ${records.length} أصناف مدمجة` : "";
    // شفافية: مفاتيح السطر المدمج التي تُخطّيناها لعدم وضوح مطابقتها تُذكر بالعدد.
    const skippedCount = targetKeys.length - records.length;
    const skippedLabel = skippedCount > 0
      ? ` — وتُخطّي ${skippedCount} ${skippedCount === 1 ? "مفتاح غير واضح المطابقة" : "مفاتيح غير واضحة المطابقة"}`
      : "";
    const savedParts = [];
    if (wholesaleProvided) savedParts.push(`الجملة ${formatMoney(enteredWholesale)}$`);
    if (retailProvided) savedParts.push(`المفرق ${formatMoney(enteredRetail)}$`);
    const savedLabel = savedParts.join(" و");
    // تنبيه معلوماتي لا يمنع شيئاً: السعر المحفوظ تحت التكلفة.
    const savedCostRow = itemCostFor({ name: itemName, key: itemKey });
    const savedCostUnit2 = savedCostRow && Number(savedCostRow.avg_cost) > 0
      ? roundPrice(Number(savedCostRow.avg_cost) * unit2Factor)
      : 0;
    const belowCostLabel = (savedCostUnit2 > 0 && wholesaleProvided && enteredWholesale < savedCostUnit2)
      ? ` · ℹ️ تحت التكلفة (${formatMoney(savedCostUnit2)}$ لل${unit2Name || "كرتونة"}) — حُفظ كما هو`
      : "";
    // تحذير لا يمنع الحفظ: مزامنة الأسعار مع الأمين ليست سليمة الآن (src/price-sync-status.js).
    // منذ أن صار الإداري هدف كتابة الأسعار (الهجرة 50 متاحة) الحالة تُتابع على البطاقة نفسها بدل تحذير الأمين.
    const edariTracked = state.edariPriceSync instanceof Map;
    const syncWarning = edariTracked ? "" : (window.ozkPriceSyncStatus?.saveWarning?.() || "");
    const syncWarningLabel = syncWarning ? ` · ${syncWarning}` : (edariTracked ? " · ⏳ بانتظار المزامنة مع الإداري" : "");
    setNotice(syncWarning ? "warning" : "success", `✓ تم حفظ سعر ${savedLabel}: ${itemName}${mergedLabel}${skippedLabel}${belowCostLabel}${syncWarningLabel}`);
    if (edariTracked) {
      for (const item of saved) {
        const g = String(item.itemGuid || "").toUpperCase();
        if (g && !state.edariPriceSync.has(g)) state.edariPriceSync.set(g, { item_guid: g, status: "pending" });
        else if (g) state.edariPriceSync.set(g, { ...state.edariPriceSync.get(g), status: "pending", last_error: null });
      }
      followEdariPriceSync(saved.map((item) => item.itemGuid));
    }
    scheduleBulletinPublish();
    render();
    return true;
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    render();
    return false;
  }
}

async function downloadLatestInventoryReport() {
  const latest = latestStockReport();
  const items = reportItems(latest);
  if (!latest || !items.length) {
    setNotice("error", "لا يوجد تقرير جرد حي جاهز للتصدير.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = items.map((item) => [
    item.name || "",
    Number(item.stockQty || 0),
    statusLabel(item.status),
    item.lowThreshold || latest.summary?.threshold || "",
    item.priceListed ? "نعم" : "لا"
  ]);
  const mainSheet = {
    name: "live-inventory",
    rows: [["المادة", "الكمية", "الحالة", "حد التنبيه", "ضمن لائحة الأسعار"], ...rows]
  };
  const amanat = await loadAmanatWarehouseSheet(items);
  writeInventoryWorkbook(inventoryWorkbookSheets(mainSheet, amanat), `tobacco-live-inventory-${todayIsoDate()}.xlsx`);
  setNotice("success", "تم تنزيل تقرير الجرد الحي من آخر مزامنة.");
  render();
}

async function downloadFilteredInventoryReport() {
  const latest = latestStockReport();
  const items = ameenFilteredItems(reportItems(latest));
  if (!latest || !items.length) {
    setNotice("error", "لا توجد مواد معروضة للتصدير حسب البحث والفلتر الحالي.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = items.map((item) => [
    item.name || "",
    itemQty(item),
    statusLabel(item.status),
    item.lowThreshold || latest.summary?.threshold || "",
    item.priceListed ? "نعم" : "لا"
  ]);
  const mainSheet = {
    name: "filtered-inventory",
    rows: [["المادة", "الكمية", "الحالة", "حد التنبيه", "ضمن لائحة الأسعار"], ...rows]
  };
  // ورقة الامانة كاملة دائماً: البحث والفلتر يخصّان أصناف التقرير الرئيسي وحده.
  const amanat = await loadAmanatWarehouseSheet(reportItems(latest));
  writeInventoryWorkbook(inventoryWorkbookSheets(mainSheet, amanat), `tobacco-filtered-inventory-${todayIsoDate()}.xlsx`);
  setNotice("success", "تم تنزيل المواد المعروضة حسب البحث والفلتر الحالي.");
  render();
}

function downloadFilteredCustomerBalances() {
  const latest = state.customerBalanceReports[0];
  const items = filteredCustomerItems(latestCustomerBalanceItems());
  if (!latest || !items.length) {
    setNotice("error", "لا توجد أرصدة زبائن معروضة للتصدير حسب البحث والفلتر الحالي.");
    render();
    return;
  }

  assertExcelSupport();
  const rows = items.map((item) => [
    item.name || "",
    customerDebtValue(item),
    customerLimit(item) > 0 ? customerLimit(item) : "",
    customerLimit(item) > 0 ? customerRemainingLimit(item) : "",
    customerLastPaymentAmount(item) > 0 ? customerLastPaymentAmount(item) : "",
    customerLastPaymentDate(item) || "",
    customerStatusLabel(item.status),
    customerLastActivityText(customerLastActivity(item).invoice),
    customerLastInvoiceAmount(item) || "",
    customerLastActivityText(customerLastActivity(item).payment)
  ]);
  const worksheet = window.XLSX.utils.aoa_to_sheet([
    ["الزبون", "الرصيد", "الحد المسموح", "المتبقي من الحد", "آخر دفعة", "تاريخ آخر دفعة", "الحالة", "آخر فاتورة (منذ)", "قيمة آخر فاتورة ($)", "آخر دفعة (منذ)"],
    ...rows
  ]);
  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, worksheet, "customer-balances");
  window.XLSX.writeFile(workbook, `tobacco-customer-balances-${todayIsoDate()}.xlsx`);
  setNotice("success", "تم تنزيل أرصدة الزبائن المعروضة حسب البحث والفلتر الحالي.");
  render();
}

async function installApp() {
  if (!state.installPrompt) return;
  state.installPrompt.prompt();
  await state.installPrompt.userChoice;
  state.installPrompt = null;
  render();
}

function completionPercent() {
  return Math.round((state.completed.size / roadmapItems.length) * 100);
}

function shell(content) {
  if (isInventoryCounter()) {
    return `
      <div class="app-shell route-smartInventory counter-shell">
        <aside class="sidebar" aria-label="التنقل">
          <div class="brand"><img src="public/icons/ozk-logo-2026-lockup.png" alt=""><span>${escapeHtml(appConfig.name)}</span></div>
          <nav>${navButton("smartInventory", "📋 الجرد الذكي")}</nav>
        </aside>
        <main class="main"><header class="topbar"><div><h1>الجرد الذكي</h1></div><div class="topbar-actions">
          <button class="button secondary theme-toggle" data-action="toggle-theme">${state.darkMode ? "☀️" : "🌙"}</button>
          <button class="button secondary" data-action="logout">تسجيل الخروج — ${escapeHtml(state.session.name)}</button>
        </div></header>${connectionNotice()}${messagePanel()}${state.loading ? loadingPanel() : content}</main>
      </div>`;
  }
  return `
    <div class="app-shell route-${escapeHtml(state.route)}">
      <aside class="sidebar" aria-label="التنقل">
        <a class="brand" href="#" data-route="overview" aria-label="الرئيسية">
          <img src="public/icons/ozk-logo-2026-lockup.png" alt="">
          <span>${escapeHtml(appConfig.name)}</span>
        </a>
        <nav>
          ${navButton("overview", "🏠 الرئيسية")}
          ${state.session ? navButton("dashboard", "📑 التقارير") : ""}
          ${isOwner() ? navButton("dailySummary", "🗓️ الملخص اليومي") : ""}
          ${navButton("login", "🔑 تسجيل الدخول")}
          ${navButton("ameen", "📦 الأمين")}
          ${state.session ? navButton("balances", "💳 أرصدة الزبائن") : ""}
          ${navButton("pricing", "نشرة الأسعار")}
          ${state.session ? navButton("sales", "🧮 فاتورة مبيعات") : ""}
          ${state.session && !isInventoryCounter() && window.OzkSalesPriceRequests ? window.OzkSalesPriceRequests.navButton(salesPriceRequestsCtx()) : ""}
          ${state.session ? navButton("purchases", "🧾 فواتير مشتريات") : ""}
          ${state.session ? navButton("warehouses", "🏭 المستودعات والمناقلات") : ""}
          ${state.session ? navButton("inventoryRecon", "📋 الجرد الشهري") : ""}
          ${isOwner() ? navButton("smartInventory", "✅ الجرد الذكي") : ""}
          ${state.session ? navButton("staff", "👥 الموظفون") : ""}
          ${state.session ? navButton("ai", "🤖 المساعد الذكي") : ""}
        </nav>
        <div style="margin-top:auto;padding-top:20px;border-top:1px solid #2f2415">
          <a href="privacy-policy.html" style="display:block;font-size:0.78rem;color:#7a6040;text-align:center;text-decoration:none;padding:6px 0;" target="_blank">سياسة الخصوصية</a>
          <a href="terms-of-use.html" style="display:block;font-size:0.78rem;color:#7a6040;text-align:center;text-decoration:none;padding:6px 0;" target="_blank">شروط الاستخدام</a>
        </div>
      </aside>
      <main class="main">
        <header class="topbar">
          <div>
            <h1>${pageTitle()}</h1>
          </div>
          <div class="topbar-actions">
            ${state.session ? `
              <form class="search-wrap" data-form="global-search">
                <input class="search-input" name="q" placeholder="🔍 بحث…" value="${escapeHtml(state.globalSearch)}" autocomplete="off" dir="auto">
              </form>
            ` : ""}
            <button class="button secondary theme-toggle" data-action="toggle-theme" title="${state.darkMode ? "وضع النهار" : "وضع الليل"}">${state.darkMode ? "☀️" : "🌙"}</button>
            ${state.installPrompt ? '<button class="button secondary" data-action="install">تثبيت</button>' : ""}
            ${state.session ? `<button class="button secondary" data-action="logout">${escapeHtml(state.session.name)}</button>` : ""}
            <a class="button primary" href="mailto:${escapeHtml(appConfig.supportEmail)}">الدعم</a>
          </div>
        </header>
        ${connectionNotice()}
        ${notifPermissionBanner()}
        ${messagePanel()}
        ${state.loading ? loadingPanel() : content}
      </main>
    </div>
  `;
}

function connectionNotice() {
  if (state.startupDegraded) {
    return `
      <section class="notice-panel warning" data-startup-degraded>
        <span><strong>تعذر الاتصال بقاعدة البيانات.</strong> فُتحت الواجهة بدون بعض البيانات ولم يتم تنفيذ أي حفظ. أعد المحاولة بعد عودة الاتصال.</span>
        <button class="button primary" type="button" data-action="retry-startup">إعادة المحاولة</button>
      </section>
    `;
  }
  if (state.startupAppError) {
    return `
      <section class="notice-panel warning" data-startup-app-error>
        <span><strong>تعذر تجهيز بعض أجزاء الواجهة.</strong> الاتصال بقاعدة البيانات يعمل، لكن خطأً في الصفحة منع اكتمال التحميل. أعد تحميل الصفحة، وإن تكرر فأبلغ الدعم.</span>
        <button class="button primary" type="button" data-action="retry-startup">إعادة التحميل</button>
      </section>
    `;
  }
  if (state.startupSlow) {
    return `
      <section class="notice-panel" data-startup-slow>
        <span><strong>التحميل يستغرق أطول من المعتاد.</strong> لم يُرصد أي فشل في الاتصال، وتظهر البيانات فور وصولها.</span>
      </section>
    `;
  }
  return "";
}

function messagePanel() {
  if (!state.notice) return "";
  return `<section class="message-panel ${state.notice.type}">${escapeHtml(state.notice.text)}</section>`;
}

function loadingPanel() {
  return `<section class="panel wide"><h2>جاري التحميل...</h2><p class="muted">نجهز بيانات التطبيق.</p></section>`;
}

const NAV_HINTS = {
  overview: "لوحة المعلومات والبدء السريع",
  decision: "ملخص تنفيذي للتحصيل والموردين",
  dashboard: "الذمم وكشوف الحساب والمخزون",
  dailySummary: "مبيعات اليوم ودفعاته وسيولة الصناديق",
  salesAnalytics: "كميات المبيعات حسب المجموعة والصنف والنمو والمخزون",
  login: "دخول الموظفين والإدارة",
  ameen: "مخزون وتقارير من نظام الأمين",
  balances: "أرصدة وحدود ائتمانية للزبائن",
  pricing: "تسعير ونشر نشرة الجملة والمفرق",
  sales: "إنشاء فاتورة بيع للزبون",
  purchases: "فواتير المشتريات والتزامات الموردين",
  warehouses: "مخزون المستودعات والمناقلات بينها",
  inventoryRecon: "مطابقة الجرد الشهري مع النظام",
  smartInventory: "جرد يومي أعمى ومتابعة الفروقات للمالك",
  staff: "إدارة حسابات وصلاحيات الموظفين",
  ai: "مساعد ذكي للأسئلة والاستفسارات"
};

function navButton(route, label) {
  const active = state.route === route ? "active" : "";
  const hint = NAV_HINTS[route];
  const title = hint ? ` title="${escapeHtml(hint)}"` : "";
  return `<button class="nav-link ${active}" data-route="${route}"${title}>${label}</button>`;
}

function pageTitle() {
  return {
    overview: "لوحة OZK",
    decision: "قرار اليوم",
    customerIntel: "ذكاء الزبائن",
    login: "تسجيل الدخول",
    requests: "طلبات العملاء",
    ameen: "تقارير الأمين",
    balances: "أرصدة الزبائن والحد المسموح",
    pricing: "نشرة الأسعار",
    remote: "الإدارة عن بعد",
    monitoring: "المراقبة",
    payments: "الدفع",
    ai: "المساعد الذكي",
    sales: "فاتورة مبيعات",
    purchases: "فواتير المشتريات",
    warehouses: "المستودعات والمناقلات",
    inventoryRecon: "الجرد الشهري",
    smartInventory: "الجرد الذكي",
    dashboard: "التقارير",
    dailySummary: "الملخص اليومي",
    salesAnalytics: "تحليل المبيعات",
    staff: "إدارة الموظفين",
    search: `نتائج: ${escapeHtml(state.globalSearch)}`
  }[state.route];
}

function overview() {
  const contactInfo = [];
  if (appConfig.centerNumber) {
    contactInfo.push(`المركز: ${escapeHtml(appConfig.centerNumber)}`);
  }
  if (appConfig.privateNumber) {
    contactInfo.push(`الخاص: ${escapeHtml(appConfig.privateNumber)}`);
  }

  const live = dataStore.isConfigured();
  const quickActions = state.session
    ? [
        ...(isOwner() ? [{ route: "decision", label: "📌 قرار اليوم", hint: "ملخص تنفيذي للتحصيل والموردين" }] : []),
        ...(isOwner() ? [{ route: "dailySummary", label: "🗓️ الملخص اليومي", hint: "مبيعات ودفعات وسيولة" }] : []),
        { route: "pricing", label: "📋 نشرة الأسعار", hint: "تسعير ونشر للزبائن" },
        { route: "ameen", label: "📦 الأمين", hint: "مخزون وتقارير" },
        { route: "dashboard", label: "📑 التقارير", hint: "الذمم وكشوف الحساب" }
      ]
    : [
        { route: "login", label: "🔑 تسجيل الدخول", hint: "ابدأ من هنا" },
        { route: "pricing", label: "📋 نشرة الأسعار", hint: "معاينة النشرة العامة" },
        { route: "ameen", label: "📦 الأمين", hint: "حالة مزامنة المخزون" }
      ];

  const quickCards = quickActions
    .map(
      (item) => `
        <button class="quick-card" type="button" data-route="${item.route}" title="${escapeHtml(item.hint)}">
          <span class="quick-label">${item.label}</span>
          <span class="quick-hint">${escapeHtml(item.hint)}</span>
        </button>`
    )
    .join("");

  const systemStatus = live
    ? `<span class="status-dot ok"></span> متصل بقاعدة Supabase`
    : `<span class="status-dot warn"></span> وضع تجريبي محلي`;

  return shell(`
    <section class="hero-panel business-hero">
      <div class="hero-copy">
        <img class="hero-logo" src="public/icons/ozk-logo-2026.png" alt="OZK TOBACCO" width="512" height="723" />
        <h1 style="font-weight: bold; font-size: 1.8em; margin: 20px 0 10px 0;">مركز أبو زياد OZK TOBACCO</h1>
        <p style="font-size: 1.1em; margin: 10px 0 20px 0;">لتجارة الدخان الوطني والأجنبي والمستورد</p>
        ${contactInfo.length > 0 ? `<p style="margin: 15px 0 0 0; color: #666;">${contactInfo.join(" | ")}</p>` : ""}
      </div>
    </section>

    <section class="panel wide">
      <div class="panel-title-row">
        <h2>بدء سريع</h2>
        <span class="system-status">${systemStatus}</span>
      </div>
      <div class="quick-grid">${quickCards}</div>
      ${state.session ? "" : '<p class="muted">سجّل الدخول لفتح الأقسام الإدارية (التقارير، الفواتير، المستودعات، الموظفون).</p>'}
    </section>
  `);
}

function login() {
  const live = dataStore.isConfigured();
  const recovering = live && dataStore.isPasswordRecovery?.();
  if (recovering) {
    return shell(`
      <section class="panel wide form-layout">
        <div><h2>اختيار كلمة مرور جديدة</h2><p class="muted">اكتب كلمة مرور قوية للحساب، ثم سجّل الدخول بها.</p></div>
        <form class="form-card" data-form="password-recovery">
          <label>كلمة المرور الجديدة<input name="password" type="password" minlength="10" autocomplete="new-password" required></label>
          <label>تأكيد كلمة المرور<input name="passwordConfirmation" type="password" minlength="10" autocomplete="new-password" required></label>
          <button class="button primary" type="submit">حفظ كلمة المرور</button>
        </form>
      </section>
    `);
  }
  if (live && state.passwordResetMode) {
    return shell(`
      <section class="panel wide form-layout">
        <div>
          <h2>تغيير كلمة المرور برمز الاستعادة</h2>
          <p class="muted">أدخل البريد نفسه والرمز الرقمي كاملاً من أحدث رسالة (إعداد Supabase الحالي: 8 أرقام)، ثم اختر كلمة مرور جديدة.</p>
        </div>
        <form class="form-card" data-form="password-recovery-code">
          <label>البريد الإلكتروني<input name="email" type="email" value="${escapeHtml(state.passwordResetEmail)}" autocomplete="email" required></label>
          <label>رمز الاستعادة<input name="recoveryCode" type="text" inputmode="numeric" pattern="[0-9]{6,10}" minlength="6" maxlength="10" autocomplete="one-time-code" required></label>
          <label>كلمة المرور الجديدة<input name="password" type="password" minlength="10" autocomplete="new-password" required></label>
          <label>تأكيد كلمة المرور<input name="passwordConfirmation" type="password" minlength="10" autocomplete="new-password" required></label>
          <button class="button primary" type="submit">التحقق وحفظ كلمة المرور</button>
          <button class="button secondary" type="button" data-action="cancel-password-reset">العودة إلى تسجيل الدخول</button>
        </form>
      </section>
    `);
  }
  return shell(`
    <section class="panel wide form-layout">
      <div>
        <h2>دخول الموظفين والإدارة</h2>
        <p class="muted">${live ? "موظف الجرد يدخل باسم المستخدم وكلمة المرور. الإدارة تدخل بالبريد المعتاد." : "هذا دخول تجريبي محلي."}</p>
      </div>
      ${state.session ? `
        <div class="notice-panel success">
          <strong>أنت داخل الآن</strong>
          <span>${escapeHtml(state.session.name)} — ${escapeHtml(state.session.role)}</span>
        </div>
      ` : ""}
      ${live ? `<form class="form-card smart-login-card" data-form="inventory-counter-login">
        <h3>دخول موظف الجرد</h3>
        <label>اسم المستخدم<input name="username" autocomplete="username" maxlength="48" required></label>
        <label>كلمة المرور<input name="password" type="password" autocomplete="current-password" minlength="8" maxlength="128" required></label>
        <button class="button primary" type="submit">دخول إلى الجرد فقط</button>
        <p class="muted">لا تحتاج Gmail أو بريداً شخصياً. الحساب ينشئه المالك.</p>
      </form><div class="smart-login-divider"><span>دخول الإدارة</span></div>` : ""}
      <form class="form-card" data-form="login">
        ${live ? "" : `
          <label>
            الاسم
            <input name="name" placeholder="مثال: أحمد" autocomplete="name">
          </label>
        `}
        <label>
          البريد الإلكتروني
          <input name="email" type="email" placeholder="example@gmail.com" autocomplete="email" ${live ? "required" : ""}>
        </label>
        <label>
          كلمة المرور
          <input name="password" type="password" placeholder="8 أحرف على الأقل" minlength="8" autocomplete="current-password" ${live ? "required" : ""}>
        </label>
        <div class="button-row">
          <button class="button primary" type="submit" data-auth-action="signin">دخول</button>
          ${live ? "" : '<button class="button secondary" type="submit" data-auth-action="signup">إنشاء حساب تجريبي</button>'}
        </div>
        ${live ? '<button class="button secondary" type="button" data-action="forgot-password">نسيت كلمة المرور</button>' : ""}
      </form>
    </section>
  `);
}

function smartInventoryPage() {
  if (!state.session || !SMART_INVENTORY_ROLES.has(state.session.accessRole)) return shell('<section class="notice-panel error">ليس لديك صلاحية الجرد الذكي.</section>');
  return shell(window.SmartInventory?.render(state.session) || '<section class="panel wide"><p>جاري تحميل وحدة الجرد…</p></section>');
}

function requests() {
  const loginPrompt =
    dataStore.isConfigured() && !state.session
      ? '<p class="muted">سجل الدخول أولا حتى تظهر طلبات Supabase وتستطيع إضافة طلب جديد. إذا أنشأت الحساب للتو، قد تحتاج تأكيد البريد أولا.</p>'
      : "";

  return shell(`
    <section class="content-grid request-layout">
      <article class="panel">
        <h3>إضافة طلب عميل</h3>
        ${loginPrompt}
        <form class="form-card compact" data-form="request">
          <label>
            اسم العميل
            <input name="customer" maxlength="120" placeholder="اسم العميل أو رقم الطلب">
          </label>
          <label>
            القناة
            <select name="channel">
              <option>واتساب</option>
              <option>هاتف</option>
              <option>ويب</option>
              <option>زيارة فرع</option>
            </select>
          </label>
          <label>
            نوع الطلب
            <select name="type">
              <option>استفسار</option>
              <option>شكوى</option>
              <option>متابعة</option>
              <option>طلب خدمة</option>
            </select>
          </label>
          <label>
            ملاحظة
            <textarea name="note" rows="4" maxlength="1000" placeholder="اكتب ملخص الطلب"></textarea>
          </label>
          <button class="button primary" type="submit">حفظ الطلب</button>
        </form>
      </article>
      <article class="panel">
        <div class="panel-title-row">
          <h3>سجل الطلبات</h3>
          <div style="display:flex;gap:8px">
            <button class="button secondary compact-button" type="button" data-action="export-monthly">📥 التقرير الشهري (إكسل)</button>
            <button class="button secondary compact-button" type="button" data-action="export-ameen">تصدير للأمين</button>
          </div>
        </div>
        <p class="muted">يُصدر الملف بصيغة CSV قابلة للفتح في إكسل. عند معرفة قالب استيراد الأمين لديك نطابق الأعمدة معه بدقة.</p>
        <div class="request-list">
          ${state.requests.length ? state.requests.map(requestCard).join("") : loginPrompt || '<p class="muted">لا توجد طلبات بعد.</p>'}
        </div>
      </article>
    </section>
  `);
}

function reportItems(report) {
  return Array.isArray(report?.items) ? report.items : [];
}

function reportSyncedAt(report) {
  return report?.summary?.syncedAt || report?.created_at || report?.summary?.reportDate || report?.report_date || "";
}

function statusLabel(status) {
  return {
    active: "فعالة",
    low: "قريبة من النفاد",
    out: "غير موجودة",
    stale: "راكدة"
  }[status] || status;
}

const ameenFilters = [
  { id: "alerts", label: "تنبيهات" },
  { id: "all", label: "الكل" },
  { id: "low", label: "قريب النفاد" },
  { id: "zero", label: "صفر" },
  { id: "negative", label: "سالب" },
  { id: "available", label: "موجود" }
];

function itemQty(item) {
  return Number(item?.stockQty || 0);
}

function itemUnit1Name(item) {
  return item?.unit1Name || item?.approvedPrice?.unit1Name || "الوحدة الأولى";
}

function itemUnit2Name(item) {
  return item?.unit2Name || item?.approvedPrice?.unit2Name || itemUnit1Name(item);
}

function itemUnit2Factor(item) {
  const factor = Number(item?.unit2Factor || item?.approvedPrice?.unit2Factor || 1);
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

// وحدة ثانية مسمّاة (كرتونة) تختلف عن الأولى لكن بلا عامل تحويل (> 1): مادة جديدة في الإداري
// بطاقتها «كرتونة» بعامل 0، فيرجع الناشر إلى 1. تسعيرها بالكرتونة حينها يُكتب سعراً للكروز الواحد،
// فلا تسعير ولا عرض «كرتونة» حتى يُعرَّف العامل في بطاقة الإداري.
function itemUnit2FactorMissing(item) {
  const raw = Number(item?.unit2Factor || item?.approvedPrice?.unit2Factor || 0);
  const u1 = normalizeItemName(itemUnit1Name(item));
  const u2 = normalizeItemName(item?.unit2Name || item?.approvedPrice?.unit2Name || "");
  return !(raw > 1) && Boolean(u2) && u2 !== u1;
}

function itemUnit2Price(item) {
  // السعر المعتمد هو مصدر النشرة. تقرير المخزون قد يحمل لقطة سعر أقدم، لذلك
  // لا يجوز أن يتغلب item.unit2Price على آخر سعر حُفظ في approved_price_items.
  const approvedPrice = item?.approvedPrice || null;
  const approvedUnit2Price = Number(approvedPrice?.unit2Price);
  const savedUnit2Price = approvedPrice && Number.isFinite(approvedUnit2Price)
    ? approvedUnit2Price
    : Number(item?.unit2Price || 0);
  if (savedUnit2Price > 0) return roundPrice(savedUnit2Price);
  const unit1Price = approvedPrice
    ? Number(approvedPrice.salePrice || approvedPrice.unit1Price || 0)
    : Number(item?.salePrice || item?.unit1Price || 0);
  return unit1Price > 0 ? roundPrice(unit1Price * itemUnit2Factor(item)) : 0;
}

function itemUnit1PriceFromSecondUnit(item) {
  const approvedPrice = item?.approvedPrice || null;
  const approvedUnit2Price = Number(approvedPrice?.unit2Price);
  const unit2Price = approvedPrice && Number.isFinite(approvedUnit2Price)
    ? approvedUnit2Price
    : Number(item?.unit2Price || 0);
  const unit2Factor = itemUnit2Factor(item);
  if (unit2Price > 0 && unit2Factor > 0) return roundPrice(unit2Price / unit2Factor);
  return roundPrice(approvedPrice
    ? Number(approvedPrice.salePrice || approvedPrice.unit1Price || 0)
    : Number(item?.salePrice || item?.unit1Price || 0));
}

function isNegativeItem(item) {
  return itemQty(item) < 0;
}

function isZeroItem(item) {
  return itemQty(item) === 0;
}

function isLowPositiveItem(item) {
  return item.status === "low" && itemQty(item) > 0;
}

function isAlertItem(item) {
  return isNegativeItem(item) || isZeroItem(item) || isLowPositiveItem(item);
}

function ameenFilterCounts(items) {
  return {
    all: items.length,
    alerts: items.filter(isAlertItem).length,
    low: items.filter(isLowPositiveItem).length,
    zero: items.filter(isZeroItem).length,
    negative: items.filter(isNegativeItem).length,
    available: items.filter((item) => itemQty(item) > 0).length
  };
}

function matchesAmeenSearch(item, query) {
  const text = query.trim();
  if (!text) return true;
  const normalizedQuery = normalizeItemName(text);
  const normalizedName = normalizeItemName(item.name || "");
  return (
    String(item.name || "").includes(text) ||
    String(item.key || "").includes(normalizedQuery) ||
    normalizedName.includes(normalizedQuery)
  );
}

function filterAmeenItems(items, filter, query) {
  return items.filter((item) => {
    if (!matchesAmeenSearch(item, query)) return false;
    if (filter === "low") return isLowPositiveItem(item);
    if (filter === "zero") return isZeroItem(item);
    if (filter === "negative") return isNegativeItem(item);
    if (filter === "available") return itemQty(item) > 0;
    if (filter === "alerts") return isAlertItem(item);
    return true;
  });
}

function sortAmeenItems(items, sort) {
  const sorted = [...items];
  if (sort === "qtyDesc") {
    sorted.sort((a, b) => itemQty(b) - itemQty(a));
  } else if (sort === "nameAsc") {
    sorted.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ar"));
  } else {
    sorted.sort((a, b) => itemQty(a) - itemQty(b));
  }
  return sorted;
}

function ameenFilteredItems(items) {
  return sortAmeenItems(filterAmeenItems(items, state.ameenFilter, state.ameenSearch), state.ameenSort);
}

function ameenSyncState(syncedAt) {
  const minutes = minutesSince(syncedAt);
  if (minutes === null) {
    return { type: "warning", label: "وقت المزامنة غير معروف" };
  }
  if (minutes > 5) {
    return { type: "warning", label: `المزامنة متأخرة: قبل ${minutes} دقيقة` };
  }
  return { type: "success", label: "المزامنة تعمل" };
}

const customerFilters = [
  { id: "debit_balance", label: "عليه رصيد" },
  { id: "credit_balance", label: "له رصيد" },
  { id: "clear", label: "بلا رصيد" },
  { id: "no_limit", label: "بلا حد" },
  { id: "over_limit", label: "تجاوز الحد" },
  { id: "near_limit", label: "قريب من الحد" },
  { id: "all", label: "الكل" }
];

function customerBalance(item) {
  return Number(item?.balance || 0);
}

// رصيد الزبون للحكم (مدين/دائن/مسدَّد، الحالة، الفلاتر، المتأخرون): بالدولار، لكن اتجاهه وصفره من عملة الحساب.
// طلب عمر 2027-01-01: لا نحاسب الزبون على فرق سعر الصرف، فحساب ليرة مسدَّد بالليرة صفر ولو بقي له فرق بالدولار،
// ولا يظهر اسمه مديناً ولا دائناً. `balance` نفسه لا يتغيّر. حساب الدولار والتقرير القديم كما كانا.
function customerDebtValue(item) {
  const balance = customerBalance(item);
  const own = receivablesNativeBalance(item);
  if (!own) return balance;
  if (own.amount === 0) return 0;
  const size = Math.abs(balance) || 0.001;
  return own.amount > 0 ? size : -size;
}

// نص رصيد الزبون للعرض بعملة حسابه الأصلية (طلب عمر 2026-12-15): حساب الليرة يُعرض بالليرة من تقرير الذمم
// (الرصيد بعملة الحساب عبر receivablesNativeBalance، من الإداري CTot1 − CTot2)، لا بالدولار وحده. `balance` (الدولار) لا يتغيّر،
// ومنه تبقى الحالة والحد والإجماليات الدولارية؛ حساب بلا رصيد بعملته معروف يبقى بالدولار كما كان.
function customerBalanceDisplay(item) {
  const own = receivablesNativeBalance(item);
  if (own && own.currency !== "$") return receivablesMoney(own.amount, own.currency);
  return customerAmountText(item, customerBalance(item));
}

function customerKey(item) {
  return String(item?.key || normalizeItemName(item?.name || "")).trim();
}

function customerLimit(item) {
  return Number(item?.creditLimit || 0);
}

function customerRemainingLimit(item) {
  return Number(item?.remainingLimit || 0);
}

function customerLastPaymentAmount(item) {
  return Number(item?.lastPaymentAmount || 0);
}

// قيمة آخر فاتورة للدور الأساسي (بيع للزبون، شراء للمورد).
function customerLastInvoiceAmount(item) {
  return Number(customerLastActivity(item).invoice[0]?.amount) || 0;
}

function customerLastPaymentDate(item) {
  return item?.lastPaymentDate || "";
}

// ====== آخر فاتورة وآخر دفعة (تقرير الذمم) ======
// المصدر أعمدة last-activity في tools/ameen-customer-balances-query.sql، والعلامة
// summary.lastActivity = "v1" تعني أن الاستعلام حمل الأعمدة الأربعة. بلاها لا نقول
// «لا توجد فواتير» — نقول «بانتظار المزامنة»، لأن الغياب هنا غياب عمود لا غياب مستند.
// الدور من شجرة الحسابات: المورد يُقرأ على فواتير الشراء والدفع له، وغيره على فواتير
// البيع والقبض منه. الحساب ذو الدورين يُظهر الجانب الآخر سطراً ثانياً موسوماً، فلا
// تختلط فاتورة بيع بشراء ولا قبض بدفع.
// التاريخ تاريخ المستند كما في الأمين (توقيت دمشق المحلي على OZK2026)، فيُقرأ يومه من
// النص نفسه بلا تحويل منطقة، ويُقارن بـ«اليوم» في Asia/Damascus — لا بوقت المزامنة.
const LAST_ACTIVITY_MARKER = "v1";
const LAST_ACTIVITY_TIME_ZONE = "Asia/Damascus";
const LAST_ACTIVITY_WEEKDAYS = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function customerReportHasLastActivity(report = state.customerBalanceReports[0]) {
  return report?.summary?.lastActivity === LAST_ACTIVITY_MARKER;
}

function lastActivityRole(item) {
  const cls = String(item?.accountClass || "").trim();
  if (cls) return cls === "supplier" ? "supplier" : "customer";
  return item?.isSupplier === true ? "supplier" : "customer";
}

function lastActivityDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || "").trim());
  if (!m) return null;
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(utc);
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return utc / 86400000;
}

function lastActivityToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: LAST_ACTIVITY_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return lastActivityDay(parts);
}

function arabicElapsed(days) {
  if (days === 0) return "اليوم";
  if (days === 1) return "أمس";
  if (days === 2) return "منذ يومين";
  if (days <= 10) return `منذ ${days} أيام`;
  if (days < 30) return `منذ ${days} يوماً`;
  if (days < 365) {
    const months = Math.floor(days / 30);
    if (months === 1) return "منذ شهر";
    if (months === 2) return "منذ شهرين";
    return months <= 10 ? `منذ ${months} أشهر` : `منذ ${months} شهراً`;
  }
  const years = Math.floor(days / 365);
  if (years === 1) return "منذ سنة";
  if (years === 2) return "منذ سنتين";
  return years <= 10 ? `منذ ${years} سنوات` : `منذ ${years} سنة`;
}

function lastActivityFullDate(value) {
  const text = String(value || "").trim();
  const day = lastActivityDay(text);
  if (day === null) return text;
  const weekday = LAST_ACTIVITY_WEEKDAYS[new Date(day * 86400000).getUTCDay()];
  const time = /T(\d{2}):(\d{2})/.exec(text);
  const clock = time && `${time[1]}:${time[2]}` !== "00:00" ? ` ${time[1]}:${time[2]}` : "";
  return `${weekday} ${text.slice(0, 10)}${clock}`;
}

// حالة خلية واحدة: ok بمدة، أو none/pending/future/invalid بنص صريح بدل مدة مضلِّلة.
function lastActivityCell(value, noneLabel, hasMarker, now = new Date()) {
  if (!hasMarker) return { state: "pending", label: "بانتظار المزامنة", title: "تقرير الأرصدة الحالي لا يحمل هذا العمود بعد", day: null };
  if (!value) return { state: "none", label: noneLabel, title: noneLabel, day: null };
  const day = lastActivityDay(value);
  if (day === null) return { state: "invalid", label: "تاريخ غير صالح", title: String(value), day: null };
  const full = lastActivityFullDate(value);
  const days = lastActivityToday(now) - day;
  if (days < 0) return { state: "future", label: "تاريخ مستقبلي", title: full, day };
  return { state: "ok", label: arabicElapsed(days), title: full, day };
}

// يعيد { invoice: [..], payment: [..] }؛ كل مصفوفة سطر الدور الأساسي، ثم سطر الدور الآخر
// موسوماً إن وُجد له مستند فعلاً.
function customerLastActivity(item, hasMarker = customerReportHasLastActivity(), now = new Date()) {
  const supplier = lastActivityRole(item) === "supplier";
  const sale = { kind: "sale", tag: "بيع", value: item?.lastSaleInvoiceDate || "", amount: item?.lastSaleInvoiceAmount };
  const purchase = { kind: "purchase", tag: "شراء", value: item?.lastPurchaseInvoiceDate || "", amount: item?.lastPurchaseInvoiceAmount };
  const receipt = { kind: "receipt", tag: "قبض", value: item?.lastReceiptDate || "" };
  const paid = { kind: "disbursement", tag: "دفع", value: item?.lastDisbursementDate || "" };
  const [mainInv, otherInv] = supplier ? [purchase, sale] : [sale, purchase];
  const [mainPay, otherPay] = supplier ? [paid, receipt] : [receipt, paid];
  const dual = hasMarker && Boolean(otherInv.value);
  const build = (main, other, noneLabel) => {
    const rows = [{ ...main, ...lastActivityCell(main.value, noneLabel, hasMarker, now), tagged: dual }];
    if (dual && other.value) rows.push({ ...other, ...lastActivityCell(other.value, noneLabel, hasMarker, now), tagged: true });
    return rows;
  };
  return {
    invoice: build(mainInv, otherInv, "لا توجد فواتير"),
    payment: build(mainPay, otherPay, "لا توجد دفعات")
  };
}

// مفتاح الترتيب: أحدث يوم بين أسطر العمود (للحساب ذي الدورين)، وnull لما لا تاريخ له.
function customerLastActivitySortDay(item, column) {
  const rows = customerLastActivity(item)[column] || [];
  const days = rows.filter((r) => r.state === "ok" || r.state === "future").map((r) => r.day);
  return days.length ? Math.max(...days) : null;
}

function customerLastActivityText(rows) {
  return rows.map((r) => (r.tagged ? `${r.tag}: ` : "") + r.label + (r.state === "ok" || r.state === "future" ? ` (${String(r.value).slice(0, 10)})` : "")).join(" | ");
}

function customerLastActivityHtml(rows) {
  return rows.map((r) => `<span class="last-activity last-activity-${escapeHtml(r.state)}" title="${escapeHtml(r.title)}">${r.tagged ? `<b>${escapeHtml(r.tag)}:</b> ` : ""}${escapeHtml(r.label)}</span>`).join("");
}

function customerLimitSourceLabel(source) {
  return {
    internal: "حد داخلي",
    ameen: "حد من الأمين",
    none: "بلا حد"
  }[source] || "بلا حد";
}

// هوية صاحب الحد هي `customerGuid`، لا اسمه. الاسم في الأمين نصّ قابل للتعديل
// في أي لحظة، ومفتاح الحد المحفوظ سابقاً مشتقّ منه (`normalizeItemName`)، فإعادة
// تسمية حساب واحدة كانت تُغيّر المفتاح فينفصل الحد عن صاحبه صامتاً: يظهر الزبون
// «بلا حد» ويسقط عنه تصنيف «تجاوز الحد» و«قريب من الحد» كلياً. هذا نفس العطل
// البنيوي الذي أصاب ربط الفواتير بالاسم (راجع `customerInvoiceEntryFor`).
//
// ثلاث خرائط لا واحدة، لأن الاحتياط بالاسم ليس واحداً في كل الحالات:
//   • byGuid — الهوية القطعية.
//   • byNameLegacy — حدود **بلا معرّف** فقط (سجلات قديمة لم تُنسب بعد). هي وحدها
//     ما يجوز مطابقته بالاسم لزبون يحمل معرّفاً؛ ولو سمحنا بغيرها لأمكن أن يرث
//     حسابٌ حدَّ حساب آخر يصادف أن يحمل الاسم نفسه.
//   • byNameAny — لتقارير أرصدة قديمة لا تحمل معرّفاً أصلاً؛ سلوكها هو السلوك
//     السابق حرفياً، فلا ينكسر شيء قبل وصول مزامنة تحمل المعرّف.
//
// التطبيع على طرفَي الاسم يبقى إلزامياً: مفاتيح محفوظة سابقاً غير مطبّعة أحياناً
// (مثال حقيقي: «مركز شريفة اسعد شريفة» بالتاء المربوطة) بينما مزامنة الأرصدة
// تطبّع (ة←ه)، فكان الحد لا يرتبط بصاحبه أبداً ويظهر «بلا حد محدّد».
function customerLimitMaps() {
  const byGuid = new Map();
  const byNameLegacy = new Map();
  const byNameAny = new Map();
  (state.customerCreditLimits || []).forEach((limit) => {
    if (!limit) return;
    const guid = normGuid(limit.customerGuid);
    if (guid && !byGuid.has(guid)) byGuid.set(guid, limit);
    const raw = limit.customerKey || limit.customerName;
    const key = raw ? normalizeItemName(String(raw)) : "";
    if (!key) return;
    if (!byNameAny.has(key)) byNameAny.set(key, limit);
    if (!guid && !byNameLegacy.has(key)) byNameLegacy.set(key, limit);
  });
  return { byGuid, byNameLegacy, byNameAny };
}

// يعيد { limit, matchedBy } — و`matchedBy` جزء من الناتج عمداً كي تستطيع الواجهة
// والفحوص التمييز بين ربط قطعي بالمعرّف وربط احتياطي بالاسم.
function customerLimitFor(item, maps) {
  const guid = normGuid(item?.customerGuid);
  if (guid) {
    const byGuid = maps.byGuid.get(guid);
    if (byGuid) return { limit: byGuid, matchedBy: "guid" };
  }
  const key = normalizeItemName(customerKey(item));
  if (!key) return { limit: null, matchedBy: "none" };
  const byName = guid ? maps.byNameLegacy.get(key) : maps.byNameAny.get(key);
  return byName ? { limit: byName, matchedBy: "name" } : { limit: null, matchedBy: "none" };
}

function deriveCustomerStatus(balance, limit) {
  if (limit > 0 && balance > limit) return "over_limit";
  if (limit > 0 && balance > 0 && balance >= limit * 0.9) return "near_limit";
  if (balance > 0) return "open_balance";
  if (balance < 0) return "credit_balance";
  return "clear";
}

function applyCustomerLimits(items) {
  const maps = customerLimitMaps();
  return items.map((item) => {
    const key = customerKey(item);
    const { limit: savedLimit, matchedBy } = customerLimitFor(item, maps);
    const ameenLimit = Number(item?.creditLimit || 0);
    const internalLimit = Number(savedLimit?.creditLimit || 0);
    const effectiveLimit = internalLimit > 0 ? internalLimit : ameenLimit;
    const balance = customerDebtValue(item);

    return {
      ...item,
      key,
      ameenCreditLimit: ameenLimit,
      internalCreditLimit: internalLimit,
      creditLimit: effectiveLimit,
      creditLimitNotes: savedLimit?.notes || "",
      internalLimitMatchedBy: internalLimit > 0 ? matchedBy : "none",
      limitSource: internalLimit > 0 ? "internal" : ameenLimit > 0 ? "ameen" : "none",
      remainingLimit: effectiveLimit > 0 ? effectiveLimit - Math.max(0, balance) : 0,
      lastPaymentAmount: Number(item?.lastPaymentAmount || 0),
      lastPaymentDate: item?.lastPaymentDate || "",
      lastPaymentNotes: item?.lastPaymentNotes || "",
      recentPayments: Array.isArray(item?.recentPayments) ? item.recentPayments : [],
      recentMovements: Array.isArray(item?.recentMovements) ? item.recentMovements : [],
      status: deriveCustomerStatus(balance, effectiveLimit)
    };
  });
}

function latestCustomerBalanceItems() {
  const latest = state.customerBalanceReports[0];
  return applyCustomerLimits(Array.isArray(latest?.items) ? latest.items : []);
}

function overdueCustomers(thresholdDays = 3) {
  const items = latestCustomerBalanceItems();
  const now = new Date();
  return items
    .filter((item) => customerDebtValue(item) > 0)
    .map((item) => {
      const dateStr = item.lastPaymentDate || "";
      let daysSince = null;
      if (dateStr) {
        try {
          const d = new Date(dateStr);
          if (!isNaN(d)) daysSince = Math.floor((now - d) / 86400000);
        } catch {}
      }
      return { ...item, daysSince };
    })
    .filter((item) => item.daysSince === null || item.daysSince >= thresholdDays)
    .sort((a, b) => (b.daysSince ?? 9999) - (a.daysSince ?? 9999));
}

function fireOverdueNotif(count) {
  const opts = {
    body: `${count} زبون بدون دفعة منذ أكثر من 3 أيام`,
    icon: "public/icons/app-icon.png",
    dir: "rtl",
    lang: "ar",
    tag: "overdue-customers"
  };
  return showLocalNotification("OZK — تنبيه ديون", opts);
}

function customerBalanceTotals(items) {
  const debitItems = items.filter((item) => customerBalance(item) > 0);
  const creditItems = items.filter((item) => customerBalance(item) < 0);
  return {
    debitCustomers: debitItems.length,
    creditCustomers: creditItems.length,
    totalDebitBalance: debitItems.reduce((sum, item) => sum + customerBalance(item), 0),
    totalCreditBalance: creditItems.reduce((sum, item) => sum + customerBalance(item), 0),
    customersWithLimit: items.filter((item) => customerLimit(item) > 0).length,
    customersWithPayment: items.filter((item) => customerLastPaymentAmount(item) > 0).length
  };
}

function selectedCustomer(items) {
  if (!state.selectedCustomerKey && items.length) {
    return null;
  }
  return items.find((item) => customerKey(item) === state.selectedCustomerKey) || null;
}

function movementLabel(movement) {
  const debit = Number(movement?.debit || 0);
  const credit = Number(movement?.credit || 0);
  if (credit > 0 && debit <= 0) return "دفعة";
  if (debit > 0 && credit <= 0) return "فاتورة / دين";
  return "قيد";
}

function movementAmount(movement) {
  const debit = Number(movement?.debit || 0);
  const credit = Number(movement?.credit || 0);
  if (credit > 0 && debit <= 0) return credit;
  if (debit > 0 && credit <= 0) return debit;
  return Math.max(debit, credit);
}

function customerStatusLabel(status) {
  return {
    over_limit: "تجاوز الحد",
    near_limit: "قريب من الحد",
    open_balance: "عليه رصيد",
    credit_balance: "له رصيد",
    clear: "صافي"
  }[status] || status;
}

function formatMoney(value) {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 3
  }).format(Number(value || 0));
}

// مبالغ الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19): حذف باتجاه الصفر، بلا «.00»، بفواصل الآلاف، وما دون
// الدولار صفر. المصدر الوحيد src/customer-usd-money.js (نفسه للطباعة وتيليغرام). عرض فقط: القيم الخام لا تُمسّ.
// لا يُستعمل لأسعار المواد ولا الكلفة ولا الكميات ولا الموردين ولا الصناديق ولا حسابات الليرة.
function formatCustomerUsd(value) {
  const engine = globalThis.ozkCustomerUsdMoney;
  return engine ? engine.format(value, "0") : formatMoney(value);
}

// هل تُطبَّق قاعدة «بلا كسور» على هذا الحساب؟ زبون (لا مورد ولا حساب آخر) بالدولار. حساب بعملة غير الدولار
// (receivablesNativeBalance، المصدر الوحيد لحقول عملة الحساب) يبقى على صياغته كما كانت حرفياً.
function customerUsdWholeApplies(item) {
  if (!item) return true;
  const own = receivablesNativeBalance(item);
  if (own && own.currency !== "$") return false;
  return receivablesAccountSection(item) === "customer";
}

// مبلغ يخص حساب زبون: بلا كسور إن كان زبوناً بالدولار، وإلا الصياغة القديمة نفسها.
function customerAmountText(item, value) {
  return customerUsdWholeApplies(item) ? formatCustomerUsd(value) : formatMoney(value);
}

// مبالغ فاتورة البيع النهائية وأرصدتها بمنزلتين كما يعرضها الأمين (قرار العمل 2026-09-23،
// فاتورة 830: الرصيد 34,359.998 يُطبع 34,360.00). عرض وطباعة فقط — القيم الخام لا تُمسّ،
// وأسعار الأصناف وكمياتها وإجماليات أسطرها، والمرتجع والسندات، تبقى على formatMoney.
// التقريب نصف-للأعلى بعيداً عن الصفر على القيمة بثلاث منازل وبأعداد صحيحة: Intl على
// double يُنزل 1.005 (المخزَّنة 1.00499…) إلى 1.00 خطأً.
function formatInvoiceMoney(value) {
  const v = roundPrice(value);
  const cents = Math.floor((Math.round(Math.abs(v) * 1000) + 5) / 10);
  const sign = v < 0 && cents > 0 ? "-" : "";
  return sign + new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(cents / 100);
}

function customerFilterCounts(items) {
  return {
    all: items.length,
    debit_balance: items.filter((item) => customerDebtValue(item) > 0).length,
    credit_balance: items.filter((item) => customerDebtValue(item) < 0).length,
    clear: items.filter((item) => customerDebtValue(item) === 0).length,
    over_limit: items.filter((item) => item.status === "over_limit").length,
    near_limit: items.filter((item) => item.status === "near_limit").length,
    no_limit: items.filter((item) => customerLimit(item) <= 0).length
  };
}

function matchesCustomerSearch(item, query) {
  const text = query.trim();
  if (!text) return true;
  const normalizedQuery = normalizeItemName(text);
  return (
    String(item.name || "").includes(text) ||
    String(item.key || "").includes(normalizedQuery) ||
    normalizeItemName(item.name || "").includes(normalizedQuery)
  );
}

function filterCustomerItems(items, filter, query) {
  return items.filter((item) => {
    if (!matchesCustomerSearch(item, query)) return false;
    if (filter === "debit_balance") return customerDebtValue(item) > 0;
    if (filter === "credit_balance") return customerDebtValue(item) < 0;
    if (filter === "clear") return customerDebtValue(item) === 0;
    if (filter === "over_limit") return item.status === "over_limit";
    if (filter === "near_limit") return item.status === "near_limit";
    if (filter === "no_limit") return customerLimit(item) <= 0;
    return true;
  });
}

const LAST_ACTIVITY_SORTS = {
  lastInvoiceDesc: { column: "invoice", dir: "desc" },
  lastInvoiceAsc: { column: "invoice", dir: "asc" },
  lastPaymentDesc: { column: "payment", dir: "desc" },
  lastPaymentAsc: { column: "payment", dir: "asc" }
};

function sortCustomerItems(items, sort) {
  const sorted = [...items];
  if (sort === "remainingAsc") {
    sorted.sort((a, b) => customerRemainingLimit(a) - customerRemainingLimit(b));
  } else if (sort === "nameAsc") {
    sorted.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ar"));
  } else if (LAST_ACTIVITY_SORTS[sort]) {
    // بلا تاريخ في آخر القائمة بالاتجاهين؛ التعادل يحسمه الرصيد كالترتيب الافتراضي.
    const { column, dir } = LAST_ACTIVITY_SORTS[sort];
    const keyed = sorted.map((item) => ({ item, day: customerLastActivitySortDay(item, column) }));
    keyed.sort((a, b) => {
      if (a.day === null || b.day === null) {
        if (a.day !== b.day) return a.day === null ? 1 : -1;
      } else if (a.day !== b.day) {
        return dir === "desc" ? b.day - a.day : a.day - b.day;
      }
      return customerBalanceSortValue(b.item) - customerBalanceSortValue(a.item);
    });
    return keyed.map((k) => k.item);
  } else {
    sorted.sort((a, b) => customerBalanceSortValue(b) - customerBalanceSortValue(a));
  }
  return sorted;
}

function filteredCustomerItems(items) {
  return sortCustomerItems(filterCustomerItems(items, state.customerFilter, state.customerSearch), state.customerSort);
}

function inventoryMetric(label, value, detail = "") {
  return `
    <article class="inventory-metric">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value)}</strong>
      ${detail ? `<small>${escapeHtml(detail)}</small>` : ""}
    </article>
  `;
}

function inventoryList(title, items, emptyText) {
  return `
    <article class="panel">
      <h3>${escapeHtml(title)}</h3>
      <div class="inventory-list">
        ${
          items.length
            ? items
                .slice(0, 12)
                .map(
                  (item) => `
                    <div class="inventory-row">
                      <strong>${escapeHtml(item.name)}</strong>
                      <span>${escapeHtml(statusLabel(item.status))} / الكمية: ${escapeHtml(item.stockQty)}</span>
                    </div>
                  `
                )
                .join("")
            : `<p class="muted">${escapeHtml(emptyText)}</p>`
        }
      </div>
    </article>
  `;
}

function inventoryRow(item) {
  const qty = itemQty(item);
  const rowState = qty < 0 ? "negative" : qty === 0 ? "zero" : item.status;
  return `
    <div class="inventory-row inventory-row-${escapeHtml(rowState)}">
      <strong>${escapeHtml(item.name)}</strong>
      <span>${escapeHtml(statusLabel(item.status))} / الكمية: ${escapeHtml(qty)}</span>
    </div>
  `;
}

function ameenBrowser(items) {
  const counts = ameenFilterCounts(items);
  const filtered = ameenFilteredItems(items);
  const activeFilter = ameenFilters.some((filter) => filter.id === state.ameenFilter) ? state.ameenFilter : "alerts";

  return `
    <section class="panel wide inventory-browser">
      <div class="panel-title-row inventory-browser-head">
        <div>
          <h3>مواد الأمين</h3>
          <p class="muted">ابحث، صفّ، ورتّب المواد من آخر مزامنة مباشرة.</p>
        </div>
        <span class="status-chip" data-ameen-count>يعرض ${escapeHtml(filtered.length)} من ${escapeHtml(items.length)}</span>
      </div>
      <div class="inventory-controls">
        <label>
          بحث باسم المادة
          <input data-ameen-search value="${escapeHtml(state.ameenSearch)}" placeholder="مثال: 1970 أو اسم المادة">
        </label>
        <label>
          الترتيب
          <select data-ameen-sort>
            <option value="qtyAsc" ${state.ameenSort === "qtyAsc" ? "selected" : ""}>الكمية من الأقل للأعلى</option>
            <option value="qtyDesc" ${state.ameenSort === "qtyDesc" ? "selected" : ""}>الكمية من الأعلى للأقل</option>
            <option value="nameAsc" ${state.ameenSort === "nameAsc" ? "selected" : ""}>الاسم أبجدياً</option>
          </select>
        </label>
      </div>
      <div class="filter-pills">
        ${ameenFilters
          .map(
            (filter) => `
              <button class="filter-pill ${activeFilter === filter.id ? "active" : ""}" type="button" data-ameen-filter="${escapeHtml(filter.id)}">
                <span>${escapeHtml(filter.label)}</span>
                <strong>${escapeHtml(counts[filter.id] || 0)}</strong>
              </button>
            `
          )
          .join("")}
      </div>
      <div class="button-row report-actions">
        <button class="button secondary" type="button" data-action="download-filtered-inventory" ${filtered.length ? "" : "disabled"}>تصدير المعروض</button>
      </div>
      <div class="inventory-list inventory-list-dense" data-ameen-results>
        ${filtered.length ? groupedAccordion("ameen", filtered, { groupOf: (i) => i.groupName, rowOf: inventoryRow, query: state.ameenSearch }) : '<p class="muted">لا توجد مواد تطابق البحث والفلتر الحالي.</p>'}
      </div>
      
    </section>
  `;
}

function itemRetailPrice(item) {
  const r = item && item.approvedPrice && item.approvedPrice.pricePayload && item.approvedPrice.pricePayload.retail;
  return Number((r && r.price) || 0);
}

function pricingRow(item) {
  const qty = itemQty(item);
  const unit1Name = itemUnit1Name(item);
  const unit2Name = itemUnit2Name(item);
  const unit2Factor = itemUnit2Factor(item);
  const wholesale = itemUnit2Price(item);
  const retail = itemRetailPrice(item);
  const bulletinNote = String((item.approvedPrice && item.approvedPrice.notes) || "");
  const unitLabel = unit2Name || "كرتونة";
  const factorMissing = itemUnit2FactorMissing(item);
  const priced = wholesale > 0 || retail > 0;
  const retailPerUnit1 = retail > 0 ? roundPrice(retail / unit2Factor) : 0;
  const retailHint = retailPerUnit1 > 0 ? `<small class="muted">المفرق ≈ ${escapeHtml(formatMoney(retailPerUnit1))} $ لكل ${escapeHtml(unit1Name || "كروز")}</small>` : "";
  const rowState = (wholesale > 0 || retail > 0) ? "active" : item.status;
  const costRow = itemCostFor(item);
  // التكلفة في الأمين لكل كروز — نضربها بعدد الكروزات بالكرتونة لتطابق تسعير الكرتونة
  const cartonFactor = unit2Factor > 0 ? unit2Factor : 1;
  const costPerCarton = costRow && Number(costRow.avg_cost) > 0 ? Number(costRow.avg_cost) * cartonFactor : 0;
  const costLine = factorMissing
    ? (costRow && Number(costRow.avg_cost) > 0
      ? `<div class="cost-line" title="متوسط التكلفة لكل ${escapeHtml(unit1Name)} — يظهر لك أنت فقط (المدير)">🔒 تكلفة ${escapeHtml(unit1Name)}: <b>${escapeHtml(formatMoney(Number(costRow.avg_cost)))}</b> $</div>`
      : "")
    : costPerCarton > 0
    ? `<div class="cost-line" title="متوسط تكلفة ${escapeHtml(unitLabel)} (التكلفة لكل ${escapeHtml(unit1Name || "كروز")} × ${escapeHtml(unit2Factor)}) — يظهر لك أنت فقط (المدير)">🔒 تكلفة ${escapeHtml(unitLabel)}: <b>${escapeHtml(formatMoney(costPerCarton))}</b> $</div>`
    : "";
  // تنبيه معلوماتي فقط: البيع تحت التكلفة مسموح ومقصود أحياناً (تصفية صلاحية مثلاً)،
  // فلا يمنع الحفظ ولا المزامنة ولا يغيّر أي سعر.
  const belowCostParts = [];
  if (wholesale > 0 && costPerCarton > 0 && wholesale < costPerCarton) {
    belowCostParts.push(`الجملة بـ ${formatMoney(roundPrice(costPerCarton - wholesale))}$`);
  }
  if (retail > 0 && costPerCarton > 0 && retail < costPerCarton) {
    belowCostParts.push(`المفرق بـ ${formatMoney(roundPrice(costPerCarton - retail))}$`);
  }
  const belowCostLine = belowCostParts.length
    ? `<div class="cost-line" style="color:var(--danger)" title="للعلم فقط — الحفظ والمزامنة يعملان كالمعتاد">ℹ️ تحت التكلفة: ${escapeHtml(belowCostParts.join("، "))} لل${escapeHtml(unitLabel)}</div>`
    : "";
  return `
    <div class="pricing-card inventory-row-${escapeHtml(rowState)}">
      <div class="pricing-card-head">
        <strong title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong>
        <span>${escapeHtml(formatQtyCartons(item))}</span>
      </div>
      ${factorMissing
        ? `<div class="cost-line" style="color:var(--danger)">⚠️ عامل ${escapeHtml(unitLabel)} غير معرّف في بطاقة الإداري — عرّف عدد ${escapeHtml(unit1Name)} في ${escapeHtml(unitLabel)} هناك، والتسعير موقوف حتى ذلك.</div>`
        : `<small>${escapeHtml(unit2Name)} / ${escapeHtml(unit2Factor)} ${escapeHtml(unit1Name)}</small>`}
      <div class="pricing-price-summary">
        <b>جملة: ${wholesale > 0 ? `${escapeHtml(formatMoney(wholesale))} $` : "غير مسعّر"}</b>
        <b>مفرق: ${retail > 0 ? `${escapeHtml(formatMoney(retail))} $` : "غير مسعّر"}</b>
      </div>
      ${pricingEdariSyncLine(item)}
      ${costLine}
      ${belowCostLine}
      ${retailHint}
      <span>${escapeHtml(priced ? "الأسعار مستقلة — راجع الحقلين" : statusLabel(item.status))}</span>
      ${pricingBulletinLine(item)}
      ${pricingVisibilityLine(item)}
      <form class="pricing-editor" data-form="pricing-item" data-item-key="${escapeHtml(item.key)}" data-source-keys="${escapeHtml(JSON.stringify(item.sourceKeys || []))}" data-item-name="${escapeHtml(item.name || "")}" data-stock-qty="${escapeHtml(qty)}" data-stock-status="${escapeHtml(item.status || "")}" data-unit1-name="${escapeHtml(unit1Name)}" data-unit2-name="${escapeHtml(unit2Name)}" data-unit2-factor="${escapeHtml(unit2Factor)}">
        <div class="pricing-editor-fields">
          <label>
            <span>سعر الجملة (${escapeHtml(unitLabel)} $)</span>
            <input name="wholesalePrice" type="text" inputmode="decimal" dir="ltr" value="${escapeHtml(wholesale > 0 ? wholesale : "")}" placeholder="0">
          </label>
          <label>
            <span>سعر المفرق (${escapeHtml(unitLabel)} $)</span>
            <input name="retailPrice" type="text" inputmode="decimal" dir="ltr" value="${escapeHtml(retail > 0 ? retail : "")}" placeholder="0">
          </label>
          <label class="pricing-editor-note">
            <span>ملاحظة النشرة (اختياري — تظهر بجانب الاسم)</span>
            <input name="bulletinNote" type="text" maxlength="200" value="${escapeHtml(bulletinNote)}" placeholder="مثال: مع قداحات">
          </label>
        </div>
        <button class="button secondary mini-button" type="submit"${factorMissing ? " disabled" : ""}>حفظ السعر</button>
      </form>
    </div>
  `;
}

const BULLETIN_SOURCE_LABELS = Object.freeze({
  owner_override: "تصحيح المالك",
  confirmed_override: "تصحيح مؤكد بمعرّف الأمين",
  name_rule: "حسب الاسم"
});

// سطر التصنيف على بطاقة التسعير. الجميع يرى النشرة التي يتبعها الصنف؛ المالك وحده
// يرى نموذج تصحيح التصنيف (والقاعدة ترفض أي محاولة من غيره — Migration 28).
function pricingBulletinLine(item) {
  const merged = Array.isArray(item.sourceKeys) && item.sourceKeys.length > 0;
  if (merged) return "";
  const result = itemBulletinClassification(item);
  const sourceLabel = BULLETIN_SOURCE_LABELS[result.source] || "";
  const wazari = result.bulletin === "wazari";
  const jumlaHint = wazari
    ? (hasFullSecondUnit(item) ? "يظهر بنشرة الوزاري جملة ومفرق" : "مفرق فقط — أقل من وحدة ثانية كاملة لنشرة الجملة")
    : "";
  const guid = normGuid(item.itemGuid);
  const canEdit = isOwner() && Boolean(guid) && Boolean(dataStore.setItemBulletinClassification);
  const editor = canEdit
    ? `<details class="bulletin-class-editor">
        <summary>تصحيح التصنيف (المالك)</summary>
        <form data-form="bulletin-classification" data-item-guid="${escapeHtml(guid)}" data-item-key="${escapeHtml(item.key || "")}" data-item-name="${escapeHtml(item.name || "")}" data-current="${escapeHtml(result.bulletin)}">
          <label><span>النشرة</span>
            <select name="bulletin">
              <option value="general"${wazari ? "" : " selected"}>الأصناف العامة</option>
              <option value="wazari"${wazari ? " selected" : ""}>الوزاري</option>
              <option value="auto">حسب الاسم (إزالة التصحيح)</option>
            </select>
          </label>
          <label><span>السبب (إلزامي، يُحفظ في سجل التدقيق)</span>
            <input name="reason" type="text" minlength="3" maxlength="300" required placeholder="مثال: صنف عام وليس وزاري">
          </label>
          <button class="button secondary mini-button" type="submit">حفظ التصنيف</button>
        </form>
      </details>`
    : "";
  return `<div class="bulletin-class-line" data-bulletin="${escapeHtml(result.bulletin)}">
      <small>التصنيف: <b>${escapeHtml(result.label)}</b> · ${escapeHtml(sourceLabel)}${jumlaHint ? ` · ${escapeHtml(jumlaHint)}` : ""}</small>
      ${editor}
    </div>`;
}

async function saveBulletinClassification(form) {
  const bulletin = String(form.querySelector("[name='bulletin']")?.value || "");
  const reason = String(form.querySelector("[name='reason']")?.value || "").trim();
  try {
    if (!isOwner()) throw new Error("تصحيح التصنيف للمالك فقط.");
    if (!["general", "wazari", "auto"].includes(bulletin)) throw new Error("اختر النشرة.");
    if (reason.length < 3) throw new Error("اكتب سبب التصحيح (3 أحرف على الأقل).");
    await dataStore.setItemBulletinClassification({
      itemGuid: form.dataset.itemGuid || "",
      bulletin,
      itemKey: form.dataset.itemKey || "",
      itemName: form.dataset.itemName || "",
      reason
    });
    await loadBulletinClassifications();
    setNotice("success", `حُفظ تصنيف «${form.dataset.itemName || ""}». لا يتغيّر أي سعر.`);
  } catch (error) {
    setNotice("error", `تعذّر حفظ التصنيف: ${safeErrorMessage(error)}`);
  }
  render();
}

// نتيجة آخر حفظ لظهور هذا الصنف، داخل بطاقته نفسها.
function bulletinVisibilityFeedbackLine(guid) {
  const feedback = state.bulletinVisibilityFeedback;
  if (feedback?.guid !== guid) return "";
  const style = feedback.type === "error" ? ' style="color:var(--danger)"' : "";
  return `<small role="status"${style}>${escapeHtml(feedback.text)}</small>`;
}

// سطر الظهور على بطاقة التسعير. الحالة يراها الجميع (كما سطر التصنيف)؛ زرّا
// الإظهار/الإخفاء للمالك وحده — القاعدة ترفض أي محاولة من غيره (Migration 30).
// الأصناف المدموجة (sourceKeys) بلا GUID واحد: بلا سطر ظهور، كسطر التصنيف تماماً.
function pricingVisibilityLine(item) {
  // القراءة مقيّدة بالمالك وحده على مستوى القاعدة (Migration 30): طاقم غير
  // المالك يحصل على صفوف فارغة صامتة من RLS، فعرض حالة الظهور له كان سيُظهر
  // "ظاهر للزبائن" خاطئاً لكل صنف. السطر كله للمالك وحده.
  if (!isOwner()) return "";
  const merged = Array.isArray(item.sourceKeys) && item.sourceKeys.length > 0;
  if (merged) return "";
  const hidden = isItemHidden(item);
  const guid = normGuid(item.itemGuid);
  const canEdit = Boolean(guid) && Boolean(dataStore.setItemBulletinVisibility);
  const saving = state.bulletinVisibilitySaving.has(guid);
  const statusLine = `<small>النشرة: <b>${hidden ? "مخفي عن الزبائن" : "ظاهر للزبائن"}</b></small>`;
  const buttons = canEdit
    ? `<div class="bulletin-visibility-actions">
        <button class="button mini-button" type="button" data-action="show-bulletin-item" data-item-guid="${escapeHtml(guid)}" data-item-key="${escapeHtml(item.key || "")}" data-item-name="${escapeHtml(item.name || "")}" ${hidden && !saving ? "" : "disabled"}>✓ إظهار</button>
        <button class="button mini-button secondary" type="button" data-action="hide-bulletin-item" data-item-guid="${escapeHtml(guid)}" data-item-key="${escapeHtml(item.key || "")}" data-item-name="${escapeHtml(item.name || "")}" ${hidden || saving ? "disabled" : ""}>✕ إخفاء</button>
      </div>`
    : "";
  return `<div class="bulletin-visibility-line" data-hidden="${hidden ? "true" : "false"}">
      ${statusLine}
      ${buttons}
      ${bulletinVisibilityFeedbackLine(guid)}
    </div>`;
}

// يطبّق ما أكّدته القاعدة على الحالة المحلية فوراً، فلا تتوقف البطاقة على نجاح
// إعادة القراءة. يبطل أيضاً أي قراءة جارية بدأت قبل الحفظ.
function applySavedBulletinVisibility({ itemGuid, hidden, itemKey, itemName }) {
  bulletinVisibilitySeq += 1;
  const rows = (state.bulletinVisibility || []).filter((row) => {
    const index = window.ozkBulletinVisibility.buildHiddenIndex([row]);
    return !window.ozkBulletinVisibility.isHiddenItem({ itemGuid, itemKey }, index);
  });
  if (hidden) rows.push({ item_guid: itemGuid.toUpperCase(), item_key: itemKey, item_name: itemName });
  state.bulletinVisibility = rows;
}

async function saveBulletinVisibility(button) {
  const hidden = button.dataset.action === "hide-bulletin-item";
  const itemName = button.dataset.itemName || "";
  const itemGuid = button.dataset.itemGuid || "";
  const itemKey = button.dataset.itemKey || "";
  // ضغطات متتالية: طلب واحد فقط لكل صنف حتى يصل رد القاعدة.
  if (state.bulletinVisibilitySaving.has(itemGuid)) return;
  state.bulletinVisibilitySaving.add(itemGuid);
  state.bulletinVisibilityFeedback = null;
  button.disabled = true;
  let type = "success";
  let text;
  try {
    if (!isOwner()) throw new Error("تعديل ظهور الصنف للمالك فقط.");
    await dataStore.setItemBulletinVisibility({ itemGuid, hidden, itemKey, itemName });
    applySavedBulletinVisibility({ itemGuid, hidden, itemKey, itemName });
    text = hidden ? `أُخفي «${itemName}» عن نشرة الزبائن. يبقى في المخزون والفواتير كما هو.` : `أُظهر «${itemName}» في نشرة الزبائن.`;
  } catch (error) {
    type = "error";
    text = `تعذّر تعديل الظهور: ${safeErrorMessage(error)}`;
  }
  // قد يصل الحفظ وينقطع الرد: القراءة من القاعدة هي الحكم في الحالتين.
  await loadBulletinVisibility();
  state.bulletinVisibilitySaving.delete(itemGuid);
  state.bulletinVisibilityFeedback = { guid: itemGuid, type, text };
  setNotice(type, text);
  render();
}

function wazariPricingSection() {
  const items = wazariPricingWorklistItems();
  const priced = items.filter((item) => item.hasApprovedPrice || item.unit2Price > 0 || itemRetailPrice(item) > 0).length;
  const unpriced = items.length - priced;
  const status = state.bulletinClassificationsStatus;
  const statusNote = status === "error"
    ? `<p class="muted">تعذّر تحميل تصحيحات التصنيف المحفوظة (${escapeHtml(state.bulletinClassificationsError || "")})، فالتصنيف الآن حسب الاسم والتصحيحات المؤكدة فقط.</p>`
    : status === "not_installed" && isOwner()
      ? '<p class="muted">جدول تصحيحات التصنيف غير مفعّل بعد على قاعدة البيانات (Migration 28)؛ التصحيحات المؤكدة المثبّتة بالكود فعّالة.</p>'
      : "";
  const emptyText = dataStore.isConfigured() && !state.session
    ? "سجل الدخول أولاً حتى تظهر أصناف الوزاري."
    : "لا توجد أصناف وزاري بمخزون موجب في آخر جرد.";
  return `
      <section class="panel wide inventory-browser newsletter-pricing-panel" data-pricing-section="wazari">
      <div class="panel-title-row inventory-browser-head">
        <div>
          <span class="newsletter-section-label">نشرة الوزاري</span>
          <h3>تسعير أصناف الوزاري</h3>
          <p class="muted">كل صنف وزاري فعلي بمخزون موجب. السعر المحفوظ هنا يظهر في نشرتي الوزاري (دولار وسوري) فقط، ولا يظهر في النشرة العامة.</p>
        </div>
        <span class="status-chip">${escapeHtml(priced)} مسعّر · ${escapeHtml(unpriced)} غير مسعّر</span>
      </div>
      ${statusNote}
      <div class="inventory-list inventory-list-dense pricing-list" data-wazari-pricing-results>
        ${items.length ? groupedAccordion("pricingWazari", items, { groupOf: (i) => i.groupName, rowOf: (i) => pricingRow(i) }) : `<p class="muted">${escapeHtml(emptyText)}</p>`}
      </div>
      </section>`;
}

// ===== تدقيق النشرة: مواد تحت سعر التكلفة ومواد غير مسعّرة =====
// المنطق كله في src/price-cost-audit.js (نقي). هنا جمع المدخلات من الحالة والعرض فقط.
// لا شيء هنا يكتب سعراً أو تكلفة.

// نطاق النشرة: كل صنف بمخزون موجب في آخر جرد، ما عدا ما تستبعده النشرات عمداً
// (معسل 100غ). الوزاري يبقى في النطاق لأن له نشرتين مستقلتين.
function priceAuditBulletinOf(item) {
  if (isWazariPriceItem(item)) return "wazari";
  const normalizedName = normalizeItemName(item.name || item.itemName || "");
  if (isGeneralShishaPriceItem(item) && /100\s*غ/u.test(normalizedName)) return "";
  return "general";
}

function priceAuditInput() {
  const latest = latestStockReport();
  const items = latest ? pricingWorklistItems({ ignoreSearch: true }) : [];
  const pricesStatus = state.approvedPriceError
    ? "error"
    : dataStore.isConfigured() && !state.session ? "unauthenticated" : "ok";
  return {
    now: new Date().toISOString(),
    stock: { available: Boolean(latest), syncedAt: reportSyncedAt(latest) },
    prices: { status: pricesStatus, error: state.approvedPriceError || "" },
    costs: {
      status: isOwner() ? state.itemCostsStatus : "not_owner",
      error: state.itemCostsError || "",
      rows: isOwner() ? state.itemCosts : []
    },
    items: items
      .map((item) => {
        const bulletin = priceAuditBulletinOf(item);
        if (!bulletin) return null;
        const approved = item.approvedPrice || null;
        const raw = approved && approved.rawPrice;
        return {
          key: item.key,
          name: item.name,
          code: (approved && (approved.itemCode || approved.itemNumber)) || "",
          groupName: item.groupName || "مواد بدون مجموعة",
          itemGuid: item.itemGuid || "",
          stockQty: itemQty(item),
          unit1Name: itemUnit1Name(item),
          unit2Name: itemUnit2Name(item),
          // عامل الأمين من تقرير المخزون نفسه، لا البديل «1» عند غيابه.
          unit2Factor: item.unit2Factor,
          fullUnit2: hasFullSecondUnit(item),
          bulletin,
          approved: approved
            ? {
                unit2Price: raw ? raw.unit2Price : approved.unit2Price,
                unit1Price: raw ? raw.unit1Price : approved.unit1Price,
                unit2Factor: raw ? raw.unit2Factor : approved.unit2Factor,
                retailPrice: approved.pricePayload && approved.pricePayload.retail
                  ? approved.pricePayload.retail.price
                  : undefined
              }
            : null
        };
      })
      .filter(Boolean)
  };
}

// يُعاد الحساب فقط عند تغيّر أحد المصادر — الصفحة تُرسم كثيراً (تحديث تلقائي).
let _priceAuditCache = { key: null, result: null };
function currentPriceAudit() {
  const engine = window.ozkPriceCostAudit;
  if (!engine) return null;
  const parts = [state.inventoryReports, state.approvedPriceItems, state.itemCosts, state.itemCostsStatus, state.approvedPriceError, isOwner(), Boolean(state.session)];
  const cached = _priceAuditCache.key;
  if (cached && cached.length === parts.length && cached.every((part, i) => part === parts[i])) {
    // التكلفة القديمة تُقاس بالوقت، فلا يبقى الحكم المخزّن أكثر من دقيقة.
    if (Date.now() - new Date(_priceAuditCache.result.generatedAt).getTime() < 60000) return _priceAuditCache.result;
  }
  const result = engine.auditPriceCost(priceAuditInput());
  _priceAuditCache = { key: parts, result };
  return result;
}

function priceAuditMoney(value) {
  return value == null ? "—" : `${formatMoney(value)} $`;
}

function priceAuditItemCell(row) {
  const meta = [row.code ? `رمز ${row.code}` : "", row.groupName, row.bulletinLabel].filter(Boolean).join(" · ");
  const clearance = row.clearanceHint ? '<span class="price-audit-tag" title="الاسم يدل على صلاحية قريبة — راجع إن كان السعر تصفية مقصودة">تصفية صلاحية؟</span>' : "";
  return `<td data-label="المادة" class="price-audit-item"><button type="button" class="price-audit-open" data-price-audit-open="${escapeHtml(row.key)}" title="افتح تسعير المادة"><strong>${escapeHtml(row.name)}</strong></button>${clearance}<small>${escapeHtml(meta)}</small></td>`;
}

function priceAuditBelowRows(audit) {
  const engine = window.ozkPriceCostAudit;
  const panel = audit.belowCost;
  if (panel.status !== "ok") return `<p class="price-audit-state">${escapeHtml(panel.reason)}</p>`;
  const rows = engine.sortRows(engine.filterRows(panel.rows, state.priceAudit.belowQuery), "belowCost", state.priceAudit.belowSort);
  if (!panel.rows.length) return '<p class="price-audit-state is-ok">لا توجد مادة مسعّرة تحت تكلفتها المثبتة.</p>';
  if (!rows.length) return '<p class="price-audit-state">لا توجد مواد تطابق البحث.</p>';
  return `
    <div class="price-audit-table-wrap">
      <table class="price-audit-table">
        <thead><tr><th>المادة</th><th>نوع السعر</th><th>سعر التكلفة</th><th>سعر البيع</th><th>الخسارة للوحدة</th><th>النسبة</th></tr></thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              ${priceAuditItemCell(row)}
              <td data-label="نوع السعر">${escapeHtml(row.priceTypeLabel)} / ${escapeHtml(row.unit2Name || "وحدة")}${row.inBulletin ? "" : '<small class="muted">خارج النشرة حالياً</small>'}</td>
              <td data-label="سعر التكلفة"><bdi dir="ltr">${escapeHtml(priceAuditMoney(row.cartonCost))}</bdi></td>
              <td data-label="سعر البيع" class="price-audit-bad"><bdi dir="ltr">${escapeHtml(priceAuditMoney(row.salePrice))}</bdi></td>
              <td data-label="الخسارة للوحدة" class="price-audit-bad"><bdi dir="ltr">−${escapeHtml(priceAuditMoney(row.lossPerUnit2))}</bdi></td>
              <td data-label="النسبة" class="price-audit-bad"><bdi dir="ltr">−${escapeHtml(row.lossPercent.toFixed(1))}%</bdi></td>
            </tr>`).join("")}
        </tbody>
      </table>
    </div>`;
}

function priceAuditUnverifiableRows(audit) {
  const engine = window.ozkPriceCostAudit;
  const rows = engine.filterRows(audit.belowCost.unverifiable, state.priceAudit.belowQuery);
  if (!rows.length) return '<p class="price-audit-state">لا توجد مواد تطابق البحث.</p>';
  return `
    <div class="price-audit-table-wrap">
      <table class="price-audit-table">
        <thead><tr><th>المادة</th><th>نوع السعر</th><th>سعر البيع</th><th>سبب تعذّر الحكم</th></tr></thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              ${priceAuditItemCell(row)}
              <td data-label="نوع السعر">${escapeHtml(row.priceTypeLabel)} / ${escapeHtml(row.unit2Name || "وحدة")}</td>
              <td data-label="سعر البيع"><bdi dir="ltr">${escapeHtml(priceAuditMoney(row.salePrice))}</bdi></td>
              <td data-label="السبب">${escapeHtml(row.reasonLabel)}${row.cartonCost != null ? ` <small class="muted" dir="ltr">(التكلفة ${escapeHtml(priceAuditMoney(row.cartonCost))})</small>` : ""}</td>
            </tr>`).join("")}
        </tbody>
      </table>
    </div>`;
}

function priceAuditStateCell(label, state, value) {
  const cls = state === "valid" ? "" : state === "invalid" ? "price-audit-bad" : "price-audit-warn";
  const text = state === "valid" ? priceAuditMoney(value) : window.ozkPriceCostAudit.PRICE_STATE_LABELS[state];
  return `<td data-label="${escapeHtml(label)}" class="${cls}"><bdi ${state === "valid" ? 'dir="ltr"' : ""}>${escapeHtml(text)}</bdi></td>`;
}

function priceAuditUnpricedRows(audit) {
  const engine = window.ozkPriceCostAudit;
  const panel = audit.unpriced;
  if (panel.status !== "ok") return `<p class="price-audit-state">${escapeHtml(panel.reason)}</p>`;
  if (!panel.rows.length) return '<p class="price-audit-state is-ok">كل مواد النشرة لها سعر جملة ومفرق صالحان.</p>';
  const rows = engine.sortRows(engine.filterRows(panel.rows, state.priceAudit.unpricedQuery), "unpriced", state.priceAudit.unpricedSort);
  if (!rows.length) return '<p class="price-audit-state">لا توجد مواد تطابق البحث.</p>';
  const owner = isOwner();
  return `
    <div class="price-audit-table-wrap">
      <table class="price-audit-table">
        <thead><tr><th>المادة</th><th>المخزون</th><th>الجملة</th><th>المفرق</th>${owner ? "<th>سعر التكلفة</th>" : ""}</tr></thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              ${priceAuditItemCell(row)}
              <td data-label="المخزون">${escapeHtml(formatQtyCartons(row))}</td>
              ${priceAuditStateCell("الجملة", row.wholesaleState, row.wholesalePrice)}
              ${priceAuditStateCell("المفرق", row.retailState, row.retailPrice)}
              ${owner ? `<td data-label="سعر التكلفة">${row.cartonCost != null ? `<span><bdi dir="ltr">${escapeHtml(priceAuditMoney(row.cartonCost))}</bdi> / ${escapeHtml(row.unit2Name || "وحدة")}</span>` : `<small class="muted">${escapeHtml(row.costNote || "غير متاحة")}</small>`}</td>` : ""}
            </tr>`).join("")}
        </tbody>
      </table>
    </div>`;
}

function priceAuditSortSelect(panel, current) {
  const labels = panel === "below"
    ? { lossPercentDesc: "أكبر نسبة خسارة", lossValueDesc: "أكبر خسارة للوحدة", groupAsc: "المجموعة", nameAsc: "الاسم أبجدياً" }
    : { groupAsc: "المجموعة", nameAsc: "الاسم أبجدياً", stockDesc: "المخزون الأعلى", costDesc: "التكلفة الأعلى" };
  return `<select data-price-audit-sort="${panel}" aria-label="ترتيب القائمة">${Object.entries(labels)
    .map(([value, label]) => `<option value="${value}" ${current === value ? "selected" : ""}>${escapeHtml(label)}</option>`)
    .join("")}</select>`;
}

function priceAuditResultsHtml(panel, audit) {
  if (panel === "below") return priceAuditBelowRows(audit);
  if (panel === "unverifiable") return priceAuditUnverifiableRows(audit);
  return priceAuditUnpricedRows(audit);
}

function priceAuditPanels() {
  const audit = currentPriceAudit();
  if (!audit) return "";
  const pa = state.priceAudit;
  const below = audit.belowCost;
  const unpriced = audit.unpriced;
  const stamp = `آخر جرد: ${formatDateTime(audit.stockSyncedAt)}`;
  const costStamp = audit.costsUpdatedAt ? ` · آخر رفع للتكلفة: ${formatDateTime(audit.costsUpdatedAt)}` : "";
  const countBadge = (status, count) => status === "ok"
    ? `<span class="price-audit-count">${escapeHtml(count)}</span>`
    : '<span class="price-audit-count is-unknown" title="البيانات غير متاحة">؟</span>';
  const belowSplit = below.status === "ok" && below.rows.length
    ? ` · جملة ${below.byPriceType.wholesale} · مفرق ${below.byPriceType.retail}`
    : "";
  const belowPanel = isOwner() ? `
      <details class="price-audit-panel is-below" data-price-audit-panel="below" ${pa.belowOpen ? "open" : ""}>
        <summary>
          <span class="price-audit-title"><span aria-hidden="true">🔴</span> مواد تحت سعر التكلفة</span>
          ${countBadge(below.status, below.itemCount)}
          <small>${escapeHtml(stamp + costStamp + belowSplit)}</small>
        </summary>
        <div class="price-audit-body">
          <p class="price-audit-note">التكلفة = متوسط تكلفة الإداري لكل وحدة أولى × عدد الوحدات في الوحدة الثانية، بالدولار. للعلم فقط — لا يُعدَّل أي سعر من هنا.</p>
          <div class="price-audit-controls">
            <input type="search" data-price-audit-search="below" value="${escapeHtml(pa.belowQuery)}" placeholder="بحث بالاسم أو الرمز أو المجموعة" aria-label="بحث في المواد تحت التكلفة">
            ${priceAuditSortSelect("below", pa.belowSort)}
          </div>
          <div data-price-audit-results="below">${pa.belowOpen ? priceAuditResultsHtml("below", audit) : ""}</div>
          ${below.status === "ok" && below.unverifiable.length ? `
          <details class="price-audit-sub" data-price-audit-panel="unverifiable" ${pa.unverifiableOpen ? "open" : ""}>
            <summary>تعذّر الحكم لنقص البيانات <span class="price-audit-count is-muted">${escapeHtml(below.unverifiableItemCount)}</span></summary>
            <div data-price-audit-results="unverifiable">${pa.belowOpen && pa.unverifiableOpen ? priceAuditResultsHtml("unverifiable", audit) : ""}</div>
          </details>` : ""}
        </div>
      </details>` : "";
  return `
    <section class="price-audit" aria-label="تدقيق أسعار النشرة">
      ${belowPanel}
      <details class="price-audit-panel is-unpriced" data-price-audit-panel="unpriced" ${pa.unpricedOpen ? "open" : ""}>
        <summary>
          <span class="price-audit-title"><span aria-hidden="true">🟠</span> مواد غير مسعّرة</span>
          ${countBadge(unpriced.status, unpriced.itemCount)}
          <small>${escapeHtml(stamp)}</small>
        </summary>
        <div class="price-audit-body">
          <p class="price-audit-note">مواد بمخزون موجب في آخر جرد ينقصها سعر جملة أو مفرق صالح. «مفقود» لا سعر محفوظ، «صفري» محفوظ بصفر، «غير صالح» قيمة سالبة أو غير رقمية.</p>
          <div class="price-audit-controls">
            <input type="search" data-price-audit-search="unpriced" value="${escapeHtml(pa.unpricedQuery)}" placeholder="بحث بالاسم أو الرمز أو المجموعة" aria-label="بحث في المواد غير المسعّرة">
            ${priceAuditSortSelect("unpriced", pa.unpricedSort)}
          </div>
          <div data-price-audit-results="unpriced">${pa.unpricedOpen ? priceAuditResultsHtml("unpriced", audit) : ""}</div>
        </div>
      </details>
    </section>`;
}

// تحديث جدول الستارة وحده — يحفظ التركيز أثناء الكتابة في البحث.
function updatePriceAuditResults(panel) {
  const audit = currentPriceAudit();
  const target = app.querySelector(`[data-price-audit-results="${panel}"]`);
  if (!audit || !target) return;
  target.innerHTML = priceAuditResultsHtml(panel, audit);
}

// الضغط على مادة في ستارتي التدقيق يفتح بطاقة تسعيرها القائمة نفسها (لا نموذج ثانٍ):
// البطاقة المدمجة تُطابَق بـsourceKeys كي يُحفظ السعر على كل أصناف المجموعة كالمعتاد.
function findPricingForm(key) {
  const forms = [...app.querySelectorAll("[data-form='pricing-item']")];
  return forms.find((form) => form.dataset.itemKey === key)
    || forms.find((form) => JSON.parse(form.dataset.sourceKeys || "[]").includes(key))
    || null;
}

function openPricingFromAudit(key) {
  let form = findPricingForm(key);
  if (!form) {
    // البطاقة مخفية ببحث أو بفلتر الظهور: يُصفَّيان ثم يُعاد الرسم.
    state.pricingSearch = "";
    state.pricingVisibilityFilter = "all";
    render();
    form = findPricingForm(key);
  }
  if (!form && state.priceMode !== "mufrak") {
    // أقل من وحدة ثانية كاملة: لا تظهر إلا في عرض أصناف المفرق (بلا حفظ التفضيل).
    state.priceMode = "mufrak";
    render();
    form = findPricingForm(key);
  }
  if (!form) {
    showNoticeNow("error", "لم أجد بطاقة تسعير لهذه المادة.");
    return;
  }
  const group = form.closest("details.acc-group");
  if (group) {
    group.open = true;
    const pageKey = group.dataset.acc;
    const openSet = state.openSections[pageKey] || (state.openSections[pageKey] = new Set());
    openSet.add(group.dataset.accKey);
  }
  const inputs = [...form.querySelectorAll("input[name='wholesalePrice'], input[name='retailPrice']")];
  const target = inputs.find((input) => !(Number(input.value) > 0)) || inputs[0];
  (form.closest(".pricing-card") || form).scrollIntoView({ block: "center" });
  target?.focus({ preventScroll: true });
  target?.select?.();
}

function bindPriceAuditPanels(root) {
  const pa = state.priceAudit;
  // مستمع واحد على القسم: جداول الستارتين تُعاد كتابتها عند البحث والفرز.
  root.querySelector(".price-audit")?.addEventListener("click", (event) => {
    const row = event.target.closest(".price-audit-table tbody tr");
    const opener = row?.querySelector("[data-price-audit-open]");
    if (opener) openPricingFromAudit(opener.dataset.priceAuditOpen);
  });
  const openKey = { below: "belowOpen", unpriced: "unpricedOpen", unverifiable: "unverifiableOpen" };
  root.querySelectorAll("[data-price-audit-panel]").forEach((panel) => {
    panel.addEventListener("toggle", (event) => {
      if (event.target !== panel) return;
      const name = panel.dataset.priceAuditPanel;
      pa[openKey[name]] = panel.open;
      if (panel.open) updatePriceAuditResults(name);
      if (name === "below" && panel.open && pa.unverifiableOpen) updatePriceAuditResults("unverifiable");
    });
  });
  root.querySelectorAll("[data-price-audit-search]").forEach((input) => {
    input.addEventListener("input", () => {
      const panel = input.dataset.priceAuditSearch;
      pa[panel === "below" ? "belowQuery" : "unpricedQuery"] = input.value;
      updatePriceAuditResults(panel);
      if (panel === "below" && pa.unverifiableOpen) updatePriceAuditResults("unverifiable");
    });
  });
  root.querySelectorAll("[data-price-audit-sort]").forEach((select) => {
    select.addEventListener("change", () => {
      const panel = select.dataset.priceAuditSort;
      pa[panel === "below" ? "belowSort" : "unpricedSort"] = select.value;
      updatePriceAuditResults(panel);
    });
  });
}

function pricing() {
  const latest = latestStockReport();
  const items = generalPricingWorklistItems();
  const allAvailable = liveAvailableItems();
  const approvedCount = items.filter((item) => item.hasApprovedPrice || item.unit2Price > 0 || item.salePrice > 0).length;
  const waiting = Math.max(0, items.length - approvedCount);
  const syncedAt = reportSyncedAt(latest);
  const emptyText =
    dataStore.isConfigured() && !state.session
      ? "سجل الدخول أولاً حتى تظهر مواد التسعير ويتم الحفظ في Supabase."
      : "لا توجد مواد متوفرة أو مطابقة للبحث الحالي.";
  const authHint =
    dataStore.isConfigured() && !state.session
      ? '<p class="muted">سجل الدخول حتى تحفظ الأسعار في Supabase وتصل إلى جهاز المحاسبة.</p>'
      : "";
  const generalCount = customerPriceListItems().length;
  const publishState = state.bulletinStatus?.type === "error" ? "تحتاج مراجعة" : "جاهزة للنشر";
  // القراءة مقيّدة بالمالك وحده على مستوى القاعدة (Migration 30)؛ فلتر وعدادات
  // الظهور يُعرضان ويُطبَّقان للمالك فقط، وإلا يرى الطاقم عدّاد "0 مخفي" خاطئاً
  // لأن قراءتهم للجدول تُفلتَر صامتاً بالـRLS بلا أي صنف.
  const visibilityCounts = isOwner() ? pricingVisibilityCounts(items) : null;
  const visibleItems = isOwner() ? applyPricingVisibilityFilter(items, state.pricingVisibilityFilter) : items;

  return shell(`
    <section class="newsletter-hub">
      <div class="newsletter-hero">
        <div class="newsletter-hero-copy">
          <span class="newsletter-kicker">OZK TOBACCO</span>
          <h2>مركز نشرة الأسعار</h2>
          <p>حدّث المخزون، راجع الأسعار، عاين النشرات وانشرها للزبائن من مكان واحد.</p>
        </div>
        <div class="newsletter-hero-status">
          <span>حالة النشرة</span>
          <strong>${escapeHtml(publishState)}</strong>
          <small>آخر جرد: ${escapeHtml(formatDateTime(syncedAt))}</small>
        </div>
      </div>

      <div class="newsletter-steps" aria-label="مراحل تجهيز النشرة">
        <div class="newsletter-step is-ready"><span>1</span><strong>تحديث المخزون</strong><small>مزامنة الأمين</small></div>
        <div class="newsletter-step is-current"><span>2</span><strong>مراجعة الأسعار</strong><small>${escapeHtml(waiting)} بحاجة تسعير</small></div>
        <div class="newsletter-step"><span>3</span><strong>معاينة النشرة</strong><small>دولار وسوري</small></div>
        <div class="newsletter-step"><span>4</span><strong>اعتماد ونشر</strong><small>رابط الزبائن</small></div>
      </div>

      <div class="newsletter-metrics">
        ${inventoryMetric("مواد المخزون", allAvailable.length, "من آخر جرد حي")}
        ${inventoryMetric("أسعار معتمدة", approvedCount, "محفوظة للمحاسبة")}
        ${inventoryMetric("بحاجة تسعير", waiting, "تحتاج المراجعة")}
        ${inventoryMetric("مواد النشرة", generalCount, "جاهزة للمعاينة")}
      </div>

      <section class="newsletter-editions" aria-labelledby="newsletter-editions-title">
        <div class="newsletter-section-head">
          <div><span>المعاينة النهائية</span><h3 id="newsletter-editions-title">اختر النشرة</h3></div>
          <a class="newsletter-public-link" href="public/downloads/" target="_blank" rel="noopener">فتح صفحة الزبائن</a>
        </div>
        <div class="newsletter-edition-grid">
          <article class="newsletter-edition-card is-featured">
            <span class="newsletter-edition-type">جملة</span><h4>نشرة الدولار</h4><p>الكرتونة أو الطرد أو الشرحة الكاملة فقط.</p>
            <button class="button primary mini-button" type="button" data-action="download-customer-price-pdf">حفظ التعديلات ومعاينة PDF الآن</button>
            <p class="newsletter-published-label">آخر نسخة منشورة للزبائن:</p>
            <div><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-usd.html"))}">اختيار اللون</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-usd.pdf"))}">داكن</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-usd-light.pdf"))}">فاتح</a></div>
          </article>
          <article class="newsletter-edition-card">
            <span class="newsletter-edition-type">مفرق</span><h4>نشرة السوري</h4><p>المواد ذات المخزون الموجب وفق سعر الصرف المعتمد.</p>
            <button class="button primary mini-button" type="button" data-action="download-customer-price-syria">حفظ التعديلات ومعاينة PDF الآن</button>
            <p class="newsletter-published-label">آخر نسخة منشورة للزبائن:</p>
            <div><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-syp-14050.html"))}">اختيار اللون</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-syp-14050.pdf"))}">داكن</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-syp-14050-light.pdf"))}">فاتح</a></div>
          </article>
          <article class="newsletter-edition-card">
            <span class="newsletter-edition-type">وزاري جملة</span><h4>الوزاري بالدولار</h4><p>الأصناف الوزارية والمحزّرة المتوفرة بالجملة.</p>
            <div><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-usd.html"))}">اختيار اللون</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-usd.pdf"))}">داكن</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-usd-light.pdf"))}">فاتح</a></div>
          </article>
          <article class="newsletter-edition-card">
            <span class="newsletter-edition-type">وزاري مفرق</span><h4>الوزاري بالسوري</h4><p>نسخة المفرق المستقلة للأصناف الوزارية.</p>
            <div><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-syp-14050.html"))}">اختيار اللون</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-syp-14050.pdf"))}">داكن</a><a href="${escapeHtml(freshPublishedBulletinUrl("public/downloads/price-list-wazari-syp-14050-light.pdf"))}">فاتح</a></div>
          </article>
        </div>
      </section>

      <section class="newsletter-command" aria-labelledby="newsletter-command-title">
        <div class="newsletter-section-head">
          <div><span>العمل اليومي</span><h3 id="newsletter-command-title">تحديث، مراجعة، نشر</h3></div>
          <span class="status-chip">${state.session ? "متصل بالحساب" : "يلزم تسجيل الدخول للنشر"}</span>
        </div>
        <div class="newsletter-primary-actions">
          <button class="button secondary" type="button" data-action="refresh-ameen">تحديث المخزون</button>
          <label style="display:flex;align-items:center;gap:8px;font-weight:700">سعر الصرف اليوم
            <input data-published-exchange-rate type="number" min="0" step="0.01" value="${escapeHtml(state.syriaExchangeRate || "")}" style="width:120px;padding:8px;border:1px solid var(--line);border-radius:8px" aria-label="سعر صرف الليرة السورية مقابل الدولار">
          </label>
          <div role="group" aria-label="لون معاينة وملف PDF" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong style="font-size:0.9rem">لون PDF:</strong>
            <button class="button ${state.bulletinPdfTheme === "dark" ? "primary" : "secondary"}" type="button" data-action="select-bulletin-theme" data-theme="dark" aria-pressed="${state.bulletinPdfTheme === "dark"}">داكن</button>
            <button class="button ${state.bulletinPdfTheme === "light" ? "primary" : "secondary"}" type="button" data-action="select-bulletin-theme" data-theme="light" aria-pressed="${state.bulletinPdfTheme === "light"}">فاتح</button>
          </div>
          <button class="button primary" type="button" data-action="download-customer-price-pdf">حفظ أي تعديل ثم معاينة وطباعة الدولار</button>
          <button class="button primary" type="button" data-action="download-customer-price-syria">حفظ أي تعديل ثم معاينة وطباعة السوري</button>
          <button class="button success" type="button" data-action="publish-bulletin" ${state.session ? "" : "disabled"}>اعتماد ونشر للزبائن</button>
        </div>
        <p class="muted" style="margin:8px 0 0">اختيار اللون يطبّق على المعاينة وPDF الحالي. «اعتماد ونشر» يولّد للزبائن النسختين الداكنة والفاتحة بالسعر نفسه.</p>
        <p class="bulletin-status ${escapeHtml(state.bulletinStatus?.type || "muted")}" data-bulletin-status ${state.bulletinStatus ? "" : "hidden"}>${escapeHtml(state.bulletinStatus?.msg || "")}</p>
      </section>

      ${priceAuditPanels()}

      <section class="panel wide inventory-browser newsletter-pricing-panel">
      <div class="panel-title-row inventory-browser-head">
        <div>
          <span class="newsletter-section-label">النشرة العامة</span>
          <h3>تسعير الأصناف العامة</h3>
          <p class="muted">تظهر هنا أصناف النشرة العامة فقط بعد استبعاد الوزاري ودمج الأصناف المتشابهة. أصناف الوزاري لها قسم مستقل أدناه. بعد حفظ الأسعار تُحدّث النشرة تلقائياً خلال لحظات.</p>
        </div>
        <span class="status-chip">${escapeHtml(approvedCount)} سعر معتمد</span>
      </div>
      ${authHint}
      ${state.approvedPriceError ? `<p class="muted">تنبيه الأسعار: ${escapeHtml(state.approvedPriceError)}</p>` : ""}
      ${isOwner() && state.bulletinVisibilityError ? `<p class="muted">تنبيه الظهور: ${escapeHtml(state.bulletinVisibilityError)} (الحالات المعروضة هي آخر ما قُرئ بنجاح، وقد لا تكون محدّثة).</p>` : ""}
      <div class="currency-toggle" role="group">
        <button type="button" class="ctgl ${state.priceMode === "mufrak" ? "" : "active"}" data-mode="jumla">عرض أصناف نشرة الجملة</button>
        <button type="button" class="ctgl ${state.priceMode === "mufrak" ? "active" : ""}" data-mode="mufrak">عرض أصناف نشرة المفرق</button>
      </div>
      <p class="pricing-mode-help">اختيار العرض يغيّر الأصناف الظاهرة فقط. كل بطاقة تحفظ سعر الجملة وسعر المفرق كلّاً في حقله المستقل.</p>
      ${visibilityCounts ? `<div class="currency-toggle" role="group" aria-label="فلتر ظهور الأصناف في نشرة الزبائن">
        <button type="button" class="ctgl ${state.pricingVisibilityFilter === "all" ? "active" : ""}" data-visibility-filter="all">جميع الأصناف (${escapeHtml(visibilityCounts.total)})</button>
        <button type="button" class="ctgl ${state.pricingVisibilityFilter === "shown" ? "active" : ""}" data-visibility-filter="shown">الأصناف الظاهرة (${escapeHtml(visibilityCounts.shown)})</button>
        <button type="button" class="ctgl ${state.pricingVisibilityFilter === "hidden" ? "active" : ""}" data-visibility-filter="hidden">الأصناف المخفية (${escapeHtml(visibilityCounts.hidden)})</button>
      </div>
      <p class="pricing-mode-help">الإخفاء يخص نشرة الزبائن فقط (الموقع وPDF والطباعة والواتساب) — الصنف المخفي يبقى في المخزون والفواتير والتقارير دون أي تغيير بسعره أو كميته.</p>` : ""}
      <div class="inventory-controls">
        <label>
          البحث ضمن مواد النشرة
          <input data-pricing-search value="${escapeHtml(state.pricingSearch)}" placeholder="اكتب اسم المادة أو المجموعة">
        </label>
      </div>
      <div class="inventory-list inventory-list-dense pricing-list" data-pricing-results>
        ${visibleItems.length ? groupedAccordion("pricing", visibleItems, { groupOf: (i) => i.groupName, rowOf: pricingRow, query: state.pricingSearch }) : `<p class="muted">${escapeHtml(emptyText)}</p>`}
      </div>
      <details class="newsletter-tools">
        <summary>أدوات وتقارير إضافية</summary>
        <div class="button-row report-actions">
          <button class="button secondary" type="button" data-action="download-daily-pricing" ${items.length ? "" : "disabled"}>قائمة تسعير اليوم</button>
          <button class="button secondary" type="button" data-action="report-inventory">تقرير المخزون PDF</button>
          <button class="button secondary" type="button" data-action="download-price-template" ${allAvailable.length ? "" : "disabled"}>قالب إكسل</button>
          <button class="button secondary" type="button" data-action="download-approved-prices" ${state.approvedPriceItems.length ? "" : "disabled"}>أسعار المحاسبة</button>
        </div>
        <form class="form-card compact" data-form="live-price-import">
          <label>رفع ملف تسعير كامل<input name="livePrice" type="file" accept=".xlsx,.xls,.csv"></label>
          <button class="button primary" type="submit" ${allAvailable.length ? "" : "disabled"}>اعتماد ملف الأسعار</button>
        </form>
      </details>
      </section>
      ${wazariPricingSection()}
    </section>
  `);
}

function customerBalanceRow(item) {
  const limit = customerLimit(item);
  const remaining = customerRemainingLimit(item);
  const rowState = item.status === "over_limit" ? "negative" : item.status === "near_limit" ? "low" : "active";
  const key = customerKey(item);
  return `
    <div class="inventory-row inventory-row-${escapeHtml(rowState)}">
      <div class="customer-row-title">
        <button class="customer-name-btn" type="button" data-customer-details="${escapeHtml(key)}">${escapeHtml(item.name)}</button>
      </div>
      <span>الرصيد: ${escapeHtml(customerBalanceDisplay(item))} / الحد: ${escapeHtml(limit > 0 ? customerAmountText(item, limit) : "غير محدد")}</span>
      <span>المتبقي من الحد: ${escapeHtml(limit > 0 ? customerAmountText(item, remaining) : "غير محدد")} / الحالة: ${escapeHtml(customerStatusLabel(item.status))} / المصدر: ${escapeHtml(customerLimitSourceLabel(item.limitSource))}</span>
      <span>آخر دفعة: ${escapeHtml(customerLastPaymentAmount(item) > 0 ? customerAmountText(item, customerLastPaymentAmount(item)) : "غير متوفر")} / التاريخ: ${escapeHtml(customerLastPaymentDate(item) ? formatDate(customerLastPaymentDate(item)) : "غير متوفر")}</span>
      ${customerLastActivityRow(item)}
      <form class="customer-limit-editor" data-form="customer-limit" data-customer-key="${escapeHtml(key)}" data-customer-guid="${escapeHtml(normGuid(item.customerGuid))}" data-customer-name="${escapeHtml(item.name || "")}">
        <label>
          الحد الداخلي
          <input name="creditLimit" type="text" inputmode="decimal" dir="ltr" value="${escapeHtml(item.internalCreditLimit > 0 ? item.internalCreditLimit : "")}" placeholder="${escapeHtml(limit > 0 ? formatMoney(limit) : "0")}">
        </label>
        <label>
          ملاحظة
          <input name="notes" maxlength="500" value="${escapeHtml(item.creditLimitNotes || "")}" placeholder="اختياري">
        </label>
        <button class="button secondary mini-button" type="submit">حفظ</button>
      </form>
    </div>
  `;
}

// في لوحة التفاصيل يظهر التاريخ الكامل نصاً لا تلميحاً فقط — الهاتف لا يعرف التمرير.
function customerLastActivityMetrics(item) {
  const activity = customerLastActivity(item);
  const metric = (label, rows) => rows.map((r) => inventoryMetric(
    r.tagged ? `${label} (${r.tag})` : label,
    r.label,
    r.state === "ok" || r.state === "future" ? r.title : (r.state === "pending" ? "يظهر بعد أول مزامنة بالاستعلام الجديد" : "")
  )).join("");
  return metric("آخر فاتورة", activity.invoice) + metric("آخر دفعة (منذ)", activity.payment);
}

function customerLastActivityRow(item) {
  const activity = customerLastActivity(item);
  return `<div class="last-activity-row">
        <span class="last-activity-col"><small>🧾 آخر فاتورة</small>${customerLastActivityHtml(activity.invoice)}</span>
        <span class="last-activity-col"><small>💵 آخر دفعة</small>${customerLastActivityHtml(activity.payment)}</span>
      </div>`;
}

function customerPaymentRow(payment) {
  return `
    <div class="detail-row">
      <strong>${escapeHtml(formatMoney(payment?.amount || 0))}</strong>
      <span>${escapeHtml(payment?.date ? formatDate(payment.date) : "غير متوفر")}</span>
      <small>${escapeHtml(payment?.notes || "بلا ملاحظة")}</small>
    </div>
  `;
}

function customerMovementRow(movement) {
  return `
    <div class="detail-row">
      <strong>${escapeHtml(movementLabel(movement))}: ${escapeHtml(formatMoney(movementAmount(movement)))}</strong>
      <span>${escapeHtml(movement?.date ? formatDate(movement.date) : "غير متوفر")}</span>
      <small>${escapeHtml(movement?.notes || "بلا ملاحظة")}</small>
    </div>
  `;
}

// ====== تقارير PDF (محرّك مشترك) ======
const REPORT_STYLE = `<style>
.ozk-rpt{font-family:var(--ozk-font,Tahoma,Arial,sans-serif);line-height:var(--ozk-doc-line-height,normal);color:#221808;background:#fff;direction:rtl;padding:6px 10px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.ozk-rpt .rhead{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #b8892a;padding-bottom:8px;margin-bottom:12px}
.ozk-rpt .brand{font-weight:900;font-size:19px}.ozk-rpt .brand small{display:block;font-weight:400;font-size:10px;color:#6b5535}
.ozk-rpt .rtitle{flex:1;text-align:right;white-space:nowrap;padding-right:14px}.ozk-rpt .rtitle h2{margin:0;font-size:16px;color:#b8892a;white-space:nowrap}.ozk-rpt .rtitle span{font-size:10px;color:#6b5535;white-space:nowrap}
.ozk-rpt .balbox{background:#f6ead0;border:1px solid #b8892a;border-radius:8px;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.ozk-rpt .balbox .nm{font-weight:900;font-size:15px}.ozk-rpt .balbox .big{font-size:24px;font-weight:900;color:#c0271f}
.ozk-rpt .muted{color:#6b5535;font-size:10.5px}
.ozk-rpt .sec{font-weight:800;font-size:12.5px;margin:12px 0 4px}
.ozk-rpt table{width:100%;border-collapse:collapse;font-size:12px}
.ozk-rpt th{background:#ece6d4;padding:6px 8px;text-align:right;border:1px solid #c8b890;font-size:11px}
.ozk-rpt td{padding:5px 8px;border:1px solid #c8b890}
.ozk-rpt table{page-break-inside:auto}.ozk-rpt thead{display:table-header-group}.ozk-rpt tfoot{display:table-footer-group}.ozk-rpt tr{page-break-inside:avoid}.ozk-rpt .rhead,.ozk-rpt .balbox,.ozk-rpt .cards{page-break-inside:avoid}.ozk-rpt tr.closing td{background:#f6ead0;font-weight:800;border-top:2px solid #b8892a}
.ozk-rpt tr:nth-child(even) td{background:#faf6ec}
.ozk-rpt .deb{color:#c0271f;font-weight:700}.ozk-rpt .cred{color:#16794f;font-weight:700}
.ozk-rpt .cards{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px}
.ozk-rpt .rcard{background:#ece6d4;border:1px solid #c8b890;border-radius:8px;padding:10px 12px;text-align:center}
.ozk-rpt .rcard .v{font-size:21px;font-weight:900}.ozk-rpt .rcard .l{font-size:10.5px;color:#6b5535}
.ozk-rpt .rcard .v.gold{color:#b8892a}.ozk-rpt .rcard .v.red{color:#c0271f}.ozk-rpt .rcard .v.green{color:#16794f}
.ozk-rpt .rlogo{height:46px;width:auto}
.ozk-rpt tr.open td{background:#ece6d4;font-weight:800}
.ozk-rpt .rfoot{margin-top:16px;border-top:1.5px solid #b8892a;padding-top:7px;font-size:10px;color:#6b5535;display:flex;justify-content:space-between}
.ozk-rpt .stamp-wrap{margin-top:16px;display:flex;justify-content:flex-start;page-break-inside:avoid}
.ozk-rpt .seal{border:2.5px solid #16357a;outline:1.5px solid #16357a;outline-offset:3px;border-radius:12px;color:#16357a;padding:9px 20px;text-align:center;transform:rotate(-5deg);opacity:.9;line-height:1.45}
.ozk-rpt .seal .s-name{font-size:15px;font-weight:900}
.ozk-rpt .seal .s-sub{font-size:12px;font-weight:700}
.ozk-rpt .seal .s-logo{font-size:18px;font-weight:900;letter-spacing:1px;margin:2px 0}
.ozk-rpt .seal .s-info{font-size:10.5px;font-weight:700}
.ozk-rpt .seal .s-addr{font-size:11px;font-weight:700;border-top:1px solid #16357a;margin-top:4px;padding-top:3px}
</style>`;

// واجهة موحّدة لملفات PDF على الهاتف. إبقاء الملف داخل نافذة التطبيق بعد
// التوليد مهم: navigator.share يحتاج نقرة مستخدم جديدة بعد انتهاء html2canvas،
// وإلا يرفض iOS المشاركة لأن عملية الرسم غير المتزامنة أنهت صلاحية النقرة الأولى.
function presentPortablePdf(blob, filename, title) {
  const previous = document.querySelector("[data-portable-pdf]");
  if (previous && typeof previous.closePortablePdf === "function") previous.closePortablePdf();
  else if (previous) previous.remove();

  const url = URL.createObjectURL(blob);
  const file = typeof File === "function"
    ? new File([blob], filename, { type: "application/pdf" })
    : null;
  let canShareFile = false;
  try {
    canShareFile = Boolean(
      file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })
    );
  } catch {
    // بعض المتصفحات تعرّف canShare لكنها ترمي عند تمرير files؛ يبقى الفتح والتنزيل متاحين.
  }
  const dialog = document.createElement("div");
  dialog.setAttribute("data-portable-pdf", "");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", title || "ملف PDF جاهز");
  dialog.dir = "rtl";
  // `100dvh` + safe-area: على iOS يساوي `vh`/`inset:0` ارتفاع النافذة الكبير
  // (بلا شريط المتصفح)، فكان تذييل الأزرار (مشاركة/تنزيل/فتح) يقع تحت شريط
  // Safari خارج الشاشة، وزر الإغلاق يلامس النوتش — فيبدو العارض بلا مخرج.
  dialog.style.cssText = "position:fixed;inset:0;height:100vh;height:100dvh;z-index:100000;background:rgba(0,0,0,.82);display:grid;place-items:center;"
    + "padding:calc(env(safe-area-inset-top,0px) + 8px) calc(env(safe-area-inset-right,0px) + 8px)"
    + " calc(env(safe-area-inset-bottom,0px) + 8px) calc(env(safe-area-inset-left,0px) + 8px)";
  dialog.innerHTML = `
    <section style="width:min(760px,100%);height:100%;max-height:900px;background:#fff;color:#241f18;border-radius:14px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 18px 60px rgba(0,0,0,.45)">
      <header style="flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border-bottom:1px solid #ded6c8">
        <div><strong style="display:block">${escapeHtml(title || "ملف PDF جاهز")}</strong><small style="color:#6b6154">اختر مشاركة لحفظه في «الملفات» أو إرساله للزبون</small></div>
        <button type="button" data-pdf-close aria-label="إغلاق" style="border:0;background:#eee7dc;border-radius:999px;min-width:44px;width:44px;height:44px;font-size:22px">×</button>
      </header>
      <iframe src="${escapeHtml(url)}" title="معاينة ${escapeHtml(title || "PDF")}" style="flex:1 1 auto;min-height:0;width:100%;border:0;background:#eee"></iframe>
      <footer style="flex:0 0 auto;display:flex;flex-wrap:wrap;gap:8px;padding:12px 14px;border-top:1px solid #ded6c8">
        <button type="button" data-pdf-share class="button primary" ${canShareFile ? "" : "hidden"}>مشاركة / حفظ في الملفات</button>
        <a class="button secondary" href="${escapeHtml(url)}" download="${escapeHtml(filename)}">تنزيل PDF</a>
        <a class="button secondary" href="${escapeHtml(url)}" target="_blank" rel="noopener">فتح PDF</a>
      </footer>
    </section>`;

  let closed = false;
  dialog.closePortablePdf = () => {
    if (closed) return;
    closed = true;
    dialog.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  dialog.querySelector("[data-pdf-close]")?.addEventListener("click", dialog.closePortablePdf);
  // مخرج ثانٍ مضمون: Escape، ونقرة على الخلفية خارج البطاقة.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.closePortablePdf();
  });
  const onEscape = (event) => {
    if (event.key !== "Escape") return;
    document.removeEventListener("keydown", onEscape);
    dialog.closePortablePdf();
  };
  document.addEventListener("keydown", onEscape);
  dialog.querySelector("[data-pdf-share]")?.addEventListener("click", async () => {
    try {
      // الاستدعاء يبدأ داخل معالج النقرة نفسه كي تبقى user activation فعالة على iOS.
      // الملف وحده بلا title/text: iOS يشارك أي title/text مرافق للملفات عنصراً
      // مستقلاً، فيكتبه «حفظ في الملفات» ملف .txt ثانياً بجانب الـPDF. اسم الملف
      // يصل أصلاً عبر File.name، فلا يُفقد شيء بحذف العنوان.
      await navigator.share({ files: [file] });
    } catch (error) {
      if (error && error.name === "AbortError") return;
      setNotice("error", "تعذّرت المشاركة. استخدم «تنزيل PDF» أو «فتح PDF».");
      render();
    }
  });
  document.body.appendChild(dialog);
}

// html2canvas قد يحذف المسافة العادية الملاصقة لكلمة عربية (مثل «رقم 1»
// فتصير «رقم1»). نثبّت المسافة **الملاصقة لحرف عربي من الجانبين المعنيَّين
// فقط**، لا كل مسافة في العقدة.
//
// الاستبدال الأعمى السابق (`replace(/ /g, NBSP)` على أي عقدة فيها عربي) كان
// يجمّد المسافات الملاصقة للأقواس والشرطة وعلامة العملة أيضاً. وNBSP محرف
// محايد لا يُكسر، فكان يلصق «(100 كروز)» و«$ 250 / كرتونة» بجوارهما فيعامل
// خوارزمُ الاتجاه المقطعَ كتلةً واحدة ويقلب ترتيبه. الآن نحمي وصلَي
// «عربي↔عربي» و«رقم↔عربي» فقط، ونترك المسافة الملاصقة لأي رمز (قوس أو شرطة
// أو / أو $) مسافةً عادية كي يفصل الخوارزم الاتجاهات كما يجب.
function pinArabicSpacesForCanvas(source) {
  const textWalker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  let textNode = textWalker.nextNode();
  while (textNode) {
    const text = String(textNode.nodeValue || "");
    if (/[\u0600-\u06ff]/.test(text)) {
      textNode.nodeValue = text.replace(
        /([\u0600-\u06ff]) (?=[\u0600-\u06ff0-9\u0660-\u0669])|([0-9\u0660-\u0669]) (?=[\u0600-\u06ff])/g,
        (match, arabicBefore, digitBefore) => `${arabicBefore || digitBefore}\u00a0`
      );
    }
    textNode = textWalker.nextNode();
  }
}

// يبني Blob PDF فعلياً من القالب الظاهر. نمرّر عنصر المحتوى لا الحاوية
// الموضوعة خارج الشاشة كي لا يلتقط html2canvas لوحة بارتفاع صفر على الهاتف.
async function createPortablePdfBlob(bodyHtml, filename, options = {}) {
  if (!window.html2pdf) throw new Error("مكتبة PDF لم تتحمّل. حدّث الصفحة وجرّب مجدداً.");

  const container = document.createElement("div");
  const backgroundColor = options.backgroundColor || "#ffffff";
  // Safari/WebKit (كل متصفحات iOS فعلياً) لا يرسم foreignObject بشكل موثوق إذا كان
  // العنصر المصدر خارج حدود الشاشة (إحداثيات سالبة كبيرة مثل left:-10000px) — يُخرج
  // canvas فارغاً تماماً بلا أي خطأ (خرج PDF من عدة صفحات لكنها بيضاء بالكامل). لذا
  // نُبقي العنصر ضمن حدود الشاشة الفعلية (top:0;left:0) ونُخفيه بصرياً عبر z-index
  // سالب خلف محتوى الصفحة نفسه بدل إخراجه من نطاق الرؤية. هذا لا يؤثر على Chrome
  // (سطح المكتب أو أندرويد) الذي يرسم foreignObject بشكل صحيح بالحالتين.
  container.style.cssText = `position:fixed;left:0;top:0;width:${Number(options.width) || BULLETIN_PAGE_WIDTH_PX}px;background:${backgroundColor};z-index:-1;pointer-events:none`;
  container.innerHTML = bodyHtml;
  document.body.appendChild(container);
  // ملاحظة: تمرير عنصر واحد من داخل الحاوية يترك وسم <style> المجاور خارج
  // الشجرة المُسلسَلة، وسياق foreignObject لا يرى أي stylesheet خارجها — لذلك
  // لم تعد نشرة الأسعار تمرّ من هنا إطلاقاً (تُطبع أصلياً عبر printHtmlDocument).
  // هذا المسار يبقى لتقارير وفواتير الهاتف التي تحمل تنسيقها inline.
  const source = [...container.children].find((element) => element.tagName !== "STYLE") || container;

  pinArabicSpacesForCanvas(source);

  try {
    // html2canvas يصوّر النص: خط لم يجهز يُصوَّر بالاحتياطي القديم بصمت، فلا تصدير بدونه.
    if (typeof OZK_FONT !== "undefined") await OZK_FONT.assertReady();
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const worker = window.html2pdf().set({
      margin: options.margin || [8, 8, 8, 8],
      filename,
      image: options.image || { type: "jpeg", quality: 0.96 },
      html2canvas: {
        scale: Number(options.scale) || 1.25,
        useCORS: true,
        backgroundColor,
        allowTaint: Boolean(options.allowTaint),
        foreignObjectRendering: Boolean(options.foreignObjectRendering),
        scrollX: 0,
        scrollY: 0
      },
      jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      pagebreak: options.pagebreak || {
        mode: ["css", "legacy"],
        avoid: ["tr", ".rhead", ".balbox", ".cards", ".rfoot", ".stamp-wrap"]
      }
    }).from(source);

    // نطبّق القص بعد أن يضيف html2pdf حشوات فواصل الصفحات داخل نسخته المستنسخة؛
    // القياس قبل هذه المرحلة لا يرى انتقال التذييل وحده إلى صفحة رابعة.
    await worker.toContainer();
    const renderContainer = worker.prop && worker.prop.container;
    const renderSource = renderContainer?.querySelector(".ozk-rpt, .ozk-inv") || renderContainer?.firstElementChild || renderContainer;
    if (renderSource) trimTrailingPortablePdfDecorations(renderSource, options.margin || [8, 8, 8, 8]);
    const spacerRanges = portablePdfSpacerRanges(renderContainer);
    const renderWidth = renderContainer ? renderContainer.getBoundingClientRect().width : 0;
    await worker.toCanvas();
    const canvas = (worker.prop && worker.prop.canvas) || worker.canvas;
    // معدّل الحبر على كامل الـcanvas يُخفي صفحة واحدة فارغة إن كانت بقية الصفحات
    // ممتلئة (متوسط عام لا يهبط تحت الحد). لذا نفحص شرائح أفقية منفصلة أيضاً — أي
    // شريحة فارغة تماماً (مثل صفحة كاملة سقطت بسبب علّة رسم WebKit) تُفشل التصدير
    // بدل تسليم PDF يبدو ناجحاً لكنه أبيض جزئياً.
    const bandCount = 8;
    const bandHeight = canvas ? canvas.height / bandCount : 0;
    const bandRatios = canvas
      ? Array.from({ length: bandCount }, (_, i) => canvasInkRatio(canvas, i * bandHeight, (i + 1) * bandHeight))
      : [];
    // البياض الذي يصنعه html2pdf عمداً لدفع كتلة كاملة إلى الورقة التالية (ختام الفاتورة
    // مثلاً) ليس صفحة سقطت؛ الشريحة التي يغطيه أغلبها لا تُحسب فارغة.
    const canvasPerCssPx = canvas && renderWidth > 0 ? canvas.width / renderWidth : 0;
    const bandIsSpacer = (i) => {
      const top = i * bandHeight;
      const bottom = top + bandHeight;
      const covered = spacerRanges.reduce((sum, [from, to]) =>
        sum + Math.max(0, Math.min(bottom, to * canvasPerCssPx) - Math.max(top, from * canvasPerCssPx)), 0);
      return covered >= bandHeight * 0.5;
    };
    if (!canvas || canvasInkRatio(canvas) <= 0.001 || bandRatios.some((ratio, i) => ratio <= 0.0005 && !bandIsSpacer(i))) {
      throw new Error("خرجت صفحة PDF فارغة. أغلق التطبيق وافتحه ثم جرّب مجدداً.");
    }
    await worker.toPdf();
    const pdf = worker.prop && worker.prop.pdf;
    if (pdf && options.watermark) await stampPortablePdfWatermark(pdf, options.watermark);
    const blob = pdf ? pdf.output("blob") : await worker.outputPdf("blob");
    if (!blob || blob.type !== "application/pdf" || blob.size < 4 * 1024) {
      throw new Error(`خرج ملف PDF غير صالح (${Math.round((blob?.size || 0) / 1024)} ك.ب).`);
    }
    return blob;
  } finally {
    container.remove();
  }
}

// العلامة المائية الذهبية لفاتورة الجملة على PDF الهاتف: html2pdf يصوّر الفاتورة صورةً واحدة
// ثم يقطّعها أوراقاً، فلا عنصر في الصفحة يتكرر على كل ورقة. نرسم الشعار المائي (شفافيته مدمجة
// في ملف PNG) في وسط كل ورقة بعد التقطيع: لا يمسّ التخطيط ولا عدد الأوراق. تعذّر تحميله لا
// يُفشل التصدير — الفاتورة بلا علامة أفضل من لا فاتورة.
async function stampPortablePdfWatermark(pdf, src) {
  try {
    const img = new Image();
    img.src = src;
    if (img.decode) await img.decode(); else await new Promise((ok, fail) => { img.onload = ok; img.onerror = fail; });
    if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) return;
    const pageW = 210, pageH = 297, width = 118;
    const height = width * img.naturalHeight / img.naturalWidth;
    const pages = pdf.internal.getNumberOfPages();
    for (let page = 1; page <= pages; page += 1) {
      pdf.setPage(page);
      pdf.addImage(img, "PNG", (pageW - width) / 2, (pageH - height) / 2, width, height, "ozk-watermark", "FAST");
    }
  } catch (error) {
    console.warn("تعذّرت العلامة المائية على PDF الهاتف", error);
  }
}

// فواصل «لا تقسم هذه الكتلة» التي يُدرجها html2pdf نفسه في نسخته: div فارغ بلا صنف،
// نمطه display:block وارتفاع بالبكسل لا غير. مداها بإحداثيات الحاوية، بالبكسل.
function portablePdfSpacerRanges(container) {
  if (!container) return [];
  const origin = container.getBoundingClientRect().top;
  return [...container.querySelectorAll("div")]
    .filter((el) => !el.firstChild && el.attributes.length === 1 && el.style.length === 2
      && el.style.display === "block" && /px$/.test(el.style.height))
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return [rect.top - origin, rect.bottom - origin];
    })
    .filter(([top, bottom]) => bottom > top);
}

// إذا بدأ التذييل الزخرفي وحده في صفحة جديدة نخفيه من نسخة الهاتف؛ إبقاؤه كان يصنع
// صفحة A4 بيضاء تقريباً لا تحمل أي فاتورة أو حركة أو قيمة مفيدة.
function trimTrailingPortablePdfDecorations(source, margin) {
  const values = Array.isArray(margin) ? margin.map(Number) : [Number(margin) || 0];
  const top = values[0] || 0;
  const right = values.length > 1 ? values[1] || 0 : top;
  const bottom = values.length > 2 ? values[2] || 0 : top;
  const left = values.length > 3 ? values[3] || 0 : right;
  const sourceRect = source.getBoundingClientRect();
  const innerWidthMm = 210 - left - right;
  const innerHeightMm = 297 - top - bottom;
  if (!(sourceRect.width > 0 && innerWidthMm > 0 && innerHeightMm > 0)) return;
  const pageHeight = sourceRect.width * innerHeightMm / innerWidthMm;
  const contentNodes = [...source.querySelectorAll("tr,.rhead,.balbox,.cards,.stamp-wrap")];

  [...source.querySelectorAll(".rfoot")].reverse().forEach((footer) => {
    const footerRect = footer.getBoundingClientRect();
    const footerTop = footerRect.top - sourceRect.top;
    const pageStart = Math.floor((footerTop + 1) / pageHeight) * pageHeight;
    const startsNearPageTop = footerTop - pageStart < pageHeight * 0.14;
    const hasUsefulContentOnPage = contentNodes.some((node) => {
      const rect = node.getBoundingClientRect();
      const nodeTop = rect.top - sourceRect.top;
      const nodeBottom = rect.bottom - sourceRect.top;
      return nodeBottom > pageStart + 2 && nodeTop < footerTop - 2;
    });
    if (startsNearPageTop && !hasUsefulContentOnPage) {
      footer.style.display = "none";
      source.style.height = `${Math.max(1, Math.floor(pageStart - 1))}px`;
      source.style.overflow = "hidden";
    }
  });
}

// الطباعة تتم داخل الصفحة نفسها عبر iframe مخفي، لا عبر window.open.
// السبب: التطبيق مثبَّت كـPWA (display: standalone في manifest.webmanifest)،
// وفي هذا الوضع تفتح window.open على iOS نافذةً بلا شريط متصفح — بلا زر رجوع
// ولا طباعة ولا مشاركة — فتظهر للمستخدم «شاشة جامدة» لا مخرج منها. أما الـiframe
// فيفتح ورقة الطباعة الأصلية للنظام (وفيها «حفظ بصيغة PDF» وزر إلغاء)، ويعمل
// على iOS وأندرويد وويندوز معاً بلا حاجة للسماح بالنوافذ المنبثقة.
function printHtmlDocument(html, options = {}) {
  // مستند الإطار مستقل لا يرث @font-face من الصفحة: الخط الرسمي يُحقن فيه
  // بعناوين مطلقة، فيصل إلى ورقة الطباعة وإلى نسخة iCloud معاً. يُحقن فقط في
  // مستند يقرأ --ozk-font: فاتورة الكاشير 80mm لا تقرؤه، فتُطبع وتُؤرشف بايتاً بايتاً
  // كما كانت (مجمَّدة بقرار المالك).
  if (typeof OZK_FONT !== "undefined" && String(html).includes("--ozk-font")) html = OZK_FONT.withFaces(html);
  // نسخة iCloud تُطلق قبل فتح ورقة الطباعة كي لا ينتظرها المستخدم إطلاقاً،
  // ولا يؤثر نجاحها أو فشلها على الطباعة نفسها بأي شكل.
  if (options.archive && options.archive.docType) {
    archiveToICloud(options.archive.docType, html, options.archive.meta);
  }
  // تنظيف كامل لا حذف مجرّد: يُحرِّر حجز عنوان الطباعة السابق قبل أن نأخذ
  // الحجز الجديد، فيُلتقط العنوان الأصلي للتبويب لا عنوان مستند سابق.
  removePrintFrame();

  const frame = document.createElement("iframe");
  frame.setAttribute("data-print-frame", "");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("title", options.title || "طباعة");
  // خارج الشاشة لا display:none — Safari لا يطبع الإطارات المخفية بـdisplay.
  // القياس بمقاس A4 عند 96dpi كي يخرج تنسيق الصفحة مطابقاً للمعاينة.
  frame.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${BULLETIN_PAGE_WIDTH_PX}px;height:${BULLETIN_PAGE_HEIGHT_PX}px;opacity:0;border:0;pointer-events:none;`;

  // العنوان يُرفع **قبل** إدراج الإطار: كروم يلتقط اسم الملف المقترح لحظة فتح
  // ورقة المعاينة، فرفعه بعدها سباق خاسر. ويُعاد في cleanup — أي عند afterprint
  // أو عند السقف الاحتياطي أو عند الحجب.
  const releasePrintTitle = holdPrintDocumentTitle(options.title);

  let finished = false;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    releasePrintTitle();
    setTimeout(() => frame.remove(), 1000);
  };
  // يُتاح لكل مسار يزيل الإطار (إغلاق المعاينة، زر الرجوع، طباعة تالية).
  frame.ozkPrintCleanup = cleanup;

  frame.addEventListener("load", () => {
    const win = frame.contentWindow;
    if (!win) {
      // إطار بلا نافذة = المتصفح منع المستند. صامتاً كان يبدو كأن الزر لا يعمل.
      cleanup();
      if (typeof options.onError === "function") options.onError();
      return;
    }
    try {
      win.addEventListener("afterprint", cleanup, { once: true });
    } catch {
      // بعض المتصفحات تمنع الاستماع داخل الإطار — تكفي المهلة الاحتياطية أدناه.
    }
    // **لا تُطبع قبل أن تجهز الخطوط.** مهلة 250ms العمياء كانت سباقاً: النشرة
    // تُرقَّم بارتفاعات قِيست في مستند التطبيق (حيث الخط جاهز)، ثم تُرسم هنا في
    // مستند جديد قد يبدأ بخط احتياطي. اختلاف مقاييس الخط بين المستندين يغيّر لفّ
    // الأسماء فيطول العمود، وتجاوز كتلة الأعمدة الأولى لورقتها — ولو ببضعة
    // بكسلات — يجعل كروم ينقلها **كاملةً** إلى الورقة التالية فتخرج الورقة الأولى
    // بالرأس وحده. `document.fonts.ready` يجعل المطبوع هو المقيس نفسه.
    // المهلة تبقى سقفاً احتياطياً: خط لا يصل أبداً يجب ألا يمنع الطباعة إطلاقاً.
    const printWhenReady = () => {
      try {
        win.focus();
        win.print();
      } catch {
        cleanup();
        if (typeof options.onError === "function") options.onError();
        return;
      }
      // احتياط: إن لم يصل afterprint (شائع على iOS) نحذف الإطار بعد مهلة.
      setTimeout(cleanup, 60000);
    };

    // أول المُطلقَين يفوز، ولا يُطلق أيٌّ منهما مرتين: جهوزية الخطوط إن وصلت،
    // وإلا السقف الاحتياطي. الـ250ms الأصلية تبقى حدّاً أدنى كي يكتمل الرسم.
    let printed = false;
    const printOnce = () => {
      if (printed) return;
      printed = true;
      printWhenReady();
    };
    const MIN_SETTLE_MS = 250;
    const FONT_WAIT_CEILING_MS = 3000;
    setTimeout(() => {
      const fonts = win.document && win.document.fonts;
      if (!fonts || typeof fonts.ready?.then !== "function") {
        printOnce();
        return;
      }
      fonts.ready.then(printOnce, printOnce);
    }, MIN_SETTLE_MS);
    setTimeout(printOnce, FONT_WAIT_CEILING_MS);
  }, { once: true });

  // **srcdoc قبل الإدراج.** إطارٌ يُدرَج فارغاً ثم يُملأ يُطلق `load` **مرّتين**:
  // مرة لمستند `about:blank` الأولي ومرة للمستند الحقيقي (قِيس على كروميوم
  // وWebKit معاً، 2026-09-06). والمعالج المسجَّل بـ`{ once: true }` كان يلتقط
  // الأولى، فينتج عن ذلك عطلان صامتان: `afterprint` يُسجَّل على نافذة تُستبدل
  // بعدها فلا يصل التنظيف أبداً (يبقى الإطار — وعنوانُ الطباعة — معلّقَين حتى
  // السقف الاحتياطي)، وتُنتظر جهوزيةُ خطوط مستندٍ فارغ بدل خطوط المستند
  // المطبوع فيسقط الغرضُ كلّه من انتظار `document.fonts.ready`.
  // بالترتيب الصحيح يُطلَق `load` مرة واحدة، على المستند المطبوع نفسه.
  frame.srcdoc = withDocumentTitle(html, options.title);
  document.body.appendChild(frame);
}

// أرشفة صامتة إلى iCloud Drive عبر الجسر المحلي على الماك (src/icloud-archive.js).
//
// قاعدة حاكمة: الأرشفة ميزة مساعدة منفصلة تماماً عن العملية التجارية. لا تُعيد
// وعداً ينتظره أحد، ولا ترمي، ولا تُغيّر نتيجة التصدير أو الطباعة أو البيع.
// إن كان الجسر مطفأ أو الجهاز ليس ماك، يتابع الموقع تنزيله المعتاد بلا أي فرق.
// نتخطّى الهاتف صراحةً: لا جسر هناك، فلا داعي لطلب شبكي ولا لتنبيه محيّر.
// `content` إما نص HTML (يحوّله الجسر بـChromium فيخرج عربي متجه) أو Blob PDF
// جاهز — نفضّل الـBlob حين يكون موجوداً أصلاً كي تكون النسخة المؤرشفة مطابقة
// حرفياً للملف الذي نزّله المالك أو أرسله للزبون.
function archiveToICloud(docType, content, meta) {
  try {
    if (!docType || !content) return;
    if (isHandheldDevice()) return;
    if (!window.ozkArchive || typeof window.ozkArchive.archive !== "function") return;
    const payload = { docType, meta: meta || {} };
    if (typeof Blob !== "undefined" && content instanceof Blob) payload.pdfBlob = content;
    else payload.html = String(content);
    void window.ozkArchive.archive(payload);
  } catch {
    // لا شيء: فشل الأرشفة لا يجوز أن يظهر كخطأ في مسار الفاتورة.
  }
}

// ===== اسم الملف المقترح عند «حفظ بصيغة PDF» =====
//
// كروم يشتقّ اسم الملف المقترح من **عنوان المستند المطبوع** (`<title>`) لا من
// أي شيء آخر. كانت العناوين تحمل الرقم وحده («فاتورة مبيعات 562») فيخرج الملف
// بلا اسم الزبون. نبني العنوان الآن من **نفس** كائن البيانات الذي تُبنى منه
// الأرشفة، فيستحيل أن يفترق اسم ملف كروم عن اسم النسخة في iCloud.

const DOC_TYPE_LABELS = {
  invoice: "فاتورة",
  return_invoice: "فاتورة مرتجع",
  receipt: "سند قبض",
  // «سند صرف» لا «سند دفع»: هو النص المطبوع على المستند نفسه
  // (`voucherPdfMarkup`) وعلى زرّه وتنبيهه، فاختلاف اسم الملف عنه كان يجعل
  // المالك يبحث في الأرشيف عن اسم لا يراه على الورقة.
  payment: "سند صرف",
  account_statement: "كشف حساب",
  stock_report: "تقرير المخزون",
  receivables_report: "تقرير الذمم",
  price_list: "نشرة أسعار",
  purchase_invoice: "فاتورة مشتريات",
  other_report: "تقرير"
};

// ينقّي جزءاً من اسم الملف: يحذف ما تمنعه أنظمة الملفات ومحارف التحكّم
// والاتجاه غير المرئية، ويُبقي الحروف العربية والفراغات العادية كما هي.
//
// **يطابق `sanitizePart` في `tools/mac-archive-bridge/lib/naming.mjs` قاعدةً
// بقاعدة، وحدّاً بحدّ.** كانت النسختان تفترقان في ثلاثة مواضع صامتة، وكلٌّ منها
// يُخرج للمالك اسمين مختلفين لنفس المستند (المنزَّل والمؤرشف):
//   • التطويل U+0640: «محـــمد» في التنزيل و«محمد» في الأرشيف.
//   • التشكيل: «مُحَمَّد» في التنزيل و«محمد» في الأرشيف.
//   • الحدّ: 80 هنا مقابل 60 للطرف و40 للرقم هناك — فاسم طويل يُقصّ مرّتين
//     بطولين مختلفين.
// لذلك صار `max` وسيطاً صريحاً يمرّره كل حقل بحدّه، والحذف يسبق NFC كما هناك.
// أي انحراف مستقبلي يُفشل حارس التطابق في `scripts/check-document-filenames.mjs`
// الذي يقارن ناتج التنفيذين على مدخلات عربية حقيقية ومتطرّفة.
const DOC_TITLE_INVISIBLE = /[\u200B-\u200F\u061C\u2066-\u2069\u202A-\u202E\uFEFF\u0640]/g;
const DOC_TITLE_DIACRITICS = /[\u064B-\u0652\u0656-\u065F\u0670\u06D6-\u06ED]/g;

function sanitizeDocumentTitle(value, max = 80) {
  let text = String(value == null ? "" : value)
    .replace(DOC_TITLE_INVISIBLE, "")
    .replace(DOC_TITLE_DIACRITICS, "")
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[/\\:]/g, " ")
    .replace(/[<>"|?*]/g, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+/, "")
    .replace(/[.\s]+$/, "");
  if (text.length > max) text = text.slice(0, max).trim();
  return text;
}

// التاريخ في اسم الملف = YYYY-MM-DD، **نفس** صيغة اسم النسخة المؤرشفة في
// iCloud. كانت الصيغتان مختلفتين عمداً (DD-MM-YYYY للملف)، فكان الملف المنزَّل
// ونسخته في الأرشيف يبدوان مستندين مختلفين لنفس اليوم ولا يُفرزان معاً. صيغة
// واحدة تُبقيهما متطابقين وتُرتّب الملفات زمنياً عند الفرز بالاسم.
function fileDateLabel(isoDate) {
  const value = String(isoDate || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

// أنواع لا يدخل رقمها اسم الملف. رقم السند يُولَّد **محلياً وعشوائياً**
// (`docNumber` → «R-20260906-4821»)، فهو لا يعرّف شيئاً للمالك ولا للزبون
// ووجوده في الاسم يطمس ما يميّز السند فعلاً: الطرف والتاريخ. يبقى في `meta`
// كما هو لأن جسر الأرشفة يشترطه لتمييز سندين لنفس الطرف في اليوم نفسه.
const NUMBERLESS_FILE_DOC_TYPES = new Set(["receipt", "payment"]);

/**
 * اسم المستند = اسم الملف الذي يقترحه المتصفح **وعنوان النسخة المؤرشفة**.
 * يُبنى من نفس `meta` التي تذهب إلى الأرشفة — لا لقطة أخرى ولا قيمة افتراضية.
 * هذه هي القاعدة المركزية الوحيدة: أي مسار تصدير يشتقّ اسمه من هنا، ولا يُبنى
 * اسم ملف بالتركيب اليدوي في أي موضع آخر.
 */
function archiveDocumentTitle(docType, meta) {
  const info = meta || {};
  // النشرة لها اصطلاحها الخاص (شرطات بلا فراغات + رمز العملة) المعتمد منذ
  // PR #121 والذي يعرفه الزبائن على ملفاتهم. لا يُوحَّد قسراً مع بقية
  // المستندات، لكنه يُبنى من هنا وحده فلا تنشأ قاعدة تسمية ثانية.
  if (docType === "price_list") {
    const currency = sanitizeDocumentTitle(info.currency, 8).toUpperCase();
    return ["نشرة-الأسعار", currency, fileDateLabel(info.date)].filter(Boolean).join("-");
  }
  const label = docType === "other_report"
    ? (sanitizeDocumentTitle(info.title, 80) || DOC_TYPE_LABELS.other_report)
    : (DOC_TYPE_LABELS[docType] || "مستند");
  const party = sanitizeDocumentTitle(info.party, 60);
  const number = NUMBERLESS_FILE_DOC_TYPES.has(docType) ? "" : sanitizeDocumentTitle(info.number, 40);
  const date = fileDateLabel(info.date);
  let title = label;
  if (party) title += ` - ${party}`;
  if (number) title += ` - رقم ${number}`;
  if (date) title += ` - ${date}`;
  return title;
}

/** اسم الملف الكامل لأي مستند — نقطة واحدة تضيف الامتداد. */
function documentFileName(docType, meta) {
  return `${archiveDocumentTitle(docType, meta)}.pdf`;
}

// ===== أين يقرأ المتصفح اسم الملف المقترح فعلاً =====
//
// قياس فعلي (Chromium عبر Playwright، 2026-09-06): مستند مطبوع داخل iframe
// عنوانه «فاتورة - حسن عباس - رقم 562 - 2026-09-06» أخرج PDF حقلُ /Title فيه
// «OZK TOBACCO | خدمة العملاء» — أي **عنوان المستند الأعلى**، لا عنوان الإطار.
// وبضبط `document.title` للمستند الأعلى وحده تغيّر /Title إلى الاسم المطلوب.
// السبب في كروميوم: اسم «حفظ بصيغة PDF» يأتي من
// `PrintViewManagerBase::RenderSourceName()` أي `WebContents::GetTitle()` —
// عنوان التبويب. وسفاري لا يملك مصدراً آخر أصلاً. لذلك كان إصلاح 4a4af7f
// (فرض العنوان داخل الإطار عبر `withDocumentTitle`) صحيحاً في نيّته ولا يصل
// إلى المستخدم: العنوان يُكتب في مستند لا يقرأ المتصفح عنوانه.
//
// نرفع العنوان إلى المستند الأعلى طوال ورقة الطباعة ثم نعيده. حلٌّ واحد لكل
// المتصفحات — لا فرع خاص بمتصفح — و`withDocumentTitle` يبقى لأنه لا يضرّ
// ويُبقي المستند المطبوع معنوناً بنفسه.
let printTitleHold = null;

function holdPrintDocumentTitle(title) {
  if (typeof document === "undefined") return () => {};
  const next = String(title || "").trim();
  if (!next) return () => {};
  // العنوان الأصلي يُلتقط **مرة واحدة** عبر سلسلة الطباعات المتتابعة. طباعة
  // تبدأ قبل انتهاء سابقتها (المستخدم يصدّر مستنداً ثم آخر) كانت — لو التقطناه
  // من جديد — تحفظ اسم المستند السابق على أنه «الأصلي» فيعلق في التبويب أبداً.
  const original = printTitleHold ? printTitleHold.original : document.title;
  // ورمز ملكية: `printHtmlDocument` يحذف إطار الطباعة السابق بلا تشغيل تنظيفه،
  // فتنظيفُه المتأخّر (السقف الاحتياطي) يجب ألا يسحب عنوان طباعةٍ أحدث منه.
  const hold = { original };
  printTitleHold = hold;
  document.title = next;
  return () => {
    if (printTitleHold !== hold) return;
    document.title = original;
    printTitleHold = null;
  };
}

// يفرض العنوان داخل المستند المطبوع نفسه أيضاً.
function withDocumentTitle(html, title) {
  const safe = escapeHtml(String(title || "").trim());
  if (!safe) return html;
  const source = String(html);
  if (/<title>[\s\S]*?<\/title>/i.test(source)) {
    return source.replace(/<title>[\s\S]*?<\/title>/i, `<title>${safe}</title>`);
  }
  if (/<head[^>]*>/i.test(source)) {
    return source.replace(/<head[^>]*>/i, (open) => `${open}<title>${safe}</title>`);
  }
  return source;
}

// منطقة الطباعة في وثيقة exportReportPdf: A4 بهامش @page 10mm = 190×277mm.
const INVOICE_PRINT_AREA_PX = Object.freeze({ width: 190 * 96 / 25.4, height: 277 * 96 / 25.4 });
const INVOICE_FIT_MIN_ZOOM = 0.9;

// فاتورة تزيد عن ورقة A4 ببضعة بكسلات (الفاتورة 1109: 14 صنفاً، 1050px من 1047px) كانت
// تُخرج ورقتين: كتلة الختام (الأرصدة والختم والتذييل) لا تنشطر، فتنتقل كلها إلى الورقة
// الثانية وتترك فراغاً كبيراً تحت جدول الأصناف. نقيس الفاتورة بعرض منطقة الطباعة نفسها،
// فإن زادت عن الورقة بما يكفيه تصغير لا يقل عن 90% أعدنا المقياس الذي يجعلها ورقة واحدة،
// وإلا null فتُطبع على عدة أوراق كالمعتاد. قالب الفاتورة وحده (.ozk-inv)؛ التقارير لا تُمسّ.
function invoicePrintFitZoom(bodyHtml) {
  if (typeof document === "undefined" || !String(bodyHtml).includes('class="ozk-inv"')) return null;
  const probe = document.createElement("div");
  probe.style.cssText = `position:absolute;left:-10000px;top:0;width:${INVOICE_PRINT_AREA_PX.width}px;visibility:hidden;pointer-events:none`;
  probe.innerHTML = bodyHtml;
  document.body.appendChild(probe);
  try {
    const invoice = probe.querySelector(".ozk-inv");
    if (!invoice) return null;
    // الحشوة تبقى: نمط القالب يأتي بعد `@media print{.ozk-inv{padding:0}}` في رأس
    // الوثيقة فيغلبه، أي أن الفاتورة تُطبع بحشوتها (القياس بلاها نقص 12px فخرجت ورقتان).
    const limit = INVOICE_PRINT_AREA_PX.height - 4;
    const natural = invoice.getBoundingClientRect().height;
    if (!(natural > limit)) return null;
    for (let zoom = Math.floor((limit / natural) * 100) / 100; zoom >= INVOICE_FIT_MIN_ZOOM; zoom = Math.round((zoom - 0.01) * 100) / 100) {
      invoice.style.zoom = String(zoom);
      if (invoice.getBoundingClientRect().height <= limit) return zoom;
    }
    return null;
  } finally {
    probe.remove();
  }
}

// نستعمل طباعة المتصفح الأصلية (حفظ بصيغة PDF) بدل html2canvas —
// المحرّك القديم صار يطلّع صفحات بيضا بعد تحديثات كروم. الطباعة الأصلية
// ترسم التقرير مثل الشاشة تماماً (عربي وألوان مظبوطة) ومستحيل تطلع فاضية.
//
// `archive` = { docType, meta }: منه **وحده** يُشتقّ اسم الملف على المسارين
// (تنزيل/مشاركة الهاتف، وعنوان ورقة الطباعة على سطح المكتب) واسم النسخة في
// iCloud — فيستحيل أن يفترق الاسمان. كان المستدعي يمرّر اسم ملف مبنيّاً يدوياً
// («سند-قبض-حسن_عباس-2026-09-06.pdf») يُستعمل على الهاتف فقط، فخرج للمالك اسم
// بشرطات سفلية وبتاريخ اليوم بدل تاريخ المستند، ومختلف عن نسخة الأرشيف.
async function exportReportPdf(bodyHtml, archive) {
  const docType = archive && archive.docType;
  const title = docType ? archiveDocumentTitle(docType, archive.meta) : "تقرير";
  const filename = `${title}.pdf`;
  // نسخة iCloud مستند مستقل كإطار الطباعة: تحمل @font-face الخط الرسمي معها.
  if (docType) archiveToICloud(docType, typeof OZK_FONT !== "undefined" ? OZK_FONT.withFaces(bodyHtml) : bodyHtml, archive.meta);
  if (isHandheldDevice()) {
    try {
      const watermark = String(bodyHtml).includes('class="ozk-inv"') && typeof OZK_INVOICE !== "undefined" ? OZK_INVOICE.WATERMARK_SRC : "";
      const blob = await createPortablePdfBlob(bodyHtml, filename, { width: BULLETIN_PAGE_WIDTH_PX, watermark });
      presentPortablePdf(blob, filename, title);
      return true;
    } catch (error) {
      setNotice("error", "تعذّر إنشاء ملف PDF: " + safeErrorMessage(error));
      render();
      return false;
    }
  }
  if (typeof OZK_FONT !== "undefined" && String(bodyHtml).includes('class="ozk-inv"')) await OZK_FONT.ready();
  const fitZoom = invoicePrintFitZoom(bodyHtml);
  const doc =
    '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<base href="' + window.location.href + '">' +
    '<title>' + title + '</title>' +
    '<style>@page{size:A4 portrait;margin:10mm}' +
    'html,body{margin:0;padding:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
    'img{max-width:100%}table{page-break-inside:auto}tr{page-break-inside:avoid}thead{display:table-header-group}tfoot{display:table-footer-group}' +
    '@media print{.ozk-rpt,.ozk-inv{padding:0}}</style>' +
    '</head><body>' + bodyHtml +
    (fitZoom ? '<style>@media print{.ozk-inv{zoom:' + fitZoom + '}}</style>' : '') +
    '</body></html>';
  printHtmlDocument(doc, {
    title,
    onError: () => {
      setNotice("error", "تعذّر فتح نافذة الطباعة. أغلق التطبيق وافتحه ثم جرّب مجدداً.");
      render();
    }
  });
  setNotice("success", "اختر «حفظ بصيغة PDF» من نافذة الطباعة.");
  render();
  return true;
}

// يجلب حركات الزبون الكاملة (من تقرير ameen_customer_movements): بالمعرّف أولاً
// ثم بتطابق الاسم حرفياً. المطابقة تبقى **قطعية** في الحالتين — لا مطابقة ذكية
// هنا: هذا مصدر كشف الحساب الرسمي، ونسبة دفتر زبون لزبون آخر خطأ محاسبي لا
// يجوز أن ينتج عن تقارب أسماء.
function customerFullMovements(item) {
  const report = state.customerMovementsReport;
  const items = Array.isArray(report?.items) ? report.items : [];
  const guid = normGuid(item?.customerGuid);
  if (guid) {
    const byGuid = items.find((x) => normGuid(x?.customerGuid) === guid);
    if (byGuid) return byGuid;
  }
  const name = String(item?.name || "").trim();
  if (!name) return null;
  return items.find((x) => String(x.name || "").trim() === name) || null;
}

// قيد دفتر الأمين المرتبط بفاتورة محددة عبر معرّفها (BiGUID) — مطابقة قطعية بلا تخمين
// بالتاريخ/المبلغ، فتصحّ حتى مع الحسومات وتعدد فواتير اليوم الواحد. null إن لم تصل
// بيانات المزامنة المحدّثة بعد (فيرجع المستدعي للعرض الآمن: الرصيد الحالي فقط).
function movementForBill(custName, billGuid) {
  // المعرّف الصفري ليس معرّفاً: البحث به كان يعيد أول قيد للزبون أياً كان، لأن
  // كل القيود تحمل الصفري في بيانات الإنتاج اليوم.
  const g = normGuid(billGuid);
  if (!g) return null;
  const report = state.customerMovementsReport;
  const items = report && Array.isArray(report.items) ? report.items : [];
  const match = smartNameMatch(items, (it) => it.name, custName);
  const movements = match && Array.isArray(match.movements) ? match.movements : [];
  return movements.find((m) =>
    String(m?.billGuid || "").trim().toLowerCase() === g
    && m.balance !== undefined && m.balance !== null
  ) || null;
}

// ربط فاتورة البيع بقيدها في دفتر الزبون — الشرط الذي يمنع طبع أرصدة قيد على فاتورة أخرى.
//
// العطل الذي يمنعه (فاتورة 1091، أبو جاد فطوم، 2026-10-24): قيود المبيعات تصل كلها
// بـbillGuid فارغ، فكان زر «فاتورة PDF» يسقط إلى «أول فاتورة بنفس التاريخ» حين تتأخر
// تفاصيل الفاتورة الأحدث. قيد الفاتورة 1095 (451) طُبع بأصناف 1091 (806.60)، وطُبع
// الفرق «تسوية على الحساب 355.20» — رقم لا وجود له في الأمين.
//
// القاعدة: لا ربط بالتاريخ وحده ولا بالمبلغ وحده ولا بترتيب النتائج. الربط إمّا
// بمعرّف الفاتورة، أو بتطابق **واحد لواحد**: فاتورة واحدة وقيد مدين واحد للزبون
// نفسه، بنفس اليوم ونفس المبلغ بالسنت. وفي الحالتين يجب أن يساوي مبلغ القيد قيمة
// الفاتورة — فاتورة عُدّلت ولم يلحقها أحد التقريرين لا تُربط بقيدها القديم.
const SALE_BINDING_TOLERANCE = 0.005;

function saleAmountsEqual(a, b) {
  return Math.abs(Number(a || 0) - Number(b || 0)) <= SALE_BINDING_TOLERANCE;
}

// كل سطر مدين للزبون بنفس اليوم والمبلغ — أياً كان نوعه، كي يُعدّ أي تشابه التباساً.
function saleLedgerCandidates(movements, date, amount) {
  const d = String(date || "").slice(0, 10);
  return (Array.isArray(movements) ? movements : []).filter((m) =>
    Number(m?.debit || 0) > 0 && !movementReturnLink(m)
    && String(m?.date || "").slice(0, 10) === d && saleAmountsEqual(m.debit, amount));
}

function saleInvoiceCandidates(invoices, date, amount) {
  const d = String(date || "").slice(0, 10);
  return (Array.isArray(invoices) ? invoices : []).filter((x) =>
    x && !x.isReturn && String(x.date || "").slice(0, 10) === d && saleAmountsEqual(x.total, amount));
}

// يعيد { invoice, movement } عند ربط قاطع، أو { reason } يشرح لماذا تعذّر:
//   "missing-invoice"  لا تفاصيل فاتورة تطابق القيد (لم تُزامَن بعد غالباً)
//   "missing-movement" لا قيد في الدفتر يطابق الفاتورة
//   "ambiguous"        أكثر من فاتورة أو أكثر من قيد بنفس اليوم والمبلغ
//   "amount-mismatch"  المعرّف يربطهما لكن المبلغين مختلفان (تعديل لم يكتمل تزامنه)
function bindSaleInvoiceLedger({ movements, invoices, invoice = null, movement = null }) {
  const rows = Array.isArray(movements) ? movements : [];
  const invs = Array.isArray(invoices) ? invoices : [];
  const g = normGuid(invoice?.guid) || normGuid(movement?.billGuid);
  if (g) {
    const inv = invoice || invs.find((x) => normGuid(x?.guid) === g && !x.isReturn) || null;
    const byGuid = rows.filter((m) => normGuid(m?.billGuid) === g && Number(m?.debit || 0) > 0);
    const mv = movement || (byGuid.length === 1 ? byGuid[0] : null);
    if (inv && mv) {
      return saleAmountsEqual(mv.debit, inv.total) ? { invoice: inv, movement: mv } : { reason: "amount-mismatch" };
    }
    if (byGuid.length > 1) return { reason: "ambiguous" };
  }
  const date = invoice ? invoice.date : movement?.date;
  const amount = invoice ? invoice.total : movement?.debit;
  const pool = invoice && !invs.includes(invoice) ? [...invs, invoice] : invs;
  const invMatches = saleInvoiceCandidates(pool, date, amount);
  const mvMatches = saleLedgerCandidates(rows, date, amount);
  if (invMatches.length > 1 || mvMatches.length > 1) return { reason: "ambiguous" };
  if (movement && !mvMatches.includes(movement)) return { reason: "ambiguous" };
  if (!invMatches.length) return { reason: "missing-invoice" };
  if (!mvMatches.length) return { reason: "missing-movement" };
  return { invoice: invMatches[0], movement: mvMatches[0] };
}

// فرق «السابق + الفاتورة − الحسم − الدفعة − الجديد» لا يُطبع إلا إذا أثبتته أسطر حقيقية
// في **قيد الفاتورة نفسه** (نفس اليوم ونفس رصيدَي السند): سطر فروقات الصندوق 0.50 مثلاً.
// ما لا تفسّره أسطر القيد ليس تسوية — هو علامة ربط خاطئ أو بيانات ناقصة.
function invoiceEntryProvesResidual(movements, movement, residual) {
  if (Math.abs(Number(residual || 0)) <= 0.009) return true;
  const dp = movement?.docPrev, dn = movement?.docNew;
  if (dp === undefined || dp === null || dp === "" || dn === undefined || dn === null || dn === "") return false;
  const d = String(movement?.date || "").slice(0, 10);
  const net = (Array.isArray(movements) ? movements : []).reduce((sum, m) => {
    if (m === movement || String(m?.date || "").slice(0, 10) !== d) return sum;
    if (Number(m?.docPrev) !== Number(dp) || Number(m?.docNew) !== Number(dn)) return sum;
    const kind = String(m?.lineKind || "");
    if (kind === "discount" || kind === "sale_payment") return sum;
    return sum + Number(m?.credit || 0) - Number(m?.debit || 0);
  }, 0);
  return Math.abs(roundPrice(net) - roundPrice(residual)) <= 0.009;
}

// رسالة الرفض المعروضة بدل مستند بأرقام لا نثق بها.
function saleBindingRefusal(reason, amount, date, item) {
  const what = `فاتورة بقيمة ${formatMoney(amount)}$ بتاريخ ${String(date || "").slice(0, 10) || "—"}`;
  const tail = "لم يُصدَّر أي PDF كي لا يحمل المستند أرصدة فاتورة أخرى.";
  if (reason === "missing-invoice") return `لم أجد تفاصيل ${what} للزبون «${item?.name || ""}». ${customerInvoicesEmptyText(item)} ${tail}`;
  if (reason === "amount-mismatch") return `قيمة الفاتورة في تفاصيل الفواتير تخالف قيدها في دفتر الحساب (${what}) — يبدو أنها عُدّلت ولم تكتمل المزامنة. أعد المحاولة بعد المزامنة التالية. ${tail}`;
  if (reason === "missing-movement") return `لم أجد قيد ${what} في دفتر حساب الزبون «${item?.name || ""}» — قد يكون الدفتر لم يُزامَن بعد. ${tail}`;
  if (reason === "residual") return `أرصدة قيد ${what} لا تُغلق بالحسم والدفعة ولا يفسّر الفرق أي سطر في قيدها. ${tail}`;
  return `تعذّر ربط ${what} بقيدها بشكل قاطع: يوجد أكثر من فاتورة أو قيد بنفس التاريخ والمبلغ ولا معرّف يميّزها. ${tail}`;
}

// هل يغطّي دفتر الحركات المحمَّل تاريخ هذا المستند فعلاً؟
//
// غياب قيد الفاتورة من الدفتر له تفسيران لا يميّزهما الغياب وحده: إمّا أن
// الفاتورة ليست حركة على ذمة الزبون، وإمّا أن الدفتر ببساطة لا يصل إليها
// (غير محمَّل، أو نافذته تبدأ بعد تاريخها). الأول يجيز عرض رصيد الحساب
// مستقلاً، والثاني لا يجيز أي استنتاج. فنفصلهما هنا بدل الخلط بينهما.
function movementsReportCovers(dateStr) {
  const report = state.customerMovementsReport;
  if (!report || !Array.isArray(report.items) || !report.items.length) return false;
  const d = String(dateStr || "").slice(0, 10);
  if (!d) return false;
  const from = String(report.summary?.fromDate || "").slice(0, 10);
  return !from || d >= from;
}

// الرصيد الزمني الحقيقي للحركة — يُفضَّل للمستندات المُرسَلة للزبون (فاتورة/سند) على `balance`
// الذي هو بترتيب كشف الأمين (المدين قبل الدائن) فيتضخّم إن جاءت دفعة بين فاتورتَي نفس اليوم.
function movementChronoBalance(m) {
  if (!m) return null;
  const c = m.balanceChrono;
  if (c !== undefined && c !== null && c !== "") return Number(c);
  if (m.balance !== undefined && m.balance !== null && m.balance !== "") return Number(m.balance);
  return null;
}

// رصيدا المستند: بعد/قبل **سند القيد كاملاً** (يشملان قيد الخصم المرافق للفاتورة بنفس السند،
// فلا يتضخّم الرصيد الجديد). يسقطان إلى الرصيد الزمني للسطر إن غابا (تقارير قبل تحديث المزامنة).
function movementDocBalances(m) {
  if (!m) return null;
  const dn = m.docNew, dp = m.docPrev;
  if (dn !== undefined && dn !== null && dn !== "" && dp !== undefined && dp !== null && dp !== "") {
    return { newBalance: Number(dn), prevBalance: Number(dp) };
  }
  const chrono = movementChronoBalance(m);
  if (chrono === null) return null;
  return { newBalance: chrono, prevBalance: chrono - Number(m.debit || 0) + Number(m.credit || 0) };
}

// الرصيد بعد قيد الحركة كما حسبه الأمين وخزّنه (الرصيد المتحرك الدقيق، يشمل القيد الافتتاحي
// وبترتيب الأمين). نطابق الحركة بالتاريخ والقيمة على الجهة الصحيحة (مدين للفاتورة، دائن للدفعة)
// ونُرجع رصيدها المُخزَّن. يُرجع null إن لم يتوفّر الرصيد المُخزَّن بعد (بيانات قبل تحديث المزامنة).
function movementBalanceAfter(custName, dateStr, debit, credit) {
  const report = state.customerMovementsReport;
  const items = report && Array.isArray(report.items) ? report.items : [];
  const match = smartNameMatch(items, (it) => it.name, custName);
  const movements = match && Array.isArray(match.movements) ? match.movements : [];
  const d = String(dateStr || "").slice(0, 10);
  const wantDebit = Number(debit || 0), wantCredit = Number(credit || 0);
  for (let i = movements.length - 1; i >= 0; i--) {
    const m = movements[i];
    if (m.balance === undefined || m.balance === null) continue;
    if (d && String(m.date || "").slice(0, 10) !== d) continue;
    const sideOk = wantDebit > 0
      ? Math.abs(Number(m.debit || 0) - wantDebit) <= 0.5
      : Math.abs(Number(m.credit || 0) - wantCredit) <= 0.5;
    if (sideOk) return roundPrice(m.balance);
  }
  return null;
}

// الكشف الرسمي الكامل: رصيد أول المدة + كل حركات الفترة برصيد متحرك + الرصيد النهائي
function customerStatementPdfMarkup(item) {
  const key = customerKey(item);
  const profile = customerProfile(key);
  const phone = profile?.phone ? ` — هاتف: ${escapeHtml(profile.phone)}` : "";
  const lastD = customerLastPaymentDate(item);
  const full = customerFullMovements(item);
  const report = state.customerMovementsReport;
  const stmtNo = docNumber("ST");

  const header = `
    <div class="rhead">
      <div style="display:flex;align-items:center;gap:10px">
        <img src="public/icons/ozk-logo-2026-lockup.png" class="rlogo" alt="OZK" onerror="this.style.display='none'">
        <div class="brand">OZK TOBACCO<small>مركز أبو زياد — لتجارة الدخان</small></div>
      </div>
      <div class="rtitle"><h2>كشف حساب</h2><span>رقم: ${escapeHtml(stmtNo)} · ${escapeHtml(todayIsoDate())}</span></div>
    </div>
    <div class="balbox"><div><div class="nm">${escapeHtml(item.name || "")}</div>
      <div class="muted">آخر دفعة: ${lastD ? escapeHtml(String(lastD).slice(0, 10)) : "لا يوجد"}${phone}</div></div>
      <div style="text-align:left"><div class="muted">الرصيد المستحق</div><div class="big">${escapeHtml(customerAmountText(item, customerBalance(item)))}</div></div></div>`;

  const footer = `
    <div class="rfoot">
      <span>هذا الكشف صادر آليًا عن نظام OZK TOBACCO</span>
      <span dir="ltr">0985000771 — 0984000662</span>
    </div>`;

  const stamp = `
    <div class="stamp-wrap"><div class="seal">
      <div class="s-name">مركز أبو زياد</div>
      <div class="s-sub">لتجارة الدخان</div>
      <div class="s-logo">OZK TOBACCO</div>
      <div class="s-info" dir="ltr">0985000771 - 0984000662 · رقم المركز: 0994092038</div>
      <div class="s-addr">دوما - ساحة الغنم</div>
    </div></div>`;

  if (full && Array.isArray(full.movements)) {
    const fromDate = report?.summary?.fromDate || "";
    const rows = [];
    let running = Number(full.openingBalance || 0);
    rows.push(`<tr class="open"><td>${escapeHtml(fromDate || "—")}</td><td colspan="2">رصيد أول المدة</td><td></td><td>${escapeHtml(customerAmountText(item, running))}</td></tr>`);
    full.movements.forEach((m) => {
      const d = Number(m.debit || 0), c = Number(m.credit || 0);
      // نستعمل الرصيد المُخزَّن من الأمين إن توفّر (الأدقّ)، وإلا نحسبه تراكمياً.
      running = (m.balance !== undefined && m.balance !== null) ? Number(m.balance) : roundPrice(running + d - c);
      rows.push(`<tr><td>${m.date ? escapeHtml(String(m.date).slice(0, 10)) : "—"}</td><td class="deb">${d > 0 ? escapeHtml(customerAmountText(item, d)) : "—"}</td><td class="cred">${c > 0 ? escapeHtml(customerAmountText(item, c)) : "—"}</td><td>${escapeHtml(m.notes || "—")}</td><td>${escapeHtml(customerAmountText(item, running))}</td></tr>`);
    });
    const closing = Number(full.closingBalance || running);
    const truncNote = full.truncated ? `<p class="muted">ملاحظة: الكشف يعرض آخر الحركات ضمن الفترة لكثرتها.</p>` : "";
    const liveBalance = customerBalance(item);
    const liveNote = Math.abs(liveBalance - closing) > 0.01
      ? `<p class="muted">${escapeHtml(cardBalanceLabel("الرصيد الحالي"))} بعد آخر مزامنة: ${escapeHtml(customerAmountText(item, liveBalance))}</p>`
      : "";
    return `${REPORT_STYLE}<div class="ozk-rpt">
      ${header}
      <div class="sec">حركة الحساب من ${escapeHtml(fromDate || "بداية الفترة")} حتى ${escapeHtml(todayIsoDate())}</div>
      <table>
        <thead><tr><th>التاريخ</th><th>مدين (بضاعة)</th><th>دائن (دفع)</th><th>البيان</th><th>الرصيد</th></tr></thead>
        <tbody>
        ${rows.join("")}
        <tr class="open closing"><td></td><td colspan="2">الرصيد في نهاية الفترة</td><td></td><td><b>${escapeHtml(customerAmountText(item, closing))}</b></td></tr>
        </tbody>
      </table>
      ${truncNote}${liveNote}
      ${stamp}
      ${footer}
    </div>`;
  }

  // احتياط: النسخة المختصرة (آخر الحركات والدفعات فقط) إذا لم يتوفر تقرير الحركات الكاملة
  const ameenP = (Array.isArray(item.recentPayments) ? item.recentPayments : []).map((p) => ({ amount: p.amount, date: p.date || "", notes: p.notes }));
  const manualP = ((state.paymentRecords && state.paymentRecords[key]) || []).map((p) => ({ amount: p.amount, date: p.paymentDate || "", notes: p.notes }));
  const payments = [...ameenP, ...manualP].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 25);
  const movements = (Array.isArray(item.recentMovements) ? [...item.recentMovements] : []).sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 25);
  const pr = payments.length
    ? payments.map((p) => `<tr><td>${p.date ? escapeHtml(String(p.date).slice(0, 10)) : "—"}</td><td class="cred">${escapeHtml(customerAmountText(item, p.amount || 0))}</td><td>${escapeHtml(p.notes || "—")}</td></tr>`).join("")
    : `<tr><td colspan="3" class="muted">لا توجد دفعات مسجّلة</td></tr>`;
  const mv = movements.length
    ? movements.map((m) => {
        const d = Number(m.debit || 0), c = Number(m.credit || 0);
        return `<tr><td>${m.date ? escapeHtml(String(m.date).slice(0, 10)) : "—"}</td><td class="deb">${d > 0 ? escapeHtml(customerAmountText(item, d)) : "—"}</td><td class="cred">${c > 0 ? escapeHtml(customerAmountText(item, c)) : "—"}</td><td>${escapeHtml(m.notes || "—")}</td></tr>`;
      }).join("")
    : `<tr><td colspan="4" class="muted">لا توجد حركة مسجّلة</td></tr>`;
  return `${REPORT_STYLE}<div class="ozk-rpt">
    ${header}
    <div class="sec">سجل الدفعات (الأحدث)</div>
    <table><thead><tr><th>التاريخ</th><th>المبلغ</th><th>ملاحظات</th></tr></thead><tbody>${pr}</tbody></table>
    <div class="sec">كشف الحركة (الأحدث)</div>
    <table><thead><tr><th>التاريخ</th><th>مدين (بضاعة)</th><th>دائن (دفع)</th><th>ملاحظات</th></tr></thead><tbody>${mv}</tbody></table>
    ${stamp}
    ${footer}
  </div>`;
}

async function exportCustomerStatementPdf() {
  const item = selectedCustomer(latestCustomerBalanceItems());
  if (!item) {
    setNotice("error", "اختر زبونًا أولاً.");
    render();
    return;
  }
  const exported = await exportReportPdf(
    customerStatementPdfMarkup(item),
    { docType: "account_statement", meta: { party: item.name, date: todayIsoDate() } }
  );
  if (exported) setNotice("success", isHandheldDevice() ? "تم تجهيز كشف الحساب كملف PDF." : "تم تجهيز كشف الحساب PDF.");
  render();
}

// سند رسمي (قبض/صرف) بالتصميم المبرَند مع الختم الأزرق
// صياغة الرصيد للزبون: القيمة المطلقة مع بيان الجهة (عليكم = دين عليه، لكم = رصيد له).
function balanceText(bal, cur, money = formatMoney) {
  const b = roundPrice(bal);
  if (Math.abs(b) < 0.01) return "مسدّد (صفر)";
  const shown = money(Math.abs(b));
  // رصيد دولار دون الدولار الواحد يُطبع صفراً بقاعدة «بلا كسور» (طلب عمر 2026-12-19) ⇒ مسدّد.
  if (money === formatCustomerUsd && shown === "0") return "مسدّد (صفر)";
  return `${shown} ${cur} ${b > 0 ? "(عليكم)" : "(لكم)"}`;
}

// مستند يخص دفتر زبون (فاتورة بيع، مرتجع، سند قبض، أو صرف معلَّم customerLedger). سند الصرف العام (مورد،
// مصروف) لا يدخل قاعدة «بلا كسور».
function voucherIsCustomerDoc(v) {
  return v.type === "invoice" || v.type === "return" || v.type === "receipt" || v.customerLedger === true;
}

// صياغة مبلغ في مستند: زبون + دولار ⇒ بلا كسور (formatCustomerUsd)، وإلا الصياغة القديمة fallback حرفياً.
function voucherMoney(v, currency, fallback) {
  const engine = globalThis.ozkCustomerUsdMoney;
  return voucherIsCustomerDoc(v) && engine && engine.isUsd(currency) ? formatCustomerUsd : fallback;
}

// بناء أسطر «دفتر» المستند (التاريخ، الأرصدة، الحسم، دفعة الزبون، التسوية)
// كبيانات لا كـHTML. هذه هي نفس القواعد المحاسبية القائمة، مُستخرجة إلى مكان
// واحد كي يستدعيها مسارا العرض معاً — القالب القديم (سندات القبض والصرف
// والمرتجع) وقالب الفاتورة الرئيسي — فلا يُنسخ المنطق مرتين ولا يتباعدان.
// لم يتغيّر أي شرط ولا أي صياغة ولا أي ترتيب عمّا كان.
function voucherLedgerRows(v) {
  const isPay = v.type === "payment";
  const isInv = v.type === "invoice";
  const isRet = v.type === "return";
  const cur = v.cur || "ل.س";
  const dstr = String(v.date || todayIsoDate()).slice(0, 10);
  const balLabel = isInv ? "الرصيد الحالي" : (isRet ? "الرصيد بعد المرتجع" : (isPay ? "الرصيد بعد الصرف" : "الرصيد بعد الدفعة"));
  // أرصدة الذمم تأتي من ac000 بعملة الأساس (الدولار) ولا تُحوَّل — فلا يجوز طبعها
  // بوسم «ل.س» لزبون عملة وصله ليرة. عملة الرصيد مستقلة عن عملة المستند.
  const balCur = v.balanceCur || "$";
  const rows = [];
  rows.push({ label: "التاريخ", value: dstr, width: "130px", isDate: true });
  if (v.method) rows.push({ label: "طريقة الدفع", value: v.method });
  if (v.notes) rows.push({ label: "البيان", value: v.notes });
  // للفاتورة والمرتجع: نعرض الرصيد السابق ثم القيمة ثم الرصيد الجديد ليعرف الزبون وضعه بوضوح.
  if ((isInv || isRet) && v.newBalance !== undefined && v.newBalance !== null) {
    voucherInvoiceBalanceRows(rows, v, cur, balCur, isRet);
  } else if (v.balance !== undefined && v.balance !== null && v.balance !== "") {
    voucherSingleBalanceRows(rows, v, cur, balCur, isInv, isRet, balLabel);
  } else if (v.accountBalance !== undefined && v.accountBalance !== null && v.accountBalance !== "") {
    voucherAccountBalanceRow(rows, v, balCur);
  } else if ((isInv || isRet) && v.headerAmountsOnly) {
    voucherHeaderAmountRows(rows, v, cur, isRet);
  }
  return rows;
}

// فاتورة إداري رصيدها غير مثبت: الحسم والدفعة من رأس الفاتورة نفسها يُطبعان بلا أي سطر رصيد
// (لا سابق ولا جديد)، كي لا تخرج نسخة الزبون ناقصة مالياً.
function voucherHeaderAmountRows(rows, v, cur, isRet) {
  const money = voucherMoney(v, cur, isRet ? formatMoney : formatInvoiceMoney);
  if (Number(v.discount || 0) > 0.009) {
    rows.push({ label: isRet ? "حسم على المرتجع" : "الحسم", value: `${money(v.discount)} ${cur}` });
  }
  if (!isRet && Number(v.payment || 0) > 0.009) {
    rows.push({ label: "دفعة من الزبون على الفاتورة", value: `${money(v.payment)} ${cur}` });
  }
}

// رصيد حساب الزبون معروضاً **مستقلاً تماماً** عن هذا المستند. يُستعمل وحده حين
// يثبت أن الفاتورة ليست حركة على ذمة الزبون: فلا رصيد سابق ولا جديد يُطبعان،
// ولا يُسمّى هذا السطر «الرصيد الجديد» ولا «الرصيد بعد الفاتورة». الوسم صريح
// كي لا يقرأ الزبون رقماً لا علاقة له بفاتورته على أنه ناتجها — وهو ما كان
// يحدث فعلاً: فاتورة بـ129.673 $ تحتها سطر وحيد «الرصيد الحالي 1.15 $ (لكم)».
function voucherAccountBalanceRow(rows, v, balCur) {
  const asOf = shortDateTime(v.accountBalanceAt);
  rows.push({
    label: "رصيد الحساب الحالي",
    value: balanceText(v.accountBalance, balCur, voucherMoney(v, balCur, v.type === "invoice" ? formatInvoiceMoney : formatMoney)),
    suffixHtml: ` <small>(رصيد حساب الزبون، مستقل عن هذه الفاتورة${asOf ? " — حتى " + escapeHtml(asOf) : ""})</small>`
  });
}

// شقّ «الرصيد السابق → القيمة → الرصيد الجديد» للفاتورة والمرتجع. خرج من
// `voucherLedgerRows` كما هو: لا شرط ولا صياغة ولا ترتيب تغيّر فيه.
function voucherInvoiceBalanceRows(rows, v, cur, balCur, isRet) {
  // فاتورة البيع بمنزلتين كعرض الأمين؛ المرتجع باقٍ على صياغة Phase 2 حرفياً.
  // بلا كسور لمبالغ الدولار (طلب عمر 2026-12-19): المبلغ بعملة المستند والرصيد بعملة الحساب، كلٌّ بقاعدته.
  const base = isRet ? formatMoney : formatInvoiceMoney;
  const money = voucherMoney(v, cur, base);
  const balMoney = voucherMoney(v, balCur, base);
  rows.push({ label: "الرصيد السابق", value: balanceText(v.prevBalance, balCur, balMoney) });
  rows.push({ label: isRet ? "قيمة هذا المرتجع" : "قيمة هذه الفاتورة", value: `${money(v.amount || 0)} ${cur}` });
  // إن سُجّلت الفاتورة على الحساب بمبلغ أقل/أكثر من قيمتها (حسم أو تسوية) نُظهر الفرق
  // ليبقى الحساب شفافاً: السابق + الفاتورة − الحسم = الجديد.
  // الحسم ودفعة الزبون عمليتان محاسبيتان مستقلتان تماماً، ولكلٍّ سطره:
  //   الرصيد الجديد = السابق + قيمة الفاتورة − الحسم − دفعة الزبون
  // لا يجوز أن تُطبع دفعة داخل خانة الحسم ولا العكس. كلٌّ يظهر فقط إن وُجد.
  if (Number(v.discount || 0) > 0.009) {
    // حسم المرتجع عكس حسم البيع: قيده مدين على الزبون (مقابل «الحسم الممنوح»)، فيرفع
    // الرصيد — الجديد = السابق − قيمة المرتجع + حسمه (مُثبت من قيد #32).
    rows.push(isRet
      ? { label: "حسم على المرتجع", value: `+ ${money(v.discount)} ${cur}`, tone: "deb" }
      : { label: "الحسم", value: `− ${money(v.discount)} ${cur}`, tone: "cred" });
  }
  if (Number(v.payment || 0) > 0.009) {
    rows.push({ label: "دفعة من الزبون", value: `− ${money(v.payment)} ${cur}`, tone: "cred" });
  }
  // `adjust` ما تبقّى من حركة الحساب بعد طرح الحسم والدفعة المعروفَين. لا يُسمّى
  // حسماً (تسميته حسماً تطبع دفعة زبون على أنها حسم). ومسارا التصدير لا يضعانه إلا
  // إذا أثبتته أسطر حقيقية في قيد الفاتورة نفسه (invoiceEntryProvesResidual)، كسطر
  // فروقات الصندوق 0.50 — فرق أرصدة بلا سطر يثبته يمنع المستند ولا يُطبع «تسوية».
  if (Number(v.adjust || 0) > 0.009) {
    rows.push({ label: "تسوية على الحساب", value: `− ${money(v.adjust)} ${cur}`, tone: "cred" });
  } else if (Number(v.adjust || 0) < -0.009) {
    rows.push({ label: "إضافة / تسوية", value: `+ ${money(Math.abs(v.adjust))} ${cur}`, tone: "deb" });
  }
  if (money === formatCustomerUsd && balMoney === formatCustomerUsd) pushCustomerUsdFractionDrift(rows, v, cur, isRet);
  else pushInvoiceRoundingDrift(rows, v, cur, balCur, isRet);
  rows.push({ label: "الرصيد الجديد", value: balanceText(v.newBalance, balCur, balMoney), strong: true });
}

// فاتورة البيع تُقرِّب كل مبلغ لمنزلتين وحده، فقد يخالف مجموعُ المطبوع الرصيدَ الجديد
// المطبوع بسنت: 100.004 + 44.504 = 144.508 ⇒ «100.00 + 44.50 = 144.51». الرصيد الجديد
// يبقى رصيد الأمين نفسه، والفرق سطر صريح كي لا تناقض الفاتورة معادلتها. يُحسب من النصوص
// المطبوعة نفسها (والرصيد دون السنت يُطبع «مسدّد» أي صفراً). لا سطر للمرتجع (صياغته
// باقية)، ولا إن تطابقت، أو اختلفت العملتان (لا معادلة أصلاً)، أو تجاوز الفرق ما يصنعه
// التقريب — ذاك ليس فرق تقريب.
// قاعدة «بلا كسور» (طلب عمر 2026-12-19): كل مبلغ يُحذف كسره وحده، فقد يخالف مجموعُ المطبوع الرصيدَ الجديد
// المطبوع بدولارات قليلة (10.6 + 10.6 = 21.2 ⇒ «10 + 10 = 21»). الرصيد الجديد يبقى رصيد الدفتر نفسه، والفرق سطر
// صريح «فرق الكسور» كي لا تناقض الورقة معادلتها. يُحسب من الأرقام المطبوعة نفسها (printedDrift)، والمرتجع
// بإشارته (الجديد = السابق − القيمة + حسمه). فرق أكبر من عدد الحدود ليس فرق كسور ⇒ لا سطر.
function pushCustomerUsdFractionDrift(rows, v, cur, isRet) {
  const engine = globalThis.ozkCustomerUsdMoney;
  if (!engine) return;
  const shownCredit = (x) => (Number(x || 0) > 0.009 ? Number(x) : 0);
  const adjust = Math.abs(Number(v.adjust || 0)) > 0.009 ? Number(v.adjust) : 0;
  const drift = isRet
    ? engine.printedDrift({ previous: v.prevBalance, amount: -engine.truncate(v.amount || 0), discount: -engine.truncate(shownCredit(v.discount)), adjust, next: v.newBalance })
    : engine.printedDrift({ previous: v.prevBalance, amount: v.amount || 0, discount: shownCredit(v.discount), payment: shownCredit(v.payment), adjust, next: v.newBalance });
  if (drift === 0 || Math.abs(drift) > 5) return;
  rows.push(drift > 0
    ? { label: "فرق الكسور", value: `+ ${formatCustomerUsd(drift)} ${cur}`, tone: "deb" }
    : { label: "فرق الكسور", value: `− ${formatCustomerUsd(-drift)} ${cur}`, tone: "cred" });
}

function pushInvoiceRoundingDrift(rows, v, cur, balCur, isRet) {
  if (isRet || cur !== balCur) return;
  const cents = (x) => Math.round(Number(formatInvoiceMoney(x).replace(/,/g, "")) * 100);
  const balCents = (b) => (Math.abs(roundPrice(b)) < 0.01 ? 0 : cents(roundPrice(b)));
  const shownCredit = (x) => (Number(x || 0) > 0.009 ? cents(x) : 0);
  const adjust = Math.abs(Number(v.adjust || 0)) > 0.009 ? cents(v.adjust) : 0;
  const printed = balCents(v.prevBalance) + cents(v.amount || 0)
    - shownCredit(v.discount) - shownCredit(v.payment) - adjust;
  const drift = balCents(v.newBalance) - printed;
  if (drift === 0 || Math.abs(drift) > 3) return;
  rows.push(drift > 0
    ? { label: "فرق تقريب", value: `+ ${formatInvoiceMoney(drift / 100)} ${cur}`, tone: "deb" }
    : { label: "فرق تقريب", value: `− ${formatInvoiceMoney(-drift / 100)} ${cur}`, tone: "cred" });
}

// شقّ الرصيد المفرد (السندات وما لا رصيد جديد له). سند الصرف العام يبقى
// على الصيغة الخام. سند دفتر الزبون (قبض، أو payment_out المعلَّم customerLedger)
// يصوغ الاتجاه «عليكم/لكم» ويعرض الرصيد اللاحق إن اختلف.
function voucherSingleBalanceRows(rows, v, cur, balCur, isInv, isRet, balLabel) {
  const lbl = v.balanceLabel || balLabel;
  const asCustomer = isInv || isRet || v.type === "receipt" || v.customerLedger === true;
  const balTxt = asCustomer ? balanceText(v.balance, balCur, voucherMoney(v, balCur, isInv ? formatInvoiceMoney : formatMoney)) : `${formatMoney(v.balance)} ${cur}`;
  rows.push({ label: lbl, value: balTxt });
  // إن تحرّك الحساب بعد هذا القيد (فواتير لاحقة مثلاً) نعرض الرصيد الحالي أيضاً:
  // سطر واحد لا يكفي — الزبون يقارن السند برصيده اليوم فيظنّ الفرق خطأً.
  // الفاتورة والمرتجع لهما سطرا «السابق/الجديد»، فلا يدخلان هنا.
  if ((v.type === "receipt" || v.customerLedger === true)
    && v.currentBalance !== undefined && v.currentBalance !== null && v.currentBalance !== ""
    && Math.abs(Number(v.currentBalance) - Number(v.balance)) > 0.009) {
    const asOf = shortDateTime(v.currentBalanceAt);
    rows.push({
      label: v.currentBalanceLabel || "الرصيد الحالي",
      value: balanceText(v.currentBalance, balCur, voucherMoney(v, balCur, formatMoney)),
      suffixHtml: ` <small>(بعد حركات لاحقة${asOf ? " — حتى " + escapeHtml(asOf) : ""})</small>`
    });
  }
}

// عرض سطر دفتر واحد بقالب السندات القديم. يُنتج نفس HTML السابق حرفاً بحرف.
function voucherLedgerRowHtml(row) {
  const width = row.width ? ` style="width:${row.width}"` : "";
  const cls = row.tone ? ` class="${row.tone}"` : "";
  const value = row.strong ? `<b>${escapeHtml(row.value)}</b>` : escapeHtml(row.value);
  return `<tr><th${width}>${escapeHtml(row.label)}</th><td${cls}>${value}${row.suffixHtml || ""}</td></tr>`;
}

// ملاحظة مرتجع لم يثبت أثره على الذمة: بلا «خُصمت من رصيد حسابكم».
const RETURN_NOTE_UNPROVEN = "هذا سند رسمي بقيمة البضاعة المرتجعة إلى OZK TOBACCO.";

// ما يُسمح بطبعه من دفتر مرتجع المبيعات: أرصدة قيده المثبتة وحدها (applyReturnLedger)
// — السابق والجديد وحسمه. الرصيد الحالي والمفرد ودفعة الزبون والتسوية لا دلالة مثبتة لها
// على المرتجع فتسقط مهما مرّرها المستدعي، ومع تحذير القيد أو نقص أحد الرصيدين يسقط كل رصيد.
function returnLedgerView(v) {
  const view = { ...v };
  for (const k of ["balance", "balanceLabel", "accountBalance", "accountBalanceAt", "currentBalance", "currentBalanceAt", "payment", "adjust"]) delete view[k];
  const known = (x) => x !== undefined && x !== null && x !== "" && Number.isFinite(Number(x));
  if (view.ledgerWarning || !known(view.prevBalance) || !known(view.newBalance)) {
    delete view.prevBalance;
    delete view.newBalance;
    delete view.discount;
  }
  return view;
}

// هاتف الزبون على الفاتورة: من بطاقة الحساب المكتوب عليها كما أرسلها ناشر الإداري مع الفاتورة نفسها، لا ببحث بالاسم.
// نص كما هو (الصفر الأول والرمز الدولي)؛ نص ليس رقماً ⇒ لا سطر. القاعدة نفسها في الطباعة (customerPhoneText).
function invoiceCustomerPhone(inv) {
  const text = String(inv?.customerPhone ?? "").replace(/\s+/g, " ").trim();
  return /^[0-9+()\/ -]+$/.test(text) && (text.match(/[0-9]/g) || []).length >= 6 ? text : "";
}

// محوّل مستندات البيع (فاتورة المبيعات ومرتجعها) إلى عقد قالب الفاتورة الرئيسي. لا يحسب
// شيئاً: يستدعي `invoiceLineQty` و`invoiceLinePrice` و`invoiceLineValueText` القائمة كما هي.
function saleInvoiceDocument(v) {
  const kind = v.type === "return" ? "return" : "invoice";
  const ledger = kind === "return" ? returnLedgerView(v) : v;
  const lines = Array.isArray(v.lines) ? v.lines : [];
  const inv = { total: v.amount, lines };
  const doc = {
    kind,
    escapeHtml,
    no: v.no || docNumber(OZK_INVOICE.KINDS[kind].prefix),
    date: String(v.date || todayIsoDate()).slice(0, 10),
    cur: v.cur || "ل.س",
    party: v.name || "",
    partyMeta: v.phone ? `الهاتف: <bdi dir="ltr">${escapeHtml(v.phone)}</bdi>` : "",
    amountText: voucherMoney(v, v.cur || "ل.س", kind === "invoice" ? formatInvoiceMoney : formatMoney)(v.amount || 0),
    lines: lines.map((line) => ({
      material: line.material || "",
      qtyParts: invoiceLineQtyParts(line),
      qtyText: invoiceLineQty(line),
      priceText: invoiceLinePrice(line, inv),
      valueText: invoiceLineValueText(line, inv)
    })),
    rows: voucherLedgerRows(ledger)
  };
  // «خُصمت من رصيد حسابكم» ادعاء أثر على الذمة: لا يُطبع إلا مع أرصدة قيد مثبت.
  if (kind === "return" && ledger.newBalance === undefined) doc.note = RETURN_NOTE_UNPROVEN;
  return doc;
}

function voucherPdfMarkup(v) {
  const isPay = v.type === "payment";
  const isInv = v.type === "invoice";
  const isRet = v.type === "return";

  // فاتورة المبيعات ومرتجعها تُبنيان بقالب الفاتورة الرئيسي المستقل عن قالب التقارير.
  // السندان (القبض والصرف) وكل نوع آخر يبقى على المسار القديم.
  if ((isInv || isRet) && typeof OZK_INVOICE !== "undefined" && OZK_INVOICE && typeof OZK_INVOICE.markup === "function") {
    return OZK_INVOICE.markup(saleInvoiceDocument(v));
  }

  const title = isInv ? "فاتورة" : (isRet ? "فاتورة مرتجع" : (isPay ? "سند صرف" : "سند قبض"));
  const cur = v.cur || "ل.س";
  const amtColor = (isPay || isInv) ? "#c0271f" : "#16794f";
  const amtLabel = isInv ? "قيمة الفاتورة" : (isRet ? "قيمة المرتجع" : (isPay ? "المبلغ المصروف" : "المبلغ المستلم"));
  const dstr = String(v.date || todayIsoDate()).slice(0, 10);
  const noteLine = isInv
    ? "هذه فاتورة صادرة عن OZK TOBACCO."
    : (isRet
      ? "هذا سند رسمي بقيمة البضاعة المرتجعة إلى OZK TOBACCO — خُصمت من رصيد حسابكم."
      : (isPay
        ? "هذا سند رسمي بالمبلغ المصروف من صندوق OZK TOBACCO."
        : "شكراً لتعاملكم مع OZK TOBACCO. هذا سند رسمي بالمبلغ المستلم."));
  const rows = voucherLedgerRows(v).map(voucherLedgerRowHtml);
  const stamp = `
    <div class="stamp-wrap"><div class="seal">
      <div class="s-name">مركز أبو زياد</div>
      <div class="s-sub">لتجارة الدخان</div>
      <div class="s-logo">OZK TOBACCO</div>
      <div class="s-info" dir="ltr">0985000771 - 0984000662 · رقم المركز: 0994092038</div>
      <div class="s-addr">دوما - ساحة الغنم</div>
    </div></div>`;
  return `${REPORT_STYLE}<div class="ozk-rpt">
    <div class="rhead">
      <div style="display:flex;align-items:center;gap:10px">
        <img src="public/icons/ozk-logo-2026-lockup.png" class="rlogo" alt="OZK" onerror="this.style.display='none'">
        <div class="brand">OZK TOBACCO<small>مركز أبو زياد — لتجارة الدخان</small></div>
      </div>
      <div class="rtitle"><h2>${title}</h2><span>رقم: ${escapeHtml(v.no || docNumber(isInv ? "INV" : (isRet ? "RET" : (isPay ? "PV" : "R"))))} · ${escapeHtml(dstr)}</span></div>
    </div>
    <div class="balbox">
      <div><div class="nm">${escapeHtml(v.name || "")}</div>
        <div class="muted">${isPay ? "جهة الصرف / المستفيد" : (v.phone ? "هاتف: " + escapeHtml(v.phone) : "")}</div></div>
      <div style="text-align:left"><div class="muted">${amtLabel}</div>
        <div class="big" style="color:${amtColor}">${escapeHtml(voucherMoney(v, cur, isInv ? formatInvoiceMoney : formatMoney)(v.amount || 0))} ${escapeHtml(cur)}</div></div>
    </div>
    ${((isInv || isRet) && Array.isArray(v.lines) && v.lines.length) ? `
    <div class="sec">${isRet ? "أصناف المرتجع" : "أصناف الفاتورة"}</div>
    <table>
      <thead><tr><th>المادة</th><th>الكمية</th><th>سعر الوحدة</th><th>قيمة السطر</th></tr></thead>
      <tbody>${v.lines.map((l) => `<tr><td>${escapeHtml(l.material || "")}</td><td>${escapeHtml(invoiceLineQty(l))}</td><td>${escapeHtml(invoiceLinePrice(l, { total: v.amount, lines: v.lines }))}</td><td>${escapeHtml(invoiceLineValueText(l, { total: v.amount, lines: v.lines }))}</td></tr>`).join("")}</tbody>
    </table>` : ""}
    <table>${rows.join("")}</table>
    <p class="muted" style="margin:8px 0 0">${noteLine}</p>
    ${(isInv || isRet) ? `<div style="margin:10px 0 0;padding:7px 10px;border:1px solid #c8b890;border-radius:6px;background:#f6ead0;font-size:11.5px;font-weight:700;text-align:center">صفة البيع: ${escapeHtml(SALES_TRADE_CAPACITY)} · السجل التجاري: <span dir="ltr">${escapeHtml(SALES_TRADE_REGISTER_NO)}</span></div>` : ""}
    ${stamp}
    <div class="rfoot"><span>صادر آليًا عن نظام OZK TOBACCO · رقم المركز: 0994092038</span><span dir="ltr">0985000771 — 0984000662</span></div>
  </div>`;
}

async function exportVoucherPdf(v) {
  const isPay = v.type === "payment";
  const isInv = v.type === "invoice";
  const isRet = v.type === "return";
  // وجهة الأرشفة: الفاتورة والمرتجع إلى «فواتير الزبائن»، السندان إلى «سندات
  // قبض ودفع». المرتجع نوع مستقل (`return_invoice`) لا يُخلط مع `invoice`
  // داخلياً، واسمه يبدأ بـ«فاتورة مرتجع» فيتميّز في الأرشيف عن بيع حقيقي.
  const archiveDocType = isInv ? "invoice" : (isRet ? "return_invoice" : (isPay ? "payment" : "receipt"));
  const archiveDate = String(v.date || todayIsoDate()).slice(0, 10);
  const archiveMeta = { party: v.name, number: v.no, date: archiveDate };
  const exported = await exportReportPdf(
    voucherPdfMarkup(v),
    { docType: archiveDocType, meta: archiveMeta }
  );
  if (exported) setNotice("success", isInv ? "تم تجهيز الفاتورة PDF." : (isRet ? "تم تجهيز فاتورة المرتجع PDF." + (v.ledgerWarning ? " بلا سطر رصيد: " + v.ledgerWarning : "") : (isPay ? "تم تجهيز سند الصرف PDF." : "تم تجهيز سند القبض PDF.")));
  render();
}

// تقرير الذمم وحده يحكم على الحساب بعملته الأصلية. `balance` رصيد ac000 بعملة
// الأساس (الدولار)، والأمين يحوّل كل سطر ليرة بسعر يومه، فحساب ليري سُدِّد كاملاً
// بعملته يبقى عليه فرق صرف بالدولار يظهر ذمةً كاذبة، وقد ينقلب اتجاهه (مُثبت قراءةً
// على الأمين 2026-09-26).
// `balance` نفسه لا يُمسّ هنا ولا في أي مستهلك آخر. تقرير قديم بلا الحقول الجديدة،
// أو حساب رصيده بعملته مجهول (null)، يبقى على `balance` كما كان.
const RECEIVABLES_NATIVE_SETTLED_BELOW = 1;

function receivablesNativeBalance(item) {
  if (item?.accountCurrencyIsBase !== false) return null;
  const raw = item?.balanceAccountCcy;
  if (raw === null || raw === undefined || raw === "") return null;
  const amount = Number(raw);
  if (!Number.isFinite(amount)) return null;
  return {
    amount: Math.abs(amount) < RECEIVABLES_NATIVE_SETTLED_BELOW ? 0 : amount,
    currency: String(item?.accountCurrency || "").trim() || "عملة الحساب"
  };
}

// يقسم الحسابات: base بالدولار كما كانت، وnative بعملتها الأصلية مع إجماليات لكل
// عملة على حدة (لا جمع لعملتين)، وsettled حسابات مسدَّدة بعملتها تُستبعد.
function receivablesReportGroups(items) {
  const base = [];
  const native = [];
  let settled = 0;
  items.forEach((item) => {
    const own = receivablesNativeBalance(item);
    if (!own) {
      if (Math.abs(customerBalance(item)) > 0.009) base.push(item);
    } else if (own.amount === 0) {
      settled += 1;
    } else {
      native.push({ item, amount: own.amount, currency: own.currency });
    }
  });
  const nativeTotals = new Map();
  native.forEach(({ amount, currency }) => {
    if (!nativeTotals.has(currency)) nativeTotals.set(currency, { debit: 0, credit: 0, debitCustomers: 0, creditCustomers: 0 });
    const t = nativeTotals.get(currency);
    if (amount > 0) { t.debit += amount; t.debitCustomers += 1; }
    else { t.credit += Math.abs(amount); t.creditCustomers += 1; }
  });
  native.sort((a, b) => (a.currency === b.currency ? b.amount - a.amount : a.currency.localeCompare(b.currency)));
  return { base, native, nativeTotals, settled };
}

// ===== تقرير الذمم الإجمالي — A4 مطبوع وPDF =====
//
// جدول مستقل لكل فئة بدل جدول واحد بعمودَي مدين ودائن نصفهما فارغ دائماً:
//   • الزبائن: # | اسم الزبون | مدين (عليه) | آخر فاتورة | آخر دفعة | ملاحظات
//   • الموردون: # | اسم المورد | دائن (له) | آخر فاتورة | آخر دفعة | ملاحظات
//   • حسابات أخرى (أصل، موظف، مصروف...): نفس الأعمدة بعمود «الرصيد» موقَّع.
// الفئة من شجرة الحسابات (`accountClass`) لا من الاسم، وبلاها (تقرير قديم) من
// `isSupplier` كما يفعل lastActivityRole.
//
// لا حساب يسقط بسبب اتجاه رصيده: الزبون الدائن والمورد المدين يُعرضان في قسم فرعي
// بآخر جدول فئتهما، برصيد سالب بالنسبة لعنوان العمود (−$ في عمود «مدين» = له)
// وبلون اتجاهه الحقيقي، ولكل قسم إجماليه — فلا يُطرح «له» من «عليه» داخل إجمالي واحد.
//
// الأرصدة والإجماليات من receivablesReportGroups وcustomerBalanceTotals نفسيهما بلا
// أي تغيير: نفس الحسابات (بما فيها حكم الحساب الليري بعملته) ونفس البطاقات. التنسيق
// وحده جديد: الدولار بمنزلتين كحد أقصى ورمز $ قبل الرقم والإشارة قبله، والليرة بلا
// كسور (ما دون 1 ل.س مسدَّد أصلاً).
//
// التوزيع على الصفحات صريح (مثل تقرير المخزون): تُقاس الصفوف بعرضها الحقيقي، ثم تُملأ
// كل ورقة حتى آخرها، ولكل ورقة رأسها ورقمها («صفحة 2 من 5») ورأس جدولها. فلا ينقسم
// صف ولا يضيع رأس الأعمدة على أي مسار (طباعة اللابتوب أو PDF الهاتف)، والترقيم
// متصل داخل كل جدول عبر الصفحات. في الطباعة الأصلية @page بلا هوامش (قاعدة داخل مستند
// التقرير نفسه)، فلا يبقى مكان لترويسة المتصفح وتذييله (العنوان والرابط والتاريخ)،
// والهامش الآمن حشوة كل ورقة.
const RECEIVABLES_PAGE_SAFETY_PX = 12;
const RECEIVABLES_PRINT_PADDING_MM = { top: 10, side: 9, bottom: 10 };

const RECEIVABLES_REPORT_STYLE = `<style>
.ozk-rpt.recv-rpt{color-scheme:light;background:#fff}
.ozk-rpt.recv-rpt,.ozk-rpt.recv-rpt *{box-sizing:content-box}
.ozk-rpt.recv-rpt .recv-page{background:#fff;break-after:page;page-break-after:always}
.ozk-rpt.recv-rpt .recv-page:last-child{break-after:auto;page-break-after:auto}
.ozk-rpt.recv-rpt .rhead{margin-bottom:6px;padding-bottom:5px;align-items:center}
.ozk-rpt.recv-rpt .rhead .rlogo{height:34px}
.ozk-rpt.recv-rpt .rhead .brand{font-size:16px}
.ozk-rpt.recv-rpt .rtitle h2{font-size:14px}
.ozk-rpt.recv-rpt .cards{grid-template-columns:repeat(var(--recv-cards,3),minmax(0,1fr));gap:6px;margin-bottom:6px}
.ozk-rpt.recv-rpt .rcard{padding:5px 6px}
.ozk-rpt.recv-rpt .rcard .v{font-size:16px;white-space:nowrap}
.ozk-rpt.recv-rpt .rcard .l{font-size:9px;line-height:1.3}
.ozk-rpt.recv-rpt .sec{margin:6px 0 3px;font-size:12px}
.ozk-rpt.recv-rpt .sec small{font-weight:600;color:#6b5535;font-size:10px}
.ozk-rpt.recv-rpt table{table-layout:fixed;font-size:10.5px}
.ozk-rpt.recv-rpt th{padding:4px 5px;font-size:10px;white-space:nowrap}
.ozk-rpt.recv-rpt td{padding:3px 5px;height:40px;line-height:1.3;vertical-align:middle}
.ozk-rpt.recv-rpt tbody tr:not(.sub):not(.closing) td{height:calc(40px + var(--recv-row-extra, 0px))}
.ozk-rpt.recv-rpt td.n{text-align:center;color:#6b5535}
.ozk-rpt.recv-rpt td.nm{font-weight:700}
.ozk-rpt.recv-rpt .w{display:inline-block;margin-left:.3em}
.ozk-rpt.recv-rpt .amt,.ozk-rpt.recv-rpt .dt,.ozk-rpt.recv-rpt .pay-amt{white-space:nowrap}
.ozk-rpt.recv-rpt .amt{font-size:11.5px}
.ozk-rpt.recv-rpt .ln{display:block;white-space:nowrap}
.ozk-rpt.recv-rpt .dt{display:block;font-size:9px;color:#6b5535}
.ozk-rpt.recv-rpt .pay-amt{display:block;font-weight:900;font-size:11.5px;color:#221808}
.ozk-rpt.recv-rpt .tag{font-weight:800}
.ozk-rpt.recv-rpt td.notes{background:#fff!important}
.ozk-rpt.recv-rpt tr.sub td{height:auto;background:#f6ead0!important;font-weight:800;font-size:10.5px;border-top:1.5px solid #b8892a;padding:4px 6px}
.ozk-rpt.recv-rpt tr.sub-cred td{color:#16794f;background:#e3f3ea!important;border-top-color:#16794f}
.ozk-rpt.recv-rpt tr.sub-deb td{color:#c0271f;background:#fbe7e5!important;border-top-color:#c0271f}
.ozk-rpt.recv-rpt tr.sub small{font-weight:600;font-size:9px;margin-right:6px}
.ozk-rpt.recv-rpt .nature{display:block;font-size:9px;font-weight:600;color:#6b5535}
.ozk-rpt.recv-rpt tr.closing td{height:auto;padding:5px 6px}
.ozk-rpt.recv-rpt .recv-foot{margin:6px 0 0;font-size:9.5px}
@media print{.ozk-rpt.recv-rpt{padding:0!important}.ozk-rpt.recv-rpt .recv-page{padding:${RECEIVABLES_PRINT_PADDING_MM.top}mm ${RECEIVABLES_PRINT_PADDING_MM.side}mm 0}}
</style>`;

// هندسة صفحة A4 لكل مسار (راجع inventoryPageGeometry للمسار canvas):
//  - print: @page{margin:0} وحشوة الورقة 10mm/9mm ⇒ منطقة 192mm × 277mm.
//  - canvas: html2pdf بهامش 8mm يرصف بعرض 733px وورقة ≈1061px، وحشوة .ozk-rpt (6px 10px).
function receivablesPageGeometry(mode) {
  if (mode === "canvas") return inventoryPageGeometry("canvas");
  const pxPerMm = 96 / 25.4;
  const p = RECEIVABLES_PRINT_PADDING_MM;
  return { contentWidthPx: (210 - p.side * 2) * pxPerMm, pageHeightPx: (297 - p.top - p.bottom) * pxPerMm };
}

function receivablesAccountSection(item) {
  const cls = String(item?.accountClass || "").trim();
  if (cls) return cls === "customer" ? "customer" : cls === "supplier" ? "supplier" : "other";
  return item?.isSupplier === true ? "supplier" : "customer";
}

// المبلغ للعرض فقط: الدولار $ قبل الرقم بمنزلتين كحد أقصى، والليرة بلا كسور بعد الرقم،
// والإشارة قبل كل شيء. dir="ltr" يعزل المقطع فلا يقلب خوارزم الاتجاه ترتيبه.
// whole: حسابات الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19) عبر formatCustomerUsd؛ الموردون والحسابات الأخرى
// والليرة على الصياغة القديمة نفسها.
function receivablesMoney(amount, currency = "$", { whole = false } = {}) {
  const value = Number(amount || 0);
  const usd = !currency || currency === "$";
  // بلا المحرك (ملف لم يُحمَّل) تبقى الصياغة القديمة حرفياً، لا formatMoney.
  if (usd && whole && globalThis.ozkCustomerUsdMoney) {
    const t = formatCustomerUsd(value);
    return t.startsWith("-") ? `-$${t.slice(1)}` : `$${t}`;
  }
  const abs = Math.abs(value);
  const cents = usd && Math.round(abs * 100) % 100 !== 0;
  const digits = new Intl.NumberFormat("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 }).format(abs);
  const sign = value < 0 && /[1-9]/.test(digits) ? "-" : "";
  return usd ? `${sign}$${digits}` : `${sign}${digits} ${currency}`;
}

// المقطع كله LTR معزول («-2,000 ل.س.» و«-$1,121.50»): الإشارة أقصى اليسار ملاصقة للرقم،
// فلا تلتصق برمز العملة العربي فتُقرأ «2,000-». رمز الليرة نفسه معزول RTL داخله.
function receivablesMoneyHtml(amount, currency, cls = "", { whole = false } = {}) {
  const text = receivablesMoney(amount, currency, { whole });
  const usd = !currency || currency === "$";
  const number = usd ? text : text.slice(0, text.length - String(currency).length - 1);
  return `<span class="amt${cls ? ` ${cls}` : ""}" dir="ltr">${escapeHtml(number)}${usd ? "" : ` <span dir="rtl">${escapeHtml(currency)}</span>`}</span>`;
}

// أسطر الخلية: المدة، ثم التاريخ بخط أصغر. الحساب ذو الدورين يحمل سطراً موسوماً لكل دور.
function receivablesActivityLines(row, extraHtml = "") {
  const dated = row.state === "ok" || row.state === "future";
  // الوسم بخط عريض بلا نقطتين: html2canvas (PDF الهاتف) يقلب النقطتين إلى أول السطر.
  return `<span class="ln">${row.tagged ? `<span class="tag">${escapeHtml(row.tag)}</span> ` : ""}${escapeHtml(row.label)}</span>`
    + (dated ? `<span class="dt" dir="ltr">${escapeHtml(String(row.value).slice(0, 10))}</span>` : "")
    + extraHtml;
}

// قيمة آخر دفعة (en000 بعملة الأساس، الدولار دائماً) تُربط بسطر الدور الأساسي وحده،
// وبشرط أن يكون تاريخها هو نفسه تاريخ ذلك السطر — فلا يُطبع مبلغ تحت تاريخ دفعة أخرى.
function receivablesPaymentCellHtml(item, withActivity) {
  const amount = customerLastPaymentAmount(item);
  const paidOn = String(customerLastPaymentDate(item) || "").slice(0, 10);
  const whole = customerUsdWholeApplies(item);
  const amountHtml = amount > 0 ? `<span class="pay-amt" dir="ltr">${escapeHtml(receivablesMoney(amount, "$", { whole }))}</span>` : "";
  if (!withActivity) {
    if (!paidOn) return `<span class="ln">لا توجد دفعات</span>`;
    const cell = lastActivityCell(paidOn, "لا توجد دفعات", true);
    return receivablesActivityLines({ ...cell, value: paidOn, tagged: false }, amountHtml);
  }
  const rows = customerLastActivity(item, true).payment;
  return rows.map((row, index) => {
    const matches = index === 0 && amountHtml && (row.state === "ok" || row.state === "future")
      && String(row.value).slice(0, 10) === paidOn;
    return receivablesActivityLines(row, matches ? amountHtml : "");
  }).join("");
}

function receivablesInvoiceCellHtml(item, withActivity) {
  if (!withActivity) return `<span class="ln muted">بانتظار المزامنة</span>`;
  return customerLastActivity(item, true).invoice.map((row) => receivablesActivityLines(row, receivablesInvoiceAmountHtml(item, row))).join("");
}

// قيمة آخر فاتورة تحت تاريخها (طلب عمر 2027-01-02): صافية بالدولار ومن المستند نفسه صاحب التاريخ. غير معروفة ⇒ لا سطر.
function receivablesInvoiceAmountHtml(item, row) {
  const amount = Number(row.amount);
  if (!(amount > 0) || (row.state !== "ok" && row.state !== "future")) return "";
  return `<span class="pay-amt" dir="ltr">${escapeHtml(receivablesMoney(amount, "$", { whole: customerUsdWholeApplies(item) }))}</span>`;
}

const RECEIVABLES_CLASS_LABELS = { employee: "حساب موظف", asset: "حساب أصل", expense: "حساب مصروف", revenue: "حساب إيراد", cost: "حساب تكلفة", goods: "حساب بضاعة", other: "حساب آخر" };

const RECEIVABLES_TABLES = {
  customer: {
    title: "أرصدة الزبائن", nameHead: "اسم الزبون", balanceHead: "مدين (عليه)", unit: "زبون",
    normal: (amount) => amount > 0, normalLabel: "زبائن مدينون (عليهم)",
    oppositeTitle: "زبائن لهم رصيد", oppositeNote: "دائن (له) — الإشارة السالبة تعني أن الرصيد لهم", oppositeTone: "cred", oppositeLabel: "زبائن لهم رصيد (دائن)"
  },
  supplier: {
    title: "أرصدة الموردين", nameHead: "اسم المورد", balanceHead: "دائن (له)", unit: "مورد",
    normal: (amount) => amount < 0, normalLabel: "موردون دائنون (لهم)",
    oppositeTitle: "موردون عليهم رصيد", oppositeNote: "مدين (عليه) — الإشارة السالبة تعني أن الرصيد عليهم", oppositeTone: "deb", oppositeLabel: "موردون عليهم رصيد (مدين)"
  },
  other: {
    title: "حسابات أخرى", nameHead: "اسم الحساب", balanceHead: "الرصيد", unit: "حساب",
    normal: () => true, normalLabel: "حسابات أخرى"
  }
};

// نموذج التقرير بلا DOM: الجداول بصفوفها (بيانات/عنوان قسم/إجمالي) جاهزة HTML، والأرقام
// المحاسبية معها (`amount` بعملة الصف، مع `currency`) كي تُطابَق في الفحوص.
function receivablesReportModel(items, mode = "print") {
  // PDF الهاتف (html2canvas): pinArabicSpacesForCanvas يثبّت المسافات العربية فلا يلتف
  // الاسم ويفيض فوق عمود الرصيد، وpdfArWrap (<wbr>) أسقط المسافة بين الكلمات في هذا الجدول
  // («ابو جادفطوم»). كل كلمة كتلة inline-block بهامش بدل المسافة: يلتف السطر بين الكتل،
  // ولا مسافة نصية يُسقطها الرسم.
  const text = (value) => (mode === "canvas"
    ? String(value ?? "").trim().split(/\s+/).filter(Boolean).map((word) => `<span class="w">${escapeHtml(word)}</span>`).join("")
    : escapeHtml(value));
  const groups = receivablesReportGroups(items);
  const totals = customerBalanceTotals(groups.base);
  const withActivity = customerReportHasLastActivity();
  const entries = [
    ...groups.base.map((item) => ({ item, amount: customerBalance(item), currency: "$" })),
    ...groups.native.map(({ item, amount, currency }) => ({ item, amount, currency }))
  ];
  const currencyOrder = (c) => (c === "$" ? "" : c);
  const tables = ["customer", "supplier", "other"].map((key) => {
    const spec = RECEIVABLES_TABLES[key];
    const own = entries.filter((e) => receivablesAccountSection(e.item) === key);
    if (!own.length) return null;
    // عرض الرصيد بالنسبة لعنوان العمود: عمود «دائن (له)» للموردين يُظهر الدائن موجباً.
    const shown = (e) => (key === "supplier" ? -e.amount : e.amount);
    const blocks = [];
    let seq = 0;
    const totalsOut = [];
    const pushPart = (list, opposite) => {
      if (!list.length) return;
      if (opposite) blocks.push({ kind: "sub", html: `<tr class="sub sub-${spec.oppositeTone}"><td colspan="6">${escapeHtml(spec.oppositeTitle)} (${escapeHtml(list.length)} ${escapeHtml(spec.unit)}) <small>${escapeHtml(spec.oppositeNote)}</small></td></tr>` });
      const currencies = [...new Set(list.map((e) => e.currency))].sort((a, b) => currencyOrder(a).localeCompare(currencyOrder(b)));
      currencies.forEach((currency) => {
        const rows = list.filter((e) => e.currency === currency)
          .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
        // فاصل صريح قبل حسابات كل عملة غير الدولار، فلا تُقرأ أرقامها امتداداً لعمود الدولار.
        if (currency !== "$") blocks.push({ kind: "sub", html: `<tr class="sub sub-ccy"><td colspan="6">حسابات بـ${escapeHtml(currency)} (${escapeHtml(rows.length)} ${escapeHtml(spec.unit)}) <small>الرصيد بعملة الحساب، وقيمة آخر فاتورة وآخر دفعة بالدولار</small></td></tr>` });
        rows.forEach((e) => {
          seq += 1;
          const value = shown(e);
          const tone = e.amount > 0 ? "deb" : "cred";
          // زبائن الدولار بلا كسور (طلب عمر 2026-12-19)؛ الموردون والحسابات الأخرى والليرة كما كانت.
          const whole = key === "customer" && currency === "$";
          blocks.push({
            kind: "row",
            name: String(e.item.name || ""),
            amount: e.amount,
            currency,
            html: `<tr><td class="n">${escapeHtml(seq)}</td><td class="nm">${text(e.item.name || "")}${key === "other" ? `<span class="nature">${escapeHtml(RECEIVABLES_CLASS_LABELS[e.item.accountClass] || "حساب")}</span>` : ""}</td>`
              + `<td class="${tone}">${receivablesMoneyHtml(value, currency, "", { whole })}${key === "other" ? `<span class="nature">${e.amount > 0 ? "مدين (عليه)" : "دائن (له)"}</span>` : ""}</td>`
              + `<td>${receivablesInvoiceCellHtml(e.item, withActivity)}</td>`
              + `<td>${receivablesPaymentCellHtml(e.item, withActivity)}</td><td class="notes"></td></tr>`
          });
        });
        const sum = rows.reduce((acc, e) => acc + shown(e), 0);
        const raw = rows.reduce((acc, e) => acc + e.amount, 0);
        const label = `الإجمالي ${currency === "$" ? "بالدولار" : `بـ${currency}`}`;
        const detail = `${opposite ? spec.oppositeLabel : spec.normalLabel} (${rows.length} ${spec.unit})`;
        totalsOut.push({ opposite, currency, count: rows.length, amount: raw });
        blocks.push({
          kind: "total",
          html: `<tr class="closing"><td></td><td>${text(label)}</td><td class="${raw > 0 ? "deb" : "cred"}">${receivablesMoneyHtml(sum, currency, "", { whole: key === "customer" && currency === "$" })}</td><td colspan="3">${text(detail)}</td></tr>`
        });
      });
    };
    pushPart(own.filter((e) => spec.normal(e.amount)), false);
    pushPart(own.filter((e) => !spec.normal(e.amount)), true);
    return { key, spec, count: own.length, blocks, totals: totalsOut };
  }).filter(Boolean);

  const totalDebit = totals.totalDebitBalance;
  const totalCredit = Math.abs(totals.totalCreditBalance);
  const nativeCards = [...groups.nativeTotals].map(([currency, t]) =>
    `<div class="rcard"><div class="v red">${receivablesMoneyHtml(t.debit - t.credit, currency)}</div><div class="l">صافي حسابات ${escapeHtml(currency)} بعملتها (مدين ${escapeHtml(t.debitCustomers)} · دائن ${escapeHtml(t.creditCustomers)})</div></div>`);
  const cards = [
    `<div class="rcard"><div class="v red" dir="ltr">${escapeHtml(receivablesMoney(totalDebit))}</div><div class="l">إجمالي المدين بالدولار — مستحق لنا (${escapeHtml(totals.debitCustomers)} حساب)</div></div>`,
    `<div class="rcard"><div class="v green" dir="ltr">${escapeHtml(receivablesMoney(totalCredit))}</div><div class="l">إجمالي الدائن بالدولار — لهم عندنا (${escapeHtml(totals.creditCustomers)} حساب)</div></div>`,
    `<div class="rcard"><div class="v gold" dir="ltr">${escapeHtml(receivablesMoney(totalDebit - totalCredit))}</div><div class="l">صافي الذمم بالدولار لصالحنا</div></div>`,
    ...nativeCards
  ];
  const settledNote = groups.settled
    ? `${escapeHtml(groups.settled)} حساب بعملة غير الدولار مسدَّد بعملته (أقل من ${escapeHtml(RECEIVABLES_NATIVE_SETTLED_BELOW)} بعملة الحساب) فلا يُعرض ذمة؛ الباقي عليه بالدولار فرق صرف فقط. `
    : "";
  const footHtml = `<p class="muted recv-foot">${settledNote}قيمة آخر فاتورة وآخر دفعة بالدولار دائماً. خانة «ملاحظات» فارغة عمداً للكتابة اليدوية.</p>`;
  return {
    tables,
    rowCount: entries.length,
    totals: { totalDebit, totalCredit, net: totalDebit - totalCredit, debitAccounts: totals.debitCustomers, creditAccounts: totals.creditCustomers, nativeTotals: groups.nativeTotals },
    cardsHtml: `<div class="cards" style="--recv-cards:${cards.length}">${cards.join("")}</div>`,
    footHtml
  };
}

function receivablesTableHead(table, continued) {
  const s = table.spec;
  return `<div class="sec">${escapeHtml(s.title)} <small>(${escapeHtml(table.count)} ${escapeHtml(s.unit)})${continued ? " — تابع" : ""}</small></div>`
    + `<table><colgroup><col style="width:4.5%"><col style="width:20%"><col style="width:14%"><col style="width:14%"><col style="width:15.5%"><col style="width:32%"></colgroup>`
    + `<thead><tr><th>#</th><th>${escapeHtml(s.nameHead)}</th><th>${escapeHtml(s.balanceHead)}</th><th>آخر فاتورة</th><th>آخر دفعة</th><th>ملاحظات</th></tr></thead>`;
}

function receivablesPageHead(pageIndex, pageCount) {
  return `<div class="rhead"><div style="display:flex;align-items:center;gap:8px"><img src="public/icons/ozk-logo-2026-lockup.png" class="rlogo" alt="OZK" onerror="this.style.display='none'"><div class="brand">OZK TOBACCO<small>تقرير الذمم الإجمالي</small></div></div>
      <div class="rtitle"><h2>الذمم</h2><span>بتاريخ ${escapeHtml(todayIsoDate())} · صفحة ${escapeHtml(pageIndex + 1)} من ${escapeHtml(pageCount)}</span></div></div>`;
}

// يقيس كل كتلة بعرض الصفحة الحقيقي. null بلا DOM (الفحوص)، فيُقدَّر بعدد الأسطر.
function measureReceivablesBlocks(model, geometry) {
  if (typeof document === "undefined" || !document.body) return null;
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = `position:fixed;left:-10000px;top:0;width:${geometry.contentWidthPx}px;visibility:hidden;pointer-events:none`;
  probe.innerHTML = `${REPORT_STYLE}${RECEIVABLES_REPORT_STYLE}<div class="ozk-rpt recv-rpt" style="padding:0"><section class="recv-page" style="padding:0">
    ${receivablesPageHead(0, 1)}${model.cardsHtml}
    ${model.tables.map((t, i) => `<div data-probe-table="${i}">${receivablesTableHead(t, false)}<tbody>${t.blocks.map((b) => b.html).join("")}</tbody></table></div>`).join("")}
    ${model.footHtml}</section></div>`;
  document.body.appendChild(probe);
  try {
    const outer = (el) => {
      if (!el) return 0;
      const st = getComputedStyle(el);
      return el.getBoundingClientRect().height + (parseFloat(st.marginTop) || 0) + (parseFloat(st.marginBottom) || 0);
    };
    const tables = model.tables.map((t, i) => {
      const wrap = probe.querySelector(`[data-probe-table="${i}"]`);
      const rows = [...wrap.querySelectorAll("tbody > tr")].map((tr) => tr.getBoundingClientRect().height);
      const theadPx = wrap.querySelector("thead").getBoundingClientRect().height;
      return { titlePx: outer(wrap.querySelector(".sec")), theadPx, rows };
    });
    if (tables.some((t, i) => t.rows.length !== model.tables[i].blocks.length || t.rows.some((h) => !(h > 0)))) return null;
    return { headPx: outer(probe.querySelector(".rhead")), cardsPx: outer(probe.querySelector(".cards")), footPx: outer(probe.querySelector(".recv-foot")), tables };
  } finally {
    probe.remove();
  }
}

function receivablesEstimatedBlocks(model) {
  return {
    headPx: 50, cardsPx: 60, footPx: 20,
    tables: model.tables.map((t) => ({ titlePx: 22, theadPx: 24, rows: t.blocks.map((b) => (b.kind === "row" ? 44 : 26)) }))
  };
}

// تعبئة جشعة بترتيب ثابت: كل صف كاملاً في الورقة الحالية إن اتّسع، وإلا ورقة جديدة يتكرر
// فيها رأس الجدول. عنوان قسم فرعي لا يبقى آخر ما في الورقة (يلتصق بصفه الأول)، وجدول
// لا يبدأ في ذيل ورقة لا تتسع لعنوانه ورأسه وصفه الأول. صف أطول من ورقة كاملة يأخذ
// ورقته وحده (لا يُقسَّم).
function receivablesPackPages(model, measured, pageHeightPx, reserveLastPx = 0) {
  const pages = [];
  let page = null;
  let used = 0;
  const limit = (index) => pageHeightPx - measured.headPx - (index === 0 ? measured.cardsPx : 0) - RECEIVABLES_PAGE_SAFETY_PX;
  const newPage = () => {
    if (page) page.used = used;
    page = { chunks: [], used: 0, dataRows: 0 };
    pages.push(page);
    used = 0;
  };
  newPage();
  model.tables.forEach((table, ti) => {
    const m = measured.tables[ti];
    let chunk = null;
    const openChunk = (continued) => {
      chunk = { table, continued, blocks: [] };
      page.chunks.push(chunk);
      used += m.titlePx + m.theadPx;
    };
    table.blocks.forEach((block, bi) => {
      const h = m.rows[bi];
      // عنوان قسم فرعي يحتاج مكان صفه التالي معه.
      let need = h;
      for (let k = bi; table.blocks[k]?.kind === "sub" && k + 1 < table.blocks.length; k += 1) need += m.rows[k + 1];
      const head = chunk ? 0 : m.titlePx + m.theadPx;
      if (used + head + need > limit(pages.length - 1) && (used > 0)) {
        newPage();
        chunk = null;
      }
      if (!chunk) openChunk(bi > 0);
      chunk.blocks.push(block);
      if (block.kind === "row") page.dataRows += 1;
      used += h;
    });
  });
  page.used = used;
  // استغلال كامل ارتفاع الورقة: الفراغ الباقي (أقل من صف) يُوزَّع حشوةً على صفوف الورقة،
  // فيزيد مكان الكتابة اليدوية بدل بياض في ذيلها. الأخيرة تبقى كما هي (فيها التذييل).
  pages.forEach((p, index) => {
    const spare = limit(index) - p.used;
    p.rowExtraPx = index < pages.length - 1 && p.dataRows > 0 && spare > 0
      ? Math.min(24, Math.floor(spare / p.dataRows)) : 0;
  });
  // سطر التذييل على الورقة الأخيرة؛ إن لم يتّسع تُعاد التعبئة بحجزه من الأخيرة.
  return { pages, fits: used + measured.footPx + reserveLastPx <= limit(pages.length - 1) };
}

function receivablesReportPages(model, mode) {
  const geometry = receivablesPageGeometry(mode);
  const measured = measureReceivablesBlocks(model, geometry) || receivablesEstimatedBlocks(model);
  let packed = receivablesPackPages(model, measured, geometry.pageHeightPx);
  if (!packed.fits) {
    // حجز التذييل من كل ورقة يضمن اتّساعه حيثما انتهت التعبئة؛ يكلّف أسطراً لا ورقة.
    packed = receivablesPackPages(model, { ...measured, headPx: measured.headPx + measured.footPx }, geometry.pageHeightPx);
  }
  return packed.pages;
}

function receivablesPdfMarkup(mode = "print") {
  const model = receivablesReportModel(latestCustomerBalanceItems(), mode);
  if (!model.tables.length) {
    return `${REPORT_STYLE}${RECEIVABLES_REPORT_STYLE}<div class="ozk-rpt recv-rpt"><section class="recv-page">${receivablesPageHead(0, 1)}${model.cardsHtml}<p class="muted">لا يوجد زبائن أصحاب أرصدة</p>${model.footHtml}</section></div>`;
  }
  const pages = receivablesReportPages(model, mode);
  const body = pages.map((page, index) => `<section class="recv-page"${page.rowExtraPx ? ` style="--recv-row-extra:${page.rowExtraPx}px"` : ""}>
    ${receivablesPageHead(index, pages.length)}
    ${index === 0 ? model.cardsHtml : ""}
    ${page.chunks.map((chunk) => `${receivablesTableHead(chunk.table, chunk.continued)}<tbody>${chunk.blocks.map((b) => b.html).join("")}</tbody></table>`).join("")}
    ${index === pages.length - 1 ? model.footHtml : ""}
  </section>`).join("");
  // @page بلا هوامش يحمله المستند نفسه (يتلو @page 10mm في وثيقة exportReportPdf فيغلبه)،
  // فلا يتغيّر شيء لبقية التقارير. الهامش الآمن حشوة كل ورقة (RECEIVABLES_PRINT_PADDING_MM).
  const pageRule = mode === "print" ? "<style>@page{size:A4 portrait;margin:0}</style>" : "";
  return `${pageRule}${REPORT_STYLE}${RECEIVABLES_REPORT_STYLE}<div class="ozk-rpt recv-rpt">${body}</div>`;
}

async function exportReceivablesPdf() {
  const items = latestCustomerBalanceItems();
  if (!items.length) {
    setNotice("error", "لا توجد أرصدة زبائن لإنشاء التقرير.");
    render();
    return;
  }
  // التوزيع يقيس النص في مستند التطبيق: القياس بخط احتياطي ثم الطباعة بـCairo يغيّر الالتفاف.
  if (typeof OZK_FONT !== "undefined") await OZK_FONT.ready();
  const exported = await exportReportPdf(
    receivablesPdfMarkup(isHandheldDevice() ? "canvas" : "print"),
    { docType: "receivables_report", meta: { date: todayIsoDate() } }
  );
  if (exported) setNotice("success", "تم تجهيز تقرير الذمم PDF.");
  render();
}

// محرّك تحويل PDF (html2canvas) يسقط المسافات بين الكلمات العربية أحياناً —
// نحوّل المسافات العادية لمسافات ثابتة (nbsp) لتبقى ظاهرة في التقرير.
function pdfAr(s) {
  return String(s == null ? "" : s).replace(/ /g, " ");
}

// مثل pdfAr لكن **قابل للالتفاف**، ويعيد HTML مهرَّباً جاهزاً. المسافة الثابتة
// وحدها لا تنكسر أبداً، فالاسم الأطول من خليته (عرضها ثابت بـtable-layout:fixed)
// كان يفيض فوق العمود المجاور ويتراكب معه — قِيس بأسماء النشرة الحقيقية: «كابتن
// بلاك كور ازرق جديد — مع قداحات» يفيض 34px فوق عمودَي الكمية والحالة.
// <wbr> بعد كل مسافة ثابتة يعيد فرصة الكسر بين الكلمات من غير أن يعيد المسافة
// العادية التي يسقطها html2canvas، فيبقى الحرف ظاهراً على المسارين.
// لا كسر بين مسافة ورقم يليها («بلاك 11»، «قداحات 1»): <wbr> هناك يقسم العقدة
// النصية عند تبدّل الاتجاه فيسقط html2canvas المسافة («بلاك11») — قِيس على مسار
// الهاتف — والرقم يبقى ملتصقاً بكلمته قبله وهو المطلوب أصلاً.
function pdfArWrap(s) {
  return escapeHtml(pdfAr(s)).replace(/\u00a0(?![0-9\u0660-\u0669])/g, "\u00a0<wbr>");
}

// كمية الصنف بالوحدة الكبرى (كرتونة/شرحة/طرد): نفضّل stockQtyUnit2 المحسوبة جاهزةً في
// مزامنة الأمين، وإلا نقسم كمية الكروز على معامل الوحدة.
function itemQtyUnit2(it) {
  const direct = Number(it?.stockQtyUnit2);
  const q = itemQty(it);
  if (Number.isFinite(direct) && (direct > 0 || q <= 0)) return direct;
  const f = Number(it?.unit2Factor || 0);
  return roundPrice(f > 0 ? q / f : q);
}

// كمية الصنف بصيغة التاجر: كراتين كاملة + الباقي كروزاً («10 كرتونة و21 كروز») بدل
// الكسور العشرية المربكة («10.42 كرتونة»). الكميات السالبة (جرد بالسالب) تُعرض بإشارتها.
function formatQtyCartons(it) {
  const q = Number(it?.stockQty ?? itemQty(it)) || 0;
  const f = Number(it?.unit2Factor || 0);
  const u1 = String(it?.unit1Name || "").trim();
  const u2 = String(it?.unit2Name || "").trim();
  // بلا عامل (> 1) الكمية بالوحدة الأولى نفسها، فلا تُسمّى «كرتونة».
  if (!(f > 1) || !u2) return `${formatMoney(roundPrice(q))} ${u1 || u2}`.trim();
  const sign = q < 0 ? "−" : "";
  const abs = Math.abs(q);
  const whole = Math.floor((abs + 1e-9) / f);
  const rem = roundPrice(abs - whole * f);
  if (whole > 0 && rem > 0) return `${sign}${formatMoney(whole)} ${u2} و${formatMoney(rem)} ${u1 || ""}`.trim();
  if (whole > 0) return `${sign}${formatMoney(whole)} ${u2}`;
  return `${sign}${formatMoney(rem)} ${u1 || u2}`.trim();
}

// حالة الصنف كما تحسبها مزامنة الأمين (بحدود المجموعات، مثل: ماستر < 250 كروز = قارب النفاد)
// — لا نعيد حسابها في الموقع كي لا تخالف الأمين.
const INV_STATUS_BADGE = {
  out: '<span class="deb">نافد</span>',
  low: '<span style="color:#8a5a00;font-weight:700">قارب على النفاد</span>',
  stale: '<span class="muted" style="font-weight:700">راكدة</span>',
  review: '<span class="deb">مراجعة جرد</span>',
  active: '<span style="color:#16794f;font-weight:700">متوفّر</span>'
};

// ترتيب مجموعات نشرة الأسعار. صار يخص صفحة «مستودع الامانة» وحدها (inventoryGroupInfo)؛
// تقرير المخزون الرئيسي مرتب حسب حركة المبيعات منذ 2026-12-14 (inventorySalesOrder).
const INVENTORY_GROUP_SEQUENCE = [
  ["غلواز", "جولواز", "gauloises"],
  ["ماستر", "master"],
  ["كابتن بلاك", "captain black"],
  ["اليغانس", "اليجنس", "elegance"],
  ["اوسكار", "oscar"],
  ["تي اس", "ts"],
  ["اختمار"],
  ["اوريس", "auris"],
  ["روز", "rose"],
  ["حمرا", "الحمراء"],
  ["1970"],
  ["يونايتد", "united"],
  ["كينغ دوم", "كينج دوم", "kingdom"],
  ["ولسون", "wilson"],
  ["مانشستر", "manchester"],
  ["نابولي", "napoli"],
  ["مليونير", "millionaire"],
  ["بزنس", "business"],
  ["بارسا", "barca"],
  ["برو", "pro"],
  ["ام تي", "mt"],
  ["اصناف الحره", "حرة", "حره"],
  ["سيغار", "سيناتور", "كلارو"],
  ["فحم"],
  ["ورق"],
  ["معسل", "مزايا", "فاخر", "نخله", "صفوه", "اسطوره"],
  ["فيب", "فيبات"],
  ["قداحات", "قداحه"],
  ["سلفان"]
];

// (منذ 2026-12-14 تخص ترتيب صفحة «مستودع الامانة» وحدها؛ التقرير الرئيسي بحركة المبيعات.)
// مجموعات مثبّتة على الصفحة الأولى دائماً وبهذا الترتيب حرفياً (طلب المالك):
// غلواز، ماستر، كابتن بلاك، اليغانس، كينغ دوم. تُطابَق بنفس منطق inventoryGroupInfo
// (تسامح الهمزات والتاء المربوطة عبر normalizeItemName). ترتيبها هنا هو ترتيب
// ظهورها: تأخذ الرُّتب 0..4 قبل كل المجموعات الأخرى. أربعٌ منها متصدّرة أصلاً في
// INVENTORY_GROUP_SEQUENCE؛ «كينغ دوم» كانت متأخرة (rank 12) فتُرفَّع هنا للمقدمة.
// ملاحظة على المطابقة: label المجموعة يُطابَق بـ haystack.includes(alias) (تضمين
// نصي بعد normalizeItemName)، لا بمساواة تامة. ولابل المجموعة في بيانات الأمين
// مختصرٌ لا يحمل اسم الصنف الكامل: المجموعة «كابتن» (لا «كابتن بلاك») و«كينغ»
// (لا «كينغ دوم») — فالبديل الطويل لا يتضمَّنه label القصير أبداً فتسقط المجموعتان
// من التثبيت (Codex P1 على PR #244). نضيف label الأمين الفعلي «كابتن» و«كينغ»؛
// وهما آمنان لأن لا مجموعة أخرى يتضمَّنهما نصياً («كينت» مثلاً لا يتضمَّن «كينغ»).
const PRIORITY_INVENTORY_GROUPS = [
  ["غلواز", "جولواز", "gauloises"],
  ["ماستر", "master"],
  ["كابتن", "كابتن بلاك", "captain black"],
  ["اليغانس", "اليجنس", "elegance"],
  ["كينغ", "كينغ دوم", "كينج دوم", "kingdom"]
];

function inventoryGroupInfo(it) {
  const label = String(it?.groupName || "مواد بدون مجموعة").trim() || "مواد بدون مجموعة";
  // الترتيب يُحسم من اسم المجموعة (label) وحده لا من اسم الصنف: فأصناف المجموعة
  // الواحدة كانت تنشطر على دلاء ترتيب مختلفة عند مطابقة اسم الصنف (تصادمات مثل
  // «كروز» ↔ «روز»)، فتظهر المجموعة مكرَّرة عبر عدة كتل. حسم الـrank من الـlabel
  // يمنح كل أصناف المجموعة نفس الترتيب فتبقى كتلة واحدة. لا دمج للأصناف — نوحّد
  // رأس المجموعة وترتيبها فقط.
  const haystack = normalizeItemName(label);
  // المجموعات الخمس المثبَّتة تأخذ الرُّتب 0..4 أولاً (وبالترتيب المطلوب).
  const priorityRank = PRIORITY_INVENTORY_GROUPS.findIndex((aliases) =>
    aliases.some((alias) => haystack.includes(normalizeItemName(alias)))
  );
  if (priorityRank >= 0) return { label, rank: priorityRank };
  // بقية المجموعات تحافظ على ترتيبها النسبي في INVENTORY_GROUP_SEQUENCE، لكن بعد
  // المثبَّتة كلها: نزيح رُتبها بمقدار عدد المثبَّتة كي لا تصطدم رتبةُ مجموعة عادية
  // (مثل «اوسكار» rank 4) برتبة مجموعة مثبَّتة (كينغ دوم = 4).
  const base = PRIORITY_INVENTORY_GROUPS.length;
  const seqRank = INVENTORY_GROUP_SEQUENCE.findIndex((aliases) =>
    aliases.some((alias) => haystack.includes(normalizeItemName(alias)))
  );
  return { label, rank: base + (seqRank < 0 ? INVENTORY_GROUP_SEQUENCE.length : seqRank) };
}

function isCriticalFastGroup(it) {
  const text = normalizeItemName(`${it?.groupName || ""} ${it?.name || ""}`);
  return ["ماستر", "master", "غلواز", "جولواز", "gauloises"]
    .some((alias) => text.includes(normalizeItemName(alias)));
}

// التصنيف التشغيلي يعتمد على حركة المبيع لا على رقم ثابت لجميع المواد:
// 30 يوماً أو أقل = قريب من النفاد. الأصناف البطيئة بلا مبيع حديث تبقى «متوفرة»
// ولا تُظلم بتصنيف قريب النفاد. نحتفظ بحد الأمين للماستر والغلواز لأنهما سريعَا الحركة.
function inventoryReportStatus(it, sales, periodDays, hasSalesReport) {
  const rawQty = Number(it?.stockQty || 0);
  const positiveQty = Number(it?.stockQtyPositive || 0);
  if (rawQty <= 0 && positiveQty > 0) return "review";
  if (rawQty <= 0) return "out";
  if (!hasSalesReport) return ["low", "review", "stale"].includes(it?.status) ? it.status : "active";

  const sold = Number(sales.get(normalizeItemName(it?.name || "")) || 0);
  if (sold > 0) {
    const coverageDays = rawQty / (sold / periodDays);
    if (coverageDays <= 30) return "low";
  }
  if (isCriticalFastGroup(it) && it?.status === "low") return "low";
  return "active";
}

const INVENTORY_REPORT_STYLE = `<style>
.ozk-rpt.inventory-rpt{color-scheme:light!important;color:#221808!important;background:#fffdf8!important}
.ozk-rpt.inventory-rpt .inventory-page{background:#fffdf8!important;break-after:page;page-break-after:always}
.ozk-rpt.inventory-rpt .inventory-page:last-child{break-after:auto;page-break-after:auto}
.ozk-rpt.inventory-rpt .rhead{background:#fffdf8!important;margin-bottom:7px;padding-bottom:5px}
.ozk-rpt.inventory-rpt .rhead .brand{font-size:15px}.ozk-rpt.inventory-rpt .rtitle h2{font-size:13px}
.ozk-rpt.inventory-rpt .cards{gap:6px;margin-bottom:7px}.ozk-rpt.inventory-rpt .rcard{background:#f7efd9!important;color:#221808!important;padding:5px 7px}
.ozk-rpt.inventory-rpt .rcard .v{font-size:16px}.ozk-rpt.inventory-rpt .rcard .l{font-size:8.5px}
.ozk-rpt.inventory-rpt .inventory-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;align-items:start;direction:rtl}
.ozk-rpt.inventory-rpt .inventory-column{min-width:0}
.ozk-rpt.inventory-rpt .inventory-group{margin:0 0 5px;break-inside:avoid;page-break-inside:avoid}
.ozk-rpt.inventory-rpt table{font-size:9.2px;table-layout:fixed}
.ozk-rpt.inventory-rpt th{background:#ece1c4!important;color:#221808!important;padding:3px 5px;font-size:8.8px}
.ozk-rpt.inventory-rpt td{background:#fffdf8!important;color:#221808!important;padding:3px 5px;line-height:1.25}
.ozk-rpt.inventory-rpt tr:nth-child(even) td{background:#faf4e6!important}
.ozk-rpt.inventory-rpt .inventory-group-row td{background:#6b4309!important;color:#f4ca62!important;border-color:#b8892a!important;font-weight:900;padding:4px 6px;font-size:10px}
.ozk-rpt.inventory-rpt .inventory-group-row .group-count{float:left;background:#f4ca62;color:#4d2d04;border-radius:999px;padding:1px 7px;font-size:10px}
.ozk-rpt.inventory-rpt .inventory-group-row .group-part{background:#b8892a;color:#fff5dd;border-radius:999px;padding:1px 6px;font-size:9px;font-weight:700}
.ozk-rpt.inventory-rpt .amanat-table{width:100%;direction:rtl}.ozk-rpt.inventory-rpt .amanat-table tr{break-inside:avoid;page-break-inside:avoid}
.ozk-rpt.inventory-rpt .status-low{color:#9a6100!important;font-weight:800}.ozk-rpt.inventory-rpt .status-active{color:#16794f!important;font-weight:800}
@media print{html,body,.ozk-rpt.inventory-rpt,.ozk-rpt.inventory-rpt .inventory-page{background:#fffdf8!important;color:#221808!important}.ozk-rpt.inventory-rpt{padding:0!important}}
</style>`;

// ===== توزيع تقرير المخزون على صفحات A4 (تدفّق بالصفوف بترتيب المبيعات) =====
//
// منذ 2026-12-14 (طلب المالك): التقرير مرتب حسب حركة المبيعات، والمجموعات والأصناف
// تُعرض بالترتيب المحسوب حرفياً. المحرّك القديم كان يضع كل مجموعة كاملة في عمود ويسحب
// مجموعة لاحقة لملء أي فجوة (النظرة الأمامية)، وهذا يكسر ترتيب المبيعات ويترك فراغاً
// أسفل الأعمدة. المحرّك الحالي يملأ العمود الأول ثم الثاني ثم صفحة جديدة صفاً صفاً:
// حين لا تتّسع بقية المجموعة في العمود تُقسَم عند حدّ صف، ويبدأ الجزء التالي في العمود
// أو الصفحة التالية بعنوان المجموعة نفسه مع شارة «متابعة».
//
// القياس حقيقي من DOM بنفس CSS وعرض العمود الفعلي: ارتفاع سطر عنوان المجموعة، وارتفاع
// كل صف صنف (الاسم الطويل يلتفّ سطرين)، و«الزيادة» الثابتة للكتلة (حدود الجدول
// وmargin-bottom). ارتفاع أي جزء = الزيادة + العنوان + مجموع صفوفه، فلا يفترق ما قِيس
// عمّا طُبع. كل جزء يسع عموداً بطبيعته، فيبقى break-inside:avoid على الكتلة صحيحاً ولا
// تخرج صفحة بيضاء.
//
// قواعد التقسيم: لا يبدأ جزء أسفل عمود بأقل من صفّين، ولا يُترك صف واحد وحده في الجزء
// التالي (INVENTORY_MIN_FRAGMENT_ROWS)؛ المجموعة الأقصر من ذلك تنتقل كاملة. لا يُفقد صنف
// ولا يتكرر، والترتيب لا يُخترق أبداً.

// هامش أمان بالبكسل: لا نملأ العمود حتى آخر بكسل كي لا يدفع خطأ تقريب واحد
// سطراً إلى صفحة إضافية شبه فارغة عند الطباعة.
const INVENTORY_PACK_SAFETY_PX = 10;
const INVENTORY_MIN_FRAGMENT_ROWS = 2;

// هندسة صفحة A4 الفعلية لكل مسار تصدير، بنفس نظام الإحداثيات الذي يقيس به DOM:
//  - print (اللابتوب): ورقة الطباعة الأصلية، @page{size:A4;margin:10mm} فتصير
//    منطقة المحتوى 190mm × 277mm، وبـ96dpi تساوي 718.1 × 1046.9 بكسل CSS.
//    حشوة .ozk-rpt صفر هنا (@media print داخل INVENTORY_REPORT_STYLE).
//  - canvas (الهاتف عبر html2pdf): html2pdf **لا** يرسم الحاوية بعرضها (794px).
//    `toContainer()` ينسخ المصدر داخل حاوية بعرض المنطقة الداخلية للصفحة نفسها:
//    194mm (A4 ناقص هامش 8mm لكل جهة) بـ96dpi، أي floor(733.2) = 733px، ثم
//    يقطع الـcanvas صفحاتٍ ارتفاعها floor(عرض × 281/194) ≈ 1061px. قيس فعلياً
//    (pageSize.inner.px = {width:733,height:1062}). حشوة .ozk-rpt (6px 10px) تبقى
//    فعّالة لأن html2canvas يرسم ضمن media=screen لا print، فتُخصم من العرض والارتفاع.
function inventoryPageGeometry(mode) {
  if (mode === "canvas") {
    const innerWidthMm = 210 - 8 * 2;
    const innerHeightMm = 297 - 8 * 2;
    const containerWidthPx = Math.floor(innerWidthMm * 96 / 25.4);
    return {
      contentWidthPx: containerWidthPx - 10 * 2,
      pageHeightPx: Math.floor(containerWidthPx * innerHeightMm / innerWidthMm) - 6 * 2
    };
  }
  const pxPerMm = 96 / 25.4;
  return { contentWidthPx: 190 * pxPerMm, pageHeightPx: 277 * pxPerMm };
}

// المحرّك الوحيد للتعبئة. `segments` بالترتيب النهائي:
//   { group, headerPx, overheadPx, rowPx:[...], start?, end?, continued? }
// والناتج صفحات { columns:[[جزء...],[جزء...]], sizes:[px,px] } وكل جزء
//   { group, start, end, continued, height } — صفوف group.items من start حتى end (بلا end).
// الميزانية: الصفحة الأولى firstPageBudget (بعد بطاقات الملخص) وبقية الصفحات fullBudget،
// ناقص safetyPx، وناقص reservePx على الصفحة reserveIndex (سطر التذييل).
function inventoryFlowPages(segments, options = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const fullBudget = Math.max(0, Number(options.fullBudget) || 0);
  const firstPageBudget = Math.max(0, Number(options.firstPageBudget ?? fullBudget) || 0);
  const safetyPx = Number.isFinite(options.safetyPx) ? Number(options.safetyPx) : 0;
  const reserveIndex = Number.isInteger(options.reserveIndex) ? options.reserveIndex : -1;
  const reservePx = Math.max(0, Number(options.reservePx) || 0);
  const minRows = Math.max(1, Number(options.minRows) || INVENTORY_MIN_FRAGMENT_ROWS);
  const limitFor = (pageIndex) => Math.max(
    0,
    (pageIndex === 0 ? firstPageBudget : fullBudget)
      - safetyPx
      - (pageIndex === reserveIndex ? reservePx : 0)
  );

  const pages = [];
  const pushPage = () => {
    const page = { columns: [[], []], sizes: [0, 0] };
    pages.push(page);
    return page;
  };
  let page = pushPage();
  let column = 0;
  const advance = () => {
    if (column === 0) column = 1;
    else {
      page = pushPage();
      column = 0;
    }
  };

  for (const segment of list) {
    if (!segment) continue;
    const rowPx = Array.isArray(segment.rowPx) ? segment.rowPx : [];
    const end = Number.isInteger(segment.end) ? segment.end : rowPx.length;
    let start = Number.isInteger(segment.start) ? segment.start : 0;
    let continued = Boolean(segment.continued);
    const head = (Number(segment.overheadPx) || 0) + (Number(segment.headerPx) || 0);
    while (start < end) {
      const free = limitFor(pages.length - 1) - page.sizes[column];
      const empty = page.columns[column].length === 0;
      const left = end - start;
      let fit = 0;
      let used = head;
      while (fit < left && used + (Number(rowPx[start + fit]) || 0) <= free + 1e-6) {
        used += Number(rowPx[start + fit]) || 0;
        fit += 1;
      }
      let take = fit;
      if (take < left) {
        // تقسيم: صفّان على الأقل في كل طرف، وإلا تنتقل البقية كاملة للعمود التالي.
        if (left - take < minRows) take = left - minRows;
        if (take < minRows) take = 0;
      }
      let forced = false;
      if (take === 0) {
        if (!empty) {
          advance();
          continue;
        }
        // عمود فارغ لا يسع حتى صفّين: حارس أخير ضد الدوران (صف أطول من عمود كامل).
        take = Math.max(1, Math.min(fit, left));
        forced = true;
      }
      let height = head;
      for (let i = start; i < start + take; i += 1) height += Number(rowPx[i]) || 0;
      page.columns[column].push({ group: segment.group, start, end: start + take, continued, height, forced });
      page.sizes[column] += height;
      start += take;
      continued = true;
      if (start < end) advance();
    }
  }
  return pages;
}

// يعيد أجزاء صفحة إلى مقاطع متصلة (الجزءان المتتاليان من المجموعة نفسها يندمجان).
function inventoryPageSegments(page, metricsOf) {
  const segments = [];
  for (const fragment of [...page.columns[0], ...page.columns[1]]) {
    const last = segments[segments.length - 1];
    if (last && last.group === fragment.group && last.end === fragment.start) {
      last.end = fragment.end;
      continue;
    }
    segments.push({ ...metricsOf(fragment.group), group: fragment.group, start: fragment.start, end: fragment.end, continued: fragment.continued });
  }
  return segments;
}

// الصفحة الأخيرة وحدها غير ممتلئة بطبيعتها؛ بالتعبئة التسلسلية تخرج عموداً طويلاً
// بجانب عمود قصير أو فارغ. نعيد تدفّق محتواها نفسه بسقف عمود أصغر ما يسعها في عمودين،
// فيتوازن العمودان والترتيب كما هو حرفياً. لا يُطبَّق إلا إن قلّل أطول عمود فعلاً.
function inventoryBalanceLastPage(pages, limit, metricsOf) {
  const page = pages[pages.length - 1];
  if (!page) return;
  const current = Math.max(page.sizes[0], page.sizes[1]);
  // محتوى قليل (أقل من ربع عمود) لا يستحق تقسيم مجموعة لأجل التوازن.
  if (current < limit / 4) return;
  const segments = inventoryPageSegments(page, metricsOf);
  const total = page.sizes[0] + page.sizes[1];
  for (let cap = Math.ceil(total / 2); cap < current - 1e-6 && cap <= limit + 1e-6; cap += 2) {
    const trial = inventoryFlowPages(segments, { fullBudget: cap, firstPageBudget: cap, safetyPx: 0 });
    const clean = trial.length === 1
      && trial[0].columns.every((column) => column.every((fragment) => !fragment.forced));
    if (clean) {
      pages[pages.length - 1] = trial[0];
      return;
    }
  }
}

// المسار الاحتياطي (بلا DOM): نفس المحرّك بوحدة «سطر» بدل البكسل. يبقى كي لا ينهار
// التقرير في أي بيئة بلا document.
function inventoryTwoColumnPages(groups, columnCapacity = 48) {
  const segments = (Array.isArray(groups) ? groups : []).map((group) => ({
    group,
    headerPx: 1,
    overheadPx: 0,
    rowPx: (group.items || []).map(() => 1)
  }));
  return inventoryFlowPages(segments, { fullBudget: columnCapacity, firstPageBudget: columnCapacity });
}

// يقيس كل مجموعة كاملة داخل حاوية مخفية بنفس CSS التقرير وبنفس عرض العمود الفعلي:
// سطر العنوان، وكل صف صنف، والزيادة الثابتة للكتلة (حدود الجدول + margin-bottom الذي
// لا يدخل ضمن getBoundingClientRect). يقيس معها رأس الصفحة وبطاقات الملخص وسطر التذييل
// كي تُخصم من ميزانية الصفحات التي تظهر فيها فعلاً. يرجع null بلا DOM.
function measureInventoryReportBlocks(parts, geometry) {
  if (typeof document === "undefined" || !document.body) return null;
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${geometry.contentWidthPx}px;visibility:hidden;pointer-events:none`;
  // نفس بنية الصفحة الحقيقية بالضبط (بما فيها شبكة العمودين وفجوتها) كي يخرج
  // عرض العمود المقيس مطابقاً لعرضه عند التصدير، فيطابق التفاف الأسماء الطويلة.
  probe.innerHTML = `${REPORT_STYLE}${INVENTORY_REPORT_STYLE}
    <div class="ozk-rpt inventory-rpt" style="padding:0">
      <section class="inventory-page">
        ${parts.headHtml}
        ${parts.cardsHtml}
        <div class="inventory-columns">
          <div class="inventory-column" data-probe-groups>${parts.groups.map((group) => parts.renderFragment(group, 0, group.items.length, false)).join("")}</div>
          <div class="inventory-column"></div>
        </div>
        ${parts.footHtml}
      </section>
    </div>`;
  document.body.appendChild(probe);
  try {
    const outerHeight = (element) => {
      if (!element) return 0;
      const style = getComputedStyle(element);
      return element.getBoundingClientRect().height
        + (parseFloat(style.marginTop) || 0)
        + (parseFloat(style.marginBottom) || 0);
    };
    const column = probe.querySelector("[data-probe-groups]");
    const blocks = [...(column ? column.children : [])];
    if (blocks.length !== parts.groups.length) return null;
    const metrics = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      const header = block.querySelector("tr.inventory-group-row");
      const rows = [...block.querySelectorAll("tbody tr:not(.inventory-group-row)")];
      if (!header || rows.length !== parts.groups[index].items.length) return null;
      const headerPx = header.getBoundingClientRect().height;
      const rowPx = rows.map((row) => row.getBoundingClientRect().height);
      const totalPx = outerHeight(block);
      const overheadPx = totalPx - headerPx - rowPx.reduce((sum, value) => sum + value, 0);
      if (![headerPx, totalPx, ...rowPx].every((value) => Number.isFinite(value) && value > 0)) return null;
      metrics.push({ headerPx, overheadPx: Math.max(0, overheadPx), rowPx });
    }
    return {
      metrics,
      headPx: outerHeight(probe.querySelector(".rhead")),
      cardsPx: outerHeight(probe.querySelector(".cards")),
      footPx: outerHeight(probe.querySelector(".inventory-page > p.muted"))
    };
  } finally {
    probe.remove();
  }
}

// يبني صفحات التقرير النهائية: `parts.groups` بالترتيب النهائي، و`parts.renderFragment`
// (group, start, end, continued) يبني HTML الجزء. كل جزء في الناتج يحمل html جاهزاً.
function inventoryReportPages(parts, mode) {
  const groups = Array.isArray(parts.groups) ? parts.groups.filter((group) => group.items && group.items.length) : [];
  const withHtml = (pages) => pages.map((page) => ({
    ...page,
    columns: page.columns.map((column) => column.map((fragment) => ({
      ...fragment,
      html: parts.renderFragment(fragment.group, fragment.start, fragment.end, fragment.continued)
    })))
  }));
  const geometry = inventoryPageGeometry(mode);
  const measured = measureInventoryReportBlocks({ ...parts, groups }, geometry);
  if (!measured) return withHtml(inventoryTwoColumnPages(groups));

  const metricsByGroup = new Map(groups.map((group, index) => [group, measured.metrics[index]]));
  const metricsOf = (group) => metricsByGroup.get(group);
  const segments = groups.map((group) => ({ group, ...metricsOf(group) }));
  const fullBudget = geometry.pageHeightPx - measured.headPx;      // الرأس يتكرر بكل صفحة
  const firstPageBudget = fullBudget - measured.cardsPx;           // البطاقات بالصفحة الأولى وحدها
  const base = { fullBudget, firstPageBudget, safetyPx: INVENTORY_PACK_SAFETY_PX };
  const limitOfPage = (pageIndex) =>
    Math.max(0, (pageIndex === 0 ? firstPageBudget : fullBudget) - INVENTORY_PACK_SAFETY_PX);
  const footerFits = (layout) => {
    const lastIndex = layout.length - 1;
    const tallest = Math.max(layout[lastIndex].sizes[0], layout[lastIndex].sizes[1]);
    return tallest + measured.footPx <= limitOfPage(lastIndex) + 1e-6;
  };

  // سطر التذييل يظهر بالصفحة الأخيرة وحدها، ولا نعرف رقمها قبل التوزيع. نحجزه على
  // الصفحة التي صارت فعلاً أخيرة؛ إن تغيّر عدد الصفحات بالحجز نعيد بالفهرس الجديد، وعند
  // أي دورة نحجزه من كل الصفحات (صفحة إضافية أهون من فيضان أو رقم صفحات كاذب).
  let pages = inventoryFlowPages(segments, base);
  if (!footerFits(pages)) {
    const candidates = [];
    const tried = new Set();
    for (;;) {
      const reserveIndex = pages.length - 1;
      if (tried.has(reserveIndex)) break;
      tried.add(reserveIndex);
      const next = inventoryFlowPages(segments, { ...base, reserveIndex, reservePx: measured.footPx });
      candidates.push(next);
      if (next.length - 1 === reserveIndex && footerFits(next)) break;
      pages = next;
    }
    candidates.push(inventoryFlowPages(segments, {
      fullBudget: fullBudget - measured.footPx,
      firstPageBudget: firstPageBudget - measured.footPx,
      safetyPx: INVENTORY_PACK_SAFETY_PX
    }));
    // أقل الصفحات بين التخطيطات التي يسع فيها التذييل صفحتها الأخيرة فعلاً؛ والحجز من كل
    // الصفحات (آخر مرشح) يسعه حتماً.
    pages = candidates.filter(footerFits).sort((a, b) => a.length - b.length)[0]
      || candidates[candidates.length - 1];
  }

  // قاعدة صريحة: لا تُخرَج صفحة تقرير بلا جزء واحد على الأقل.
  const filled = pages.filter((page) => page.columns[0].length > 0 || page.columns[1].length > 0);
  pages = filled.length ? filled : pages.slice(0, 1);

  const lastIndex = pages.length - 1;
  inventoryBalanceLastPage(pages, Math.max(0, limitOfPage(lastIndex) - measured.footPx), metricsOf);
  return withHtml(pages);
}

// ===== صفحة «مستودع الامانة» المستقلة داخل تقرير المخزون =====
//
// «مستودع الامانة» مستبعد من تقرير المخزون الرئيسي ومن كل ما يُشتق منه منذ PR #292
// (tools/ameen-stock-query.sql وtools/push-item-details.ps1)، ولا يتغيّر ذلك هنا.
// هذه الصفحة/الورقة عرض وجرد منفصل فقط: أرقامها من تقرير المستودع نفسه
// (ameen_warehouse_stock_reports) مختاراً بالـGUID لا بالاسم، ولا تدخل أي ملخص أو
// إجمالي أو بطاقة أو ورقة للتقرير الرئيسي. من التقرير الرئيسي نقرأ اسم المجموعة
// ووحدة الكرتونة للعرض فقط — لا كمية.
const AMANAT_WAREHOUSE_GUID = "CA3BACBB-87FE-4826-B051-CAC335CDB670";
const AMANAT_WAREHOUSE_TITLE = "مستودع الامانة";
const AMANAT_SHEET_HEADERS = ["رقم الصنف", "اسم الصنف", "المجموعة", "الكمية", "الوحدة"];

function isAmanatWarehouseKey(key) {
  return String(key || "").trim().toUpperCase() === AMANAT_WAREHOUSE_GUID;
}

// يختار تقرير الامانة من تقارير المستودعات ويرجع أصنافه ذات الكمية غير الصفرية،
// مرتبة بترتيب مجموعات تقرير المخزون. null = لم يصل تقرير لهذا المستودع (لا نخترع صفراً).
function amanatWarehouseSheet(warehouseReports, mainItems = []) {
  const report = (Array.isArray(warehouseReports) ? warehouseReports : [])
    // separate: علامة الناشر على المستودع المستبعد، أياً كان اسمه أو رقمه في شركة السنة النشطة.
    .find((r) => r?.summary?.separate === true || isAmanatWarehouseKey(r?.summary?.warehouseKey));
  if (!report) return null;
  const metaByGuid = new Map();
  const metaByName = new Map();
  for (const it of Array.isArray(mainItems) ? mainItems : []) {
    const meta = {
      groupName: String(it?.groupName || "").trim(),
      unit2Name: String(it?.unit2Name || "").trim(),
      unit2Factor: Number(it?.unit2Factor || 0)
    };
    const guid = String(it?.itemGuid || "").trim().toUpperCase();
    if (guid) metaByGuid.set(guid, meta);
    const nameKey = normalizeItemName(it?.name || "");
    if (nameKey && !metaByName.has(nameKey)) metaByName.set(nameKey, meta);
  }
  const items = (Array.isArray(report.items) ? report.items : [])
    .map((it) => {
      const name = String(it?.itemName || it?.item_name || "").trim();
      const qty = Number(it?.qty ?? 0);
      const meta = metaByGuid.get(String(it?.itemGuid || "").trim().toUpperCase())
        || metaByName.get(normalizeItemName(name))
        || {};
      const group = inventoryGroupInfo({ groupName: meta.groupName });
      return {
        itemNumber: String(it?.itemNumber ?? it?.item_number ?? "").trim(),
        name,
        groupLabel: group.label,
        groupRank: group.rank,
        qty: Number.isFinite(qty) ? qty : 0,
        unit1Name: String(it?.unitName || it?.unit_name || "").trim(),
        unit2Name: meta.unit2Name || "",
        unit2Factor: meta.unit2Factor || 0
      };
    })
    .filter((it) => it.name && it.qty !== 0)
    .sort((a, b) =>
      a.groupRank - b.groupRank ||
      String(a.groupLabel).localeCompare(String(b.groupLabel), "ar") ||
      a.name.localeCompare(b.name, "ar")
    );
  return {
    warehouseName: String(report.summary?.warehouseName || AMANAT_WAREHOUSE_TITLE),
    generatedAt: report.summary?.generated_at || report.created_at || null,
    items
  };
}

// صفوف ورقة Excel المستقلة. `result` = { sheet, error } من loadAmanatWarehouseSheet.
function amanatSheetRows(result) {
  const sheet = result?.sheet || null;
  if (!sheet) {
    return [[result?.error
      ? `تعذّر جلب تقرير ${AMANAT_WAREHOUSE_TITLE}: ${result.error}`
      : `لم يصل تقرير ${AMANAT_WAREHOUSE_TITLE} بعد.`]];
  }
  if (!sheet.items.length) return [AMANAT_SHEET_HEADERS, [`لا يوجد مخزون في ${AMANAT_WAREHOUSE_TITLE} حالياً.`]];
  return [
    AMANAT_SHEET_HEADERS,
    ...sheet.items.map((it) => [it.itemNumber, it.name, it.groupLabel, it.qty, it.unit1Name])
  ];
}

// الورقة الرئيسية كما هي حرفياً، ثم ورقة الامانة منفصلة بعدها.
function inventoryWorkbookSheets(mainSheet, amanatResult) {
  return [mainSheet, { name: AMANAT_WAREHOUSE_TITLE, rows: amanatSheetRows(amanatResult) }];
}

function writeInventoryWorkbook(sheets, filename) {
  assertExcelSupport();
  const workbook = window.XLSX.utils.book_new();
  for (const sheet of sheets) {
    window.XLSX.utils.book_append_sheet(workbook, window.XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name);
  }
  window.XLSX.writeFile(workbook, filename);
}

async function loadAmanatWarehouseSheet(mainItems) {
  if (!dataStore.listLatestWarehouseStockReports) return { sheet: null, error: "" };
  try {
    const reports = await dataStore.listLatestWarehouseStockReports();
    return { sheet: amanatWarehouseSheet(reports, mainItems), error: "" };
  } catch (error) {
    return { sheet: null, error: safeErrorMessage(error) };
  }
}

// قسم PDF مستقل يبدأ بصفحة جديدة (.inventory-page تحمل break-after:page، فتنتهي
// آخر صفحة رئيسية قبله). لا بطاقات ولا ترقيم مشترك مع التقرير الرئيسي.
function amanatWarehousePageMarkup(result) {
  const sheet = result?.sheet || null;
  const head = `<div class="rhead"><div class="brand">OZK TOBACCO<small>تقرير المخزون التشغيلي</small></div>
      <div class="rtitle"><h2>${escapeHtml(pdfAr(AMANAT_WAREHOUSE_TITLE))}</h2><span>${escapeHtml(pdfAr("صفحة جرد مستقلة — كمياتها لا تدخل أي رقم في التقرير الرئيسي"))}</span></div></div>`;
  let body;
  if (!sheet) {
    body = `<p class="muted">${escapeHtml(pdfAr(result?.error ? `تعذّر جلب تقرير ${AMANAT_WAREHOUSE_TITLE}: ${result.error}` : `لم يصل تقرير ${AMANAT_WAREHOUSE_TITLE} بعد.`))}</p>`;
  } else if (!sheet.items.length) {
    body = `<p class="muted">${escapeHtml(pdfAr(`لا يوجد مخزون في ${AMANAT_WAREHOUSE_TITLE} حالياً.`))}</p>`;
  } else {
    const qtyText = (it) => formatQtyCartons({ stockQty: it.qty, unit1Name: it.unit1Name, unit2Name: it.unit2Name, unit2Factor: it.unit2Factor });
    body = `<table class="amanat-table"><thead><tr>
        <th style="width:44%">${escapeHtml(pdfAr("اسم الصنف"))}</th><th style="width:20%">${escapeHtml(pdfAr("المجموعة"))}</th><th style="width:12%">${escapeHtml(pdfAr("الكمية"))}</th><th style="width:9%">${escapeHtml(pdfAr("الوحدة"))}</th><th style="width:15%">${escapeHtml(pdfAr("بالكرتونة"))}</th>
      </tr></thead><tbody>
      ${sheet.items.map((it) => `<tr><td>${pdfArWrap(it.name)}</td><td>${pdfArWrap(it.groupLabel)}</td><td>${escapeHtml(formatMoney(roundPrice(it.qty)))}</td><td>${escapeHtml(pdfAr(it.unit1Name))}</td><td>${escapeHtml(pdfAr(qtyText(it)))}</td></tr>`).join("")}
      </tbody></table>
      <p class="muted" style="margin-top:6px">${escapeHtml(pdfAr(`عدد الأصناف: ${sheet.items.length} · آخر تحديث للمستودع: ${formatDateTime(sheet.generatedAt)}`))}</p>`;
  }
  return `<section class="inventory-page amanat-page">${head}${body}</section>`;
}

// ===== ترتيب تقرير المخزون حسب حركة المبيعات (طلب المالك 2026-12-14) =====
//
// المصدر: تقرير ameen_item_sales الذي ينشره ناشر الإداري (edari-item-reports.js، منذ #534)
// من كل فواتير البيع والمرتجع في آخر 30 يوماً، ومنها المفرق بلا زبون. صافي الصنف = saleQty − returnQty
// بالوحدة الأساسية (كروز/علبة/قطعة)؛ الإداري يسجّل كل سطر بها، فالكميات قابلة للجمع والمقارنة بلا تحويل.
// الربط بمعرّف الصنف (itemGuid) نفسه في تقرير المخزون، والاسم المطبّع احتياط لصنف بلا معرّف فقط.
// المجموعات تنازلياً بصافي مبيع أصنافها، والأصناف داخل كل مجموعة كذلك؛ المجموعات بلا مبيع في
// النهاية أبجدياً، و«مواد بدون مجموعة» (إن وُجدت) آخراً. الترتيب يُحسب عند كل إنشاء للتقرير.
const INVENTORY_NO_GROUP_LABEL = "مواد بدون مجموعة";

function inventoryNetSalesIndex(salesReport) {
  const rows = salesReport && Array.isArray(salesReport.items) ? salesReport.items : null;
  if (!rows) return null;
  const byGuid = new Map();
  const byName = new Map();
  for (const row of rows) {
    const net = (Number(row?.saleQty) || 0) - (Number(row?.returnQty) || 0);
    if (!Number.isFinite(net)) continue;
    const guid = String(row?.itemGuid || "").trim().toLowerCase();
    if (guid) byGuid.set(guid, (byGuid.get(guid) || 0) + net);
    const name = normalizeItemName(row?.name || "");
    if (name) byName.set(name, (byName.get(name) || 0) + net);
  }
  return { byGuid, byName, summary: salesReport.summary || {}, createdAt: salesReport.created_at || "" };
}

function inventoryItemNetSales(it, index) {
  if (!index) return 0;
  const guid = String(it?.itemGuid || "").trim().toLowerCase();
  if (guid) return index.byGuid.get(guid) || 0;
  return index.byName.get(normalizeItemName(it?.name || "")) || 0;
}

// يرجع [{ label, net, items }] بالترتيب النهائي. لا يغيّر أي صنف ولا كميته — ترتيب فقط.
function inventorySalesOrder(items, netOf) {
  const byLabel = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const label = String(it?.groupName || "").trim() || INVENTORY_NO_GROUP_LABEL;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push({ it, net: Number(netOf(it)) || 0 });
  }
  const byName = (a, b) => String(a || "").localeCompare(String(b || ""), "ar");
  const groups = [...byLabel].map(([label, rows]) => {
    rows.sort((a, b) => (b.net - a.net) || byName(a.it?.name, b.it?.name));
    return { label, net: rows.reduce((sum, row) => sum + row.net, 0), items: rows.map((row) => row.it) };
  });
  const tier = (group) => (group.label === INVENTORY_NO_GROUP_LABEL ? 2 : (group.net > 0 ? 0 : 1));
  return groups.sort((a, b) =>
    tier(a) - tier(b) ||
    (tier(a) === 0 ? b.net - a.net : 0) ||
    byName(a.label, b.label)
  );
}

function inventoryReportPdfMarkup(amanatResult = null, itemSalesReport = null) {
  // كل كمية موجبة تظهر. الصنف النافد لا يظهر إلا إذا كان عليه مبيع حقيقي حديث؛
  // التسعير القديم وحده ليس دليلاً كافياً (مثل أصناف بلاتينوم القديمة).
  const allRaw = reportItems(latestStockReport());
  const sales = materialSalesUnit1Map();
  const salesReport = state.customerInvoicesReport;
  const hasSalesReport = Boolean(salesReport && Array.isArray(salesReport.items));
  const periodDays = Math.max(1, Number(salesReport?.summary?.periodDays || 60));
  const hasRecentSale = (it) => sales.has(normalizeItemName(it?.name || ""));
  const all = allRaw.filter((it) =>
    Number(it?.stockQty || 0) > 0 || Number(it?.stockQtyPositive || 0) > 0 || hasRecentSale(it)
  );
  const excludedCount = allRaw.length - all.length;
  const classified = all.map((it) => ({
    ...it,
    reportStatus: inventoryReportStatus(it, sales, periodDays, hasSalesReport)
  }));
  const low = classified.filter((i) => i.reportStatus === "low");
  const out = classified.filter((i) => i.reportStatus === "out");
  const review = classified.filter((i) => i.reportStatus === "review");
  const netIndex = inventoryNetSalesIndex(itemSalesReport);
  const grouped = inventorySalesOrder(classified, (it) => inventoryItemNetSales(it, netIndex));
  const ungroupedCount = grouped.filter((group) => group.label === INVENTORY_NO_GROUP_LABEL)
    .reduce((sum, group) => sum + group.items.length, 0);
  const badgeOf = (it) => it.reportStatus === "low"
    ? '<span class="status-low">قريب من النفاد</span>'
    : (it.reportStatus === "active" ? '<span class="status-active">متوفّر</span>' : (INV_STATUS_BADGE[it.reportStatus] || INV_STATUS_BADGE.active));
  // جزء من مجموعة: صفوف group.items من start حتى end. الجزء الذي يكمل مجموعة بدأت في عمود
  // أو صفحة سابقة يكرر عنوانها مع شارة «متابعة»، وشارة العدد تبقى عدد أصناف المجموعة كلها.
  // <colgroup> يثبّت العروض المقصودة 48/29/23: بلاه يأخذ table-layout:fixed عروضه من
  // أول صف، وهو صف المجموعة colspan=3، فتصير الأعمدة أثلاثاً متساوية (≈117px للاسم).
  const groupMarkup = (group, start = 0, end = group.items.length, continued = false) => `<div class="inventory-group"><table><colgroup><col style="width:48%"><col style="width:29%"><col style="width:23%"></colgroup><tbody>
    <tr class="inventory-group-row"><td colspan="3">${escapeHtml(pdfAr(group.label))}${continued ? ` <span class="group-part">${escapeHtml(pdfAr("متابعة"))}</span>` : ""}<span class="group-count">${escapeHtml(group.items.length)}</span></td></tr>
    ${group.items.slice(start, end).map((it) => `<tr><td style="width:48%">${pdfArWrap(it.name || "")}</td><td style="width:29%">${escapeHtml(pdfAr(formatQtyCartons(it)))}</td><td style="width:23%">${badgeOf(it)}</td></tr>`).join("")}
  </tbody></table></div>`;
  const headMarkup = (pageIndex, pageCount) => `<div class="rhead"><div class="brand">OZK TOBACCO<small>تقرير المخزون التشغيلي</small></div>
      <div class="rtitle"><h2>المخزون — حسب حركة المبيعات</h2><span>بتاريخ ${escapeHtml(todayIsoDate())} · صفحة ${escapeHtml(pageIndex + 1)} من ${escapeHtml(pageCount)}</span></div></div>`;
  const cardsMarkup = `<div class="cards">
      <div class="rcard"><div class="v gold">${escapeHtml(classified.length)}</div><div class="l">أصناف فعلية ومتداولة</div></div>
      <div class="rcard"><div class="v red">${escapeHtml(low.length)}</div><div class="l">قريب من النفاد حسب حركة المبيع</div></div>
      <div class="rcard"><div class="v red">${escapeHtml(out.length)}</div><div class="l">نافد وله طلب حديث</div></div>
    </div>`;
  const salesWindow = netIndex
    ? ` الترتيب حسب صافي المبيع (بيع ناقص مرتجع) بالوحدة الأساسية من ${escapeHtml(netIndex.summary.fromDate || "؟")} إلى ${escapeHtml(netIndex.summary.toDate || "؟")}.`
    : " لم يصل تقرير المبيعات؛ رُتّبت المجموعات والأصناف أبجدياً.";
  const footMarkup = `<p class="muted" style="margin-top:6px">الحالة محسوبة على تغطية المبيع خلال ${escapeHtml(periodDays)} يوماً${hasSalesReport ? "" : " (لم تصل حركة المبيع؛ استُخدم تصنيف المزامنة مؤقتاً)"}.${salesWindow} لا تُدمج أصناف المعسل.${review.length ? ` يوجد ${escapeHtml(review.length)} صنف يحتاج مراجعة جرد.` : ""}${excludedCount > 0 ? ` استُبعد ${escapeHtml(excludedCount)} صنفاً نافداً بلا مبيع حديث.` : ""}${ungroupedCount > 0 ? ` ${escapeHtml(ungroupedCount)} صنفاً بلا مجموعة في تقرير المخزون المنشور.` : ""}</p>`;
  // هندسة الصفحة تختلف بين ورقة الطباعة الأصلية (اللابتوب) وrasterization الهاتف،
  // فنقيس ونعبّئ بهندسة المسار الذي سيُصدَّر فعلاً — راجع inventoryPageGeometry.
  const pages = inventoryReportPages(
    { groups: grouped, renderFragment: groupMarkup, headHtml: headMarkup(0, 1), cardsHtml: cardsMarkup, footHtml: footMarkup },
    isHandheldDevice() ? "canvas" : "print"
  );
  const pagesMarkup = pages.map((page, pageIndex) => `<section class="inventory-page">
    ${headMarkup(pageIndex, pages.length)}
    ${pageIndex === 0 ? cardsMarkup : ""}
    <div class="inventory-columns">
      <div class="inventory-column">${page.columns[0].map((entry) => entry.html).join("")}</div>
      <div class="inventory-column">${page.columns[1].map((entry) => entry.html).join("")}</div>
    </div>
    ${pageIndex === pages.length - 1 ? footMarkup : ""}
  </section>`).join("");
  return `${REPORT_STYLE}${INVENTORY_REPORT_STYLE}<div class="ozk-rpt inventory-rpt">${pagesMarkup}${amanatResult ? amanatWarehousePageMarkup(amanatResult) : ""}</div>`;
}

async function exportInventoryReportPdf() {
  const items = reportItems(latestStockReport());
  if (!items.length) {
    setNotice("error", "لا توجد مواد لإنشاء تقرير المخزون.");
    render();
    return;
  }
  const amanat = await loadAmanatWarehouseSheet(items);
  // صافي مبيع 30 يوماً للترتيب؛ فشل الجلب لا يمنع التقرير (يُرتَّب أبجدياً ويقول ذلك).
  const itemSales = dataStore.getLatestItemSalesReport
    ? await dataStore.getLatestItemSalesReport().catch(() => null)
    : null;
  // التقسيم إلى صفحات يقيس النص في مستند التطبيق: القياس بخط احتياطي ثم الطباعة
  // بـCairo يغيّر لفّ الأسماء فتنكسر الأعمدة.
  if (typeof OZK_FONT !== "undefined") await OZK_FONT.ready();
  const exported = await exportReportPdf(
    inventoryReportPdfMarkup(amanat, itemSales),
    { docType: "stock_report", meta: { date: todayIsoDate() } }
  );
  if (exported) setNotice("success", "تم تجهيز تقرير المخزون PDF.");
  render();
}

// إجمالي المبيع لكل مادة بالوحدة الأساسية (كروز) من فواتير الزبائن خلال فترة التقرير.
function materialSalesUnit1Map() {
  const map = new Map();
  const report = state.customerInvoicesReport;
  const custItems = report && Array.isArray(report.items) ? report.items : [];
  for (const cust of custItems) {
    const invoices = Array.isArray(cust.invoices) ? cust.invoices : [];
    for (const inv of invoices) {
      const lines = Array.isArray(inv.lines) ? inv.lines : [];
      for (const l of lines) {
        const key = normalizeItemName(l.material || "");
        const qty = Number(l.qty || 0); // كروز
        if (key && qty > 0) map.set(key, (map.get(key) || 0) + qty);
      }
    }
  }
  return map;
}

// تقرير المواد الراكدة: يقارن المخزون الحالي بمعدّل البيع (كم شهراً يكفي المخزون)،
// ويرتّب المواد من الأكثر ركوداً (مخزون مرتفع + مبيع قليل) إلى الأقل.
function stagnantMaterialsPdfMarkup() {
  const stock = pricingWorklistItems().filter((it) => itemQty(it) > 0);
  const sales = materialSalesUnit1Map();
  const periodDays = Math.max(1, Number(state.customerInvoicesReport?.summary?.periodDays || 60));

  const rows = stock.map((it) => {
    const factor = itemUnit2Factor(it);
    const stockU1 = itemQty(it);                                     // كروز
    const soldU1 = sales.get(normalizeItemName(it.name || "")) || 0; // كروز خلال الفترة
    const monthlyU1 = (soldU1 / periodDays) * 30;
    const coverage = monthlyU1 > 0 ? stockU1 / monthlyU1 : Infinity; // أشهر التغطية
    return {
      name: it.name || "",
      u2: itemUnit2Name(it),
      stockU2: factor > 0 ? stockU1 / factor : stockU1,
      soldU2: factor > 0 ? soldU1 / factor : soldU1,
      coverage,
      noSale: soldU1 <= 0
    };
  }).sort((a, b) => (b.coverage - a.coverage) || (b.stockU2 - a.stockU2));

  const statusOf = (r) =>
    r.noSale ? '<span class="deb">راكد — لا مبيع</span>'
    : (r.coverage >= 6 ? '<span class="deb">بطيء جداً</span>'
    : (r.coverage >= 3 ? '<span style="color:#8a5a00;font-weight:700">بطيء</span>'
    : '<span style="color:#16794f;font-weight:700">متحرّك</span>'));
  const covText = (r) => r.noSale ? "∞ (لا مبيع)" : `${formatMoney(roundPrice(r.coverage))} شهر`;

  const body = rows.length
    ? rows.map((r) => `<tr><td>${escapeHtml(pdfAr(r.name))}</td>`
        + `<td>${escapeHtml(pdfAr(`${formatMoney(roundPrice(r.stockU2))} ${r.u2}`))}</td>`
        + `<td>${escapeHtml(pdfAr(`${formatMoney(roundPrice(r.soldU2))} ${r.u2}`))}</td>`
        + `<td>${escapeHtml(covText(r))}</td><td>${statusOf(r)}</td></tr>`).join("")
    : `<tr><td colspan="5" class="muted">لا توجد بيانات كافية</td></tr>`;

  const noSale = rows.filter((r) => r.noSale).length;
  const slow = rows.filter((r) => !r.noSale && r.coverage >= 3).length;

  return `${REPORT_STYLE}<div class="ozk-rpt">
    <div class="rhead"><div class="brand">OZK TOBACCO<small>المواد الراكدة</small></div>
      <div class="rtitle"><h2>المواد الراكدة</h2><span>بتاريخ ${escapeHtml(todayIsoDate())}</span></div></div>
    <div class="cards">
      <div class="rcard"><div class="v red">${escapeHtml(noSale)}</div><div class="l">مادة بلا أي مبيع (خلال الفترة)</div></div>
      <div class="rcard"><div class="v red">${escapeHtml(slow)}</div><div class="l">مادة بطيئة (يكفي مخزونها ٣ أشهر فأكثر)</div></div>
      <div class="rcard"><div class="v gold">${escapeHtml(rows.length)}</div><div class="l">إجمالي المواد ذات المخزون</div></div>
    </div>
    <div class="sec">من الأكثر ركوداً (مخزون مرتفع + مبيع قليل) إلى الأقل</div>
    <table>
      <thead><tr><th>المادة</th><th>المخزون</th><th>المبيع (${escapeHtml(periodDays)} يوم)</th><th>يكفي لـ</th><th>الحالة</th></tr></thead>
      <tbody>${body}</tbody>
    </table>
    <p class="muted" style="margin-top:8px">«يكفي لـ» = كم شهراً يكفي المخزون الحالي بمعدّل البيع. المبيع محسوب من فواتير الزبائن خلال آخر ${escapeHtml(periodDays)} يوم (لا يشمل مبيعات الكاش بدون اسم).</p>
  </div>`;
}

async function exportStagnantMaterialsPdf() {
  const stock = pricingWorklistItems().filter((it) => itemQty(it) > 0);
  if (!stock.length) {
    setNotice("error", "لا توجد مواد بمخزون لإنشاء تقرير المواد الراكدة.");
    render();
    return;
  }
  if (!state.customerInvoicesReport) {
    setNotice("error", "لم تصل بيانات مبيعات الفواتير بعد — انتظر مزامنة الفواتير ثم أعد المحاولة.");
    render();
    return;
  }
  const exported = await exportReportPdf(
    stagnantMaterialsPdfMarkup(),
    { docType: "other_report", meta: { title: "تقرير المواد الراكدة", date: todayIsoDate() } }
  );
  if (exported) setNotice("success", "تم تجهيز تقرير المواد الراكدة PDF.");
  render();
}

// قيمة سمة data-* لرقم اختياري: فارغة حين لا قيمة (undefined/null)، وإلا نصّها مُهرَّباً.
// الصفر قيمة حقيقية ويُكتب «0». يُبقي قالب قائمة المرتجعات تحت حد تعقيد CodeFactor.
function optionalDataValue(value) {
  return value !== undefined && value !== null ? escapeHtml(String(value)) : "";
}

// فواتير البيع الفورية لهذا الزبون التي لم يصل قيدها إلى دفتر حسابه بعد.
//
// قائمة «الفواتير» في البطاقة مبنية من دفتر الحركات (يُرفع كل بضع دقائق)، بينما تصل
// الفاتورة نفسها من وكيل الأحداث خلال ثوانٍ (2026-11-05: فاتورة 1195 وصلت بثانيتين
// وتغيّر الرصيد، ولم تظهر في البطاقة). تُعرض هنا بلا زر مستند — مستند الفاتورة يحتاج
// رصيدَي قيدها في الدفتر — وتختفي من هذه القائمة متى ربطها bindSaleInvoiceLedger بقيدها.
// فقط ما يقول الربط عنه صراحةً «لا قيد يطابقها» (missing-movement)؛ الالتباس لا يُعرض.
// والفاتورة إمّا فورية، أو بتاريخ اليوم/أمس: النسخة الفورية تُستبدل بنسخة التقرير بعد
// دقائق، وقد يسبق تقريرُ الفواتير دفترَ الحركات. ولا شيء خارج نافذة الدفتر نفسه.
function customerPendingLiveInvoices(item, movements) {
  if (!item) return [];
  const sales = customerInvoicesFor(item).filter((inv) => inv && !inv.isReturn);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return sales.filter((inv) => (inv.live === true || String(inv.date || "") >= yesterday)
    && movementsReportCovers(inv.date)
    && bindSaleInvoiceLedger({ movements, invoices: sales, invoice: inv }).reason === "missing-movement");
}

function customerDetailsPanel(item) {
  if (!item) {
    return `
      <section class="customer-detail-panel customer-detail-empty" data-customer-detail-panel>
        <span class="customer-detail-hint">👆 اضغط على اسم أي زبون لعرض سجل دفعاته الكامل</span>
      </section>
    `;
  }

  const key = customerKey(item);
  const ameenPayments = (Array.isArray(item.recentPayments) ? item.recentPayments : [])
    .map((p) => ({ amount: p.amount, date: p.date || "", notes: p.notes, source: "ameen" }));
  const manualPayments = ((state.paymentRecords && state.paymentRecords[key]) || [])
    .map((p) => ({ amount: p.amount, date: p.paymentDate || "", notes: p.notes, source: "manual" }));
  const allPayments = [...ameenPayments, ...manualPayments]
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  const fullMv = customerFullMovements(item);
  const fromFullLedger = !!(fullMv && Array.isArray(fullMv.movements) && fullMv.movements.length);
  // صفوف التقرير الكامل وحدها تحمل الربط؛ صفوف الاحتياط تُصنَّف بلا علامة الربط.
  const rowsLinked = fromFullLedger && movementsReportLinksReturns();
  const movements = fromFullLedger
    ? [...fullMv.movements].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
    : (Array.isArray(item.recentMovements)
        ? [...item.recentMovements].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
        : []);
  // نوع السطر من تقرير الحركات الموسوم فقط. صفوف recentMovements بلا lineKind.
  const typedLedger = fromFullLedger && movementsReportHasLineKinds();
  // سطر مدين من قيد مرتجع، أو payment_out، ليس فاتورة بيع.
  const invoiceMoves = movements.filter((m) => debitMovementKind(m, typedLedger).kind === "sale");
  // فواتير البيع الفورية (وصلت من وكيل الأحداث خلال ثوانٍ) ولم يصل قيدها إلى الدفتر بعد.
  const pendingLive = customerPendingLiveInvoices(item, movements);
  const creditMoves = movements.filter((m) => Number(m?.credit || 0) > 0);
  // مرتجع المبيعات يُقيَّد دائناً على حساب الزبون تماماً كالدفعة — نفرزه بربطه القطعي
  // بفاتورة المرتجع (creditMovementKind)، لا بالتاريخ والمبلغ. ما لا يجوز الحكم عليه
  // يُعرض مع المرتجعات بلا زر مستند، ولا يُطبع سند قبض له.
  const classifiedCredits = creditMoves.map((m) => ({ ...m, _retKind: creditMovementKind(item, m, rowsLinked).kind }));
  // سطر حسم الفاتورة ليس دفعة ولا مرتجعاً: يُعرض تحت فاتورته (بنفس رصيدَي السند) لا غير.
  const discountMoves = classifiedCredits.filter((m) => m._retKind === "invoice-discount");
  const returnMoves = classifiedCredits.filter((m) => m._retKind !== "receipt" && m._retKind !== "invoice-discount");
  const paymentMoves = classifiedCredits.filter((m) => m._retKind === "receipt");
  const paymentRows = customerCashPaymentRows(paymentMoves, movements, typedLedger);
  const invoiceDiscountOf = (m) => discountMoves.find((x) => String(x.date || "").slice(0, 10) === String(m?.date || "").slice(0, 10)
    && Number(x.docPrev) === Number(m?.docPrev) && Number(x.docNew) === Number(m?.docNew));
  const invoiceDiscountNote = (m) => {
    const disc = invoiceDiscountOf(m);
    return disc ? `<small class="payment-note">حسم على الفاتورة: ${escapeHtml(customerAmountText(item, Number(disc.credit || 0)))}</small>` : "";
  };

  return `
    <section class="customer-detail-panel" data-customer-detail-panel>
      <div class="panel-title-row inventory-browser-head">
        <div>
          <h3>${escapeHtml(item.name)}</h3>
          <p class="muted">الرصيد، تسجيل الدفعات، والفواتير والمرتجعات وسندات القبض.</p>
        </div>
        <div style="display:flex;gap:8px">
          <button class="button secondary compact-button" type="button" data-action="toggle-currency" title="تبديل عملة الزبون بين الدولار والليرة (يُحفظ)">💱 العملة: ${escapeHtml(customerCurrency(item))}</button>
          <button class="button primary compact-button" type="button" data-action="export-statement">📄 كشف حساب PDF</button>
          <button class="button secondary compact-button" type="button" data-action="clear-customer-details">✕ إغلاق</button>
        </div>
      </div>

      <div class="inventory-metrics customer-detail-metrics">
        ${inventoryMetric(cardBalanceLabel(), customerBalanceDisplay(item), customerStatusLabel(item.status))}
        ${inventoryMetric("الحد المسموح", customerLimit(item) > 0 ? customerAmountText(item, customerLimit(item)) : "غير محدد", customerLimitSourceLabel(item.limitSource))}
        ${inventoryMetric("المتبقي من الحد", customerLimit(item) > 0 ? customerAmountText(item, customerRemainingLimit(item)) : "غير محدد", "من الحد الفعال")}
        ${inventoryMetric("آخر دفعة", customerLastPaymentAmount(item) > 0 ? customerAmountText(item, customerLastPaymentAmount(item)) : "غير متوفر", customerLastPaymentDate(item) ? formatDate(customerLastPaymentDate(item)) : "لا يوجد تاريخ")}
        ${customerLastActivityMetrics(item)}
      </div>

      ${state.session ? `
        <div class="payment-record-section">
          <h4>تسجيل دفعة جديدة</h4>
          <form class="payment-record-form" data-form="record-payment" data-customer-key="${escapeHtml(key)}" data-customer-name="${escapeHtml(item.name || "")}">
            <div class="payment-form-row">
              <label>المبلغ<input name="amount" type="text" inputmode="decimal" dir="ltr" placeholder="0.00" required></label>
              <label>التاريخ<input name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" required></label>
            </div>
            <label>ملاحظة<input name="notes" maxlength="500" placeholder="مثال: دفعة نقدية"></label>
            <button class="button primary mini-button" type="submit" ${state.paymentLoading ? "disabled" : ""}>${state.paymentLoading ? "جاري الحفظ..." : "✓ حفظ الدفعة"}</button>
          </form>
          ${state.paymentError ? `<p style="color:var(--danger);font-size:0.82rem;margin:6px 0 0">${escapeHtml(state.paymentError)}</p>` : ""}
        </div>
      ` : ""}

      <div class="customer-detail-grid">
        <article>
          <div class="detail-section-head">
            <h4>🧾 الفواتير</h4>
            <span class="status-chip">${invoiceMoves.length + pendingLive.length} فاتورة</span>
          </div>
          <div class="detail-list payment-timeline">
            ${pendingLive.map((inv) => `
                <div class="payment-entry" data-live-pending-invoice="${escapeHtml(String(inv.guid || ""))}">
                  <div class="payment-entry-dot movement-dot"></div>
                  <div class="payment-entry-body">
                    <strong class="payment-amount">فاتورة ${escapeHtml(String(inv.number || ""))}: ${escapeHtml(customerAmountText(item, Number(inv.total || 0)))}</strong>
                    <span class="payment-date">${escapeHtml(inv.date ? formatDate(inv.date) : "بلا تاريخ")}</span>
                    <small class="payment-note">⚡ وصلت من الأمين للتو. قيدها بدفتر الحساب يصل خلال دقائق، وبعدها يظهر زر PDF.</small>
                  </div>
                </div>`).join("")}
            ${invoiceMoves.length
              ? invoiceMoves.map((m) => `
                <div class="payment-entry">
                  <div class="payment-entry-dot movement-dot"></div>
                  <div class="payment-entry-body">
                    <strong class="payment-amount">فاتورة: ${escapeHtml(customerAmountText(item, Number(m?.debit || 0)))}</strong>
                    <span class="payment-date">${escapeHtml(m?.date ? formatDate(m.date) : "بلا تاريخ")}</span>
                    ${m?.notes ? `<small class="payment-note">${escapeHtml(m.notes)}</small>` : ""}
                    ${invoiceDiscountNote(m)}
                    <button class="button secondary mini-button" type="button" data-action="gen-movement-doc" data-debit="${escapeHtml(String(m?.debit || 0))}" data-credit="0" data-date="${escapeHtml(m?.date || "")}" data-notes="${escapeHtml(m?.notes || "")}" data-balance="${m?.balance !== undefined && m?.balance !== null ? escapeHtml(String(m.balance)) : ""}" data-balance-chrono="${m?.balanceChrono !== undefined && m?.balanceChrono !== null ? escapeHtml(String(m.balanceChrono)) : ""}" data-doc-new="${m?.docNew !== undefined && m?.docNew !== null ? escapeHtml(String(m.docNew)) : ""}" data-doc-prev="${m?.docPrev !== undefined && m?.docPrev !== null ? escapeHtml(String(m.docPrev)) : ""}" data-bill-guid="${escapeHtml(String(m?.billGuid || ""))}" style="margin-top:6px">📄 فاتورة PDF</button>
                  </div>
                </div>`).join("")
              : (pendingLive.length ? "" : '<p class="muted" style="padding:12px 0">لا توجد فواتير مسجلة.</p>')}
          </div>
        </article>
        <article>
          <div class="detail-section-head">
            <h4>🔁 المرتجعات</h4>
            <span class="status-chip">${returnMoves.length} مرتجع</span>
          </div>
          <div class="detail-list payment-timeline">
            ${returnMoves.length
              ? returnMoves.map((m) => `
                <div class="payment-entry">
                  <div class="payment-entry-dot movement-dot"></div>
                  <div class="payment-entry-body">
                    <strong class="payment-amount">مرتجع: ${escapeHtml(customerAmountText(item, Number(m?.credit || 0)))}</strong>
                    <span class="payment-date">${escapeHtml(m?.date ? formatDate(m.date) : "بلا تاريخ")}</span>
                    ${m?.notes ? `<small class="payment-note">${escapeHtml(m.notes)}</small>` : ""}
                    ${m?._retKind === "return" ? `<button class="button secondary mini-button" type="button" data-action="gen-movement-doc" data-debit="0" data-credit="${escapeHtml(String(m?.credit || 0))}" data-date="${escapeHtml(m?.date || "")}" data-notes="${escapeHtml(m?.notes || "")}" data-balance="${optionalDataValue(m?.balance)}" data-balance-chrono="${optionalDataValue(m?.balanceChrono)}" data-doc-new="${optionalDataValue(m?.docNew)}" data-doc-prev="${optionalDataValue(m?.docPrev)}" data-bill-guid="${escapeHtml(String(m?.billGuid || ""))}" data-ledger-linked="${rowsLinked ? "1" : ""}" style="margin-top:6px">📄 فاتورة مرتجع PDF</button>`
                      : `<small class="payment-note">${m?._retKind === "return-pending" ? "تفاصيل هذا المرتجع لم تُزامَن بعد — لا مستند له حتى المزامنة التالية." : "حركة دائنة تطابق مرتجعاً ولا ربط قطعياً لها بعد — لا تُطبع سنداً ولا مرتجعاً حتى تصل مزامنة الربط."}</small>`}
                  </div>
                </div>`).join("")
              : '<p class="muted" style="padding:12px 0">لا توجد مرتجعات مسجلة.</p>'}
          </div>
        </article>
        <article>
          <div class="detail-section-head">
            <h4>💵 سندات القبض</h4>
            <span class="status-chip">${paymentRows.length} دفعة</span>
          </div>
          <div class="detail-list payment-timeline">
            ${paymentRows.length
              ? paymentRows.map((m) => `
                <div class="payment-entry">
                  <div class="payment-entry-dot"></div>
                  <div class="payment-entry-body">
                    <strong class="payment-amount">دفعة: ${escapeHtml(customerAmountText(item, customerPaymentRowAmount(m)))}</strong>
                    <span class="payment-date">${escapeHtml(m?.date ? formatDate(m.date) : "بلا تاريخ")}</span>
                    ${m?.notes ? `<small class="payment-note">${escapeHtml(m.notes)}</small>` : ""}
                    ${customerReceiptDocButton(m, rowsLinked)}
                  </div>
                </div>`).join("")
              : '<p class="muted" style="padding:12px 0">لا توجد دفعات مسجلة.</p>'}
          </div>
        </article>
      </div>
    </section>
  `;
}

function customerBalanceSection(report) {
  if (!report) {
    return `
      <section class="panel wide customer-balances">
        <h3>أرصدة الزبائن</h3>
        <p class="muted">لم تصل مزامنة أرصدة الزبائن بعد. سيتم عرضها هنا بعد تشغيل مزامنة الأمين الجديدة.</p>
      </section>
    `;
  }

  const items = applyCustomerLimits(Array.isArray(report.items) ? report.items : []);
  const summary = report.summary || {};
  const counts = customerFilterCounts(items);
  const filtered = filteredCustomerItems(items);
  const totals = customerBalanceTotals(items);
  const detailItem = selectedCustomer(items);

  const overdue = overdueCustomers();
  const overdueHtml = overdue.length > 0 ? `
    <details class="panel overdue-panel" open style="margin-bottom:16px">
      <summary class="overdue-summary">
        <span class="overdue-icon">⚠️</span>
        <div style="flex:1">
          <strong>${overdue.length} زبون بدون دفعة منذ أكثر من 3 أيام</strong>
          <p class="muted" style="font-size:.85rem;margin:2px 0 0">هؤلاء الزبائن عليهم رصيد ولم يسجّل لهم أي دفعة خلال الفترة المحددة.</p>
        </div>
        <button class="button secondary compact-button" type="button" data-action="print-overdue" onclick="event.stopPropagation()">🖨️ PDF</button>
      </summary>
      <div class="overdue-list">
        ${overdue.slice(0, 20).map((item) => `
          <div class="overdue-row">
            <span class="overdue-name">${escapeHtml(item.customer_name || item.name || "—")}</span>
            <span class="overdue-balance">${escapeHtml(customerBalanceDisplay(item))}</span>
            <span class="overdue-days ${item.daysSince === null ? "overdue-unknown" : item.daysSince >= 7 ? "overdue-critical" : "overdue-warn"}">
              ${item.daysSince === null ? "تاريخ دفع غير معروف" : `${item.daysSince} يوم`}
            </span>
          </div>`).join("")}
      </div>
    </details>
  ` : "";

  return `
    ${overdueHtml}
    <section class="panel wide customer-balances">
      <div class="panel-title-row inventory-browser-head">
        <div>
          <h3>أرصدة الزبائن والحد المسموح</h3>
          <p class="muted">الرصيد من الأمين. الحد المسموح يعتمد على الحد الداخلي عند حفظه هنا، وإلا يبقى حد الأمين إن وجد.</p>
        </div>
        <span class="status-chip" data-customer-count>يعرض ${escapeHtml(filtered.length)} من ${escapeHtml(items.length)}</span>
      </div>
      ${
        state.customerLimitError
          ? `<div class="inline-warning">تعذر تحميل أو حفظ الحدود الداخلية، والمعروض هنا آخر نسخة نجحت (قد تكون قديمة). إن كان الخطأ عن عمود <code>customer_guid</code> فالهجرة <code>supabase/migrations/20260905170644_credit_limits_customer_guid.sql</code> لم تُطبَّق بعد على Supabase. الخطأ: ${escapeHtml(state.customerLimitError)}</div>`
          : ""
      }
      <div class="inventory-controls">
        <label>
          بحث باسم الزبون
          <input data-customer-search value="${escapeHtml(state.customerSearch)}" placeholder="اكتب اسم الزبون">
        </label>
        <label>
          الترتيب
          <select data-customer-sort>
            <option value="balanceDesc" ${state.customerSort === "balanceDesc" ? "selected" : ""}>أعلى رصيد أولاً</option>
            <option value="remainingAsc" ${state.customerSort === "remainingAsc" ? "selected" : ""}>الأقرب للحد أولاً</option>
            <option value="nameAsc" ${state.customerSort === "nameAsc" ? "selected" : ""}>الاسم أبجدياً</option>
            <option value="lastInvoiceDesc" ${state.customerSort === "lastInvoiceDesc" ? "selected" : ""}>آخر فاتورة: الأحدث أولاً</option>
            <option value="lastInvoiceAsc" ${state.customerSort === "lastInvoiceAsc" ? "selected" : ""}>آخر فاتورة: الأقدم أولاً</option>
            <option value="lastPaymentDesc" ${state.customerSort === "lastPaymentDesc" ? "selected" : ""}>آخر دفعة: الأحدث أولاً</option>
            <option value="lastPaymentAsc" ${state.customerSort === "lastPaymentAsc" ? "selected" : ""}>آخر دفعة: الأقدم أولاً</option>
          </select>
        </label>
      </div>
      <div class="filter-pills">
        ${customerFilters
          .map(
            (filter) => `
              <button class="filter-pill ${state.customerFilter === filter.id ? "active" : ""}" type="button" data-customer-filter="${escapeHtml(filter.id)}">
                <span>${escapeHtml(filter.label)}</span>
                <strong>${escapeHtml(counts[filter.id] || 0)}</strong>
              </button>
            `
          )
          .join("")}
      </div>
      <div class="button-row report-actions">
        <button class="button secondary" type="button" data-action="download-customer-balances" ${filtered.length ? "" : "disabled"}>تصدير أرصدة الزبائن</button>
        <button class="button primary" type="button" data-action="report-receivables" ${items.length ? "" : "disabled"}>📊 تقرير الذمم PDF</button>
      </div>
      ${whatsappBroadcastPanel()}
      ${customerDetailsPanel(detailItem)}
      <div class="inventory-list inventory-list-dense customer-results" data-customer-results>
        ${filtered.length ? groupedAccordion("balances", filtered, { groupOf: (i) => customerDebtValue(i) > 0 ? "زبائن مدينون" : (customerDebtValue(i) < 0 ? "زبائن دائنون (لهم)" : "متوازنون"), rowOf: customerBalanceRow, query: state.customerSearch }) : '<p class="muted">لا توجد زبائن تطابق البحث والفلتر الحالي.</p>'}
      </div>
      
    </section>
  `;
}

function ameen() {
  const latest = latestStockReport();
  const summary = latest?.summary || {};
  const items = reportItems(latest);
  const approvedPrices = state.approvedPriceItems || [];
  const syncedAt = reportSyncedAt(latest);
  const negativeItems = items.filter((item) => Number(item.stockQty || 0) < 0);
  const zeroItems = items.filter((item) => Number(item.stockQty || 0) === 0);
  const syncState = ameenSyncState(syncedAt);
  const liveReport = latest?.source === "ameen_sql_agent" || summary.source === "ameen_sql_agent";
  const authHint =
    dataStore.isConfigured() && !state.session
      ? '<p class="muted">سجل الدخول حتى يتم حفظ التقرير في Supabase ويظهر على الآيفون عند فتح الموقع.</p>'
      : "";

  return shell(`
    ${
      latest
        ? `${ameenBrowser(items)}
          <section class="panel wide ameen-movement">
            <h3>حركة المواد والمقارنة</h3>
            <div class="inventory-metrics">
              ${inventoryMetric("تحركت", summary.activeMovement || 0, "انخفضت كميتها عن التقرير السابق")}
              ${inventoryMetric("بلا حركة", summary.staleMovement || 0, "نفس الكمية في تقريرين")}
              ${inventoryMetric("تم تزويدها", summary.restocked || 0, "زادت كميتها عن التقرير السابق")}
              ${inventoryMetric("المقارنة السابقة", summary.previousReportDate || "لا يوجد", "تحتاج تقريرين أو أكثر")}
            </div>
          </section>`
        : `<section class="panel wide"><h3>مخزون الأمين</h3><p class="muted">لم يصل تقرير المخزون بعد. شغّل مزامنة الأمين ثم حدّث الصفحة.</p></section>`
    }
  `);
}

function customerBalancesPage() {
  return shell(customerBalanceSection(state.customerBalanceReports[0]));
}

function remote() {
  return shell(`
    <section class="panel wide">
      <div class="section-head">
        <div>
          <p class="eyebrow">الإدارة عن بعد</p>
          <h2>خدمة الإدارة عن بعد</h2>
        </div>
      </div>
      <div class="service-grid">
        ${remoteServices.map((service) => `<article><strong>${escapeHtml(service)}</strong><p>جاهزة كواجهة تشغيل، وتقرأ من قاعدة البيانات بعد ربط Supabase.</p></article>`).join("")}
      </div>
    </section>
  `);
}

// ── الملخص اليومي (للمالك وحده) ────────────────────────────────────────────
// نُقل إليه رسم المبيعات وملخص الحركة اليومية من صفحة التقارير كما هما: نفس
// المصدر (daily_movement_reports وameen_daily_profit) ونفس المعادلات، بلا نسخة ثانية.

// ── مصدر مجمّد: «غير متاح» بدل صفر خاطئ ─────────────────────────────────────
// منذ 10/12/2026 تُسجَّل الحركات في الإداري والأمين مجمّد (قرار المالك). وكيل الأمين ما زال يكتب تقارير
// يومية «مكتملة» بمبيعات 0 ووقت مزامنة حديث، فتبدو حيّة وهي فارغة. كل تقرير يومي بتاريخ التجميد أو بعده
// ولا يحمل علامة الإداري (provider أو source = "edari") يُعرض «غير متاح» مع مصدره وآخر حركة فعلية فيه،
// ولا يدخل أي مجموع أو رسم. تقارير الإداري تُعرض كما هي حين يُحوَّل مجالها.
const AMEEN_FROZEN_SINCE_ISO = "2026-12-10";

function dailyReportProvider(obj) {
  const v = obj?.provider || (String(obj?.source || "").toLowerCase() === "edari" ? "edari" : "");
  return String(v || "").toLowerCase();
}

function frozenAmeenDay(date, obj) {
  const day = String(date || "").slice(0, 10);
  return !!day && day >= AMEEN_FROZEN_SINCE_ISO && dailyReportProvider(obj) !== "edari";
}

function liveSalesRows(rows) {
  return (rows || []).filter((r) => !frozenAmeenDay(r.report_date, r));
}

function shortIsoDate(iso) {
  const p = String(iso || "").slice(0, 10).split("-");
  return p.length === 3 ? `${Number(p[2])}/${Number(p[1])}/${p[0]}` : "";
}

// آخر يوم فيه مبيعات فعلية في الأمين قبل التجميد، من صفوف الرسم المحمّلة (أي شهر). بلا صفوف: "".
function lastAmeenActivityDate(cache = state.salesChartCache) {
  let last = "";
  for (const entry of Object.values(cache || {})) {
    for (const r of entry?.rows || []) {
      const day = String(r.report_date || "").slice(0, 10);
      if (!day || day >= AMEEN_FROZEN_SINCE_ISO || dailyReportProvider(r) === "edari") continue;
      if (Number(r.sales_bill_count || 0) > 0 && day > last) last = day;
    }
  }
  return last;
}

function frozenSourceText() {
  const last = lastAmeenActivityDate();
  return `مصدر هذه البيانات «الأمين»، وهو مجمّد منذ ${shortIsoDate(AMEEN_FROZEN_SINCE_ISO)} والحركات تُسجَّل في الإداري`
    + (last ? `. آخر حركة فعلية في الأمين: ${shortIsoDate(last)}` : "") + ".";
}

function frozenSourceMarkup() {
  return `<div class="report-status ds-frozen">غير متاح لهذا اليوم (ليس صفراً): ${escapeHtml(frozenSourceText())}</div>`;
}

// إجماليات تقرير الحركة اليومية لتاريخه. المعادلات منقولة حرفياً من العرض السابق:
// الكمية = units (الكمية ÷ معامل الوحدة الثانية من الأمين)، والمرتجع (billClass=3)
// يُطرح من البطاقات، والجدول التفصيلي يجمع كل نوع فاتورة كما هو.
const DAILY_MOVEMENT_UNITS = ["كرتونة", "طرد", "شرحة"];

function dailyMovementTotals(p) {
  const sales = Array.isArray(p?.sales) ? p.sales : [];
  const net = (unit) => sales.reduce((a, r) => a + (r.unit === unit ? (Number(r.billClass) === 3 ? -1 : 1) * Number(r.units || 0) : 0), 0);
  const units = {};
  for (const u of DAILY_MOVEMENT_UNITS) units[u] = net(u);
  // الوحدات الثانية الأخرى (كف، علبة…) لا تدخل البطاقات الثلاث؛ تُذكر في تنبيه كي لا تسقط بصمت.
  const otherUnits = [...new Set(sales.map((r) => r.unit).filter((u) => !DAILY_MOVEMENT_UNITS.includes(u)))]
    .map((u) => ({ unit: u || "بلا وحدة", units: net(u) }))
    .filter((x) => x.units !== 0);
  const pays = Array.isArray(p?.usdPayments) ? p.usdPayments : [];
  const cash = p?.usdCash || { total: 0, bills: 0 };
  const paymentsSum = pays.reduce((a, x) => a + Number(x.paid || 0), 0);
  // «دفعات الزبائن» = الدفعات وحدها (paymentSummary من نفس السكربت)، بلا مبيعات الكاش بلا اسم.
  // التقارير الأقدم بلا paymentSummary تُقرأ من usdPayments — نفس الدفعات مجمّعة بالزبون.
  const summaryTotal = Number(p?.paymentSummary?.totalUsd);
  const customerPayments = Number.isFinite(summaryTotal) && p?.paymentSummary ? summaryTotal : paymentsSum;
  const boxTotal = paymentsSum + Number(cash.total || 0);
  const baseUnits = Array.isArray(p?.salesBaseUnits) ? p.salesBaseUnits : [];
  return { sales, units, otherUnits, pays, cash, customerPayments, boxTotal, baseUnits };
}

function dailyMovementFmt(n) {
  return (Math.round(Number(n || 0) * 100) / 100).toLocaleString("en-US");
}

// مبلغ بالدولار: إشارة الدولار قبل الرقم والسالب قبله: -$1,234.56
function dailySummaryUsd(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  const abs = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? "-" : ""}$${abs}`;
}

// مبلغ بعملته: الدولار بصيغة -$1,234.56 والليرة بصيغة -1,234 ل.س، بأرقام إنجليزية.
function dailySummaryMoney(n, currency) {
  if (String(currency || "").toUpperCase() === "USD" || currency === "$") return dailySummaryUsd(n);
  const v = Math.round(Number(n || 0));
  return `${v < 0 ? "-" : ""}${Math.abs(v).toLocaleString("en-US")} ل.س`;
}

function dailyMovementControls() {
  const date = state.dailyMovementDate || todayIsoDate();
  return `
    <div class="dm-controls">
      <label class="report-field">التاريخ
        <input type="date" data-daily-date value="${escapeHtml(date)}" max="${escapeHtml(todayIsoDate())}">
      </label>
      <button class="button secondary" type="button" data-action="daily-refresh">🔄 تحديث</button>
    </div>`;
}

// حالة تقرير الحركة لليوم المختار: نص بديل للتحميل/الخطأ/الغياب، أو null حين يتوفر.
function dailyMovementStatusMarkup() {
  if (state.dailyMovementLoading) return `<p class="muted">جاري تحميل تقرير اليوم…</p>`;
  if (state.dailyMovementError) return `<div class="report-status">تعذّر التحميل: ${escapeHtml(state.dailyMovementError)}</div>`;
  const rep = state.dailyMovement;
  if (!rep || !rep.payload) {
    return `<div class="report-status">لا يوجد تقرير لهذا اليوم بعد. يُنشأ تلقائياً من «الأمين»، أو شغّل الوكيل على لابتوب الأمين.</div>`;
  }
  if (frozenAmeenDay(rep.report_date || rep.payload.date || state.dailyMovementDate, rep.payload)) return frozenSourceMarkup();
  return null;
}

// قيمة صافي المبيعات لليوم المختار من نفس صف ameen_daily_profit الذي يرسمه الرسم.
// يوم بلا صف = «لا بيانات» (ليس صفراً).
function dailySalesValueFor(date) {
  const chart = window.ozkDailySalesChart;
  if (!chart) return { state: "missing" };
  const monthKey = chart.monthKeyOf(date);
  const cached = state.salesChartCache[monthKey];
  if (!cached) {
    const failed = state.salesChartError?.month === monthKey;
    return { state: failed ? "error" : "loading", monthKey };
  }
  const row = (cached.rows || []).find((r) => String(r.report_date || "").slice(0, 10) === date);
  // تقرير أمين بعد التجميد، أو يوم بعده بلا تقرير إداري: غير متاح، لا صفر ولا «لا بيانات».
  if (frozenAmeenDay(date, row || {})) return { state: "frozen", monthKey };
  const value = row ? Number(row.net_sales) : NaN;
  return Number.isFinite(value) ? { state: "ok", value } : { state: "missing", monthKey };
}

function dailySummaryCard(value, label, sub = "") {
  return `<div class="dm-card"><div class="dm-v">${escapeHtml(value)}</div><div class="dm-l">${escapeHtml(label)}</div>${sub ? `<div class="ds-card-sub">${escapeHtml(sub)}</div>` : ""}</div>`;
}

function dailySalesSummarySection(date) {
  const status = dailyMovementStatusMarkup();
  const sales = dailySalesValueFor(date);
  const salesCard = sales.state === "ok"
    ? dailySummaryCard(dailySummaryUsd(sales.value), "قيمة المبيعات", "صافي: مبيعات − حسومات − مرتجعات")
    : sales.state === "frozen"
    ? dailySummaryCard("غير متاح", "قيمة المبيعات", "الأمين مجمّد — ليست صفراً")
    : dailySummaryCard(sales.state === "loading" ? "…" : "—", "قيمة المبيعات", sales.state === "loading" ? "جاري التحميل" : sales.state === "error" ? "تعذّر التحميل" : "لا بيانات لهذا اليوم (ليست صفراً)");
  if (status) {
    return `<div class="dm-cards ds-cards">${salesCard}</div>${status}`;
  }
  const t = dailyMovementTotals(state.dailyMovement.payload);
  const cards = [
    salesCard,
    dailySummaryCard(dailySummaryUsd(t.customerPayments), "دفعات الزبائن", "بدون مبيعات الكاش بلا اسم"),
    ...DAILY_MOVEMENT_UNITS.map((u) => dailySummaryCard(dailyMovementFmt(t.units[u]), u))
  ].join("");
  const others = t.otherUnits.length
    ? `<p class="muted ds-note">وحدات أخرى غير داخلة في البطاقات: ${t.otherUnits.map((x) => `${escapeHtml(dailyMovementFmt(x.units))} ${escapeHtml(x.unit)}`).join("، ")}</p>`
    : "";
  return `<div class="dm-cards ds-cards">${cards}</div>${others}`;
}

function dailyMovementDetailsSection() {
  const status = dailyMovementStatusMarkup();
  if (status) return status;
  const rep = state.dailyMovement;
  const p = rep.payload;
  const t = dailyMovementTotals(p);
  const types = [...new Set(t.sales.map((r) => r.billType))];
  const breakdown = types.length
    ? types.map((ty) => {
        const cells = DAILY_MOVEMENT_UNITS.map((u) => {
          const v = t.sales.filter((r) => r.billType === ty && r.unit === u).reduce((a, r) => a + Number(r.units || 0), 0);
          return `<td>${v ? escapeHtml(dailyMovementFmt(v)) : "—"}</td>`;
        }).join("");
        const label = t.sales.find((r) => r.billType === ty && r.label)?.label || DAILY_BILL_TYPE_LABELS[ty] || ty;
        const base = baseUnitsText(t.baseUnits.filter((r) => r.billType === ty));
        return `<tr><td>${escapeHtml(label)}${base ? `<div class="muted ds-eq">${escapeHtml(base)}</div>` : ""}</td>${cells}</tr>`;
      }).join("")
    : `<tr><td colspan="4" class="muted">لا مبيعات في هذا اليوم</td></tr>`;

  // الدفعات بعملتها الأصلية وصندوقها إن حملها التقرير (الإداري)، وبمعادلها بالدولار؛ التقارير الأقدم مجمّعة بالزبون.
  const detailed = Array.isArray(p.payments) && p.payments.some((x) => x && x.currency);
  const payRows = detailed
    ? p.payments.map((x) => {
        const orig = x.currency && x.currency !== "USD" ? `<div class="muted ds-eq">${escapeHtml(dailySummaryMoney(x.amountOriginal, x.currency))}</div>` : "";
        return `<tr><td>${escapeHtml(x.customer || "")}${x.box ? ` <span class="muted">(صندوق ${escapeHtml(x.box)})</span>` : ""}</td><td class="dm-cred" dir="ltr">${escapeHtml(dailySummaryUsd(x.amount))}${orig}</td></tr>`;
      }).join("")
    : t.pays.map((x) => `<tr><td>${escapeHtml(x.customer || "")}</td><td class="dm-cred">$${escapeHtml(dailyMovementFmt(x.paid))}</td></tr>`).join("");
  const cashRow = (Number(t.cash.total) || Number(t.cash.bills))
    ? `<tr><td>زبون الكاش (بدون اسم) — ${escapeHtml(t.cash.bills || 0)} فاتورة</td><td class="dm-cred">$${escapeHtml(dailyMovementFmt(t.cash.total))}</td></tr>`
    : "";
  const emptyBox = (!payRows && !cashRow) ? '<tr><td colspan="2" class="muted">لا دفعات في هذا اليوم</td></tr>' : "";
  const boxTotal = detailed ? p.payments.reduce((a, x) => a + Number(x.amount || 0), 0) + Number(t.cash.total || 0) : t.boxTotal;

  return `
    <div class="dm-sec">تفصيل المبيعات حسب نوع الفاتورة</div>
    <div class="ds-table-wrap"><table class="dm-table"><thead><tr><th>نوع الفاتورة</th><th>كرتونة</th><th>طرد</th><th>شرحة</th></tr></thead><tbody>${breakdown}</tbody></table></div>
    ${dailyInvoicesByCustomerMarkup(p)}
    <div class="dm-sec">💵 دفعات الزبائن الواردة إلى الصناديق</div>
    <div class="ds-table-wrap"><table class="dm-table"><thead><tr><th>الزبون</th><th>المبلغ</th></tr></thead><tbody>${payRows}${cashRow}${emptyBox}<tr class="dm-total"><td>الإجمالي (بالدولار)</td><td class="dm-cred">$${escapeHtml(dailyMovementFmt(boxTotal))}</td></tr></tbody></table></div>
    <p class="muted" style="font-size:.74rem;margin-top:8px">آخر تحديث: ${escapeHtml(String(p.generatedAt || rep.created_at || "").slice(0, 16))} — الكميات = الكمية بالوحدة الأساسية ÷ معامل الوحدة الثانية لكل مادة (مبيعات ناقص مرتجعات)، لفواتير اليوم المرحّلة وحدها.</p>
  `;
}

// أسماء الدفاتر في الإداري للتقارير التي لا تحمل label (الأقدم). مفتاح غير معروف يبقى كما هو.
const DAILY_BILL_TYPE_LABELS = Object.freeze({
  "sale:retail": "مبيعات المفرق (مبيعات المركز)",
  "sale:wholesale": "مبيعات الجملة",
  "sale_return:retail": "مرتجع مبيعات المفرق",
  "sale_return:wholesale": "مرتجع مبيعات الجملة"
});

function baseUnitsText(list) {
  return (list || []).filter((r) => Number(r.qty)).map((r) => `${dailyMovementFmt(r.qty)} ${r.unit || ""}`).join(" + ");
}

// فواتير اليوم لكل زبون (طلب المالك 2026-12-13): رقم الفاتورة وقيمتها بعملتها ومعادلها بالدولار والكمية.
// التقرير بلا invoices (الأمين أو نسخة أقدم) لا يعرض القسم بدل جدول فارغ مضلِّل.
function dailyInvoicesByCustomerMarkup(p) {
  const list = Array.isArray(p.invoices) ? p.invoices : null;
  if (!list) return "";
  if (!list.length) return `<div class="dm-sec">🧾 فواتير اليوم حسب الزبون</div><p class="muted">لا فواتير بيع مرحّلة في هذا اليوم.</p>`;
  const groups = new Map();
  for (const inv of list) {
    const key = `${inv.label || inv.billType}|${inv.customer || ""}`;
    const g = groups.get(key) || { label: inv.label || DAILY_BILL_TYPE_LABELS[inv.billType] || inv.billType, customer: inv.customer || "—", invoices: [] };
    g.invoices.push(inv);
    groups.set(key, g);
  }
  const qtyText = (invs) => {
    const sum = new Map();
    for (const i of invs) for (const u of i.units || []) sum.set(u.unit, (sum.get(u.unit) || 0) + Number(u.units || 0));
    const cartons = [...sum].map(([u, n]) => `${dailyMovementFmt(n)} ${u}`).join(" + ");
    const baseSum = new Map();
    for (const i of invs) for (const u of i.baseUnits || []) baseSum.set(u.unit, (baseSum.get(u.unit) || 0) + Number(u.qty || 0));
    const base = baseUnitsText([...baseSum].map(([unit, qty]) => ({ unit, qty })));
    return `${escapeHtml(cartons || "—")}${base ? `<div class="muted ds-eq">${escapeHtml(base)}</div>` : ""}`;
  };
  const rows = [...groups.values()].map((g) => {
    const byCur = new Map();
    for (const i of g.invoices) byCur.set(i.currency || "USD", (byCur.get(i.currency || "USD") || 0) + Number(i.total || 0));
    const value = [...byCur].map(([c, v]) => dailySummaryMoney(v, c)).join(" + ");
    const usd = g.invoices.reduce((a, i) => a + Number(i.totalUsd || 0), 0);
    const nums = g.invoices.map((i) => i.number).join("، ");
    return `<tr><td>${escapeHtml(g.customer)}<div class="muted ds-eq">${escapeHtml(g.label)} — ${escapeHtml(String(g.invoices.length))} فاتورة: ${escapeHtml(nums)}</div></td><td dir="ltr">${escapeHtml(value)}${[...byCur.keys()].some((c) => c !== "USD") ? `<div class="muted ds-eq">≈ ${escapeHtml(dailySummaryUsd(usd))}</div>` : ""}</td><td>${qtyText(g.invoices)}</td></tr>`;
  }).join("");
  const totalUsd = list.reduce((a, i) => a + Number(i.totalUsd || 0), 0);
  return `
    <div class="dm-sec">🧾 فواتير اليوم حسب الزبون</div>
    <div class="ds-table-wrap"><table class="dm-table"><thead><tr><th>الزبون</th><th>القيمة</th><th>الكمية</th></tr></thead><tbody>${rows}<tr class="dm-total"><td>الإجمالي (${escapeHtml(String(list.length))} فاتورة)</td><td dir="ltr">${escapeHtml(dailySummaryUsd(totalUsd))}</td><td></td></tr></tbody></table></div>`;
}

// ── السيولة الحالية ─────────────────────────────────────────────────────────
// المصدر: أحدث تقرير حركة يحمل التقسيم المعتمد (cashboxGroups + liquidity)، وهو ما
// يُنتجه مزوّد الإداري. حمولة الأمين الحالية لا تحمل التقسيم ولا صندوقي عمر، فلا
// يُخمَّن تصنيفها هنا: يظهر القسم بانتظار التقرير المعتمد بدل أرقام ناقصة.
// قواعد ثابتة: كل صندوق يُحسب مرة واحدة، ولا جمع بين عملتي مبالغ مختلفتين، والمستبعد
// (فروقات الصندوق) خارج الإجماليات، والفشل لا يمحو آخر أرصدة مؤكدة.
const LIQUIDITY_STALE_MINUTES = 15;
const LIQUIDITY_REFRESH_MS = 60 * 1000;

function liquidityModel(payload) {
  if (!payload || !Array.isArray(payload.cashboxGroups) || !Array.isArray(payload.cashboxes)) return null;
  const excluded = new Set((payload.liquidity?.excludedCodes || []).map(String));
  const byCode = new Map(payload.cashboxes.map((b) => [String(b.code), b]));
  const seen = new Set();
  const groups = payload.cashboxGroups.map((g) => {
    const boxes = [];
    for (const code of (g.codes || []).map(String)) {
      // صندوق مكرر في مجموعتين أو مستبعد لا يُعرض مرة ثانية ولا يدخل أي إجمالي.
      if (excluded.has(code) || seen.has(code) || !byCode.has(code)) continue;
      seen.add(code);
      const b = byCode.get(code);
      // null/غياب ≠ صفر: Number(null) يساوي 0، فيُفحص الغياب صراحة.
      const present = (v) => v !== null && v !== undefined && v !== "";
      const closing = present(b.closing) ? Number(b.closing) : NaN;
      // قيمة الصندوق في السيولة من الإداري (liquidityClosingUsd): الدولاري برصيده، والسوري بمعادل رصيده بالليرة على
      // سعر الصرف المعتمد. التقارير الأقدم بلا الحقل تبقى على closing بعملة مبالغها كما كانت.
      const atRate = present(b.liquidityClosingUsd) ? Number(b.liquidityClosingUsd) : NaN;
      const useAtRate = Number.isFinite(atRate);
      const nativeClosing = b.native && present(b.native.closing) ? Number(b.native.closing) : NaN;
      boxes.push({
        code,
        name: String(b.name || code),
        cardCurrency: String(b.currency || ""),
        amountCurrency: useAtRate ? "USD" : String(b.amountCurrency || b.currency || ""),
        closing: useAtRate ? atRate : Number.isFinite(closing) ? closing : null,
        bookClosing: Number.isFinite(closing) ? closing : null,
        native: Number.isFinite(nativeClosing) ? { currency: String(b.native.currency || "SYP"), closing: nativeClosing } : null,
        valuationBasis: String(b.valuation?.basis || "")
      });
    }
    return { key: String(g.key || ""), label: String(g.label || g.key || ""), boxes, totals: liquidityTotals(boxes) };
  });
  const rate = payload.liquidity?.sypRate;
  const sypRate = rate && Number(rate.sypPerUsd) > 0 ? { sypPerUsd: Number(rate.sypPerUsd), from: String(rate.from || "") } : null;
  const mismatches = Array.isArray(payload.bookMismatches) ? payload.bookMismatches : [];
  return { groups, totals: liquidityTotals(groups.flatMap((g) => g.boxes)), excluded: [...excluded], sypRate, mismatches };
}

// إجمالي لكل عملة مبالغ على حدة؛ صندوق بلا رصيد مقروء يُعلَّم ناقصاً ولا يُحسب صفراً.
function liquidityTotals(boxes) {
  const map = new Map();
  for (const b of boxes) {
    const cur = b.amountCurrency || "?";
    const entry = map.get(cur) || { currency: cur, closing: 0, incomplete: false };
    if (b.closing === null) entry.incomplete = true; else entry.closing += b.closing;
    map.set(cur, entry);
  }
  return [...map.values()];
}

function liquidityAgeMinutes(rep) {
  // sync_confirmed_at: آخر مزامنة ناجحة للإداري تشهد أن التقرير ما زال مطابقاً (الهجرة 47)؛ وإلا وقت كتابته.
  const at = Date.parse(rep?.sync_confirmed_at || rep?.created_at || "");
  return Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 60000)) : null;
}

function liquidityDuration(minutes) {
  if (minutes === null) return "غير معروفة";
  if (minutes < 60) return `${minutes} دقيقة`;
  const h = Math.floor(minutes / 60);
  return h < 48 ? `${h} ساعة${minutes % 60 ? ` و${minutes % 60} دقيقة` : ""}` : `${Math.round(h / 24)} يوم`;
}

function liquidityTotalsMarkup(totals) {
  return totals.map((x) => `<span class="ds-total" dir="ltr">${escapeHtml(dailySummaryMoney(x.closing, x.currency))}${x.incomplete ? " +؟" : ""}</span>`).join(" · ");
}

// رصيد الصندوق في جدول السيولة: السوري بالليرة ومعادله بالدولار على السعر المعتمد، مع القيمة الدفترية بالدولار
// في الإداري إن اختلفت؛ والدولاري برصيده.
function liquidityBoxAmountMarkup(b) {
  if (b.closing === null) return "غير مقروء";
  if (!b.native) return escapeHtml(dailySummaryMoney(b.closing, b.amountCurrency));
  const atRate = b.valuationBasis === "syp_at_rate";
  const book = b.bookClosing !== null && atRate && Math.abs(b.bookClosing - b.closing) >= 0.01
    ? `<div class="muted ds-eq">دفترياً في الإداري ${escapeHtml(dailySummaryUsd(b.bookClosing))}</div>`
    : "";
  return `<div>${escapeHtml(dailySummaryMoney(b.native.closing, b.native.currency))}</div><div class="muted ds-eq">${atRate ? "≈ " : "دفترياً "}${escapeHtml(dailySummaryUsd(b.closing))}</div>${book}`;
}

function liquiditySection() {
  const rep = state.liquidityReport;
  const model = liquidityModel(rep?.payload);
  const age = liquidityAgeMinutes(rep);
  const stale = !!model && (age === null || age > LIQUIDITY_STALE_MINUTES);
  const failed = !!state.liquidityError;
  const badge = `<span class="ds-badge">رصيد حالي — لا يتبع التاريخ المختار</span>`;

  if (!model) {
    const why = state.liquidityLoading && !rep
      ? "جاري التحميل…"
      : failed && !rep
        ? `تعذّر التحميل: ${escapeHtml(state.liquidityError)}`
        : "بانتظار تقرير الصناديق بالتقسيم المعتمد (الدولار، السوري، الشام كاش). لا تُعرض أرقام ناقصة أو مخمّنة.";
    return `${badge}<div class="report-status ds-liq-wait">${why}</div>`;
  }

  const lastSync = formatDateTime(rep.sync_confirmed_at || rep.created_at);
  const statusLine = stale || failed
    ? `<div class="report-status ds-liq-stale">⚠ البيانات غير محدثة. آخر مزامنة ناجحة: ${escapeHtml(lastSync)} — منذ ${escapeHtml(liquidityDuration(age))}.${failed ? " فشلت آخر محاولة تحديث، والأرصدة المعروضة هي آخر أرصدة مؤكدة." : ""}</div>`
    : `<p class="muted ds-note">🟢 متصل — آخر مزامنة ناجحة: ${escapeHtml(lastSync)}</p>`;

  const groupsMarkup = model.groups.map((g) => {
    const rows = g.boxes.length
      ? g.boxes.map((b) => `<tr><td>${escapeHtml(b.name)} <span class="muted">(${escapeHtml(b.code)})</span></td><td class="ds-amt" dir="ltr">${liquidityBoxAmountMarkup(b)}</td></tr>`).join("")
      : `<tr><td colspan="2" class="muted">لا صناديق في هذه المجموعة</td></tr>`;
    // صندوق عملته ليرة ومبالغه بمعادل الدولار الدفتري (بلا رصيد بالليرة أو بلا سعر معتمد): يُقال ذلك صراحة
    // كي لا يُقرأ الرقم ليرةً. الصندوق المقيَّم بالسعر يعرض الليرة ومعادلها في سطره.
    const equivalent = g.boxes.some((b) => !b.native && b.cardCurrency && b.amountCurrency && b.cardCurrency !== b.amountCurrency)
      ? ` <span class="muted ds-eq">(بمعادل ${g.boxes[0]?.amountCurrency === "USD" ? "الدولار" : escapeHtml(g.boxes[0]?.amountCurrency || "")})</span>`
      : "";
    return `
      <div class="ds-liq-group">
        <div class="ds-liq-head"><span class="dm-sec">${escapeHtml(g.label)}${equivalent}</span><span class="ds-liq-sum">${liquidityTotalsMarkup(g.totals)}</span></div>
        <div class="ds-table-wrap"><table class="dm-table"><thead><tr><th>الصندوق</th><th>الرصيد</th></tr></thead><tbody>${rows}</tbody></table></div>
      </div>`;
  }).join("");

  const excludedNote = model.excluded.length
    ? ` · مستبعد من السيولة: ${model.excluded.map((c) => escapeHtml(c)).join("، ")} (فروقات الصناديق)`
    : "";
  const rateLine = model.sypRate
    ? `<p class="muted ds-note">💱 سعر الصرف المعتمد في الإداري: <span dir="ltr">${escapeHtml(model.sypRate.sypPerUsd.toLocaleString("en-US"))}</span> ل.س للدولار${model.sypRate.from ? ` (ساري من ${escapeHtml(model.sypRate.from)})` : ""} — الصناديق السورية محسوبة في الإجمالي بمعادل رصيدها بالليرة على هذا السعر · آخر تحديث للأرصدة: ${escapeHtml(lastSync)}</p>`
    : "";
  const mismatchLine = model.mismatches.length
    ? `<div class="report-status ds-liq-stale">⚠ رصيد لا يطابق بطاقة الحساب في الإداري: ${model.mismatches.map((x) => `${escapeHtml(String(x.code || ""))} (${escapeHtml(String(x.field || ""))}: فرق ${escapeHtml(dailyMovementFmt(x.diff))})`).join("، ")}. راجع الإداري قبل الاعتماد على هذا الرقم.</div>`
    : "";
  return `
    ${badge}
    ${statusLine}
    ${mismatchLine}
    ${rateLine}
    <div class="dm-cards ds-cards">${model.totals.map((x) => dailySummaryCard(`${dailySummaryMoney(x.closing, x.currency)}${x.incomplete ? " +؟" : ""}`, `إجمالي السيولة (${x.currency === "USD" ? "بالدولار" : x.currency === "SYP" ? "بالليرة" : x.currency})`, x.currency === "USD" && model.sypRate ? "السوري بسعر الصرف المعتمد" : "")).join("")}</div>
    ${groupsMarkup}
    <p class="muted ds-note">الأرصدة تراكمية حتى آخر مزامنة، وكل صندوق يُحسب مرة واحدة، ولا تُجمع العملات المختلفة${excludedNote}.</p>`;
}

async function loadLiquidity({ quiet = false } = {}) {
  if (!isOwner() || !dataStore.getDailyMovementReport || state.liquidityLoading) return;
  state.liquidityLoading = true;
  state.liquidityCheckedAt = Date.now();
  if (!quiet) render();
  const before = state.liquidityReport?.id || null;
  try {
    // بلا تاريخ: أحدث تقرير على الإطلاق — السيولة حالية لا تتبع التاريخ المختار.
    const rep = await dataStore.getDailyMovementReport(null);
    if (rep) state.liquidityReport = rep;
    state.liquidityError = null;
  } catch (error) {
    // نحتفظ بآخر تقرير ناجح؛ الخطأ يظهر تحذيراً فقط.
    state.liquidityError = safeErrorMessage(error);
  } finally {
    state.liquidityLoading = false;
    if (!quiet || (state.liquidityReport?.id || null) !== before || state.liquidityError) renderAfterPeriodicRefresh();
  }
}

function dailySummaryPage() {
  if (!state.session || !isOwner()) {
    return shell(`<section class="panel"><p class="muted">الملخص اليومي متاح لحساب المالك فقط.</p></section>`);
  }
  const date = state.dailyMovementDate || todayIsoDate();
  return shell(`
    <section class="panel wide daily-summary-page">
      <div class="ds-head">
        <p class="muted" style="margin:0">المبيعات والكميات ودفعات الزبائن حسب التاريخ المختار، والسيولة رصيد حالي للصناديق.</p>
        ${dailyMovementControls()}
      </div>

      <section class="ds-section" aria-labelledby="ds-sales-title">
        <h3 class="ds-title" id="ds-sales-title">📊 ملخص المبيعات اليومية</h3>
        ${dailySalesSummarySection(date)}
        ${dailySalesChartSection()}
      </section>

      <section class="ds-section" aria-labelledby="ds-liq-title">
        <h3 class="ds-title" id="ds-liq-title">💰 السيولة الحالية</h3>
        ${liquiditySection()}
      </section>

      <section class="ds-section" aria-labelledby="ds-details-title">
        <h3 class="ds-title" id="ds-details-title">📋 تفاصيل الحركة اليومية</h3>
        ${dailyMovementDetailsSection()}
      </section>
    </section>
  `);
}

function reportsPage() {
  if (!state.session) {
    return shell(`<section class="panel"><p class="muted">سجّل الدخول للوصول إلى التقارير.</p></section>`);
  }
  const balItems = latestCustomerBalanceItems();
  const customerOptions = balItems
    .slice()
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ar"))
    .map((it) => `<option value="${escapeHtml(it.name || "")}"></option>`)
    .join("");
  // الزبون يُمرَّر **كعنصر** لا كاسم: العنصر يحمل customerGuid، والاسم لا يحمل هوية.
  const selectedCustomerItem = balItems.find((it) => customerKey(it) === state.selectedCustomerKey) || null;
  const selectedCustomerName = selectedCustomerItem ? (selectedCustomerItem.name || "") : "";
  const selInvoices = selectedCustomerItem ? customerInvoicesFor(selectedCustomerItem) : [];
  // تحذير الانشطار يُعرض مع القائمة وبدونها: فاتورة ناقصة من كشف غير فارغ أخطر
  // من كشف فارغ، لأن الكشف يبدو مكتملاً.
  const identityWarn = [invoiceIdentityWarning(), invoicesIncompleteWarning(),
    selectedCustomerItem ? customerInvoicesIncompleteNote(selectedCustomerItem) : "", frozenAmeenBalanceNote()]
    .filter(Boolean);
  const identityWarnMarkup = identityWarn
    .map((w) => `<p class="muted" style="margin-top:10px">⚠ ${escapeHtml(w)}</p>`)
    .join("");
  const invoicesMarkup = !selectedCustomerName
    ? '<p class="muted" style="margin-top:10px">اختر زبوناً (أو اكتب اسمه) لعرض فواتيره ومحتوياتها.</p>'
    : !selInvoices.length
      ? `<p class="muted" style="margin-top:10px">${escapeHtml(customerInvoicesEmptyText(selectedCustomerItem))}</p>${identityWarnMarkup}`
      : `<div style="margin-top:12px">
          <div class="sec">📋 فواتير «${escapeHtml(selectedCustomerName)}» (${selInvoices.length}) — اضغط فاتورة لرؤية محتوياتها</div>
          ${identityWarnMarkup}
          ${selInvoices.map((inv) => `
            <details class="acc-group" style="margin:6px 0">
              <summary class="acc-summary"><span class="acc-title">${inv.isReturn ? "🔁 مرتجع" : "🧾 فاتورة"} ${escapeHtml(inv.number || "")}${escapeHtml(invoiceAmeenRefNote(inv))} — ${escapeHtml(inv.date || "")}</span><span class="acc-count" style="${inv.isReturn ? "color:#16794f" : ""}">${escapeHtml(formatMoney(inv.total || 0))} $</span></summary>
              <div class="acc-body">
                <table class="dm-table" style="width:100%">
                  <thead><tr><th>المادة</th><th>الكمية</th><th>سعر الوحدة</th></tr></thead>
                  <tbody>
                    ${(inv.lines || []).map((l) => `<tr><td>${escapeHtml(l.material || "")}</td><td>${escapeHtml(invoiceLineQty(l))}</td><td>${escapeHtml(invoiceLinePrice(l, inv))}</td></tr>`).join("")}
                  </tbody>
                </table>
                <p class="muted" style="margin:6px 2px 0">${inv.isReturn ? "إجمالي المرتجع" : "إجمالي الفاتورة"}: <b>${escapeHtml(customerAmountText(selectedCustomerItem, inv.total || 0))} $</b></p>
                <button class="button secondary mini-button" type="button" data-action="gen-invoice-doc" data-inv-guid="${escapeHtml(String(inv.guid || ""))}" data-inv-number="${escapeHtml(String(inv.number || ""))}" data-inv-date="${escapeHtml(String(inv.date || ""))}" data-customer="${escapeHtml(selectedCustomerName)}" style="margin-top:8px">📄 ${inv.isReturn ? "تصدير فاتورة المرتجع PDF" : "تصدير الفاتورة PDF (مع الأصناف)"}</button>
              </div>
            </details>`).join("")}
        </div>`;

  return shell(`
    <section class="panel wide reports-page">
      <p class="muted" style="margin:0 0 16px">كل التقارير في مكان واحد. اضغط على عنوان أي تقرير ليفتح للأسفل.${isOwner() ? ' حركة اليوم (المبيعات والدفعات والكميات) انتقلت إلى <a href="#" data-route="dailySummary">🗓️ الملخص اليومي</a>.' : ""}</p>

      <details class="acc-group">
        <summary class="acc-summary"><span class="acc-title">📊 تقرير الذمم (أرصدة الزبائن)</span><span class="acc-count">PDF</span></summary>
        <div class="acc-body report-card">
          <p class="muted">إجمالي المبالغ المستحقة على الزبائن مع أعلى ٤٠ زبوناً مديناً.</p>
          <button class="button primary" type="button" data-action="report-receivables"${balItems.length ? "" : " disabled"}>📊 تنزيل تقرير الذمم PDF</button>
        </div>
      </details>

      <details class="acc-group"${selectedCustomerName ? " open" : ""}>
        <summary class="acc-summary"><span class="acc-title">📄 كشف حساب زبون</span><span class="acc-count">PDF</span></summary>
        <div class="acc-body report-card">
          <p class="muted">كشف حساب رسمي لزبون محدّد: الرصيد الافتتاحي، كل الحركات، والرصيد الختامي.</p>
          <label class="report-field">الزبون
            <input type="text" list="report-customer-list" data-report-customer placeholder="اكتب اسم الزبون أو اختَر من القائمة…" value="${escapeHtml(selectedCustomerName)}" autocomplete="off" dir="auto">
            <datalist id="report-customer-list">${customerOptions}</datalist>
          </label>
          <button class="button primary" type="button" data-action="report-statement"${balItems.length ? "" : " disabled"}>📄 تنزيل كشف الحساب PDF</button>
          ${invoicesMarkup}
    </div>
      </details>

      <details class="acc-group">
        <summary class="acc-summary"><span class="acc-title">📦 تقرير المخزون</span><span class="acc-count">PDF</span></summary>
        <div class="acc-body report-card">
          <p class="muted">تقرير فاتح مرتب مثل النشرة: الغلواز والماستر أولاً، وكل صنف بكمّيته الفعلية من دون دمج. حالة النفاد تُحسب من المخزون وحركة المبيع الحديثة.</p>
          <button class="button primary" type="button" data-action="report-inventory">📦 تنزيل تقرير المخزون PDF</button>
        </div>
      </details>

      <details class="acc-group">
        <summary class="acc-summary"><span class="acc-title">🐢 المواد الراكدة</span><span class="acc-count">PDF</span></summary>
        <div class="acc-body report-card">
          <p class="muted">المواد المكدّسة التي تبيع ببطء: يقارن مخزونك بمعدّل بيعك ويحسب كم شهراً يكفي المخزون — من الأكثر ركوداً للأقل.</p>
          <button class="button primary" type="button" data-action="report-stagnant">🐢 تنزيل تقرير المواد الراكدة PDF</button>
        </div>
      </details>

      <details class="acc-group">
        <summary class="acc-summary"><span class="acc-title">📥 التقرير الشهري للطلبات</span><span class="acc-count">إكسل</span></summary>
        <div class="acc-body report-card">
          <p class="muted">ملف إكسل بكل طلبات الشهر الحالي وملخّص بحالاتها.</p>
          <button class="button secondary" type="button" data-action="export-monthly">📥 تنزيل التقرير الشهري (إكسل)</button>
        </div>
      </details>
    </section>
  `);
}

function exportMonthlyReport() {
  if (!window.XLSX) { setNotice("error", "مكتبة إكسل غير محمّلة."); render(); return; }
  const now = new Date();
  const mo = now.getMonth();
  const yr = now.getFullYear();
  const monthly = state.requests.filter((r) => {
    try { const d = new Date(r.createdAt); return d.getMonth() === mo && d.getFullYear() === yr; }
    catch { return false; }
  });
  if (!monthly.length) { setNotice("error", "لا يوجد طلبات لهذا الشهر."); render(); return; }

  const wb = window.XLSX.utils.book_new();
  const reqWs = window.XLSX.utils.aoa_to_sheet([
    ["رقم الطلب", "العميل", "القناة", "النوع", "الحالة", "الملاحظة", "التاريخ"],
    ...monthly.map((r) => [r.publicId || r.id, r.customer, r.channel, r.type, r.status, r.note, r.createdAt || ""])
  ]);
  window.XLSX.utils.book_append_sheet(wb, reqWs, "الطلبات");

  const stageCounts = REQUEST_STAGES.map((s) => [s, monthly.filter((r) => (r.status || "جديد") === s).length]);
  const sumWs = window.XLSX.utils.aoa_to_sheet([
    ["الحالة", "العدد"], ...stageCounts, ["الإجمالي", monthly.length]
  ]);
  window.XLSX.utils.book_append_sheet(wb, sumWs, "ملخص");

  window.XLSX.writeFile(wb, `tobacco-${yr}-${String(mo + 1).padStart(2, "0")}.xlsx`);
  setNotice("success", "تم تصدير التقرير الشهري.");
  render();
}

function staffPage() {
  if (!state.session) {
    return shell(`<section class="panel"><p class="muted">سجّل الدخول للوصول لهذه الصفحة.</p></section>`);
  }
  const ownerSession = isOwner();
  const roles = [
    { name: "الإدارة", desc: "صلاحيات كاملة لجميع الصفحات", pages: ["الطلبات", "الأمين", "التسعير", "التقارير", "الفواتير", "المراقبة", "الدفع"] },
    { name: "خدمة العملاء", desc: "إدارة الطلبات والتواصل مع العملاء", pages: ["الطلبات", "المراقبة"] },
    { name: "المراقبة", desc: "عرض التقارير فقط", pages: ["التقارير", "المراقبة", "الأمين"] },
    { name: "الدعم الفني", desc: "إدارة المخزون والتسعير", pages: ["الأمين", "التسعير", "الطلبات"] }
  ];
  const rolesHtml = roles.map((r) => `
    <article class="staff-role-card ${state.session.role === r.name ? "active" : ""}">
      <div class="staff-role-head">
        <strong>${escapeHtml(r.name)}</strong>
        ${state.session.role === r.name ? '<span class="staff-badge">دورك الحالي</span>' : ""}
      </div>
      <p class="muted" style="font-size:.85rem;margin:4px 0 8px">${escapeHtml(r.desc)}</p>
      <div class="staff-chips">${r.pages.map((p) => `<span class="staff-chip">${p}</span>`).join("")}</div>
    </article>`).join("");

  return shell(`
    <section class="panel">
      <h3>الموظف الحالي</h3>
      <div class="staff-current">
        <div class="staff-avatar">${escapeHtml((state.session.name || "؟")[0].toUpperCase())}</div>
        <div>
          <strong>${escapeHtml(state.session.name)}</strong>
          <p class="muted" style="font-size:.88rem">${escapeHtml(state.session.role)}</p>
          ${state.session.email ? `<p class="muted" style="font-size:.82rem">${escapeHtml(state.session.email)}</p>` : ""}
        </div>
      </div>
    </section>
    <section class="panel" style="margin-top:16px">
      <h3>الأدوار الوظيفية</h3>
      <div class="staff-roles-grid">${rolesHtml}</div>
    </section>
    ${ownerSession ? `
    <section class="panel" style="margin-top:16px">
      <h3>إضافة موظف جديد</h3>
      <p class="muted" style="margin-bottom:12px">أضف حسابات الموظفين من منصة Supabase ثم شارك بيانات الدخول معهم.</p>
      <ol class="staff-steps">
        <li>افتح لوحة Supabase: <strong><span dir="ltr">Authentication → Users</span></strong></li>
        <li>اضغط <strong><span dir="ltr">Add User</span></strong> ثم أدخل البريد وكلمة المرور</li>
        <li>شارك بيانات الدخول مع الموظف بشكل آمن</li>
        <li>الموظف يختار دوره عند تسجيل الدخول</li>
      </ol>
    </section>` : ""}
  `);
}

function searchPage() {
  const q = state.globalSearch.trim().toLowerCase();
  if (!q) return shell(`<section class="panel"><p class="muted">اكتب كلمة بحث في شريط الأعلى.</p></section>`);

  const results = [];
  state.requests.forEach((r) => {
    if ((r.customer || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q)) {
      results.push({ type: "طلب", label: `${r.publicId || r.id} — ${r.customer}`, sub: (r.note || "").slice(0, 50), route: "requests" });
    }
  });
  const invItems = reportItems(latestStockReport());
  invItems.forEach((i) => {
    if ((i.name || "").toLowerCase().includes(q)) {
      results.push({ type: "مخزون", label: i.name, sub: `الكمية: ${i.qty ?? "—"}`, route: "ameen" });
    }
  });
  const balItems = Array.isArray(state.customerBalanceReports?.[0]?.items) ? state.customerBalanceReports[0].items : [];
  balItems.forEach((c) => {
    const name = c.customer_name || c.name || "";
    if (name.toLowerCase().includes(q)) {
      results.push({ type: "عميل", label: name, sub: `الرصيد: ${c.balance ?? "—"}`, route: "balances" });
    }
  });
  (state.purchaseInvoices || []).forEach((p) => {
    const supplierMatch = (p.supplierName || "").toLowerCase().includes(q);
    const itemMatch = (p.items || []).some((item) => (item.name || "").toLowerCase().includes(q));
    if (supplierMatch || itemMatch) {
      results.push({ type: "مشتريات", label: `${p.publicId} — ${p.supplierName}`, sub: `${(p.items || []).length} صنف · ${p.orderDate}`, route: "purchases" });
    }
  });

  const rows = results.slice(0, 20).map((r) => `
    <button class="search-result-row" data-route="${escapeHtml(r.route)}" data-search-nav>
      <span class="search-result-type">${escapeHtml(r.type)}</span>
      <span class="search-result-label">${escapeHtml(r.label)}</span>
      <small class="muted">${escapeHtml(r.sub)}</small>
    </button>`).join("");

  return shell(`
    <section class="panel">
      <p class="muted" style="margin-bottom:16px">${results.length} نتيجة لـ "<strong>${escapeHtml(state.globalSearch)}</strong>"</p>
      ${rows || '<p class="muted">لا توجد نتائج.</p>'}
    </section>
  `);
}

function monitoring() {
  const openRequests = state.requests.filter((request) => request.status !== "مغلق").length;
  const closedRequests = state.requests.length - openRequests;
  const cards = [
    { label: "طلبات مفتوحة", value: String(openRequests), trend: "من سجل الطلبات" },
    { label: "طلبات مغلقة", value: String(closedRequests), trend: "تمت متابعتها" },
    ...monitoringCards.slice(1)
  ];

  return shell(`
    <section class="panel wide">
      <div class="section-head">
        <div>
          <p class="eyebrow">المراقبة التشغيلية</p>
          <h2>مراقبة خدمة العملاء</h2>
        </div>
      </div>
      <div class="status-board full">
        ${cards.map(statusCard).join("")}
      </div>
      <div class="audit-note">
        <strong>ملاحظة تشغيلية:</strong>
        <span>${dataStore.isConfigured() ? "هذه المؤشرات تقرأ من جدول الطلبات في Supabase." : "هذه المؤشرات تجريبية وتعتمد على الحفظ المحلي في هذا المتصفح."}</span>
      </div>
    </section>
  `);
}

function payments() {
  return shell(`
    <section class="panel wide form-layout">
      <div>
        <p class="eyebrow">المدفوعات</p>
        <h2>الدفع الإلكتروني</h2>
        <p class="muted">واجهة الدفع جاهزة كتصميم، لكن التفعيل الحقيقي يحتاج حساب مزود دفع ومراجعة شروطه لنشاط الشركة وبلد التشغيل.</p>
      </div>
      <div class="payment-box">
        <strong>${escapeHtml(appConfig.paymentStatus)}</strong>
        <p>المرحلة التالية: اختيار مزود دفع مناسب، ثم وضع مفاتيح الاختبار في بيئة آمنة، وليس داخل الواجهة.</p>
        <button class="button primary" type="button" disabled>الدفع غير مفعل بعد</button>
      </div>

      <div class="payment-record-section" style="margin-top:18px">
        <h4>📄 سند صرف / دفع</h4>
        <p class="muted" style="font-size:.85rem;margin:0 0 8px">أنشئ سند صرف رسمي (PDF) بالتصميم المعتمد للمبالغ المدفوعة: مورّد، مصروف، سلفة… إلخ.</p>
        <form class="payment-record-form" data-form="voucher-payment">
          <div class="payment-form-row">
            <label>المستفيد / الجهة<input name="name" maxlength="120" placeholder="اسم المورّد أو الجهة" required></label>
            <label>المبلغ<input name="amount" type="text" inputmode="decimal" dir="ltr" placeholder="0" required></label>
          </div>
          <div class="payment-form-row">
            <label>العملة<input name="cur" value="ل.س" maxlength="10"></label>
            <label>التاريخ<input name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" required></label>
          </div>
          <label>طريقة الدفع<input name="method" maxlength="60" placeholder="نقداً / حوالة / شيك…"></label>
          <label>البيان / ملاحظة<input name="notes" maxlength="300" placeholder="سبب الصرف أو بيان الدفعة"></label>
          <button class="button primary mini-button" type="submit">📄 توليد سند صرف PDF</button>
        </form>
      </div>
    </section>
  `);
}

function renderMarkdown(text) {
  const safe = escapeHtml(String(text ?? ""));
  return safe
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^#{1,3} (.+)$/gm, (_, t) => `<strong style="display:block;margin:8px 0 4px">${t}</strong>`)
    .replace(/^[-•] (.+)$/gm, (_, t) => `<span style="display:block;padding-right:8px">• ${t}</span>`)
    .replace(/\n\n+/g, "<br><br>")
    .replace(/\n/g, "<br>");
}

async function sendAiMessage(input) {
  const message = input.trim();
  if (!message || state.aiLoading) return;

  state.aiMessages.push({ role: "user", content: message });
  state.aiLoading = true;
  render();

  const scrollBottom = () => {
    const el = document.getElementById("ai-messages");
    if (el) el.scrollTop = el.scrollHeight;
  };
  setTimeout(scrollBottom, 30);

  try {
    const messages = state.aiMessages
      .filter((item) => item.role === "user" || item.role === "assistant")
      .map((item) => ({ role: item.role, content: item.content }));
    const result = await dataStore.askFinancialAssistant(messages, state.aiProvider);
    state.aiMessages.push({ role: "assistant", content: result.reply || "لم تصل إجابة من الخادم." });
  } catch (err) {
    state.aiMessages.push({ role: "assistant", content: `⚠️ خطأ: ${err.message}` });
  } finally {
    state.aiLoading = false;
    render();
    setTimeout(scrollBottom, 50);
  }
}

function aiAssistant() {
  if (!state.session) {
    return shell(`
      <section class="panel">
        <h2>غير مصرح</h2>
        <p class="muted">المساعد الذكي متاح للموظفين بعد تسجيل الدخول. سجّل الدخول للوصول.</p>
      </section>
    `);
  }

  const msgs = state.aiMessages;

  const messagesHtml = msgs.length === 0
    ? `<div class="ai-welcome">
         <p class="ai-welcome-title">مرحباً في المساعد الذكي</p>
         <p class="muted">اسأل عن الصناديق، الذمم، المبيعات، الأرباح أو المصروفات. البيانات للقراءة والتحليل فقط.</p>
       </div>`
    : msgs.map((m) => `
        <div class="ai-message ${m.role === "user" ? "ai-user" : "ai-bot"}">
          <div class="ai-bubble">${m.role === "assistant" ? renderMarkdown(m.content) : escapeHtml(m.content)}</div>
        </div>`).join("") +
      (state.aiLoading
        ? `<div class="ai-message ai-bot"><div class="ai-bubble ai-thinking"><span></span><span></span><span></span></div></div>`
        : "");

  return shell(`
    <section class="panel wide ai-panel">
      <div class="ai-toolbar">
        <div class="ai-provider-tabs"><span class="ai-tab active">المساعد المالي الآمن</span></div>
        <div class="ai-toolbar-end">
          ${msgs.length > 0 ? `<button class="button secondary" style="font-size:0.8rem;padding:4px 12px" data-action="ai-clear">مسح</button>` : ""}
          <span class="status-pill success">قراءة فقط من الإداري</span>
        </div>
      </div>

      <div class="notice-panel success" style="margin-bottom:12px">
        <strong>متصل بتقارير برنامج الإداري</strong>
        <span>البيانات تبقى داخل Supabase ولا تُرسل لأي جهة خارجية، ولا يستطيع المساعد تعديل أي حساب أو قيد.</span>
      </div>

      <div class="ai-messages" id="ai-messages">${messagesHtml}</div>

      <form class="ai-input-row" data-form="ai-chat">
        <textarea
          class="ai-textarea"
          name="message"
          placeholder="مثال: ما أرصدة الصناديق اليوم؟"
          rows="2"
          dir="auto"
          ${state.aiLoading ? "disabled" : ""}
        ></textarea>
        <button class="button primary ai-send" type="submit" ${state.aiLoading ? "disabled" : ""}>إرسال</button>
      </form>
    </section>
  `);
}

// ============================================================================
// ===== فاتورة مبيعات (route: sales) — نواة MVP =====
// تنشئ فاتورة جملة (دولار) أو مفرق
// (ليرة سورية)، تُحفظ عبر dataStore.createSharedDocument كمستند sales_invoice،
// وتُطبع بإعادة استخدام قالب طباعة الفاتورة.
// TODO (خارج النواة الحالية عمداً): خصم المخزون، تقييد الذمم، صلاحيات المدير/
// المحاسب، المرتجعات، آخر سعر للزبون، رصيد الزبون الحيّ، معلومات المستودعات،
// ومزامنة رقم الفاتورة التسلسلي مع الأمين.
// ============================================================================

// ── تفاصيل الصنف (تكلفة + مستودعات) — متطلبا 9 و16 ────────────────────────────
// المصدر: تقرير ameen_item_details الذي يرفعه tools/push-item-details.ps1.
// التكلفة في الأمين (mt000.AvgPrice) هي متوسط تكلفة **الوحدة الأولى (كروز)**
// بالدولار؛ تكلفة الكرتونة = التكلفة × معامل الوحدة الثانية.
// تحقق 2026-07-25: ماستر طويل ورق 7.044 × 50 = 352$ مقابل بيع 354$.
async function loadItemDetails() {
  if (state.itemDetails || !dataStore.getLatestItemDetailsReport) return;
  try {
    const report = await dataStore.getLatestItemDetailsReport();
    if (!report || !Array.isArray(report.items)) return;
    // التطبيع على الطرفين إلزامي: item_key في Supabase غير متسق أحياناً
    // (همزات/تاء مربوطة)، فالمطابقة الخام تُسقط ~85 صنفاً من 316.
    const map = {};
    for (const entry of report.items) {
      if (!entry) continue;
      const k = normalizeItemName(entry.name || entry.key || "");
      if (k && !map[k]) map[k] = entry;
    }
    state.itemDetails = map;
    state.itemDetailsAt = report.summary?.syncedAt || report.created_at || "";
    state.itemDetailsProvider = String(report.summary?.provider || "").toLowerCase() === "edari" ? "edari" : "ameen";
  } catch (_) {
    // ميزة عرض فقط — تجاهل الفشل بصمت ولا تعطّل الفاتورة
  }
}

function salesDetailsFor(item) {
  if (!item || !state.itemDetails) return null;
  // نطابق بالاسم المطبّع أولاً (الأوثق)، ثم بالمفتاح المطبّع، ثم بالمفتاح الخام.
  return (
    state.itemDetails[normalizeItemName(item.itemName || "")] ||
    state.itemDetails[normalizeItemName(item.itemKey || "")] ||
    state.itemDetails[item.itemKey] ||
    null
  );
}

// التكلفة تُقرأ حصراً من item_costs المحمي بـRLS (is_owner) عبر itemCostFor —
// لا من تقرير المستودعات، لأن inventory_reports يقرأه كل موظف مسجّل بينما
// التكلفة والربح للمدير فقط (متطلبا 17 و20). غير المدير يرجع له null دائماً،
// والحماية على مستوى قاعدة البيانات لا مجرد إخفاء بالواجهة.
function salesUnitCost(item) {
  const row = itemCostFor({ name: item?.itemName, key: item?.itemKey });
  const value = Number(row?.avg_cost || 0);
  return value > 0 ? { value, basis: "متوسط" } : { value: 0, basis: "" };
}

function salesEmptyRow() {
  return { q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false };
}

function salesToEnglishDigits(value) {
  return String(value ?? "")
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
}

function salesCurrentMode() {
  return state.salesMode === "mufrak" ? "mufrak" : "jumla";
}

function salesCurrencySymbol(mode) {
  return mode === "mufrak" ? "ل.س" : "$";
}

function salesItemByKey(key) {
  if (!key) return null;
  return (state.approvedPriceItems || []).find((item) => item.itemKey === key) || null;
}

function salesUnit2Factor(item) {
  const factor = Number(item?.unit2Factor || 1);
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

function salesRetailPrice(item) {
  const retail = item?.pricePayload?.retail;
  return Number((retail && retail.price) || 0);
}

function salesUnitLabel(item, unit) {
  if (!item) return unit === "unit1" ? "كروز" : "كرتونة";
  if (unit === "unit1") return item.unit1Name || "كروز";
  return item.unit2Name || "كرتونة";
}

// حساب الإفرادي التلقائي حسب الوضع والوحدة (المرجع: تعليمات المهمة):
//   جملة  → كرتونة = unit2_price ، كروز = unit1_price (بالدولار)
//   مفرق  → كرتونة = round(retail × rate) ، كروز = round(retail ÷ factor × rate) (بالليرة)
function salesAutoUnitPrice(item, unit, mode) {
  if (!item) return 0;
  if (mode === "mufrak") {
    const retail = salesRetailPrice(item);
    const rate = Number(state.syriaExchangeRate) || 0;
    if (!(retail > 0) || !(rate > 0)) return 0;
    if (unit === "unit1") return Math.round((retail / salesUnit2Factor(item)) * rate);
    return Math.round(retail * rate);
  }
  if (unit === "unit1") return roundPrice(Number(item.unit1Price || 0));
  return roundPrice(Number(item.unit2Price || 0));
}

// تنسيق رقم للعرض: جملة بخانتين عشريتين، مفرق بأرقام صحيحة وفواصل آلاف — إنجليزية دائماً.
function salesFmt(value, mode) {
  const number = Number(value || 0);
  if (mode === "mufrak") {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(number));
  }
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number);
}

// رقم خام بلا فواصل آلاف (لحقول الإدخال كي لا يعبث بها مُطبِّع الأرقام).
function salesFmtPlain(value, mode) {
  const number = Number(value || 0);
  if (mode === "mufrak") return String(Math.round(number));
  return (Math.round((number + Number.EPSILON) * 100) / 100).toFixed(2);
}

function salesMoney(value, mode) {
  if (mode === "mufrak") return `${salesFmt(value, "mufrak")} ل.س`;
  return `$${salesFmt(value, "jumla")}`;
}

// الرقم المعروض للمستخدم هو كود الأمين (mt000.Code) لأنه ما يقرأه على بطاقة الصنف؛
// وitemNumber ترقيم الأمين الداخلي التسلسلي. نرجع إليه فقط إن لم يصل الكود بعد.
function salesItemCode(item) {
  return String(item?.itemCode || item?.itemNumber || "");
}

// بحث/مطابقة جزئية على كود الأمين والرقم الداخلي والاسم معاً — البحث بالرقمين مقصود
// كي لا يتعطّل من حفظ الترقيم الداخلي القديم بعد تحويل العرض إلى الكود.
function salesSearchItems(query, limit = 8) {
  const raw = String(query || "").trim();
  if (!raw) return [];
  const list = state.approvedPriceItems || [];
  if (!list.length) return [];
  const normalizedQuery = normalizeItemName(raw);
  const digits = normalizeNumericText(raw, { allowNegative: false, allowDecimal: false });
  const scored = [];
  for (const item of list) {
    // الكود أولاً في الترتيب كي تفوز مطابقته عند التعادل مع رقم داخلي لصنف آخر.
    const numbers = [String(item.itemCode || ""), String(item.itemNumber || "")].filter(Boolean);
    const normalizedName = normalizeItemName(item.itemName || "");
    let score = -1;
    if (digits) {
      for (const number of numbers) {
        if (number === digits) score = Math.max(score, 100);
        else if (number.startsWith(digits)) score = Math.max(score, 92);
        else if (number.includes(digits)) score = Math.max(score, 74);
      }
    }
    if (normalizedQuery) {
      if (normalizedName === normalizedQuery) score = Math.max(score, 96);
      else if (normalizedName.startsWith(normalizedQuery)) score = Math.max(score, 86);
      else if (normalizedName.includes(normalizedQuery)) score = Math.max(score, 62);
    }
    if (score >= 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.item.itemName || "").localeCompare(String(b.item.itemName || ""), "ar"));
  return scored.slice(0, limit).map((entry) => entry.item);
}

function salesSuggestionsHtml(rowIndex, query) {
  const matches = salesSearchItems(query, 8);
  if (!matches.length) return "";
  const mode = salesCurrentMode();
  return matches
    .map((item) => {
      const code = salesItemCode(item);
      const number = code
        ? `<span class="sales-suggest-num" dir="ltr">${escapeHtml(code)}</span>`
        : `<span class="sales-suggest-num muted">—</span>`;
      const auto = salesAutoUnitPrice(item, "unit2", mode);
      const priceHint = auto > 0
        ? `<span class="sales-suggest-price" dir="ltr">${escapeHtml(salesMoney(auto, mode))}</span>`
        : `<span class="sales-suggest-price muted">بلا سعر</span>`;
      return `<button type="button" class="sales-suggest-item" data-sales-pick="${escapeHtml(item.itemKey)}" data-sales-row="${rowIndex}">${number}<span class="sales-suggest-name">${escapeHtml(item.itemName)}</span>${priceHint}</button>`;
    })
    .join("");
}

function salesRowComputed(row) {
  const item = row && row.key ? salesItemByKey(row.key) : null;
  const qty = toNumber(row?.qty);
  const price = toNumber(row?.price);
  return { item, qty, price, lineTotal: qty * price };
}

function salesTotals() {
  const grand = (state.salesRows || []).reduce(
    (sum, row) => sum + (row.key ? toNumber(row.qty) * toNumber(row.price) : 0),
    0
  );
  const discount = Math.max(0, toNumber(state.salesDiscount));
  const net = Math.max(0, grand - discount);
  const paid = state.salesPayMethod === "cash" ? net : Math.max(0, toNumber(state.salesPaid));
  const remaining = net - paid;
  return { grand, discount, net, paid, remaining };
}

// حالة المتبقّي بلغة المحاسبة: موجب = على الزبون، سالب = له عندنا، وصفر = مسدّد.
// العتبة تختلف بالعملة: الليرة أرقام صحيحة، والدولار خانتان عشريتان.
function salesRemainingState(remaining, mode) {
  const epsilon = mode === "mufrak" ? 0.5 : 0.005;
  if (Math.abs(remaining) < epsilon) return { status: "settled", label: "مسدّد" };
  if (remaining > 0) return { status: "due", label: "عليه" };
  return { status: "credit", label: "له" };
}

function salesResolvedRows() {
  return (state.salesRows || []).filter((row) => row.key && toNumber(row.qty) > 0 && toNumber(row.price) > 0);
}

// ترقيم الفواتير مأخوذ من سلاسل ترقيم الأمين نفسها، لا من عدّاد محلي مستقل:
// وضع الجملة يتابع سلسلة «مبيعات»، ووضع المفرق يتابع سلسلة «مبيعات مركز».
// المصدر تقرير ameen_invoice_series الذي يرفعه tools/push-invoice-series.ps1.
//
// لماذا ليس من ameen_customer_invoices: ذاك التقرير يشترط اسم زبون غير فارغ،
// ومعظم فواتير «مبيعات مركز» بلا اسم — فأكبر رقم فيه ليس آخر رقم فعلي. كما أنه
// لا يحمل نوع الفاتورة أصلاً، والأمين يستعمل سلسلة مستقلة لكل نوع (ست سلاسل:
// ثلاث للمبيعات وثلاث للمرتجعات)، فخلطها يعطي رقم أكبر سلسلة لكل الأوضاع.
//
// قاعدة أساسية باقية كما كانت: الرقم يُعرض بلا حجز، ولا يُحجز إلا بعد نجاح الحفظ.
// لذلك فتح الشاشة أو إعادة تحميلها أو فشل الحفظ لا يستهلك رقماً ولا يترك فجوة.

// سلسلة الأمين المقابلة لكل وضع. المعرّف هو المفتاح الثابت (لا يتغيّر بإعادة
// تسمية نوع الفاتورة في الأمين)، والاسم احتياط عند استبدال قاعدة السنة.
const SALES_AMEEN_SERIES = {
  jumla: { guid: "7f5b0921-61f3-4f23-a1f4-fbfae4144bf4", name: "مبيعات" },
  mufrak: { guid: "cc1097b1-662d-4d80-8e4e-3b493249591c", name: "مبيعات مركز" }
};

// بعد تحويل مجال الفواتير إلى الإداري (2026-12-13) ينشر ناشر الإداري التقرير نفسه (summary.provider = "edari") بسلسلة
// لكل دفتر: "edari-book:<نوع الفاتورة>:<الدفتر>" (منتِج تقارير الإداري). الجملة دفتر
// المبيعات 4:1 والمفرق دفتر «مبيعات مركز» 4:0 (mapping.books). تقرير الإداري لا يُطابَق بالاسم: الدفتر وحده.
const SALES_EDARI_SERIES = {
  jumla: { guid: "edari-book:4:1", name: "مبيعات" },
  mufrak: { guid: "edari-book:4:0", name: "مبيعات مركز" }
};

function salesSeriesFromEdari() {
  return String(state.invoiceSeriesReport?.summary?.provider || "").toLowerCase() === "edari";
}

function salesSeriesTarget(mode) {
  const table = salesSeriesFromEdari() ? SALES_EDARI_SERIES : SALES_AMEEN_SERIES;
  return table[mode === "mufrak" ? "mufrak" : "jumla"];
}

// سلسلة الترقيم الحيّة من التقرير — بالمعرّف أولاً ثم (للأمين وحده) بالاسم بعد التطبيع.
function salesAmeenSeries(mode) {
  const target = salesSeriesTarget(mode);
  const items = Array.isArray(state.invoiceSeriesReport?.items) ? state.invoiceSeriesReport.items : [];
  const byGuid = items.find((s) => String(s?.typeGuid || "").toLowerCase() === target.guid);
  if (byGuid) return byGuid;
  if (salesSeriesFromEdari()) return null;
  const wanted = normalizeItemName(target.name);
  return items.find((s) => normalizeItemName(s?.typeName || "") === wanted) || null;
}

// العدّاد المحلي صار طبقة فوق رقم الأمين لا بديلاً عنه: يمنع تكرار الرقم بين
// فاتورتين أُصدرتا من الموقع قبل وصول المزامنة التالية. مفتاح مستقل لكل سلسلة.
function salesSeqState(mode) {
  const key = "sales-invoice-seq-" + (mode === "mufrak" ? "mufrak" : "jumla");
  const raw = Number(readJson(key, 0));
  return { key, seq: Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0 };
}

// الرقم المعروض: الأكبر بين «تالي الأمين» و«تالي العدّاد المحلي»، بلا أي حجز.
// يرجع نصاً فارغاً إذا لم تصل المزامنة — ولا يخمّن رقماً أبداً، لأن رقماً مخترَعاً
// قد يصطدم بفاتورة قائمة في الأمين. بلا أي تغيير — تبقى صارمة دائماً (راجع
// SALES_PRINT_GRACE_MAX_AGE_MS أدناه: التسامح لا يمنح رقماً تخمينياً إطلاقاً،
// بل مسودة بلا رقم — فهذه الدالة لا تحتاج معرفة حالة التسامح أصلاً).
function peekSalesInvoiceNumber(mode) {
  const st = salesSeriesState(mode);
  if (!st.usable) return "";
  const ameenNext = Math.floor(Number(st.series?.nextNo) || 0);
  if (!(ameenNext > 0)) return "";
  const local = salesSeqState(st.mode).seq;
  return String(Math.max(ameenNext, local + 1));
}

// الحجز الفعلي بعد نجاح الحفظ: يرفع العدّاد ليشمل هذه الفاتورة، ولا يُنقصه أبداً.
function salesReserveInvoiceNo(no, mode) {
  const seq = Number(String(no ?? "").trim());
  if (!Number.isFinite(seq) || seq <= 0) return;
  const current = salesSeqState(mode || salesCurrentMode());
  if (current.seq >= seq) return;
  writeJson(current.key, Math.floor(seq));
}

function ensureSalesInvoiceNo() {
  const mode = salesCurrentMode();
  // تبديل الوضع يبدّل السلسلة، فالرقم المخبّأ لوضعٍ آخر لا يصلح.
  if (!state.salesInvoiceNo || state.salesInvoiceNoMode !== mode) {
    state.salesInvoiceNo = peekSalesInvoiceNumber(mode);
    state.salesInvoiceNoMode = mode;
  }
  return state.salesInvoiceNo;
}

// عمر المزامنة المسموح به قبل منع إصدار رقم **للحفظ**. المهمة المجدولة تعمل
// كل 5 دقائق، فـ15 دقيقة تعني ثلاث دورات فائتة — أي أن المزامنة متوقفة فعلاً
// لا متأخرة. يبقى هذا الحد بلا أي تغيير — يحكم salesSaveInvoice حصراً.
const SALES_SERIES_MAX_AGE_MS = 15 * 60000;

// نافذة تسامح إضافية — للطباعة/تصدير PDF فقط، وليست للحفظ إطلاقاً، وليست
// تسامحاً في **الرقم** بل في **إمكانية طباعة مسودة بلا رقم إطلاقاً** (ملاحظة
// Codex P1 على PR #144: رقم "تقديري" مطبوع قد يتصادم فعلياً مع فاتورة أُدخلت
// مباشرة بالأمين أو من جهاز آخر خلال هذه النافذة — العدّاد المحلي لا يكتشف
// إصداراً خارجياً كهذا. الحل: صفر احتمال تصادم لأنه لا يُطبع أي رقم حقيقي
// إطلاقاً أثناء التدهور، فقط مسودة SALES_DRAFT_INVOICE_NO الواضحة). الطباعة
// معاينة بلا التزام: لا تحجز رقماً ولا تكتب شيئاً بقاعدة البيانات (الحجز
// الفعلي يحدث حصراً داخل salesSaveInvoice بعد نجاح الحفظ، عبر إعادة جلب
// طازجة وإعادة فحص صارمة لم تتغيّر). تجاوز هذه النافذة الأوسع أيضاً يعني على
// الأرجح انقطاعاً مستمراً
// حقيقياً (لا عطلاً عابراً كانقطاع Meshnet المؤقت الذي دفع هذا الإصلاح)،
// فتبقى الطباعة محجوبة أيضاً حينها.
const SALES_PRINT_GRACE_MAX_AGE_MS = 60 * 60000;

// إعادة جلب تقرير السلاسل عند الطلب. لا يرمي أبداً: فشل الشبكة يترك القراءة
// السابقة كما هي، ويتكفّل فحص العمر بعده بمنع الإصدار إن كانت قديمة.
async function refreshInvoiceSeries() {
  try {
    if (!dataStore.getInvoiceSeriesReport) return;
    const report = await dataStore.getInvoiceSeriesReport();
    if (report) state.invoiceSeriesReport = report;
  } catch {
    // تُترك القراءة السابقة — فحص العمر هو خط الدفاع.
  }
}

// حالة مصدر الترقيم: السلسلة، وعمر القراءة، وهل تصلح لإصدار رقم أصلاً.
// المنع لا التحذير فقط: رقم مبني على قراءة قديمة قد يكون مستهلكاً في الأمين،
// والفاتورة المطبوعة برقم مكرر خطأ محاسبي لا يُصلَح بعد تسليمها للزبون.
function salesSeriesState(mode) {
  const m = mode || salesCurrentMode();
  const target = salesSeriesTarget(m);
  const series = salesAmeenSeries(m);
  const stamp = state.invoiceSeriesReport?.summary?.syncedAt || state.invoiceSeriesReport?.created_at || "";
  const ageMs = stamp ? Date.now() - new Date(stamp).getTime() : NaN;
  const hasAge = Number.isFinite(ageMs) && ageMs >= 0;
  const stale = !hasAge || ageMs > SALES_SERIES_MAX_AGE_MS;
  return { mode: m, target, series, ageMs: hasAge ? ageMs : NaN, stale, usable: !!series && !stale };
}

// عنوان/رقم المستند المطبوع أثناء التدهور — مسودة واضحة بلا أي رقم حقيقي أو
// تخميني إطلاقاً (راجع تعليق SALES_PRINT_GRACE_MAX_AGE_MS للسبب).
const SALES_DRAFT_INVOICE_NO = "مسودة — بلا رقم نهائي";

// شارة تحذير مرئية تُدرَج داخل المستند المطبوع/المصدَّر نفسه أثناء التدهور —
// لا تكفي رسالة التأكيد وحدها (قد يُطوى المستند أو يُصوَّر لاحقاً بمعزل عن
// سياق الشاشة)، فالورقة نفسها يجب أن تُعلن بوضوح أنها مسودة غير رسمية.
function salesDraftBannerHtml(invNo) {
  if (invNo !== SALES_DRAFT_INVOICE_NO) return "";
  return `<div style="background:#fff3cd;border:2px solid #b8860b;color:#5c3d00;font-weight:700;
    text-align:center;padding:8px 12px;margin-bottom:16px;border-radius:6px">
    ⚠️ مسودة غير رسمية — بلا رقم فاتورة نهائي. الرقم الحقيقي يُحدَّد فقط عند الحفظ.
  </div>`;
}

// حالة الطباعة/تصدير PDF تحديداً — أوسع تسامحاً من الحفظ عمداً (راجع تعليق
// SALES_PRINT_GRACE_MAX_AGE_MS أعلاه). لا تُستخدم إطلاقاً من مسار الحفظ.
// degraded=true تعني: مسموح بطباعة مسودة (SALES_DRAFT_INVOICE_NO، بلا أي رقم
// حقيقي) بعد تأكيد صريح من الموظف — الرقم الفعلي يُحسم حصراً لحظة الحفظ.
function salesPrintSeriesState(mode) {
  const st = salesSeriesState(mode);
  if (st.usable) return { ...st, printUsable: true, degraded: false };
  const withinGrace = !!st.series && Number.isFinite(st.ageMs) && st.ageMs <= SALES_PRINT_GRACE_MAX_AGE_MS;
  return { ...st, printUsable: withinGrace, degraded: withinGrace };
}

function salesSeriesAgeText(ageMs) {
  if (!Number.isFinite(ageMs)) return "";
  const mins = Math.floor(ageMs / 60000);
  if (mins < 1) return "الآن";
  if (mins < 60) return `قبل ${mins} دقيقة`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `قبل ${hours} ساعة` : `قبل ${Math.floor(hours / 24)} يوم`;
}

// رسالة المنع الموحّدة — تُستعمل عند الحفظ (حد صارم 15 دقيقة) وعند تجاوز
// الطباعة نافذة التسامح الأوسع (60 دقيقة) أيضاً. صيغة مفهومة لموظف لا يعرف
// أسماء مهام Windows المجدولة — بلا أي تفاصيل تقنية داخلية.
function salesSeriesBlockReason(st) {
  if (!st.series) {
    return "تعذّر إصدار رقم فاتورة — لم تصل بيانات ترقيم الفواتير من نظام المحاسبة بعد. تواصل مع الإدارة.";
  }
  if (st.stale) {
    const age = salesSeriesAgeText(st.ageMs);
    return `تعذّر إصدار رقم فاتورة موثوق — انقطع الاتصال بجهاز المزامنة منذ ${age || "فترة"}. `
      + `تواصل مع الإدارة، أو انتظر عودة الاتصال ثم أعد المحاولة.`;
  }
  return "";
}

// رسالة تحذير الطباعة أثناء التدهور المؤقت — مختلفة عمداً عن رسالة المنع
// الكاملة: توضح أن المتابعة ممكنة بموافقة الموظف، لكن كـ"مسودة" بلا رقم
// حقيقي إطلاقاً (لا "رقم تقديري" — راجع تعليق SALES_PRINT_GRACE_MAX_AGE_MS).
function salesPrintGraceWarning(printSt) {
  const age = salesSeriesAgeText(printSt.ageMs);
  return `⚠️ انقطع الاتصال بجهاز مزامنة الترقيم منذ ${age || "فترة"}.\n`
    + `ستُطبع نسخة "مسودة" بلا رقم فاتورة نهائي — الرقم الحقيقي يُحسم حصراً عند الحفظ `
    + `(والحفظ يبقى محجوباً حتى تعود المزامنة).\n\n`
    + `هل تريد المتابعة بطباعة المسودة الآن؟`;
}

// سطر توضيحي تحت رقم الفاتورة: أي سلسلة، وآخر رقم بالأمين، وعمر المزامنة —
// كي يرى المستخدم بنفسه إن كان الرقم مبنياً على قراءة قديمة.
function salesInvoiceNoHint() {
  const st = salesSeriesState();
  if (st.usable) {
    const age = salesSeriesAgeText(st.ageMs);
    return `سلسلة «${st.series.typeName}» — آخر رقم بالأمين ${st.series.lastNo}${age ? ` (مزامنة ${age})` : ""}`;
  }
  const printSt = salesPrintSeriesState();
  if (printSt.degraded) {
    const age = salesSeriesAgeText(printSt.ageMs);
    return `⚠️ مزامنة متأخرة منذ ${age} — يمكن طباعة مسودة بلا رقم بتأكيد، والحفظ محجوب حتى تعود المزامنة.`;
  }
  return `⚠️ ${salesSeriesBlockReason(st)}`;
}

function salesEnsureTrailingRow() {
  const rows = state.salesRows;
  if (!rows.length || rows[rows.length - 1].key) rows.push(salesEmptyRow());
}

// آخر سعر بِيع به هذا الصنف لهذا الزبون (متطلب 22) — يعيد استعمال البنية الموجودة:
// customerInvoicesFor للمطابقة الذكية بالاسم، وinvoiceLineUnitPrice لحسم وحدة السعر.
//
// حسم الوحدة إلزامي قبل عرض أي رقم: أساس سعر السطر في الأمين قد يكون الكرتونة أو
// الكروز ويختلف من فاتورة لأخرى، ويُحسم بمطابقة مجموع الأسطر مع إجمالي الفاتورة.
// قِيس على بيانات الجهاز (228 فاتورة): النسبة بين الأساسين وسطها 49× وأدناها 5×،
// وصفر فاتورة يتقارب فيها المرشحان — فالحسم قطعي ولا يقلبه حسم أو خصم.
//
// المصدر تقرير ameen_customer_invoices ونافذته محدودة (60 يوماً افتراضاً)، فغياب
// الرقم يعني «لا بيع خلال النافذة» ولا يجوز إظهاره صفراً أو إخفاء السطر بصمت.
// المطابقة بالاسم فقط (أسطر التقرير بلا رقم صنف) فالتطبيع على الطرفين إلزامي.
function salesLastCustomerPrice(item) {
  const typed = String(state.salesCustomer || "").trim();
  if (!item || !typed) return { status: "no_customer" };
  if (!state.customerInvoicesReport) return { status: "no_report" };

  const target = normalizeItemName(item.itemName || "");
  if (!target) return { status: "none" };

  const invoices = customerInvoicesFor(typed).filter((inv) => inv && !inv.isReturn);
  if (!invoices.length) return { status: "no_customer_sales" };

  let best = null;
  for (const inv of invoices) {
    const lines = Array.isArray(inv.lines) ? inv.lines : [];
    for (const line of lines) {
      if (normalizeItemName(line?.material || "") !== target) continue;
      const resolved = invoiceLineUnitPrice(line, inv);
      if (!resolved || !(resolved.price > 0)) continue;
      const date = String(inv.date || "").slice(0, 10);
      // الأحدث يفوز؛ وعند تساوي التاريخ يفوز الأعلى رقم فاتورة (الأحدث تسلسلاً).
      const better =
        !best ||
        date > best.date ||
        (date === best.date && Number(inv.number || 0) > Number(best.number || 0));
      if (better) best = { date, price: resolved.price, unit: resolved.unit, number: inv.number || "" };
    }
  }
  return best ? { status: "ok", ...best } : { status: "none" };
}

// مستمعو إغلاق البطاقة مربوطون بالعناصر مباشرة لا بالتفويض، فيجب إعادة ربطهم بعد أي
// استبدال لمحتوى البطاقة (تحديثها الجراحي عند كتابة اسم الزبون) وإلا صار زر ✕ ميتاً.
function bindSalesInfoClose(root) {
  root.querySelectorAll("[data-sales-info-close]").forEach((el) => {
    el.addEventListener("click", () => {
      state.salesInfoKey = "";
      render();
    });
  });
}

// بطاقة معلومات الصنف: المخزون بالكرتونة/الكروز، التكلفة، ربح الكرتونة،
// وتوزيع المخزون على المستودعات (نظير «وحدة المعلومات» في الأمين).
function salesInfoCard() {
  if (!state.salesInfoKey) return "";
  const item = salesItemByKey(state.salesInfoKey);
  if (!item) return "";

  const factor = salesUnit2Factor(item);
  const qty = Number(item.stockQty || 0);
  const u1 = salesUnitLabel(item, "unit1");
  const u2 = salesUnitLabel(item, "unit2");

  const details = salesDetailsFor(item);
  const cost = salesUnitCost(item);
  const cartonCost = cost.value > 0 ? cost.value * factor : 0;
  const cartonPrice = Number(item.unit2Price || 0);
  const profit = cartonCost > 0 && cartonPrice > 0 ? cartonPrice - cartonCost : null;
  const margin = profit !== null && cartonPrice > 0 ? (profit / cartonPrice) * 100 : null;

  // مجموع المستودعات يُعرض من التقرير نفسه بوقته، ولا يُقارن بمخزون النشرة:
  // مخزون النشرة (approved_price_items.stock_qty) لا يُحدَّث إلا عند تغيّر عدد
  // الكراتين الكاملة، وقد يتأخر ساعات؛ كما أن حسابه يجمع الموجب فقط بينما قد
  // يكون لمستودعٍ رصيد سالب في الأمين. فعرضهما كرقم واحد يوهم بتناقض.
  const stores = details && Array.isArray(details.stores) ? details.stores.filter((s) => Number(s.qty) !== 0) : [];
  // نبني الأجزاء الموجودة فقط، ونحذف الجزء الصفري عمداً في الحالتين:
  //   سالب: «−0 كرتونة + 9 كروز» ملتبسة  ⇒  «− 9 كروز»
  //   موجب: «0 كرتونة + 9 كروز» حشو بلا فائدة ⇒ «9 كروز»
  // قرار مقصود (2026-07-25): القيمة لم تتغيّر، والنص صار أوضح للقراءة السريعة.
  const fmtQty = (q) => {
    const abs = Math.abs(q);
    const c = Math.floor(abs / factor);
    // الباقي قد يكون كسرياً (كميات موزونة). التقريب إلى صحيح كان يغيّر القيمة
    // فعلياً: 53.88 تظهر 54 و0.8 تظهر 1. نبقيه بخانتين ونحذف الأصفار الزائدة.
    const l = Math.round((abs - c * factor) * 100) / 100;
    const parts = [];
    if (c > 0) parts.push(`${c} ${u2}`);
    if (l > 0) parts.push(`${l} ${u1}`);
    if (!parts.length) parts.push(`0 ${u2}`);
    return `${q < 0 ? "− " : ""}${parts.join(" + ")}`;
  };
  const storesSum = stores.reduce((t, s) => t + Number(s.qty || 0), 0);
  const hasNegative = stores.some((s) => Number(s.qty) < 0);
  const storesHtml = stores.length
    ? `${stores
        .map((s) => {
          const sq = Number(s.qty || 0);
          return `<div class="sales-info-store ${sq < 0 ? "neg" : ""}"><span>${escapeHtml(s.name)}</span><strong dir="ltr">${escapeHtml(fmtQty(sq))}</strong></div>`;
        })
        .join("")}
       <div class="sales-info-store sales-info-store-sum"><span>مجموع المستودعات</span><strong dir="ltr">${escapeHtml(fmtQty(storesSum))}</strong></div>
       ${hasNegative ? '<p class="muted sales-info-empty">مستودع برصيد سالب في الأمين (صرف أكثر من الوارد) — يُطرح من المجموع.</p>' : ""}`
    : `<p class="muted sales-info-empty">${details ? "لا يوجد مخزون موزّع على المستودعات." : "تفاصيل المستودعات غير متاحة — شغّل tools\\push-item-details.ps1."}</p>`;

  const costHtml = cost.value > 0
    ? `<div class="sales-info-row"><span>تكلفة ${escapeHtml(u1)} (${escapeHtml(cost.basis)})</span><strong dir="ltr">$${salesFmt(cost.value, "jumla")}</strong></div>
       <div class="sales-info-row"><span>تكلفة ${escapeHtml(u2)}</span><strong dir="ltr">$${salesFmt(cartonCost, "jumla")}</strong></div>`
    : `<p class="muted sales-info-empty">${details ? "لا توجد تكلفة مسجّلة لهذا الصنف في الأمين." : "التكلفة غير متاحة — شغّل tools\\push-item-details.ps1."}</p>`;

  // عمر السعر: سعر أقدم من 30 يوماً بعد شراء جديد هو السبب الشائع لظهور «خسارة»
  // وهمية — الحالة الحقيقية 2026-07-25: بارسا سعر النشرة 245$ منذ 10 حزيران
  // بينما تكلفة آخر شراء 260$. لذلك نُظهر تاريخ التسعير ونوجّه لتحديثه.
  const pricedAt = item.approvedAt || item.updatedAt || "";
  const priceAgeDays = pricedAt ? Math.floor((Date.now() - new Date(pricedAt).getTime()) / 86400000) : null;
  const staleAge = priceAgeDays !== null && priceAgeDays >= 30;

  const profitHtml = profit !== null
    ? `<div class="sales-info-row sales-info-profit ${profit < 0 ? "loss" : ""}">
         <span>ربح ${escapeHtml(u2)}</span>
         <strong dir="ltr">${profit < 0 ? "−" : ""}$${salesFmt(Math.abs(profit), "jumla")}${margin !== null ? ` (${margin.toFixed(1)}%)` : ""}</strong>
       </div>
       ${profit < 0 ? `<p class="sales-info-warn">⚠ سعر النشرة أقل من التكلفة${staleAge ? ` — وهو مسعّر منذ ${priceAgeDays} يوماً` : ""}. غالباً لم يُحدَّث بعد آخر شراء — حدّثه قبل البيع من النشرة.</p>` : ""}`
    : "";

  const pricedAtHtml = pricedAt
    ? `<div class="sales-info-row"><span>آخر تسعير</span><strong class="${staleAge ? "sales-info-stale" : ""}" dir="ltr">${escapeHtml(formatDateTime(pricedAt))}${priceAgeDays !== null ? ` (${priceAgeDays} يوم)` : ""}</strong></div>`
    : "";

  // آخر سعر لهذا الزبون (متطلب 22): نُظهر سبب الغياب صريحاً بدل رقم مضلّل أو سطر مخفي.
  const lastCust = salesLastCustomerPrice(item);
  const windowDays = Math.max(1, Number(state.customerInvoicesReport?.summary?.periodDays || 60));
  const lastCustHtml = (() => {
    if (lastCust.status === "ok") {
      // الفرق يُقارن بسعر النشرة فقط عند اتحاد الوحدة، وإلا فمقارنة بلا معنى.
      const gap = cartonPrice > 0 && lastCust.unit === u2 ? cartonPrice - lastCust.price : null;
      const gapNote =
        gap === null || Math.abs(gap) < 0.005
          ? ""
          : `<p class="muted sales-info-empty">سعر النشرة الحالي $${salesFmt(cartonPrice, "jumla")} / ${escapeHtml(u2)} — ${gap > 0 ? "أعلى" : "أدنى"} من آخر سعر بِيع له بـ$${salesFmt(Math.abs(gap), "jumla")}.</p>`;
      return `<div class="sales-info-row">
          <span>آخر سعر لهذا الزبون</span>
          <strong dir="ltr">$${salesFmt(lastCust.price, "jumla")}${lastCust.unit ? ` / ${escapeHtml(lastCust.unit)}` : ""}</strong>
        </div>
        <div class="sales-info-row">
          <span>تاريخ آخر بيع له</span>
          <strong dir="ltr">${escapeHtml(lastCust.date)}${lastCust.number ? ` — فاتورة ${escapeHtml(String(lastCust.number))}` : ""}</strong>
        </div>
        ${gapNote}`;
    }
    const reason = {
      no_customer: "اكتب اسم الزبون في الفاتورة ليظهر آخر سعر بِيع له.",
      no_report: "مزامنة فواتير الأمين لم تصل بعد — لا يمكن معرفة آخر سعر للزبون.",
      no_customer_sales: `لا فواتير لهذا الزبون خلال آخر ${windowDays} يوماً.`,
      none: `لم يُبَع هذا الصنف لهذا الزبون خلال آخر ${windowDays} يوماً.`
    }[lastCust.status];
    return `<p class="muted sales-info-empty">${escapeHtml(reason || "")}</p>`;
  })();

  const stamp = state.itemDetailsAt
    ? `<p class="muted sales-info-stamp">تفاصيل ${state.itemDetailsProvider === "edari" ? "الإداري" : "الأمين"} بتاريخ ${escapeHtml(formatDateTime(state.itemDetailsAt))}</p>`
    : "";

  return `
    <div class="sales-info-backdrop" data-sales-info-close></div>
    <aside class="sales-info-card" role="dialog" aria-label="معلومات الصنف">
      <div class="sales-info-head">
        <div>
          <strong>${escapeHtml(item.itemName)}</strong>
          ${salesItemCode(item) ? `<small class="muted" dir="ltr"> #${escapeHtml(salesItemCode(item))}</small>` : ""}
        </div>
        <button type="button" class="sales-info-close" data-sales-info-close aria-label="إغلاق">✕</button>
      </div>
      <div class="sales-info-body">
        <div class="sales-info-row"><span>مخزون النشرة</span><strong dir="ltr">${escapeHtml(fmtQty(qty))}</strong></div>
        <div class="sales-info-row"><span>سعر ${escapeHtml(u2)} (جملة)</span><strong dir="ltr">${cartonPrice > 0 ? `$${salesFmt(cartonPrice, "jumla")}` : "—"}</strong></div>
        ${pricedAtHtml}
        <div class="sales-info-sep">آخر بيع لهذا الزبون</div>
        ${lastCustHtml}
        ${costHtml}
        ${profitHtml}
        <div class="sales-info-sep">توزيع المستودعات</div>
        ${storesHtml}
        ${stamp}
      </div>
    </aside>`;
}

// لوحة رصيد الزبون داخل الفاتورة (متطلب 23) — تعيد استعمال بنية الأرصدة الموجودة:
// findBalanceCustomerByText / customerBalance / customerLimit / deriveCustomerStatus.
//
// الرصيد المتوقّع = الرصيد الحالي + **المتبقّي** على الفاتورة (لا الإجمالي):
// دَين الزبون يزيد بالجزء غير المدفوع فقط، فالفاتورة النقدية المسدَّدة لا تغيّره.
// الأرصدة بالدولار (ac000 بعملة الأساس)، فنحوّل متبقّي فاتورة المفرق بسعر الصرف.
function salesCustomerPanel() {
  const typed = String(state.salesCustomer || "").trim();
  if (!typed) return "";

  const cust = findBalanceCustomerByText(typed);
  if (!cust) {
    return `<div class="sales-cust-panel"><span class="muted">زبون غير مطابق في كشف الأرصدة — لن يظهر رصيد سابق.</span></div>`;
  }

  const mode = salesCurrentMode();
  const totals = salesTotals();
  const rate = Number(state.syriaExchangeRate) || 0;
  // متبقّي الفاتورة بالدولار كي يتوافق مع عملة الأرصدة
  const remainingUsd = mode === "mufrak" ? (rate > 0 ? totals.remaining / rate : 0) : totals.remaining;

  const balance = customerDebtValue(cust);
  const limit = customerLimit(cust);
  const projected = balance + remainingUsd;

  const money = (v) => `$${salesFmt(Math.abs(v), "jumla")}`;
  const side = (v) => (Math.abs(v) < 0.005 ? "مسدّد" : v > 0 ? "عليه" : "له");

  // التحذير يعتمد الرصيد المتوقّع لا الحالي — الغاية أن يعرف البائع قبل الإتمام.
  // الحد صفر/غائب يعني «لا حد محدّد» فلا تحذير (معظم الزبائن بلا حد مسجّل).
  let warn = "";
  if (limit > 0) {
    if (projected > limit) {
      warn = `<p class="sales-cust-warn over">⛔ سيتجاوز حدّه الائتماني (${money(limit)}) بـ${money(projected - limit)}</p>`;
    } else if (projected >= limit * 0.9) {
      warn = `<p class="sales-cust-warn near">⚠ سيقترب من حدّه الائتماني (${money(limit)}) — المتاح ${money(limit - projected)}</p>`;
    }
  }

  const lastAmt = customerLastPaymentAmount(cust);
  const lastDate = customerLastPaymentDate(cust);

  return `
    <div class="sales-cust-panel">
      <div class="sales-cust-head">
        <strong>${escapeHtml(cust.name || typed)}</strong>
        ${limit > 0 ? `<small class="muted">الحد: ${money(limit)}</small>` : '<small class="muted">بلا حد محدّد</small>'}
      </div>
      <div class="sales-cust-row"><span>${escapeHtml(cardBalanceLabel("رصيده الحالي"))}</span><strong dir="ltr">${money(balance)} <small>${side(balance)}</small></strong></div>
      <div class="sales-cust-row sales-cust-projected"><span>${balancesFromFrozenAmeen() ? "رصيد الأمين المجمّد + هذه الفاتورة (تقدير)" : "الرصيد بعد هذه الفاتورة"}</span><strong dir="ltr">${money(projected)} <small>${side(projected)}</small></strong></div>
      ${lastAmt > 0 ? `<div class="sales-cust-row"><span>آخر دفعة</span><strong dir="ltr">${money(lastAmt)}${lastDate ? ` — ${escapeHtml(String(lastDate).slice(0, 10))}` : ""}</strong></div>` : ""}
      ${warn}
    </div>`;
}

// مؤقّت تأجيل بحث الأرشيف — على مستوى الوحدة كي لا يُعاد ضبطه مع كل إعادة رسم.
let salesHistorySearchTimer = null;

// يُلغي أي إعادة رسم مؤجَّلة للبحث. يُستدعى عند مغادرة الشاشة أو التنقّل أو
// تسجيل الخروج: إعادة رسم متأخرة على شاشة أخرى تسرق تركيز الحقل الذي يكتب فيه
// المستخدم هناك.
function cancelSalesHistorySearch() {
  if (salesHistorySearchTimer) {
    clearTimeout(salesHistorySearchTimer);
    salesHistorySearchTimer = null;
  }
  state.salesHistoryFocus = false;
}

// كل فواتير المبيعات والمرتجعات من تقرير الأمين (آخر فترة مزامنة) مسطّحةً ومرتّبة
// من الأحدث — مصدر شاشة «الفواتير السابقة». مصدر واحد مع صفحة التقارير كي لا
// يظهر رقم أو مبلغ مختلف بين الشاشتين.
function salesHistoryInvoices() {
  const report = state.customerInvoicesReport;
  const customers = report && Array.isArray(report.items) ? report.items : [];
  const out = [];
  customers.forEach((cust) => {
    const customer = String(cust?.name || "").trim();
    const invoices = Array.isArray(cust?.invoices) ? cust.invoices : [];
    invoices.forEach((inv) => {
      out.push({
        customer,
        // معرّف الفاتورة يُحمل معها إلى الزر: هو الهوية الوحيدة التي لا تلتبس
        // برقم متكرر بين السلاسل ولا تتغيّر بتصحيح اسم الزبون.
        guid: String(inv?.guid || ""),
        number: String(inv?.number ?? ""),
        date: String(inv?.date || "").slice(0, 10),
        total: Number(inv?.total || 0),
        isReturn: !!inv?.isReturn,
        lines: Array.isArray(inv?.lines) ? inv.lines : []
      });
    });
  });
  return out.sort((a, b) =>
    String(b.date).localeCompare(String(a.date))
    || (Number(b.number) || 0) - (Number(a.number) || 0)
  );
}

// شاشة الفواتير السابقة. زر التصدير يعيد استعمال معالج gen-invoice-doc نفسه
// المستعمل في صفحة التقارير، فلا يوجد مسار تصدير ثانٍ يمكن أن يختلف عنه.
function salesHistoryPanel() {
  const invoices = salesHistoryInvoices();
  const LIMIT = 150;
  const periodDays = Math.max(1, Number(state.customerInvoicesReport?.summary?.periodDays || 60));

  // التصفية تسبق القصّ دائماً: لو قصصنا أولاً لَما وصل البحث إلى ما بعد أول 150
  // فاتورة رغم أن الرسالة تَعِد بذلك. المطابقة بالاسم بعد التطبيع أو برقم الفاتورة.
  const rawQuery = String(state.salesHistoryQuery || "").trim();
  const needle = normalizeItemName(rawQuery);
  const filtered = rawQuery
    ? invoices.filter((inv) => (needle && normalizeItemName(inv.customer).includes(needle))
        || String(inv.number).includes(rawQuery))
    : invoices;
  const shown = filtered.slice(0, LIMIT);

  const rows = shown.map((inv) => {
    const badge = inv.isReturn
      ? '<span class="status-chip" style="background:var(--danger);color:#fff">مرتجع</span>'
      : "";
    const linesHtml = inv.lines.length
      ? `<table class="inv-table" style="margin-top:6px">
          <thead><tr><th>المادة</th><th style="width:110px">الكمية</th><th style="width:120px">سعر الوحدة</th></tr></thead>
          <tbody>${inv.lines.map((l) => `<tr><td>${escapeHtml(l.material || "")}</td><td dir="ltr">${escapeHtml(invoiceLineQty(l))}</td><td dir="ltr">${escapeHtml(invoiceLinePrice(l, { total: inv.total, lines: inv.lines }))}</td></tr>`).join("")}</tbody>
        </table>`
      : '<p class="muted" style="margin:6px 0 0">لا توجد أصناف مسجّلة لهذه الفاتورة.</p>';
    return `
      <div class="pricing-card">
        <div class="pricing-card-head">
          <strong>${escapeHtml(inv.customer || "بلا اسم")} ${badge}</strong>
          <span dir="ltr">${escapeHtml(formatMoney(inv.total))} $</span>
        </div>
        <small>فاتورة رقم <b dir="ltr">${escapeHtml(inv.number || "—")}</b>${escapeHtml(invoiceAmeenRefNote(inv))} · ${escapeHtml(inv.date || "بلا تاريخ")} · ${escapeHtml(String(inv.lines.length))} صنف</small>
        <details style="margin-top:6px">
          <summary>عرض الأصناف</summary>
          ${linesHtml}
        </details>
        <button class="button secondary mini-button" type="button" data-action="gen-invoice-doc"
          data-inv-guid="${escapeHtml(inv.guid)}"
          data-inv-number="${escapeHtml(inv.number)}" data-inv-date="${escapeHtml(inv.date)}"
          data-customer="${escapeHtml(inv.customer)}" style="margin-top:8px">📄 ${inv.isReturn ? "تصدير فاتورة المرتجع PDF" : "تصدير الفاتورة PDF"}</button>
      </div>`;
  }).join("");

  // حداثة المزامنة تُعرض دائماً على هذه الشاشة: «فاتورة أدخلتها للتو وغير ظاهرة»
  // سؤال متكرر جوابه الوحيد هو وقت آخر مزامنة، فإخفاؤه يترك المستخدم يظنّ عطلاً.
  const syncedAt = reportSyncedAt(state.customerInvoicesReport);
  const lagMinutes = invoiceSyncLagMinutes();
  const syncNote = syncedAt
    ? `<p class="muted" style="margin-top:-6px">آخر مزامنة للتفاصيل: <b dir="ltr">${escapeHtml(formatDateTime(syncedAt))}</b>${
        lagMinutes !== null && lagMinutes >= 2
          ? ` — أقدم من دفتر الحسابات بـ${escapeHtml(lagMinutes)} دقيقة، فأي فاتورة أُدخلت بعدها لن تظهر هنا بعد.`
          : ""
      }</p>`
    : "";
  const identityNote = [invoiceIdentityWarning(), invoicesIncompleteWarning(), frozenAmeenBalanceNote()]
    .filter(Boolean)
    .map((w) => `<p class="muted" style="margin-top:-6px">⚠ ${escapeHtml(w)}</p>`)
    .join("");
  const sourceText = invoicesSourceNote();
  const sourceNote = sourceText ? `<p class="muted" style="margin-top:-6px">${escapeHtml(sourceText)}</p>` : "";

  const body = !state.customerInvoicesReport
    ? '<p class="muted">لم يصل تقرير فواتير الإداري بعد. جرّب بعد دقائق.</p>'
    : (!invoices.length
        ? `<p class="muted">لا توجد فواتير خلال آخر ${escapeHtml(periodDays)} يوماً.</p>`
        : (!filtered.length
            ? `<p class="muted">لا فاتورة تطابق «${escapeHtml(rawQuery)}» ضمن ${escapeHtml(invoices.length)} فاتورة.</p>`
            : `<div class="pricing-grid" data-hist-list>${rows}</div>
               ${filtered.length > LIMIT ? `<p class="muted" style="margin-top:10px">تُعرض ${escapeHtml(LIMIT)} فاتورة من أصل ${escapeHtml(filtered.length)} مطابقة. ضيّق البحث للوصول إلى الباقي.</p>` : ""}`));

  return `
    <section class="panel wide">
      <div class="sales-toolbar">
        <button type="button" class="sales-mode-btn active" data-action="sales-history-close">↩ رجوع للفاتورة الحالية</button>
      </div>
      <h2>📄 الفواتير السابقة</h2>
      <p class="muted">${customerInvoicesFromEdari()
        ? `فواتير المبيعات والمرتجعات بالدولار المسجّلة في الإداري خلال آخر ${escapeHtml(periodDays)} يوماً.`
        : `فواتير المبيعات والمرتجعات المسجّلة في الأمين خلال آخر ${escapeHtml(periodDays)} يوماً — بما فيها ما أُصدر من برنامج الأمين مباشرةً.`}</p>
      ${syncNote}${sourceNote}${identityNote}
      <label class="inv-label" style="max-width:340px">بحث
        <input class="inv-input-main" id="sales-history-q" value="${escapeHtml(state.salesHistoryQuery)}" placeholder="اسم الزبون أو رقم الفاتورة" dir="auto" autocomplete="off">
      </label>
      <div style="margin-top:12px">${body}</div>
    </section>
  `;
}

function salesInvoice() {
  if (!state.session) {
    return shell(`
      <section class="panel">
        <h2>فاتورة مبيعات</h2>
        <p class="muted">سجّل الدخول أولاً للوصول إلى فاتورة المبيعات.</p>
      </section>
    `);
  }

  // شاشة الفواتير السابقة تُعرض قبل أي حساب للفاتورة الحالية: لا نستدعي
  // ensureSalesInvoiceNo هنا كي لا يُحجز أو يُستهلك رقم لمجرد تصفّح الأرشيف.
  if (state.salesHistoryOpen) return shell(salesHistoryPanel());
  const priceRequests = window.OzkSalesPriceRequests;
  if (priceRequests?.isOpen()) return shell(priceRequests.panel(salesPriceRequestsCtx()));
  // فاتورة حساب غير المالك (المحاسب) لا تُحفظ مباشرة: تُرسل لتسعير المالك ثم تُدخل
  // يدوياً في الأمين. فاتورة المالك من حسابه تبقى كما كانت (طلب عمر 2026-11-05).
  const needsPricing = salesNeedsOwnerPricing();

  const mode = salesCurrentMode();
  const symbol = salesCurrencySymbol(mode);
  const invNo = ensureSalesInvoiceNo();
  const totals = salesTotals();
  const rows = state.salesRows;
  const priceLoaded = (state.approvedPriceItems || []).length > 0;

  // اقتراحات اسم الزبون من أسماء تقرير أرصدة الأمين نفسه — نفس مصدر صفحة
  // التقارير، كي يكتب الاسم مطابقاً لما هو مسجّل بالنظام فتنجح مطابقة الرصيد
  // وحد الائتمان وآخر سعر بيع. التكرار يُزال لأن التقرير قد يحمل الاسم مرتين.
  const salesCustomerNames = Array.from(
    new Set(
      latestCustomerBalanceItems()
        .map((it) => String(it.name || "").trim())
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b, "ar"));
  const salesCustomerOptions = salesCustomerNames
    .map((name) => `<option value="${escapeHtml(name)}"></option>`)
    .join("");

  const rowsHtml = rows
    .map((row, i) => {
      const computed = salesRowComputed(row);
      const resolved = !!computed.item;
      const unitLabel = salesUnitLabel(computed.item, row.unit);
      const otherLabel = salesUnitLabel(computed.item, row.unit === "unit1" ? "unit2" : "unit1");
      return `
    <tr class="inv-row sales-row">
      <td class="sales-cell-search">
        <input class="inv-input sales-search" data-sales-field="q" data-sales-index="${i}" value="${escapeHtml(row.q)}" placeholder="رقم الصنف أو الاسم" dir="auto" autocomplete="off">
        <div class="sales-suggest" data-sales-suggest="${i}"></div>
      </td>
      <td class="sales-cell-name">${resolved ? `<strong>${escapeHtml(computed.item.itemName)}</strong>${salesItemCode(computed.item) ? `<small class="muted" dir="ltr"> #${escapeHtml(salesItemCode(computed.item))}</small>` : ""}<button type="button" class="sales-info-btn" data-sales-info="${escapeHtml(computed.item.itemKey)}" title="معلومات الصنف: المخزون والتكلفة والربح والمستودعات">i</button>${salesRowStockHtml(computed.item, row)}` : '<span class="muted">—</span>'}</td>
      <td class="sales-cell-unit">
        <button type="button" class="sales-unit-toggle" data-sales-unit="${i}" ${resolved ? "" : "disabled"} title="${resolved ? `تبديل إلى ${escapeHtml(otherLabel)}` : "اختر صنفاً أولاً"}">${escapeHtml(unitLabel)}</button>
      </td>
      <td><input class="inv-input inv-num sales-qty" data-sales-field="qty" data-sales-num data-sales-index="${i}" value="${escapeHtml(row.qty)}" placeholder="0" type="text" inputmode="decimal" dir="ltr"></td>
      <td><input class="inv-input inv-num sales-price" data-sales-field="price" data-sales-num data-sales-index="${i}" value="${escapeHtml(row.price)}" placeholder="0" type="text" inputmode="decimal" dir="ltr"></td>
      <td class="inv-line-total sales-line-total" data-sales-linetotal="${i}">${resolved ? salesMoney(computed.lineTotal, mode) : "—"}</td>
      <td>${rows.length > 1 && resolved ? `<button class="inv-remove" data-sales-remove="${i}" title="حذف">✕</button>` : ""}</td>
    </tr>`;
    })
    .join("");

  const paidValue = state.salesPayMethod === "cash" ? salesFmtPlain(totals.paid, mode) : state.salesPaid;

  return shell(`
    <section class="panel wide inv-panel sales-panel">
      <div class="inv-form-area">
        <div class="sales-toolbar">
          <button type="button" class="sales-mode-btn" data-action="sales-history-open" title="عرض الفواتير السابقة من الأمين">↩ الفواتير السابقة</button>
          ${priceRequests ? priceRequests.toolbarButton(salesPriceRequestsCtx()) : ""}
          <div class="sales-mode-switch" role="group" aria-label="وضع التسعير">
            <button type="button" class="sales-mode-btn ${mode === "jumla" ? "active" : ""}" data-sales-mode="jumla">جملة · دولار</button>
            <button type="button" class="sales-mode-btn ${mode === "mufrak" ? "active" : ""}" data-sales-mode="mufrak">مفرق · سوري</button>
          </div>
          ${mode === "mufrak" ? `<span class="sales-rate-chip" dir="ltr">${escapeHtml(formatExchangeRate(state.syriaExchangeRate))} ل.س / $</span>` : ""}
        </div>

        <div class="sales-header-grid">
          <label class="inv-label">رقم الفاتورة
            <input class="inv-input-main" value="${escapeHtml(needsPricing ? "—" : (invNo || "—"))}" readonly dir="ltr">
            <small class="muted sales-inv-no-hint">${escapeHtml(needsPricing ? "الرقم يُعطى في الأمين بعد التسعير" : salesInvoiceNoHint())}</small>
          </label>
          <label class="inv-label">التاريخ
            <input class="inv-input-main" value="${escapeHtml(todayIsoDate())}" readonly dir="ltr">
          </label>
          <label class="inv-label">اسم الزبون (اختياري)
            <input class="inv-input-main" id="sales-customer" list="sales-customer-list" autocomplete="off" value="${escapeHtml(state.salesCustomer)}" placeholder="${salesCustomerNames.length ? "اكتب أول حرفين واختَر من القائمة" : "فارغ = نقدي"}" maxlength="120" dir="auto">
            <datalist id="sales-customer-list">${salesCustomerOptions}</datalist>
          </label>
          <label class="inv-label">طريقة الدفع
            <div class="sales-pay-switch">
              <button type="button" class="sales-pay-btn ${state.salesPayMethod === "cash" ? "active" : ""}" data-sales-pay="cash">نقدي</button>
              <button type="button" class="sales-pay-btn ${state.salesPayMethod === "credit" ? "active" : ""}" data-sales-pay="credit">أجل</button>
            </div>
          </label>
        </div>

        ${priceLoaded ? "" : '<p class="muted sales-hint">لم تُحمّل لائحة الأسعار بعد — لن تظهر اقتراحات المواد حتى تُحمّل.</p>'}
        ${needsPricing ? '<p class="spr-hint">هذه الفاتورة تُرسل لتسعير المالك ولا تُحفظ في الأمين. بعد أن تصير «مسعّرة» أدخلها في الأمين بأسعارها.</p>' : ""}

        <div class="inv-table-wrap">
          <table class="inv-table sales-table">
            <thead>
              <tr>
                <th style="width:180px">رقم الصنف / الاسم</th>
                <th class="sales-th-name">الصنف</th>
                <th style="width:92px">الوحدة</th>
                <th style="width:80px">الكمية</th>
                <th style="width:120px">الإفرادي ${escapeHtml(symbol)}</th>
                <th style="width:120px">الإجمالي ${escapeHtml(symbol)}</th>
                <th style="width:34px"></th>
              </tr>
            </thead>
            <tbody id="sales-body">${rowsHtml}</tbody>
          </table>
        </div>

        <div class="sales-summary">
          <div class="sales-summary-row"><span>الإجمالي</span><strong data-sales-total dir="ltr">${salesMoney(totals.grand, mode)}</strong></div>
          <div class="sales-summary-row"><span>حسم (${escapeHtml(symbol)})</span>
            <input class="inv-input-main sales-amount-input" id="sales-discount" data-sales-num value="${escapeHtml(state.salesDiscount)}" placeholder="0" type="text" inputmode="decimal" dir="ltr">
          </div>
          <div class="sales-summary-row sales-summary-net"><span>الصافي</span><strong data-sales-net dir="ltr">${salesMoney(totals.net, mode)}</strong></div>
          <div class="sales-summary-row"><span>المدفوع (${escapeHtml(symbol)})</span>
            <input class="inv-input-main sales-amount-input" id="sales-paid" data-sales-num value="${escapeHtml(paidValue)}" placeholder="0" type="text" inputmode="decimal" dir="ltr" ${state.salesPayMethod === "cash" ? "readonly" : ""}>
          </div>
          <div class="sales-summary-row sales-summary-remaining" data-sales-remaining-row><span>المتبقّي <small class="sales-remaining-tag" data-sales-remaining-tag>${escapeHtml(salesRemainingState(totals.remaining, mode).label)}</small></span><strong data-sales-remaining dir="ltr">${salesMoney(Math.abs(totals.remaining), mode)}</strong></div>
        </div>

        <div data-sales-cust-host>${salesCustomerPanel()}</div>

        <div class="inv-actions sales-actions">
          ${needsPricing
            ? '<button class="button primary" data-action="sales-submit-pricing">📨 إرسال للتسعير</button>'
            : `<button class="button primary" data-action="sales-save">💾 حفظ الفاتورة</button>
          ${mode === "jumla" ? '<button class="button secondary" data-action="sales-pdf">📄 حفظ / مشاركة PDF</button>' : ""}
          ${isHandheldDevice() ? "" : `<button class="button secondary" data-action="sales-print">🖨 ${mode === "mufrak" ? "طباعة فاتورة كاشير" : "طباعة"}</button>`}`}
          <button class="button secondary" data-action="sales-new">＋ فاتورة جديدة</button>
        </div>
      </div>
      <div data-sales-info-host>${salesInfoCard()}</div>
    </section>
  `);
}

// تحديث جراحي للإجماليات وأسطر المجاميع دون إعادة رسم الصفحة (حفاظاً على تركيز الإدخال).
function refreshSalesTotals() {
  const mode = salesCurrentMode();
  (state.salesRows || []).forEach((row, i) => {
    const cell = document.querySelector(`[data-sales-linetotal="${i}"]`);
    if (!cell) return;
    cell.textContent = row.key ? salesMoney(toNumber(row.qty) * toNumber(row.price), mode) : "—";
  });
  const totals = salesTotals();
  const totalEl = document.querySelector("[data-sales-total]");
  if (totalEl) totalEl.textContent = salesMoney(totals.grand, mode);
  const netEl = document.querySelector("[data-sales-net]");
  if (netEl) netEl.textContent = salesMoney(totals.net, mode);
  const remainingEl = document.querySelector("[data-sales-remaining]");
  if (remainingEl) remainingEl.textContent = salesMoney(Math.abs(totals.remaining), mode);
  const remainingTagEl = document.querySelector("[data-sales-remaining-tag]");
  if (remainingTagEl) remainingTagEl.textContent = salesRemainingState(totals.remaining, mode).label;
  // لوحة الزبون تتبع المتبقّي، فتُحدَّث معه جراحياً (بلا render حفاظاً على التركيز).
  const custHost = document.querySelector("[data-sales-cust-host]");
  if (custHost) custHost.innerHTML = salesCustomerPanel();
  // وبطاقة الصنف تحتوي «آخر سعر لهذا الزبون»، فتتبع اسم الزبون كذلك — وإلا بقيت
  // البطاقة المفتوحة تقول «اكتب اسم الزبون» بعد كتابته (لا render حفاظاً على التركيز).
  if (state.salesInfoKey) {
    const infoHost = document.querySelector("[data-sales-info-host]");
    if (infoHost) {
      infoHost.innerHTML = salesInfoCard();
      bindSalesInfoClose(infoHost); // العناصر جديدة، فلا مستمعات عليها بعد الاستبدال
    }
  }
  if (state.salesPayMethod === "cash") {
    const paidInput = document.getElementById("sales-paid");
    if (paidInput) paidInput.value = salesFmtPlain(totals.paid, mode);
  }
}

// قائمة الاقتراحات تُعرض position:fixed كي لا يقصّها overflow جدول الأسطر.
function positionSalesSuggest(input, box) {
  const rect = input.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  // visualViewport يعكس المساحة الفعلية عند فتح كيبورد الآيفون (أدق من clientHeight).
  const vh = (window.visualViewport && window.visualViewport.height) || document.documentElement.clientHeight;
  const margin = 8;

  // العرض: لا يتجاوز عرض الشاشة أبداً (كان يفرض 240px فيخرج على الشاشات الضيقة).
  const width = Math.min(Math.max(rect.width, 240), vw - margin * 2);
  box.style.width = `${width}px`;

  // الأفقي: ابدأ من يسار الحقل ثم اضبطه ضمن حدود الشاشة يميناً ويساراً (مهم في RTL).
  let left = rect.left;
  if (left + width > vw - margin) left = vw - margin - width;
  if (left < margin) left = margin;
  box.style.left = `${left}px`;

  // العمودي: تحت الحقل افتراضياً؛ فإن ضاقت المساحة تحته (كيبورد الآيفون) اقلبها فوقه لتبقى مرئية.
  const spaceBelow = vh - rect.bottom;
  const spaceAbove = rect.top;
  if (spaceBelow < 160 && spaceAbove > spaceBelow) {
    const h = Math.min(320, spaceAbove - margin);
    box.style.maxHeight = `${Math.max(120, h)}px`;
    box.style.top = `${Math.max(margin, rect.top - h - 2)}px`;
  } else {
    const h = Math.min(320, spaceBelow - margin);
    box.style.maxHeight = `${Math.max(120, h)}px`;
    box.style.top = `${rect.bottom + 2}px`;
  }
}

// إعادة التركيز إلى حقل محدّد بعد إعادة الرسم (render يبني DOM جديداً كلياً).
// أساس العمل بلا ماوس: بعد اختيار الصنف ننتقل للكمية، وEnter ينقل بين الحقول.
function salesFocusField(rowIndex, field) {
  const focusNow = () => {
    const el = document.querySelector(`[data-sales-field="${field}"][data-sales-index="${rowIndex}"]`);
    if (!el) return false;
    el.focus();
    if (typeof el.select === "function") el.select();
    return true;
  };
  // المحاولة الفورية مقصودة: تبقى داخل سياق لمسة المستخدم، وهو شرط iOS لفتح الكيبورد.
  // rAF احتياط فقط لو لم يكن العنصر قد رُسم بعد.
  if (focusNow()) return;
  requestAnimationFrame(focusNow);
}

function salesPickItem(rowIndex, key) {
  const row = state.salesRows[rowIndex];
  const item = salesItemByKey(key);
  if (!row || !item) return;
  const mode = salesCurrentMode();
  row.key = item.itemKey;
  row.name = item.itemName;
  row.num = salesItemCode(item);
  row.q = row.num ? row.num : item.itemName;
  if (row.unit !== "unit1" && row.unit !== "unit2") row.unit = "unit2";
  const auto = salesAutoUnitPrice(item, row.unit, mode);
  row.price = auto > 0 ? String(auto) : "";
  row.edited = false;
  if (!(toNumber(row.qty) > 0)) row.qty = "1";
  salesEnsureTrailingRow();
  render();
  // بعد اختيار الصنف ينتقل التركيز تلقائياً إلى الكمية (متطلب العمل بلا ماوس).
  salesFocusField(rowIndex, "qty");
}

function salesToggleUnit(rowIndex) {
  const row = state.salesRows[rowIndex];
  if (!row || !row.key) return;
  const item = salesItemByKey(row.key);
  const mode = salesCurrentMode();
  row.unit = row.unit === "unit1" ? "unit2" : "unit1";
  // تغيّر الوحدة يغيّر أساس السعر ⇐ نعيد حساب الإفرادي التلقائي ونلغي أي تعديل يدوي سابق.
  const auto = salesAutoUnitPrice(item, row.unit, mode);
  row.price = auto > 0 ? String(auto) : "";
  row.edited = false;
  render();
}

function salesSetMode(mode) {
  const next = mode === "mufrak" ? "mufrak" : "jumla";
  state.salesMode = next;
  writeJson("sales-mode", next);
  // تغيّر الوضع يغيّر العملة والأساس ⇐ نعيد تسعير كل الأسطر تلقائياً ونلغي التعديلات اليدوية.
  (state.salesRows || []).forEach((row) => {
    if (!row.key) return;
    const auto = salesAutoUnitPrice(salesItemByKey(row.key), row.unit, next);
    row.price = auto > 0 ? String(auto) : "";
    row.edited = false;
  });
  render();
}

function salesNewInvoice() {
  state.salesRows = [salesEmptyRow()];
  state.salesCustomer = "";
  state.salesDiscount = "";
  state.salesPaid = "";
  state.salesPayMethod = "cash";
  state.salesInvoiceNoMode = salesCurrentMode();
  state.salesInvoiceNo = peekSalesInvoiceNumber(state.salesInvoiceNoMode);
  state.salesSavedNo = "";
  setNotice("success", "بدأت فاتورة مبيعات جديدة.");
  render();
}

// ── فواتير بانتظار تسعير المالك (src/sales-price-requests.js) ─────────────────
function salesNeedsOwnerPricing() {
  return !isOwner() && !!window.OzkSalesPriceRequests?.needsOwnerPricing(state.session);
}

// المتوفر بالمستودعات من تقرير ameen_item_details (الكمية فيه بالوحدة الأولى/الكروز،
// ومستودع الامانة مستبعد أصلاً في المصدر). null = لا تقرير أو الصنف غير موجود فيه.
function salesStoresAvailableUnit1(item) {
  const details = salesDetailsFor(item);
  if (!details || !Array.isArray(details.stores)) return null;
  return details.stores.reduce((t, s) => t + Number(s.qty || 0), 0);
}

function salesFmtStockQty(item, q) {
  const factor = salesUnit2Factor(item);
  const abs = Math.abs(q);
  const c = Math.floor(abs / factor);
  const l = Math.round((abs - c * factor) * 100) / 100;
  const parts = [];
  if (c > 0) parts.push(`${c} ${salesUnitLabel(item, "unit2")}`);
  if (l > 0) parts.push(`${l} ${salesUnitLabel(item, "unit1")}`);
  if (!parts.length) parts.push(`0 ${salesUnitLabel(item, "unit2")}`);
  return `${q < 0 ? "− " : ""}${parts.join(" + ")}`;
}

// سطر المخزون تحت اسم الصنف: المجموع ثم كل مستودع، وتحذير إن كانت الكمية المطلوبة أكبر.
function salesStockSummary(item, unitKey, qty) {
  if (!item) return null;
  const available = salesStoresAvailableUnit1(item);
  if (available === null) {
    return { short: false, text: state.itemDetails ? "المخزون: غير موجود في تقرير المستودعات" : "المخزون: جاري التحميل…" };
  }
  const requested = toNumber(qty) * (unitKey === "unit2" ? salesUnit2Factor(item) : 1);
  const check = window.OzkSalesPriceRequests?.stockCheck(requested, available) || { level: "ok" };
  const stores = (salesDetailsFor(item).stores || []).filter((s) => Number(s.qty) !== 0)
    .map((s) => `${s.name}: ${salesFmtStockQty(item, Number(s.qty))}`);
  const text = `المتوفر ${salesFmtStockQty(item, available)}${stores.length > 1 ? ` (${stores.join("، ")})` : stores.length ? ` (${stores[0]})` : ""}${check.level === "short" ? " — أقل من المطلوب" : ""}`;
  return { short: check.level === "short", text };
}

function salesRowStockHtml(item, row) {
  const s = salesStockSummary(item, row.unit, row.qty);
  if (!s) return "";
  return `<small class="spr-stock ${s.short ? "is-short" : ""}">${escapeHtml(s.text)}</small>`;
}

// تقرير المستودعات يُحمَّل مرة واحدة عند فتح الصفحة كي يظهر المخزون في كل سطر.
function salesEnsureStockDetails() {
  if (state.itemDetails || state.salesStockDetailsRequested) return;
  state.salesStockDetailsRequested = true;
  loadItemDetails().then(() => { if (state.itemDetails && state.route === "sales" && !isEditingFormField()) render(); });
}

function salesPriceRequestsCtx() {
  return {
    dataStore,
    render,
    setNotice,
    safeErrorMessage,
    escapeHtml,
    toNumber,
    formatDateTime,
    isOwner,
    session: () => state.session,
    route: () => state.route,
    money: (value, mode) => salesMoney(value, mode),
    exchangeRate: formatExchangeRate,
    fmtPlain: (value, mode) => salesFmtPlain(value, mode),
    stockForLine: (line) => salesStockSummary(salesItemByKey(line.key), line.unitKey, line.qty),
    // تكلفة وحدة السطر للمالك وحده (item_costs محمي بـRLS؛ غير المالك يرجع 0).
    costForLine: (line) => {
      const item = salesItemByKey(line.key);
      const unitCost = salesUnitCost(item).value;
      if (!(unitCost > 0)) return 0;
      return line.unitKey === "unit2" ? unitCost * salesUnit2Factor(item) : unitCost;
    }
  };
}

async function salesSubmitForPricing() {
  if (state.salesSaving) return;
  const mode = salesCurrentMode();
  // السعر ليس شرطاً هنا: المالك يسعّر. الصنف والكمية فقط.
  const rows = (state.salesRows || []).filter((row) => row.key && toNumber(row.qty) > 0);
  if (!rows.length) {
    setNotice("error", "أضف صنفاً واحداً على الأقل بكمية أكبر من صفر.");
    render();
    return;
  }
  state.salesSaving = true;
  const btn = document.querySelector("[data-action='sales-submit-pricing']");
  if (btn) btn.disabled = true;
  try {
    const lines = rows.map((row) => {
      const item = salesItemByKey(row.key);
      return {
        key: row.key,
        num: salesItemCode(item) || row.num || "",
        name: item?.itemName || row.name || "",
        unit: salesUnitLabel(item, row.unit),
        unitKey: row.unit,
        qty: toNumber(row.qty),
        price: Math.max(0, toNumber(row.price))
      };
    });
    const result = await window.OzkSalesPriceRequests.submit(salesPriceRequestsCtx(), {
      mode,
      customerName: state.salesCustomer.trim(),
      payMethod: state.salesPayMethod,
      rate: mode === "mufrak" ? Number(state.syriaExchangeRate) || null : null,
      lines
    });
    state.salesRows = [salesEmptyRow()];
    state.salesCustomer = "";
    state.salesDiscount = "";
    state.salesPaid = "";
    setNotice("success", `أُرسلت الفاتورة #${result?.id ?? ""} للتسعير ✓ — لا تُدخلها في الأمين حتى تصير «مسعّرة».`);
  } catch (error) {
    setNotice("error", "تعذّر الإرسال للتسعير: " + (error?.message || safeErrorMessage(error)));
  } finally {
    state.salesSaving = false;
    render();
  }
}

async function salesSaveInvoice() {
  // نقرة ثانية أثناء تنفيذ الحفظ. هذا الفحص أولاً وقبل أي شيء، ورفعُ القفل بعده
  // مباشرةً وقبل أي await: عندما كان القفل يُرفع قبل الكتابة فقط، كانت النقرة
  // الثانية تمرّ أثناء جلب المزامنة فيُحفظ مستندان بالرقم نفسه (مانع أكّدته
  // المراجعة). كل خروج بعد هذه النقطة يمرّ عبر finally الذي يخفض القفل.
  if (state.salesSaving) return;
  // حساب المحاسب لا يحفظ مباشرة ولو استُدعيت الدالة من غير زرها: الفاتورة تمرّ بتسعير المالك.
  if (salesNeedsOwnerPricing()) return salesSubmitForPricing();

  if (!salesResolvedRows().length) {
    setNotice("error", "أضف صنفاً واحداً على الأقل بكمية وسعر أكبر من صفر.");
    render();
    return;
  }
  // منع حفظ الفاتورة نفسها مرتين (إعادة ضغط بعد نجاح الحفظ).
  if (state.salesSavedNo && state.salesSavedNo === state.salesInvoiceNo) {
    setNotice("error", `الفاتورة ${state.salesSavedNo} محفوظة مسبقاً — اضغط «＋ فاتورة جديدة» لإصدار فاتورة أخرى.`);
    render();
    return;
  }

  // الوضع يُثبَّت مرة واحدة ويُمرَّر صراحةً لكل ما يلي (الرقم، الحجز، المستند).
  const mode = salesCurrentMode();

  state.salesSaving = true;
  const saveBtn = document.querySelector("[data-action='sales-save']");
  if (saveBtn) saveBtn.disabled = true;

  try {
    // مصدر الترقيم يُعاد جلبه قبل الحفظ لا يُؤخذ من قراءة فتح الشاشة: قد تكون
    // مرّت ساعات وسُجّلت فواتير في الأمين.
    await refreshInvoiceSeries();

    // تبديل الوضع أثناء الجلب يغيّر العملة وأسعار الأسطر معاً، فيخرج مستند
    // بعملة وضعٍ وأسعار وضعٍ آخر (المراجعة رصدت فاتورة جملة بالدولار وفيها سعر
    // مفرق 500000 ل.س). لا نحاول التوفيق بين الوضعين — نلغي الحفظ ونطلب مراجعة
    // الأسعار، لأن أي تخمين هنا يكتب مستنداً محاسبياً خاطئاً.
    if (salesCurrentMode() !== mode) {
      setNotice("error", "تبدّل وضع الفاتورة (جملة/مفرق) أثناء الحفظ — أُلغي الحفظ ولم يُستهلك رقم. راجع الأسعار ثم احفظ مجدداً.");
      return;
    }

    const seriesState = salesSeriesState(mode);
    if (!seriesState.usable) {
      setNotice("error", salesSeriesBlockReason(seriesState));
      return;
    }

    // الرقم يُحسم لحظة الحفظ: لو كان المعروض قد استُهلك فعلاً (فاتورة أخرى، أو
    // تبويب آخر، أو وصلت مزامنة أحدث من الأمين) نأخذ التالي بدل تكرار رقم محجوز.
    const freshNo = peekSalesInvoiceNumber(mode);
    if (!freshNo) {
      setNotice("error", salesSeriesBlockReason(salesSeriesState(mode)));
      return;
    }
    const shownNo = Number(state.salesInvoiceNoMode === mode ? state.salesInvoiceNo : "");
    if (!Number.isFinite(shownNo) || shownNo < Number(freshNo)) {
      state.salesInvoiceNo = freshNo;
      state.salesInvoiceNoMode = mode;
    }

    // الأسطر تُقرأ بعد الجلب لا قبله: القراءة المسبقة تحمل مراجع الأسطر نفسها،
    // فأي تعديل حصل أثناء الانتظار يجب أن يظهر في المستند أو يُلغى الحفظ.
    const resolved = salesResolvedRows();
    if (!resolved.length) {
      setNotice("error", "أضف صنفاً واحداً على الأقل بكمية وسعر أكبر من صفر.");
      return;
    }

    const totals = salesTotals();
    const roundValue = (value) => (mode === "mufrak" ? Math.round(Number(value || 0)) : roundPrice(Number(value || 0)));
    const doc = {
      t: "sales_invoice",
      // الرقم من الحالة مباشرةً لا عبر ensureSalesInvoiceNo: تلك تقرأ الوضع الحالي.
      no: state.salesInvoiceNo,
      date: todayIsoDate(),
      name: state.salesCustomer.trim(),
      payMethod: state.salesPayMethod,
      mode,
      cur: salesCurrencySymbol(mode),
      rate: mode === "mufrak" ? Number(state.syriaExchangeRate) || 0 : null,
      items: resolved.map((row) => {
        const item = salesItemByKey(row.key);
        const qty = toNumber(row.qty);
        const price = toNumber(row.price);
        return {
          num: salesItemCode(item) || row.num || "",
          name: item?.itemName || row.name || "",
          unit: salesUnitLabel(item, row.unit),
          unitKey: row.unit,
          qty,
          price: roundValue(price),
          total: roundValue(qty * price)
        };
      }),
      total: roundValue(totals.grand),
      discount: roundValue(totals.discount),
      net: roundValue(totals.net),
      paid: roundValue(totals.paid),
      remaining: roundValue(totals.remaining)
    };

    await dataStore.createSharedDocument(doc);
    // الحجز بعد النجاح فقط: فشل الحفظ يجب ألا يستهلك رقماً ولا يترك فجوة.
    // الوضع يُمرَّر صراحةً (doc.mode) لا يُقرأ من الحالة.
    salesReserveInvoiceNo(doc.no, doc.mode);
    state.salesSavedNo = doc.no;
    // TODO: عند تفعيل النواة الكاملة يُخصم المخزون ويُقيَّد على ذمة الزبون هنا.
    setNotice("success", `تم حفظ فاتورة المبيعات ${doc.no} بالنظام والأرشيف ✓`);
  } catch (error) {
    setNotice("error", "تعذّر حفظ الفاتورة: " + safeErrorMessage(error));
  } finally {
    state.salesSaving = false;
    if (saveBtn) saveBtn.disabled = false;
    render();
  }
}

// إعادة استخدام قالب طباعة الفاتورة (نفس CSS) مع تكييف بسيط: أعمدة الوحدة/الرقم
// وكتلة مجاميع (إجمالي/حسم/صافي/مدفوع/متبقٍّ) ودعم عملة الليرة في وضع المفرق.
// نسخة الفاتورة المخصّصة لتوليد ملف PDF حقيقي: أنماط سطرية بالكامل، بلا وسم
// <style> عام. السبب: حاوية التوليد تعيش داخل صفحة التطبيق نفسها، وأي قاعدة
// مثل body{} أو table{} كانت ستتسرّب على الواجهة أثناء التوليد. الخلفية بيضاء
// صراحةً كي لا تخرج صفحات سوداء (قاعدة موثّقة في CLAUDE.md).
function salesInvoicePdfMarkup(data) {
  const border = "1px solid #d9d2c4";
  const th = `padding:7px 6px;background:#f3efe6;border:${border};font-size:12px;font-weight:700;color:#3a3226`;
  const td = `padding:6px;border:${border};font-size:12px;color:#241f18`;
  // `break-inside: avoid` على كل صف: صف كمية/سعر/إجمالي مقسوم بين صفحتين غير
  // مقبول على مستند يُسلَّم للزبون (ظهر في فاتورة 40 صنفاً عند الصف 32).
  const pdfRowStyle = "page-break-inside:avoid;break-inside:avoid";
  const rows = data.rows.map((row, i) => `
    <tr style="${pdfRowStyle}">
      <td style="${td};text-align:center">${i + 1}</td>
      <td style="${td}">${escapeHtml(row.name)}</td>
      <td style="${td};text-align:center">${escapeHtml(row.unit)}</td>
      <td style="${td};text-align:center" dir="ltr">${escapeHtml(row.qty)}</td>
      <td style="${td};text-align:left" dir="ltr">${escapeHtml(row.price)}</td>
      <td style="${td};text-align:left" dir="ltr">${escapeHtml(row.total)}</td>
    </tr>`).join("");
  const summaryRow = (label, value, strong) => `
    <tr style="${pdfRowStyle}">
      <td style="${td};background:#faf8f3;font-weight:${strong ? 700 : 400}">${escapeHtml(label)}</td>
      <td style="${td};text-align:left;font-weight:${strong ? 700 : 400}" dir="ltr">${escapeHtml(value)}</td>
    </tr>`;
  // html2canvas يرسم كل مقطع نصي باتجاه LTR (لا يطبّق اتجاه المستند)، فكانت
  // النقطتان بعد العنوان العربي تنتقلان إلى يمينه («:الزبون»، «صفة :البيع») والتاريخ
  // ينقلب («2026 24 أكتوبر»). &rlm; بعد النقطتين وقبل القيمة يجعل المقطع RTL فيُرسم
  // بالترتيب الصحيح، وهو محرف خفي لا يغيّر شيئاً في المتصفح نفسه. المسافة الملاصقة
  // للشرطة/النقطة/القوس تُثبَّت &nbsp; لأن html2canvas يسقطها هناك.
  const info = (label, value) => `
    <div style="font-size:12px;color:#241f18;margin:2px 0">
      <span style="color:#6b6154">${escapeHtml(label)}:&rlm;</span> <b>&rlm;${escapeHtml(value)}</b>
    </div>`;

  return `
  <div dir="rtl" style="width:754px;padding:20px;background:#ffffff;color:#241f18;
       font-family:var(--ozk-font,'Segoe UI',Tahoma,Arial,sans-serif);line-height:var(--ozk-doc-line-height,normal)">
    ${salesDraftBannerHtml(data.invNo)}
    <div class="pdf-head" style="display:flex;justify-content:space-between;align-items:flex-start;
         border-bottom:2px solid #8a6d3b;padding-bottom:10px;margin-bottom:12px;${pdfRowStyle}">
      <div>
        <div style="font-size:20px;font-weight:700;color:#8a6d3b">OZK TOBACCO</div>
        <div style="font-size:12px;color:#6b6154">مركز أبو زياد&nbsp;—&nbsp;لتجارة الدخان</div>
      </div>
      <div style="text-align:left">
        <div style="font-size:16px;font-weight:700">فاتورة مبيعات</div>
        <div style="font-size:12px;color:#6b6154" dir="ltr">${escapeHtml(data.invNo)}</div>
      </div>
    </div>

    <div class="pdf-meta" style="display:flex;justify-content:space-between;margin-bottom:12px;${pdfRowStyle}">
      <div>
        ${info("الزبون", data.customer)}
        ${info("طريقة الدفع", data.payLabel)}
      </div>
      <div>
        ${info("التاريخ", data.dateLabel)}
        ${info("العملة", data.curLabel)}
      </div>
    </div>

    <table style="width:100%;border-collapse:collapse;margin-bottom:12px">
      <thead>
        <tr style="${pdfRowStyle}">
          <th style="${th};width:28px">#</th>
          <th style="${th}">الصنف</th>
          <th style="${th};width:64px">الوحدة</th>
          <th style="${th};width:56px">الكمية</th>
          <th style="${th};width:82px">الإفرادي</th>
          <th style="${th};width:92px">الإجمالي</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>

    <div class="pdf-tail" style="${pdfRowStyle}">
    <table class="pdf-summary" style="width:290px;border-collapse:collapse;margin-right:auto;${pdfRowStyle}">
      <tbody style="${pdfRowStyle}">
        ${summaryRow("الإجمالي", data.grand)}
        ${summaryRow("الحسم", data.discount)}
        ${summaryRow("الصافي", data.net, true)}
        ${summaryRow("المدفوع", data.paid)}
        ${summaryRow(`المتبقّي\u00a0(${data.remainingLabel})`, data.remaining, true)}
      </tbody>
    </table>

    <div class="pdf-foot" style="margin-top:18px;padding-top:8px;border-top:1px solid #d9d2c4;
         font-size:11px;color:#6b6154;display:flex;justify-content:space-between;${pdfRowStyle}">
      <span>صفة البيع:&rlm;&nbsp;${escapeHtml(SALES_TRADE_CAPACITY)}&nbsp;·&nbsp;السجل التجاري:&rlm;<span dir="ltr" style="margin-right:.3em">${escapeHtml(SALES_TRADE_REGISTER_NO)}</span></span>
      <span dir="ltr">0985000771 — 0984000662</span>
    </div>
    </div>
  </div>`;
}

// نسبة البكسل غير الأبيض في لوحة الرسم — دليل مباشر على أن المستند رُسم فعلاً.
// نأخذ عيّنة كل 29 بكسل: تكفي للحكم وتُبقي القياس سريعاً على الهاتف.
function canvasInkRatio(canvas, yStart, yEnd) {
  if (!canvas || !canvas.width || !canvas.height) return 0;
  const top = Math.max(0, Math.floor(yStart || 0));
  const bottom = Math.min(canvas.height, Math.ceil(yEnd === undefined ? canvas.height : yEnd));
  if (bottom <= top) return 0;
  try {
    const data = canvas.getContext("2d").getImageData(0, top, canvas.width, bottom - top).data;
    let ink = 0;
    let total = 0;
    for (let i = 0; i < data.length; i += 4 * 29) {
      total++;
      if (data[i] < 235 || data[i + 1] < 235 || data[i + 2] < 235) ink++;
    }
    return total > 0 ? ink / total : 0;
  } catch {
    // تعذّر القياس (قيود أمنية مثلاً) — لا نمنع التصدير بسببه.
    return 1;
  }
}

// حفظ/مشاركة الفاتورة كملف PDF فعلي.
// السبب: على iOS داخل التطبيق المثبَّت (standalone) لا يفتح window.print() أي
// نافذة ولا يرمي خطأ — فتظهر رسالة نجاح بلا أي ورقة طباعة. الملف الفعلي يحلّ
// المشكلة ويسمح بإرساله للزبون على واتساب مباشرةً من ورقة المشاركة.
async function saveSalesInvoicePdf() {
  const resolved = salesResolvedRows();
  if (!resolved.length) {
    setNotice("error", "أضف صنفاً واحداً على الأقل بكمية وسعر قبل التصدير.");
    render();
    return;
  }
  if (!window.html2pdf) {
    setNotice("error", "مكتبة PDF لم تتحمّل. حدّث الصفحة وجرّب مجدداً.");
    render();
    return;
  }
  const mode = salesCurrentMode();
  // تصدير PDF للجملة فقط بقرار المالك؛ المفرق يُطبع فاتورة كاشير على الرول.
  // حارس إضافي حتى لو لم يُعرض الزر أصلاً في وضع المفرق.
  if (mode === "mufrak") {
    setNotice("error", "تصدير PDF مخصّص لفاتورة الجملة. المفرق يُطبع فاتورة كاشير.");
    render();
    return;
  }
  // نفس حارس الطباعة: لا نصدر مستنداً برقم غير موثوق إطلاقاً — لكن بتسامح
  // موسَّع (راجع SALES_PRINT_GRACE_MAX_AGE_MS) لأن التصدير معاينة بلا التزام،
  // لا يحجز رقماً ولا يكتب شيئاً بقاعدة البيانات. الحفظ الفعلي (salesSaveInvoice)
  // يبقى بحدّه الصارم الأصلي دون أي تغيير. أثناء التدهور: مسودة بلا رقم
  // إطلاقاً (SALES_DRAFT_INVOICE_NO) — لا رقم تخميني قد يتصادم مع فاتورة
  // أُدخلت مباشرة بالأمين أو من جهاز آخر (ملاحظة Codex P1 على PR #144).
  const series = salesPrintSeriesState(mode);
  if (!series.printUsable) {
    setNotice("error", salesSeriesBlockReason(series));
    render();
    return;
  }
  let invNo;
  if (series.degraded) {
    if (!confirm(salesPrintGraceWarning(series))) return;
    invNo = SALES_DRAFT_INVOICE_NO;
  } else {
    invNo = ensureSalesInvoiceNo();
    if (!invNo) {
      setNotice("error", salesSeriesBlockReason(salesSeriesState(mode)));
      render();
      return;
    }
  }

  const totals = salesTotals();
  const markup = salesInvoicePdfMarkup({
    invNo,
    customer: state.salesCustomer.trim() || "زبون نقدي",
    payLabel: state.salesPayMethod === "credit" ? "أجل" : "نقدي",
    dateLabel: new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { dateStyle: "long" }).format(new Date()),
    curLabel: mode === "mufrak"
      ? `ليرة سورية — صرف ${formatExchangeRate(state.syriaExchangeRate)}`
      : "دولار أمريكي",
    rows: resolved.map((row) => {
      const item = salesItemByKey(row.key);
      const qty = toNumber(row.qty);
      const price = toNumber(row.price);
      return {
        code: salesItemCode(item) || row.num || "",
        name: item?.itemName || row.name || "",
        unit: salesUnitLabel(item, row.unit),
        qty: formatMoney(qty),
        price: salesMoney(price, mode),
        total: salesMoney(qty * price, mode)
      };
    }),
    grand: salesMoney(totals.grand, mode),
    discount: salesMoney(totals.discount, mode),
    net: salesMoney(totals.net, mode),
    paid: salesMoney(totals.paid, mode),
    remaining: salesMoney(Math.abs(totals.remaining), mode),
    remainingLabel: salesRemainingState(totals.remaining, mode).label
  });

  const container = document.createElement("div");
  container.style.cssText = "position:absolute;left:-10000px;top:0;width:794px;background:#ffffff;";
  container.innerHTML = markup;
  document.body.appendChild(container);
  // نفس تثبيت المسافات العربية الذي يطبّقه createPortablePdfBlob على تقارير الهاتف:
  // هذا المسار يستدعي html2pdf مباشرة فكان يفوته، فخرجت «فاتورةمبيعات» و«محل أبوأحمد».
  pinArabicSpacesForCanvas(container);

  // اسم الملف المنزَّل من نفس بيانات الفاتورة المطبوعة الآن — لا رقم بلا اسم
  // زبون، ولا صيغة إنكليزية. هو نفسه مصدر اسم النسخة في iCloud.
  const pdfArchiveMeta = {
    party: state.salesCustomer.trim() || "زبون نقدي",
    number: invNo,
    date: todayIsoDate()
  };
  const fileName = documentFileName("invoice", pdfArchiveMeta);
  // نحفظ موضع التمرير: **السبب الجذري للملف الفارغ** أن html2canvas يلتقط منطقة
  // خاطئة حين تكون الصفحة مُمرَّرة للأسفل — وهي حالة الهاتف دائماً عند الضغط على
  // زر أسفل الشاشة. قياس فعلي: صفحة عند 1500px تعطي لوحة بصفر حبر وملف 3 ك.ب،
  // وبالرجوع إلى الأعلى قبل الالتقاط تعطي 11.84% حبراً وملفاً 104 ك.ب.
  const keepScrollX = window.scrollX || 0;
  const keepScrollY = window.scrollY || 0;
  try {
    window.scrollTo(0, 0);
    if (typeof OZK_FONT !== "undefined") await OZK_FONT.assertReady();
    // دقة أقل على الهاتف: المقياس 2 يستهلك ذاكرة كبيرة على iOS.
    const worker = window.html2pdf().set({
      margin: [6, 6, 6, 6],
      filename: fileName,
      image: { type: "jpeg", quality: 0.96 },
      html2canvas: { scale: isHandheldDevice() ? 1.5 : 2, useCORS: true, backgroundColor: "#ffffff" },
      jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      // يمنع قطع أي صف بين صفحتين، ويحترم أنماط break-inside في القالب.
      pagebreak: {
        mode: ["css", "legacy"],
        // الصفوف وكتل المجاميع والتذييل والترويسة: أي منها مقسوم بين صفحتين
        // يفسد شكل مستند يُسلَّم للزبون.
        // `.pdf-tail` تجمع المجاميع والتذييل معاً: تذييل وحيد في صفحة ثانية
        // شبه فارغة يبدو خطأً في الطباعة لا تنسيقاً.
        avoid: ["tr", ".pdf-tail", ".pdf-summary", ".pdf-foot", ".pdf-head", ".pdf-meta"]
      }
      // **العنصر الداخلي لا الحاوية**: تمرير حاوية `position:absolute` يجعل
      // html2canvas يحسب ارتفاعاً صفراً فتخرج لوحة 1123×0 وملف 3 ك.ب بلا رسم —
      // وهو الحجم نفسه الذي وصل المالك. قياس: الحاوية 1123×0 والداخلي 1123×751.
    }).from(container.firstElementChild || container);

    // بوابة التحقق: نقيس نسبة البكسل غير الأبيض في اللوحة قبل بناء الملف.
    // حجم الملف وحده مؤشر ضعيف (لوحة فارغة أعطت 9 ك.ب في القياس)، أما الحبر
    // فدليل مباشر على أن الفاتورة رُسمت فعلاً.
    await worker.toCanvas();
    const canvas = (worker.prop && worker.prop.canvas) || worker.canvas;
    const inkRatio = canvasInkRatio(canvas);
    if (inkRatio <= 0.001) {
      setNotice("error", "خرجت صفحة الفاتورة فارغة عند التوليد. أغلق التطبيق وافتحه ثم جرّب مجدداً — ولا تُرسل أي ملف نتج الآن.");
      render();
      return;
    }

    await worker.toPdf();
    const pdf = worker.prop && worker.prop.pdf;
    // صفحة A4 بيضاء بالكامل في آخر الملف تحصل حين يتجاوز المحتوى حدّ الصفحة
    // ببضعة بكسلات فقط (فاتورة 24 صنفاً مثلاً). نقيس حبر الشريحة الأخيرة من
    // اللوحة ونحذف الصفحة إن كانت فارغة — أنظف من العبث بالهوامش.
    if (pdf && canvas && typeof pdf.deletePage === "function") {
      const pageCount = pdf.internal.getNumberOfPages();
      if (pageCount > 1) {
        // اللوحة تُقاس إلى عرض الصفحة المفيد (210mm ناقص هامشين 6mm).
        const pxPerMm = canvas.width / (210 - 12);
        const pageHeightPx = pxPerMm * (297 - 12);
        const lastStart = (pageCount - 1) * pageHeightPx;
        if (lastStart < canvas.height && canvasInkRatio(canvas, lastStart, canvas.height) <= 0.0005) {
          pdf.deletePage(pageCount);
        }
      }
    }
    const blob = pdf ? pdf.output("blob") : await worker.outputPdf("blob");
    if (!blob || blob.size < 8 * 1024) {
      setNotice("error", `تعذّر توليد ملف الفاتورة (خرج بحجم ${Math.round((blob?.size || 0) / 1024)} ك.ب). جرّب مجدداً.`);
      render();
      return;
    }

    // نؤرشف الـBlob نفسه لا الـHTML: النسخة في iCloud تصير مطابقة حرفياً للملف
    // الذي يُسلَّم للزبون. المسودة (بلا رقم أثناء تدهور المزامنة) لا تُؤرشف
    // إطلاقاً كي لا يدخل الأرشيف مستند بلا رقم فاتورة موثوق.
    if (invNo !== SALES_DRAFT_INVOICE_NO) {
      archiveToICloud("invoice", blob, pdfArchiveMeta);
    }

    if (isHandheldDevice()) {
      presentPortablePdf(blob, fileName, `فاتورة مبيعات ${invNo}`);
      setNotice("success", `تم تجهيز الفاتورة ${invNo} كملف PDF.`);
      render();
      return;
    }

    const file = new File([blob], fileName, { type: "application/pdf" });
    // ورقة المشاركة أولاً: على iOS هي الطريق الوحيد العملي للحفظ في «الملفات»
    // أو الإرسال على واتساب. إن رفضها النظام (تنتهي صلاحية إيماءة المستخدم بعد
    // انتظار التوليد) نسقط إلى التنزيل المباشر.
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        // الملف وحده: title مرافق يُحفظ على iOS ملف .txt ثانياً (راجع presentPortablePdf).
        await navigator.share({ files: [file] });
        setNotice("success", `تم تجهيز الفاتورة ${invNo} PDF ومشاركتها.`);
        render();
        return;
      } catch (shareError) {
        // إلغاء المستخدم للمشاركة ليس خطأً — لا نُنزّل الملف رغماً عنه.
        if (shareError && shareError.name === "AbortError") {
          render();
          return;
        }
      }
    }
    const url = URL.createObjectURL(blob);
    // التحرير يُجدول فور الإنشاء: أي فشل بعده لا يترك رابطاً معلّقاً في الذاكرة.
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.rel = "noopener";
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    setNotice("success", `تم تنزيل الفاتورة ${invNo} كملف PDF.`);
    render();
  } catch (error) {
    setNotice("error", "تعذّر توليد ملف PDF: " + safeErrorMessage(error));
    render();
  } finally {
    container.remove();
    // إرجاع موضع التمرير **فقط إن كان ما زال حيث تركناه**: لو مرّر المستخدم
    // الصفحة أثناء التوليد فإرجاعه القسري يخطف الشاشة من تحت يده.
    if ((window.scrollX || 0) === 0 && (window.scrollY || 0) === 0) {
      window.scrollTo(keepScrollX, keepScrollY);
    }
  }
}

// بيانات ثابتة تظهر في تذييل كل مستند بيع (طباعة A4، فاتورة كاشير، وملف PDF):
// صفة البيع النظامية ورقم السجل التجاري. مصدر واحد كي لا تختلف بين المستندات.
const SALES_TRADE_REGISTER_NO = "0310109105";
const SALES_TRADE_CAPACITY = "من تاجر جملة الجملة إلى تاجر جملة ومفرق";

// الطباعة مخصّصة للابتوب وحده: لا طابعة موصولة بالهاتف، وiOS داخل التطبيق
// المثبَّت لا يفتح ورقة الطباعة أصلاً. الشرطان معاً (لمس + شاشة ضيّقة) كي لا
// يُحسب لابتوب بشاشة لمس هاتفاً فيختفي عنه زر الطباعة.
function isHandheldDevice() {
  if (typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches
    && window.matchMedia("(max-width: 900px)").matches;
}

// فاتورة كاشير للمفرق: رول حراري 80mm بدل ورقة A4. الطول تلقائي (`auto`) كي
// لا تُقطع الورقة على ارتفاع ثابت، والهوامش صفر لأن الطابعة الحرارية تتكفّل بها.
// الأصناف تُطبع بسطرين لكل صنف: الاسم ثم «كمية × سعر = إجمالي» — أوضح ما يمكن
// على عرض ضيق من محاولة حشر سبعة أعمدة.
function salesReceiptDocument(data) {
  const lines = data.rows.map((row) => `
    <div class="ln">
      <div class="ln-name">${escapeHtml(row.name)}</div>
      <div class="ln-calc">
        <span class="ln-qp"><b class="nb" dir="ltr">${escapeHtml(row.qty)}</b><span class="ln-unit">${escapeHtml(row.unit)}</span><span class="ln-x">×</span><b class="nb" dir="ltr">${escapeHtml(row.price)}</b></span>
        <b class="nb" dir="ltr">${escapeHtml(row.total)}</b>
      </div>
    </div>`).join("");

  const sum = (label, value, strong) =>
    `<div class="sum${strong ? " sum-strong" : ""}"><span>${escapeHtml(label)}</span><b class="nb" dir="ltr">${escapeHtml(value)}</b></div>`;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>فاتورة كاشير ${escapeHtml(data.invNo)}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  @page { size: 80mm auto; margin: 0; }
  /* اسم صنف طويل بلا مسافات كان يمدّ عرض الرول من 80mm إلى أضعافه. الكسر
     داخل الكلمة إجباري هنا لأن الورقة الحرارية عرضها ثابت لا يقبل التمدّد. */
  body { width: 80mm; max-width: 80mm; padding: 3mm 4mm; direction: rtl; background: #fff; color: #000;
         font-family: 'Segoe UI', Tahoma, Arial, sans-serif; font-size: 12px; line-height: 1.5;
         overflow-wrap: anywhere; word-break: break-word; }
  .head { text-align: center; border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px; }
  .brand { font-size: 16px; font-weight: 700; letter-spacing: 0.5px; }
  .sub { font-size: 11px; }
  .meta { font-size: 11px; margin-bottom: 6px; }
  .meta div { display: flex; justify-content: space-between; gap: 6px; }
  .meta b { text-align: left; min-width: 0; }
  /* الأرقام لا تُكسر (رقم أو مبلغ منقسم على سطرين غير مقروء)، لكنها **محدودة
     بعرض أبيها** ويُقصّ الفائض بثلاث نقاط: الرول عرضه ثابت 80mm ولا يجوز أن
     يمدّه أي مدخل مهما طال. النصوص وحدها هي التي تلتف على أسطر. */
  .nb { display: inline-block; max-width: 100%; vertical-align: bottom;
        white-space: nowrap; overflow-wrap: normal; word-break: keep-all;
        overflow: hidden; text-overflow: ellipsis; }
  .meta div > *, .ln-calc > *, .sum > * { min-width: 0; }
  .ln { border-bottom: 1px dotted #999; padding: 3px 0; }
  .ln-name { font-weight: 700; }
  .ln-code { font-weight: 400; font-size: 10px; }
  /* أولوية القصّ داخل سطر الحساب: اسم الوحدة وحده هو الذي يُقصّ عند الضيق،
     أما الكمية والسعر والإجمالي فأرقام لا تُقصّ ولا تُضغط (flex-shrink صفر).
     وإخفاء الفائض على السطر يضمن ألا يمدّ أي مدخل عرض الرول. */
  .ln-calc { display: flex; justify-content: space-between; align-items: baseline;
             gap: 6px; font-size: 11px; overflow: hidden; }
  /* الاتجاه هنا يبقى RTL كاتجاه الورقة: الكمية ثم الوحدة ثم × ثم السعر — وهو
     ترتيب القراءة الطبيعي للبائع. كل رقم وحده dir=ltr كي تُرسم خاناته صحيحة. */
  .ln-qp { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
  .ln-x { flex: 0 0 auto; }
  .ln-calc > .nb, .ln-qp > .nb { flex: 0 0 auto; }
  .ln-unit { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sum span { min-width: 0; }
  .sum b { white-space: nowrap; }
  .sums { margin-top: 6px; border-top: 1px dashed #000; padding-top: 5px; }
  .sum { display: flex; justify-content: space-between; font-size: 12px; }
  .sum-strong { font-size: 14px; font-weight: 700; margin-top: 2px; }
  .foot { margin-top: 8px; border-top: 1px dashed #000; padding-top: 5px;
          text-align: center; font-size: 10px; line-height: 1.6; }
</style>
</head>
<body>
  <div class="head">
    <div class="brand">OZK TOBACCO</div>
    <div class="sub">مركز أبو زياد — لتجارة الدخان</div>
  </div>
  ${data.invNo === SALES_DRAFT_INVOICE_NO ? `<div style="background:#fff3cd;border:1px dashed #b8860b;color:#5c3d00;
    font-weight:700;text-align:center;padding:4px 6px;margin-bottom:6px;font-size:10px;line-height:1.4">
    ⚠️ مسودة — بلا رقم فاتورة نهائي
  </div>` : ""}
  <div class="meta">
    <div><span>فاتورة رقم</span><b class="nb" dir="ltr">${escapeHtml(data.invNo)}</b></div>
    <div><span>التاريخ</span><b class="nb">${escapeHtml(data.dateLabel)}</b></div>
    <div><span>الزبون</span><b>${escapeHtml(data.customer)}</b></div>
    <div><span>الدفع</span><b>${escapeHtml(data.payLabel)}</b></div>
  </div>
  ${lines}
  <div class="sums">
    ${sum("الإجمالي", data.grand)}
    ${data.hasDiscount ? sum("الحسم", data.discount) : ""}
    ${sum("الصافي", data.net, true)}
    ${sum("المدفوع", data.paid)}
    ${sum(`المتبقّي (${data.remainingLabel})`, data.remaining, true)}
  </div>
  <div class="foot">
    شكراً لتعاملكم معنا
    <div>صفة البيع: ${escapeHtml(SALES_TRADE_CAPACITY)}</div>
    <div>السجل التجاري: <span dir="ltr">${escapeHtml(SALES_TRADE_REGISTER_NO)}</span></div>
    <div dir="ltr">0985000771 — 0984000662</div>
  </div>
</body>
</html>`;
}

function printSalesInvoice() {
  const resolved = salesResolvedRows();
  if (!resolved.length) {
    setNotice("error", "أضف صنفاً واحداً على الأقل بكمية وسعر قبل الطباعة.");
    render();
    return;
  }
  const mode = salesCurrentMode();
  // لا تُطبع فاتورة برقم حقيقي أو تقديري غير موثوق: الورقة المطبوعة مستند
  // يُسلَّم للزبون، والعداد المحلي (salesSeqState) يمنع فقط تكرار الرقم على
  // نفس الجهاز — لا يحمي من إصدار مباشر في الأمين أو من جهاز آخر أثناء
  // الانقطاع (ملاحظة Codex P1 على PR #144). لذلك في الحالة المتدهورة لا
  // نطبع أي رقم مُخمَّن إطلاقاً — فقط "مسودة" صريحة بلا رقم نهائي، فيستحيل
  // تكرارها بالتعريف بغضّ النظر عمّا يحدث في مكان آخر (راجع تعليق
  // SALES_PRINT_GRACE_MAX_AGE_MS وSALES_DRAFT_INVOICE_NO).
  // لا نعيد الجلب هنا (بخلاف الحفظ) كي تبقى الطباعة داخل إيماءة المستخدم
  // مباشرةً على iOS؛ والفاتورة المحفوظة تكون قد جُلبت لها قراءة طازجة أصلاً
  // لحظة الحفظ، بحدّه الصارم الأصلي دون أي تغيير.
  const printSeries = salesPrintSeriesState(mode);
  if (!printSeries.printUsable) {
    setNotice("error", salesSeriesBlockReason(printSeries));
    render();
    return;
  }
  let invNo;
  if (printSeries.degraded) {
    if (!confirm(salesPrintGraceWarning(printSeries))) return;
    invNo = SALES_DRAFT_INVOICE_NO;
  } else {
    invNo = ensureSalesInvoiceNo();
    if (!invNo) {
      setNotice("error", salesSeriesBlockReason(salesSeriesState(mode)));
      render();
      return;
    }
  }
  const totals = salesTotals();
  const today = new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { dateStyle: "long" }).format(new Date());
  const customer = state.salesCustomer.trim() || "زبون نقدي";
  const payLabel = state.salesPayMethod === "credit" ? "أجل" : "نقدي";
  const curLabel = mode === "mufrak"
    ? `ليرة سورية (SYP) — صرف ${formatExchangeRate(state.syriaExchangeRate)}`
    : "دولار أمريكي (USD)";

  const rowsHtml = resolved
    .map((row, i) => {
      const item = salesItemByKey(row.key);
      const qty = toNumber(row.qty);
      const price = toNumber(row.price);
      return `
    <tr>
      <td class="col-num">${i + 1}</td>
      <td>${escapeHtml(item?.itemName || row.name || "")}</td>
      <td>${escapeHtml(salesUnitLabel(item, row.unit))}</td>
      <td>${escapeHtml(formatMoney(qty))}</td>
      <td class="col-price">${escapeHtml(salesMoney(price, mode))}</td>
      <td class="col-total">${escapeHtml(salesMoney(qty * price, mode))}</td>
    </tr>`;
    })
    .join("");

  const summaryHtml = `
    <tr><td>الإجمالي</td><td class="col-total">${escapeHtml(salesMoney(totals.grand, mode))}</td></tr>
    ${totals.discount > 0 ? `<tr><td>حسم</td><td class="col-total">− ${escapeHtml(salesMoney(totals.discount, mode))}</td></tr>` : ""}
    <tr class="sum-strong"><td>الصافي</td><td class="col-total">${escapeHtml(salesMoney(totals.net, mode))}</td></tr>
    <tr><td>المدفوع (${escapeHtml(payLabel)})</td><td class="col-total">${escapeHtml(salesMoney(totals.paid, mode))}</td></tr>
    <tr class="sum-strong"><td>المتبقّي (${escapeHtml(salesRemainingState(totals.remaining, mode).label)})</td><td class="col-total">${escapeHtml(salesMoney(Math.abs(totals.remaining), mode))}</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>فاتورة مبيعات ${invNo}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: var(--ozk-font, 'Segoe UI', Tahoma, Arial, sans-serif); line-height: var(--ozk-doc-line-height, normal); font-size: 13px; color: #1a1a1a; background: #fff; padding: 40px; direction: rtl; }
  .inv-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 36px; border-bottom: 3px solid #b8860b; padding-bottom: 20px; }
  .inv-company { font-size: 22px; font-weight: 700; color: #5c3d00; letter-spacing: 1px; }
  .inv-company small { display: block; font-size: 12px; font-weight: 400; color: #888; margin-top: 4px; }
  .inv-meta { text-align: left; direction: ltr; }
  .inv-meta p { margin: 3px 0; font-size: 12px; color: #555; }
  .inv-meta strong { color: #1a1a1a; }
  .doc-type { font-size: 14px; font-weight: 700; color: #5c3d00; }
  .inv-num { font-size: 16px; font-weight: 700; color: #b8860b; }
  .inv-customer { background: #faf7f0; border: 1px solid #e8dfc8; border-radius: 6px; padding: 14px 18px; margin-bottom: 28px; display: flex; justify-content: space-between; gap: 12px; }
  .inv-customer p { font-size: 12px; color: #888; margin-bottom: 4px; }
  .inv-customer strong { font-size: 15px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
  th { background: #5c3d00; color: #fff; padding: 10px 12px; text-align: right; font-size: 12px; }
  td { padding: 9px 12px; border-bottom: 1px solid #eee; font-size: 13px; }
  tr:nth-child(even) td { background: #fdf9f3; }
  .col-num { width: 36px; text-align: center; color: #aaa; }
  .col-price, .col-total { text-align: left; direction: ltr; font-family: var(--ozk-font, monospace); font-variant-numeric: tabular-nums; }
  .summary-wrap { display: flex; justify-content: flex-start; }
  .summary-table { width: 320px; margin-bottom: 24px; }
  .summary-table td { border-bottom: 1px solid #eee; }
  .summary-table tr:nth-child(even) td { background: transparent; }
  .summary-table .sum-strong td { border-top: 2px solid #b8860b; font-weight: 700; font-size: 14px; background: #faf7f0; }
  .notes { font-size: 12px; color: #666; margin-bottom: 28px; padding: 10px 14px; border-right: 3px solid #b8860b; background: #fdfaf5; }
  .inv-foot { text-align: center; font-size: 11px; color: #aaa; margin-top: 40px; border-top: 1px solid #eee; padding-top: 16px; }
  @media print { body { padding: 24px; } @page { margin: 1.5cm; } }
</style>
</head>
<body>
${salesDraftBannerHtml(invNo)}
<div class="inv-head">
  <div>
    <div class="inv-company">${escapeHtml(appConfig.name)}${appConfig.tagline ? `<small>${escapeHtml(appConfig.tagline)}</small>` : ""}</div>
  </div>
  <div class="inv-meta">
    <p class="doc-type">فاتورة مبيعات</p>
    <p class="inv-num">${escapeHtml(invNo)}</p>
    <p><strong>التاريخ:</strong> ${today}</p>
    <p><strong>طريقة الدفع:</strong> ${escapeHtml(payLabel)}</p>
    <p><strong>العملة:</strong> ${escapeHtml(curLabel)}</p>
  </div>
</div>

<div class="inv-customer">
  <div>
    <p>فاتورة إلى</p>
    <strong>${escapeHtml(customer)}</strong>
  </div>
</div>

<table>
  <thead>
    <tr>
      <th class="col-num">#</th>
      <th>المادة</th>
      <th style="width:70px">الوحدة</th>
      <th style="width:60px">الكمية</th>
      <th style="width:110px" class="col-price">الإفرادي</th>
      <th style="width:120px" class="col-total">الإجمالي</th>
    </tr>
  </thead>
  <tbody>${rowsHtml}</tbody>
</table>

<div class="summary-wrap">
  <table class="summary-table">
    <tbody>${summaryHtml}</tbody>
  </table>
</div>

<div class="inv-foot">
  <div>صفة البيع: ${escapeHtml(SALES_TRADE_CAPACITY)}</div>
  <div>السجل التجاري: <span dir="ltr">${escapeHtml(SALES_TRADE_REGISTER_NO)}</span></div>
  <div>${escapeHtml(appConfig.name)} &mdash; ${escapeHtml(appConfig.supportEmail)}</div>
</div>

</body></html>`;

  // المفرق يُطبع فاتورة كاشير على رول 80mm؛ الجملة تبقى على ورقة A4 كما هي.
  const printable = mode === "mufrak"
    ? salesReceiptDocument({
      invNo,
      dateLabel: today,
      customer,
      payLabel,
      rows: resolved.map((row) => {
        const item = salesItemByKey(row.key);
        const qty = toNumber(row.qty);
        const price = toNumber(row.price);
        return {
          code: salesItemCode(item) || row.num || "",
          name: item?.itemName || row.name || "",
          unit: salesUnitLabel(item, row.unit),
          qty: formatMoney(qty),
          price: salesMoney(price, mode),
          total: salesMoney(qty * price, mode)
        };
      }),
      grand: salesMoney(totals.grand, mode),
      hasDiscount: totals.discount > 0,
      discount: salesMoney(totals.discount, mode),
      net: salesMoney(totals.net, mode),
      paid: salesMoney(totals.paid, mode),
      remaining: salesMoney(Math.abs(totals.remaining), mode),
      remainingLabel: salesRemainingState(totals.remaining, mode).label
    })
    : html;

  // العنوان والأرشفة من كائن واحد: اسم ملف كروم = اسم النسخة في iCloud.
  const salesArchiveMeta = { party: customer, number: invNo, date: todayIsoDate() };
  printHtmlDocument(printable, {
    title: archiveDocumentTitle("invoice", salesArchiveMeta),
    // المسودة (بلا رقم موثوق أثناء تدهور المزامنة) لا تدخل الأرشيف إطلاقاً.
    archive: invNo === SALES_DRAFT_INVOICE_NO ? null : {
      docType: "invoice",
      meta: salesArchiveMeta
    },
    onError: () => {
      setNotice("error", "تعذّر فتح نافذة الطباعة. أغلق التطبيق وافتحه ثم جرّب مجدداً.");
      render();
    }
  });
}

// ===== فواتير المشتريات (مزامنة الأمين — قيد التطوير، لم تُفعَّل بعد) =====
// ملاحظة: الحفظ إلى Supabase فقط. لا مزامنة فعلية مع الأمين حتى تفعيل سكربتات tools/*
// وتطبيق supabase/purchase-invoices-ameen-sync.sql على قاعدة الإنتاج (راجع AI_WORK_SYNC.md).

// يبحث أولاً بقائمة الأسعار المعتمدة (approvedPriceItems)، وإن لم يوجد الصنف هناك
// (مادة تُشترى ولا تُباع للزبائن مثلاً) يبني شكلاً مطابقاً من قطة أصناف الأمين
// بلا أي سعر بيع — poAutoUnitPrice يبقى مصدره الوحيد آخر سعر شراء موثّق.
function poItemByKey(key) {
  if (!key) return null;
  const approved = (state.approvedPriceItems || []).find((item) => item.itemKey === key);
  if (approved) return approved;
  const snap = poSnapshotByKey(key);
  if (!snap) return null;
  return {
    itemKey: snap.itemKey,
    itemName: snap.itemName,
    itemCode: snap.itemNumber,
    itemNumber: snap.itemNumber,
    unit1Name: snap.unit1Name,
    unit2Name: snap.unit2Name,
    unit2Factor: snap.unit2Factor,
    fromSnapshotOnly: true
  };
}

function poSnapshotByKey(key) {
  if (!key) return null;
  return (state.poItemSnapshots || []).find((snap) => snap.itemKey === key) || null;
}

function poItemCode(item) {
  return String((item && (item.itemCode || item.itemNumber)) || "");
}

function poUnitLabel(item, unit) {
  if (!item) return unit === "unit1" ? "كروز" : "كرتونة";
  return unit === "unit1" ? (item.unit1Name || "كروز") : (item.unit2Name || "كرتونة");
}

// السعر التلقائي مصدره حصراً آخر سعر شراء موثّق بقطة أصناف الأمين (ameen_item_snapshot)
// — لا يُستعمل أبداً سعر بيع approved_price_items كسعر شراء. يُشترط تطابق العملة
// ووحدة الشراء الموثّقة تماماً مع سطر الفاتورة، وإلا يبقى الحقل فارغاً لإدخال يدوي.
function poAutoUnitPrice(item, unit, currency) {
  const key = item && item.itemKey;
  const snap = poSnapshotByKey(key);
  if (!snap || snap.lastPurchasePrice == null) return 0;
  if (snap.lastPurchaseCurrency && snap.lastPurchaseCurrency !== currency) return 0;
  if (snap.lastPurchaseUnit && snap.lastPurchaseUnit !== unit) return 0;
  if (!snap.lastPurchaseUnit) return 0;
  return roundPrice(Number(snap.lastPurchasePrice));
}

function poSearchItems(query, limit = 8) {
  const raw = String(query || "").trim();
  if (!raw) return [];
  const approved = state.approvedPriceItems || [];
  const seenKeys = new Set(approved.map((item) => item.itemKey));
  // اتحاد approvedPriceItems (أسعار البيع للمطابقة الاسمية فقط) مع ameen_item_snapshot
  // كي تظهر مواد تُشترى ولا تُباع للزبائن — دون أي سعر بيع مُرفَق بها.
  const snapshotOnly = (state.poItemSnapshots || [])
    .filter((snap) => snap.itemKey && !seenKeys.has(snap.itemKey))
    .map((snap) => ({
      itemKey: snap.itemKey,
      itemName: snap.itemName,
      itemCode: snap.itemNumber,
      itemNumber: snap.itemNumber,
      unit1Name: snap.unit1Name,
      unit2Name: snap.unit2Name,
      unit2Factor: snap.unit2Factor,
      fromSnapshotOnly: true
    }));
  const list = [...approved, ...snapshotOnly];
  if (!list.length) return [];
  const normalizedQuery = normalizeItemName(raw);
  const digits = raw.replace(/[^0-9]/g, "");
  const scored = [];
  for (const item of list) {
    const numbers = [String(item.itemCode || ""), String(item.itemNumber || "")].filter(Boolean);
    const normalizedName = normalizeItemName(item.itemName || "");
    let score = -1;
    if (digits) {
      for (const number of numbers) {
        if (number === digits) score = Math.max(score, 100);
        else if (number.startsWith(digits)) score = Math.max(score, 92);
        else if (number.includes(digits)) score = Math.max(score, 74);
      }
    }
    if (normalizedQuery) {
      if (normalizedName === normalizedQuery) score = Math.max(score, 96);
      else if (normalizedName.startsWith(normalizedQuery)) score = Math.max(score, 86);
      else if (normalizedName.includes(normalizedQuery)) score = Math.max(score, 62);
    }
    if (score >= 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.item.itemName || "").localeCompare(String(b.item.itemName || ""), "ar"));
  return scored.slice(0, limit).map((entry) => entry.item);
}

function poSuggestionsHtml(rowIndex, query) {
  const matches = poSearchItems(query, 8);
  if (!matches.length) return "";
  return matches
    .map((item) => {
      const code = poItemCode(item);
      const number = code
        ? `<span class="sales-suggest-num" dir="ltr">${escapeHtml(code)}</span>`
        : `<span class="sales-suggest-num muted">—</span>`;
      const auto = poAutoUnitPrice(item, "unit2", state.poCurrency);
      const priceHint = auto > 0
        ? `<span class="sales-suggest-price" dir="ltr">${escapeHtml(auto.toFixed(2))}</span>`
        : `<span class="sales-suggest-price muted">بلا سعر تلقائي</span>`;
      return `<button type="button" class="sales-suggest-item" data-po-pick="${escapeHtml(item.itemKey)}" data-po-row="${rowIndex}">${number}<span class="sales-suggest-name">${escapeHtml(item.itemName)}</span>${priceHint}</button>`;
    })
    .join("");
}

function poRowComputed(row) {
  return window.poCalc.poRowComputed(row);
}

function poTotals() {
  return window.poCalc.poTotals(state.poRows);
}

function poRemaining(total) {
  const paidAmount = state.poRegisterPayment ? toNumber(state.poPaymentAmount) : 0;
  return window.poCalc.poRemainingState({ total, paidAmount });
}

function poRemainingLabel(status) {
  if (status === "due") return "متبقٍّ للمورد";
  if (status === "over") return "مدفوع زيادة";
  return "مسدّدة بالكامل";
}

function poEnsureTrailingRow() {
  const rows = state.poRows;
  const last = rows[rows.length - 1];
  if (last && (last.key || (last.q || "").trim())) {
    rows.push({ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false });
  }
}

function poFocusField(rowIndex, field) {
  const focusNow = () => {
    const el = document.querySelector(`[data-po-field="${field}"][data-po-index="${rowIndex}"]`);
    if (!el) return false;
    el.focus();
    if (typeof el.select === "function") el.select();
    return true;
  };
  if (focusNow()) return;
  requestAnimationFrame(focusNow);
}

function poPickItem(rowIndex, key) {
  const row = state.poRows[rowIndex];
  const item = poItemByKey(key);
  if (!row || !item) return;
  row.key = item.itemKey;
  row.name = item.itemName;
  row.num = poItemCode(item);
  row.q = window.poCalc.poItemDisplayLabel(row.num, row.name);
  if (row.unit !== "unit1" && row.unit !== "unit2") row.unit = "unit2";
  const auto = poAutoUnitPrice(item, row.unit, state.poCurrency);
  row.price = auto > 0 ? String(auto) : "";
  row.edited = false;
  if (!(toNumber(row.qty) > 0)) row.qty = "1";
  poEnsureTrailingRow();
  render();
  poFocusField(rowIndex, "qty");
}

function poToggleUnit(rowIndex) {
  const row = state.poRows[rowIndex];
  if (!row || !row.key) return;
  const item = poItemByKey(row.key);
  row.unit = row.unit === "unit1" ? "unit2" : "unit1";
  const auto = poAutoUnitPrice(item, row.unit, state.poCurrency);
  row.price = auto > 0 ? String(auto) : "";
  row.edited = false;
  render();
}

function poAddSuggestedItem(key) {
  const item = poItemByKey(key);
  if (!item) return;
  if (state.poRows.some((r) => r.key === key)) {
    setNotice("error", "هذا الصنف موجود بالفعل في الفاتورة.");
    render();
    return;
  }
  const emptyIdx = state.poRows.findIndex((r) => !r.key && !(r.q || "").trim());
  const targetIdx = emptyIdx >= 0 ? emptyIdx : state.poRows.length;
  if (emptyIdx < 0) state.poRows.push({ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false });
  poPickItem(targetIdx, key);
}

// أصناف مقترحة: أعلى حركة مبيعات آخر 30 يوماً من قطة أصناف الأمين (poItemSnapshots)،
// مستبعَد منها ما هو موجود بالفاتورة حالياً. القطة فارغة عملياً حتى تفعيل سكربت
// tools/push-purchase-item-snapshot.ps1 — فتظهر حينها رسالة حالة فارغة بدل بيانات وهمية.
function poSuggestedItemsHtml() {
  const usedKeys = new Set(state.poRows.map((r) => r.key).filter(Boolean));
  const ranked = (state.poItemSnapshots || [])
    .filter((snap) => snap.itemKey && !usedKeys.has(snap.itemKey) && (snap.movementRank != null || snap.unitsSold30d != null))
    .sort((a, b) => {
      const rankA = a.movementRank != null ? a.movementRank : Number.MAX_SAFE_INTEGER;
      const rankB = b.movementRank != null ? b.movementRank : Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return (b.unitsSold30d || 0) - (a.unitsSold30d || 0);
    })
    .slice(0, 8);
  if (!ranked.length) {
    return '<p class="muted" style="margin:6px 2px 0">لا توجد بيانات حركة مبيعات كافية بعد (تحتاج تفعيل تقرير قطة أصناف الأمين).</p>';
  }
  return `<div class="po-suggested-items">${ranked
    .map((snap) => `<button type="button" class="po-suggested-chip" data-po-suggest-add="${escapeHtml(snap.itemKey)}">+ ${escapeHtml(snap.itemName)}${snap.unitsSold30d != null ? ` <small>(${escapeHtml(String(Math.round(snap.unitsSold30d)))} خلال 30 يوماً)</small>` : ""}</button>`)
    .join("")}</div>`;
}

function poInfoCard() {
  const key = state.poInfoKey;
  if (!key) return "";
  const item = poItemByKey(key);
  const snap = poSnapshotByKey(key);
  const na = '<span class="muted">غير متوفر</span>';
  const factor = (item && item.unit2Factor) || (snap && snap.unit2Factor) || 1;
  const stockU1 = snap && snap.stockUnit1 != null ? snap.stockUnit1 : null;
  const stockU2 = stockU1 != null && factor > 0 ? poCalc.poRound2(stockU1 / factor) : null;
  const lastPrice = snap && snap.lastPurchasePrice != null
    ? `${snap.lastPurchasePrice.toFixed(2)} ${escapeHtml(snap.lastPurchaseCurrency || "")}`
    : null;
  const avgCost = snap && snap.averageCost != null
    ? `${snap.averageCost.toFixed(2)} ${escapeHtml(snap.averageCostCurrency || "")}${snap.averageCostBasis ? ` (${escapeHtml(snap.averageCostBasis)})` : ""}`
    : null;
  return `
    <div class="po-info-panel">
      <dl>
        <dt>الصنف</dt><dd>${escapeHtml((item && item.itemName) || (snap && snap.itemName) || key)}</dd>
        <dt>المخزون</dt><dd>${stockU1 != null ? `${escapeHtml(String(stockU1))} ${escapeHtml(poUnitLabel(item, "unit1"))} (${escapeHtml(String(stockU2))} ${escapeHtml(poUnitLabel(item, "unit2"))})` : na}</dd>
        <dt>عامل التحويل</dt><dd>1 ${escapeHtml(poUnitLabel(item, "unit2"))} = ${escapeHtml(String(factor))} ${escapeHtml(poUnitLabel(item, "unit1"))}</dd>
        <dt>آخر سعر شراء</dt><dd>${lastPrice || na}${snap && snap.lastPurchaseDate ? ` — ${escapeHtml(snap.lastPurchaseDate)}` : ""}</dd>
        <dt>متوسط التكلفة</dt><dd>${avgCost || na}</dd>
        <dt>آخر مورّد</dt><dd>${snap && snap.lastSupplierName ? escapeHtml(snap.lastSupplierName) : na}</dd>
      </dl>
      ${!state.poItemSnapshotsAt ? '<p class="muted" style="margin:8px 0 0;font-size:12px">لم تصل بيانات هذا الصنف من الإداري بعد.</p>' : ""}
    </div>
  `;
}

function poSupplierHistory() {
  const map = new Map();
  (state.purchaseInvoices || []).forEach((po) => {
    if (!po.supplierName) return;
    const key = normalizeItemName(po.supplierName);
    if (!map.has(key)) map.set(key, { name: po.supplierName, guid: po.supplierAmeenGuid || "", code: po.supplierAmeenCode || "" });
  });
  return [...map.values()];
}

function poSupplierSuggestionsHtml(query) {
  const raw = String(query || "").trim();
  if (!raw) return "";
  const normalizedQuery = normalizeItemName(raw);
  const matches = poSupplierHistory()
    .filter((s) => normalizeItemName(s.name).includes(normalizedQuery))
    .slice(0, 6);
  if (!matches.length) return "";
  return matches
    .map((s) => `<button type="button" class="sales-suggest-item" data-po-supplier-pick="${escapeHtml(s.name)}" data-po-supplier-guid="${escapeHtml(s.guid)}" data-po-supplier-code="${escapeHtml(s.code)}"><span class="sales-suggest-name">${escapeHtml(s.name)}</span></button>`)
    .join("");
}

function poPickSupplier(name, guid, code) {
  state.poSupplierQuery = name;
  state.poSupplierGuid = guid || "";
  state.poSupplierKey = code || "";
  render();
}

function poStatusChipHtml(status) {
  const label = (poCalc.PO_STATUS_LABELS && poCalc.PO_STATUS_LABELS[status]) || status;
  const cls = status === "synced" ? "chip-closed"
    : status === "failed" ? "chip-danger"
    : status === "sync_pending" ? "chip-progress"
    : status === "approved" ? "chip-ready"
    : "chip-new";
  return `<span class="status-chip ${cls}">${escapeHtml(label)}</span>`;
}

function refreshPoTotals() {
  const currencySym = state.poCurrency === "SYP" ? "ل.س" : "$";
  (state.poRows || []).forEach((row, i) => {
    const cell = document.querySelector(`[data-po-linetotal="${i}"]`);
    if (!cell) return;
    cell.textContent = row.key ? poRowComputed(row).lineTotal.toFixed(2) : "—";
  });
  const totals = poTotals();
  const totalEl = document.querySelector("[data-po-total]");
  if (totalEl) totalEl.textContent = `${totals.grand.toFixed(2)} ${currencySym}`;
  const remainingState = poRemaining(totals.grand);
  const remainingEl = document.querySelector("[data-po-remaining]");
  if (remainingEl) remainingEl.textContent = `${Math.abs(remainingState.remaining).toFixed(2)} ${currencySym}`;
  const remainingBox = document.querySelector("[data-po-remaining-box] span");
  if (remainingBox) remainingBox.textContent = poRemainingLabel(remainingState.status);
  if (state.poRegisterPayment && state.poPayMethod === "cash") {
    const paidInput = document.getElementById("po-payment-amount");
    if (paidInput) paidInput.value = totals.grand.toFixed(2);
    state.poPaymentAmount = totals.grand.toFixed(2);
  }
}

// ===== فواتير المشتريات من الإداري — عرض قراءة فقط (الاسم التاريخي poAmeen باقٍ) =====

function poAmeenSuppliers() {
  const items = (state.poAmeenReport && state.poAmeenReport.items) || [];
  return items.map((entry) => entry.name).filter(Boolean);
}

function poAmeenSupplierSuggestionsHtml(query) {
  const matches = poCalc.poAmeenSupplierMatches(query, poAmeenSuppliers());
  if (!matches.length) return "";
  return matches.map((name) => `
    <button type="button" class="sales-suggest-item" data-po-ameen-supplier-pick="${escapeHtml(name)}">${escapeHtml(name)}</button>
  `).join("");
}

function poAmeenSelectedSupplierInvoices() {
  const items = (state.poAmeenReport && state.poAmeenReport.items) || [];
  const entry = items.find((e) => e.name === state.poAmeenSupplierName);
  return (entry && entry.invoices) || [];
}

function poAmeenCurrentInvoice() {
  const invoices = poAmeenSelectedSupplierInvoices();
  if (!invoices.length) return null;
  const idx = poCalc.poAmeenClampNavIndex(invoices.length, state.poAmeenNavIndex, 0);
  return invoices[idx] || null;
}

function poAmeenPickSupplier(name) {
  state.poAmeenSupplierName = name;
  state.poAmeenSupplierQuery = name;
  state.poAmeenNavIndex = 0;
  state.poAmeenItemQuery = "";
  render();
}

function poAmeenNavigate(direction) {
  const invoices = poAmeenSelectedSupplierInvoices();
  state.poAmeenNavIndex = poCalc.poAmeenClampNavIndex(invoices.length, state.poAmeenNavIndex, direction);
  render();
}

function poAmeenItemsRowsHtml(invoice, query) {
  const filteredItems = invoice ? poCalc.poAmeenItemMatches(query, invoice.items || []) : [];
  return filteredItems.map((item) => `
    <tr>
      <td>${escapeHtml(poCalc.poItemDisplayLabel(item.itemNumber, item.itemName))}</td>
      <td class="inv-num">${escapeHtml(String(item.qty ?? "—"))}</td>
      <td>${escapeHtml(item.unit || "—")}</td>
      <td class="inv-line-total">${item.lastPrice != null ? Number(item.lastPrice).toFixed(2) : "—"}</td>
      <td class="inv-line-total">${item.avgPrice != null ? Number(item.avgPrice).toFixed(2) : "—"}</td>
    </tr>
  `).join("") || `<tr><td colspan="5" class="muted">لا توجد بنود مطابقة.</td></tr>`;
}

function poAmeenPanelHtml() {
  const report = state.poAmeenReport;
  if (!report) {
    return `
      <section class="panel wide" style="margin-top:16px">
        <h2 style="margin:0">فواتير المشتريات (قراءة فقط)</h2>
        <p class="muted">غير متاح حالياً: لم يصل تقرير فواتير الشراء من الإداري بعد. راجعها في برنامج الإداري.</p>
      </section>
    `;
  }

  const invoices = poAmeenSelectedSupplierInvoices();
  const invoice = poAmeenCurrentInvoice();
  const idx = invoices.length ? poCalc.poAmeenClampNavIndex(invoices.length, state.poAmeenNavIndex, 0) : 0;
  const currencySym = invoice && invoice.currency === "SYP" ? "ل.س"
    : invoice && invoice.currency === "USD" ? "$"
    : invoice ? "؟" : "$";

  const itemsRows = poAmeenItemsRowsHtml(invoice, state.poAmeenItemQuery);

  return `
    <section class="panel wide" style="margin-top:16px">
      <div class="panel-title-row">
        <h2 style="margin:0">فواتير المشتريات (قراءة فقط)</h2>
        ${report.report_date ? `<small class="muted">آخر تحديث: ${escapeHtml(report.report_date)}</small>` : ""}
      </div>

      <label class="inv-label po-suggest-wrap">
        اسم المورد
        <input class="inv-input-main" id="po-ameen-supplier" value="${escapeHtml(state.poAmeenSupplierQuery)}" placeholder="ابحث باسم المورد…" autocomplete="off">
        <div class="sales-suggest-box" data-po-ameen-supplier-suggest></div>
      </label>

      ${invoice ? `
        <div class="inv-header-fields" style="margin-top:12px;align-items:center">
          <button type="button" class="button secondary compact-button" data-po-ameen-nav="prev" ${idx >= invoices.length - 1 ? "disabled" : ""}>◀ فاتورة سابقة</button>
          <strong>${escapeHtml(invoice.number || "—")} — ${escapeHtml(invoice.date || "")} (${idx + 1}/${invoices.length})</strong>
          <button type="button" class="button secondary compact-button" data-po-ameen-nav="next" ${idx <= 0 ? "disabled" : ""}>فاتورة تالية ▶</button>
        </div>

        <p class="muted" style="margin:8px 4px">
          الإجمالي: ${Number(invoice.total || 0).toFixed(2)} ${currencySym}
          · ${invoice.payMethod === "cash" ? "نقدي" : invoice.payMethod === "credit" ? "آجل" : "طريقة الدفع غير محددة"}
          · الدفعة المسجلة: ${invoice.paidAmount != null ? Number(invoice.paidAmount).toFixed(2) : "—"} ${currencySym}
          · المستودع: <strong>${escapeHtml(invoice.warehouseName || "غير محدد")}</strong>
          ${invoice.isReturn ? "· <strong>مرتجع مشتريات</strong>" : ""}
        </p>

        <label class="inv-label">
          بحث ضمن بنود الفاتورة (رقم أو اسم المادة)
          <input class="inv-input-main" id="po-ameen-item-query" value="${escapeHtml(state.poAmeenItemQuery)}" placeholder="مثال: 0005 أو اسم المادة" autocomplete="off">
        </label>

        <div class="inv-table-wrap" style="margin-top:8px">
          <table class="inv-table">
            <thead>
              <tr>
                <th>الصنف</th>
                <th style="width:90px">الكمية</th>
                <th style="width:90px">الوحدة</th>
                <th style="width:130px">آخر تكلفة للوحدة الأساسية</th>
                <th style="width:130px">متوسط تكلفة الوحدة الأساسية للفترة</th>
              </tr>
            </thead>
            <tbody data-po-ameen-items-body>${itemsRows}</tbody>
          </table>
        </div>
        <p class="muted" style="margin:6px 4px;font-size:0.85em">
          آخر تكلفة/متوسط تكلفة للوحدة الأساسية للمادة (وليس سعر الوحدة المختارة بعمود
          «الوحدة» أعلاه)، محسوبان من فواتير الشراء في الإداري${report.summary && report.summary.periodDays ? ` لآخر ${escapeHtml(String(report.summary.periodDays))} يوماً` : ""}
          مع استبعاد مرتجعات المشتريات من المتوسط (تقريب، وليس رقماً محاسبياً مضموناً 100%).
        </p>
      ` : state.poAmeenSupplierName
        ? `<p class="muted" style="margin-top:12px">لا توجد فواتير مسجّلة لهذا المورد.</p>`
        : `<p class="muted" style="margin-top:12px">اختر مورداً من الاقتراحات لعرض فواتيره.</p>`}
    </section>
  `;
}

function warehouses() {
  if (!state.session) {
    return shell(`<section class="panel"><h2>المستودعات والمناقلات</h2><p class="muted">سجّل الدخول أولاً.</p></section>`);
  }
  const warehousesList = state.reconWarehouses || [];
  const selected = warehousesList.find((w) => w.warehouseKey === state.warehouseSelectedKey) || warehousesList[0];
  const report = selected ? state.warehouseReports[selected.warehouseKey] : null;
  const rawItems = report && Array.isArray(report.items) ? report.items : [];
  const query = normalizeItemName(state.warehouseSearch);
  const visibleItems = rawItems
    .map((item) => ({
      itemKey: item.itemKey || item.item_key || "",
      itemName: item.itemName || item.item_name || "",
      itemNumber: item.itemNumber || item.item_number || "",
      unitName: item.unitName || item.unit_name || "",
      qty: Number(item.qty ?? 0)
    }))
    .filter((item) => state.warehouseShowZero || Math.abs(item.qty) > 0.0001)
    .filter((item) => !query || normalizeItemName(`${item.itemNumber} ${item.itemName}`).includes(query))
    .sort((a, b) => b.qty - a.qty || a.itemName.localeCompare(b.itemName, "ar"));

  const warehouseCards = warehousesList.map((warehouse) => {
    const warehouseReport = state.warehouseReports[warehouse.warehouseKey];
    const items = warehouseReport && Array.isArray(warehouseReport.items) ? warehouseReport.items : [];
    const stocked = items.filter((item) => Math.abs(Number(item.qty ?? 0)) > 0.0001).length;
    const active = warehouse.warehouseKey === selected?.warehouseKey ? "primary" : "secondary";
    return `<button class="button ${active}" type="button" data-warehouse-pick="${escapeHtml(warehouse.warehouseKey)}">
      ${escapeHtml(warehouse.warehouseName)} <small>(${stocked} صنف متوفر)</small>
    </button>`;
  }).join("");

  const stockRows = visibleItems.map((item) => `<tr>
    <td>${escapeHtml(item.itemNumber || "—")}</td>
    <td>${escapeHtml(item.itemName)}</td>
    <td>${escapeHtml(item.unitName || "—")}</td>
    <td class="inv-num"><strong>${escapeHtml(item.qty.toFixed(3).replace(/\.000$/, ""))}</strong></td>
  </tr>`).join("") || `<tr><td colspan="4" class="muted">لا توجد أصناف مطابقة للبحث.</td></tr>`;

  // مستودعات الإداري تُطابق بالاسم: مفتاح المستودع في الموقع معرّف قديم من الأمين لا يعرفه الإداري (الهجرة 69).
  const transfers = state.warehouseTransferReport && Array.isArray(state.warehouseTransferReport.items)
    ? state.warehouseTransferReport.items
    : [];
  const skippedTransfers = Array.isArray(state.warehouseTransferReport?.summary?.skipped) ? state.warehouseTransferReport.summary.skipped : [];
  const relatedTransfers = selected
    ? transfers.filter((transfer) => transfer.sourceWarehouseName === selected.warehouseName
      || transfer.destinationWarehouseName === selected.warehouseName)
    : transfers;
  const transferCards = relatedTransfers.slice(0, 100).map((transfer) => {
    const itemRows = (transfer.items || []).map((item) => `<tr>
      <td>${escapeHtml(item.itemNumber || "—")}</td><td>${escapeHtml(item.itemName || "")}</td>
      <td>${escapeHtml(item.unitName || "—")}</td><td class="inv-num">${escapeHtml(String(item.qty ?? 0))}</td>
    </tr>`).join("");
    return `<details class="acc-group">
      <summary class="acc-summary">
        <span class="acc-title">${escapeHtml(transfer.date || "")} · #${escapeHtml(transfer.number || "—")} · من ${escapeHtml(transfer.sourceWarehouseName || "؟")} إلى ${escapeHtml(transfer.destinationWarehouseName || "؟")}</span>
        <span class="acc-count">${escapeHtml(String(transfer.itemCount ?? (transfer.items || []).length))}</span>
      </summary>
      <div class="acc-body"><div class="inv-table-wrap"><table class="inv-table">
        <thead><tr><th>الكود</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table></div></div>
    </details>`;
  }).join("") || `<p class="muted">${state.warehouseTransferReport ? "لا مناقلات لهذا المستودع ضمن التقرير." : "غير متاح حالياً: لم يصل تقرير المناقلات من الإداري بعد. راجعها في برنامج الإداري."}</p>`;

  const purchaseGroups = state.poAmeenReport && Array.isArray(state.poAmeenReport.items) ? state.poAmeenReport.items : [];
  const allPurchases = purchaseGroups.flatMap((supplier) =>
    (supplier.invoices || []).map((invoice) => ({ ...invoice, supplierName: supplier.name || "" })))
  const unassignedPurchases = allPurchases.filter((invoice) => !invoice.warehouseGuid || Number(invoice.warehouseCount || 0) !== 1);
  const warehousePurchases = selected ? allPurchases
    .filter((invoice) => invoice.warehouseName === selected.warehouseName)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || ""))) : [];
  const purchaseCards = warehousePurchases.slice(0, 100).map((invoice) => `<details class="acc-group">
    <summary class="acc-summary">
      <span class="acc-title">${escapeHtml(invoice.date || "")} · #${escapeHtml(invoice.number || "—")} · ${escapeHtml(invoice.supplierName)}${invoice.isReturn ? " · مرتجع" : ""}</span>
      <span class="acc-count">${escapeHtml(String((invoice.items || []).length))}</span>
    </summary>
    <div class="acc-body">
      <p class="muted">المستودع: ${escapeHtml(invoice.warehouseName || selected?.warehouseName || "غير محدد")} · الإجمالي: ${escapeHtml(String(invoice.total ?? 0))} ${escapeHtml(invoice.currency || "")}</p>
      <div class="inv-table-wrap"><table class="inv-table"><thead><tr><th>الكود</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th></tr></thead>
      <tbody>${(invoice.items || []).map((item) => `<tr><td>${escapeHtml(item.itemNumber || "—")}</td><td>${escapeHtml(item.itemName || "")}</td><td>${escapeHtml(item.unit || "—")}</td><td class="inv-num">${escapeHtml(String(item.qty ?? 0))}</td></tr>`).join("")}</tbody>
      </table></div>
    </div>
  </details>`).join("") || `<p class="muted">${state.poAmeenReport ? "لا توجد فواتير شراء لهذا المستودع ضمن الفترة المتزامنة." : "غير متاح حالياً: لم يصل تقرير فواتير الشراء من الإداري بعد. راجعها في برنامج الإداري."}</p>`;

  return shell(`
    <section class="panel wide">
      <div class="panel-title-row">
        <div><h2 style="margin:0">المخزون حسب المستودع</h2><p class="muted" style="margin:4px 0 0">الأرصدة من برنامج الإداري؛ لا يمكن تعديل الكميات من هذه الصفحة.</p></div>
        <button class="button secondary" type="button" data-action="warehouse-refresh" ${state.warehouseLoading ? "disabled" : ""}>${state.warehouseLoading ? "جاري التحديث…" : "↻ تحديث"}</button>
      </div>
      <div class="inv-actions" style="margin-top:12px">${warehouseCards || '<span class="muted">لا توجد تقارير مستودعات بعد.</span>'}</div>
      ${selected ? `
        <div class="inv-header-fields" style="margin-top:14px">
          <label class="inv-label">بحث ضمن ${escapeHtml(selected.warehouseName)}
            <input id="warehouse-search" class="inv-input-main" value="${escapeHtml(state.warehouseSearch)}" placeholder="اسم الصنف أو الكود" autocomplete="off">
          </label>
          <label class="inv-label" style="justify-content:flex-end"><span><input id="warehouse-show-zero" type="checkbox" ${state.warehouseShowZero ? "checked" : ""}> إظهار الأصناف ذات الرصيد صفر</span></label>
        </div>
        <p class="muted">آخر مزامنة: ${escapeHtml(formatDateTime((report?.summary && report.summary.generated_at) || report?.created_at))} · المعروض ${visibleItems.length} من ${rawItems.length}</p>
        <div class="inv-table-wrap"><table class="inv-table">
          <thead><tr><th>الكود</th><th>الصنف</th><th>الوحدة</th><th>الرصيد</th></tr></thead>
          <tbody>${stockRows}</tbody>
        </table></div>
      ` : ""}
    </section>
    <section class="panel wide" style="margin-top:16px">
      <div class="panel-title-row"><h2 style="margin:0">المشتريات الداخلة إلى ${escapeHtml(selected?.warehouseName || "المستودع")}</h2>
        <small class="muted">${warehousePurchases.length} فاتورة ضمن التقرير المتزامن</small>
      </div>
      ${unassignedPurchases.length ? `<div class="notice-panel warning" style="margin-top:12px">⚠ ${unassignedPurchases.length} فاتورة في التقرير مستودعها غير محدد أو متعدد؛ لم تُخفَ من البيانات لكنها لا تُنسب إلى مستودع واحد حتى تُراجع.</div>` : ""}
      <div style="margin-top:12px">${purchaseCards}</div>
    </section>
    <section class="panel wide" style="margin-top:16px">
      <div class="panel-title-row"><h2 style="margin:0">المناقلات المرتبطة بـ${escapeHtml(selected?.warehouseName || "المستودعات")}</h2>
        <small class="muted">${relatedTransfers.length} مناقلة · آخر تقرير ${escapeHtml(formatDateTime(state.warehouseTransferReport?.created_at))}</small>
      </div>
      ${skippedTransfers.length ? `<div class="notice-panel warning" style="margin-top:12px">⚠ ${skippedTransfers.length} مناقلة لم تُقرأ بثقة وليست في القائمة: ${escapeHtml(skippedTransfers.slice(0, 10).map((x) => x.number || "؟").join("، "))}. راجعها في برنامج الإداري.</div>` : ""}
      <div style="margin-top:12px">${transferCards}</div>
    </section>
  `);
}

// ===== الجرد الشهري (route: inventoryRecon) =====
// تسجيلي فقط: اعتماد الجلسة يقفلها (status) ولا يكتب أي مخزون أو قيد فعلي
// بالأمين أو Supabase — انظر tools/push-inventory-reconciliation-to-ameen.ps1 (stub مقفل).

function reconUnitCostFor(item) {
  const row = itemCostFor({ name: item?.itemName, key: item?.itemKey });
  return Number(row?.avg_cost || 0);
}

function reconSearchItems(query, limit = 8) {
  const raw = String(query || "").trim();
  if (!raw) return [];
  // الأصناف تُقتَرح حصراً من تقرير مخزون المستودع المختار — لا رجوع لمخزون النشرة العام،
  // كي لا يُضاف صنف بكمية أو من مستودع لا ينتمي إليه فعلاً.
  const list = Array.isArray(state.reconWarehouseStockItems) ? state.reconWarehouseStockItems : [];
  const already = new Set((state.reconRows || []).map((r) => r.itemKey));
  return list
    .filter((item) => item.itemKey && !already.has(item.itemKey) && window.invRecCalc.itemMatches({ itemName: item.itemName, itemNumber: item.itemNumber }, raw))
    .slice(0, limit);
}

function reconSuggestionsHtml(query) {
  const matches = reconSearchItems(query, 8);
  if (!matches.length) return "";
  return matches
    .map((item) => {
      const code = String(item.itemCode || item.itemNumber || "");
      const numHtml = code
        ? `<span class="sales-suggest-num" dir="ltr">${escapeHtml(code)}</span>`
        : `<span class="sales-suggest-num muted">—</span>`;
      return `<button type="button" class="sales-suggest-item" data-recon-pick="${escapeHtml(item.itemKey)}">${numHtml}<span class="sales-suggest-name">${escapeHtml(item.itemName)}</span></button>`;
    })
    .join("");
}

function reconAddItem(key) {
  const list = Array.isArray(state.reconWarehouseStockItems) ? state.reconWarehouseStockItems : [];
  const item = list.find((it) => it.itemKey === key);
  if (!item) return; // لا وجود لهذا الصنف بتقرير مخزون المستودع المختار
  if ((state.reconRows || []).some((r) => r.itemKey === key)) return;
  const unitCost = reconUnitCostFor(item);
  state.reconRows.push({
    itemKey: item.itemKey,
    itemNumber: item.itemNumber || "",
    itemName: item.itemName,
    unitName: item.unitName || "كروز",
    systemQty: item.qty, // من تقرير مخزون المستودع الموثوق حصراً
    systemQtySource: "warehouse",
    actualQty: "",
    unitCost,
    reason: ""
  });
  state.reconRowQuery = "";
  render();
}

function reconRemoveRow(key) {
  state.reconRows = (state.reconRows || []).filter((r) => r.itemKey !== key);
  render();
}

function reconRowComputed(row) {
  return window.invRecCalc.lineComputed(row);
}

function reconSummary() {
  return window.invRecCalc.sessionSummary(state.reconRows);
}

function reconCurrentStatus() {
  const open = (state.reconSessions || []).find((s) => s.id === state.reconOpenId);
  return open ? open.status : "draft";
}

function reconResetForm() {
  state.reconSessionDate = "";
  state.reconSessionMonth = "";
  state.reconNotes = "";
  state.reconRows = [];
  state.reconRowQuery = "";
  state.reconOpenId = "";
}

async function reconSaveDraft() {
  if (!Array.isArray(state.reconWarehouseStockItems) || !state.reconWarehouseStockItems.length) {
    toast("لا يتوفر تقرير مخزون موثوق لهذا المستودع بعد — لا يمكن حفظ الجرد.");
    return;
  }
  if (!state.reconWarehouseStockReportId) {
    toast("تعذّر تحديد تقرير مخزون المستودع الموثوق — أعد تحميل الصفحة وحاول من جديد.");
    return;
  }
  {
    const minutes = minutesSince(state.reconWarehouseStockGeneratedAt);
    if (minutes !== null && minutes > 24 * 60) {
      toast("تقرير مخزون هذا المستودع قديم — شغّل رفع مخزون المستودعات من الأمين قبل الحفظ.");
      return;
    }
  }
  if (!state.reconRows.length) {
    toast("أضف صنفاً واحداً على الأقل قبل الحفظ.");
    return;
  }
  if (state.reconSaving) return;
  state.reconSaving = true;
  render();
  try {
    const month = state.reconSessionMonth || todayIsoDate().slice(0, 7) + "-01";
    const sessionDate = state.reconSessionDate || todayIsoDate();
    const userId = state.session?.id || "";
    const pendingKey = reconPendingSaveKey(userId);
    // نفس idempotency key يُعاد استعماله عبر إعادة المحاولة (فشل الشبكة، فقدان
    // الرد، إعادة تحميل الصفحة) طالما محتوى المسودة (بصمة JSON، بما فيها
    // المستخدم وتقرير المخزون المصدر) لم يتغيّر — يمنع تكرار الجلسة على
    // الخادم؛ يُولَّد مفتاح جديد فقط عند تغيّر فعلي بالمحتوى، ويُحذف المفتاح
    // المحفوظ محلياً فقط بعد نجاح الحفظ فعلياً.
    const fingerprint = window.invRecCalc.buildDraftFingerprint({
      userId,
      sourceReportId: state.reconWarehouseStockReportId,
      warehouseKey: state.reconWarehouseKey,
      sessionDate,
      sessionMonth: month,
      notes: state.reconNotes,
      rows: state.reconRows
    });
    const pending = readJson(pendingKey, null);
    let idempotencyKey;
    if (pending && pending.fingerprint === fingerprint && pending.idempotencyKey) {
      idempotencyKey = pending.idempotencyKey;
    } else {
      const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      idempotencyKey = window.invRecCalc.buildIdempotencyKey(state.reconWarehouseKey, month, nonce);
      writeJson(pendingKey, { fingerprint, idempotencyKey });
    }
    await dataStore.createReconSessionWithLines({
      warehouseKey: state.reconWarehouseKey,
      warehouseName: state.reconWarehouseName,
      sessionDate,
      sessionMonth: month,
      notes: state.reconNotes,
      idempotencyKey,
      sourceReportId: state.reconWarehouseStockReportId
    }, state.reconRows);
    localStorage.removeItem(pendingKey);
    toast("تم حفظ مسودة الجرد.");
    reconResetForm();
    await loadReconSessions();
  } catch (err) {
    toast("تعذّر حفظ الجرد: " + (err?.message || "خطأ غير معروف"));
  } finally {
    state.reconSaving = false;
    render();
  }
}

async function reconSetStatus(session, nextStatus) {
  if (!window.invRecCalc.canTransitionStatus(session.status, nextStatus)) return;
  if (nextStatus !== "draft") {
    const check = window.invRecCalc.validateForReview(session.lines || []);
    if (!check.ok) {
      toast(`أكمل سبب الفرق لعدد ${check.missingReasonCount} صنف قبل المتابعة.`);
      return;
    }
  }
  state.reconSaving = true;
  render();
  try {
    await dataStore.setReconSessionStatus(session.id, nextStatus, session.status);
    toast(nextStatus === "approved" ? "تم اعتماد الجرد (تسجيلي فقط، بلا أثر على المخزون)." : "تم تحديث حالة الجرد.");
    await loadReconSessions();
  } catch (err) {
    toast("تعذّر تحديث الحالة: " + (err?.message || "خطأ غير معروف"));
  } finally {
    state.reconSaving = false;
    render();
  }
}

async function reconDeleteDraft(session) {
  if (!session || session.status !== "draft") return;
  if (!confirm("حذف مسودة الجرد هذا نهائياً؟ لا يمكن التراجع.")) return;
  state.reconSaving = true;
  render();
  try {
    await dataStore.deleteReconDraft(session.id);
    if (state.reconOpenId === session.id) state.reconOpenId = "";
    toast("تم حذف مسودة الجرد.");
    await loadReconSessions();
  } catch (err) {
    toast("تعذّر حذف المسودة: " + (err?.message || "خطأ غير معروف"));
  } finally {
    state.reconSaving = false;
    render();
  }
}

function reconStatusLabel(status) {
  if (status === "approved") return "معتمد";
  if (status === "reviewed") return "قيد المراجعة";
  return "مسودة";
}

const RECON_SOURCE_REPORT_MAX_AGE_DAYS = 3;

// عمر تقرير المخزون المصدر بالأيام بين وقته ووقت جلسة الجرد نفسها — لا بـ"الآن"،
// لأن فتح جلسة قديمة لاحقاً للاطلاع لا يجب أن يظهر دائماً كـ"تقرير قديم" حتى لو
// كان فعلاً حديثاً وقت إنشائها.
function reconSourceReportAgeDays(session) {
  const reportAt = session?.source_report_date || session?.sourceReportDate;
  if (!reportAt) return null;
  const sessionAt = session?.session_date || session?.sessionDate;
  const reportMs = new Date(reportAt).getTime();
  const sessionMs = sessionAt ? new Date(sessionAt).getTime() : Date.now();
  if (!Number.isFinite(reportMs) || !Number.isFinite(sessionMs)) return null;
  return Math.max(0, Math.round((sessionMs - reportMs) / 86400000));
}

function reconSourceReportLabel(session) {
  const reportAt = session?.source_report_date || session?.sourceReportDate;
  if (!reportAt) return "غير معروف";
  return formatDateTime(reportAt) || String(reportAt);
}

async function reconToggleSession(id) {
  if (state.reconOpenId === id) {
    state.reconOpenId = "";
    render();
    return;
  }
  state.reconOpenId = id;
  render();
  const idx = state.reconSessions.findIndex((s) => s.id === id);
  if (idx === -1 || state.reconSessions[idx].lines) return;
  try {
    const full = await dataStore.getReconSession(id);
    if (full) state.reconSessions[idx] = full;
  } catch {
    // best-effort فقط — البطاقة تبقى مفتوحة بدون سطور إن فشل الجلب
  }
  render();
}

function reconSessionCard(session) {
  const open = state.reconOpenId === session.id;
  const summary = window.invRecCalc.sessionSummary(session.lines || []);
  const linesRows = (session.lines || []).map((line) => {
    const computed = window.invRecCalc.lineComputed(line);
    const diffLabel = computed.diffType === "increase" ? "زيادة" : computed.diffType === "decrease" ? "نقص" : "مطابق";
    return `
      <tr>
        <td>${escapeHtml(line.item_name || line.itemName || "")}</td>
        <td>${escapeHtml(String(line.system_qty ?? line.systemQty ?? 0))}</td>
        <td>${escapeHtml(String(line.actual_qty ?? line.actualQty ?? "—"))}</td>
        <td>${diffLabel}</td>
        <td>${computed.settlementValue.toFixed(2)}</td>
        <td>${escapeHtml(line.reason || "—")}</td>
      </tr>`;
  }).join("");

  return `
    <div class="po-card">
      <div class="po-card-head" data-action="recon-toggle" data-recon-id="${escapeHtml(session.id)}">
        <div>
          <strong>${escapeHtml(session.warehouse_name || session.warehouseName || "")}</strong>
          <span class="muted"> — ${escapeHtml(session.session_date || session.sessionDate || "")}</span>
        </div>
        <span class="badge">${reconStatusLabel(session.status)}</span>
      </div>
      ${open ? `
        <div class="po-card-body">
          <p class="muted">صافي فرق التسوية: ${summary.netValue.toFixed(2)} $ (زيادة ${summary.increaseCount} · نقص ${summary.decreaseCount} · مطابق ${summary.matchedCount})</p>
          <p class="muted">تقرير المخزون المصدر: ${escapeHtml(reconSourceReportLabel(session))}${reconSourceReportAgeDays(session) !== null ? ` (منذ ${reconSourceReportAgeDays(session)} يوم)` : ""}</p>
          ${reconSourceReportAgeDays(session) !== null && reconSourceReportAgeDays(session) > RECON_SOURCE_REPORT_MAX_AGE_DAYS ? `<p class="sales-info-warn">⚠ تقرير المخزون المصدر قديم (${reconSourceReportAgeDays(session)} يوم) — راجع الكميات قبل الاعتماد.</p>` : ""}
          <div class="inv-table-wrap">
            <table class="inv-table">
              <thead><tr><th>الصنف</th><th>النظام</th><th>الفعلي</th><th>الفرق</th><th>القيمة $</th><th>السبب</th></tr></thead>
              <tbody>${linesRows || '<tr><td colspan="6" class="muted">لا سطور</td></tr>'}</tbody>
            </table>
          </div>
          <div class="inv-actions">
            ${session.status === "draft" ? `<button class="button secondary" data-action="recon-status" data-recon-id="${escapeHtml(session.id)}" data-recon-next="reviewed" ${state.reconSaving ? "disabled" : ""}>وضع قيد المراجعة</button>` : ""}
            ${session.status === "reviewed" ? `<button class="button primary" data-action="recon-status" data-recon-id="${escapeHtml(session.id)}" data-recon-next="approved" ${state.reconSaving ? "disabled" : ""}>اعتماد (تسجيلي فقط)</button>` : ""}
            <button class="button secondary" data-action="recon-pdf" data-recon-id="${escapeHtml(session.id)}">🖨 تصدير PDF</button>
            ${session.status === "draft" ? `<button class="button danger" data-action="recon-delete" data-recon-id="${escapeHtml(session.id)}" ${state.reconSaving ? "disabled" : ""}>🗑 حذف المسودة</button>` : ""}
          </div>
        </div>
      ` : ""}
    </div>`;
}

function reconSessionPdfMarkup(session) {
  const summary = window.invRecCalc.sessionSummary(session.lines || []);
  const warehouseName = session.warehouse_name || session.warehouseName || "";
  const sessionDate = session.session_date || session.sessionDate || "";
  const sessionMonth = session.session_month || session.sessionMonth || "";
  const stmtNo = docNumber("INV-REC");

  const rows = (session.lines || []).map((line) => {
    const computed = window.invRecCalc.lineComputed(line);
    const diffLabel = computed.diffType === "increase" ? "زيادة" : computed.diffType === "decrease" ? "نقص" : "مطابق";
    const diffClass = computed.diffType === "increase" ? "cred" : computed.diffType === "decrease" ? "deb" : "";
    return `
      <tr>
        <td>${escapeHtml(line.item_name || line.itemName || "")}</td>
        <td>${escapeHtml(line.unit_name || line.unitName || "—")}</td>
        <td>${escapeHtml(String(line.system_qty ?? line.systemQty ?? 0))}</td>
        <td>${escapeHtml(String(line.actual_qty ?? line.actualQty ?? "—"))}</td>
        <td class="${diffClass}">${diffLabel}${computed.diffType !== "none" ? ` ${Math.abs(computed.diffQty).toFixed(2)}` : ""}</td>
        <td>${computed.settlementValue.toFixed(2)}</td>
        <td>${escapeHtml(line.reason || "—")}</td>
      </tr>`;
  }).join("");

  const header = `
    <div class="rhead">
      <div style="display:flex;align-items:center;gap:10px">
        <img src="public/icons/ozk-logo-2026-lockup.png" class="rlogo" alt="OZK" onerror="this.style.display='none'">
        <div class="brand">OZK TOBACCO<small>مركز أبو زياد — لتجارة الدخان</small></div>
      </div>
      <div class="rtitle"><h2>تقرير الجرد الشهري</h2><span>رقم: ${escapeHtml(stmtNo)} · ${escapeHtml(todayIsoDate())}</span></div>
    </div>`;

  const sourceReportAgeDays = reconSourceReportAgeDays(session);
  const sourceReportStale = sourceReportAgeDays !== null && sourceReportAgeDays > RECON_SOURCE_REPORT_MAX_AGE_DAYS;

  const balbox = `
    <div class="balbox"><div><div class="nm">${escapeHtml(warehouseName)}</div>
      <div class="muted">تاريخ الجرد: ${escapeHtml(sessionDate)}${sessionMonth ? ` — شهر: ${escapeHtml(String(sessionMonth).slice(0, 7))}` : ""} — الحالة: ${escapeHtml(reconStatusLabel(session.status))}</div>
      <div class="muted">تقرير المخزون المصدر: ${escapeHtml(reconSourceReportLabel(session))}${sourceReportAgeDays !== null ? ` (منذ ${sourceReportAgeDays} يوم)` : ""}</div>
      ${sourceReportStale ? `<div class="sales-info-warn">⚠ تقرير المخزون المصدر قديم (${sourceReportAgeDays} يوم) — راجع الكميات قبل الاعتماد.</div>` : ""}
      </div>
      <div style="text-align:left"><div class="muted">صافي فرق التسوية</div><div class="big">${escapeHtml(summary.netValue.toFixed(2))} $</div></div></div>`;

  const cards = `
    <div class="cards">
      <div class="rcard"><div class="v green">${summary.increaseCount}</div><div class="l">زيادة</div></div>
      <div class="rcard"><div class="v red">${summary.decreaseCount}</div><div class="l">نقص</div></div>
      <div class="rcard"><div class="v gold">${summary.matchedCount}</div><div class="l">مطابق</div></div>
    </div>`;

  const footer = `
    <div class="rfoot">
      <span>هذا التقرير تسجيلي فقط — لا يغيّر مخزوناً أو حساباً في الأمين أو Supabase</span>
      <span dir="ltr">0985000771 — 0984000662</span>
    </div>`;

  return `${REPORT_STYLE}<div class="ozk-rpt">
    ${header}
    ${balbox}
    ${cards}
    <div class="sec">سطور الجرد (${session.lines?.length || 0})</div>
    <table>
      <thead><tr><th>الصنف</th><th>الوحدة</th><th>النظام</th><th>الفعلي</th><th>الفرق</th><th>القيمة $</th><th>السبب</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" class="muted">لا سطور</td></tr>'}</tbody>
    </table>
    ${session.notes ? `<p class="muted">ملاحظات: ${escapeHtml(session.notes)}</p>` : ""}
    ${footer}
  </div>`;
}

async function saveReconSessionPdf(session) {
  if (!session) return;
  const warehouseName = session.warehouse_name || session.warehouseName || "مستودع";
  const sessionDate = session.session_date || session.sessionDate || todayIsoDate();
  const exported = await exportReportPdf(
    reconSessionPdfMarkup(session),
    { docType: "other_report", meta: { title: `تقرير جرد - ${warehouseName}`, date: String(sessionDate).slice(0, 10) } }
  );
  if (exported) setNotice("success", "تم تجهيز تقرير الجرد PDF.");
  render();
}

function inventoryRecon() {
  if (!state.session) {
    return shell(`
      <section class="panel">
        <h2>الجرد الشهري</h2>
        <p class="muted">سجّل الدخول أولاً للوصول إلى الجرد الشهري.</p>
      </section>
    `);
  }

  const summary = reconSummary();
  const hasWarehouseStock = Array.isArray(state.reconWarehouseStockItems) && state.reconWarehouseStockItems.length > 0;
  const RECON_STALE_MINUTES = 24 * 60; // تقرير مخزون أقدم من يوم يُعتبر غير موثوق لجرد اليوم
  const reconStockMinutes = minutesSince(state.reconWarehouseStockGeneratedAt);
  const isWarehouseStockStale = reconStockMinutes !== null && reconStockMinutes > RECON_STALE_MINUTES;
  const warehouseButtonsHtml = state.reconWarehouses.length
    ? state.reconWarehouses.map((w) => `
      <button type="button" class="button ${state.reconWarehouseKey === w.warehouseKey ? "primary" : "secondary"} compact-button" data-recon-warehouse="${escapeHtml(w.warehouseKey)}" data-recon-warehouse-name="${escapeHtml(w.warehouseName)}">${escapeHtml(w.warehouseName)}</button>
    `).join("")
    : `<span class="muted">${state.reconWarehousesLoading ? "جارٍ تحميل قائمة المستودعات…" : "لا توجد مستودعات متاحة بعد — شغّل رفع مخزون المستودعات من الأمين أولاً."}</span>`;
  const rowsHtml = (state.reconRows || []).map((row) => {
    const computed = reconRowComputed(row);
    const diffLabel = computed.diffType === "increase" ? "زيادة" : computed.diffType === "decrease" ? "نقص" : "—";
    return `
    <tr class="inv-row">
      <td>${escapeHtml(row.itemName)}<div class="muted" style="font-size:0.85em">${escapeHtml(row.itemNumber || "")}</div></td>
      <td>${escapeHtml(row.unitName || "")}</td>
      <td>${escapeHtml(String(row.systemQty))}<div class="muted" style="font-size:0.78em">من تقرير المستودع</div></td>
      <td><input class="inv-input inv-num" data-recon-field="actualQty" data-recon-key="${escapeHtml(row.itemKey)}" value="${escapeHtml(String(row.actualQty))}" placeholder="—" inputmode="decimal"></td>
      <td>${diffLabel}${computed.diffType !== "none" ? ` ${Math.abs(computed.diffQty).toFixed(2)}` : ""}</td>
      <td>${computed.settlementValue.toFixed(2)}</td>
      <td><input class="inv-input" data-recon-field="reason" data-recon-key="${escapeHtml(row.itemKey)}" value="${escapeHtml(row.reason || "")}" placeholder="${computed.reasonRequired ? "سبب الفرق (مطلوب)" : "—"}"></td>
      <td><button class="inv-remove" data-recon-remove="${escapeHtml(row.itemKey)}" title="حذف">✕</button></td>
    </tr>`;
  }).join("");

  const savedList = state.reconSessions.length
    ? state.reconSessions.map(reconSessionCard).join("")
    : '<p class="muted">لا توجد جلسات جرد مسجلة بعد.</p>';

  return shell(`
    <section class="notice-panel warning" style="margin-bottom:16px">
      <span>🗒 الجرد الشهري هنا للتسجيل والمراجعة فقط — اعتماد الجلسة يقفلها ولا يغيّر مخزوناً أو حساباً في الأمين أو Supabase إلى أن تُفعَّل المزامنة رسمياً.</span>
    </section>

    <section class="panel wide inv-panel">
      <h2 style="margin:0">تسجيل جرد جديد</h2>
      <div class="inv-header-fields">
        <label class="inv-label">
          المستودع
          <div class="inv-actions" style="margin-top:4px">
            ${warehouseButtonsHtml}
          </div>
        </label>
        <label class="inv-label">
          تاريخ الجرد
          <input class="inv-input-main" id="recon-date" type="date" value="${escapeHtml(state.reconSessionDate || todayIsoDate())}">
        </label>
        <label class="inv-label">
          شهر الجرد
          <input class="inv-input-main" id="recon-month" type="month" value="${escapeHtml((state.reconSessionMonth || todayIsoDate().slice(0, 7) + "-01").slice(0, 7))}">
        </label>
      </div>

      <label class="inv-label">
        ملاحظات (اختياري)
        <input class="inv-input-main" id="recon-notes" value="${escapeHtml(state.reconNotes)}" placeholder="ملاحظات عامة عن الجرد…" maxlength="500">
      </label>

      ${hasWarehouseStock ? "" : `<section class="notice-panel warning" style="margin:8px 0">
        <span>⚠ لا يتوفر تقرير مخزون موثوق لهذا المستودع بعد — تعذّر بناء قائمة الأصناف. لا يمكن إضافة أصناف أو حفظ الجرد حتى توفّر التقرير.</span>
      </section>`}
      ${hasWarehouseStock && isWarehouseStockStale ? `<section class="notice-panel warning" style="margin:8px 0">
        <span>⚠ تقرير مخزون هذا المستودع قديم (${syncFreshnessLabel(state.reconWarehouseStockGeneratedAt)}) — قد لا يعكس الوضع الحالي. شغّل رفع مخزون المستودعات من الأمين قبل الحفظ.</span>
      </section>` : ""}

      <label class="inv-label po-suggest-wrap">
        إضافة صنف للجرد
        <input class="inv-input-main" id="recon-item-query" value="${escapeHtml(state.reconRowQuery)}" placeholder="ابحث بالاسم أو الكود…" autocomplete="off" ${hasWarehouseStock ? "" : "disabled"}>
        <div class="sales-suggest-box" data-recon-suggest></div>
      </label>

      <div class="inv-table-wrap">
        <table class="inv-table">
          <thead>
            <tr>
              <th>الصنف</th><th style="width:70px">الوحدة</th><th style="width:90px">النظام</th>
              <th style="width:90px">الفعلي</th><th style="width:90px">الفرق</th><th style="width:90px">القيمة $</th>
              <th>السبب</th><th style="width:32px"></th>
            </tr>
          </thead>
          <tbody id="recon-body">${rowsHtml || '<tr><td colspan="8" class="muted">أضف صنفاً من الحقل أعلاه.</td></tr>'}</tbody>
        </table>
      </div>

      <p class="muted" style="margin-top:8px">
        صافي فرق التسوية: ${summary.netValue.toFixed(2)} $ (زيادة ${summary.increaseCount} · نقص ${summary.decreaseCount} · مطابق ${summary.matchedCount})
      </p>

      <div class="inv-actions">
        <button class="button primary" data-action="recon-save" ${state.reconSaving || !hasWarehouseStock || isWarehouseStockStale ? "disabled" : ""}>${state.reconSaving ? "جاري الحفظ…" : "💾 حفظ كمسودة"}</button>
        <button class="button secondary" data-action="recon-reset" ${state.reconSaving ? "disabled" : ""}>مسح</button>
      </div>
    </section>

    <section class="panel wide" style="margin-top:16px">
      <div class="panel-title-row">
        <h2 style="margin:0">جلسات الجرد المسجلة (${state.reconSessions.length})</h2>
      </div>
      <div class="po-list">${savedList}</div>
    </section>
  `);
}

function purchases() {
  if (!state.session) {
    return shell(`
      <section class="panel">
        <h2>فواتير المشتريات</h2>
        <p class="muted">سجّل الدخول أولاً للوصول إلى فواتير المشتريات.</p>
      </section>
    `);
  }

  const rows = state.poRows;
  const totals = poTotals();
  const grandTotal = totals.grand;
  const currencySym = state.poCurrency === "SYP" ? "ل.س" : "$";
  const payMethod = state.poPayMethod === "cash" ? "cash" : "credit";
  const remainingState = poRemaining(grandTotal);

  const rowsHtml = rows.map((r, i) => {
    const computed = poRowComputed(r);
    const item = r.key ? poItemByKey(r.key) : null;
    const unitLabel = poUnitLabel(item, r.unit);
    return `
    <tr class="inv-row">
      <td class="po-suggest-wrap">
        <input class="inv-input" data-po-field="q" data-po-index="${i}" value="${escapeHtml(r.q)}" placeholder="ابحث بالاسم أو الكود…" dir="auto" autocomplete="off">
        <div class="sales-suggest-box" data-po-suggest="${i}"></div>
      </td>
      <td>
        <button type="button" class="button secondary compact-button" data-po-unit="${i}" ${r.key ? "" : "disabled"}>${escapeHtml(unitLabel)}</button>
      </td>
      <td><input class="inv-input inv-num" data-po-field="qty" data-po-index="${i}" value="${escapeHtml(r.qty)}" placeholder="0" inputmode="decimal"></td>
      <td><input class="inv-input inv-num" data-po-field="price" data-po-index="${i}" value="${escapeHtml(r.price)}" placeholder="السعر" inputmode="decimal"></td>
      <td class="inv-line-total" data-po-linetotal="${i}">${r.key ? computed.lineTotal.toFixed(2) : "—"}</td>
      <td>${r.key ? `<button class="button secondary compact-button" type="button" data-po-info="${escapeHtml(r.key)}" title="معلومات الصنف">ℹ</button>` : ""}</td>
      <td>${rows.length > 1 ? `<button class="inv-remove" data-po-remove="${i}" title="حذف">✕</button>` : ""}</td>
    </tr>
  `;
  }).join("");

  const savedList = state.purchaseInvoices.length
    ? state.purchaseInvoices.map(purchaseInvoiceCard).join("")
    : '<p class="muted">لا توجد فواتير مشتريات مسجلة بعد. سجّل أول فاتورة من النموذج أعلاه.</p>';

  return shell(`
    <section class="notice-panel warning" style="margin-bottom:16px">
      <span>🗒 فاتورة المشتريات هنا للتسجيل والمراجعة فقط حالياً — لا تُزامَن مع الأمين بعد ولا تؤثر على المخزون أو الحسابات إلى أن تُفعَّل المزامنة رسمياً (انظر AI_WORK_SYNC.md).</span>
    </section>

    <section class="panel wide inv-panel">
      <div class="inv-form-area">
        <h2 style="margin:0">تسجيل فاتورة مشتريات جديدة</h2>
        <div class="inv-header-fields">
          <label class="inv-label po-suggest-wrap">
            اسم المورد
            <input class="inv-input-main" id="po-supplier" value="${escapeHtml(state.poSupplierQuery)}" placeholder="اسم المورد أو الشركة" maxlength="240" autocomplete="off">
            <div class="sales-suggest-box" data-po-supplier-suggest></div>
          </label>
          <label class="inv-label">
            تاريخ الفاتورة
            <input class="inv-input-main" id="po-date" type="date" value="${escapeHtml(state.poDate || todayIsoDate())}">
          </label>
        </div>

        <div class="inv-header-fields">
          <label class="inv-label">
            العملة
            <div class="inv-actions" style="margin-top:4px">
              <button type="button" class="button ${state.poCurrency === "USD" ? "primary" : "secondary"} compact-button" data-po-currency="USD">دولار USD</button>
              <button type="button" class="button ${state.poCurrency === "SYP" ? "primary" : "secondary"} compact-button" data-po-currency="SYP">ليرة SYP</button>
            </div>
          </label>
          <label class="inv-label">
            طريقة الدفع
            <div class="inv-actions" style="margin-top:4px">
              <button type="button" class="button ${payMethod === "cash" ? "primary" : "secondary"} compact-button" data-po-pay="cash">نقدي</button>
              <button type="button" class="button ${payMethod === "credit" ? "primary" : "secondary"} compact-button" data-po-pay="credit">آجل</button>
            </div>
          </label>
        </div>

        <label class="inv-label" style="display:flex;align-items:center;gap:8px;flex-direction:row-reverse;justify-content:flex-end">
          <input type="checkbox" id="po-register-payment" ${state.poRegisterPayment ? "checked" : ""}>
          تسجيل دفعة من هذه الفاتورة الآن
        </label>

        ${state.poRegisterPayment ? `
        <div class="inv-header-fields">
          <label class="inv-label">
            قيمة الدفعة (${currencySym})
            <input class="inv-input-main" id="po-payment-amount" data-po-field="payment" value="${escapeHtml(state.poPaymentAmount || (payMethod === "cash" ? grandTotal.toFixed(2) : ""))}" placeholder="0" inputmode="decimal" ${payMethod === "cash" ? "readonly" : ""}>
          </label>
          <label class="inv-label">
            تاريخ الدفعة
            <input class="inv-input-main" id="po-payment-date" type="date" value="${escapeHtml(state.poPaymentDate || state.poDate || todayIsoDate())}">
          </label>
        </div>
        <label class="inv-label">
          الصندوق / الحساب
          <input class="inv-input-main" id="po-payment-account" value="${escapeHtml(state.poPaymentAccount)}" placeholder="مثال: صندوق الدولار" maxlength="120">
        </label>
        ${state.poPaymentError ? `<p class="po-pay-error">${escapeHtml(state.poPaymentError)}</p>` : ""}
        ` : ""}

        <label class="inv-label">
          ملاحظات (اختياري)
          <input class="inv-input-main" id="po-notes" value="${escapeHtml(state.poNotes)}" placeholder="شروط التسليم، طريقة الدفع، إلخ…" maxlength="500">
        </label>

        <div class="inv-table-wrap">
          <table class="inv-table">
            <thead>
              <tr>
                <th>الصنف</th>
                <th style="width:80px">الوحدة</th>
                <th style="width:90px">الكمية</th>
                <th style="width:110px">السعر ${currencySym}</th>
                <th style="width:100px">المجموع ${currencySym}</th>
                <th style="width:32px"></th>
                <th style="width:36px"></th>
              </tr>
            </thead>
            <tbody id="po-body">${rowsHtml}</tbody>
          </table>
        </div>

        ${state.poInfoKey ? poInfoCard() : ""}

        <div style="margin-top:10px">
          <strong style="font-size:13px">أصناف مقترحة (حركة مبيعات قوية آخر 30 يوماً)</strong>
          ${poSuggestedItemsHtml()}
        </div>

        <div class="inv-footer">
          <button class="button secondary" data-action="po-add-row">+ إضافة صنف</button>
          <div class="inv-total-box">
            <span>الإجمالي</span>
            <strong class="inv-grand-total" data-po-total>${grandTotal.toFixed(2)} ${currencySym}</strong>
          </div>
        </div>
        <div class="inv-total-box" data-po-remaining-box>
          <span>${escapeHtml(poRemainingLabel(remainingState.status))}</span>
          <strong data-po-remaining>${Math.abs(remainingState.remaining).toFixed(2)} ${currencySym}</strong>
        </div>

        <div class="inv-actions">
          <button class="button primary" data-action="po-save" ${state.poSaving ? "disabled" : ""}>${state.poSaving ? "جاري الحفظ…" : "💾 تسجيل الفاتورة كمسودة"}</button>
          <button class="button secondary" data-action="po-reset" ${state.poSaving ? "disabled" : ""}>مسح</button>
        </div>
      </div>
    </section>

    <section class="panel wide" style="margin-top:16px">
      <div class="panel-title-row">
        <h2 style="margin:0">الفواتير المسجلة (${state.purchaseInvoices.length})</h2>
      </div>
      <div class="po-list">${savedList}</div>
    </section>

    ${poAmeenPanelHtml()}
  `);
}

function purchaseInvoiceCard(po) {
  const expanded = state.poOpenId === po.id;
  const correctionOpen = state.poCorrectionOpenId === po.id;
  const sym = po.currency === "SYP" ? "ل.س" : "$";
  const canEdit = po.status !== "synced";
  const detailRows = po.items.map((item, idx) => `
    <tr>
      <td style="width:32px;color:var(--muted)">${idx + 1}</td>
      <td>${escapeHtml(window.poCalc.poItemDisplayLabel(item.item_number, item.name))}</td>
      <td class="inv-num">${escapeHtml(String(item.qty))}</td>
      <td class="inv-line-total">${item.price > 0 ? item.price.toFixed(2) : "—"}</td>
      <td class="inv-line-total">${item.price > 0 ? (item.qty * item.price).toFixed(2) : "—"}</td>
    </tr>
  `).join("");

  const statusActions = canEdit
    ? po.status === "draft"
      ? `<button class="button secondary compact-button" type="button" data-po-transition="${escapeHtml(po.id)}" data-po-next="approved">✓ اعتماد</button>`
      : po.status === "approved"
        ? `<button class="button secondary compact-button" type="button" data-po-transition="${escapeHtml(po.id)}" data-po-next="sync_pending">↻ إرسال للمزامنة</button>`
        // "synced" لا يُضبط من الواجهة إطلاقاً — يقتصر على عامل المزامنة بعد تحقّق فعلي
        // من نجاح القيد بالأمين (service-role فقط، متوقف حالياً كما هو موثّق أعلاه).
        : po.status === "sync_pending"
          ? `<button class="button secondary compact-button" type="button" data-po-transition="${escapeHtml(po.id)}" data-po-next="failed">⚠ وضع فشلت</button>`
          : ""
    : `<button class="button secondary compact-button" type="button" data-po-correction="${escapeHtml(po.id)}">🛠 إجراء تصحيحي</button>`;

  return `
    <article class="po-card">
      <div class="po-card-head">
        <div class="po-card-info">
          <strong>${escapeHtml(po.publicId)} — ${escapeHtml(po.supplierName)}</strong>
          <small class="muted">${escapeHtml(po.orderDate)} · ${po.items.length} صنف · ${escapeHtml(po.total.toFixed(2))} ${sym} · ${po.payMethod === "cash" ? "نقدي" : "آجل"}</small>
        </div>
        <div class="po-card-actions">
          ${poStatusChipHtml(po.status)}
          <button class="button secondary compact-button" type="button" data-po-toggle="${escapeHtml(po.id)}">${expanded ? "إخفاء التفاصيل" : "التفاصيل"}</button>
          <button class="button secondary compact-button" type="button" data-po-print="${escapeHtml(po.id)}" title="طباعة أو حفظ PDF">🖨 طباعة / PDF</button>
          <button class="button secondary compact-button" type="button" data-po-copy="${escapeHtml(po.id)}" title="نسخ نص الفاتورة">📋 نسخ</button>
          ${statusActions}
          ${canEdit ? `<button class="button secondary compact-button po-delete" type="button" data-po-delete="${escapeHtml(po.id)}">حذف</button>` : ""}
        </div>
      </div>
      ${expanded ? `
        <div class="inv-table-wrap" style="margin-top:12px">
          <table class="inv-table">
            <thead><tr><th style="width:32px">#</th><th>الصنف</th><th style="width:80px">الكمية</th><th style="width:100px">السعر ${sym}</th><th style="width:100px">المجموع ${sym}</th></tr></thead>
            <tbody>${detailRows}</tbody>
          </table>
        </div>
        <p class="muted" style="margin:10px 4px 0">الدفعة: ${po.paidTotal.toFixed(2)} ${sym} — المتبقي: ${Math.abs(po.remainingTotal).toFixed(2)} ${sym} ${po.remainingTotal > 0.01 ? "(مستحق للمورد)" : po.remainingTotal < -0.01 ? "(مدفوع زيادة)" : "(مسدّدة)"}</p>
        ${po.notes ? `<p class="muted" style="margin:6px 4px 0">📝 ${escapeHtml(po.notes)}</p>` : ""}
        ${po.correctionCount > 0 ? `<p class="muted" style="margin:6px 4px 0">إجراءات تصحيحية: ${po.correctionCount}</p>` : ""}
      ` : ""}
      ${correctionOpen ? `
        <div class="po-info-panel" style="margin-top:10px">
          <label class="inv-label">
            سبب الإجراء التصحيحي (إلزامي)
            <input class="inv-input-main" id="po-correction-note-${escapeHtml(po.id)}" value="${escapeHtml(state.poCorrectionNote)}" placeholder="مثال: تصحيح سعر بند بعد تأكيد المورد" maxlength="500">
          </label>
          <div class="inv-actions">
            <button class="button primary compact-button" type="button" data-po-correction-submit="${escapeHtml(po.id)}">تسجيل الإجراء التصحيحي</button>
            <button class="button secondary compact-button" type="button" data-po-correction-cancel="${escapeHtml(po.id)}">إلغاء</button>
          </div>
        </div>
      ` : ""}
    </article>
  `;
}

async function savePurchaseInvoice() {
  if (state.poSaving) return;
  const supplier = state.poSupplierQuery.trim();
  if (window.poCalc.poHasUnselectedEntry(state.poRows)) {
    setNotice("error", "اختر الصنف من قائمة الاقتراحات");
    render();
    return;
  }
  const items = state.poRows
    .filter((r) => r.key)
    .map((r) => {
      const item = poItemByKey(r.key);
      return {
        item_key: r.key,
        item_number: r.num || (item ? poItemCode(item) : ""),
        item_guid: (item && item.itemGuid) || null,
        name: r.name || (item && item.itemName) || "",
        unit: r.unit === "unit1" ? "unit1" : "unit2",
        qty: toNumber(r.qty),
        price: toNumber(r.price)
      };
    })
    .filter((r) => r.name && r.qty > 0);

  if (!supplier) {
    setNotice("error", "اكتب اسم المورد أولاً.");
    render();
    return;
  }
  if (!items.length) {
    setNotice("error", "أضف صنفاً واحداً على الأقل مع كمية أكبر من صفر (اختره من الاقتراحات).");
    render();
    return;
  }
  const dedupe = poCalc.poDedupeLines(state.poRows);
  if (!dedupe.ok) {
    setNotice("error", "يوجد صنف مكرر في الفاتورة — ادمج كميته في سطر واحد بدل تكراره.");
    render();
    return;
  }

  const total = poCalc.poTotals(state.poRows).grand;
  const payMethod = state.poPayMethod === "cash" ? "cash" : "credit";
  const paymentAmount = payMethod === "cash" && state.poRegisterPayment && !state.poPaymentAmount
    ? total
    : toNumber(state.poPaymentAmount);

  if (state.poRegisterPayment) {
    const validation = poCalc.poValidatePayment({ total, amount: paymentAmount });
    if (!validation.ok) {
      state.poPaymentError = validation.error;
      render();
      return;
    }
  }
  state.poPaymentError = "";

  state.poSaving = true;
  render();
  try {
    await dataStore.createPurchaseInvoice({
      supplierName: supplier,
      supplierAmeenGuid: state.poSupplierGuid,
      supplierAmeenCode: state.poSupplierKey,
      orderDate: state.poDate || todayIsoDate(),
      notes: state.poNotes,
      items,
      currency: state.poCurrency,
      payMethod,
      registerPayment: state.poRegisterPayment,
      paymentAmount,
      paymentDate: state.poPaymentDate,
      paymentAccount: state.poPaymentAccount
    });
    await loadPurchaseInvoices();
    state.poSupplierQuery = "";
    state.poSupplierKey = "";
    state.poSupplierGuid = "";
    state.poDate = "";
    state.poNotes = "";
    state.poCurrency = "USD";
    state.poPayMethod = "credit";
    state.poRegisterPayment = false;
    state.poPaymentAmount = "";
    state.poPaymentDate = "";
    state.poPaymentAccount = "";
    state.poRows = [{ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false }];
    setNotice("success", "تم تسجيل فاتورة المشتريات كمسودة ✓ — اعتمدها من القائمة أدناه عند التأكد.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
    if (/سجل الدخول/i.test(error.message || "")) state.route = "login";
  } finally {
    state.poSaving = false;
    render();
  }
}

// فحص دفاعي في الواجهة فقط — الفحص الحقيقي في قيد/Trigger على قاعدة Supabase.
async function applyPurchaseInvoiceStatusAction(id, nextStatus) {
  const po = state.purchaseInvoices.find((p) => p.id === id);
  if (!po) return;
  if (!poCalc.poCanTransitionStatus(po.status, nextStatus)) {
    setNotice("error", "لا يمكن هذا الانتقال في حالة الفاتورة الحالية.");
    render();
    return;
  }
  try {
    await dataStore.setPurchaseInvoiceStatus(id, nextStatus);
    await loadPurchaseInvoices();
    setNotice("success", `تم تحديث حالة الفاتورة إلى: ${(poCalc.PO_STATUS_LABELS && poCalc.PO_STATUS_LABELS[nextStatus]) || nextStatus}.`);
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

async function removePurchaseInvoice(id) {
  const po = state.purchaseInvoices.find((p) => p.id === id);
  if (po && po.status === "synced") {
    setNotice("error", "الفاتورة مُزامَنة — لا يمكن حذفها. استخدم «إجراء تصحيحي» بدلاً من ذلك.");
    render();
    return;
  }
  if (!confirm("حذف هذه الفاتورة نهائياً من السجل؟")) return;
  try {
    await dataStore.deletePurchaseInvoice(id);
    await loadPurchaseInvoices();
    setNotice("success", "تم حذف الفاتورة من السجل.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

function openPurchaseInvoiceCorrection(id) {
  state.poCorrectionOpenId = state.poCorrectionOpenId === id ? "" : id;
  state.poCorrectionNote = "";
  render();
}

async function submitPurchaseInvoiceCorrection(id) {
  const note = state.poCorrectionNote.trim();
  if (!note) {
    setNotice("error", "اكتب سبب الإجراء التصحيحي أولاً.");
    render();
    return;
  }
  try {
    await dataStore.correctPurchaseInvoice(id, note);
    await loadPurchaseInvoices();
    state.poCorrectionOpenId = "";
    state.poCorrectionNote = "";
    setNotice("success", "تم تسجيل الإجراء التصحيحي.");
  } catch (error) {
    setNotice("error", safeErrorMessage(error));
  }
  render();
}

function buildPurchaseInvoiceText(po) {
  const sym = po.currency === "SYP" ? "ل.س" : "$";
  const lines = po.items.map((item, idx) => {
    const base = `${idx + 1}) ${window.poCalc.poItemDisplayLabel(item.item_number, item.name)} — الكمية: ${item.qty}`;
    return item.price > 0 ? `${base} — السعر: ${item.price.toFixed(2)} ${sym}` : base;
  });
  const parts = [
    `📋 فاتورة مشتريات ${po.publicId}`,
    `من: ${appConfig.name}`,
    `التاريخ: ${po.orderDate}`,
    `المورد: ${po.supplierName}`,
    `طريقة الدفع: ${po.payMethod === "cash" ? "نقدي" : "آجل"}`,
    "",
    "الأصناف:",
    ...lines,
    "",
    `الإجمالي: ${po.total.toFixed(2)} ${sym}`,
    `المدفوع: ${po.paidTotal.toFixed(2)} ${sym}`,
    `المتبقي: ${po.remainingTotal.toFixed(2)} ${sym}`
  ];
  if (po.notes) parts.push("", `ملاحظات: ${po.notes}`);
  return parts.join("\n");
}

async function copyPurchaseInvoiceText(id) {
  const po = state.purchaseInvoices.find((p) => p.id === id);
  if (!po) return;
  const text = buildPurchaseInvoiceText(po);
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      copied = document.execCommand("copy");
      area.remove();
    } catch {
      copied = false;
    }
  }
  setNotice(copied ? "success" : "error", copied ? "تم نسخ نص فاتورة المشتريات." : "تعذّر النسخ التلقائي. افتح التفاصيل وانسخ الأصناف يدوياً.");
  render();
}

function printPurchaseInvoice(id) {
  const po = state.purchaseInvoices.find((p) => p.id === id);
  if (!po) return;
  const sym = po.currency === "SYP" ? "ل.س" : "$";
  const printDate = new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { dateStyle: "long" }).format(new Date());

  const rowsHtml = po.items.map((item, i) => `
    <tr>
      <td class="col-num">${i + 1}</td>
      <td>${escapeHtml(window.poCalc.poItemDisplayLabel(item.item_number, item.name))}</td>
      <td>${escapeHtml(String(item.qty))}</td>
      <td class="col-price">${item.price > 0 ? item.price.toFixed(2) : "—"}</td>
      <td class="col-total">${item.price > 0 ? (item.qty * item.price).toFixed(2) : "—"}</td>
    </tr>
  `).join("");

  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<title>فاتورة مشتريات ${po.publicId}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: var(--ozk-font, 'Segoe UI', Tahoma, Arial, sans-serif); line-height: var(--ozk-doc-line-height, normal); font-size: 13px; color: #1a1a1a; background: #fff; padding: 40px; direction: rtl; }
  .inv-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 36px; border-bottom: 3px solid #b8860b; padding-bottom: 20px; }
  .inv-company { font-size: 22px; font-weight: 700; color: #5c3d00; letter-spacing: 1px; }
  .inv-company small { display: block; font-size: 12px; font-weight: 400; color: #888; margin-top: 4px; }
  .inv-meta { text-align: left; direction: ltr; }
  .inv-meta p { margin: 3px 0; font-size: 12px; color: #555; }
  .inv-meta strong { color: #1a1a1a; }
  .doc-type { font-size: 14px; font-weight: 700; color: #5c3d00; }
  .inv-num { font-size: 16px; font-weight: 700; color: #b8860b; }
  .inv-customer { background: #faf7f0; border: 1px solid #e8dfc8; border-radius: 6px; padding: 14px 18px; margin-bottom: 28px; }
  .inv-customer p { font-size: 12px; color: #888; margin-bottom: 4px; }
  .inv-customer strong { font-size: 15px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
  th { background: #5c3d00; color: #fff; padding: 10px 12px; text-align: right; font-size: 12px; }
  td { padding: 9px 12px; border-bottom: 1px solid #eee; font-size: 13px; }
  tr:nth-child(even) td { background: #fdf9f3; }
  .col-num { width: 36px; text-align: center; color: #aaa; }
  .col-price, .col-total { text-align: left; direction: ltr; font-family: var(--ozk-font, monospace); font-variant-numeric: tabular-nums; }
  .total-row td { border-top: 2px solid #b8860b; font-weight: 700; font-size: 14px; background: #faf7f0; }
  .pay-row td { font-size: 12px; color: #555; }
  .notes { font-size: 12px; color: #666; margin-bottom: 28px; padding: 10px 14px; border-right: 3px solid #b8860b; background: #fdfaf5; }
  .inv-foot { text-align: center; font-size: 11px; color: #aaa; margin-top: 40px; border-top: 1px solid #eee; padding-top: 16px; }
  @media print { body { padding: 24px; background: #ffffff !important; } @page { margin: 1.5cm; } }
</style>
</head>
<body>
<div class="inv-head">
  <div>
    <div class="inv-company">${escapeHtml(appConfig.name)}${appConfig.tagline ? `<small>${escapeHtml(appConfig.tagline)}</small>` : ""}</div>
  </div>
  <div class="inv-meta">
    <p class="doc-type">فاتورة مشتريات</p>
    <p class="inv-num">${escapeHtml(po.publicId)}</p>
    <p><strong>التاريخ:</strong> ${escapeHtml(po.orderDate)}</p>
    <p><strong>تاريخ الطباعة:</strong> ${printDate}</p>
    <p><strong>العملة:</strong> ${po.currency === "SYP" ? "ليرة سورية (SYP)" : "دولار أمريكي (USD)"}</p>
    <p><strong>طريقة الدفع:</strong> ${po.payMethod === "cash" ? "نقدي" : "آجل"}</p>
  </div>
</div>

<div class="inv-customer">
  <p>المورد</p>
  <strong>${escapeHtml(po.supplierName)}</strong>
</div>

<table>
  <thead>
    <tr>
      <th class="col-num">#</th>
      <th>الصنف</th>
      <th style="width:70px">الكمية</th>
      <th style="width:110px" class="col-price">السعر</th>
      <th style="width:110px" class="col-total">المجموع</th>
    </tr>
  </thead>
  <tbody>${rowsHtml}</tbody>
  <tfoot>
    <tr class="total-row">
      <td colspan="3"></td>
      <td>الإجمالي</td>
      <td class="col-total">${po.total.toFixed(2)} ${sym}</td>
    </tr>
    <tr class="pay-row">
      <td colspan="3"></td>
      <td>المدفوع</td>
      <td class="col-total">${po.paidTotal.toFixed(2)} ${sym}</td>
    </tr>
    <tr class="pay-row">
      <td colspan="3"></td>
      <td>المتبقي</td>
      <td class="col-total">${po.remainingTotal.toFixed(2)} ${sym}</td>
    </tr>
  </tfoot>
</table>

${po.notes ? `<div class="notes"><strong>ملاحظة:</strong> ${escapeHtml(po.notes)}</div>` : ""}

<div class="inv-foot">${escapeHtml(appConfig.name)} &mdash; ${escapeHtml(appConfig.supportEmail)}</div>

</body></html>`;

  const purchaseArchiveMeta = { party: po.supplierName, number: po.publicId, date: todayIsoDate() };
  printHtmlDocument(html, {
    title: archiveDocumentTitle("purchase_invoice", purchaseArchiveMeta),
    archive: { docType: "purchase_invoice", meta: purchaseArchiveMeta },
    onError: () => {
      setNotice("error", "تعذّر فتح نافذة طباعة فاتورة المشتريات. أغلق التطبيق وافتحه ثم جرّب مجدداً.");
      render();
    }
  });
}


function statusCard(item) {
  return `
    <article class="status-card">
      <span>${escapeHtml(item.label)}</span>
      <strong>${escapeHtml(item.value)}</strong>
      <small>${escapeHtml(item.trend)}</small>
    </article>
  `;
}

function taskItem(item) {
  const checked = state.completed.has(item.id);
  return `
    <button class="task-item ${checked ? "done" : ""}" data-task="${escapeHtml(item.id)}">
      <span class="task-check">${checked ? "✓" : ""}</span>
      <span>
        <strong>${escapeHtml(item.title)}</strong>
        <small>${escapeHtml(item.detail)}</small>
        <em class="task-action">${checked ? "مفعلة" : "اضغط لتفعيل هذه الميزة"}</em>
      </span>
    </button>
  `;
}

const REQUEST_STAGES = ["جديد", "قيد التجهيز", "جاهز للتسليم", "مغلق"];
const STAGE_CLASS = { "جديد": "chip-new", "قيد التجهيز": "chip-progress", "جاهز للتسليم": "chip-ready", "مغلق": "chip-closed" };

function requestCard(request) {
  const status = REQUEST_STAGES.includes(request.status) ? request.status : "جديد";
  const idx = REQUEST_STAGES.indexOf(status);
  const next = REQUEST_STAGES[idx + 1] || null;
  return `
    <article class="request-card">
      <div>
        <strong>${escapeHtml(request.publicId || request.id)} - ${escapeHtml(request.customer)}</strong>
        <span>${escapeHtml(request.channel)} / ${escapeHtml(request.type)}</span>
      </div>
      <p>${escapeHtml(request.note)}</p>
      <div class="request-actions">
        <span class="status-chip ${STAGE_CLASS[status] || ""}">${escapeHtml(status)}</span>
        ${next ? `<button class="button secondary compact-button" type="button" data-request="${escapeHtml(request.id)}" data-status="${next}">→ ${next}</button>` : ""}
        ${status !== "مغلق" ? `<button class="button secondary compact-button" type="button" data-request="${escapeHtml(request.id)}" data-status="مغلق">إغلاق</button>` : `<button class="button secondary compact-button" type="button" data-request="${escapeHtml(request.id)}" data-status="جديد">إعادة فتح</button>`}
      </div>
    </article>
  `;
}

function updateAmeenBrowserResults() {
  const latest = latestStockReport();
  const items = reportItems(latest);
  const filtered = ameenFilteredItems(items);
  const results = app.querySelector("[data-ameen-results]");
  const count = app.querySelector("[data-ameen-count]");
  const exportButton = app.querySelector("[data-action='download-filtered-inventory']");

  if (results) {
    results.innerHTML = filtered.length
      ? groupedAccordion("ameen", filtered, { groupOf: (i) => i.groupName, rowOf: inventoryRow, query: state.ameenSearch })
      : '<p class="muted">لا توجد مواد تطابق البحث والفلتر الحالي.</p>';
    bindAccordions(results);
  }

  if (count) {
    count.textContent = `يعرض ${filtered.length} من ${items.length}`;
  }

  if (exportButton) {
    exportButton.disabled = filtered.length === 0;
  }

  app.querySelectorAll("[data-ameen-filter]").forEach((button) => {
    button.classList.toggle("active", button.dataset.ameenFilter === state.ameenFilter);
  });
}

function updateCustomerBalanceResults() {
  const latest = state.customerBalanceReports[0];
  const items = latest ? latestCustomerBalanceItems() : [];
  const filtered = filteredCustomerItems(items);
  const results = app.querySelector("[data-customer-results]");
  const count = app.querySelector("[data-customer-count]");
  const exportButton = app.querySelector("[data-action='download-customer-balances']");

  if (results) {
    results.innerHTML = filtered.length
      ? groupedAccordion("balances", filtered, { groupOf: (i) => customerDebtValue(i) > 0 ? "زبائن مدينون" : (customerDebtValue(i) < 0 ? "زبائن دائنون (لهم)" : "متوازنون"), rowOf: customerBalanceRow, query: state.customerSearch })
      : '<p class="muted">لا توجد زبائن تطابق البحث والفلتر الحالي.</p>';
    bindAccordions(results);
    bindCustomerLimitForms(results);
    bindCustomerDetailButtons(results);
  }

  if (count) {
    count.textContent = `يعرض ${filtered.length} من ${items.length}`;
  }

  if (exportButton) {
    exportButton.disabled = filtered.length === 0;
  }

  app.querySelectorAll("[data-customer-filter]").forEach((button) => {
    button.classList.toggle("active", button.dataset.customerFilter === state.customerFilter);
  });
}

function bindCustomerLimitForms(root = app) {
  root.querySelectorAll("[data-form='customer-limit']").forEach((form) => {
    if (form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      saveCustomerLimit(event.currentTarget);
    });
  });
}

function bindCustomerDetailButtons(root = app) {
  root.querySelectorAll("[data-customer-details]").forEach((button) => {
    if (button.dataset.bound === "true") return;
    button.dataset.bound = "true";
    button.addEventListener("click", () => {
      const key = button.dataset.customerDetails;
      state.selectedCustomerKey = key;
      state.paymentError = null;
      render();
      loadPaymentRecords(key);
      // البطاقة تُرسم أعلى القائمة — ننزل إليها تلقائياً حتى يراها المستخدم
      requestAnimationFrame(() => {
        app.querySelector("[data-customer-detail-panel]")?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    });
  });
}

function bindBulletinClassificationForms(root = app) {
  root.querySelectorAll("[data-form='bulletin-classification']").forEach((form) => {
    if (form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      saveBulletinClassification(event.currentTarget);
    });
  });
}

// أزرار الإظهار/الإخفاء ليست نموذجاً — زر فوري بلا حقول، كأزرار refresh-ameen
// المفردة؛ لا مُرسِل تفويض واحد في الملف، فنطابق نفس نمط الربط لكل صنف.
function bindBulletinVisibilityButtons(root = app) {
  root.querySelectorAll("[data-action='show-bulletin-item'], [data-action='hide-bulletin-item']").forEach((button) => {
    if (button.dataset.bound === "true") return;
    button.dataset.bound = "true";
    button.addEventListener("click", (event) => {
      saveBulletinVisibility(event.currentTarget);
    });
  });
}

function bindPricingForms(root = app) {
  bindBulletinClassificationForms(root);
  bindBulletinVisibilityButtons(root);
  root.querySelectorAll("[data-form='pricing-item']").forEach((form) => {
    if (form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.querySelectorAll("input[name='wholesalePrice'], input[name='retailPrice']").forEach((input) => {
      input.addEventListener("input", () => {
        form.dataset.dirty = "true";
      });
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const forms = [...app.querySelectorAll("[data-form='pricing-item']")];
      const idx = forms.indexOf(event.currentTarget);
      const nextKey = forms[idx + 1]?.dataset.itemKey || "";
      const ok = await savePricingItem(event.currentTarget);
      if (ok && nextKey) {
        const nextForm = [...app.querySelectorAll("[data-form='pricing-item']")].find((f) => f.dataset.itemKey === nextKey);
        const nextInput = nextForm?.querySelector("input[name='salePrice']");
        if (nextInput) {
          const det = nextForm.closest("details.acc-group");
          if (det && !det.open) {
            det.open = true;
            const set = state.openSections.pricing || (state.openSections.pricing = new Set());
            set.add(det.dataset.accKey);
          }
          nextInput.focus();
          nextInput.select?.();
          nextForm.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }
    });
  });
}

// تحديث قائمة نتائج التسعير فقط (دون إعادة رسم الصفحة) حتى لا يضيع التركيز أثناء البحث
function updatePricingResults() {
  const base = generalPricingWorklistItems();
  const items = isOwner() ? applyPricingVisibilityFilter(base, state.pricingVisibilityFilter) : base;
  const results = app.querySelector("[data-pricing-results]");
  if (!results) return;
  results.innerHTML = items.length
    ? groupedAccordion("pricing", items, { groupOf: (i) => i.groupName, rowOf: pricingRow, query: state.pricingSearch })
    : '<p class="muted">لا توجد مواد تطابق البحث الحالي.</p>';
  bindAccordions(results);
  bindPricingForms(results);
}

// أكورديون: تجميع القوائم الطويلة بعناوين مطوية
function groupedAccordion(pageKey, items, opts) {
  const groupOf = opts.groupOf, rowOf = opts.rowOf;
  const hasQuery = Boolean(opts.query && String(opts.query).trim());
  const openSet = state.openSections[pageKey] || (state.openSections[pageKey] = new Set());
  const groups = new Map();
  items.forEach((it) => {
    const g = String(groupOf(it) || "أخرى");
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(it);
  });
  const entries = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], "ar"));
  return entries
    .map(([g, arr]) => {
      const open = hasQuery || openSet.has(g);
      return `<details class="acc-group" data-acc="${escapeHtml(pageKey)}" data-acc-key="${escapeHtml(g)}"${open ? " open" : ""}>
        <summary class="acc-summary"><span class="acc-title">${escapeHtml(g)}</span><span class="acc-count">${arr.length}</span></summary>
        <div class="acc-body">${arr.map(rowOf).join("")}</div>
      </details>`;
    })
    .join("");
}

function bindAccordions(root = app) {
  root.querySelectorAll("details.acc-group").forEach((d) => {
    if (d.dataset.accBound === "true") return;
    d.dataset.accBound = "true";
    d.addEventListener("toggle", () => {
      const pg = d.dataset.acc, key = d.dataset.accKey;
      const set = state.openSections[pg] || (state.openSections[pg] = new Set());
      if (d.open) set.add(key); else set.delete(key);
    });
  });
}

// أزرار مستندات قيود الدفتر (فاتورة/مرتجع/سند قبض/صرف) في بطاقة تفاصيل الزبون. دالة
// مستقلة كي تُربط أيضاً بعد التحديث الجزئي للبطاقة (refreshCustomerDetailPanelData).
// المعامل اسمه `app` عمداً (جذر البحث، يحجب العام): حرّاس check-invoice-ledger-binding
// وcheck-payment-out-not-invoice يستخرجون المعالج الحقيقي بنصّه هذا ويشغّلونه.
function bindMovementDocButtons(app) {
  app.querySelectorAll("[data-action='gen-movement-doc']").forEach((el) => {
    el.addEventListener("click", () => {
      // نقرة ثانية أثناء تجهيز المستند تُتجاهَل: وإلا صدر سندان برقمين مختلفين
      // للدفعة نفسها. الحارس على مستوى الوحدة كي يصمد أمام إعادة رسم الصفحة.
      if (voucherExportBusy) return;
      voucherExportBusy = true;
      setTimeout(() => { voucherExportBusy = false; }, 1500);
      const item = selectedCustomer(latestCustomerBalanceItems());
      if (!item) { showNoticeNow("error", "اختر زبونًا أولاً."); return; }
      const debit = Number(el.dataset.debit || 0);
      const credit = Number(el.dataset.credit || 0);
      const key = customerKey(item);
      const base = {
        name: item.name || "",
        phone: customerProfile(key)?.phone || "",
        date: el.dataset.date || todayIsoDate(),
        notes: el.dataset.notes || "",
        cur: customerCurrency(item)
      };
      // الرصيد المُخزَّن من دفتر الأمين لهذا القيد بالذات — ممرَّر مع الزر، بلا أي مطابقة.
      const storedBal = el.dataset.balance !== undefined && el.dataset.balance !== ""
        ? Number(el.dataset.balance) : null;
      // الرصيد الزمني الحقيقي للمستند (لا يتضخّم بدفعة نفس اليوم). يسقط لرصيد الكشف إن غاب.
      const storedBalChrono = el.dataset.balanceChrono !== undefined && el.dataset.balanceChrono !== ""
        ? Number(el.dataset.balanceChrono) : storedBal;
      const docBal = (storedBalChrono !== null && Number.isFinite(storedBalChrono)) ? storedBalChrono : storedBal;
      // رصيدا المستند بعد/قبل سند القيد كاملاً (يشملان الخصم المرافق). يسقطان إلى الرصيد الزمني.
      const storedDocNew = el.dataset.docNew !== undefined && el.dataset.docNew !== ""
        ? Number(el.dataset.docNew) : docBal;
      const storedDocPrev = el.dataset.docPrev !== undefined && el.dataset.docPrev !== ""
        ? Number(el.dataset.docPrev) : null;
      if (debit > 0 && credit <= 0) {
        // سطر حسم المرتجع ليس فاتورة. payment_out صرف من الصندوق: سند صرف، بلا بحث عن أصناف.
        if (movementReturnLink({ billGuid: el.dataset.billGuid })) {
          showNoticeNow("error", "هذا السطر جزء من قيد مرتجع (حسم المرتجع)، وليس فاتورة بيع — صدّره من قائمة المرتجعات.");
          return;
        }
        if (movementDocTypeFromButton(el.dataset.lineKind, debit, credit) === "payment") {
          exportMovementReceipt(base, item, debit, storedDocNew, "payment");
          return;
        }
        // دفتر الحركات هنا دفتر الأمين المجمّد. فاتورة الإداري لا تُربط بقيد أمين بالتاريخ والمبلغ: أرصدتها
        // من دفتر الإداري وحده (gen-invoice-doc ← edariInvoiceDocFields)، وإلا صدر للفاتورة نفسها مستندان مختلفان.
        if (customerInvoicesFromEdari()) {
          showNoticeNow("error", EDARI_LEDGER_SPLIT_REFUSAL);
          return;
        }
        // الزبون يُمرَّر كعنصر (يحمل customerGuid) لا كاسم — الاسم في تقرير الفواتير
        // مصدره حقل نصّي آخر في الأمين وقد يتخلّف عن اسم الحساب بعد أي تعديل.
        const invs = customerInvoicesFor(item).filter((x) => !x.isReturn);
        // سطر الدفتر الذي ضُغط زرّه، من نفس المصدر الذي رُسمت منه القائمة.
        const ledgerRows = customerFullMovements(item)?.movements || item.recentMovements || [];
        const dOnly = String(el.dataset.date || "").slice(0, 10);
        const sameDoc = (v, raw) => raw === undefined || raw === "" || Number(v) === Number(raw);
        const clicked = ledgerRows.find((m) => Number(m?.debit || 0) > 0 && !(Number(m?.credit || 0) > 0)
          && String(m?.date || "").slice(0, 10) === dOnly && saleAmountsEqual(m.debit, debit)
          && sameDoc(m.docPrev, el.dataset.docPrev) && sameDoc(m.docNew, el.dataset.docNew)) || null;
        // معرّف الفاتورة (قطعي) على كامل التقرير أولاً، ثم تطابق واحد لواحد بنفس اليوم
        // والمبلغ — ولا شيء غير ذلك: لا تاريخ وحده، ولا مبلغ وحده، ولا ترتيب النتائج.
        const bg = normGuid(el.dataset.billGuid);
        const byGuid = bg ? invoiceByGuid(bg) : null;
        const binding = clicked
          ? bindSaleInvoiceLedger({
            movements: ledgerRows,
            invoices: invs,
            invoice: byGuid && !byGuid.invoice.isReturn ? byGuid.invoice : null,
            movement: clicked
          })
          : { reason: "missing-movement" };
        const match = binding.invoice || null;
        if (!match) {
          showNoticeNow("error", saleBindingRefusal(binding.reason, debit, dOnly, item));
          return;
        }
        const total = match.total || debit;
        const opts = { ...base, phone: invoiceCustomerPhone(match), cur: "$", type: "invoice", amount: total, no: match.number ? String(match.number) : docNumber("INV"), lines: match.lines || [] };
        if (storedDocNew !== null && Number.isFinite(storedDocNew)) {
          opts.newBalance = roundPrice(storedDocNew);
          const prev = (storedDocPrev !== null && Number.isFinite(storedDocPrev)) ? storedDocPrev : (storedDocNew - debit);
          opts.prevBalance = roundPrice(prev);
          // الحسم ودفعة الزبون يأتيان من الأمين على رأس الفاتورة (TotalDisc وFirstPay)
          // ويُنسبان أولاً. ما يتبقّى بعدهما لا يُسمّى حسماً أبداً، ولا يُطبع إلا إذا
          // أثبتته أسطر حقيقية في قيد الفاتورة نفسه — وإلا لا مستند.
          const knownDiscount = Math.max(0, roundPrice(Number(match.discount || 0)));
          const knownPayment = Math.max(0, roundPrice(Number(match.payment || 0)));
          if (knownDiscount > 0.009) opts.discount = knownDiscount;
          if (knownPayment > 0.009) opts.payment = knownPayment;
          const residual = roundPrice(
            opts.prevBalance + total - knownDiscount - knownPayment - opts.newBalance
          );
          if (!invoiceEntryProvesResidual(ledgerRows, binding.movement, residual)) {
            showNoticeNow("error", saleBindingRefusal("residual", debit, dOnly, item));
            return;
          }
          if (Math.abs(residual) > 0.009) opts.adjust = residual;
        } else {
          // قيد الحركة بلا أرصدة مخزَّنة (تقرير أقدم من تحديث المزامنة):
          // نفس قاعدة مسار الفواتير — رصيد الحساب مستقلاً وموسوماً متى كان
          // الدفتر يغطّي التاريخ، ولا شيء إطلاقاً متى لم يكن.
          const account = customerBalance(item);
          if (movementsReportCovers(el.dataset.date) && Number.isFinite(account)) {
            opts.accountBalance = roundPrice(account);
            opts.accountBalanceAt = reportSyncedAt(state.customerBalanceReports[0]);
          }
        }
        exportVoucherPdf(opts);
      } else if (credit > 0) {
        // مرتجع المبيعات يُقيَّد دائناً كالدفعة تماماً — يُعرف بربطه القطعي بفاتورة المرتجع
        // (creditMovementKind) لا بالتاريخ والمبلغ، ويُصدَّر بأصنافه وأرصدة قيده هو.
        const kind = creditMovementKind(item, { date: el.dataset.date, credit, billGuid: el.dataset.billGuid, docPrev: el.dataset.docPrev, docNew: el.dataset.docNew }, el.dataset.ledgerLinked === "1");
        if (kind.kind === "return" && isEdariInvoice(kind.invoice)) {
          showNoticeNow("error", EDARI_LEDGER_SPLIT_REFUSAL);
        } else if (kind.kind === "return") {
          const retMatch = kind.invoice;
          const opts = { ...base, phone: invoiceCustomerPhone(retMatch), cur: "$", type: "return", amount: retMatch.total || credit, no: retMatch.number ? String(retMatch.number) : docNumber("RET"), lines: retMatch.lines || [] };
          // أرصدة القيد المخزَّنة وحدها — لا الرصيد الحالي أبداً.
          applyReturnLedger(opts, retMatch, el.dataset.docPrev, el.dataset.docNew);
          exportVoucherPdf(opts);
        } else if (kind.kind !== "receipt") {
          showNoticeNow("error", kind.kind === "invoice-discount"
            ? "هذا السطر حسم على الفاتورة " + (kind.invoice?.number || "") + " وليس سند قبض — صدّر الفاتورة نفسها."
            : kind.kind === "return-pending"
            ? "هذا القيد مرتجع مبيعات، وتفاصيله لم تُزامَن بعد — لا مستند له حتى المزامنة التالية."
            : "لا يمكن الحكم على هذا القيد: يطابق مرتجعاً ولا ربط قطعياً له — لم يُطبع سند قبض ولا مرتجع.");
        } else {
          exportMovementReceipt(base, item, credit, storedDocNew);
        }
      } else {
        showNoticeNow("error", "لا يمكن تصدير هذا القيد.");
      }
    });
  });
}

function render() {
  if (state.showExchangeModal) {
    app.innerHTML = `
      <div class="modal-overlay" onclick="if(event.target === this) { state.showExchangeModal = false; render(); }">
        <div class="modal" style="max-width:420px">
          <h2>🔄 سعر صرف الدولار إلى الليرة السورية</h2>
          <p class="muted" style="margin:8px 0 16px">أدخل سعر الصرف الحالي لتحويل الأسعار وتنزيل النشرة:</p>
          <form id="exchange-form">
            <label style="display:flex;flex-direction:column;gap:4px;font-size:0.82rem;margin-bottom:14px">
              السعر (ليرة سورية مقابل دولار واحد)
              <input type="number" id="exchange-input" step="0.01" min="0" value="${state.syriaExchangeRate || ""}" required style="padding:8px 10px;border:1px solid var(--line);background:var(--surface);color:var(--ink);border-radius:6px;font-family:monospace">
            </label>
            <div style="display:flex;gap:10px;justify-content:flex-end">
              <button class="btn btn-secondary" type="button" onclick="state.showExchangeModal = false; render()">إلغاء</button>
              <button class="btn btn-primary" type="submit">تطبيق ومعاينة</button>
            </div>
          </form>
        </div>
      </div>
    `;
    const form = app.querySelector("#exchange-form");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("exchange-input");
        let rate;
        try {
          rate = await commitSyriaExchangeRate(input.value);
        } catch (error) {
          input.setCustomValidity(safeErrorMessage(error));
          input.reportValidity();
          return;
        }
        if (rate === null) {
          input.setCustomValidity("أدخل سعر صرف صحيحاً أكبر من صفر.");
          input.reportValidity();
          return;
        }
        input.setCustomValidity("");
        state.syriaRateConfirmed = true;
        state.showExchangeModal = false;
        // `openPricePreview` صارت async (تنتظر جهوزية خط النشرة قبل أول قياس).
        // معالج النقرة لا ينتظرها، لكن رفضاً صامتاً يترك المستخدم أمام نافذة
        // أُغلقت بلا معاينة ولا سبب — فنُمسك الفشل ونسمّيه.
        openPricePreview(true).catch(() => {
          setNotice("error", "تعذّر فتح معاينة النشرة. حدّث الصفحة وجرّب مجدداً.");
          render();
        });
      });
    }
    return;
  }

  if (state.pricePreview?.open) {
    const { useSyria } = state.pricePreview;
    const previewTheme = normalizedBulletinPdfTheme(state.pricePreview.theme);
    // البيانات تُبنى هنا لحظة الرسم من مصدر الحقيقة الحالي — لا لقطة محفوظة.
    // نفس الاستدعاء يتكرر حرفياً عند التصدير، فالمعاينة والملف متطابقان بالبناء.
    const built = buildBulletinDataset(useSyria, previewTheme);
    if (!built.ok) {
      // لا نستدعي render() من داخل render(): نعرض الخطأ ومخرجاً واضحاً هنا.
      app.innerHTML = `
        <div class="price-preview-shell">
          <div class="price-preview-panel">
            <div class="price-preview-bar">
              <div class="price-preview-titles">
                <h2>👁 معاينة النشرة</h2>
                <p class="muted">${escapeHtml(built.message)}</p>
              </div>
              <div class="price-preview-actions">
                <button class="button secondary price-preview-close" type="button" data-action="close-price-preview">✕ رجوع</button>
              </div>
            </div>
          </div>
        </div>`;
      app.querySelector("[data-action='close-price-preview']")?.addEventListener("click", closePricePreview);
      return;
    }
    const dataset = built.dataset;
    // خطة واحدة للمعاينة: الرسم وعدد الصفحات من نفس الـlayout — يستحيل اختلافهما.
    const plan = bulletinRenderPlan(dataset);
    const pageCount = plan.pageCount;
    app.innerHTML = `
      <div class="price-preview-shell">
        <div class="price-preview-panel" role="dialog" aria-modal="true" aria-label="معاينة النشرة قبل التصدير">
          <div class="price-preview-bar">
            <div class="price-preview-titles">
              <h2>👁 معاينة النشرة قبل التصدير</h2>
              <p class="muted">${escapeHtml(dataset.items.length)} صنف — ${escapeHtml(pageCount)} صفحة${useSyria ? ` — مفرّق بالليرة — صرف ${escapeHtml(formatExchangeRate(dataset.exchangeRate))}` : " — جملة بالدولار"}</p>
              <p class="muted">${escapeHtml(bulletinSalesNote())}</p>
              ${plan.fallbackFont ? '<p class="price-preview-font-warning" role="alert">⚠️ لم يُحمَّل خط النشرة الرسمي (Cairo) — أغلق المعاينة وحدّث الصفحة قبل التصدير.</p>' : ""}
            </div>
            <div class="price-preview-actions">
              <button class="button secondary price-preview-close" type="button" data-action="close-price-preview" aria-label="إغلاق المعاينة والرجوع">✕ رجوع</button>
              <span class="price-preview-theme-label">لون PDF:</span>
              <button class="button ${previewTheme === "dark" ? "primary" : "secondary"}" type="button" data-action="price-preview-theme" data-theme="dark" aria-pressed="${previewTheme === "dark"}">داكن</button>
              <button class="button ${previewTheme === "light" ? "primary" : "secondary"}" type="button" data-action="price-preview-theme" data-theme="light" aria-pressed="${previewTheme === "light"}">فاتح</button>
              <button class="button success price-preview-export" type="button" data-action="export-price-preview">🖨 حفظ / مشاركة PDF</button>
            </div>
          </div>
          ${bulletinPrintHintMarkup(state.pricePreview.printStatus)}
          <div class="price-preview-scroll">
            ${plan.markup}
          </div>
        </div>
      </div>
    `;
    app.querySelector("[data-action='export-price-preview']")?.addEventListener("click", exportPricePreview);
    app.querySelector("[data-action='retry-price-print']")?.addEventListener("click", exportPricePreview);
    app.querySelector("[data-action='close-price-preview']")?.addEventListener("click", closePricePreview);
    app.querySelectorAll("[data-action='price-preview-theme']").forEach((button) => {
      button.addEventListener("click", () => setPricePreviewTheme(button.dataset.theme));
    });
    return;
  }

  const pages = {
    overview,
    login,
    requests,
    ameen,
    balances: customerBalancesPage,
    pricing,
    remote,
    monitoring,
    payments,
    sales: salesInvoice,
    purchases,
    warehouses,
    inventoryRecon,
    smartInventory: smartInventoryPage,
    dashboard: reportsPage,
    dailySummary: dailySummaryPage,
    staff: staffPage,
    search: searchPage,
    ai: aiAssistant
  };

  app.innerHTML = pages[state.route]();

  if (state.route === "smartInventory" && state.session) {
    window.SmartInventory?.bind(app, state.session, {
      render,
      notice(type, text) { setNotice(type, text); render(); },
      clearNotice() { if (!state.notice) return; state.notice = null; render(); }
    });
  }

  app.querySelectorAll("[data-route]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      setRoute(button.dataset.route);
    });
  });

  // مدخل «فواتير التسعير» في قائمة التنقل: setRoute يغلق اللوحة، فتُفتح بعده.
  app.querySelector("[data-action='spr-nav-open']")?.addEventListener("click", (event) => {
    event.preventDefault();
    setRoute("sales");
    if (state.route === "sales") window.OzkSalesPriceRequests?.openPanel(salesPriceRequestsCtx());
  });

  app.querySelectorAll("[data-task]").forEach((button) => {
    button.addEventListener("click", () => toggleItem(button.dataset.task));
  });

  app.querySelector("[data-action='toggle-theme']")?.addEventListener("click", () => {
    state.darkMode = !state.darkMode;
    applyTheme();
    render();
  });
  app.querySelector("[data-action='retry-startup']")?.addEventListener("click", () => {
    window.location.reload();
  });
  app.querySelector("[data-action='install']")?.addEventListener("click", installApp);
  app.querySelector("[data-action='logout']")?.addEventListener("click", logout);
  app.querySelector("[data-action='enable-notif']")?.addEventListener("click", () => { requestNotifPermission(); });
  app.querySelector("[data-action='snooze-notif']")?.addEventListener("click", snoozeNotifPrompt);
  app.querySelector("[data-action='reenable-push']")?.addEventListener("click", () => { reenableOwnerPush(); });
  app.querySelector("[data-action='export-monthly']")?.addEventListener("click", exportMonthlyReport);

  app.querySelector("[data-form='global-search']")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = e.currentTarget.elements.q.value.trim();
    state.globalSearch = q;
    if (q) setRoute("search");
  });

  app.querySelectorAll("[data-search-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.globalSearch = "";
      setRoute(btn.dataset.route);
    });
  });

  // Purchase invoices handlers (فواتير المشتريات — مزامنة الأمين قيد التطوير)
  app.querySelector("#po-supplier")?.addEventListener("input", (e) => {
    state.poSupplierQuery = e.currentTarget.value;
    state.poSupplierKey = "";
    state.poSupplierGuid = "";
    const box = app.querySelector("[data-po-supplier-suggest]");
    if (box) {
      const html = poSupplierSuggestionsHtml(e.currentTarget.value);
      box.innerHTML = html;
      if (html) positionSalesSuggest(e.currentTarget, box);
    }
  });
  app.querySelector("#po-supplier")?.addEventListener("blur", () => {
    setTimeout(() => {
      const box = app.querySelector("[data-po-supplier-suggest]");
      if (box) box.innerHTML = "";
    }, 180);
  });
  app.querySelector("[data-po-supplier-suggest]")?.parentElement
    ?.addEventListener("mousedown", (e) => {
      const pick = e.target.closest("[data-po-supplier-pick]");
      if (!pick) return;
      e.preventDefault();
      poPickSupplier(pick.dataset.poSupplierPick, pick.dataset.poSupplierGuid, pick.dataset.poSupplierCode);
    });
  // فواتير مشتريات الأمين (قراءة فقط) — منفصل تماماً عن نموذج المسودة أعلاه
  app.querySelector("#po-ameen-supplier")?.addEventListener("input", (e) => {
    state.poAmeenSupplierQuery = e.currentTarget.value;
    const box = app.querySelector("[data-po-ameen-supplier-suggest]");
    if (box) {
      const html = poAmeenSupplierSuggestionsHtml(e.currentTarget.value);
      box.innerHTML = html;
      if (html) positionSalesSuggest(e.currentTarget, box);
    }
  });
  app.querySelector("#po-ameen-supplier")?.addEventListener("blur", () => {
    setTimeout(() => {
      const box = app.querySelector("[data-po-ameen-supplier-suggest]");
      if (box) box.innerHTML = "";
    }, 180);
  });
  app.querySelector("[data-po-ameen-supplier-suggest]")?.parentElement
    ?.addEventListener("mousedown", (e) => {
      const pick = e.target.closest("[data-po-ameen-supplier-pick]");
      if (!pick) return;
      e.preventDefault();
      poAmeenPickSupplier(pick.dataset.poAmeenSupplierPick);
    });
  app.querySelectorAll("[data-po-ameen-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      // القائمة مرتّبة الأحدث أولاً (idx 0 = الأحدث) — «سابقة» = أقدم = فهرس أعلى،
      // «تالية» = أحدث = فهرس أدنى.
      poAmeenNavigate(btn.dataset.poAmeenNav === "prev" ? 1 : -1);
    });
  });
  app.querySelector("#po-ameen-item-query")?.addEventListener("input", (e) => {
    state.poAmeenItemQuery = e.currentTarget.value;
    const body = app.querySelector("[data-po-ameen-items-body]");
    if (body) body.innerHTML = poAmeenItemsRowsHtml(poAmeenCurrentInvoice(), state.poAmeenItemQuery);
  });
  app.querySelector("#po-date")?.addEventListener("change", (e) => {
    state.poDate = e.currentTarget.value;
  });
  app.querySelector("#po-notes")?.addEventListener("input", (e) => {
    state.poNotes = e.currentTarget.value;
  });
  app.querySelectorAll("[data-po-currency]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.poCurrency = btn.dataset.poCurrency;
      state.poPaymentError = "";
      render();
    });
  });
  app.querySelectorAll("[data-po-pay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.poPayMethod = btn.dataset.poPay;
      state.poPaymentError = "";
      render();
    });
  });
  app.querySelector("#po-register-payment")?.addEventListener("change", (e) => {
    state.poRegisterPayment = e.currentTarget.checked;
    state.poPaymentError = "";
    render();
  });
  app.querySelector("#po-payment-amount")?.addEventListener("input", (e) => {
    if (state.poPayMethod === "cash") return; // نقدي: القيمة محسوبة تلقائياً من الإجمالي
    state.poPaymentAmount = e.currentTarget.value;
    state.poPaymentError = "";
  });
  app.querySelector("#po-payment-date")?.addEventListener("change", (e) => {
    state.poPaymentDate = e.currentTarget.value;
  });
  app.querySelector("#po-payment-account")?.addEventListener("input", (e) => {
    state.poPaymentAccount = e.currentTarget.value;
  });
  app.querySelectorAll("[data-po-field]").forEach((input) => {
    input.addEventListener("input", (e) => {
      const i = Number(e.currentTarget.dataset.poIndex);
      const field = e.currentTarget.dataset.poField;
      if (!state.poRows[i]) return;
      if (field === "qty" || field === "price") {
        state.poRows[i][field] = e.currentTarget.value;
        if (field === "price") state.poRows[i].edited = true;
        refreshPoTotals();
      } else if (field === "q") {
        const next = window.poCalc.poNextRowAfterQueryInput(state.poRows[i], e.currentTarget.value);
        Object.assign(state.poRows[i], next);
        const box = app.querySelector(`[data-po-suggest="${i}"]`);
        if (box) {
          const html = poSuggestionsHtml(i, e.currentTarget.value);
          box.innerHTML = html;
          if (html) positionSalesSuggest(e.currentTarget, box);
        }
      }
    });
  });
  app.querySelectorAll("[data-po-field]").forEach((input) => {
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const i = Number(e.currentTarget.dataset.poIndex);
      const field = e.currentTarget.dataset.poField;
      if (field === "q") {
        const first = app.querySelector(`[data-po-suggest="${i}"] [data-po-pick]`);
        if (first) {
          poPickItem(i, first.dataset.poPick);
          return;
        }
        poFocusField(i, "qty");
        return;
      }
      if (field === "qty") {
        poFocusField(i, "price");
        return;
      }
      if (field === "price") poFocusField(i + 1, "q");
    });
  });
  app.querySelectorAll("[data-po-field='q']").forEach((input) => {
    input.addEventListener("blur", (e) => {
      const i = Number(e.currentTarget.dataset.poIndex);
      setTimeout(() => {
        const box = app.querySelector(`[data-po-suggest="${i}"]`);
        if (box) box.innerHTML = "";
      }, 180);
    });
  });
  app.querySelector("#po-body")?.addEventListener("mousedown", (e) => {
    const pick = e.target.closest("[data-po-pick]");
    if (!pick) return;
    e.preventDefault();
    poPickItem(Number(pick.dataset.poRow), pick.dataset.poPick);
  });
  app.querySelectorAll("[data-po-unit]").forEach((btn) => {
    btn.addEventListener("click", () => poToggleUnit(Number(btn.dataset.poUnit)));
  });
  app.querySelectorAll("[data-po-info]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.poInfoKey = state.poInfoKey === btn.dataset.poInfo ? "" : btn.dataset.poInfo;
      render();
    });
  });
  app.querySelectorAll("[data-po-suggest-add]").forEach((btn) => {
    btn.addEventListener("click", () => poAddSuggestedItem(btn.dataset.poSuggestAdd));
  });
  app.querySelectorAll("[data-po-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.poRows.splice(Number(btn.dataset.poRemove), 1);
      if (!state.poRows.length) state.poRows.push({ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false });
      render();
    });
  });
  app.querySelector("[data-action='po-add-row']")?.addEventListener("click", () => {
    state.poRows.push({ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false });
    render();
  });
  app.querySelector("[data-action='po-save']")?.addEventListener("click", savePurchaseInvoice);
  app.querySelector("[data-action='po-reset']")?.addEventListener("click", () => {
    state.poSupplierQuery = "";
    state.poSupplierKey = "";
    state.poSupplierGuid = "";
    state.poDate = "";
    state.poNotes = "";
    state.poCurrency = "USD";
    state.poPayMethod = "credit";
    state.poRegisterPayment = false;
    state.poPaymentAmount = "";
    state.poPaymentDate = "";
    state.poPaymentAccount = "";
    state.poPaymentError = "";
    state.poInfoKey = "";
    state.poRows = [{ q: "", key: "", name: "", num: "", unit: "unit2", qty: "1", price: "", edited: false }];
    render();
  });
  app.querySelectorAll("[data-po-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.poToggle;
      state.poOpenId = state.poOpenId === id ? "" : id;
      render();
    });
  });
  app.querySelectorAll("[data-po-transition]").forEach((btn) => {
    btn.addEventListener("click", () => applyPurchaseInvoiceStatusAction(btn.dataset.poTransition, btn.dataset.poNext));
  });
  app.querySelectorAll("[data-po-correction]").forEach((btn) => {
    btn.addEventListener("click", () => openPurchaseInvoiceCorrection(btn.dataset.poCorrection));
  });
  app.querySelectorAll("[data-po-correction-cancel]").forEach((btn) => {
    btn.addEventListener("click", () => openPurchaseInvoiceCorrection(btn.dataset.poCorrectionCancel));
  });
  app.querySelectorAll("[id^='po-correction-note-']").forEach((input) => {
    input.addEventListener("input", (e) => {
      state.poCorrectionNote = e.currentTarget.value;
    });
  });
  app.querySelectorAll("[data-po-correction-submit]").forEach((btn) => {
    btn.addEventListener("click", () => submitPurchaseInvoiceCorrection(btn.dataset.poCorrectionSubmit));
  });
  app.querySelectorAll("[data-po-delete]").forEach((btn) => {
    btn.addEventListener("click", () => removePurchaseInvoice(btn.dataset.poDelete));
  });
  app.querySelectorAll("[data-po-print]").forEach((btn) => {
    btn.addEventListener("click", () => printPurchaseInvoice(btn.dataset.poPrint));
  });
  app.querySelectorAll("[data-po-copy]").forEach((btn) => {
    btn.addEventListener("click", () => copyPurchaseInvoiceText(btn.dataset.poCopy));
  });

  // ===== المستودعات والمناقلات (قراءة فقط) =====
  app.querySelectorAll("[data-warehouse-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.warehouseSelectedKey = btn.dataset.warehousePick;
      state.warehouseSearch = "";
      render();
    });
  });
  app.querySelector("#warehouse-search")?.addEventListener("input", (event) => {
    state.warehouseSearch = event.currentTarget.value;
    render();
    requestAnimationFrame(() => {
      const input = app.querySelector("#warehouse-search");
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    });
  });
  app.querySelector("#warehouse-show-zero")?.addEventListener("change", (event) => {
    state.warehouseShowZero = event.currentTarget.checked;
    render();
  });
  app.querySelector("[data-action='warehouse-refresh']")?.addEventListener("click", async () => {
    await loadReconWarehouses();
    await loadWarehouseDashboard();
    render();
  });

  // ===== الجرد الشهري (route: inventoryRecon) =====
  app.querySelectorAll("[data-recon-warehouse]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (state.reconWarehouseKey === btn.dataset.reconWarehouse) return;
      state.reconWarehouseKey = btn.dataset.reconWarehouse;
      state.reconWarehouseName = btn.dataset.reconWarehouseName;
      state.reconRows = []; // كمية النظام تعتمد على المستودع المختار — تفريغ السطور المضافة لمستودع آخر
      render();
      await loadReconWarehouseStock(state.reconWarehouseKey);
      render();
    });
  });
  app.querySelector("#recon-date")?.addEventListener("change", (e) => {
    state.reconSessionDate = e.currentTarget.value;
  });
  app.querySelector("#recon-month")?.addEventListener("change", (e) => {
    state.reconSessionMonth = e.currentTarget.value ? `${e.currentTarget.value}-01` : "";
  });
  app.querySelector("#recon-notes")?.addEventListener("input", (e) => {
    state.reconNotes = e.currentTarget.value;
  });
  app.querySelector("#recon-item-query")?.addEventListener("input", (e) => {
    state.reconRowQuery = e.currentTarget.value;
    const box = app.querySelector("[data-recon-suggest]");
    if (box) {
      const html = reconSuggestionsHtml(e.currentTarget.value);
      box.innerHTML = html;
      if (html) positionSalesSuggest(e.currentTarget, box);
    }
  });
  app.querySelector("#recon-item-query")?.addEventListener("blur", () => {
    setTimeout(() => {
      const box = app.querySelector("[data-recon-suggest]");
      if (box) box.innerHTML = "";
    }, 180);
  });
  app.querySelector("[data-recon-suggest]")?.addEventListener("mousedown", (e) => {
    const pick = e.target.closest("[data-recon-pick]");
    if (!pick) return;
    e.preventDefault();
    reconAddItem(pick.dataset.reconPick);
  });
  app.querySelector("#recon-body")?.addEventListener("input", (e) => {
    const field = e.target.dataset.reconField;
    const key = e.target.dataset.reconKey;
    if (!field || !key) return;
    const row = (state.reconRows || []).find((r) => r.itemKey === key);
    if (!row) return;
    row[field] = e.target.value;
    if (field !== "reason") {
      const computedCell = e.target.closest("tr")?.querySelectorAll("td")[4];
      const valueCell = e.target.closest("tr")?.querySelectorAll("td")[5];
      const computed = reconRowComputed(row);
      if (computedCell) {
        const diffLabel = computed.diffType === "increase" ? "زيادة" : computed.diffType === "decrease" ? "نقص" : "—";
        computedCell.textContent = `${diffLabel}${computed.diffType !== "none" ? ` ${Math.abs(computed.diffQty).toFixed(2)}` : ""}`;
      }
      if (valueCell) valueCell.textContent = computed.settlementValue.toFixed(2);
    }
  });
  app.querySelector("#recon-body")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-recon-remove]");
    if (!btn) return;
    reconRemoveRow(btn.dataset.reconRemove);
  });
  app.querySelector("[data-action='recon-save']")?.addEventListener("click", reconSaveDraft);
  app.querySelector("[data-action='recon-reset']")?.addEventListener("click", () => {
    reconResetForm();
    render();
  });
  app.querySelectorAll("[data-action='recon-toggle']").forEach((el) => {
    el.addEventListener("click", () => reconToggleSession(el.dataset.reconId));
  });
  app.querySelectorAll("[data-action='recon-status']").forEach((btn) => {
    btn.addEventListener("click", () => {
      const session = (state.reconSessions || []).find((s) => s.id === btn.dataset.reconId);
      if (session) reconSetStatus(session, btn.dataset.reconNext);
    });
  });
  app.querySelectorAll("[data-action='recon-delete']").forEach((btn) => {
    btn.addEventListener("click", () => {
      const session = (state.reconSessions || []).find((s) => s.id === btn.dataset.reconId);
      if (session) reconDeleteDraft(session);
    });
  });
  app.querySelectorAll("[data-action='recon-pdf']").forEach((btn) => {
    btn.addEventListener("click", () => {
      const session = (state.reconSessions || []).find((s) => s.id === btn.dataset.reconId);
      if (session) saveReconSessionPdf(session);
    });
  });

  // ===== فاتورة مبيعات (route: sales) =====
  app.querySelector("#sales-customer")?.addEventListener("input", (e) => {
    state.salesCustomer = e.currentTarget.value; // بلا render حفاظاً على التركيز
    refreshSalesTotals(); // يحدّث لوحة رصيد الزبون مع كل حرف
  });
  app.querySelector("#sales-discount")?.addEventListener("input", (e) => {
    const normalized = normalizeNumericText(e.currentTarget.value, { allowNegative: false, allowDecimal: true });
    if (normalized !== e.currentTarget.value) e.currentTarget.value = normalized;
    state.salesDiscount = e.currentTarget.value;
    refreshSalesTotals();
  });
  app.querySelector("#sales-paid")?.addEventListener("input", (e) => {
    if (state.salesPayMethod === "cash") return; // النقدي تلقائي = الصافي
    const normalized = normalizeNumericText(e.currentTarget.value, { allowNegative: false, allowDecimal: true });
    if (normalized !== e.currentTarget.value) e.currentTarget.value = normalized;
    state.salesPaid = e.currentTarget.value;
    refreshSalesTotals();
  });
  app.querySelectorAll("[data-sales-field]").forEach((input) => {
    input.addEventListener("input", (e) => {
      const i = Number(e.currentTarget.dataset.salesIndex);
      const field = e.currentTarget.dataset.salesField;
      if (!state.salesRows[i]) return;
      if (field === "qty" || field === "price") {
        const normalized = normalizeNumericText(e.currentTarget.value, { allowNegative: false, allowDecimal: true });
        if (normalized !== e.currentTarget.value) e.currentTarget.value = normalized;
        state.salesRows[i][field] = e.currentTarget.value;
        if (field === "price") state.salesRows[i].edited = true;
        refreshSalesTotals();
      } else if (field === "q") {
        const eng = salesToEnglishDigits(e.currentTarget.value);
        if (eng !== e.currentTarget.value) e.currentTarget.value = eng;
        state.salesRows[i].q = e.currentTarget.value;
        const box = app.querySelector(`[data-sales-suggest="${i}"]`);
        if (box) {
          const html = salesSuggestionsHtml(i, e.currentTarget.value);
          box.innerHTML = html;
          if (html) positionSalesSuggest(e.currentTarget, box);
        }
      }
    });
  });
  // اختصارات كيبورد للعمل بلا ماوس: Enter ينتقل بحث ← كمية ← سعر ← بحث السطر التالي،
  // وفي حقل البحث يعتمد أول اقتراح ظاهر مباشرة بدل النقر عليه.
  app.querySelectorAll("[data-sales-field]").forEach((input) => {
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const i = Number(e.currentTarget.dataset.salesIndex);
      const field = e.currentTarget.dataset.salesField;
      if (field === "q") {
        const first = app.querySelector(`[data-sales-suggest="${i}"] [data-sales-pick]`);
        if (first) {
          salesPickItem(i, first.dataset.salesPick);
          return;
        }
        salesFocusField(i, "qty");
        return;
      }
      if (field === "qty") {
        salesFocusField(i, "price");
        return;
      }
      if (field === "price") salesFocusField(i + 1, "q");
    });
  });
  app.querySelectorAll("[data-sales-field='q']").forEach((input) => {
    input.addEventListener("blur", (e) => {
      const i = Number(e.currentTarget.dataset.salesIndex);
      // تأخير بسيط كي تُسجَّل نقرة الاقتراح قبل إخفاء القائمة.
      setTimeout(() => {
        const box = app.querySelector(`[data-sales-suggest="${i}"]`);
        if (box) box.innerHTML = "";
      }, 180);
    });
  });
  // تفويض حدث للاقتراحات لأنها تُحقن ديناميكياً؛ mousedown+preventDefault يمنع blur المبكر.
  app.querySelector("#sales-body")?.addEventListener("mousedown", (e) => {
    const pick = e.target.closest("[data-sales-pick]");
    if (!pick) return;
    e.preventDefault();
    salesPickItem(Number(pick.dataset.salesRow), pick.dataset.salesPick);
  });
  app.querySelectorAll("[data-sales-unit]").forEach((btn) => {
    btn.addEventListener("click", () => salesToggleUnit(Number(btn.dataset.salesUnit)));
  });
  // بطاقة معلومات الصنف: تُحمَّل التفاصيل عند أول فتح فقط (تقرير كبير).
  app.querySelectorAll("[data-sales-info]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.salesInfoKey = btn.dataset.salesInfo;
      render();
      let changed = false;
      if (!state.itemDetails) { await loadItemDetails(); changed = true; }
      // التكاليف للمدير فقط — loadItemCosts يرجع [] لغيره (وRLS يمنعها أصلاً).
      if (isOwner() && !(state.itemCosts || []).length) { await loadItemCosts(); changed = true; }
      if (changed && state.salesInfoKey) render();
    });
  });
  bindSalesInfoClose(app);
  app.querySelectorAll("[data-sales-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.salesRows.splice(Number(btn.dataset.salesRemove), 1);
      salesEnsureTrailingRow();
      render();
    });
  });
  app.querySelectorAll("[data-sales-mode]").forEach((btn) => {
    btn.addEventListener("click", () => salesSetMode(btn.dataset.salesMode));
  });
  app.querySelectorAll("[data-sales-pay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.salesPayMethod = btn.dataset.salesPay === "credit" ? "credit" : "cash";
      if (state.salesPayMethod === "cash") state.salesPaid = "";
      render();
    });
  });
  app.querySelector("[data-action='sales-save']")?.addEventListener("click", salesSaveInvoice);
  app.querySelector("[data-action='sales-submit-pricing']")?.addEventListener("click", salesSubmitForPricing);
  if (state.route === "sales" && state.session) {
    window.OzkSalesPriceRequests?.bind(app, salesPriceRequestsCtx());
    window.OzkSalesPriceRequests?.ensureLoaded(salesPriceRequestsCtx());
    salesEnsureStockDetails();
  }
  app.querySelector("[data-action='sales-print']")?.addEventListener("click", printSalesInvoice);
  app.querySelector("[data-action='sales-pdf']")?.addEventListener("click", saveSalesInvoicePdf);
  app.querySelector("[data-action='sales-new']")?.addEventListener("click", salesNewInvoice);

  // فتح/إغلاق أرشيف الفواتير. لا يمسّ أسطر الفاتورة الحالية ولا رقمها،
  // فالرجوع يعيد النموذج كما تركته تماماً.
  app.querySelector("[data-action='sales-history-open']")?.addEventListener("click", () => {
    state.salesHistoryOpen = true;
    render();
  });
  app.querySelector("[data-action='sales-history-close']")?.addEventListener("click", () => {
    cancelSalesHistorySearch();
    state.salesHistoryOpen = false;
    render();
  });
  // البحث يعيد الرسم كي يشمل كل الفواتير لا المعروضة منها فقط. الرسم مؤجَّل ربع
  // ثانية ويُعاد بعده التركيز وموضع المؤشر، فلا تنقطع الكتابة ولا يبقى نص بحث
  // ظاهر بلا أثر على القائمة.
  const salesHistorySearch = app.querySelector("#sales-history-q");
  if (salesHistorySearch) {
    salesHistorySearch.addEventListener("input", (event) => {
      state.salesHistoryQuery = event.target.value;
      if (salesHistorySearchTimer) clearTimeout(salesHistorySearchTimer);
      salesHistorySearchTimer = setTimeout(() => {
        salesHistorySearchTimer = null;
        // حارس عند الإطلاق: إعادة الرسم لا تحدث إلا والمستخدم فعلاً داخل أرشيف
        // المبيعات بجلسة قائمة. شرط المسار يغطي التحويلات المباشرة إلى
        // `login` التي لا تمرّ بـsetRoute، وأي تحويل مستقبلي مثلها.
        if (!state.salesHistoryOpen || !state.session || state.route !== "sales") return;
        state.salesHistoryFocus = true;
        render();
      }, 250);
    });
    if (state.salesHistoryFocus) {
      state.salesHistoryFocus = false;
      const caret = salesHistorySearch.value.length;
      salesHistorySearch.focus();
      try {
        salesHistorySearch.setSelectionRange(caret, caret);
      } catch {
        // بعض المتصفحات تمنع تحريك المؤشر برمجياً — التركيز وحده يكفي.
      }
    }
  }

  app.querySelector("[data-action='ai-clear']")?.addEventListener("click", () => {
    state.aiMessages = [];
    render();
  });

  app.querySelectorAll("[data-ai-provider]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.aiProvider = btn.dataset.aiProvider;
      render();
    });
  });

  const aiForm = app.querySelector("[data-form='ai-chat']");
  if (aiForm) {
    const aiTextarea = aiForm.querySelector("textarea");
    aiTextarea?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!state.aiLoading) {
          sendAiMessage(aiTextarea.value);
          aiTextarea.value = "";
        }
      }
    });
    aiForm.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!state.aiLoading && aiTextarea) {
        sendAiMessage(aiTextarea.value);
        aiTextarea.value = "";
      }
    });
  }
  app.querySelector("[data-action='export-ameen']")?.addEventListener("click", exportRequestsForAmeen);
  app.querySelector("[data-action='download-prices']")?.addEventListener("click", downloadFilteredPriceList);
  app.querySelector("[data-action='download-price-template']")?.addEventListener("click", downloadLivePriceTemplate);
  app.querySelector("[data-action='download-daily-pricing']")?.addEventListener("click", downloadDailyPricingWorklist);
  app.querySelectorAll("[data-action='download-customer-price-pdf']").forEach((button) => {
    button.addEventListener("click", () => openFreshPricePreview(false));
  });
  app.querySelectorAll("[data-action='download-customer-price-syria']").forEach((button) => {
    button.addEventListener("click", () => openFreshPricePreview(true));
  });
  app.querySelectorAll("[data-action='select-bulletin-theme']").forEach((button) => {
    button.addEventListener("click", () => {
      storeBulletinPdfTheme(button.dataset.theme);
      render();
    });
  });
  app.querySelector("[data-action='publish-bulletin']")?.addEventListener("click", publishBulletin);
  const publishedExchangeRateInput = app.querySelector("[data-published-exchange-rate]");
  publishedExchangeRateInput?.addEventListener("input", (event) => {
    // كتابة محلية فورية فقط للمعاينة اللحظية — لا حفظ على Supabase قبل blur.
    applySyriaExchangeRateLocally(event.currentTarget.value);
  });
  publishedExchangeRateInput?.addEventListener("change", async (event) => {
    let rate;
    try {
      rate = await commitSyriaExchangeRate(event.currentTarget.value);
    } catch (error) {
      state.bulletinStatus = { type: "error", msg: `❌ تعذر حفظ سعر الصرف: ${safeErrorMessage(error)}` };
      refreshBulletinStatusNotice();
      return;
    }
    if (rate === null) {
      state.bulletinStatus = { type: "error", msg: "أدخل سعر صرف صحيحاً أكبر من صفر." };
      refreshBulletinStatusNotice();
      return;
    }
    scheduleBulletinPublish({ label: `سعر الصرف ${formatExchangeRate(rate)}`, cloudFallback: false });
    // لا نعيد رسم الصفحة هنا: إعادة الرسم أثناء blur كانت تستبدل زر المعاينة
    // أو النشر قبل وصول click إليه، فتضيع النقرة الأولى للمستخدم.
  });
  app.querySelector("[data-action='download-approved-prices']")?.addEventListener("click", downloadApprovedPricesForAccounting);
  app.querySelector("[data-action='download-inventory']")?.addEventListener("click", downloadLatestInventoryReport);
  app.querySelector("[data-action='download-filtered-inventory']")?.addEventListener("click", downloadFilteredInventoryReport);
  app.querySelector("[data-action='download-customer-balances']")?.addEventListener("click", downloadFilteredCustomerBalances);
  app.querySelector("[data-action='refresh-ameen']")?.addEventListener("click", refreshAmeenReports);
  app.querySelector("[data-action='clear-customer-details']")?.addEventListener("click", () => {
    state.selectedCustomerKey = "";
    state.paymentError = null;
    render();
  });

  app.querySelector("[data-action='export-statement']")?.addEventListener("click", exportCustomerStatementPdf);
  app.querySelector("[data-action='toggle-currency']")?.addEventListener("click", () => {
    const item = selectedCustomer(latestCustomerBalanceItems());
    if (!item) { setNotice("error", "اختر زبونًا أولاً."); render(); return; }
    const next = customerCurrency(item) === "$" ? "ل.س" : "$";
    setCustomerCurrencyOverride(item, next);
    setNotice("success", `عملة الزبون الآن: ${next}`);
    render();
  });
  bindMovementDocButtons(app);
  app.querySelectorAll("[data-action='gen-invoice-doc']").forEach((el) => {
    el.addEventListener("click", () => {
      try {
        const cust = el.dataset.customer || "";
        // **المعرّف أولاً وعلى كامل التقرير.** الرقم وحده لا يكفي: سلاسل الترقيم
        // في الأمين تتكرر بين الأنواع، وتقييد البحث بمجموعة الزبون كان يُفشل
        // التصدير كلما اختلف اسم الزبون في تقرير الفواتير عن اسم حسابه.
        const byGuid = invoiceByGuid(el.dataset.invGuid);
        const invs = byGuid ? [] : customerInvoicesFor(cust);
        const inv = (byGuid && byGuid.invoice)
          || invs.find((x) => String(x.number || "") === el.dataset.invNumber && String(x.date || "") === el.dataset.invDate)
          || invs.find((x) => String(x.number || "") === el.dataset.invNumber);
        if (!inv) {
          showNoticeNow("error", `تعذّر إيجاد الفاتورة ${el.dataset.invNumber || ""} في تفاصيل الفواتير. ${customerInvoicesEmptyText(cust)}`);
          return;
        }
        const invoiceTotal = inv.total || 0;
        const edari = isEdariInvoice(inv);
        // حساب الزبون: بالاسم المعروض، فإن كان اسماً قديماً لا حساب له فبإثبات
        // الدفتر لمجموعته. المستند يحمل بعدها **اسم الحساب الحالي** لا النصّ
        // القديم على رأس الفاتورة — الورقة تذهب للزبون، فاسمه فيها يجب أن يكون
        // اسمه اليوم، ورصيدا «قبل/بعد» يجب أن يُقرآ من دفتره هو.
        // فاتورة الإداري: الاسم من مجموعتها في تقرير الإداري (اسم الحساب فيه اليوم)، ولا مطابقة
        // بالاسم مع بطاقات الأمين.
        const custItem = edari ? null : smartNameMatch(latestCustomerBalanceItems(), (it) => it.name, cust);
        // اسم المستند من الحساب متى وُجد، وإلا فنصّ الفاتورة كما سجّله الأمين.
        // لا نستنتج حساباً لاسم لا حساب له — الاستنتاج هنا ينسب فاتورة لزبون بالتخمين.
        const custName = edari ? ((byGuid && byGuid.entry && byGuid.entry.name) || cust) : ((custItem && custItem.name) || cust);
        const opts = {
          type: inv.isReturn ? "return" : "invoice",
          name: custName,
          phone: invoiceCustomerPhone(inv),
          amount: invoiceTotal,
          cur: "$",
          date: inv.date || todayIsoDate(),
          no: inv.number ? String(inv.number) : docNumber(inv.isReturn ? "RET" : "INV"),
          lines: inv.lines || []
        };
        if (edari) {
          // رصيدا «قبل/بعد» من دفتر الإداري مع الفاتورة نفسها؛ لا ربط بدفتر الأمين (edariInvoiceDocFields).
          const doc = edariInvoiceDocFields(inv);
          if (doc.refusal) { showNoticeNow("error", doc.refusal); return; }
          exportVoucherPdf({ ...opts, ...doc.fields, ...(doc.warning ? { ledgerWarning: doc.warning } : {}) });
          return;
        }
        // الرصيد قبل/بعد الفاتورة من قيدها في دفتر الأمين — رصيدا سند القيد (docPrev/docNew)
        // لا رصيد ترتيب-الكشف. الربط بالمعرّف أو بتطابق واحد لواحد بنفس اليوم والمبلغ
        // (bindSaleInvoiceLedger)؛ ربط ملتبس أو فاتورة عُدّلت ولم يلحقها الدفتر ⇒ لا مستند.
        // المرتجع يأخذ أرصدة قيده عبر ربطه القطعي بمعرّف فاتورته (applyReturnLedgerForBill).
        let refusal = "";
        try {
          const ledgerRows = inv.isReturn ? [] : (customerFullMovements(custItem)?.movements || []);
          const binding = inv.isReturn ? null : bindSaleInvoiceLedger({
            movements: ledgerRows,
            invoices: byGuid ? byGuid.entry?.invoices : invs,
            invoice: inv
          });
          if (binding && (binding.reason === "ambiguous" || binding.reason === "amount-mismatch")) {
            refusal = saleBindingRefusal(binding.reason, invoiceTotal, inv.date, custItem || { name: custName });
          }
          const mv = binding?.movement || null;
          const db = mv ? movementDocBalances(mv) : null;
          if (refusal) {
            // لا أرصدة ولا مستند — الرسالة تُعرض بعد الخروج من هذه الكتلة.
          } else if (db && Number.isFinite(db.newBalance) && Number.isFinite(db.prevBalance)) {
            opts.newBalance = roundPrice(db.newBalance);
            opts.prevBalance = roundPrice(db.prevBalance);
            // الحسم ودفعة الزبون يأتيان من الأمين على رأس الفاتورة (TotalDisc و
            // FirstPay) ويُنسبان أولاً. كان هذا المسار يضع الفرق كاملاً في adjust،
            // فتُطبع دفعة الفاتورة 562 «تسوية على الحساب 2000». وما يتبقّى بعدهما
            // لا يُطبع إلا إذا أثبتته أسطر حقيقية في قيد الفاتورة نفسه.
            const knownDiscount = Math.max(0, roundPrice(Number(inv.discount || 0)));
            const knownPayment = Math.max(0, roundPrice(Number(inv.payment || 0)));
            if (knownDiscount > 0.009) opts.discount = knownDiscount;
            if (knownPayment > 0.009) opts.payment = knownPayment;
            const residual = roundPrice(
              opts.prevBalance + invoiceTotal - knownDiscount - knownPayment - opts.newBalance
            );
            if (!invoiceEntryProvesResidual(ledgerRows, mv, residual)) {
              refusal = saleBindingRefusal("residual", invoiceTotal, inv.date, custItem || { name: custName });
            } else if (Math.abs(residual) > 0.009) {
              opts.adjust = residual;
            }
          } else if (inv.isReturn) {
            // أرصدة قيد المرتجع نفسه بربطه القطعي — لا الرصيد الحالي أبداً.
            applyReturnLedgerForBill(opts, inv);
          } else {
            // لا قيد لهذه الفاتورة في الدفتر. تفسيران لا يميّزهما الغياب وحده:
            //   • الدفتر محمَّل ويغطّي تاريخها ⇒ ثبت أنها ليست حركة على ذمة
            //     الزبون. لا رصيد سابق ولا جديد، ويُعرض رصيد الحساب مستقلاً
            //     وموسوماً بذلك. ولا نسمّيها «نقدية»: غياب القيد لا يثبت أسلوب
            //     التسوية (الفاتورة 2046 ثبت أنها على صندوق، بفحص الأمين لا
            //     باستنتاج من الغياب).
            //   • الدفتر غائب أو نافذته لا تصل إليها ⇒ لا نعرف شيئاً، فلا سطر
            //     رصيد إطلاقاً. الصمت هنا أصدق من رقم بلا معنى.
            const account = custItem ? customerBalance(custItem) : null;
            if (movementsReportCovers(inv.date) && Number.isFinite(account)) {
              opts.accountBalance = roundPrice(account);
              opts.accountBalanceAt = reportSyncedAt(state.customerBalanceReports[0]);
            }
          }
        } catch (_balErr) {
          // خطأ في حساب الرصيد لا يمنع تصدير الفاتورة، ولا يبرّر طبع رقم
          // لا نثق به على مستند يُسلَّم للزبون: الفاتورة والمرتجع يخرجان بلا سطر رصيد.
          if (inv.isReturn) {
            delete opts.prevBalance;
            delete opts.newBalance;
            delete opts.discount;
            opts.ledgerWarning = "تعذّر حساب رصيد المرتجع.";
          }
        }
        if (refusal) {
          showNoticeNow("error", refusal);
          return;
        }
        exportVoucherPdf(opts);
      } catch (error) {
        showNoticeNow("error", "تعذّر تصدير الفاتورة: " + (error && error.message ? error.message : String(error)));
      }
    });
  });
  app.querySelector("[data-form='voucher-payment']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const f = event.target;
    const g = (n) => (f.querySelector(`[name='${n}']`)?.value || "").trim();
    const amount = toNumber(g("amount"));
    if (!g("name") || !(amount > 0)) { setNotice("error", "أدخل المستفيد والمبلغ."); render(); return; }
    exportVoucherPdf({
      type: "payment",
      name: g("name"),
      amount: amount,
      cur: g("cur") || "ل.س",
      date: g("date") || todayIsoDate(),
      method: g("method"),
      notes: g("notes"),
      no: docNumber("PV")
    });
  });
  app.querySelector("[data-action='report-receivables']")?.addEventListener("click", exportReceivablesPdf);
  app.querySelector("[data-action='report-inventory']")?.addEventListener("click", exportInventoryReportPdf);
  app.querySelector("[data-action='report-stagnant']")?.addEventListener("click", exportStagnantMaterialsPdf);
  app.querySelector("[data-report-customer]")?.addEventListener("change", (event) => {
    const m = findBalanceCustomerByText(event.target.value);
    if (m) { state.selectedCustomerKey = customerKey(m); render(); }
  });
  app.querySelector("[data-action='report-statement']")?.addEventListener("click", () => {
    const sel = app.querySelector("[data-report-customer]");
    const m = sel ? findBalanceCustomerByText(sel.value) : null;
    if (!m) {
      setNotice("error", "اكتب اسم زبون موجود بالقائمة ثم اضغط تنزيل.");
      render();
      return;
    }
    state.selectedCustomerKey = customerKey(m);
    exportCustomerStatementPdf();
  });
  app.querySelector("[data-daily-date]")?.addEventListener("change", (event) => {
    const chosen = event.target.value || todayIsoDate();
    // قيمة المبيعات لليوم المختار تُقرأ من نفس شهر الرسم، فالرسم ينتقل إلى شهر التاريخ.
    const chart = window.ozkDailySalesChart;
    if (chart && isOwner()) {
      const key = chart.monthKeyOf(chosen);
      if (key && key <= salesChartCurrentMonth()) state.salesChartMonth = key;
    }
    loadDailyMovement(chosen);
    if (chart && isOwner()) loadSalesChartMonth(state.salesChartMonth || salesChartCurrentMonth());
  });
  app.querySelector("[data-action='daily-refresh']")?.addEventListener("click", () => {
    loadDailyMovement(state.dailyMovementDate || todayIsoDate());
  });

  // رسم «حركة المبيعات اليومية»: تنقّل بين الأشهر، وتحديثه مع زر تحديث الملخص.
  const salesChartGo = (key) => { state.salesChartMonth = key; render(); loadSalesChartMonth(key); };
  app.querySelector("[data-action='sales-chart-prev']")?.addEventListener("click", () => {
    salesChartGo(window.ozkDailySalesChart.shiftMonth(state.salesChartMonth || salesChartCurrentMonth(), -1));
  });
  app.querySelector("[data-action='sales-chart-next']")?.addEventListener("click", () => {
    const next = window.ozkDailySalesChart.shiftMonth(state.salesChartMonth || salesChartCurrentMonth(), 1);
    if (next <= salesChartCurrentMonth()) salesChartGo(next);
  });
  app.querySelector("[data-action='sales-chart-today']")?.addEventListener("click", () => salesChartGo(salesChartCurrentMonth()));
  app.querySelector("[data-action='daily-refresh']")?.addEventListener("click", () => {
    if (!isOwner()) return;
    loadSalesChartMonth(state.salesChartMonth || salesChartCurrentMonth(), { force: true });
    loadLiquidity();
  });
  if (state.route === "dailySummary" && state.session && isOwner() && window.ozkDailySalesChart) {
    const host = app.querySelector("[data-dsc-host]");
    const shownKey = state.salesChartMonth || salesChartCurrentMonth();
    const cached = state.salesChartCache[shownKey];
    if (host && cached) {
      window.ozkDailySalesChart.mount(host, window.ozkDailySalesChart.buildMonth(liveSalesRows(cached.rows), shownKey, window.ozkDailySalesChart.damascusToday()));
    }
    loadSalesChartMonth(shownKey);
  }

  // تحميل تقرير الحركة اليومية والسيولة تلقائياً عند فتح الملخص اليومي (للمالك وحده)
  if (state.route === "dailySummary" && state.session && isOwner() && !state.dailyMovementLoading) {
    const want = state.dailyMovementDate || todayIsoDate();
    if (state.dmFetchedFor !== want) loadDailyMovement(want);
  }
  if (state.route === "dailySummary" && state.session && isOwner() && !state.liquidityLoading && !state.liquidityCheckedAt) {
    loadLiquidity();
  }

  app.querySelector("[data-action='print-overdue']")?.addEventListener("click", printOverdueReport);

  app.querySelectorAll("[data-form='record-payment']").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const key = form.dataset.customerKey;
      const name = form.dataset.customerName;
      const amount = formValue(form, "amount");
      const date = formValue(form, "date");
      const notes = formValue(form, "notes");
      state.paymentLoading = true;
      state.paymentError = null;
      render();
      try {
        await dataStore.createPaymentRecord({ customerKey: key, customerName: name, amount, paymentDate: date, notes });
        form.reset();
        form.querySelector("[name='date']").value = new Date().toISOString().slice(0, 10);
        setNotice("success", "تم تسجيل الدفعة بنجاح ✓");
        await loadPaymentRecords(key);
        try {
          const custItem = latestCustomerBalanceItems().find((i) => customerKey(i) === key)
            || { name: name, customerGuid: null, balance: 0 };
          await sendReceiptWhatsapp(custItem, amount, date, notes);
        } catch (waErr) {
          setNotice("error", "تم تسجيل الدفعة، لكن تعذّر تجهيز رسالة الواتساب: " + (waErr.message || ""));
        }
      } catch (error) {
        state.paymentLoading = false;
        state.paymentError = error.message;
        render();
      }
    });
  });

  app.querySelectorAll("[data-form='customer-profile']").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const key = form.dataset.customerKey;
      const name = form.dataset.customerName;
      try {
        await dataStore.upsertCustomerProfile({ customerKey: key, customerName: name, phone: formValue(form, "phone"), address: formValue(form, "address"), notes: formValue(form, "notes") });
        await loadCustomerProfiles();
        setNotice("success", "تم حفظ معلومات الزبون ✓");
        render();
      } catch (error) {
        setNotice("error", error.message);
        render();
      }
    });
  });

  app.querySelector("[data-ameen-search]")?.addEventListener("input", (event) => {
    state.ameenSearch = event.currentTarget.value;
    updateAmeenBrowserResults();
  });

  app.querySelector("[data-ameen-sort]")?.addEventListener("change", (event) => {
    state.ameenSort = event.currentTarget.value;
    updateAmeenBrowserResults();
  });

  bindPriceAuditPanels(app);

  app.querySelector("[data-pricing-search]")?.addEventListener("input", (event) => {
    state.pricingSearch = event.currentTarget.value;
    updatePricingResults();
  });

  app.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.priceMode = btn.dataset.mode === "mufrak" ? "mufrak" : "jumla";
      writeJson("price-mode", state.priceMode);
      render();
    });
  });

  app.querySelectorAll("[data-visibility-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const value = btn.dataset.visibilityFilter;
      state.pricingVisibilityFilter = ["all", "shown", "hidden"].includes(value) ? value : "all";
      writeJson("pricing-visibility-filter", state.pricingVisibilityFilter);
      render();
    });
  });

  app.querySelectorAll("[data-ameen-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.ameenFilter = button.dataset.ameenFilter;
      updateAmeenBrowserResults();
    });
  });

  app.querySelector("[data-customer-search]")?.addEventListener("input", (event) => {
    state.customerSearch = event.currentTarget.value;
    updateCustomerBalanceResults();
  });

  app.querySelector("[data-customer-sort]")?.addEventListener("change", (event) => {
    state.customerSort = event.currentTarget.value;
    updateCustomerBalanceResults();
  });

  app.querySelectorAll("[data-customer-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.customerFilter = button.dataset.customerFilter;
      updateCustomerBalanceResults();
    });
  });

  bindCustomerLimitForms();
  bindCustomerDetailButtons();
  bindPricingForms();
  bindAccordions();

  // واتساب أُلغي — أُزيلت معالجات الإرسال الجماعي (التحويل إلى Google Drive)

  app.querySelector("[data-form='login']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    saveSession(event.currentTarget, event.submitter?.dataset.authAction || "signin");
  });

  app.querySelector("[data-action='forgot-password']")?.addEventListener("click", (event) => {
    requestPasswordReset(event.currentTarget.closest("form"));
  });

  app.querySelector("[data-form='password-recovery']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    saveRecoveredPassword(event.currentTarget);
  });

  app.querySelector("[data-form='password-recovery-code']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    saveRecoveredPasswordCode(event.currentTarget);
  });

  app.querySelector("[data-action='cancel-password-reset']")?.addEventListener("click", () => {
    state.passwordResetMode = false;
    state.passwordResetEmail = "";
    state.notice = null;
    window.history.replaceState({}, "", `${window.location.pathname}?route=login`);
    render();
  });

  app.querySelector("[data-form='request']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    addRequest(event.currentTarget);
  });

  app.querySelector("[data-form='inventory-counter-login']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    saveInventoryCounterSession(event.currentTarget);
  });

  app.querySelector("[data-form='ameen-import']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    importAmeenReport(event.currentTarget);
  });

  app.querySelector("[data-form='live-price-import']")?.addEventListener("submit", (event) => {
    event.preventDefault();
    importLivePriceList(event.currentTarget);
  });

  app.querySelectorAll("[data-request]").forEach((button) => {
    button.addEventListener("click", () => updateRequest(button.dataset.request, button.dataset.status));
  });
}

boot();

setInterval(() => {
  if (isInventoryCounter()) return;
  // لا نقاطع المستخدم أثناء الكتابة في نموذج
  if (isEditingFormField()) return;
  const autoRefreshRoutes = ["ameen", "balances", "pricing", "dashboard", "payments"];
  if (autoRefreshRoutes.includes(state.route) && (!dataStore.isConfigured() || state.session)) {
    Promise.all([loadInventoryReports(), loadCustomerBalanceReports(), loadCustomerCreditLimits(), loadApprovedPriceItems()])
      .then(() => renderAfterPeriodicRefresh())
      .catch(() => {});
  }
}, 60000);

// الملخص اليومي: تحديث صامت كل دقيقة للسيولة ولتقرير اليوم المعروض. تقرير الحركة
// يتجدد على الأمين كل ~5–6 دقائق، فالدقيقة تكفي وتبقى القراءة خفيفة (صف واحد).
setInterval(() => {
  // لا نقاطع المالك أثناء الكتابة في حقل (منتقي التاريخ مثلاً).
  if (document.hidden || state.route !== "dailySummary" || !state.session || !isOwner() || isEditingFormField()) return;
  if (Date.now() - state.liquidityCheckedAt >= LIQUIDITY_REFRESH_MS - 1000) loadLiquidity({ quiet: true });
  if ((state.dailyMovementDate || todayIsoDate()) === todayIsoDate()) loadDailyMovement(todayIsoDate(), { quiet: true });
  if (window.ozkDailySalesChart) loadSalesChartMonth(salesChartCurrentMonth());
}, LIQUIDITY_REFRESH_MS);

// الفواتير الفورية: قراءة خفيفة كل 10 ثوانٍ (صفوف ما بعد لقطة التقرير فقط)، وإعادة
// رسم فقط حين يتغيّر شيء فعلاً، وبلا مقاطعة كتابة في نموذج.
setInterval(() => {
  if (isInventoryCounter() || document.hidden) return;
  if (!dataStore.isConfigured() || !state.session) return;
  if (isEditingFormField()) return;
  // «الفواتير السابقة» تُعرض داخل مسار المبيعات (state.salesHistoryOpen) لا مسار مستقل؛
  // نموذج إدخال الفاتورة نفسه لا يُعاد رسمه هنا (حارس الحقل النشط فوق، وشرط الشاشة).
  const salesHistory = state.route === "sales" && state.salesHistoryOpen;
  if (!salesHistory && !["ameen", "balances", "pricing", "dashboard", "payments"].includes(state.route)) return;
  loadLiveInvoices().then((changed) => { if (changed) renderAfterPeriodicRefresh(); }).catch(() => {});
}, 10000);

setInterval(async () => {
  if (isInventoryCounter()) return;
  if (!state.session && dataStore.isConfigured()) return;
  try {
    const fresh = await dataStore.listRequests();
    const newOnes = fresh.filter((r) => !state.seenRequestIds.has(r.id));
    newOnes.forEach((r) => {
      fireRequestNotif(r.customer);
      state.seenRequestIds.add(r.id);
    });
    if (newOnes.length) {
      state.requests = fresh;
      render();
    }
  } catch {}
}, 30000);
