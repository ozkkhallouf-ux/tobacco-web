"use strict";
// سعر الليرة الموثّق في الإداري (File17n) بتاريخ فاتورة المفرق المحفوظة بالدولار حين يغيب السعر من بيانها.
// File17n سجلّ أسعار مؤرَّخ لا قيمة واحدة: Equal = دولار لكل وحدة من العملة، فالسعر = 1 / Equal، والعمود Date
// تاريخ سريان السعر (الصف بلا تاريخ = السعر الأساسي، أقدم من أي مؤرَّخ). السعر المعتمد للفاتورة = صف الليرة الأحدث
// تاريخاً الذي لا يتجاوز تاريخ الفاتورة، **ما لم يكن مؤرَّخاً بيوم الفاتورة نفسه** (يوم تغيّر السعر). لا صف منطبق، أو صفّان بنفس أحدث تاريخ، أو تاريخ غير مفهوم، أو Equal غير
// صالح، أو خارج الحدود ⇒ null (الطباعة تبقى محجوبة، لا تخمين). مرجعه السلوك نفسه في tools/manual-a4-print/lib/edari-source.js
// (edariSypPerUsd)؛ هذه نسخة مستقلة كي لا يعتمد مسار الطباعة التلقائية على أداة A4 اليدوية.

const str = (v) => (v == null ? "" : String(v).trim());
const RATE_DAY = /^\d{4}-\d{2}-\d{2}/;

// rows: صفوف File17n الخام (Curr, Date, Equal). sypCurrCodes: رموز عملة الليرة من mapping.currencyByCurr.
// يرجع { rate, from } أو null.
function fileSypPerUsd(rows, onDate, { sypCurrCodes, min, max }) {
  if (!Array.isArray(rows) || !Array.isArray(sypCurrCodes) || sypCurrCodes.length !== 1) return null;
  if (!(min > 0) || !(max > min)) return null;
  const day = str(onDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const curr = str(sypCurrCodes[0]);
  const dated = [];
  for (const r of rows) {
    if (str(r && r.Curr) !== curr) continue;
    const raw = str(r.Date);
    if (raw && !RATE_DAY.test(raw)) return null; // تاريخ غير مفهوم ⇒ لا تخمين
    const from = raw ? raw.slice(0, 10) : ""; // "" = الأساسي بلا تاريخ
    if (from <= day) dated.push({ from, row: r });
  }
  if (dated.length === 0) return null;
  const latest = dated.reduce((m, x) => (x.from > m ? x.from : m), dated[0].from);
  // يوم تغيّر السعر (صف مؤرَّخ بيوم الفاتورة نفسه): الجدول بلا وقت، فلا يثبت أي السعرين كان ساريًا لحظة حفظ
  // الفاتورة (12/12: فاتورتان على 15,500 ثم الباقي على 15,675) ⇒ لا سعر، تبقى محجوبة بلا تخمين.
  if (latest === day) return null;
  const same = dated.filter((x) => x.from === latest);
  if (same.length !== 1) return null;
  const equal = Number(same[0].row.Equal);
  if (!(equal > 0)) return null;
  const rate = Math.round((1 / equal) * 1000) / 1000;
  return rate >= min && rate <= max ? { rate, from: latest || null } : null;
}

module.exports = { fileSypPerUsd };
