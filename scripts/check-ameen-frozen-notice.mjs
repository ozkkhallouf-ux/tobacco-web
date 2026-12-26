// ============================================================================
// حارس تنبيه «بيانات الأمين متوقفة» (شرط المالك 2026-12-10):
//   * الإعداد مفعَّل في الإنتاج بتاريخ التجميد، ومنفصل عن لوحة مزوّد المحاسبة.
//   * التنبيه يُرسم في الإطار الرئيسي لكل مستخدم مسجّل، ولا يظهر بلا جلسة.
//   * false أو غياب الإعداد ⇒ لا تنبيه؛ تاريخ غير صالح ⇒ نص بلا تاريخ مخترع.
// يقيّم الدالة النقية وحدها في سياق معزول؛ لا شبكة ولا متصفح.
// ============================================================================
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const APP = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const CONFIG = readFileSync(new URL("../src/config.js", import.meta.url), "utf8");

assert.match(CONFIG, /accountingCutover:\s*\{\s*staleAmeenNotice:\s*true,\s*ameenFrozenSince:\s*"2026-12-10"\s*\}/,
  "config.js: accountingCutover يجب أن يبقى مفعَّلاً بتاريخ التجميد حتى يُحوَّل الموقع للإداري");
assert.match(APP, /\$\{connectionNotice\(\)\}\s*\$\{ameenFrozenDataNotice\(\)\}/,
  "app.js: التنبيه يجب أن يُرسم في الإطار الرئيسي بعد تنبيه الاتصال");

const start = APP.indexOf("function ameenFrozenDataNotice(");
assert.ok(start >= 0, "app.js: ameenFrozenDataNotice غير موجودة");
const end = APP.indexOf("\nfunction ", start + 1);
const source = APP.slice(start, end);
const sandbox = { appConfig: { accountingCutover: undefined }, state: { session: null } };
vm.runInNewContext(`${source}\nthis.fn = ameenFrozenDataNotice;`, sandbox);
const fn = sandbox.fn;
const session = { name: "x" };

assert.equal(fn({ staleAmeenNotice: true, ameenFrozenSince: "2026-12-10" }, null), "", "بلا جلسة لا تنبيه");
assert.equal(fn({ staleAmeenNotice: false, ameenFrozenSince: "2026-12-10" }, session), "", "مطفأ لا تنبيه");
assert.equal(fn(undefined, session), "", "بلا إعداد لا تنبيه");
const on = fn({ staleAmeenNotice: true, ameenFrozenSince: "2026-12-10" }, session);
assert.match(on, /data-ameen-frozen-notice/);
assert.match(on, /notice-panel warning/);
assert.ok(on.includes("بيانات الأمين متوقفة منذ 10/12/2026."), on);
assert.ok(on.includes("لا تشمل حركات الإداري"));
const bad = fn({ staleAmeenNotice: true, ameenFrozenSince: "10/12" }, session);
assert.ok(bad.includes("بيانات الأمين متوقفة.</strong>"), "تاريخ غير صالح ⇒ بلا تاريخ");

console.log("✅ check-ameen-frozen-notice: 9 assertions passed");
