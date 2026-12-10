"use strict";
// المبلغ كتابةً بالحروف لسندات القبض والدفع (طلب المالك 2026-12-10). نقي وبلا وصول.
//
// الصيغة المحاسبية المعتادة: «فقط <العدد> <العملة> لا غير»، واسم العملة ثابت («دولار أمريكي»، «ليرة سورية») كما
// تكتبه برامج المحاسبة، فلا يتغيّر بالعدد. العدد بصيغة المذكر، وتمييز الألوف والملايين والمليارات بقواعده:
// ألف/ألفان/آلاف/ألفاً. الكسر: الدولار بالسنت (منزلتان)، والليرة بالقرش. عدد سالب أو غير محدود أو فوق
// 999 مليار ⇒ خطأ بدل نص خاطئ.

const ONES = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة",
  "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر", "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر"];
const TENS = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"];
const HUNDREDS = ["", "مئة", "مئتان", "ثلاثمئة", "أربعمئة", "خمسمئة", "ستمئة", "سبعمئة", "ثمانمئة", "تسعمئة"];

// 0..999
function below1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts = [];
  if (h) parts.push(HUNDREDS[h]);
  if (r) {
    if (r < 20) parts.push(ONES[r]);
    else {
      const t = Math.floor(r / 10), o = r % 10;
      parts.push(o ? `${ONES[o]} و${TENS[t]}` : TENS[t]);
    }
  }
  return parts.join(" و");
}

// تمييز المقياس حسب عدده: 1 مفرد، 2 مثنى، 3–10 جمع، 11–99 مفرد منصوب، 100+ مفرد (مع باقي المئة حسب آخره).
const SCALES = [
  { value: 1e9, one: "مليار", two: "ملياران", plural: "مليارات", acc: "ملياراً" },
  { value: 1e6, one: "مليون", two: "مليونان", plural: "ملايين", acc: "مليوناً" },
  { value: 1e3, one: "ألف", two: "ألفان", plural: "آلاف", acc: "ألفاً" },
];
function scaleWords(count, s) {
  if (count === 1) return s.one;
  if (count === 2) return s.two;
  const r = count % 100;
  const lead = below1000(count);
  if (r >= 3 && r <= 10) return `${lead} ${s.plural}`;
  if (r >= 11 && r <= 99) return `${lead} ${s.acc}`;
  return `${lead} ${s.one}`;
}

function integerWords(n) {
  if (!Number.isInteger(n) || n < 0 || n > 999_999_999_999) throw new Error("arabic words: integer 0..999,999,999,999 required");
  if (n === 0) return "صفر";
  const parts = [];
  let rest = n;
  for (const s of SCALES) {
    const c = Math.floor(rest / s.value);
    if (c) parts.push(scaleWords(c, s));
    rest %= s.value;
  }
  if (rest) parts.push(below1000(rest));
  return parts.join(" و");
}

const CURRENCIES = Object.freeze({
  USD: { name: "دولار أمريكي", fraction: "سنت", digits: 2 },
  SYP: { name: "ليرة سورية", fraction: "قرش", digits: 2 },
});

// amount: موجب أو صفر. يرجع «فقط ... لا غير».
function amountInWords(amount, currencyIso) {
  const cur = CURRENCIES[String(currencyIso || "").toUpperCase()];
  if (!cur) throw new Error(`arabic words: unsupported currency ${currencyIso}`);
  const x = Number(amount);
  if (!Number.isFinite(x) || x < 0) throw new Error("arabic words: non-negative amount required");
  const scale = 10 ** cur.digits;
  const totalMinor = Math.round(x * scale);
  const whole = Math.floor(totalMinor / scale);
  const frac = totalMinor % scale;
  let text = `${integerWords(whole)} ${cur.name}`;
  if (frac) text = whole ? `${text} و${integerWords(frac)} ${cur.fraction}` : `${integerWords(frac)} ${cur.fraction}`;
  return `فقط ${text} لا غير`;
}

module.exports = { integerWords, amountInWords, CURRENCIES };
