// ============================================================================
// أرشفة المستندات (Google Drive) — منطق نقي مشترك بين دالة Edge
// `document-archive-notify` وفحوصها على Node. بلا شبكة ولا أسرار ولا Deno.
//
// يتطلب تحميل ./telegram-format.js قبله (يضع globalThis.ozkTelegramFormat).
//
// قواعد ثابتة:
//   * الوجهة الوحيدة لأي إشعار هي محادثة المالك من bot_config — لا يُقرأ أي chat_id
//     من الطلب (validateNotifyFields يرفض الحقل صراحةً).
//   * رابط Drive يُقبل فقط بصيغة رابط العرض الخاص (drive.google.com/file/d/<id>/view)
//     ولا يُقبل أي رابط مشاركة عام أو رابط تنزيل مباشر.
//   * الوصف نص عادي بلا parse_mode، فلا حقن تنسيق.
// ============================================================================

// مبالغ الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19): الدالة المركزية نفسها للموقع والطباعة (نسخة src بايتاً ببايت).
import "./customer-usd-money.js";

// نصوص كل نوع بتذكيره وتأنيثه: «فاتورة جملة جديدة/معدّلة» و«سند قبض جديد/معدّل».
export const DOC_TYPES = Object.freeze({
  wholesale_invoice: {
    label: "فاتورة جملة", numberLabel: "فاتورة رقم", icon: "🧾",
    isNew: "جديدة", isEdited: "معدّلة", newVersion: "فاتورة جديدة", amountLabel: "المبلغ", editedPhrase: "فاتورة معدّلة",
  },
  receipt: {
    label: "سند قبض", numberLabel: "سند قبض رقم", icon: "💵",
    isNew: "جديد", isEdited: "معدّل", newVersion: "سند قبض جديد", amountLabel: "المبلغ المستلم", editedPhrase: "سند معدّل",
  },
  // سند الدفع من الإداري (2026-12-12، الهجرة 42 تقبل النوع في الجدول).
  payment_voucher: {
    label: "سند دفع", numberLabel: "سند دفع رقم", icon: "💸",
    isNew: "جديد", isEdited: "معدّل", newVersion: "سند دفع جديد", amountLabel: "المبلغ المدفوع", editedPhrase: "سند معدّل",
  },
  // فاتورة المشتريات من الإداري (2026-12-19، الهجرة 60 تقبل النوع). الطرف مورد أو زبون، فوسمه «الطرف».
  purchase_invoice: {
    label: "فاتورة مشتريات", numberLabel: "فاتورة مشتريات رقم", icon: "🛒", partyLabel: "الطرف (مورد/زبون)",
    isNew: "جديدة", isEdited: "معدّلة", newVersion: "فاتورة مشتريات جديدة", amountLabel: "قيمة الفاتورة", editedPhrase: "فاتورة مشتريات معدّلة",
  },
  purchase_return: {
    label: "مرتجع مشتريات", numberLabel: "مرتجع مشتريات رقم", icon: "↩️", partyLabel: "الطرف (مورد/زبون)",
    isNew: "جديد", isEdited: "معدّل", newVersion: "مرتجع مشتريات جديد", amountLabel: "قيمة المرتجع", editedPhrase: "مرتجع مشتريات معدّل",
  },
  // مرتجع مبيعات الجملة من الإداري (2026-12-20، الهجرة المقترحة 61 تقبل النوع). المرتجع من زبون.
  sale_return: {
    label: "مرتجع مبيعات", numberLabel: "مرتجع مبيعات رقم", icon: "🔙",
    isNew: "جديد", isEdited: "معدّل", newVersion: "مرتجع مبيعات جديد", amountLabel: "قيمة المرتجع", editedPhrase: "مرتجع مبيعات معدّل",
  },
});

// حد تيليغرام لوصف المرفق 1024 محرفاً؛ هامش للأمان.
export const CAPTION_MAX = 1000;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

const JOB_ID_RE = /^[0-9a-f]{32}$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DRIVE_VIEW_RE = /^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]{10,200}\/view(\?usp=drivesdk)?$/;
const HASH_RE = /^[0-9a-f]{64}$/;
// وقت التعديل (اختياري): لحظة ISO بمنطقة زمنية. يُعرض بتوقيت دمشق (UTC+3 ثابت).
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const FORBIDDEN_FIELDS = ["chat_id", "chatId", "to", "recipient", "phone"];

function fmt() {
  const api = globalThis.ozkTelegramFormat;
  if (!api) throw new Error("telegram-format غير محمَّل");
  return api;
}

// مقارنة بزمن ثابت لسرّ الطلب (لا تُسرّب طول التطابق).
export function timingSafeEqualText(a, b) {
  const x = new TextEncoder().encode(String(a ?? ""));
  const y = new TextEncoder().encode(String(b ?? ""));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0 && x.length > 0;
}

export function isDriveViewLink(value) {
  return DRIVE_VIEW_RE.test(String(value ?? ""));
}

// ملف PDF كامل: يبدأ بـ«%PDF-» وينتهي بعلامة «%%EOF» ضمن آخر 1024 بايت (المعيار
// يسمح بفراغات بعدها). ملف مقطوع أثناء النقل أو الكتابة يفقد العلامة فيُرفض قبل الإرسال.
const PDF_EOF = [0x25, 0x25, 0x45, 0x4f, 0x46];
export function isPdfBytes(bytes) {
  if (!(bytes && bytes.length >= 10
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d)) return false;
  for (let i = bytes.length - PDF_EOF.length; i >= Math.max(5, bytes.length - 1024); i--) {
    if (PDF_EOF.every((b, j) => bytes[i + j] === b)) return true;
  }
  return false;
}

const text = (value) => String(value ?? "").trim();
const optionalNumber = (value) => (value === "" || value === null || value === undefined ? null : Number(value));

// قواعد الحقول بالترتيب: أول قاعدة فاشلة تحدد رمز الخطأ.
const NOTIFY_RULES = [
  ["job_id", (v) => JOB_ID_RE.test(v.job_id)],
  ["doc_type", (v) => Boolean(DOC_TYPES[v.doc_type])],
  ["source_guid", (v) => GUID_RE.test(v.source_guid)],
  ["doc_number", (v) => v.doc_number.length > 0 && v.doc_number.length <= 40],
  ["doc_date", (v) => DATE_RE.test(v.doc_date)],
  ["version", (v) => Number.isInteger(v.version) && v.version >= 1 && v.version <= 1000],
  ["version_hash", (v) => HASH_RE.test(v.version_hash)],
  ["amount", (v) => v.amount === null || Number.isFinite(v.amount)],
  ["drive_link", (v) => isDriveViewLink(v.drive_link)],
  ["drive_file_id", (v) => /^[A-Za-z0-9_-]{10,200}$/.test(v.drive_file_id) && v.drive_link.includes(`/d/${v.drive_file_id}/`)],
  ["customer_guid", (v) => !v.customer_guid || GUID_RE.test(v.customer_guid)],
  ["edited_at", (v) => v.edited_at === null || (INSTANT_RE.test(v.edited_at) && Number.isFinite(Date.parse(v.edited_at)))],
];

// يتحقق من حقول طلب الإشعار ويعيد كائناً نظيفاً، أو { error } برمز ثابت.
export function validateNotifyFields(input) {
  const f = input || {};
  if (FORBIDDEN_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(f, key))) return { error: "recipient_not_allowed" };
  const value = {
    job_id: text(f.job_id),
    doc_type: text(f.doc_type),
    source_guid: text(f.source_guid).toLowerCase(),
    doc_number: text(f.doc_number),
    doc_date: text(f.doc_date),
    customer_guid: text(f.customer_guid).toLowerCase() || null,
    customer_name: fmt().clean(f.customer_name ?? "", 120),
    amount: optionalNumber(f.amount),
    currency: fmt().clean(f.currency ?? "", 8).toUpperCase(),
    version: Number(f.version),
    version_hash: text(f.version_hash),
    drive_link: text(f.drive_link),
    drive_file_id: text(f.drive_file_id),
    edited_at: text(f.edited_at) || null,
  };
  const failed = NOTIFY_RULES.find(([, ok]) => !ok(value));
  return failed ? { error: failed[0] } : { value };
}

// وصف المستند في تيليغرام: كل الحقول المطلوبة في نص عادي ≤ CAPTION_MAX.
// إن تجاوز (لا يحدث بأسماء مقصوصة عند 120 محرفاً، لكنه مضمون) يُرسل وصف مختصر
// مع المستند ثم رسالة ثانية مرتبطة بالتفاصيل كاملة.
function damascusMinute(iso) {
  const d = new Date(Date.parse(iso) + 3 * 3600 * 1000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)}`;
}

// مبلغ الوصف: فاتورة الجملة وسند القبض ومرتجع المبيعات (مستندات زبون) بالدولار بلا كسور — حذف باتجاه الصفر، وما دون الدولار 0.
// سند الدفع (مورد أو مصروف) والليرة كما كانا بمنزلتين.
function captionAmount(v, t) {
  if (v.amount === null || v.amount === undefined) return "—";
  const currency = v.currency || "$";
  const engine = globalThis.ozkCustomerUsdMoney;
  if (engine && (v.doc_type === "wholesale_invoice" || v.doc_type === "receipt" || v.doc_type === "sale_return") && engine.isUsd(currency)) {
    return `${t.LRI}${engine.format(v.amount, "0")}${t.PDI} $`;
  }
  return t.money(v.amount, currency, 2);
}

export function buildNotifyCaption(v) {
  const t = fmt();
  const type = DOC_TYPES[v.doc_type];
  // V1 فاتورة جديدة؛ V2 فما فوق تعديل لفاتورة مؤرشفة، والإصدارات السابقة باقية بجانبه.
  const edited = v.version > 1;
  const tag = (n) => `${t.LRI}V${Number(n)}${t.PDI}`; // version صحيح 1..1000 (NOTIFY_RULES)
  const versionLabel = tag(v.version);
  const versionText = edited
    ? `${versionLabel} — تعديل؛ الإصدار ${tag(v.version - 1)} وما قبله محفوظ بلا تغيير`
    : `${versionLabel} — ${type.newVersion}`;
  const amount = captionAmount(v, t);
  // العنوان بتنسيق اسم الملف على Drive: «اسم الزبون - فاتورة رقم 1151 - 31-10-2026».
  const [y, m, d] = v.doc_date.split("-"); // DATE_RE مُتحقَّق في validateNotifyFields
  const title = `${t.name(v.customer_name, "زبون غير محدد", 80)} - ${type.numberLabel} ${t.name(v.doc_number)} - ${t.LRI}${d}-${m}-${y}${t.PDI}${edited ? ` - ${versionLabel}` : ""}`;
  // التعديل (قرار المالك 2026-12-12، مستندات الإداري): حين يصل وقت التعديل ⇒ «فاتورة معدّلة»/«سند معدّل»
  // مع رقم المستند ووقت التعديل بتوقيت دمشق. بلا edited_at (أرشيف الأمين) يبقى السطر كما كان حرفياً.
  const editedAt = edited && v.edited_at ? damascusMinute(v.edited_at) : "";
  const status = editedAt
    ? `${type.editedPhrase} رقم ${t.name(v.doc_number)} — تاريخ التعديل ${t.LRI}${editedAt}${t.PDI} — أرشفة ناجحة`
    : `${type.label} ${edited ? type.isEdited : type.isNew} — أرشفة ناجحة`;
  const lines = [
    t.line(`${edited ? "✏️" : type.icon} ${title}`),
    t.line(status),
    t.field(type.partyLabel || "الزبون", t.name(v.customer_name, "زبون غير محدد")),
    t.field("رقم المستند", t.name(v.doc_number)),
    t.field("الإصدار", versionText),
    t.field("التاريخ", `${t.LRI}${v.doc_date}${t.PDI}`),
    t.field(type.amountLabel, amount),
    t.field("حالة الأرشفة", "✅ محفوظ في Google Drive (خاص)"),
    t.line("الرابط الخاص (يفتح بحساب المالك فقط):"),
    v.drive_link,
  ];
  const full = lines.join("\n");
  if (full.length <= CAPTION_MAX) return { caption: full, followUp: null };
  const short = [lines[0], lines[1], lines[3], lines[4], lines[7]].join("\n").slice(0, CAPTION_MAX);
  return { caption: short, followUp: full.slice(0, 3900) };
}

// حدّ رسالة تيليغرام (sendMessage) 4096 محرفاً؛ هامش أمان كما CAPTION_MAX لنفس السبب.
export const BATCH_MESSAGE_MAX = 3900;

function renderBatchPage(order, byType, pageIndex, pageCount, total) {
  const t = fmt();
  const countLabel = total === 1 ? "مستند معدَّل" : "مستندات معدَّلة";
  const header = pageCount > 1
    ? t.line(`📋 تحديث جماعي — ${total} ${countLabel} (رسالة ${pageIndex + 1}/${pageCount})`)
    : t.line(`📋 تحديث جماعي — ${total} ${countLabel}`);
  const lines = [header];
  for (const docType of order) {
    const list = byType.get(docType);
    const type = DOC_TYPES[docType];
    const label = type ? type.label : docType;
    const numbers = list.map((it) => t.name(it.doc_number)).join("، ");
    lines.push(t.field(`${label} (${list.length})`, numbers));
  }
  lines.push(t.line("كل تعديل محفوظ بنسخة جديدة على Drive، والإصدار السابق باقٍ بلا تغيير."));
  return lines.join("\n");
}

// رسائل ملخص لتحديث جماعي (عدة مستندات معدَّلة معاً): العدد وأرقام المستندات كاملة بدل
// إشعار مستقل لكل واحد. رسالة واحدة تكفي عملياً دائماً (انظر تعليق burstNotifyThreshold في
// config.js)؛ تُقسَّم إلى أكثر من رسالة متتالية فقط إذا تجاوز النص فعلاً حدّ تيليغرام
// (BATCH_MESSAGE_MAX) — بلا حذف أو تقصير أي رقم فاتورة مهما كان العدد. كل صفحة مستقلة بذاتها
// (ترويسة وتذييل كاملان) كي يُنهي العنصر حجزه بنجاح رسالته هو وحدها، لا الدفعة كلها.
export function buildBatchSummaries(items) {
  const total = items.length;
  let currentOrder = [];
  let currentByType = new Map();
  let currentItems = [];
  const pages = [];

  const flush = () => { if (currentItems.length > 0) pages.push({ order: currentOrder, byType: currentByType, items: currentItems }); };

  for (const it of items) {
    const nextByType = new Map(currentByType);
    const nextOrder = currentOrder.includes(it.doc_type) ? currentOrder : [...currentOrder, it.doc_type];
    nextByType.set(it.doc_type, [...(nextByType.get(it.doc_type) || []), it]);
    // هامش محافظ: نقيس بترويسة «رسالة n/2» دائماً (أطول من ترويسة الصفحة الواحدة) كي لا
    // يتجاوز النص الحدّ الحقيقي بعد معرفة عدد الصفحات النهائي.
    const probe = renderBatchPage(nextOrder, nextByType, 0, 2, total);
    if (probe.length > BATCH_MESSAGE_MAX && currentItems.length > 0) {
      flush();
      currentOrder = [it.doc_type];
      currentByType = new Map([[it.doc_type, [it]]]);
      currentItems = [it];
    } else {
      currentOrder = nextOrder;
      currentByType = nextByType;
      currentItems = [...currentItems, it];
    }
  }
  flush();
  if (pages.length === 0) return [];

  const pageCount = pages.length;
  return pages.map((p, i) => ({ text: renderBatchPage(p.order, p.byType, i, pageCount, total), items: p.items }));
}

// صف document_archive_items الذي تسجّله الدالة بعد الإرسال.
export function itemFromNotify(v, messageId, host) {
  return {
    job_id: v.job_id,
    doc_type: v.doc_type,
    source_guid: v.source_guid,
    doc_number: v.doc_number,
    doc_date: v.doc_date,
    customer_guid: v.customer_guid,
    customer_name: v.customer_name,
    amount: v.amount,
    currency: v.currency,
    version: v.version,
    version_hash: v.version_hash,
    status: "notified",
    drive_file_id: v.drive_file_id,
    drive_web_link: v.drive_link,
    telegram_message_id: messageId,
    host: host || "",
  };
}

// ---- تقارير المالك PDF (2026-12-17): الملخص اليومي بدل طباعته على Canon ----
// تقرير لا مستند: لا Drive ولا document_archive_items. الوجهة محادثة المالك وحدها (كبقية الدالة)، والاسم
// والوصف يبنيهما الخادم. مفتاح الحجز من النوع والتاريخ وحدهما، فتقرير اليوم الواحد لا يُرسل مرتين أبداً
// مهما أعاد الجهاز المحاولة (حجز Migration 26 نفسه، بلا هجرة جديدة).
export const OWNER_REPORTS = Object.freeze({
  daily_summary: { title: "الملخص اليومي", icon: "📊" },
});
const CAPTION_LINE_MAX = 160;
const CAPTION_LINES_MAX = 14;

export function validateOwnerReportFields(input) {
  const f = input || {};
  if (FORBIDDEN_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(f, key))) return { error: "recipient_not_allowed" };
  const reportType = text(f.report_type);
  const reportDate = text(f.report_date);
  if (!OWNER_REPORTS[reportType]) return { error: "report_type" };
  if (!DATE_RE.test(reportDate) || !Number.isFinite(Date.parse(`${reportDate}T00:00:00Z`))) return { error: "report_date" };
  // سطور الوصف نص عادي: كل سطر يُنظَّف وحده (clean يطوي الأسطر)، وعددها وطولها محدودان.
  const lines = String(f.summary ?? "").split(/\r?\n/).map((l) => fmt().clean(l, CAPTION_LINE_MAX)).filter(Boolean).slice(0, CAPTION_LINES_MAX);
  return { value: { report_type: reportType, report_date: reportDate, summary_lines: lines } };
}

export function ownerReportKey(v) {
  return `owner-report|${v.report_type}|${v.report_date}`;
}

export function ownerReportLabel(v) {
  return `${OWNER_REPORTS[v.report_type].title} ${v.report_date}`;
}

// «الملخص اليومي - 2026-12-17.pdf» (طلب المالك).
export function ownerReportFileName(v) {
  return `${OWNER_REPORTS[v.report_type].title} - ${v.report_date}.pdf`;
}

export function buildOwnerReportCaption(v) {
  const r = OWNER_REPORTS[v.report_type];
  const head = `${r.icon} ${r.title} — ${v.report_date}`;
  let caption = [head, ...(v.summary_lines.length ? ["", ...v.summary_lines] : [])].join("\n");
  if (caption.length > CAPTION_MAX) caption = head;
  return caption;
}
