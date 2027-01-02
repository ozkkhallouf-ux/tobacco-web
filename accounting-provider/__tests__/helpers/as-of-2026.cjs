"use strict";
// بيانات هذه الاختبارات كلها من شركة 2026 (معرّفاتها ومستودعاتها وعملتها). السنة النشطة في الإعداد الحقيقي تتبدّل كل سنة،
// فتُقرأ هنا كما كانت و2026 نشطة. اختبار فقط: لا يلمسه كود الإنتاج. العمليات الفرعية ترثه عبر NODE_OPTIONS.
const fs = require("fs");
const path = require("path");
const FILE = path.join(__dirname, "../../config/fiscal-years.json");
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const out = real.call(fs, file, ...rest);
  if (typeof file !== "string" || path.resolve(file) !== FILE) return out;
  const c = JSON.parse(String(out));
  c.active = 2026;
  for (const [year, y] of Object.entries(c.years)) y.status = year === "2026" ? "active" : "founding";
  return JSON.stringify(c);
};
if (!(process.env.NODE_OPTIONS || "").includes(__filename)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --require ${JSON.stringify(__filename)}`.trim();
