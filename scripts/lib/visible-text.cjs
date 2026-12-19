// نص الصفحة المرئي لاختبارات القوالب (تقريب innerText): يحذف كتل style/script ثم كل الوسوم، ويفك &amp;.
// ماسح حرفي بلا تعابير منتظمة على HTML، غير حساس لحالة الأحرف. للاختبارات فقط — ليس منقّياً أمنياً.
"use strict";

const SKIP = ["style", "script"];

function visibleText(html) {
  const src = String(html);
  const lower = src.toLowerCase();
  let out = "";
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) { out += src.slice(i); break; }
    out += src.slice(i, lt);
    const skip = SKIP.find((tag) => lower.startsWith(tag, lt + 1) && !/[a-z0-9-]/.test(lower[lt + 1 + tag.length] || ""));
    if (skip) {
      const close = lower.indexOf(`</${skip}`, lt);
      const end = close === -1 ? -1 : lower.indexOf(">", close);
      i = end === -1 ? src.length : end + 1;
      out += " ";
      continue;
    }
    const gt = src.indexOf(">", lt);
    if (gt === -1) { out += src.slice(lt); break; }
    out += " ";
    i = gt + 1;
  }
  return out.split("&amp;").join("&");
}

module.exports = { visibleText };
