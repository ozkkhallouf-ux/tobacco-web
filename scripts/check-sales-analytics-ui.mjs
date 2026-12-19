// ============================================================================
// حارس واجهة «تحليل المبيعات» (route salesAnalytics) — متصفح حقيقي، دوال وهمية، بيانات اصطناعية فقط.
//   1. المالك: البطاقات والجدول بأرقام محسوبة مستقلاً من المولّد الاصطناعي، والرسوم الخمسة تُرسم من ECharts المحلي.
//   2. الشهر الجاري: أيام مكتملة مقابل المدة نفسها، والشهر بلا تغطية «غير متاح» لا صفر.
//   3. التعمق: الضغط على مجموعة (جدول ورسم) يعرض أصنافها، والرجوع يعيد المجموعات.
//   4. الفلاتر: المفرق وحده، الوحدة الأولى، YoY بلا تغطية ⇒ «المقارنة غير متاحة».
//   5. استجابة قديمة بعد تغيير الفلتر تُهمل.
//   6. غير المالك: لا شيء ولا أي استدعاء. قبل الهجرة: «غير مفعّل». الخروج وتبديل الحساب يمسحان البيانات.
//   7. لا تخزين دائم (localStorage/sessionStorage)، ولا دوال غير control_sales_analytics_*، ولا CDN.
//   8. فشل تحميل ECharts: رسالة واضحة والجداول تبقى.
//   9. الهاتف 390px (آيفون) وسطح المكتب، فاتح وداكن: بلا فيض أفقي ولا نص معطوب.
// SALES_ANALYTICS_SCREENSHOTS_DIR=<مجلد> يحفظ لقطات للتقرير (اختياري).
// ============================================================================
import { chromium } from "playwright";
import { readFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), path.endsWith(".js") || path.endsWith(".css") ? "utf8" : undefined);
const ECHARTS = "public/vendor/echarts-6.1.0/echarts.min.js";
const SCRIPTS = ["src/sales-analytics.js", "src/sales-analytics-view.js"];
const FILES = {
  "/src/styles.css": ["text/css", read("src/styles.css")],
  "/src/sales-analytics.css": ["text/css", read("src/sales-analytics.css")],
  [`/${ECHARTS}`]: ["application/javascript", read(ECHARTS)]
};
for (const path of SCRIPTS) FILES[`/${path}`] = ["application/javascript", read(path)];

const SHOTS = process.env.SALES_ANALYTICS_SCREENSHOTS_DIR || "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

// 0) حراسة ثابتة: النسخة المحلية المثبّتة، والتحميل الكسول، وعدم وجودها في index.html أو كاش الـSW المسبق.
const viewSrc = read("src/sales-analytics-view.js");
const indexHtml = read("index.html");
const sw = read("public/service-worker.js");
await test("ECharts: نسخة محلية 6.1.0 مثبّتة بـSRI، تُحمَّل كسولاً، لا CDN ولا وسم في index.html ولا تحميل مسبق", async () => {
  assert.ok(viewSrc.includes(`"${ECHARTS}"`));
  const { createHash } = await import("node:crypto");
  const sri = `sha384-${createHash("sha384").update(read(ECHARTS)).digest("base64")}`;
  assert.ok(viewSrc.includes(`"${sri}"`), "بصمة SRI لا تطابق الملف");
  assert.ok(!/https?:\/\//.test(viewSrc.replace(/https?:\/\/[^\s"']*\/\/[^\n]*/g, "")), "رابط خارجي في الواجهة");
  assert.ok(!indexHtml.includes("echarts"), "ECharts يجب ألا يُحمَّل من index.html");
  assert.ok(!sw.includes("echarts"), "ECharts خارج التحميل المسبق للـSW");
  for (const f of ["src/sales-analytics.js", "src/sales-analytics-view.js", "src/sales-analytics.css"]) {
    assert.ok(indexHtml.includes(`${f}?v=tobacco-`), `${f} بلا معامل نسخة في index.html`);
    assert.ok(sw.includes(`"${f}"`), `${f} غير مُدرج في ASSETS`);
  }
  assert.ok(!/localStorage|sessionStorage|indexedDB/.test(viewSrc + read("src/sales-analytics.js")), "تخزين دائم ممنوع");
  assert.ok(read("src/app.js").includes('"control", "salesAnalytics"])'), "salesAnalytics خارج OWNER_ONLY_ROUTES");
});

const PAGE = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/src/styles.css"><link rel="stylesheet" href="/src/sales-analytics.css"><title>حارس تحليل المبيعات</title></head>
<body><div id="app"></div></body></html>`;
let echartsBroken = false;
const server = http.createServer((req, res) => {
  const path = String(req.url || "/").split("?")[0];
  if (path === `/${ECHARTS}` && echartsBroken) { res.writeHead(404); return res.end(); }
  const file = FILES[path];
  if (file) { res.writeHead(200, { "Content-Type": `${file[0]}; charset=utf-8` }); return res.end(file[1]); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end(PAGE);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const external = [];

// المولّد الاصطناعي (يعمل في المتصفح كدالة وهمية، وتُحسب التوقعات أدناه يدوياً منه).
// A ماستر أحمر: جملة 100/يوم حتى تشرين الثاني، 150/يوم في كانون الأول + مرتجع 10/يوم في كانون الأول.
// B ماستر أزرق: جملة 50/يوم + مفرق 5/يوم. C أوسكار: 40/يوم حتى 5/12 ثم لا شيء (مخزون صفر).
// D غلواز بلا معامل: مفرق 3 كروز/يوم. E قداحة بلا مجموعة: 2 قطعة/يوم. كانون الثاني 2026 غير مغطّى.
const META = {
  lastPass: { passId: 3, finishedAt: "2026-12-19T08:55:00Z", snapshotAt: "2026-12-19T08:50:00Z", fromDay: "2026-01-01", toDay: "2026-12-19" },
  runningPass: null,
  coveredDays: { from: "2026-02-01", to: "2026-12-19", count: 322 },
  items: [
    { itemKey: "A", code: "1001", name: "ماستر أحمر", groupId: "10", groupName: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
    { itemKey: "B", code: "1002", name: "ماستر أزرق طويل جداً باسم عربي طويل للاختبار", groupId: "10", groupName: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
    { itemKey: "C", code: "2001", name: "أوسكار", groupId: "20", groupName: "أوسكار", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
    { itemKey: "D", code: "3001", name: "غلواز", groupId: "30", groupName: "غلواز", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 0, unitStatus: "factor_missing" },
    { itemKey: "E", code: "9001", name: "قداحة", groupId: null, groupName: null, unit1Name: "قطعة", unit2Name: "قطعة", unit2Factor: 1, unitStatus: "single" }
  ],
  unitHistory: [],
  stock: { createdAt: "2026-12-19T08:56:00Z", reportDate: "2026-12-19", provider: "edari", items: [{ k: "A", q: 1000 }, { k: "B", q: 500 }, { k: "C", q: 0 }, { k: "E", q: 10 }] }
};

async function open({ width = 1280, height = 900, owner = true, installed = true, theme = "dark", session = "owner-1" } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
  await page.clock.setFixedTime(new Date("2026-12-19T09:00:00Z"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error" && !/404|Failed to load resource/.test(message.text())) errors.push(message.text()); });
  page.on("request", (req) => { if (!req.url().startsWith(ORIGIN) && !req.url().startsWith("data:")) external.push(req.url()); });
  await page.goto(ORIGIN + "/");
  await page.evaluate(({ meta, owner, installed, theme, session }) => {
    document.documentElement.dataset.theme = theme;
    window.__calls = [];
    window.__delay = null;
    window.state = { session: { id: session }, route: "salesAnalytics", darkMode: theme === "dark" };
    window.app = document.getElementById("app");
    window.shell = (html) => `<div class="app-shell route-${window.state.route}"><aside class="sidebar"><nav><button class="nav-link" data-route="overview">الرئيسية</button><button class="nav-link" data-route="control">مركز الرقابة</button></nav></aside><main class="main"><button data-action="logout">تسجيل الخروج</button>${html}</main></div>`;
    window.logout = async () => { window.__loggedOut = (window.__loggedOut || 0) + 1; window.state.session = null; window.state.route = "login"; window.render(); };
    window.render = () => { window.app.innerHTML = window.shell("<p>صفحة أخرى</p>"); };
    window.allowedRoutes = new Set();
    window.setRoute = (r) => { window.state.route = r; window.render(); };
    window.applyTheme = () => {};
    window.ozkCanAccessRoute = (r) => r !== "salesAnalytics" || owner;
    window.XLSX = { utils: { aoa_to_sheet: (a) => ({ a }), book_new: () => ({ s: [] }), book_append_sheet: (b, s, n) => b.s.push([n, s]) }, writeFile: (b, name) => { window.__export = { name, rows: b.s[0][1].a }; } };
    const day = (d) => d.toISOString().slice(0, 10);
    const factsFor = (d) => {
      const m = Number(d.slice(5, 7));
      const out = [];
      out.push(["A", "wholesale", "sale", m <= 11 ? 100 : 150]);
      if (m === 12) out.push(["A", "wholesale", "sale_return", 10]);
      out.push(["B", "wholesale", "sale", 50], ["B", "retail", "sale", 5]);
      if (!(m === 12 && d > "2026-12-05")) out.push(["C", "wholesale", "sale", 40]);
      out.push(["D", "retail", "sale", 3], ["E", "retail", "sale", 2]);
      return out;
    };
    const covered = (d) => d >= "2026-02-01" && d <= "2026-12-19";
    window.tobaccoData = {
      async controlRpc(name, params) {
        window.__calls.push({ name, params: JSON.parse(JSON.stringify(params || {})) });
        if (!installed) throw new Error("control_not_installed");
        if (window.__delay) { const d = window.__delay; window.__delay = null; await new Promise((r) => setTimeout(r, d)); }
        if (name === "control_sales_analytics_meta") return JSON.parse(JSON.stringify(meta));
        if (name !== "control_sales_analytics_facts") throw new Error(`unexpected ${name}`);
        const { p_from: from, p_to: to, p_grain: grain } = params;
        const agg = new Map(); const missing = []; let days = 0;
        for (let t = new Date(`${from}T00:00:00Z`); day(t) <= to; t.setUTCDate(t.getUTCDate() + 1)) {
          const d = day(t); days += 1;
          if (!covered(d)) { missing.push(d); continue; }
          const period = grain === "month" ? d.slice(0, 7) : grain === "day" ? d : "";
          for (const [k, ch, kind, q] of factsFor(d)) {
            const key = [period, k, ch, kind].join("|");
            const r = agg.get(key) || [period, k, ch, kind, 0, 0, 0, 0, 0];
            r[4] += q; r[7] += 1; r[8] += 1; agg.set(key, r);
          }
        }
        return { from, to, grain, days, coveredDays: days - missing.length, missingDays: missing, rowCount: agg.size, truncated: false, rows: [...agg.values()], unposted: { lines: 0, qty: 0 } };
      }
    };
  }, { meta: META, owner, installed, theme, session });
  for (const path of SCRIPTS) await page.addScriptTag({ url: `/${path}` });
  return { page, errors };
}
const calls = (page) => page.evaluate(() => window.__calls);
const ready = async (page) => { await page.waitForSelector(".sa-kpis"); await page.waitForFunction(() => document.querySelectorAll("[data-sa-chart] canvas").length >= document.querySelectorAll("[data-sa-chart]").length && document.querySelectorAll("[data-sa-chart]").length > 0); };
const text = (page, sel = "#app") => page.$eval(sel, (el) => el.textContent.replace(/\s+/g, " "));
const rowText = (page, name) => page.$$eval(".sa-table-panel .sa-table tbody tr", (rows, n) => (rows.find((r) => r.querySelector("th")?.textContent.includes(n)) || { textContent: "" }).textContent.replace(/\s+/g, " "), name);
const assertClean = (t) => { for (const bad of ["NaN", "undefined", "null", "Infinity", "[object Object]"]) assert.ok(!t.includes(bad), `نص معطوب «${bad}»`); };

await test("المالك (كانون الأول الجاري): أيام مكتملة 1–18 مقابل 1–18 تشرين الثاني، وأرقام مطابقة للمولّد", async () => {
  const { page, errors } = await open();
  await ready(page);
  const all = await text(page);
  assertClean(all);
  assert.ok(all.includes("2026-12-01 ← 2026-12-18"), "الفترة الحالية يجب أن تنتهي أمس");
  assert.ok(all.includes("2026-11-01 ← 2026-11-18"), "المقارنة بالمدة نفسها");
  // ماستر: A صافي 18×(150−10)=2520 كروز=50.4 كرتونة، B 18×55=990=19.8 ⇒ 70.2؛ السابقة 36+19.8=55.8 ⇒ +25.8%
  const master = await rowText(page, "ماستر");
  assert.ok(master.includes("55.8") && master.includes("70.2") && master.includes("+25.8%"), master);
  // أوسكار: 5×40=200=4 كرتونة مقابل 18×40=720=14.4 ⇒ −72.2%
  const oscar = await rowText(page, "أوسكار");
  assert.ok(oscar.includes("14.4") && oscar.includes("4") && oscar.includes("-72.2%"), oscar);
  // غلواز بلا معامل: بالكروز ولا يُجمع مع الكرتونة، وغير المصنّف منفصل
  const gauloises = await rowText(page, "غلواز");
  assert.ok(gauloises.includes("كروز") && gauloises.includes("54"), gauloises);
  assert.ok((await rowText(page, "غير مصنّف")).includes("قطعة"));
  assert.ok(all.includes("لا تُجمع معاً"));
  // الحصة من OZK داخل الكرتونة: 70.2 ÷ 74.2 = 94.6%
  assert.ok(master.includes("94.6%"), master);
  // أكبر مجموعة / الأعلى نمواً / الأكثر تراجعاً
  const kpis = await text(page, ".sa-kpis");
  assert.ok(kpis.includes("أكبر مجموعة") && kpis.includes("ماستر") && kpis.includes("أوسكار"));
  // التغطية: المخزون 1000 كروز = 20 كرتونة؛ الخروج آخر 30 يوماً (19/11–18/12): A 12×100+18×140 = 3720 كروز = 74.4 ⇒ 2.48/يوم ⇒ 8 أيام
  const masterCells = await page.$$eval(".sa-table-panel tbody tr", (rows) => [...rows.find((r) => r.querySelector("th").textContent.includes("ماستر")).querySelectorAll("td")].map((c) => c.textContent.trim()));
  assert.equal(masterCells[6], "30", "مخزون ماستر 1000+500 كروز = 30 كرتونة");
  assert.equal(masterCells[7], "8", "الخروج 3720+1650 كروز/30 يوماً = 3.58 كرتونة/يوم ⇒ 8 أيام");
  const n = await page.$$eval("[data-sa-chart]", (els) => els.map((e) => e.dataset.saChart).sort());
  assert.deepEqual(n, ["groups", "heat", "share", "trend"]);
  assert.ok(await page.evaluate(() => typeof window.echarts?.getInstanceByDom === "function"));
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/sales-analytics-desktop-dark.png`, fullPage: true });
  assert.deepEqual(errors, []);
  const names = [...new Set((await calls(page)).map((c) => c.name))].sort();
  assert.deepEqual(names, ["control_sales_analytics_facts", "control_sales_analytics_meta"]);
  await page.close();
});

await test("الاتجاه: كانون الثاني غير المغطّى «غير متاح» لا صفر، وكانون الأول جزئي", async () => {
  const { page } = await open();
  await ready(page);
  await page.click(".sa-alt summary");
  const t = await text(page, ".sa-alt");
  assert.ok(t.includes("غير متاح"));
  const masterRow = await page.$$eval(".sa-alt tbody tr", (rows) => rows.find((r) => r.querySelector("th").textContent.includes("ماستر")).textContent);
  assert.ok(/ماستر\s*غير متاح/.test(masterRow), masterRow);
  await page.close();
});

await test("التعمق: الضغط على مجموعة في الجدول وفي الرسم يعرض أصنافها مع المخزون والملاحظات، والرجوع يعيد المجموعات", async () => {
  const { page, errors } = await open();
  await ready(page);
  await page.click(".sa-table tr[data-sa-drill='20']");
  await page.waitForSelector("[data-sa-chart='items'] canvas");
  let t = await text(page);
  assert.ok(t.includes("أصناف أوسكار"));
  assert.ok(t.includes("قد يرتبط التراجع بعدم توفر الصنف"), "مخزون صفر مع تراجع");
  assert.ok(t.includes("نافد"));
  await page.click("[data-sa-action='back']");
  await page.waitForSelector("[data-sa-chart='groups'] canvas");
  // نقر الرسم نفسه (حدث ECharts) يتعمق كذلك
  await page.evaluate(() => window.echarts.getInstanceByDom(document.querySelector("[data-sa-chart='groups']")).trigger("click", { data: { key: "10" } }));
  await page.waitForSelector("[data-sa-chart='items'] canvas");
  t = await text(page);
  assert.ok(t.includes("أصناف ماستر") && t.includes("ماستر أحمر"));
  assert.ok((await rowText(page, "ماستر أحمر")).includes("71.8%"), "الحصة داخل المجموعة 50.4 ÷ 70.2");
  assert.deepEqual(errors, []);
  await page.close();
});

await test("الفلاتر: المفرق وحده، الوحدة الأولى، وYoY بلا تغطية العام الماضي ⇒ «المقارنة غير متاحة»", async () => {
  const { page } = await open();
  await ready(page);
  await page.selectOption("[data-sa-filter='channel']", "retail");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForFunction(() => document.querySelector(".sa-table") && !document.querySelector("[data-sa-action='refresh'][disabled]"));
  let master = await rowText(page, "ماستر");
  assert.ok(master.includes("1.8"), `ماستر مفرق 18×5=90 كروز=1.8 كرتونة: ${master}`);
  await page.selectOption("[data-sa-filter='unit']", "unit1");
  await page.selectOption("[data-sa-filter='channel']", "all");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForFunction(() => document.querySelector(".sa-table") && !document.querySelector("[data-sa-action='refresh'][disabled]"));
  master = await rowText(page, "ماستر");
  assert.ok(master.includes("3,510") && master.includes("2,790"), `بالكروز: ${master}`);
  await page.selectOption("[data-sa-filter='compare']", "yoy");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForFunction(() => document.querySelector(".sa-table") && !document.querySelector("[data-sa-action='refresh'][disabled]"));
  const t = await text(page);
  assert.ok(t.includes("المقارنة غير متاحة") && t.includes("2025-12-01 ← 2025-12-18"));
  await page.close();
});

await test("شهر مكتمل وفلتر مجموعة، والجدول: بحث وترتيب وتصدير Excel بلا أسماء زبائن", async () => {
  const { page } = await open();
  await ready(page);
  await page.selectOption("[data-sa-filter='month']", "11");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForFunction(() => document.body.textContent.includes("2026-11-01 ← 2026-11-30"));
  assert.ok((await text(page)).includes("2026-10-01 ← 2026-10-31"));
  await page.click("[data-sa-level='item']");
  await page.fill("[data-sa-search]", "اوسكار");
  await page.waitForFunction(() => document.querySelectorAll(".sa-table-panel .sa-table tbody tr").length === 1);
  await page.click("[data-sa-action='export']");
  const exp = await page.evaluate(() => window.__export);
  assert.ok(exp.name.startsWith("ozk-sales-analytics-2026-11-01-2026-11-30"));
  assert.equal(exp.rows.length, 2);
  assert.equal(exp.rows[0][0], "الصنف");
  assert.ok(!JSON.stringify(exp.rows).includes("زبون"));
  await page.selectOption("[data-sa-filter='group']", "10");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForFunction(() => !document.querySelector("[data-sa-action='refresh'][disabled]"));
  await page.fill("[data-sa-search]", "");
  await page.waitForFunction(() => document.querySelectorAll(".sa-table-panel .sa-table tbody tr").length === 2);
  await page.click("[data-sa-sort='name']");
  await page.close();
});

await test("استجابة قديمة بعد تغيير الفلتر تُهمل", async () => {
  const { page } = await open();
  await ready(page);
  await page.evaluate(() => { window.__delay = 600; });
  await page.selectOption("[data-sa-filter='month']", "10");
  await page.click(".sa-filters button[type='submit']");
  await page.selectOption("[data-sa-filter='month']", "11");
  await page.click(".sa-filters button[type='submit']");
  await page.waitForTimeout(900);
  const t = await text(page);
  assert.ok(t.includes("2026-11-01 ← 2026-11-30") && !t.includes("2026-10-01 ← 2026-10-31 (") , "يجب أن تبقى نتيجة تشرين الثاني");
  assert.ok(!t.includes("الفترة: تشرين الأول"));
  await page.close();
});

await test("غير المالك: لا بيانات ولا أي استدعاء ولا زر تنقل", async () => {
  const { page } = await open({ owner: false });
  await page.waitForTimeout(200);
  const t = await text(page);
  assert.ok(!t.includes("ماستر"));
  assert.deepEqual(await calls(page), []);
  assert.equal(await page.locator("[data-route='salesAnalytics']").count(), 0);
  await page.close();
});

await test("قبل تطبيق الهجرة 58: «غير مفعّل» بدل خطأ خام", async () => {
  const { page } = await open({ installed: false });
  await page.waitForSelector(".sa-error");
  assert.ok((await text(page)).includes("الهجرة 58"));
  await page.close();
});

await test("الخروج ثم دخول حساب آخر: تُمسح البيانات والرسوم وتُطلب من جديد، ولا تخزين دائم", async () => {
  const { page } = await open();
  await ready(page);
  await page.evaluate(() => { window.state.session = null; window.render(); });
  assert.ok(!(await text(page)).includes("ماستر"));
  assert.equal(await page.evaluate(() => window.ozkSalesAnalyticsView._state().hasData), false);
  assert.equal(await page.evaluate(() => window.ozkSalesAnalyticsView._state().charts), 0);
  const before = (await calls(page)).length;
  await page.evaluate(() => { window.state.session = { id: "owner-2" }; window.render(); });
  await ready(page);
  const after = (await calls(page)).slice(before).map((c) => c.name);
  assert.ok(after.includes("control_sales_analytics_meta"));
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  await page.close();
});

await test("زر تسجيل الخروج في صفحة التحليل يستدعي logout() فعلاً، وتُمسح البيانات والرسوم", async () => {
  const { page } = await open();
  await ready(page);
  await page.click("[data-action='logout']");
  assert.equal(await page.evaluate(() => window.__loggedOut), 1);
  assert.equal(await page.evaluate(() => window.ozkSalesAnalyticsView._state().hasData), false);
  assert.equal(await page.evaluate(() => window.ozkSalesAnalyticsView._state().charts), 0);
  assert.ok(!(await text(page)).includes("ماستر"));
  await page.close();
});

await test("مغادرة الصفحة تتخلص من الرسوم", async () => {
  const { page } = await open();
  await ready(page);
  await page.evaluate(() => window.setRoute("overview"));
  assert.equal(await page.evaluate(() => window.ozkSalesAnalyticsView._state().charts), 0);
  await page.close();
});

await test("فشل تحميل ECharts: رسالة واضحة والجداول باقية", async () => {
  echartsBroken = true;
  try {
    const { page } = await open();
    await page.waitForSelector(".sa-error");
    const t = await text(page);
    assert.ok(t.includes("تعذّر تحميل مكتبة الرسوم المحلية"));
    assert.ok(await page.locator(".sa-table-panel .sa-table tbody tr").count() > 0);
    await page.close();
  } finally { echartsBroken = false; }
});

for (const [label, opts, file] of [
  ["آيفون 390px داكن", { width: 390, height: 844, theme: "dark" }, "iphone-dark"],
  ["آيفون 390px فاتح", { width: 390, height: 844, theme: "light" }, "iphone-light"],
  ["Windows 1366px فاتح", { width: 1366, height: 900, theme: "light" }, "windows-light"]
]) {
  await test(`${label}: بلا فيض أفقي ولا أخطاء`, async () => {
    const { page, errors } = await open(opts);
    await ready(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `فيض أفقي ${overflow}px`);
    assertClean(await text(page));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/sales-analytics-${file}.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();
  });
}

await test("لا طلب شبكة خارج الأصل المحلي (لا CDN)", async () => {
  assert.deepEqual(external, []);
});

await browser.close();
server.close();
console.log(results.join("\n"));
if (failed) {
  console.error(`❌ ${failed} فحص فشل في واجهة تحليل المبيعات`);
  process.exit(1);
}
console.log("✅ واجهة تحليل المبيعات: الأرقام والتعمق والفلاتر والصلاحيات والتنظيف والهاتف سليمة");
