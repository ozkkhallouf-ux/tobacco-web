#!/usr/bin/env node
// ============================================================================
// حارس OZK UI 2.0 — الشريط العلوي للكمبيوتر، القوائم المنسدلة، البحث السريع،
// العلم (Feature Flag)، وعزل واجهة الهاتف. متصفح حقيقي على خادم الموقع نفسه
// (scripts/serve.mjs)، والشبكة الخارجية كلها مقطوعة؛ الجلسة تُزرع في `state`
// كما في check-critical-journeys.mjs. لا بيانات إنتاج ولا أي منفذ اختبار في الكود.
//
//   1. ساكن: الملفات مسجّلة في index.html بمعامل النسخة وفي ASSETS للـSW، لا CDN،
//      لا تخزين إلا مفتاح التفضيل، وكل مظهر الكمبيوتر داخل @media (min-width:1024px).
//   2. لا فقدان وظيفة: مفاتيح الشريط العلوي = مفاتيح القائمة الجانبية بالضبط
//      (مالك، موظف، زائر)، وكل عنصر يفتح صفحته فعلاً عبر الزر الأصلي.
//   3. الصلاحيات: صفحات المالك وزر التبديل لا تظهر للموظف لا في الشريط ولا في البحث.
//   4. القوائم: فتح/إغلاق بالنقر، Escape يعيد التركيز، النقر خارجها يغلقها، الأسهم،
//      وكل قائمة داخل حدود الشاشة على 1024 و1200 و1920.
//   5. Ctrl/Cmd+K (ومنه تخطيط لوحة المفاتيح العربي KeyK): بحث عربي مطبّع ونتائج مصرّح بها فقط.
//   6. العلم: classic يعيد القائمة الجانبية فوراً، والمالك وحده يبدّل؛ enabled:false مفتاح إيقاف.
//   7. الهاتف 390/430/375: لقطة الصفحة بالتصميم الجديد مطابقة للقديم بكسلاً ببكسل (درجة لون واحدة من 255
//      سماح لرسم المتصفح: تختلف بها أحياناً جلستان متماثلتان)، ولا
//      شريط ولا اختصار، ولا أي عنصر أُضيف إلى DOM الصفحة.
//   8. لا تمرير أفقي ولا تداخل للشريط على 1024–1920، بالوضعين الليلي والنهاري، بلا أخطاء JS.
// ============================================================================
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${String(error && error.message).split("\n").slice(0, 6).join("\n     ")}`); }
}

// ------------------------------------------------------------------ 1) ساكن
const indexHtml = read("index.html");
const sw = read("public/service-worker.js");
const ui2Js = read("src/ozk-ui2.js");
const iconsJs = read("src/ozk-ui2-icons.js");
const ui2Css = read("src/ozk-ui2.css");
await test("ساكن: تسجيل الأصول، لا CDN، لا تخزين إضافي، الترخيص موجود", async () => {
  for (const f of ["src/ozk-ui2.js", "src/ozk-ui2-icons.js", "src/ozk-ui2.css"]) {
    assert.ok(indexHtml.includes(`${f}?v=tobacco-`), `${f} بلا معامل نسخة في index.html`);
    assert.ok(sw.includes(`"${f}"`), `${f} غير مُدرج في ASSETS`);
  }
  assert.ok(indexHtml.indexOf("src/ozk-ui2-icons.js") < indexHtml.indexOf("src/ozk-ui2.js"), "الأيقونات تُحمَّل قبل الوحدة");
  const code = (ui2Js + iconsJs).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!/https?:\/\//.test(code.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")), "رابط خارجي في الكود");
  assert.ok(!/@import|url\(\s*["']?https?:/.test(ui2Css), "استيراد خارجي في CSS");
  assert.ok(!/sessionStorage|indexedDB|document\.cookie/.test(ui2Js), "تخزين غير مسموح");
  const storageKeys = [...ui2Js.matchAll(/localStorage\.(?:getItem|setItem)\(([^,)]+)/g)].map((m) => m[1].trim());
  assert.ok(storageKeys.length && storageKeys.every((k) => k === "PREF_KEY"), `مفاتيح تخزين غير متوقعة: ${storageKeys}`);
  assert.ok(!/fetch\(|XMLHttpRequest|tobaccoData|supabase/i.test(ui2Js.replace(/\/\*[\s\S]*?\*\//g, "")), "الوحدة لا تقرأ أي بيانات");
  assert.ok(read("public/vendor/tabler-icons-LICENSE.txt").includes("MIT License"), "ترخيص Tabler Icons مفقود");
});
await test("ساكن: كل مظهر html.ozk-ui2 داخل @media (min-width: 1024px)", async () => {
  // يُحذف محتوى كتلة @media (min-width: 1024px) (بموازنة الأقواس) ثم لا يبقى أي محدِّد للتصميم الجديد.
  const start = ui2Css.indexOf("@media (min-width: 1024px) {");
  assert.ok(start >= 0, "كتلة الكمبيوتر غير موجودة");
  let depth = 0; let end = -1;
  for (let i = ui2Css.indexOf("{", start); i < ui2Css.length; i += 1) {
    if (ui2Css[i] === "{") depth += 1;
    else if (ui2Css[i] === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  const outside = (ui2Css.slice(0, start) + ui2Css.slice(end + 1)).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/html\.ozk-ui2/.test(outside), "قاعدة html.ozk-ui2 خارج كتلة الكمبيوتر");
  // خارج الكتلة: إخفاء فقط (display:none) أو قواعد الطباعة/الإخفاء تحت 1024.
  const decls = [...outside.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1].trim()).filter(Boolean);
  for (const d of decls) assert.ok(/^display:\s*none(\s*!important)?;?$/.test(d), `قاعدة خارج كتلة الكمبيوتر ليست إخفاءً: ${d}`);
});

// ------------------------------------------------------------------ تشغيل الموقع
process.env.HOST = "127.0.0.1";
process.env.PORT = "0";
const { server } = await import("./serve.mjs");
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const BASE = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

const SESSIONS = {
  owner: { id: "ui2-owner", name: "حساب اختبار", role: "المالك", email: "owner@example.invalid", accessRole: "owner" },
  staff: { id: "ui2-staff", name: "موظف اختبار", role: "موظف", email: "staff@example.invalid", accessRole: "staff" },
  anon: null
};
const OWNER_ONLY = ["decision", "command", "customerIntel", "dailySummary", "control", "salesAnalytics", "smartInventory"];

async function open({ width = 1440, height = 900, who = "owner", pref = "", dark = true, mobile = false, configPatch = null } = {}) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block",
    userAgent: mobile ? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" : undefined
  });
  await context.addInitScript(([p, patch]) => {
    try { if (p) localStorage.setItem("ozk-ui2-pref", p); } catch { /* لا شيء */ }
    if (patch) {
      let cfg;
      Object.defineProperty(window, "appConfig", { configurable: true, get: () => cfg, set: (v) => { cfg = v; Object.assign(cfg.ui2 = cfg.ui2 || {}, patch); } });
    }
  }, [pref, configPatch]);
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date("2026-12-20T10:00:00Z"));
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e && e.message)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_|Content Security Policy/i.test(m.text())) errors.push(m.text()); });
  await page.route("**", (r) => {
    const url = r.request().url();
    if (url.startsWith(BASE)) return r.continue();
    // كما في check-critical-journeys.mjs: نافذة الأصناف المخفية العامة تُجاب بلا أصناف، وبقية الشبكة مقطوعة.
    if (url.includes("bulletin_hidden_items_feed")) return r.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    return r.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 250; i += 1) {
    const ready = await page.evaluate(() => { try { return (0, eval)("state").loading === false; } catch { return false; } });
    if (ready) break;
    await page.waitForTimeout(120);
  }
  await page.evaluate(([s, d]) => {
    const st = (0, eval)("state");
    st.darkMode = d; (0, eval)("applyTheme")();
    if (s) { st.session = s; window.__ozkSession = s; }
    (0, eval)("render")();
  }, [SESSIONS[who], dark]);
  await page.waitForTimeout(80);
  return { context, page, errors };
}
const sidebarKeys = (page) => page.evaluate(() => [...document.querySelectorAll("#app .sidebar nav [data-route], #app .sidebar nav [data-action]")]
  .map((n) => n.dataset.route || `action:${n.dataset.action}`).filter((v, i, a) => a.indexOf(v) === i).sort());
const topnavKeys = (page) => page.evaluate(() => [...document.querySelectorAll("#ozk-topnav [data-ozk-item]")]
  .map((n) => n.dataset.ozkItem).filter((v, i, a) => a.indexOf(v) === i).sort());
const route = (page) => page.evaluate(() => (0, eval)("state").route);
const visible = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const cs = getComputedStyle(el); return cs.display !== "none" && cs.visibility !== "hidden" && el.getBoundingClientRect().height > 0; }, sel);

// ------------------------------------------------------------------ 2+3) الإسقاط والصلاحيات
for (const who of ["owner", "staff", "anon"]) {
  await test(`${who}: الشريط العلوي = القائمة الجانبية بالضبط، وكل عنصر يفتح صفحته`, async () => {
    const { context, page, errors } = await open({ who });
    try {
      assert.ok(await visible(page, "#ozk-topnav"), "الشريط العلوي غير ظاهر على 1440");
      assert.ok(!(await visible(page, "#app .sidebar")), "القائمة الجانبية ما زالت ظاهرة");
      const side = await sidebarKeys(page);
      const top = await topnavKeys(page);
      assert.deepEqual(top, side, "عناصر الشريط لا تطابق القائمة الجانبية");
      if (who !== "owner") for (const r of OWNER_ONLY) assert.ok(!top.includes(r), `${r} ظاهر لغير المالك`);
      if (who === "owner") for (const r of OWNER_ONLY) assert.ok(top.includes(r), `${r} مفقود عند المالك`);
      assert.equal(await page.locator("[data-ozk-tn='classic']").count(), who === "owner" ? 1 : 0, "زر التبديل للمالك وحده");
      for (const key of top.filter((k) => !k.startsWith("action:"))) {
        // كل عنصر يبقى في الشريط على كل صفحة (حتى الصفحات التي ترسم قائمتها الجانبية ناقصة).
        const present = await page.evaluate((k) => { const b = document.querySelector(`#ozk-topnav [data-ozk-item="${k}"]`); if (!b) return false; b.click(); return true; }, key);
        assert.ok(present, `${key} اختفى من الشريط على صفحة ${await route(page)}`);
        await page.waitForTimeout(60);
        assert.equal(await route(page), key, `الضغط على ${key} لم يفتح صفحته`);
        const activeTop = await page.evaluate(() => [...document.querySelectorAll("#ozk-topnav .ozk-tn-link.is-active")].length);
        assert.equal(activeTop, 1, `${key}: يجب أن يُميَّز قسم واحد فقط`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${key}: تمرير أفقي`);
      }
      assert.deepEqual(errors, [], "أخطاء JavaScript");
    } finally { await context.close(); }
  });
}

// ------------------------------------------------------------------ 4) القوائم المنسدلة
await test("القوائم: نقر، Escape، نقر خارجي، أسهم، وضمن حدود الشاشة (1024 و1200 و1920)", async () => {
  for (const width of [1024, 1200, 1920]) {
    const { context, page, errors } = await open({ width, height: 800 });
    try {
      const sections = await page.$$eval("#ozk-topnav [data-ozk-section]", (n) => n.map((x) => x.dataset.ozkSection));
      assert.ok(sections.length >= 5, "أقسام قليلة جداً للمالك");
      for (const id of sections) {
        await page.click(`#ozk-topnav [data-ozk-section="${id}"]`);
        await page.waitForTimeout(220);
        const box = await page.evaluate((s) => { const m = document.getElementById(`ozk-tn-menu-${s}`); if (!m || m.hidden) return null; const r = m.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, vw: document.documentElement.clientWidth, vh: innerHeight, bar: document.getElementById("ozk-topnav").getBoundingClientRect().bottom }; }, id);
        assert.ok(box, `${width}: القائمة ${id} لم تُفتح`);
        assert.ok(box.l >= 0 && box.r <= box.vw && box.b <= box.vh, `${width}: القائمة ${id} خارج الشاشة ${JSON.stringify(box)}`);
        assert.ok(box.t >= box.bar, `${width}: القائمة ${id} تتداخل مع الشريط`);
        assert.equal(await page.getAttribute(`#ozk-topnav [data-ozk-section="${id}"]`, "aria-expanded"), "true");
      }
      // نقر خارجي يغلق
      await page.mouse.click(width / 2, 600);
      await page.waitForTimeout(80);
      assert.equal(await page.locator("#ozk-topnav .ozk-tn-menu:not([hidden])").count(), 0, "النقر الخارجي لم يغلق");
      // لوحة المفاتيح: Enter يفتح ويركّز أول عنصر، السهم ينتقل، Escape يغلق ويعيد التركيز.
      const first = sections[0];
      await page.focus(`#ozk-topnav [data-ozk-section="${first}"]`);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(80);
      const f1 = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("role"));
      assert.equal(f1, "menuitem", "Enter لم ينقل التركيز إلى القائمة");
      const k1 = await page.evaluate(() => document.activeElement.dataset.ozkItem);
      await page.keyboard.press("ArrowDown");
      const k2 = await page.evaluate(() => document.activeElement.dataset.ozkItem);
      assert.notEqual(k1, k2, "السهم لم ينقل التركيز");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(60);
      assert.equal(await page.locator("#ozk-topnav .ozk-tn-menu:not([hidden])").count(), 0, "Escape لم يغلق");
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.dataset.ozkSection), first, "Escape لم يُعد التركيز للقسم");
      // عنصر داخل قائمة يفتح صفحته ويغلقها
      await page.keyboard.press("Enter");
      await page.waitForTimeout(60);
      const target = await page.evaluate(() => document.activeElement.dataset.ozkItem);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(80);
      assert.equal(await route(page), target, "Enter على عنصر القائمة لم يفتح الصفحة");
      // ثبات الشريط أثناء التمرير
      await page.evaluate(() => { (0, eval)("setRoute")("overview"); });
      await page.evaluate(() => window.scrollTo(0, 400));
      const top = await page.evaluate(() => document.getElementById("ozk-topnav").getBoundingClientRect().top);
      assert.ok(Math.abs(top) < 1, `الشريط ليس ثابتاً أثناء التمرير (top=${top})`);
      assert.deepEqual(errors, [], "أخطاء JavaScript");
    } finally { await context.close(); }
  }
});

// ------------------------------------------------------------------ 5) البحث السريع
await test("Ctrl/Cmd+K: يفتح، بحث عربي مطبّع، Enter ينقل، Escape يغلق؛ الموظف لا يرى صفحات المالك", async () => {
  const { context, page, errors } = await open({ who: "owner" });
  try {
    await page.keyboard.press("Control+KeyK");
    await page.waitForTimeout(80);
    assert.ok(await visible(page, ".ozk-pal"), "Ctrl+K لم يفتح اللوحة");
    await page.keyboard.type("ارصده");
    const first = await page.evaluate(() => document.querySelector(".ozk-pal-opt.is-selected strong")?.textContent);
    assert.ok(/أرصدة/.test(first || ""), `البحث المطبّع لم يجد الأرصدة: ${first}`);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(80);
    assert.equal(await route(page), "balances");
    assert.equal(await page.locator(".ozk-pal").count(), 0, "اللوحة لم تُغلق بعد التنقل");
    await page.keyboard.press("Meta+KeyK");
    await page.waitForTimeout(60);
    assert.ok(await visible(page, ".ozk-pal"), "Cmd+K لم يفتح اللوحة");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(60);
    assert.equal(await page.locator(".ozk-pal").count(), 0, "Escape لم يغلق اللوحة");
    // تخطيط عربي: المفتاح نفسه يعطي «ن» لكن code = KeyK.
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "ن", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true })));
    await page.waitForTimeout(60);
    assert.ok(await visible(page, ".ozk-pal"), "Ctrl+K بتخطيط عربي لم يفتح اللوحة");
    await page.keyboard.type("بحث تجريبي");
    const dataOpt = await page.evaluate(() => [...document.querySelectorAll(".ozk-pal-opt strong")].some((n) => n.textContent.includes("بحث في البيانات")));
    assert.ok(dataOpt, "خيار البحث في البيانات (النموذج الحالي) غير ظاهر");
    await page.keyboard.press("Escape");
    assert.deepEqual(errors, [], "أخطاء JavaScript");
  } finally { await context.close(); }
  const staff = await open({ who: "staff" });
  try {
    await staff.page.keyboard.press("Control+KeyK");
    await staff.page.waitForTimeout(80);
    const labels = await staff.page.$$eval(".ozk-pal-opt strong", (n) => n.map((x) => x.textContent));
    for (const banned of ["مركز الرقابة", "مركز القيادة", "قرار اليوم", "ذكاء الزبائن", "الملخص اليومي", "تحليل المبيعات", "الواجهة الكلاسيكية"]) {
      assert.ok(!labels.some((l) => l.includes(banned)), `«${banned}» ظاهر للموظف في البحث`);
    }
    assert.deepEqual(staff.errors, [], "أخطاء JavaScript (موظف)");
  } finally { await staff.context.close(); }
});

// ------------------------------------------------------------------ 6) العلم والرجوع
await test("العلم: classic يعيد القائمة الجانبية؛ المالك يبدّل فوراً؛ الموظف لا يبدّل؛ enabled:false يوقف الكل", async () => {
  const a = await open({ who: "owner" });
  try {
    await a.page.click("[data-ozk-tn='classic']");
    await a.page.waitForTimeout(80);
    assert.ok(!(await visible(a.page, "#ozk-topnav")), "الشريط باقٍ بعد الرجوع للكلاسيكي");
    assert.ok(await visible(a.page, "#app .sidebar"), "القائمة الجانبية لم تعد");
    assert.equal(await a.page.evaluate(() => localStorage.getItem("ozk-ui2-pref")), "classic");
    assert.ok(await visible(a.page, "[data-ozk-tn='ui2-on']"), "زر العودة إلى 2.0 غير ظاهر للمالك");
    await a.page.click("[data-ozk-tn='ui2-on']");
    await a.page.waitForTimeout(80);
    assert.ok(await visible(a.page, "#ozk-topnav"), "زر 2.0 لم يُعد الشريط");
  } finally { await a.context.close(); }
  const s = await open({ who: "staff", pref: "classic" });
  try {
    assert.ok(!(await visible(s.page, "#ozk-topnav")), "تفضيل الجهاز classic لم يُحترم");
    assert.equal(await s.page.locator("[data-ozk-tn='ui2-on']").count(), 0, "زر التبديل ظاهر للموظف");
    await s.page.evaluate(() => window.OzkUi2.enable());
    await s.page.waitForTimeout(60);
    assert.ok(!(await visible(s.page, "#ozk-topnav")), "الموظف استطاع التبديل");
  } finally { await s.context.close(); }
  const k = await open({ who: "owner", pref: "2", configPatch: { enabled: false } });
  try {
    assert.ok(!(await visible(k.page, "#ozk-topnav")), "مفتاح الإيقاف enabled:false لم يعمل");
    assert.ok(await visible(k.page, "#app .sidebar"), "القائمة الجانبية غائبة مع مفتاح الإيقاف");
  } finally { await k.context.close(); }
});

// ------------------------------------------------------------------ 7) الهاتف: لا أي تغيير
const MOBILE_ROUTES = ["overview", "dashboard", "balances", "pricing", "sales", "warehouses", "control"];
// أكبر فرق في أي قناة لون بين لقطتين؛ اختلاف المقاس ⇒ 255.
async function maxPixelDiff(page, a, b) {
  return page.evaluate(async (list) => {
    const [x, y] = await Promise.all(list.map(async (base64) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type: "image/png" }));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    }));
    if (x.width !== y.width || x.height !== y.height) return 255;
    let max = 0;
    for (let i = 0; i < x.data.length; i += 1) max = Math.max(max, Math.abs(x.data[i] - y.data[i]));
    return max;
  }, [a.toString("base64"), b.toString("base64")]);
}
for (const [width, height] of [[390, 844], [430, 932], [375, 667], [932, 430]]) {
  await test(`الهاتف ${width}×${height}: مطابقة للتصميم القديم بكسلاً ببكسل، بلا شريط ولا اختصار ولا إضافات`, async () => {
    const shots = {};
    for (const pref of ["2", "classic"]) {
      const { context, page, errors } = await open({ width, height, pref, mobile: true });
      try {
        shots[pref] = [];
        for (const r of MOBILE_ROUTES) {
          await page.evaluate((x) => { (0, eval)("setRoute")(x); window.scrollTo(0, 0); }, r);
          await page.waitForTimeout(120);
          shots[pref].push(await page.screenshot({ fullPage: true }));
        }
        if (pref === "2") {
          assert.equal(await page.locator("#ozk-topnav").count(), 0, "الشريط أُنشئ على الهاتف");
          assert.equal(await page.locator("#app .ozk-ui2-crumb, #app .ozk-ui2-sections, #app [data-ozk-tn]").count(), 0, "عناصر 2.0 أُضيفت للصفحة على الهاتف");
          await page.keyboard.press("Control+KeyK");
          assert.equal(await page.locator(".ozk-pal").count(), 0, "Ctrl+K فتح اللوحة على الهاتف");
          assert.ok(await visible(page, "#app .sidebar"), "القائمة الجانبية غير ظاهرة على الهاتف");
        }
        assert.deepEqual(errors, [], "أخطاء JavaScript");
      } finally { await context.close(); }
    }
    const differing = MOBILE_ROUTES.map((r, i) => [r, shots["2"][i], shots.classic[i]]).filter(([, a, b]) => !a.equals(b));
    if (!differing.length) return;
    const blank = await browser.newPage();
    try {
      for (const [r, a, b] of differing) {
        const diff = await maxPixelDiff(blank, a, b);
        assert.ok(diff <= 1, `${r}: لقطة الهاتف تغيّرت بالتصميم الجديد (أكبر فرق لون ${diff}/255)`);
      }
    } finally { await blank.close(); }
  });
}

// ------------------------------------------------------------------ 8) أحجام الكمبيوتر والوضعان
await test("الكمبيوتر 1024–1920 بالوضعين: لا تمرير أفقي، لا تداخل في الشريط، الشريط مرئي", async () => {
  for (const [width, height] of [[1920, 1080], [1440, 900], [1366, 768], [1280, 800], [1200, 800], [1100, 800], [1024, 768]]) {
    for (const dark of [true, false]) {
      const { context, page, errors } = await open({ width, height, dark });
      try {
        assert.ok(await visible(page, "#ozk-topnav"), `${width}: الشريط غير ظاهر`);
        const geo = await page.evaluate(() => {
          const list = document.querySelector("#ozk-topnav .ozk-tn-sections");
          const tools = document.querySelector("#ozk-topnav .ozk-tn-tools").getBoundingClientRect();
          const brand = document.querySelector("#ozk-topnav .ozk-tn-brand").getBoundingClientRect();
          const links = [...document.querySelectorAll("#ozk-topnav .ozk-tn-link")].map((n) => n.getBoundingClientRect());
          const overlap = links.some((r) => r.left < tools.right - 1 || r.right > brand.left + 1);
          const rows = new Set(links.map((r) => Math.round(r.top))).size;
          return { fits: list.scrollWidth <= list.clientWidth + 1, overlap, rows, hscroll: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
        });
        assert.ok(geo.fits && !geo.overlap && geo.rows === 1, `${width} ${dark ? "ليلي" : "نهاري"}: الشريط لا يتسع ${JSON.stringify(geo)}`);
        assert.ok(!geo.hscroll, `${width}: تمرير أفقي`);
        assert.deepEqual(errors, [], "أخطاء JavaScript");
      } finally { await context.close(); }
    }
  }
  // 1000: تحت نقطة التحول ⇒ القائمة الجانبية الكلاسيكية كما هي.
  const { context, page } = await open({ width: 1000, height: 768 });
  try {
    assert.ok(!(await visible(page, "#ozk-topnav")) && (await visible(page, "#app .sidebar")), "1000: يجب أن تبقى القائمة الجانبية");
  } finally { await context.close(); }
});

await browser.close();
server.close();
console.log("OZK UI 2.0 — الشريط العلوي والبحث السريع وعزل الهاتف");
console.log(results.join("\n"));
if (failed) { console.error(`\n❌ ${failed} فشل`); process.exit(1); }
console.log("\n✅ كل الفحوص ناجحة");
process.exit(0);
