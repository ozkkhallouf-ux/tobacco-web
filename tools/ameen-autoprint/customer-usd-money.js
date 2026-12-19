"use strict";
// محمِّل Node للدالة المركزية src/customer-usd-money.js (مبالغ الزبائن بالدولار بلا كسور، طلب عمر 2026-12-19).
// المصدر ملف متصفح (المستودع "type": "module" فلا يُطلب بـrequire مباشرة)، فيُشغَّل هنا في سياق vm معزول كما يُحمَّل
// src/ozk-font.js في قالب A4، فتستعمل الطباعة وفحص الأرشيف (عبر invoice-html.js) النصّ نفسه الذي يشغّله الموقع بلا
// نسخة ثانية. يجاور القالب لا accounting-provider: مسار الطباعة لا يعتمد على مزوّد الإداري.
// ملف غائب أو تالف ⇒ يرمي: المستهلك يقرّر (القالب يعود إلى صياغته القديمة، والفحوص تفشل).

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = path.resolve(__dirname, "..", "..", "src", "customer-usd-money.js");
let cache = null;

function load() {
  if (cache) return cache;
  const context = vm.createContext({ Intl, Number, Math, String, Object });
  vm.runInContext(fs.readFileSync(SOURCE, "utf8"), context, { filename: SOURCE });
  const api = context.ozkCustomerUsdMoney;
  if (!api || typeof api.format !== "function") throw new Error("customer-usd-money: engine not defined");
  cache = api;
  return cache;
}

module.exports = { load, SOURCE };
