"use strict";
// توجيه الطابعات (طلب المالك 2026-12-10): مستندات A4 الرسمية (الفواتير والسندات) على Canon وحدها، والإيصالات
// الحرارية 80mm على طابعة الكاشير وحدها. الأداة لا تعتمد الطابعة الافتراضية للنظام أصلاً (SumatraPDF -print-to باسم
// صريح)، وهذا الحارس يمنع أن يُضبط اسمها في config.json على طابعة حرارية أو افتراضية (PDF/OneNote/Fax) بالخطأ.
// الأسماء الفعلية على OZK2026 (قراءة 2026-12-10): «Canon G3410 WiFi» و«Canon G3010 series» (IP_192.168.1.62)،
// و«XPRINTER XP-T80Q 80MM» و«Xprinter XP-80» (USB002، غير موصولة)، و«Microsoft Print to PDF» و«Adobe PDF» وOneNote.

const THERMAL = /x\s*printer|xp-?\s*t?80|\b80\s*mm\b|thermal|receipt|pos-?80/i;
const VIRTUAL = /print to pdf|adobe pdf|onenote|\bfax\b|xps document|send to/i;
const A4_FAMILY = /canon/i;

// يرجع null إن كان الاسم صالحاً لمستندات A4، وإلا سبب الرفض بالعربية.
function a4PrinterRefusal(name) {
  const n = String(name || "").trim();
  if (!n) return "لم يُضبط اسم طابعة A4 في إعداد الأداة — لا طباعة على الطابعة الافتراضية.";
  if (THERMAL.test(n)) return `الطابعة «${n}» طابعة إيصالات حرارية 80mm — مستندات A4 لا تُرسل إليها.`;
  if (VIRTUAL.test(n)) return `الطابعة «${n}» طابعة افتراضية — مستندات A4 تُطبع على Canon وحدها.`;
  if (!A4_FAMILY.test(n)) return `الطابعة «${n}» ليست طابعة Canon المخصصة لمستندات A4.`;
  return null;
}

module.exports = { a4PrinterRefusal };
