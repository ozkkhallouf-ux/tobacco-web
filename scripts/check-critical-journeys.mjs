#!/usr/bin/env node
// ============================================================================
// طبقة المسارات الحرجة (Critical Journeys) — حارس انحدار سلوكي للواجهة نفسها.
//
// الفجوة التي يغلقها: كل الحرّاس القائمة (48 فحصاً) تفحص **وحداتٍ ومسارات
// بعينها** — نشرة الأسعار، الطباعة، الجرد، الأمان، سكربتات ويندوز. ولا واحد
// منها يفتح التطبيق ويتنقّل فيه كما يفعل المستخدم. النتيجة أن صنفاً كاملاً من
// الأعطال كان يمرّ إلى الإنتاج بلا أي إنذار:
//   • استثناء غير ملتقَط أثناء رسم صفحة → الشاشة تبقى على آخر محتوى، والمستخدم
//     يظن أن الزر لم يعمل. لا فحص ساكن يراه.
//   • مسار مسجَّل في `allowedRoutes` وغير مسجَّل في `pages` → 
//     `pages[state.route] is not a function`. يحرسه check-keyboard-shortcut-routes.mjs
//     نصّياً لاختصارات Alt+رقم وحدها؛ أما الرابط العميق `?route=` فبلا حارس.
//   • انكسار ربط الأحداث بعد تعديل render (وثلاث وحدات تلفّ `render` فعلاً:
//     app.js ثم decision-engine.js ثم command-center.js) → الصفحة تُرسم ولا
//     تستجيب لأي إدخال.
//
// **لا يمسّ الإنتاج إطلاقاً:** كل طلب خارج المضيف المحلي مقطوع بـroute واحدة
// شاملة (Supabase وRollbar وأي طرف ثالث). لا قراءة ولا كتابة على أي خدمة حيّة،
// ولا حساب اختبار حقيقي. الجلسة تُزرع في `state` مباشرةً — وهو نفس الأسلوب
// المعتمد في check-price-bulletin-export-integrity.mjs، فلا يُضاف أي منفذ
// اختبار إلى كود الإنتاج.
//
// **لماذا خارج بوابة `npm run check`:** البوابة تعمل ثلاث مرات على كل PR
// (check.yml وdecision-engine-check.yml وpages.yml)، وهذه الطبقة تشغّل متصفحاً
// عبر عشرات المسارات. لها وظيفة مستقلة `critical-journeys` في check.yml، وهي
// مسجَّلة في EXCLUDED داخل checks.manifest.mjs بهذا السبب — فلا تصير «فحصاً
// موجوداً ولا يعمل ولا أحد يدري».
//
// عند فشل أي مسار يُحفَظ trace وscreenshot تحت `.playwright/critical-journeys/`
// (مُتجاهَل في .gitignore أصلاً) لترفعهما وظيفة CI كـartifact.
// ============================================================================
import { chromium } from "playwright";
import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = join(root, ".playwright", "critical-journeys");
rmSync(ARTIFACTS, { recursive: true, force: true });
mkdirSync(ARTIFACTS, { recursive: true });

// نستعمل خادم الموقع الإنتاجي نفسه (`scripts/serve.mjs`) لا خادماً مبسّطاً:
// فما يُفحص هو ما يُخدَم فعلاً، بقيود الامتدادات والجذور العامة نفسها.
process.env.HOST = "127.0.0.1";
process.env.PORT = "0";
const { server } = await import("./serve.mjs");
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------------------------------------------------------------------------
// حدّ العزل الشبكي — طبقة الوكيل، خارج توجيه الصفحة تماماً.
//
// ⚠️ ملاحظة Codex P1 على PR #199، وهي صحيحة: `page.route` **لا يعترض طلبات
// الـService Worker** (قيد معروف في Playwright). سابقاً كان
// `public/service-worker.js` يعترض كل طلب GET بلا تمييز أصل ثم ينفّذ
// `fetch(event.request)` — بما فيه CDN. بعد activate و`clients.claim()` كان
// يمكن لطلب مثل `loadPublishedExchangeRate()` أن يصل Supabase الحيّ، وكان
// فشل Sentry CDN يرتدّ إلى index.html فيُرفض بخطأ MIME. الآن الـSW يتخطّى
// خارج الأصل؛ والوكيل المحلي يبقى الشاهد على أي محاولة خروج من الطبقة الشبكية.
//
// الحلّ حدٌّ عند مستوى المتصفح لا الصفحة: كل حركة غير الاسترجاع تُوجَّه إلى
// وكيل محلي في هذه العملية نفسها. وهو ليس مجرّد سدّ — بل **شاهد**: يسجّل كل
// محاولة خروج، فنُحوّل الضمان من وعدٍ إلى تأكيدٍ يفشل إن اختُرق.
const escapeAttempts = [];
// المضيف يُستخرَج بمحلّل عناوين لا بمطابقة نصّية: اسم مضيف يُقارَن بلاحقة
// صريحة لا يُخدَع بسطر مصاغ صياغة أخرى.
function hostOf(target, viaConnect) {
  try {
    return viaConnect
      ? String(target).split(":")[0].toLowerCase()
      : new URL(target).hostname.toLowerCase();
  } catch {
    return String(target).toLowerCase();
  }
}
const proxySink = createServer((request, response) => {
  escapeAttempts.push({ kind: `HTTP ${request.method}`, host: hostOf(request.url, false), target: request.url });
  response.writeHead(503, { "Content-Type": "text/plain" });
  response.end("blocked by critical-journeys sink");
});
// HTTPS يمرّ عبر CONNECT: نسجّل المضيف ثم نقطع، فلا يُبنى نفق إلى أي خدمة.
proxySink.on("connect", (request, socket) => {
  escapeAttempts.push({ kind: "CONNECT", host: hostOf(request.url, true), target: request.url });
  socket.destroy();
});
await new Promise((done) => proxySink.listen(0, "127.0.0.1", done));
const PROXY = `http://127.0.0.1:${proxySink.address().port}`;

// ---------------------------------------------------------------------------
// عدّاء المسارات
// ---------------------------------------------------------------------------
const failures = [];
let passed = 0;

async function journey(id, name, fn, { serviceWorkers = "block" } = {}) {
  const context = await chromiumBrowser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers,
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  let page = null;
  try {
    page = await context.newPage();
    await fn(page, context);
    passed += 1;
    console.log(`  ✅ ${name}`);
    await context.tracing.stop();
  } catch (error) {
    const message = String(error?.message || error);
    failures.push({ id, name, message });
    console.error(`  ❌ ${name}\n     ${message}`);
    // الأثر واللقطة أفضل جهد: فشلهما لا يجوز أن يُخفي سبب الفشل الأصلي.
    try { await context.tracing.stop({ path: join(ARTIFACTS, `${id}-trace.zip`) }); } catch { /* لا شيء */ }
    try { if (page) await page.screenshot({ path: join(ARTIFACTS, `${id}.png`), fullPage: true }); } catch { /* لا شيء */ }
  } finally {
    await context.close();
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// ⚠️ لا نستعمل `page.waitForFunction` في هذا الملف إطلاقاً.
// قِيس فعلياً أثناء بناء هذا الحارس: مع `tracing.start({ snapshots: true })`
// تُقيَّم دالةُ الشرط **مرة واحدة فقط** عند الاستدعاء ثم تتوقف حلقة الاقتراع
// داخل الصفحة، فيبقى الانتظار معلّقاً حتى المهلة رغم تحقّق الشرط بعد ثوانٍ.
// (أُعيد إنتاجه: الشرط نفسه ينجح بلا تتبّع ويفشل معه، و`page.evaluate` يُرجع
// القيمة الصحيحة في اللحظة نفسها.) والتتبّع هو مصدر الأدلة عند الفشل، فلا
// يُضحّى به. الاقتراع من جهة Node عبر `page.evaluate` يتجاوز المسألة تماماً
// ويبقى حتمياً — و`waitForSelector`/`click` غير متأثرين فيُستعملان كما هما.
async function pollUntil(page, predicate, { timeout = 30000, interval = 150, message } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    let value = false;
    try { value = await page.evaluate(predicate); } catch { value = false; }
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(message || `انتهت المهلة (${timeout}ms) قبل تحقّق الشرط`);
}

// ---------------------------------------------------------------------------
// فتح التطبيق: عزل شبكي تام + انتظار انتهاء boot() فعلياً.
// ---------------------------------------------------------------------------

// ⚠️ ملاحظة Codex P1 الثانية على PR #199، وهي صحيحة: كانت القائمة تحمل
// `/Failed to load resource/` و`/net::ERR_/` مطلقتين، فتبتلع **إخفاق أي مورد
// من الأصل نفسه** أيضاً. مثال ملموس: لو ضاع `src/command-center.js` أو
// `src/decision-engine.js` بـ404، لبقي `state` و`.app-shell` وأكثرُ التنقّل
// عاملاً فتمرّ عدة مسارات — بينما الدليل الوحيد الذي يبلّغه المتصفح مُلقىً في
// سلة المهملات. أي أن بوابة الانحدار الأساسية كانت تقبل تطبيقاً ناقصاً بصمت.
//
// الآن الاستثناء **مقيَّد بالمصدر لا بالنصّ**: رسالة فشل تحميل مورد تُتجاهَل
// فقط إذا كان عنوانها خارج المضيف المحلي — أي أحد الطلبات المقطوعة عمداً.
// وأي إخفاق من الأصل نفسه يُحتسب خطأً.
const RESOURCE_FAILURE = /Failed to load resource|net::ERR_/i;

// إنذارات متصفح عن قرارات موثَّقة، لا أعطال — ولا تحمل عنوان مورد فاشل:
//   • خط Almarai: قالب النشرة يستورده من fonts.googleapis.com وCSP
//     (`style-src 'self' 'unsafe-inline'`) يحجبه. الأثر محصور في **معاينة
//     النشرة داخل التطبيق**: خط بديل بدل Almarai. ملفات النشرة المنشورة تحت
//     public/downloads/ صفحات مستقلة بلا هذه الـmeta فتُحمّل الخط طبيعياً،
//     وملفات PDF تُولَّد منها لا من التطبيق. أُبلغ عنها ولم تُعالَج هنا:
//     علاجها تغييرٌ إنتاجي خارج نطاق هذه المهمة.
// النمطان محدّدان بدقة كي تبقى أي مخالفة CSP جديدة فشلاً.
// حُذف استثناء `frame-ancestors`: التوجيه نفسه أُزيل من `index.html` لأنه لا
// أثر له إطلاقاً عبر `<meta>` (المعيار يستثنيه صراحةً — وهو سبب الرسالة). فلو
// بقي الاستثناء لعادت الرسالة يوماً بلا أن ينتبه أحد. إزالة السبب أوثق من
// إخفاء أثره.
const ADVISORY_CONSOLE = [
  /fonts\.googleapis\.com[\s\S]*violates the following Content Security Policy/i,
];

const TEST_SESSION = {
  id: "critical-journeys-test-session",
  name: "حساب اختبار محلي",
  role: "المالك",
  email: "owner@example.invalid",
  accessRole: "owner",
};

async function openApp(page, { search = "", waitForBoot = true } = {}) {
  const pageErrors = [];
  const consoleErrors = [];
  const writeRequests = [];
  const assetFailures = [];

  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (ADVISORY_CONSOLE.some((pattern) => pattern.test(text))) return;
    const source = (typeof msg.location === "function" ? msg.location()?.url : "") || "";
    // فشل تحميل مورد يُغتفَر **فقط** إذا كان المورد خارجياً (وهو المقطوع عمداً).
    // فشل مورد من الأصل نفسه عطلٌ حقيقي مهما كان نصّ الرسالة.
    if (RESOURCE_FAILURE.test(text) && source && !source.startsWith(BASE)) return;
    consoleErrors.push(source ? `${text} [${source}]` : text);
  });
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      writeRequests.push(`${request.method()} ${request.url()}`);
    }
  });
  // حارس إيجابي مستقل عن نصوص وحدة التحكم: كل مورد من الأصل نفسه يجب أن يصل
  // بحالة < 400. هذا ما يمسك «تطبيق ناقص يبدو سليماً» حتى لو تغيّرت صياغة
  // رسائل المتصفح أو صمتت تماماً.
  page.on("response", (response) => {
    const url = response.url();
    if (url.startsWith(BASE) && response.status() >= 400) {
      assetFailures.push(`HTTP ${response.status()} ← ${url}`);
    }
  });
  page.on("requestfailed", (request) => {
    const url = request.url();
    if (url.startsWith(BASE)) {
      assetFailures.push(`${request.failure()?.errorText || "request failed"} ← ${url}`);
    }
  });

  // حاجز واحد شامل: كل ما ليس المضيف المحلي يُردّ عليه محلياً بـ503 ولا يغادر
  // الجهاز. الردّ (لا الإجهاض) مقصود: الإجهاض يولّد ضجيج `net::ERR_` في وحدة
  // التحكم فيخلط الحارس بين قطعٍ مقصود وخطأ حقيقي.
  await page.route("**", (route) => {
    if (route.request().url().startsWith(BASE)) return route.continue();
    // نافذة bulletin_hidden_items_feed العامة وحدها تُجاب بنجاح (بلا أصناف مخفية):
    // openPricePreview (رحلة "bulletin-preview" أدناه) يعتمدها، وبلا هذا الاستثناء
    // تفشل القراءة بلا نسخة محلية فيحجب buildBulletinDataset النشرة كاملة (fail-safe
    // مقصود) فتتجمّد الرحلة بانتظار معاينة لن تُفتح. بقية الشبكة الخارجية تبقى محجوبة.
    if (route.request().url().includes("bulletin_hidden_items_feed")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    }
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ message: "external network blocked in critical-journeys test" }),
    });
  });

  await page.goto(`${BASE}/index.html${search}`, { waitUntil: "domcontentloaded" });
  if (waitForBoot) {
    // `state` مُعرَّف بـconst في سكربت كلاسيكي: لا يظهر على window لكنه مرئي
    // لـeval العام. نفس الحيلة المستعملة في حرّاس النشرة — بلا أي منفذ اختبار
    // في كود الإنتاج.
    await pollUntil(page, () => {
      try { return (0, eval)("state") !== undefined; } catch { return false; }
    }, { timeout: 20000, message: "لم يُعرَّف state — لم تُحمَّل src/app.js أصلاً" });
    await pollUntil(page, () => {
      try { return (0, eval)("state").loading === false; } catch { return false; }
    }, { timeout: 30000, message: "لم ينتهِ إقلاع التطبيق (state.loading بقي true)" });
  }

  return { pageErrors, consoleErrors, writeRequests, assetFailures };
}

async function seedSession(page, extra = {}) {
  await page.evaluate(({ session, data }) => {
    const state = (0, eval)("state");
    state.session = session;
    window.__ozkSession = session;
    Object.assign(state, data);
    (0, eval)("render")();
  }, { session: TEST_SESSION, data: extra });
}

const gotoRoute = (page, route) => page.evaluate((target) => {
  (0, eval)("setRoute")(target);
}, route);

const currentRoute = (page) => page.evaluate(() => (0, eval)("state").route);

function assertClean(name, { pageErrors, consoleErrors, assetFailures }) {
  assert(pageErrors.length === 0, `${name}: أخطاء JavaScript غير ملتقَطة — ${pageErrors.join(" | ")}`);
  assert(consoleErrors.length === 0, `${name}: console.error — ${consoleErrors.join(" | ")}`);
  assert(!assetFailures || assetFailures.length === 0,
    `${name}: أصول من الأصل نفسه أخفقت — ${(assetFailures || []).join(" | ")}`);
}

// ---------------------------------------------------------------------------
// بيانات اختبار اصطناعية — لا سطر واحد منها من الإنتاج.
// ---------------------------------------------------------------------------
const TEST_ITEMS = [
  { key: "t1", itemKey: "t1", name: "صنف اختبار ألف", itemName: "صنف اختبار ألف", groupName: "مجموعة اختبار",
    stockQty: 400, unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50 },
  { key: "t2", itemKey: "t2", name: "صنف اختبار باء", itemName: "صنف اختبار باء", groupName: "مجموعة اختبار",
    stockQty: 250, unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50 },
];

const TEST_PRICES = TEST_ITEMS.map((item, index) => ({
  itemKey: item.itemKey,
  itemName: item.itemName,
  itemNumber: String(1000 + index),
  unit1Name: item.unit1Name,
  unit2Name: item.unit2Name,
  unit2Factor: item.unit2Factor,
  unit2Price: 300 + index,
  pricePayload: { retail: { price: 320 + index } },
  updatedAt: "2026-01-01T00:00:00.000Z",
}));

const TEST_STOCK_REPORT = [{
  items: TEST_ITEMS,
  summary: { syncedAt: "2026-01-01T00:00:00.000Z", activeMovement: 1, staleMovement: 1, restocked: 0 },
}];

const TEST_BALANCE_REPORT = [{
  items: [
    { key: "c1", name: "زبون اختبار أول", balance: 1500, lastPaymentDate: "2026-01-01", lastPaymentAmount: 500 },
    { key: "c2", name: "زبون اختبار ثانٍ", balance: -200, lastPaymentDate: "2026-01-02", lastPaymentAmount: 800 },
  ],
  summary: { syncedAt: "2026-01-02T00:00:00.000Z" },
}];

// دفتر اصطناعي: بيع 100، قبض 40، وحركة صندوق خارجة 2500. لا أسماء ولا أرقام إنتاج.
const TEST_CASH_LEDGER = {
  summary: { lineKinds: "v1", billLinks: "er000-return-v1", fromDate: "2026-01-01" },
  items: [{
    name: "زبون اختبار أول",
    movements: [
      { date: "2026-10-01", debit: 2500, credit: 0, notes: "دفعة نقدية", lineKind: "payment_out", docPrev: 100, docNew: 2600, balance: 2600 },
      { date: "2026-09-30", debit: 100, credit: 0, notes: "", lineKind: "sale", docPrev: 0, docNew: 100, balance: 100 },
      { date: "2026-09-23", debit: 0, credit: 40, notes: "", lineKind: "payment", docPrev: 140, docNew: 100, balance: 100 }
    ]
  }]
};

// المسارات التي يفتحها رابط عميق بلا جلسة. المسارات المحصورة بالمالك
// (decision / command) خارج القائمة لأنها تُردّ عمداً بلا صلاحية.
const PUBLIC_DEEP_LINK_ROUTES = [
  "overview", "login", "requests", "ameen", "balances", "pricing", "remote",
  "monitoring", "payments", "sales", "purchases", "warehouses",
  "inventoryRecon", "staff", "search", "ai", "dashboard",
];

console.log("فحص المسارات الحرجة (Critical Journeys):");
// `bypass` يُبقي الاسترجاع مباشراً فيعمل خادمنا المحلي، وكل ما عداه يمرّ
// بالوكيل — بما فيه ما يصدر عن Service Worker، لأن الإعداد عند طبقة الشبكة
// لا عند طبقة التوجيه.
const chromiumBrowser = await chromium.launch({
  proxy: { server: PROXY, bypass: "127.0.0.1,localhost" },
});

// ===== ١) الإقلاع =====
await journey("boot", "الموقع يفتح ويُرسم بلا أي خطأ JavaScript عند التحميل", async (page) => {
  const collected = await openApp(page);
  assert(await page.locator(".app-shell").count() > 0, "لم تُرسم قشرة التطبيق (.app-shell)");
  assert(await page.locator("aside nav [data-route]").count() >= 3, "شريط التنقل فارغ أو ناقص");
  const title = (await page.locator(".topbar h1").first().innerText()).trim();
  assert(title.length > 0, "عنوان الصفحة فارغ");
  assertClean("الإقلاع", collected);
  // لا طلب كتابة واحد عند مجرد فتح الموقع.
  assert(collected.writeRequests.length === 0,
    `فتح الموقع أطلق طلبات كتابة: ${collected.writeRequests.join(" | ")}`);
});

// ===== ٢) الإقلاع المتدهور =====
await journey("degraded-boot", "تعذّر الاتصال بقاعدة البيانات يُظهر لوحة تدهور بدل انهيار", async (page) => {
  const collected = await openApp(page);
  // الشبكة مقطوعة أصلاً في كل هذه الفحوص: هذا بالضبط سيناريو «Supabase غير
  // متاح». المطلوب إثبات أن التطبيق يبقى قابلاً للاستعمال.
  assert(await page.locator(".app-shell").count() > 0, "انهارت الواجهة عند تعذّر الاتصال");
  const retryOrShell = await page.locator("[data-startup-degraded], .app-shell").count();
  assert(retryOrShell > 0, "لا لوحة تدهور ولا قشرة تطبيق");
  assertClean("الإقلاع المتدهور", collected);
});

// ===== ٣) تسجيل الدخول =====
await journey("login", "تسجيل الدخول ينشئ جلسة وينقل إلى الرئيسية (مزوّد مُحاكى، بلا مصادقة حقيقية)", async (page) => {
  const collected = await openApp(page, { search: "?route=login" });
  assert(await page.locator("[data-form='login']").count() === 1, "نموذج الدخول غير موجود");

  // نستبدل `signIn` على كائن dataStore نفسه (window.tobaccoData) — نفس أسلوب
  // حرّاس النشرة. المصادقة الحقيقية غير مسموحة هنا: لا حساب اختبار على
  // Supabase الإنتاجي، وإنشاء جلسة حقيقية كتابةٌ على نظام حيّ.
  await page.evaluate(() => {
    window.tobaccoData.signIn = async () => ({
      session: { id: "mock", name: "حساب اختبار محلي", role: "المالك",
                 email: "owner@example.invalid", accessRole: "owner" },
    });
  });

  await page.fill("[data-form='login'] input[name='email']", "owner@example.invalid");
  await page.fill("[data-form='login'] input[name='password']", "test-password-1234");
  await page.click("[data-form='login'] [data-auth-action='signin']");

  await pollUntil(page, () => {
    try { return !!(0, eval)("state").session; } catch { return false; }
  }, { timeout: 15000, message: "لم تُنشأ جلسة بعد إرسال نموذج الدخول" });
  // saveSession تُكمل بعد الجلسة سلسلةَ مُحمّلات (كلها مقطوعة الشبكة هنا فتُعالَج
  // بالتقاط الخطأ) ثم تنقل إلى الرئيسية. فالانتقال يقع بعد الجلسة لا معها.
  await pollUntil(page, () => {
    try { return (0, eval)("state").route === "overview"; } catch { return false; }
  }, { timeout: 15000, message: "الدخول لم ينقل المستخدم إلى الرئيسية" });
  assert(await page.locator(".app-shell [data-route='dashboard']").count() > 0,
    "شريط التنقل لم يعرض صفحات الجلسة بعد الدخول");
  assertClean("تسجيل الدخول", collected);
});

// ===== ٤) الروابط العميقة =====
await journey("deep-links", "كل مسار عام يفتح عبر ?route= ويصل إلى صفحته بلا انهيار", async (page, context) => {
  const problems = [];
  for (const route of PUBLIC_DEEP_LINK_ROUTES) {
    const routePage = await context.newPage();
    try {
      const collected = await openApp(routePage, { search: `?route=${route}` });
      const landed = await routePage.evaluate(() => (0, eval)("state").route);
      if (landed !== route) problems.push(`${route}: هبط على "${landed}"`);
      if (await routePage.locator(".app-shell").count() === 0) problems.push(`${route}: لم تُرسم القشرة`);
      const heading = (await routePage.locator(".topbar h1").first().innerText().catch(() => "")).trim();
      if (!heading) problems.push(`${route}: عنوان الصفحة فارغ (مسار غير مسجّل في pageTitle؟)`);
      if (collected.pageErrors.length) problems.push(`${route}: ${collected.pageErrors.join(" | ")}`);
      if (collected.consoleErrors.length) problems.push(`${route}: console.error — ${collected.consoleErrors.join(" | ")}`);
      if (collected.assetFailures.length) problems.push(`${route}: أصول أخفقت — ${collected.assetFailures.join(" | ")}`);
    } finally {
      await routePage.close();
    }
  }
  assert(problems.length === 0, problems.join("\n     "));
});

// ===== ٥) التنقل بالضغط + صفر أخطاء عبر كل المسارات =====
await journey("navigation", "التنقل بأزرار الشريط الجانبي بجلسة مالك: كل صفحة تُرسم بلا pageerror ولا console.error", async (page) => {
  // هذه الرحلة تفحص القائمة الجانبية الكلاسيكية. على عرض الكمبيوتر (1440) تخفيها
  // واجهة OZK UI 2.0 افتراضياً لصالح الشريط العلوي، فتُشغَّل الرحلة بتفضيل الجهاز
  // «classic» (نفس زر المالك). الشريط العلوي له رحلته أدناه وحارسه check-ozk-ui2-nav.mjs.
  await page.addInitScript(() => { try { localStorage.setItem("ozk-ui2-pref", "classic"); } catch { /* لا شيء */ } });
  const collected = await openApp(page);
  await seedSession(page, {
    inventoryReports: TEST_STOCK_REPORT,
    customerBalanceReports: TEST_BALANCE_REPORT,
    approvedPriceItems: TEST_PRICES,
  });

  const routes = await page.locator("aside nav [data-route]").evaluateAll(
    (nodes) => nodes.map((node) => node.dataset.route)
  );
  assert(routes.length >= 5, `شريط التنقل يعرض ${routes.length} مسارات فقط — يُتوقّع أكثر بجلسة مالك`);

  const problems = [];
  for (const route of routes) {
    // نعود إلى الرئيسية قبل كل نقرة كي يُعاد بناء الشريط كاملاً.
    // السبب سلوك إنتاجي مقصود لا عطل: `command-center.js` يلفّ `render` ويرسم
    // صفحته ثم **يعود مبكراً** بلا استدعاء الحلقة الأدنى، فلا تعمل
    // `addDecisionNav()` ويغيب زر «قرار اليوم» ما دمنا داخل مركز القيادة.
    // اختبار التنقّل يفحص أن كل صفحة تُفتح وتُرسم، لا ترتيبَ أزرارٍ عابراً.
    await gotoRoute(page, "overview");
    const button = page.locator(`aside nav [data-route='${route}']`).first();
    if (await button.count() === 0) { problems.push(`${route}: الزر غير موجود في الشريط بعد العودة للرئيسية`); continue; }
    await button.click();
    const landed = await currentRoute(page);
    if (landed !== route) problems.push(`${route}: النقر أوصل إلى "${landed}"`);
    if (await page.locator(".app-shell").count() === 0) problems.push(`${route}: لم تُرسم القشرة`);
    const heading = (await page.locator(".topbar h1").first().innerText().catch(() => "")).trim();
    if (!heading) problems.push(`${route}: عنوان الصفحة فارغ`);
  }
  assert(problems.length === 0, problems.join("\n     "));
  assertClean("التنقل", collected);
});

await journey("navigation-ui2", "OZK UI 2.0: التنقل بأزرار الشريط العلوي بجلسة مالك يفتح كل صفحة بلا pageerror ولا console.error", async (page) => {
  const collected = await openApp(page);
  await seedSession(page, {
    inventoryReports: TEST_STOCK_REPORT,
    customerBalanceReports: TEST_BALANCE_REPORT,
    approvedPriceItems: TEST_PRICES,
  });
  await page.waitForSelector("#ozk-topnav [data-ozk-item]", { state: "attached" });
  assert(await page.locator("#app .sidebar").isHidden(), "القائمة الجانبية ظاهرة رغم تفعيل الشريط العلوي على 1440");
  const items = await page.locator("#ozk-topnav [data-ozk-item]").evaluateAll(
    (nodes) => [...new Set(nodes.map((node) => node.dataset.ozkItem))].filter((key) => !key.startsWith("action:"))
  );
  assert(items.length >= 5, `الشريط العلوي يعرض ${items.length} مسارات فقط — يُتوقّع أكثر بجلسة مالك`);
  const problems = [];
  for (const route of items) {
    await gotoRoute(page, "overview");
    // عنصر القائمة المنسدلة يُفتح من قسمه أولاً كما يفعل المستخدم؛ والقسم ذو العنصر الواحد رابط مباشر.
    const direct = page.locator(`#ozk-topnav .ozk-tn-link[data-ozk-item='${route}']`);
    if (await direct.count()) await direct.click();
    else {
      const section = await page.locator(`#ozk-topnav [data-ozk-item='${route}']`).first()
        .evaluate((node) => node.closest(".ozk-tn-section")?.querySelector("[data-ozk-section]")?.dataset.ozkSection || "");
      if (!section) { problems.push(`${route}: لا قسم له في الشريط`); continue; }
      await page.locator(`#ozk-topnav [data-ozk-section='${section}']`).click();
      await page.locator(`#ozk-topnav .ozk-tn-menu [data-ozk-item='${route}']`).click();
    }
    const landed = await currentRoute(page);
    if (landed !== route) problems.push(`${route}: النقر أوصل إلى "${landed}"`);
    const heading = (await page.locator(".topbar h1").first().innerText().catch(() => "")).trim();
    if (!heading) problems.push(`${route}: عنوان الصفحة فارغ`);
  }
  assert(problems.length === 0, problems.join("\n     "));
  assertClean("التنقل بالشريط العلوي", collected);
});

// ===== ٦) المخزون والجرد =====
await journey("inventory", "صفحات المخزون والجرد (الأمين · المستودعات · الجرد الشهري · الجرد الذكي) تُعرض ببياناتها", async (page) => {
  const collected = await openApp(page);
  await seedSession(page, { inventoryReports: TEST_STOCK_REPORT, approvedPriceItems: TEST_PRICES });

  await gotoRoute(page, "ameen");

  assert(await page.locator(".app-shell").count() > 0, "صفحة الأمين لم تُرسم");
  // المرشّح الافتراضي «تنبيهات» يعرض النواقص وحدها، فنختار «الكل» كما يفعل
  // المستخدم — بنقر الشريحة نفسها، فيُفحَص ربط المرشّحات لا الحالة وحدها.
  await page.locator("[data-ameen-filter='all']").click();
  const shown = (await page.locator("[data-ameen-count]").innerText()).trim();
  assert(/2/.test(shown), `عدّاد المواد لا يعكس الأصناف المزروعة: "${shown}"`);
  assert(await page.locator(".inventory-row").count() >= 2,
    "صفحة المخزون لا تعرض صفوف الأصناف — انكسر مسار عرض تقرير الأمين");
  // المجموعات تُعرض داخل <details> مطوية: نفتحها كما يفعل المستخدم ثم نطالب
  // بظهور الاسم فعلاً — لا بوجوده في الترميز وحده.
  await page.locator(".inventory-list .acc-summary").first().click();
  await page.locator(".inventory-row", { hasText: "صنف اختبار" }).first().waitFor({ state: "visible", timeout: 10000 });

  for (const route of ["warehouses", "inventoryRecon", "smartInventory"]) {
    await gotoRoute(page, route);
    assert(await currentRoute(page) === route, `${route}: لم يُفتح`);
    assert(await page.locator(".app-shell, .counter-shell").count() > 0, `${route}: لم تُرسم القشرة`);
    const heading = (await page.locator(".topbar h1").first().innerText().catch(() => "")).trim();
    assert(heading.length > 0, `${route}: عنوان الصفحة فارغ`);
  }
  assertClean("المخزون والجرد", collected);
});

// ===== ٦ب) بحث أصناف الجرد الذكي على الهاتف =====
// العطل: أول حرف كان يستدعي render() على الصفحة كلها، فيُستبدل مربع البحث
// وتُهدم قائمة النتائج. يسقط التركيز وتُقفل لوحة مفاتيح الجوال، ويتوقف تشكيل
// العربية بعد الحرف الأول. الحارس يكتب عدة أحرف متتالية ثم يمرّر تشكيلاً
// (composition) ويطلب بقاء عقدة الإدخال والقائمة والتركيز كما هي.
async function readSmartSearch(page) {
  return page.evaluate(() => {
    const input = document.querySelector("[data-smart-search]");
    const list = document.querySelector("[data-smart-results], .smart-items-grid");
    return {
      focused: !!input && document.activeElement === input,
      sameInput: input?.dataset.smartSearchGeneration === "1",
      sameList: list?.dataset.smartListGeneration === "1",
      open: !!list && list.isConnected && !list.hidden && list.getClientRects().length > 0 && list.getAttribute("data-smart-results-open") === "true",
      value: input?.value ?? null,
      names: list ? [...list.querySelectorAll("h3")].map((node) => node.textContent.trim()) : [],
    };
  });
}

await journey("smart-inventory-search-focus", "بحث الجرد الذكي: القائمة تبقى مفتوحة والتركيز يبقى في المربع مع كل حرف وتشكيل العربية", async (page) => {
  const collected = await openApp(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate((payload) => {
    const appState = (0, eval)("state");
    appState.session = payload.user;
    window.__ozkSession = payload.user;
    const smart = window.SmartInventory;
    smart.state.loading = false;
    smart.state.loadedForRole = "inventory_counter";
    smart.state.lastError = "";
    smart.state.query = "";
    smart.state.filter = "all";
    smart.state.session = payload.inventory;
    (0, eval)("setRoute")("smartInventory");
  }, {
    user: {
      id: "critical-counter",
      name: "موظف جرد اختبار",
      role: "موظف جرد",
      email: "",
      accessRole: "inventory_counter",
    },
    inventory: {
      id: "critical-smart-session",
      warehouseName: "مستودع الاختبار",
      cutoffAt: "2026-09-28T08:00:00.000Z",
      status: "in_progress",
      items: [
        { id: "i1", itemKey: "k1", itemCode: "1001", itemName: "مارلبورو أحمر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 10, countState: "uncounted", rowVersion: 1 },
        { id: "i2", itemKey: "k2", itemCode: "1002", itemName: "ونستون أزرق", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 10, countState: "uncounted", rowVersion: 1 },
        { id: "i3", itemKey: "k3", itemCode: "1003", itemName: "كنت", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 10, countState: "uncounted", rowVersion: 1 },
      ],
    },
  });

  const search = page.locator("[data-smart-search]");
  await search.waitFor({ state: "visible", timeout: 10000 });
  assert(await page.locator(".smart-items-grid .smart-item").count() === 3, "قائمة أصناف الجرد لم تُفتح قبل الكتابة");
  await search.click();
  await page.evaluate(() => {
    const input = document.querySelector("[data-smart-search]");
    const list = document.querySelector("[data-smart-results], .smart-items-grid");
    input.dataset.smartSearchGeneration = "1";
    list.dataset.smartListGeneration = "1";
  });

  let typed = "";
  for (const ch of "مار") {
    typed += ch;
    await page.keyboard.type(ch);
    const snapshot = await readSmartSearch(page);
    assert(snapshot.sameInput && snapshot.focused,
      `بعد «${typed}» خرج التركيز من مربع البحث أو استُبدل المربع: ${JSON.stringify(snapshot)}`);
    assert(snapshot.sameList && snapshot.open,
      `بعد «${typed}» أُغلقت قائمة النتائج أو استُبدلت: ${JSON.stringify(snapshot)}`);
    assert(snapshot.value === typed,
      `بعد «${typed}» قيمة المربع صارت «${snapshot.value}» — الحروف لم تتراكم في نفس الحقل`);
    assert(snapshot.names.includes("مارلبورو أحمر") && !snapshot.names.includes("ونستون أزرق"),
      `بعد «${typed}» النتائج لم تتحدّث مع الإبقاء على القائمة: ${snapshot.names.join(" | ")}`);
  }
  await page.screenshot({ path: join(ARTIFACTS, "smart-inventory-search-typing.png") });

  await page.evaluate(() => {
    const input = document.querySelector("[data-smart-search]");
    input.focus();
    input.value = "";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    input.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "و" }));
    input.value = "و";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "و", isComposing: true, inputType: "insertCompositionText" }));
    input.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "ون" }));
    input.value = "ون";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "ن", isComposing: true, inputType: "insertCompositionText" }));
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ون" }));
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "ون", isComposing: false, inputType: "insertCompositionText" }));
  });
  const composed = await readSmartSearch(page);
  assert(composed.sameInput && composed.focused,
    `تشكيل العربية أسقط التركيز أو استبدل المربع: ${JSON.stringify(composed)}`);
  assert(composed.sameList && composed.open,
    `تشكيل العربية أغلق قائمة النتائج: ${JSON.stringify(composed)}`);
  assert(composed.value === "ون", `نص التشكيل لم يبقَ في المربع: «${composed.value}»`);
  assert(composed.names.includes("ونستون أزرق") && !composed.names.includes("مارلبورو أحمر"),
    `النتائج بعد التشكيل لا تطابق «ون»: ${composed.names.join(" | ")}`);
  await page.screenshot({ path: join(ARTIFACTS, "smart-inventory-search-composition.png") });
  assertClean("بحث الجرد الذكي", collected);
});

// ===== ٧) الذمم =====
await journey("balances", "صفحة الذمم تعرض أرصدة الزبائن المزروعة بلا أخطاء", async (page) => {
  const collected = await openApp(page);
  await seedSession(page, {
    customerBalanceReports: TEST_BALANCE_REPORT,
    customerMovementsReport: TEST_CASH_LEDGER
  });
  await gotoRoute(page, "balances");

  assert(await currentRoute(page) === "balances", "صفحة الذمم لم تُفتح");
  const text = await page.locator("body").innerText();
  assert(text.includes("زبون اختبار أول"), "اسم الزبون المزروع لا يظهر — انكسر عرض تقرير الأرصدة");
  assert(await page.locator(".customer-balances").count() > 0, "لوحة أرصدة الزبائن غير موجودة");

  await page.locator("details.acc-group[data-acc='balances'] > summary").click();
  await page.locator("[data-customer-details='c1']").click();
  const columns = page.locator(".customer-detail-grid article");
  await columns.nth(0).waitFor({ state: "visible", timeout: 10000 });
  const invoiceText = await columns.nth(0).innerText();
  const paymentText = await columns.nth(2).innerText();
  assert(invoiceText.includes("فاتورة: 100"), `فاتورة البيع لم تظهر في الفواتير: ${invoiceText}`);
  assert(!invoiceText.includes("2,500"), `حركة الصندوق 2500 ما زالت ضمن الفواتير: ${invoiceText}`);
  assert(paymentText.includes("دفعة: 2,500"), `الدفعة النقدية 2500 ليست في سندات القبض: ${paymentText}`);
  assert(paymentText.includes("سند صرف PDF"), `حركة الصندوق 2500 لا تُصدَّر سند صرف: ${paymentText}`);
  assert(paymentText.includes("دفعة: 40"), `سند القبض 40 سقط من العمود: ${paymentText}`);
  assert(paymentText.includes("سند قبض PDF"), `سند القبض الدائن لم يبقَ سند قبض: ${paymentText}`);
  await page.locator(".customer-detail-grid").scrollIntoViewIfNeeded();
  await page.locator(".customer-detail-grid").screenshot({ path: join(ARTIFACTS, "balances-payment-out-not-invoice.png") });
  assertClean("الذمم", collected);
});

// فاتورة فورية وصلت ولم يصل قيدها إلى الدفتر بعد (عمر 2026-11-05، فاتورة 1195): البطاقة
// تعرضها فوراً، وتتحدّث أيضاً حين يكون المؤشر في خانة البحث — دون أن تمسّ الخانة.
await journey("balances-live-invoice", "بطاقة الزبون تعرض الفاتورة الفورية قبل قيدها، وتتحدّث والمؤشر في خانة البحث", async (page) => {
  const collected = await openApp(page);
  const today = new Date().toISOString().slice(0, 10);
  const liveInvoice = (guid, number, total) => ({
    number: String(number), date: today, customerGuid: "", currency: "USD", currencyVal: 1, guid,
    total, discount: 0, payment: 0, isReturn: false, live: true,
    lines: [{ itemGuid: "", material: "صنف اختبار ألف", qty: 50, qtyUnits: 1, price: total, lineTotal: total,
      lineTotalSource: "derived", unit1: "كروز", unit2: "كرتونة", unit2Fact: 50, unit3: "", unit3Fact: 0, inputUnit: 2 }]
  });
  const invoicesReport = (invoices) => ({
    source: "ameen_customer_invoices",
    summary: { syncedAt: "2026-01-02T00:00:00.000Z", fromDate: "2026-01-01" },
    items: [{ name: "زبون اختبار أول", customerGuid: "", invoices }]
  });
  await seedSession(page, {
    customerBalanceReports: TEST_BALANCE_REPORT,
    customerMovementsReport: TEST_CASH_LEDGER,
    customerInvoicesReport: invoicesReport([liveInvoice("live-test-1", 9001, 777)])
  });
  await gotoRoute(page, "balances");
  await page.locator("details.acc-group[data-acc='balances'] > summary").click();
  await page.locator("[data-customer-details='c1']").click();
  const invoices = page.locator(".customer-detail-grid article").nth(0);
  await invoices.waitFor({ state: "visible", timeout: 10000 });
  const text = await invoices.innerText();
  assert(text.includes("فاتورة 9001: 777"), `الفاتورة الفورية لا تظهر قبل قيدها: ${text}`);
  assert(text.includes("فاتورة: 100"), `قيد الدفتر القديم سقط: ${text}`);
  assert(text.includes("2 فاتورة"), `عدد الفواتير لا يشمل الفورية: ${text}`);

  // المؤشر في خانة البحث، ثم يصل تحديث دوري: فاتورة فورية ثانية ورصيد جديد.
  const search = page.locator("[data-customer-search]");
  await search.click();
  await search.fill("زبون اختبار");
  await page.evaluate(({ report }) => {
    const state = (0, eval)("state");
    state.customerInvoicesReport = report;
    state.customerBalanceReports = [{ ...state.customerBalanceReports[0],
      items: state.customerBalanceReports[0].items.map((i) => i.key === "c1" ? { ...i, balance: 2277 } : i) }];
    (0, eval)("renderAfterPeriodicRefresh")();
  }, { report: invoicesReport([liveInvoice("live-test-2", 9002, 555), liveInvoice("live-test-1", 9001, 777)]) });
  const grid = await page.locator(".customer-detail-grid article").nth(0).innerText();
  assert(grid.includes("فاتورة 9002: 555"), `البطاقة لم تتحدّث والمؤشر في خانة البحث: ${grid}`);
  const metrics = await page.locator(".customer-detail-metrics").innerText();
  assert(metrics.includes("2,277"), `رصيد البطاقة لم يتحدّث: ${metrics}`);
  const focus = await page.evaluate(() => ({
    focused: document.activeElement?.hasAttribute("data-customer-search") === true,
    value: document.activeElement?.value
  }));
  assert(focus.focused && focus.value === "زبون اختبار", `خانة البحث فقدت التركيز أو قيمتها: ${JSON.stringify(focus)}`);

  // حين يصل القيد إلى الدفتر تختفي الفاتورة من «بالطريق» وتبقى سطراً واحداً من الدفتر.
  await page.evaluate(({ day }) => {
    const state = (0, eval)("state");
    const ledger = state.customerMovementsReport;
    state.customerMovementsReport = { ...ledger, items: [{ ...ledger.items[0], movements: [
      { date: day, debit: 555, credit: 0, notes: "", lineKind: "sale", docPrev: 2600, docNew: 3155, balance: 3155 },
      ...ledger.items[0].movements
    ] }] };
    (0, eval)("renderAfterPeriodicRefresh")();
  }, { day: today });
  const after = await page.locator(".customer-detail-grid article").nth(0).innerText();
  assert(!after.includes("فاتورة 9002"), `الفاتورة بقيت «بالطريق» بعد وصول قيدها: ${after}`);
  assert(after.includes("فاتورة: 555"), `قيد الفاتورة 555 لم يظهر من الدفتر: ${after}`);
  assert(after.includes("فاتورة 9001: 777"), `الفاتورة الأخرى بلا قيد اختفت: ${after}`);
  assert(await page.locator(".customer-detail-grid [data-action='gen-movement-doc']").count() > 0, "أزرار مستندات الدفتر غابت بعد التحديث الجزئي");
  assertClean("بطاقة الزبون الفورية", collected);
});

// ===== ٨) الفاتورة =====
await journey("sales-invoice", "الفاتورة: بحث ← اختيار صنف ← كمية ← سعر، مع صفر كتابة على الشبكة", async (page) => {
  const collected = await openApp(page);
  await seedSession(page, { approvedPriceItems: TEST_PRICES, inventoryReports: TEST_STOCK_REPORT });
  await gotoRoute(page, "sales");
  assert(await currentRoute(page) === "sales", "صفحة الفاتورة لم تُفتح");

  const search = page.locator("[data-sales-field='q'][data-sales-index='0']");
  assert(await search.count() === 1, "حقل بحث الصنف غير موجود في الفاتورة");
  await search.fill("صنف اختبار ألف");
  await page.waitForSelector("[data-sales-suggest='0'] [data-sales-pick]", { timeout: 10000 });
  await search.press("Enter"); // يعتمد أول اقتراح — نفس ما يفعله المستخدم بلا ماوس

  await pollUntil(page, () => {
    try { return !!(0, eval)("state").salesRows[0].key; } catch { return false; }
  }, { timeout: 10000, message: "Enter في حقل البحث لم يعتمد أول اقتراح — انكسر ربط الاختصار" });

  await page.fill("[data-sales-field='qty'][data-sales-index='0']", "2");
  await page.fill("[data-sales-field='price'][data-sales-index='0']", "100");

  const lineTotal = (await page.locator("[data-sales-linetotal='0']").innerText()).trim();
  const grandTotal = (await page.locator("[data-sales-total]").first().innerText()).trim();
  assert(/200/.test(lineTotal), `إجمالي السطر لم يُحسب: "${lineTotal}"`);
  assert(/200/.test(grandTotal), `إجمالي الفاتورة لم يُحسب: "${grandTotal}"`);

  // العقد الأهم في هذا المسار: تجهيز فاتورة لا يكتب شيئاً في أي مكان.
  // زر «حفظ الفاتورة» لا يُضغط إطلاقاً هنا.
  assert(collected.writeRequests.length === 0,
    `تجهيز الفاتورة أطلق طلبات كتابة: ${collected.writeRequests.join(" | ")}`);
  assertClean("الفاتورة", collected);
});

// ===== ٩) نشرة الأسعار المنشورة =====
await journey("published-bulletin", "نشرة الأسعار المنشورة وصفحة اختيار النشرات تفتحان وتعرضان محتواهما", async (page, context) => {
  const bulletinErrors = [];
  page.on("pageerror", (error) => bulletinErrors.push(String(error?.message || error)));
  await page.goto(`${BASE}/public/downloads/price-list-usd.html`, { waitUntil: "domcontentloaded" });
  const bulletinText = await page.locator("body").innerText();
  assert(bulletinText.trim().length > 200, "نشرة الدولار المنشورة تكاد تكون فارغة");
  assert(await page.locator(".price-pdf-item, tr, li").count() > 5, "النشرة المنشورة بلا صفوف أصناف");

  const indexPage = await context.newPage();
  const indexErrors = [];
  indexPage.on("pageerror", (error) => indexErrors.push(String(error?.message || error)));
  await indexPage.goto(`${BASE}/public/downloads/index.html`, { waitUntil: "domcontentloaded" });
  assert(await indexPage.locator("a[href$='.pdf'], a[href$='.html']").count() > 0,
    "صفحة اختيار النشرات بلا روابط");
  await indexPage.close();

  assert(bulletinErrors.length === 0 && indexErrors.length === 0,
    `أخطاء JavaScript في النشرات: ${[...bulletinErrors, ...indexErrors].join(" | ")}`);
});

// ===== ١٠) معاينة/تصدير النشرة: لا صفحة عنوان منفصلة ولا صفحة فارغة =====
await journey("bulletin-preview", "معاينة النشرة: الرأس والأصناف على الورقة الأولى معاً، وكل ورقة تحمل أصنافاً", async (page) => {
  const collected = await openApp(page);
  await seedSession(page, {
    inventoryReports: TEST_STOCK_REPORT,
    approvedPriceItems: TEST_PRICES,
    syriaExchangeRate: 14050,
    syriaRateConfirmed: true,
  });

  await page.evaluate(() => { window.openPricePreview(false, "dark"); });
  await page.waitForSelector(".price-preview-shell .ozk-price-list", { timeout: 15000 });

  // بنية القالب: `.ozk-price-list` مستند واحد، ورأسه `.price-list-header` خارج
  // كتل الصفحات في أعلاه، وكل `.price-list-columns` ورقةٌ مطبوعة. وكل كتلة عدا
  // أولى المستند تحمل `price-list-secondary-page` أي فاصل صفحة قسري.
  // فإذا خرجت أولى الكتل فارغة أُسقطت من الترميز، وصارت أولُ كتلة مرسومة تحمل
  // فاصلاً قسرياً — أي أن الرأس يبقى وحده على الورقة الأولى: **صفحة عنوان
  // منفصلة** يستلمها الزبون. وكتلة بلا أي مجموعة = ورقة فارغة.
  const layout = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll(".price-preview-shell .price-list-columns")];
    return {
      documents: document.querySelectorAll(".price-preview-shell .ozk-price-list").length,
      headers: document.querySelectorAll(".price-preview-shell .price-list-header").length,
      blockCount: blocks.length,
      firstBlockForcesBreak: !!blocks[0]?.classList.contains("price-list-secondary-page"),
      groupsPerBlock: blocks.map((node) => node.querySelectorAll(".price-list-group").length),
      rowsPerBlock: blocks.map((node) => node.querySelectorAll("tbody tr").length),
    };
  });

  assert(layout.documents === 1, `عدد مستندات النشرة في المعاينة = ${layout.documents}`);
  assert(layout.headers === 1, `عدد رؤوس النشرة = ${layout.headers} (يُتوقّع رأس واحد)`);
  assert(layout.blockCount > 0, "المعاينة بلا أي ورقة");
  assert(!layout.firstBlockForcesBreak,
    "أول ورقة مرسومة تبدأ بفاصل قسري — الرأس وحده على الورقة الأولى (صفحة عنوان منفصلة)");
  const emptyBlock = layout.groupsPerBlock.findIndex((count) => count === 0);
  assert(emptyBlock === -1, `الورقة رقم ${emptyBlock + 1} بلا أي مجموعة — ورقة فارغة`);
  const rowlessBlock = layout.rowsPerBlock.findIndex((count) => count === 0);
  assert(rowlessBlock === -1, `الورقة رقم ${rowlessBlock + 1} بلا أي صنف — ورقة فارغة`);
  assertClean("معاينة النشرة", collected);
});

// ===== ١١) Service Worker =====
await journey("service-worker", "الـService Worker يُسجَّل ويسيطر، والتطبيق يبقى يعمل بعد إعادة التحميل", async (page) => {
  const collected = await openApp(page);
  const registered = await page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return { supported: false };
    const registration = await navigator.serviceWorker.getRegistration();
    return { supported: true, hasRegistration: !!registration, scope: registration?.scope || "" };
  });
  assert(registered.supported, "المتصفح بلا دعم Service Worker — تعذّر الفحص");
  assert(registered.hasRegistration, "لم يُسجَّل أي Service Worker عند تحميل الصفحة");
  // النطاق الجذري هو سبب وجود الغلاف في جذر المستودع أصلاً.
  assert(registered.scope.endsWith("/"), `نطاق التسجيل ليس جذرياً: ${registered.scope}`);

  await page.reload({ waitUntil: "domcontentloaded" });
  await pollUntil(page, () => {
    try { return (0, eval)("state").loading === false; } catch { return false; }
  }, { timeout: 30000, message: "التطبيق لم يُكمل الإقلاع بعد إعادة التحميل مع SW فعّال" });
  assert(await page.locator(".app-shell").count() > 0, "التطبيق لا يُرسم بعد إعادة التحميل مع SW فعّال");
  assertClean("Service Worker", collected);
}, { serviceWorkers: "allow" });

// ===== ١٢) التفويض: المسارات المحصورة بالمالك =====
// الفجوة التي يغلقها: كل ما سبق يعمل بجلسة **مالك** واحدة، والمسارات المحصورة
// (`decision`/`command`) كانت مستثناة من قائمة الروابط العميقة «لأنها تُردّ
// عمداً» — أي أن المنع كان مُفترَضاً لا مُثبَتاً. فانهيارٌ في `canAccessRoute`
// أو في `isOwner` يفتح «قرار اليوم» و«مركز القيادة» لكل موظف بلا أي إنذار:
// لا فحص ساكن يراه، ولا مسار من الأحد عشر يمرّ بدور غير المالك أصلاً.
//
// **جدول لا سلسلة تأكيدات:** المسارات المحصورة تُقرأ من التطبيق وقت التشغيل
// (`OWNER_ONLY_ROUTES` نفسها) لا تُكتب هنا يدوياً — فأي مسار محصور يُضاف
// مستقبلاً يدخل التغطية تلقائياً بدل أن يبقى بلا اختبار حتى ينتبه أحد.
//
// حدود مقصودة: الجلسات مصطنعة محلياً (لا مصادقة حقيقية ولا حساب إنتاج)، وهذه
// طبقةُ واجهةٍ لا طبقةَ أمان — الحارس الحقيقي هو RLS وEdge Functions، ويغطّيه
// `check-owner-authorization-behavior.mjs` بتنفيذ فعلي لدوالّ الحافة.
const AUTHZ_PUBLIC_SAMPLE = ["overview", "balances", "pricing"];

// البُرُد كلها على `.invalid` (نطاق محجوز بـRFC 2606) وخارج `OWNER_EMAILS`
// عمداً: `isOwner()` يمنح الصلاحية بالبريد أيضاً لا بالدور وحده، فبريدٌ سهوٌ
// من قائمة المالكين كان سيجعل «الموظف» مالكاً ويُخضّر الاختبار كذباً.
const AUTHZ_ROLES = [
  {
    id: "owner",
    label: "المالك",
    session: { id: "authz-owner", name: "مالك اختبار", role: "المالك",
               email: "owner@example.invalid", accessRole: "owner" },
    ownerOnlyAllowed: true,
    publicAllowed: true,
    fallback: "overview",
  },
  {
    id: "employee",
    label: "موظف",
    // الدور الافتراضي لكل حساب مصادَق غير مالك (src/supabase-client.js).
    session: { id: "authz-employee", name: "موظف اختبار", role: "موظف",
               email: "employee@example.invalid", accessRole: "employee" },
    ownerOnlyAllowed: false,
    publicAllowed: true,
    fallback: "overview",
  },
  {
    id: "inventory_counter",
    label: "موظف جرد",
    // الأضيق: لا يصل إلا `smartInventory`، وملاذه الآمن هو هي لا الرئيسية.
    session: { id: "authz-counter", name: "موظف جرد اختبار", role: "موظف جرد",
               email: "", accessRole: "inventory_counter" },
    ownerOnlyAllowed: false,
    publicAllowed: false,
    fallback: "smartInventory",
  },
];

async function seedAuthzSession(page, session) {
  await page.evaluate((s) => {
    const state = (0, eval)("state");
    state.session = s;
    window.__ozkSession = s;
    (0, eval)("render")();
  }, session);
}

async function collectAuthzAccessProblems(page, role, ownerOnlyRoutes, problems) {
  for (const route of ownerOnlyRoutes) {
    const granted = await page.evaluate((r) => window.ozkCanAccessRoute?.(r), route);
    if (granted !== role.ownerOnlyAllowed) {
      problems.push(`${role.id}: canAccessRoute("${route}") أعطى ${granted} والمتوقَّع ${role.ownerOnlyAllowed}`);
    }
  }
  for (const route of AUTHZ_PUBLIC_SAMPLE) {
    const granted = await page.evaluate((r) => window.ozkCanAccessRoute?.(r), route);
    if (granted !== role.publicAllowed) {
      problems.push(`${role.id}: canAccessRoute("${route}") العام أعطى ${granted} والمتوقَّع ${role.publicAllowed}`);
    }
  }
}

async function collectAuthzRoutingProblems(page, role, ownerOnlyRoutes, problems) {
  for (const route of ownerOnlyRoutes) {
    await gotoRoute(page, route);
    const landed = await currentRoute(page);
    const expected = role.ownerOnlyAllowed ? route : role.fallback;
    if (landed !== expected) {
      problems.push(`${role.id}: setRoute("${route}") أنزل على "${landed}" والمتوقَّع "${expected}"`);
    }
    if (!role.ownerOnlyAllowed) {
      // الرفض الصامت أسوأ من الرفض: المستخدم يظن أن الزر لم يعمل.
      const notice = await page.evaluate(() => (0, eval)("state").notice);
      if (!notice || notice.type !== "error" || !String(notice.text || "").trim()) {
        problems.push(`${role.id}: رفض "${route}" بلا إشعار خطأ — رفض صامت`);
      }
    }
    // الرفض لا يجوز أن يترك الشاشة فارغة أو مكسورة.
    if (await page.locator(".app-shell").count() === 0) {
      problems.push(`${role.id}: القشرة غير مرسومة بعد محاولة "${route}"`);
    }
  }
}

async function collectAuthzNavProblems(page, role, ownerOnlyRoutes, problems) {
  // `addDecisionNav`/`addCommandNav` تحذفان العقد فعلياً عند انعدام الصلاحية،
  // فالفحص على `document` لا على `aside nav` يمسك زراً تسرّب إلى أي مكان آخر.
  await gotoRoute(page, role.fallback);
  for (const route of ownerOnlyRoutes) {
    const count = await page.locator(`[data-route='${route}']`).count();
    if (role.ownerOnlyAllowed && count === 0) {
      problems.push(`${role.id}: زر "${route}" غائب رغم الصلاحية`);
    }
    if (!role.ownerOnlyAllowed && count > 0) {
      problems.push(`${role.id}: زر "${route}" ظاهر (${count}) رغم انعدام الصلاحية`);
    }
  }
}

await journey("authorization", "التفويض: المسارات المحصورة بالمالك مرفوضة فعلياً لغير المالك (ثلاثة أدوار)", async (page) => {
  const collected = await openApp(page);

  // مصدر الحقيقة هو التطبيق نفسه، لا نسخة في ملف الاختبار تتقادم بصمت.
  const ownerOnlyRoutes = await page.evaluate(() => {
    try { return Array.from((0, eval)("OWNER_ONLY_ROUTES")); } catch { return []; }
  });
  assert(ownerOnlyRoutes.length > 0,
    "تعذّر قراءة OWNER_ONLY_ROUTES من التطبيق — هل تغيّر اسم الثابت أو نطاقه؟");

  const problems = [];
  for (const role of AUTHZ_ROLES) {
    await seedAuthzSession(page, role.session);
    await collectAuthzAccessProblems(page, role, ownerOnlyRoutes, problems);
    await collectAuthzRoutingProblems(page, role, ownerOnlyRoutes, problems);
    await collectAuthzNavProblems(page, role, ownerOnlyRoutes, problems);
  }

  assert(problems.length === 0, problems.join("\n     "));
  assert(collected.writeRequests.length === 0,
    `سيناريو التفويض أطلق طلبات كتابة: ${collected.writeRequests.join(" | ")}`);
  assertClean("التفويض", collected);
});

// ===== ١٣) الرابط العميق لا يمنح صلاحية =====
// مسار منفصل عمداً: هذا يفحص الإقلاع نفسه بعنوان يحمل مساراً محصوراً، وهو ما
// لا يمكن فحصه داخل الرحلة السابقة لأن الجلسة تُزرع بعد الإقلاع.
await journey("owner-only-deep-link", "الرابط العميق إلى مسار محصور لا يُنزل عليه أحداً ولا يكسر الإقلاع", async (page, context) => {
  const ownerOnlyRoutes = ["decision", "command"];
  const problems = [];
  for (const route of ownerOnlyRoutes) {
    const routePage = await context.newPage();
    try {
      const collected = await openApp(routePage, { search: `?route=${route}` });
      const landed = await routePage.evaluate(() => (0, eval)("state").route);
      // `initialRoute()` تُقيَّم أثناء تنفيذ app.js، قبل أن تُضيف الوحدتان
      // مسارَيهما إلى allowedRoutes — فالعنوان وحده لا يفتح مساراً محصوراً.
      if (ownerOnlyRoutes.includes(landed)) {
        problems.push(`?route=${route}: الإقلاع أنزل على "${landed}" — العنوان وحده منح مساراً محصوراً`);
      }
      if (await routePage.locator(".app-shell").count() === 0) {
        problems.push(`?route=${route}: لم تُرسم القشرة`);
      }
      if (collected.pageErrors.length) problems.push(`?route=${route}: ${collected.pageErrors.join(" | ")}`);
      if (collected.consoleErrors.length) problems.push(`?route=${route}: console.error — ${collected.consoleErrors.join(" | ")}`);
      if (collected.writeRequests.length) problems.push(`?route=${route}: طلبات كتابة — ${collected.writeRequests.join(" | ")}`);
    } finally {
      await routePage.close();
    }
  }
  assert(problems.length === 0, problems.join("\n     "));
});

// ===== ١٤) موظف الجرد يعدّل صنفاً عدّه قبل إغلاق الجلسة =====
// الواجهة فقط: الحفظ يُستبدل محلياً فلا يغادر طلباً. حكم السيرفر في
// scripts/check-smart-inventory.mjs وهجرة self_correction.
await journey("smart-inventory-correct", "موظف الجرد يفتح صنفاً عدّه ويعدّل الكمية والحالة قبل إغلاق الجلسة", async (page) => {
  const collected = await openApp(page);
  await page.evaluate(() => {
    const session = {
      id: "crit-counter", name: "موظف جرد اختبار", role: "موظف جرد",
      email: "", accessRole: "inventory_counter"
    };
    const appState = (0, eval)("state");
    appState.session = session;
    window.__ozkSession = session;
    const si = window.SmartInventory;
    si.state.loadedForRole = "inventory_counter";
    si.state.loading = false;
    si.state.editingItemId = "";
    si.state.session = {
      id: "sess-crit",
      status: "in_progress",
      warehouseName: "مستودع الاختبار",
      cutoffAt: "2026-09-28T05:00:00.000Z",
      items: [
        {
          id: "own", itemKey: "own", itemCode: "11", itemName: "صنف الموظف",
          unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 10,
          countState: "counted", unit1Qty: 4, unit2Qty: 0, damagedUnit1Qty: 0,
          countedByMe: true, countedByDisplayName: "موظف جرد اختبار",
          countedAt: "2026-09-28T06:00:00.000Z", recountRequested: false,
          rowVersion: 3, claimedByMe: false
        },
        {
          id: "other", itemKey: "other", itemCode: "22", itemName: "صنف الزميل",
          unit1Name: "كروز", unit2Factor: 1, countState: "counted", unit1Qty: 9,
          unit2Qty: 0, damagedUnit1Qty: 0, countedByMe: false,
          countedByDisplayName: "عثمان", recountRequested: false,
          rowVersion: 1, claimedByMe: false
        }
      ]
    };
    window.__siSaves = [];
    const store = window.tobaccoData;
    store.claimSmartInventoryItem = async () => ({ ok: true, code: "claimed" });
    store.saveSmartInventoryItem = async (entry) => {
      window.__siSaves.push(entry);
      return { ok: true, code: "saved", attemptKind: "self_correction" };
    };
    store.getSmartInventoryCounterSession = async () => {
      const live = window.SmartInventory.state.session;
      const last = window.__siSaves.at(-1);
      const own = live.items.find((item) => item.id === "own");
      if (own && last && last.itemId === "own") {
        own.countState = last.countState;
        own.unit1Qty = last.unit1Qty;
        own.unit2Qty = last.unit2Qty;
        own.damagedUnit1Qty = last.damagedUnit1Qty;
        own.rowVersion = (own.rowVersion || 0) + 1;
        own.countedByMe = true;
      }
      return live;
    };
    (0, eval)("setRoute")("smartInventory");
  });

  const ownQty = page.locator('[data-smart-qty="unit1Qty"][data-item-id="own"]');
  const otherQty = page.locator('[data-smart-qty="unit1Qty"][data-item-id="other"]');
  assert(await ownQty.isDisabled(), "صنف الموظف كان قابلاً للكتابة قبل فتح التعديل");
  assert(await otherQty.isDisabled(), "صنف الزميل لم يبقَ مقفلاً");
  assert(await page.locator('[data-smart-edit="own"]').count() === 1, "زر تعديل الصنف غائب عن صنف الموظف");
  assert(await page.locator('[data-smart-edit="other"]').count() === 0, "ظهر زر تعديل على صنف موظف آخر");
  assert((await page.locator("body").innerText()).includes("عثمان"), "قفل صنف الزميل لا يسمّي من عدّه");

  await page.locator('[data-smart-edit="own"]').click();
  await page.locator('[data-smart-edit-cancel="own"]').waitFor();
  await page.locator('[data-smart-edit-cancel="own"]').click();
  assert(await ownQty.isDisabled(), "إلغاء التعديل لم يُعد قفل الصنف");

  await page.locator('[data-smart-edit="own"]').click();
  await page.locator('[data-smart-save="own"]').waitFor();
  assert(!(await ownQty.isDisabled()), "فتح التعديل لم يفعّل خانة الكمية");
  await ownQty.fill("7");
  await page.locator('[data-smart-qty="unit2Qty"][data-item-id="own"]').fill("1");
  await page.locator('[data-smart-qty="damagedUnit1Qty"][data-item-id="own"]').fill("2");
  await page.locator('[data-smart-state][data-item-id="own"]').selectOption("damaged");
  await page.locator('[data-smart-save="own"]').click();
  await pollUntil(page, () => {
    const saves = window.__siSaves || [];
    return saves.length === 1 && saves[0].countState === "damaged" && saves[0].unit1Qty === 7;
  }, { message: "حفظ التعديل لم يرسل الحالة تالف والكمية 7" });
  const saved = await page.evaluate(() => window.__siSaves[0]);
  assert(saved.unit2Qty === 1 && saved.damagedUnit1Qty === 2 && saved.expectedVersion === 3,
    `حمولة التعديل ناقصة: ${JSON.stringify(saved)}`);
  assert((await page.locator("body").innerText()).includes("حُفظ تعديل الصنف على السيرفر."),
    "لم تظهر رسالة حفظ التعديل");
  assert(await ownQty.isDisabled(), "بعد الحفظ بقيت الخانة مفتوحة");

  await page.locator('[data-smart-edit="own"]').click();
  await page.locator('[data-smart-state][data-item-id="own"]').selectOption("not_found");
  await ownQty.fill("0");
  await page.locator('[data-smart-qty="unit2Qty"][data-item-id="own"]').fill("0");
  await page.locator('[data-smart-qty="damagedUnit1Qty"][data-item-id="own"]').fill("0");
  await page.locator('[data-smart-save="own"]').click();
  await pollUntil(page, () => {
    const saves = window.__siSaves || [];
    return saves.length === 2 && saves[1].countState === "not_found" && saves[1].unit1Qty === 0 && saves[1].expectedVersion === 4;
  }, { message: "تعديل «غير موجود» لم يُحفظ بكمية صفر ونسخة الصف التالية" });
  const second = await page.evaluate(() => window.__siSaves[1]);
  assert(second.unit2Qty === 0 && second.damagedUnit1Qty === 0,
    `حالة غير موجود حملت كمية: ${JSON.stringify(second)}`);

  await page.evaluate(() => {
    window.SmartInventory.state.session.status = "completed";
    window.SmartInventory.state.editingItemId = "";
    (0, eval)("render")();
  });
  assert(await page.locator("[data-smart-edit]").count() === 0, "الجلسة المغلقة ما زالت تعرض التعديل");
  assert(await ownQty.isDisabled(), "الجلسة المغلقة تركت الكمية قابلة للكتابة");
  assert(collected.writeRequests.length === 0, `التعديل أطلق طلباً شبكياً: ${collected.writeRequests.join(" | ")}`);
  assertClean("تعديل الجرد", collected);
});

// ===== إغلاق الجرد الذكي: الفراغ يُحفظ صفراً بعد التأكيد =====
await journey("smart-inventory-blank-zero", "إغلاق الجرد يحتسب الخانة الفارغة صفراً بعد التأكيد ولا يمس الكمية المكتوبة", async (page) => {
  const collected = await openApp(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const dialogs = [];
  let dialogMode = "dismiss";
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    if (dialogMode === "accept") await dialog.accept();
    else await dialog.dismiss();
  });

  await page.evaluate(() => {
    const items = [
      { id: "saved-1", itemKey: "k1", itemCode: "101", itemName: "صنف محفوظ", unit1Name: "كروز", unit2Name: "", unit2Factor: 1, countState: "counted", unit1Qty: 4, unit2Qty: 0, damagedUnit1Qty: 0, rowVersion: 2, countedByDisplayName: "أمين", countedAt: "2026-09-28T08:00:00Z", recountRequested: false, claimedByMe: false },
      { id: "blank-1", itemKey: "k2", itemCode: "102", itemName: "صنف فارغ أول", unit1Name: "كروز", unit2Name: "", unit2Factor: 1, countState: "uncounted", rowVersion: 1, recountRequested: false, claimedByMe: false },
      { id: "blank-2", itemKey: "k3", itemCode: "103", itemName: "صنف فارغ ثان", unit1Name: "كروز", unit2Name: "", unit2Factor: 1, countState: "uncounted", rowVersion: 5, recountRequested: false, claimedByMe: false },
      { id: "typed-1", itemKey: "k4", itemCode: "104", itemName: "صنف بكمية", unit1Name: "كروز", unit2Name: "", unit2Factor: 1, countState: "uncounted", rowVersion: 7, recountRequested: false, claimedByMe: false }
    ];
    const inventorySession = { id: "sess-1", warehouseName: "مستودع الاختبار", status: "in_progress", cutoffAt: "2026-09-28T05:00:00Z", items };
    window.__smartSaves = [];
    window.__smartCompleted = 0;
    const store = window.tobaccoData;
    store.listSmartInventoryWarehouses = async () => [{ warehouseKey: "w1", warehouseName: "مستودع الاختبار", totalItems: 4, countedItems: 1, status: "in_progress", sessionId: "sess-1" }];
    store.getSmartInventoryCounterSession = async () => JSON.parse(JSON.stringify(inventorySession));
    store.startOrJoinSmartInventory = async () => JSON.parse(JSON.stringify(inventorySession));
    store.claimSmartInventoryItem = async () => ({ ok: true, code: "claimed" });
    store.saveSmartInventoryItem = async (input) => {
      window.__smartSaves.push(input);
      const item = inventorySession.items.find((row) => row.id === input.itemId);
      if (item && item.countState === "uncounted") {
        item.countState = input.countState;
        item.unit1Qty = input.unit1Qty;
        item.unit2Qty = input.unit2Qty;
        item.damagedUnit1Qty = input.damagedUnit1Qty;
        item.rowVersion = Number(item.rowVersion || 0) + 1;
        item.countedByDisplayName = "موظف جرد اختبار";
        item.countedAt = "2026-09-28T09:00:00Z";
      }
      return { ok: true, code: "saved" };
    };
    store.completeSmartInventorySession = async () => {
      window.__smartCompleted += 1;
      inventorySession.status = "completed";
      return { ok: true, code: "completed" };
    };
    window.SmartInventory.reset();
    const state = (0, eval)("state");
    state.session = { id: "counter-1", name: "موظف جرد اختبار", role: "موظف جرد", email: "", accessRole: "inventory_counter" };
    window.__ozkSession = state.session;
    (0, eval)("setRoute")("smartInventory");
  });

  await pollUntil(page, () => !!document.querySelector("[data-smart-warehouse]"), { message: "قائمة مستودعات الجرد لم تظهر" });
  await page.locator("[data-smart-warehouse]").click();
  await pollUntil(page, () => !!document.querySelector("[data-smart-complete]"), { message: "جلسة الجرد لم تُفتح" });
  assert((await page.locator("body").innerText()).includes("عند إغلاق الجرد تُحتسب صفراً بعد التأكيد"), "نص الخانة الفارغة لا يشرح أن الصفر يتم عند الإغلاق");
  const finishBox = await page.locator("[data-smart-complete]").boundingBox();
  assert(finishBox && finishBox.x >= 0 && finishBox.x + finishBox.width <= 390, "زر الإغلاق يخرج عن عرض شاشة الجوال");

  await page.locator('[data-smart-item-card="typed-1"] [data-smart-qty="unit1Qty"]').fill("3");
  await page.locator("[data-smart-complete]").click();
  await pollUntil(page, () => {
    const panel = document.querySelector(".message-panel.error");
    return !!(panel && panel.textContent.includes("لم يُحتسب أي صنف فارغ صفراً"));
  }, { message: "كتابة كمية لم تمنع تصفير بقية الأصناف" });
  assert(dialogs.length === 0, "ظهر تأكيد التصفير رغم وجود كمية مكتوبة لم تُحفظ");
  const blockedSaves = await page.evaluate(() => window.__smartSaves.length);
  assert(blockedSaves === 0, "حُفظت أصفار رغم وجود كمية مكتوبة");

  await page.locator('[data-smart-item-card="typed-1"] [data-smart-qty="unit1Qty"]').fill("");
  await page.locator("[data-smart-complete]").click();
  assert(dialogs.length === 1 && dialogs[0].includes("3 أصناف بلا كمية") && dialogs[0].includes("ستُحتسب") && dialogs[0].includes("صفراً") && !dialogs[0].includes("3 صنفاً"), `نص التأكيد غير المتوقع: ${dialogs.join(" | ")}`);
  const afterDismiss = await page.evaluate(() => ({ saves: window.__smartSaves.length, completed: window.__smartCompleted }));
  assert(afterDismiss.saves === 0 && afterDismiss.completed === 0, "إلغاء التأكيد حفظ أصفاراً أو أغلق الجرد");

  dialogMode = "accept";
  await page.locator("[data-smart-complete]").click();
  await pollUntil(page, () => window.__smartCompleted === 1, { message: "لم يُغلق الجرد بعد قبول التأكيد" });
  const outcome = await page.evaluate(() => ({
    saves: window.__smartSaves,
    completed: window.__smartCompleted,
    notice: document.querySelector(".message-panel.success")?.textContent || ""
  }));
  assert(outcome.saves.length === 3, `عدد الأصناف المصفَّرة ${outcome.saves.length} والمتوقع 3`);
  assert(outcome.saves.every((row) => row.countState === "zero" && row.unit1Qty === 0 && row.unit2Qty === 0 && row.damagedUnit1Qty === 0 && row.requestId), "حفظ الفراغ لم يطابق صفر فعلي");
  assert(!outcome.saves.some((row) => row.itemId === "saved-1"), "صنف محفوظ بكمية تغيّر عند الإغلاق");
  const versions = Object.fromEntries(outcome.saves.map((row) => [row.itemId, row.expectedVersion]));
  assert(versions["blank-1"] === 1 && versions["blank-2"] === 5 && versions["typed-1"] === 7, `نسخ الصفوف المرسلة غير مطابقة: ${JSON.stringify(versions)}`);
  assert(outcome.notice.includes("3 أصناف") && outcome.notice.includes("حُسبت") && outcome.notice.includes("صفراً") && !outcome.notice.includes("3 صنفاً"), `رسالة النجاح لا تذكر الأصفار: ${outcome.notice}`);
  assert((await page.locator("[data-smart-complete]").innerText()).includes("الجرد مكتمل"), "الجلسة لم تظهر مكتملة بعد الإغلاق");
  assertClean("إغلاق الجرد", collected);
});

// ===== شهادة العزل الشبكي =====
// كل ما تجاوز توجيه الصفحة انتهى عند الوكيل المحلي في هذه العملية. نطبع ما
// حاول الخروج (دليلٌ لا ادّعاء)، ونُفشل الفحص إن قصد وجهةً غير متوقَّعة —
// فتسريبٌ جديد لا يمرّ لمجرد أنه صامت.
// مضيفات يقصدها التطبيق فعلاً وهي مقطوعة عمداً. المقارنة بلاحقة اسم المضيف
// المستخرَج، لا بمطابقة السطر — فلا تمرّ وجهة جديدة بحيلة صياغة.
const EXPECTED_ESCAPE_HOSTS = ["supabase.co", "rollbar.com", "sentry.io", "sentry-cdn.com", "fonts.googleapis.com", "fonts.gstatic.com"];
const isExpectedHost = (host) => EXPECTED_ESCAPE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
const unexpectedEscapes = escapeAttempts.filter((entry) => !isExpectedHost(entry.host));

if (escapeAttempts.length) {
  const counts = new Map();
  for (const entry of escapeAttempts) {
    const label = `${entry.kind} ${entry.target}`;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  console.log("\nطلبات تجاوزت توجيه الصفحة وانتهت عند الوكيل المحلي (لم تغادر الجهاز):");
  for (const [label, count] of counts) console.log(`   • ${label}${count > 1 ? ` ×${count}` : ""}`);
  console.log("   (هذه هي ثغرة Service Worker التي رصدها Codex — الوكيل هو ما يوقفها فعلياً.)");
}
if (unexpectedEscapes.length) {
  const detail = unexpectedEscapes.map((entry) => `${entry.kind} ${entry.target}`).join(" | ");
  failures.push({ id: "network-isolation", name: "العزل الشبكي: لا وجهة خارجية غير متوقَّعة", message: detail });
  console.error(`  ❌ العزل الشبكي: وجهات غير متوقَّعة — ${detail}`);
} else {
  passed += 1;
  console.log(`  ✅ العزل الشبكي: ${escapeAttempts.length} محاولة خروج، كلها انتهت عند الوكيل المحلي ولا وجهة غير متوقَّعة`);
}

// ===== النتيجة =====
await chromiumBrowser.close();
server.close();
proxySink.close();

if (failures.length) {
  console.error(`\n✗ فشل ${failures.length} من المسارات الحرجة:`);
  for (const failure of failures) console.error(`   • ${failure.name}`);
  console.error(`\nالآثار واللقطات: ${ARTIFACTS}`);
  process.exit(1);
}
console.log(`\n✓ كل المسارات الحرجة نجحت (${passed} مساراً).`);
