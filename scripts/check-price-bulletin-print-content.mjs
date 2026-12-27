// حارس محتوى نسخة الطباعة: **ما يظهر في المعاينة يجب أن يكون داخل الورق فعلاً.**
//
// العطل الذي يغلقه (نشرة الليرة، بلاغ إنتاجي):
//   المعاينة تعرض كل المجموعات والأصناف، وعند «حفظ / مشاركة PDF» تخرج الورقة
//   بالرأس وحده بلا أي صنف. السبب الجذري كان «كتلة إنقاذ الصفحة الأولى» في
//   packGroupsIntoBalancedPages: كانت تُعيد تعبئة الصفحة الأولى بميزانية
//   **الورقة الكاملة** متى خرجت مستغلّة أقل من نصف ميزانيتها المخفَّضة، ثم
//   يُركَّب الرأس (~156px) فوق كتلة بارتفاع ورقة كاملة — فتتجاوز الكتلة حدّ
//   الورقة. كروم يُجزّئها (ورقة زائدة ومحتوى مشطور)، وسفاري يدفعها كاملةً إلى
//   الورقة التالية بينما `.ozk-price-list{overflow:hidden}` يقصّ ما خرج، فيصل
//   الزبون ملف فيه الرأس وحده.
//
// لماذا لم ترصده الحراس القائمة: `check-price-bulletin-item-coverage.mjs` يقارن
// أسماء الأصناف داخل **الترميز** (DOM)، و`check-price-bulletin-export-integrity.mjs`
// يعدّ صفحات الملف ويقيس الخلفية. الترميز كان سليماً وعدد الصفحات مطابقاً —
// والأصناف مع ذلك خارج الورق. لذلك يقرأ هذا الحارس **نص ملف PDF نفسه**
// (عبر خرائط /ToUnicode) ويطالب بوجود كل اسم مجموعة وكل اسم صنف داخله.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, normalize, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8"
};
const server = createServer((req, res) => {
  const clean = decodeURIComponent(String(req.url || "/").split("?")[0]);
  let target = normalize(join(root, clean === "/" ? "/index.html" : clean));
  if (!target.startsWith(root) || !existsSync(target) || statSync(target).isDirectory()) target = join(root, "index.html");
  res.setHeader("Content-Type", TYPES[extname(target)] || "application/octet-stream");
  createReadStream(target).pipe(res);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const BASE = `http://127.0.0.1:${server.address().port}`;

let failed = 0;
const check = (name, condition, detail) => {
  if (condition) console.log(`  ✅ ${name}`);
  else { failed += 1; console.error(`  ❌ ${name}\n     ${detail}`); }
};

// تأكيدٌ يعتمد على **شكل الحروف** داخل الملف، فيلزمه خط النشرة: بلا الخط تُرسم
// السلسلة الاحتياطية، وهي تختلف بين الأنظمة وقد لا تحمل محارف عربية أصلاً —
// فتفشل المطابقة لسببٍ يخصّ النظام لا الكود. وربطُ بوابةٍ إلزامية بالوصول إلى
// Google Fonts يستبدل بعطلٍ بيئي عطلاً شبكياً (ملاحظة Codex P1 على 1aa1a6f).
//
// **لكن التعليق وحده يفتح ثغرة**: تشغيلٌ بلا شبكة كان سيمرّ حتى لو أُخفي كل نصّ
// الأصناف من الورق (ملاحظة Codex P1 على 3333ecf). لذلك لا يُعلَّق شيء إلا وله
// بديلٌ **مستقلّ عن شكل الحروف** يبقى مفروضاً دائماً، ويُعلَن في كل سيناريو:
//   · كل صفٍّ متوقَّع موجود نصّاً في مستند الطباعة (يرصد الحذف والتشويه)؛
//   · وكمّ النصّ المرسوم على كل ورقة يوازي ما خُطِّط لها (يرصد ما لم يصل الورق).
const SKIP_NOTE = "خط النشرة غير متاح (شبكة) — المطابقة الحرفية معلَّقة، والبديل المستقلّ عن الخط مفروض";
let skipped = 0;
const checkWithFont = (fontReady, name, condition, detail) => {
  if (!fontReady) { skipped += 1; console.log(`  ⏭️  ${name} — ${SKIP_NOTE}`); return; }
  check(name, condition, detail);
};

// صفوف مستند الطباعة كما هي في الترميز — **مطابقة صفٍّ كامل، لا احتواء نصّي**
// (مستقلّة عن الخط تماماً). القارئ ومبرّراته في scripts/lib/markup-rows.mjs:
// يُحلَّل الترميز بمحلّل HTML حقيقي لا بـregex، لأن حذف الوسوم بتعبير نمطي
// يمرّ مرّةً واحدة كان يُسقط صفوفاً سليمة (الكيانات، سمة فيها قوس إغلاق)
// ويُمرّر نصّاً ليس على الورق (تعليقات، وسم مشطور يلتحم) — وهو ما ترصده
// قاعدة CodeQL js/incomplete-multi-character-sanitization.

// ===== قراءة نص PDF =====
// القارئ نفسه يعيش في وحدة مشتركة كي يستعمله حارس توزيع الصفحة الأولى بنفس
// الصرامة حرفياً — راجع scripts/lib/price-bulletin-pdf-text.mjs لشرح آلية
// القراءة ولسلسلة ملاحظات Codex التي شدّدت المطابقة.
import {
  pdfPageLines, normalizeArabic, lineText, printedRow, printedGroup
} from "./lib/price-bulletin-pdf-text.mjs";
import { prepareBulletinFont } from "./lib/bulletin-font-ready.mjs";
import { createMarkupRowReader } from "./lib/markup-rows.mjs";

// ===== بيانات بشكل بيانات الإنتاج =====
const raw = JSON.parse(readFileSync(resolve(root, "scripts/price-data.json"), "utf8"));
const ITEMS = raw.map((r) => ({
  key: r.item_key, name: r.name, groupName: r.group,
  stockQty: (r.unitFactor || 50) * 8,
  unit1Name: r.unit1 || "كروز", unit2Name: r.unit || "كرتونة", unit2Factor: r.unitFactor || 50
}));
const PRICES = raw.map((r) => ({
  itemKey: r.item_key, unit1Name: r.unit1 || "كروز", unit2Name: r.unit || "كرتونة",
  unit2Factor: r.unitFactor || 50, unit2Price: r.usd,
  pricePayload: { retail: { price: r.usd } }, updatedAt: "2026-08-31T00:00:00.000Z"
}));

const A4_HEIGHT_PX = 297 / 25.4 * 96;
const browser = await chromium.launch();
const { rowsMissingFromMarkup } = createMarkupRowReader(browser);

async function bootApp(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, bypassCSP: true, serviceWorkers: "block" });
  const page = await context.newPage();
  // نافذة bulletin_hidden_items_feed العامة وحدها تُجاب بنجاح (بلا أصناف مخفية) —
  // هذا الفحص يختبر محتوى النشرة المطبوع لا منطق الإخفاء (له فحصه الخاص الناجح
  // في check-bulletin-visibility-ui.mjs)، وبقية نداءات Supabase تبقى محجوبة.
  // بلا هذا السطر: buildBulletinDataset يحجب النشرة فعلياً (fail-safe مقصود عند
  // تعذّر قراءة الإخفاء بلا نسخة محلية صالحة) فيعيد نتيجة بلا `dataset`، فلا يفتح
  // openPricePreview المعاينة إطلاقاً ويتجمّد الفحص بانتظار زر لن يظهر.
  await page.route("**://*.supabase.co/**", (route) => {
    if (route.request().url().includes("bulletin_hidden_items_feed")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    }
    return route.abort();
  });
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.buildBulletinDataset === "function", null, { timeout: 20000 });
  await page.evaluate(({ items, prices }) => {
    const state = (0, eval)("state");
    const reports = [{ items, summary: { syncedAt: "2026-08-31T00:00:00.000Z" } }];
    window.tobaccoData.isConfigured = () => false;
    window.tobaccoData.listInventoryReports = async () => reports;
    window.tobaccoData.listApprovedPriceItems = async () => prices;
    window.tobaccoData.getSyriaExchangeRate = async () => 14050;
    window.tobaccoData.setSyriaExchangeRate = async (v) => Number(v);
    state.inventoryReports = reports;
    state.approvedPriceItems = prices;
    state.syriaExchangeRate = 14050;
    state.syriaRateConfirmed = true;
  }, { items: ITEMS, prices: PRICES });
  // **كل سيناريو يبني ترميزه من `bulletinRenderPlan`، وهو يختم قرار الخط على
  // الترميز.** فإن لم يجهز الخط هنا وُسم الترميز بالسلسلة الاحتياطية، وهي تختلف
  // بين الأنظمة وقد لا تُشكّل العربية على لينكس — فتفشل مطابقة النصّ لسببٍ يخصّ
  // النظام لا الكود. المستخدم الحقيقي ينتظره، فينتظره الحارس.
  // خط النشرة يقرّر شكل المطابقة: الترميز يُبنى من `bulletinRenderPlan` وهو
  // يختم قرار الخط عليه، فبلا الخط يُوسم بالسلسلة الاحتياطية — وهي تختلف بين
  // الأنظمة وقد لا تُشكّل العربية على لينكس، فتصير المطابقة النصّية قياساً
  // للنظام لا للكود. ننتظره كما ينتظره المستخدم، ونُرجع النتيجة بدل أن نرمي:
  // بوابةٌ إلزامية لا يجوز أن تسقط لانقطاع شبكة (راجع prepareBulletinFont).
  const fontReady = await prepareBulletinFont(page);
  return { context, page, fontReady };
}

// يطبع مستند تصدير جاهزاً ويُرجع نصّ كل ورقة + هندسة كتل الصفحات.
async function printDocument(documentHtml) {
  const context = await browser.newContext({ viewport: { width: 794, height: 1123 }, bypassCSP: true, serviceWorkers: "block" });
  const page = await context.newPage();
  await page.route(`${BASE}/__print`, (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: documentHtml }));
  await page.goto(`${BASE}/__print`, { waitUntil: "networkidle" });
  await page.emulateMedia({ media: "print" });
  const geometry = await page.evaluate(() => {
    const section = document.querySelector(".ozk-price-list");
    const top = section.getBoundingClientRect().top;
    const blocks = [...document.querySelectorAll(".price-list-columns")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: +(rect.top - top).toFixed(2), bottom: +(rect.bottom - top).toFixed(2), height: +rect.height.toFixed(2) };
    });
    // **كل صفٍّ مخطَّط يجب أن يُرسم فعلاً على الورق.** بلا خط النشرة تتعذّر مطابقة
    // النصّ، وحينها لا يكفي وجود الاسم في الترميز: انحدارُ طباعةٍ مثل
    // `display:none` يُبقي الأسماء بلا رسم. ولا يكفي صندوقُ التخطيط وحده:
    // `visibility:hidden` أو `opacity:0` يُبقيان الصندوق كاملاً ولا يُرسم شيء
    // (ملاحظتا Codex P1 على 3468f90 و34e7874). فنسأل المتصفح نفسه عن الظهور
    // عبر `checkVisibility`، ونُكمل بفحص صريح للخاصّيتين حيث لا تتوفّر.
    const rows = [...section.querySelectorAll("tbody tr")];
    const unrenderedRows = rows.filter((tr) => {
      const rect = tr.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) return true;
      if (typeof tr.checkVisibility === "function"
        && !tr.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })) {
        return true;
      }
      for (let node = tr; node && node !== document.documentElement; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return true;
      }
      return false;
    }).length;
    return { blocks, renderedRowCount: rows.length, unrenderedRows };
  });
  const pdf = await page.pdf({
    format: "A4", printBackground: true, preferCSSPageSize: true,
    margin: { top: "0", bottom: "0", left: "0", right: "0" }
  });
  await context.close();
  return { pages: pdfPageLines(pdf), geometry: geometry.blocks, rowPaint: geometry, bytes: pdf.length };
}

// أول كتلة أعمدة تعيش تحت الرأس على **نفس الورقة**، فحدّها هو حدّ الورقة
// الأولى؛ وكل كتلة تالية تبدأ ورقتها بفاصل قسري فحدّها ارتفاع ورقة كاملة.
function blocksOverflowingTheirPage(geometry) {
  return geometry
    .map((block, index) => ({ index, over: +((index === 0 ? block.bottom : block.height) - A4_HEIGHT_PX).toFixed(2) }))
    .filter((row) => row.over > 0.5);
}

// ===== 1) مسار التصدير الفعلي: زر «حفظ / مشاركة PDF» =====
// نلتقط المستند من **إطار الطباعة الذي يبنيه الزر نفسه**، لا من المعاينة.
for (const sc of [
  { label: "نشرة الليرة (مفرق) — داكن", useSyria: true, theme: "dark", vw: 1440, vh: 900 },
  { label: "نشرة الليرة (مفرق) — فاتح", useSyria: true, theme: "light", vw: 1440, vh: 900 },
  { label: "نشرة الدولار (جملة) — داكن", useSyria: false, theme: "dark", vw: 1440, vh: 900 },
  { label: "نشرة الليرة على هاتف 390px", useSyria: true, theme: "dark", vw: 390, vh: 844 }
]) {
  const { context, page, fontReady } = await bootApp(sc.vw, sc.vh);
  await page.evaluate((sc) => {
    (0, eval)("state").syriaRateConfirmed = true;
    window.openPricePreview(sc.useSyria, sc.theme);
  }, sc);
  await page.waitForSelector("[data-action='export-price-preview']", { timeout: 10000 });
  // التصدير يختم قرار الخط على الترميز، والسلسلة الاحتياطية قد لا تُشكّل العربية
  // على بعض الأنظمة — فننتظر خط النشرة كما ينتظره المستخدم الحقيقي، ونُصرّح به
  // شرطاً بدل أن تفشل المطابقة لسببٍ يخصّ النظام لا الكود.
  // هويات ما يراه المستخدم على الشاشة قبل الضغط.
  const expected = await page.evaluate(() => ({
    rows: [...document.querySelectorAll(".price-preview-scroll .ozk-price-list tbody tr")].map((tr) => ({
      name: tr.querySelector("td.name").textContent.trim(),
      unit: tr.querySelector(".price-unit")?.textContent.trim() || "",
      price: tr.querySelector(".price-value").textContent.trim()
    })),
    groups: [...document.querySelectorAll(".price-preview-scroll .ozk-price-list .price-list-group")].map((g) => ({
      name: g.querySelector(".price-list-group-name").textContent.trim(),
      count: g.querySelector(".price-list-group-count, .price-list-group-part").textContent.trim()
    })),
    pageCount: Number((document.querySelector(".price-preview-titles p")?.textContent.match(/(\d+)\s*صفحة/) || [])[1] || 0)
  }));

  await page.click("[data-action='export-price-preview']");
  await page.waitForFunction(() => Boolean(document.querySelector("iframe[data-print-frame]")), null, { timeout: 10000 });
  const documentHtml = await page.evaluate(() =>
    document.querySelector("iframe[data-print-frame]").getAttribute("srcdoc"));
  await context.close();

  check(`${sc.label}: زر التصدير ينتج مستند طباعة فعلياً`,
    typeof documentHtml === "string" && documentHtml.includes("ozk-price-list"),
    `طول المستند = ${documentHtml ? documentHtml.length : "لا شيء"}`);

  const printed = await printDocument(documentHtml);
  const text = printed.pages;

  check(`${sc.label}: عدد أوراق الملف = عدد صفحات المعاينة (${expected.pageCount})`,
    printed.pages.length === expected.pageCount,
    `المعاينة ${expected.pageCount} · الملف ${printed.pages.length}`);

  // --- جوهر الحارس: أسماء المجموعات والأصناف داخل الورق نفسه ---
  const missingGroups = expected.groups.filter((g) => !text.some((lines) => printedGroup(lines, g)));
  checkWithFont(fontReady, `${sc.label}: كل رؤوس المجموعات (${expected.groups.length}) مطبوعة كاملةً داخل الملف`,
    missingGroups.length === 0, `مفقودة: ${JSON.stringify(missingGroups.slice(0, 8))}`);

  const missingItems = expected.rows.filter((row) => !text.some((lines) => printedRow(lines, row)));
  checkWithFont(fontReady, `${sc.label}: كل صفوف الأصناف (${expected.rows.length}) مطبوعة كاملةً (اسم+وحدة+سعر)`,
    missingItems.length === 0, `مفقودة: ${JSON.stringify(missingItems.slice(0, 6))}`);

  // --- «الرأس فقط»: كل ورقة يجب أن تحمل أصنافاً، لا ترويسة وحدها ---
  const itemsPerPage = text.map((lines) => expected.rows.filter((row) => printedRow(lines, row)).length);
  checkWithFont(fontReady, `${sc.label}: لا ورقة تحمل الرأس وحده — كل ورقة فيها أصناف`,
    itemsPerPage.every((count) => count > 0),
    `أصناف كل ورقة = [${itemsPerPage.join(", ")}]`);

  // الورقة الأولى تحديداً هي التي كانت تخرج بالرأس وحده.
  // **بديلٌ مستقلّ عن الخط، مفروض دائماً.** يرصد إخفاء نصّ الأصناف أو تشويهه
  // حتى حين تتعذّر المطابقة الحرفية لغياب خط النشرة.
  const missingFromMarkup = await rowsMissingFromMarkup(documentHtml, expected.rows);
  check(`${sc.label}: كل صفوف الأصناف موجودة نصّاً في مستند الطباعة (مستقلّ عن الخط)`,
    missingFromMarkup.length === 0, `مفقودة من الترميز: ${JSON.stringify(missingFromMarkup.slice(0, 5))}`);

  const drawnRuns = printed.pages.reduce((n, lines) => n + lines.length, 0);
  check(`${sc.label}: كمّ النصّ المرسوم على الورق يوازي عدد الصفوف (مستقلّ عن الخط)`,
    drawnRuns >= expected.rows.length * 0.8,
    `أسطر مرسومة ${drawnRuns} مقابل ${expected.rows.length} صفاً`);

  checkWithFont(fontReady, `${sc.label}: الورقة الأولى تحمل أصنافاً`, (itemsPerPage[0] || 0) > 0,
    `الورقة الأولى فيها ${itemsPerPage[0]} صنف`);

  // **كل صفٍّ يُرسم فعلاً** — قياس يسأل المتصفح عن الظهور، لا عن صندوق التخطيط
  // وحده، فيسري حتى بلا خط النشرة ويرصد `display:none` و`visibility:hidden`
  // و`opacity:0` معاً (ملاحظتا Codex P1 على 3468f90 و34e7874).
  check(`${sc.label}: كل صفوف المستند مرسومة فعلاً (لا صفّ مخفي)`,
    printed.rowPaint.unrenderedRows === 0,
    `${printed.rowPaint.unrenderedRows} صفاً غير مرسوم من ${printed.rowPaint.renderedRowCount}`);

  check(`${sc.label}: عدد صفوف المستند = عدد صفوف المعاينة`,
    printed.rowPaint.renderedRowCount === expected.rows.length,
    `في المستند ${printed.rowPaint.renderedRowCount} · بالمعاينة ${expected.rows.length}`);

  // --- السبب الجذري: لا كتلة أعمدة تتجاوز ورقتها ---
  const overflowing = blocksOverflowingTheirPage(printed.geometry);
  check(`${sc.label}: كل كتلة أعمدة داخل حدود ورقتها (الأولى مع الرأس)`,
    overflowing.length === 0,
    `تجاوز: ${JSON.stringify(overflowing)} — ارتفاع A4 = ${A4_HEIGHT_PX.toFixed(2)}px`);
}

// ===== 2) نشرة متعددة الصفحات: مجموعات كبيرة لا تتّسع كلها على ورقة =====
// نشرة تفيض عن ورقة واحدة حتى بأصغر خط مسموح، فتُفتح ورقة ثانية وتُقسم مجموعات.
// نبنيها بنفس مدخل القياس المستعمل في التطبيق (measureLayout).
{
  const { context, page, fontReady } = await bootApp(1440, 900);
  const built = await page.evaluate(() => {
    const T = window.OZKPriceListTemplate;
    const RIGHT = ["ماستر", "كابتن بلاك", "اوسكار", "اختمار"];
    const LEFT = ["غلواز", "اليغانس", "تي اس", "أوريس"];
    const SPECIAL = ["فحم", "ورق", "معسل", "نخلة"];
    const mk = (name, count) => ({
      name,
      items: Array.from({ length: count }, (_, i) => ({
        name: `${name} صنف رقم ${i + 1}`, unit: "كرتونة", price: "12,345 ل.س"
      }))
    });
    const groups = [
      mk(RIGHT[0], 60), mk(RIGHT[1], 70), mk(RIGHT[2], 40), mk(RIGHT[3], 30),
      mk(LEFT[0], 60), mk(LEFT[1], 70), mk(LEFT[2], 40), mk(LEFT[3], 30),
      ...SPECIAL.map((n) => mk(n, 5))
    ];
    const renderOptions = {
      logoSrc: `${location.origin}/public/icons/ozk-logo-2026-lockup.png`,
      issueDate: T.formatArabicIssueDate(new Date()),
      badgeClass: "badge-syp", badgeLabelHtml: "ليرة — مفرق — صرف 14,050",
      unitLabel: "سعر المفرق للوحدة", theme: "dark"
    };
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:794px;visibility:hidden;pointer-events:none";
    host.innerHTML = T.render({ ...renderOptions, groups });
    document.body.appendChild(host);
    let layout;
    try { layout = T.measureLayout(host.querySelector(".ozk-price-list"), groups, renderOptions); }
    finally { host.remove(); }
    const markup = T.render({ ...renderOptions, groups, layout });
    return {
      headerHeightPx: layout.headerHeightPx,
      pageCount: layout.pages.length,
      rows: groups.flatMap((g) => g.items),
      groups: layout.pages.flatMap((p) => p.columns.flatMap((c) => c.fragments)).map((f) =>
        ({ name: groups[f.g].name, count: f.start ? "متابعة" : String(groups[f.g].items.length) })),
      documentHtml: T.printDocument({ theme: "dark", title: "multi-page", bodyHtml: markup })
    };
  });
  await context.close();

  const printed = await printDocument(built.documentHtml);
  const text = printed.pages;

  const overflowing = blocksOverflowingTheirPage(printed.geometry);
  check("متعددة الصفحات: لا كتلة أعمدة تتجاوز ورقتها (الصفحة الأولى + الرأس)",
    overflowing.length === 0,
    `تجاوز: ${JSON.stringify(overflowing)} — الرأس ${built.headerHeightPx.toFixed(1)}px`);
  check("متعددة الصفحات: السيناريو يفتح أكثر من ورقة فعلاً", built.pageCount > 1, `صفحات = ${built.pageCount}`);
  check("متعددة الصفحات: عدد أوراق الملف = عدد الصفحات المخطَّطة",
    printed.pages.length === built.pageCount,
    `مخطَّط ${built.pageCount} · مطبوع ${printed.pages.length}`);
  const missing = built.rows.filter((row) => !text.some((lines) => printedRow(lines, row)));
  checkWithFont(fontReady, "متعددة الصفحات: كل صفوف الأصناف مطبوعة كاملةً داخل الملف",
    missing.length === 0, `مفقودة: ${JSON.stringify(missing.slice(0, 6))}`);
  const missingGroups = built.groups.filter((g) => !text.some((lines) => printedGroup(lines, g)));
  checkWithFont(fontReady, "متعددة الصفحات: كل رؤوس المجموعات مطبوعة كاملةً داخل الملف",
    missingGroups.length === 0, `مفقودة: ${JSON.stringify(missingGroups)}`);
  const perPage = text.map((lines) => built.rows.filter((row) => printedRow(lines, row)).length);
  checkWithFont(fontReady, "متعددة الصفحات: لا ورقة بالرأس وحده", perPage.every((n) => n > 0), `[${perPage.join(", ")}]`);
}

// ===== 2ب) شاهد سالب: الحارس يرصد فقدان صنف فعلاً (لا يمرّ زوراً) =====
// يغطّي **كلتا** ثغرتَي المرور الزائف اللتين رصدتهما Codex:
//   أ) على d0c229f6: تقسيم الاسم إلى مقاطع تُبحث كلٌّ على حدة في كامل نص
//      الصفحة — فتُشبَع مقاطع صنف ضائع من صفوف أخرى تشاركه كلماته الشائعة.
//   ب) على 6ac9fae7: الاحتواء النصّي — التطبيع يحذف الفراغات، فاسم أقصر قد
//      يكون مقطعاً داخل اسم أطول («اليغانس سليم فضي» داخل «اليغانس سليم فضي
//      بدون طبعة»)، فيُشبعه سطر الأطول.
// نحذف ضحيّة من كل نوع، ونطالب برصد الاثنتين — ونُظهر صراحةً أن القاعدتين
// القديمتين كانتا ستمرّان.
{
  const { context, page, fontReady } = await bootApp(1440, 900);
  const built = await page.evaluate(async () => {
    const state = (0, eval)("state");
    state.syriaRateConfirmed = true;
    // بلا هذا الانتظار: استدعاء buildBulletinDataset هنا مباشرة بلا المرور
    // بـopenPricePreview قد يسبق اكتمال مرحلة الإقلاع غير المتزامنة التي تملأ
    // state.publicBulletinHidden (سباق توقيت)، فتُفعَّل بوابة الأمان fail-safe
    // وتُرجع نتيجة بلا `dataset` — نفس سبب فشل هذا الفحص على CI المجزّأ.
    await window.loadPublicBulletinHidden();
    const ds = window.buildBulletinDataset(true, "dark").dataset;
    const plan = window.bulletinRenderPlan(ds);
    const rows = window.bulletinTemplateGroups(ds).flatMap((g) => g.items)
      .map((item) => ({ ...item, unit: window.OZKPriceListTemplate.shownUnit(item, "كروز") }));
    const flat = (v) => String(v).normalize("NFKC").replace(/\s+/g, "");
    const words = (n) => n.trim().split(/\s+/).filter(Boolean);

    // (أ) كل كلماتها مشتركة مع أصناف أخرى.
    const shared = rows.find((row) => {
      const parts = words(row.name);
      return parts.length >= 2
        && parts.every((w) => rows.some((other) => other.name !== row.name && words(other.name).includes(w)));
    });
    // (ب) اسمها مقطع صارم داخل اسم صنف آخر أطول.
    const nested = rows.find((row) =>
      rows.some((other) => other.name !== row.name && flat(other.name).includes(flat(row.name))));

    const victims = [shared, nested].filter(Boolean)
      .filter((row, i, list) => list.findIndex((r) => r.name === row.name) === i);

    const doc = new DOMParser().parseFromString(plan.markup, "text/html");
    victims.forEach((victim) => {
      [...doc.querySelectorAll("tbody tr")]
        .find((tr) => tr.querySelector("td.name")?.textContent.trim() === victim.name)
        ?.remove();
    });
    const styleTag = plan.markup.slice(0, plan.markup.indexOf("</style>") + "</style>".length);
    return {
      victims, rows,
      documentHtml: window.OZKPriceListTemplate.printDocument({
        theme: "dark", title: "negative-witness",
        bodyHtml: styleTag + doc.querySelector(".ozk-price-list").outerHTML
      })
    };
  });
  await context.close();

  const printed = await printDocument(built.documentHtml);
  const text = printed.pages;

  // القاعدتان القديمتان، لإظهار أن الشاهد يغطّي ثغرة حقيقية لا مفترضة.
  const oldFragmentRule = (lines, name) => {
    const page = lines.map(lineText).join("");
    return String(name).trim().split(/\s+/).map(normalizeArabic).filter(Boolean)
      .every((w) => page.includes(w));
  };
  const oldSubstringRule = (lines, name) =>
    lines.some((line) => lineText(line).includes(normalizeArabic(name)));

  check("الشاهد السالب: وُجدت ضحيّتان تغطّيان الثغرتين",
    built.victims.length === 2, `الضحايا = ${JSON.stringify(built.victims.map((v) => v.name))}`);

  built.victims.forEach((victim, index) => {
    const kind = index === 0 ? "كلمات مشتركة" : "اسم داخل اسم أطول";
    const oldWouldPass = index === 0
      ? text.some((lines) => oldFragmentRule(lines, victim.name))
      : text.some((lines) => oldSubstringRule(lines, victim.name));
    check(`الشاهد السالب (${kind}): القاعدة القديمة كانت تمرّ زوراً على «${victim.name}»`,
      oldWouldPass, "الشاهد فقد معناه — اختر ضحيّة أقسى");
    check(`الشاهد السالب (${kind}): الحارس الحالي يرصد «${victim.name}» مفقوداً`,
      !text.some((lines) => printedRow(lines, victim)),
      "الصفّ حُذف من المستند ومع ذلك اعتبره الحارس مطبوعاً");
  });

  const missing = built.rows.filter((row) => !text.some((lines) => printedRow(lines, row)));
  const victimNames = new Set(built.victims.map((v) => v.name));
  checkWithFont(fontReady, "الشاهد السالب: لا ضحايا جانبية — المفقود هو المحذوف وحده",
    missing.length === built.victims.length && missing.every((row) => victimNames.has(row.name)),
    `المفقود = ${JSON.stringify(missing.map((r) => r.name).slice(0, 8))} · المحذوف = ${JSON.stringify([...victimNames])}`);
}

// ===== 2ب-٢) شاهد سالب: تشوّه رقمي (ترتيب الأرقام) يُرصد =====
// ملاحظة Codex P1 الثالثة (على 14ef895e): بصمة الحروف مرتّبةً كانت تُسوّي بين
// «12,345» و«12,354»، وبين عدّاد مجموعة «12» و«21» — فيمرّ الحارس رغم تشوّه
// رقم يراه الزبون. هنا نُبدّل رقمين داخل سعر وداخل عدّاد مجموعة، ونطالب برصد
// الاثنين. (المطابقة الآن تُبلّط مقاطع الرسم: ترتيب الحروف داخل المقطع مصون.)
{
  const { context, page, fontReady } = await bootApp(1440, 900);
  const built = await page.evaluate(async () => {
    const state = (0, eval)("state");
    state.syriaRateConfirmed = true;
    // راجع تعليق الانتظار المماثل أعلى هذا الملف — نفس سباق التوقيت.
    await window.loadPublicBulletinHidden();
    const ds = window.buildBulletinDataset(true, "dark").dataset;
    const plan = window.bulletinRenderPlan(ds);
    const doc = new DOMParser().parseFromString(plan.markup, "text/html");

    // يبدّل أول رقمين مختلفين متجاورين — نفس الحروف بترتيب مختلف.
    const swapDigits = (value) => {
      const chars = [...value];
      for (let i = 0; i < chars.length - 1; i += 1) {
        if (/\d/.test(chars[i]) && /\d/.test(chars[i + 1]) && chars[i] !== chars[i + 1]) {
          [chars[i], chars[i + 1]] = [chars[i + 1], chars[i]];
          return chars.join("");
        }
      }
      return null;
    };

    const rowEl = [...doc.querySelectorAll("tbody tr")]
      .find((tr) => swapDigits(tr.querySelector(".price-value").textContent.trim()));
    const priceRow = {
      name: rowEl.querySelector("td.name").textContent.trim(),
      unit: rowEl.querySelector(".price-unit")?.textContent.trim() || "",
      price: rowEl.querySelector(".price-value").textContent.trim()
    };
    rowEl.querySelector(".price-value").textContent = swapDigits(priceRow.price);

    const groupEl = [...doc.querySelectorAll(".price-list-group")]
      .find((g) => swapDigits(g.querySelector(".price-list-group-count")?.textContent.trim() || ""));
    const group = groupEl && {
      name: groupEl.querySelector(".price-list-group-name").textContent.trim(),
      count: groupEl.querySelector(".price-list-group-count").textContent.trim()
    };
    if (groupEl) groupEl.querySelector(".price-list-group-count").textContent = swapDigits(group.count);

    const styleTag = plan.markup.slice(0, plan.markup.indexOf("</style>") + "</style>".length);
    return {
      priceRow, group,
      corruptedPrice: swapDigits(priceRow.price),
      corruptedCount: group ? swapDigits(group.count) : null,
      documentHtml: window.OZKPriceListTemplate.printDocument({
        theme: "dark", title: "digit-corruption",
        bodyHtml: styleTag + doc.querySelector(".ozk-price-list").outerHTML
      })
    };
  });
  await context.close();

  const printed = await printDocument(built.documentHtml);
  const text = printed.pages;

  // البصمة القديمة: حروف مرتّبةً — تُسوّي بين «12,345» و«12,354».
  const oldFingerprintRule = (lines, row) => {
    const wanted = [...normalizeArabic(`${row.name}${row.unit}${row.price}`)].sort().join("");
    const name = normalizeArabic(row.name);
    return lines.some((line) => {
      const flat = lineText(line);
      return flat.startsWith(name) && [...flat].sort().join("") === wanted;
    });
  };

  check(`تشوّه رقمي: السعر «${built.priceRow.price}» شُوّه إلى «${built.corruptedPrice}» بنفس الحروف`,
    built.corruptedPrice && built.corruptedPrice !== built.priceRow.price,
    `${built.priceRow.price} → ${built.corruptedPrice}`);
  checkWithFont(fontReady, "تشوّه رقمي: البصمة القديمة (حروف مرتّبةً) كانت تمرّ زوراً على السعر المشوّه",
    text.some((lines) => oldFingerprintRule(lines, built.priceRow)),
    "الشاهد فقد معناه — لم تعد البصمة القديمة تمرّ أصلاً");
  checkWithFont(fontReady, "تشوّه رقمي: الحارس الحالي يرصد السعر المشوّه",
    !text.some((lines) => printedRow(lines, built.priceRow)),
    `«${built.priceRow.name}» بسعر مشوّه ومع ذلك اعتبره الحارس مطبوعاً سليماً`);
  check(`تشوّه رقمي: عدّاد المجموعة «${built.group?.count}» شُوّه إلى «${built.corruptedCount}»`,
    Boolean(built.group) && built.corruptedCount !== built.group.count,
    "لم تُوجد مجموعة بعدّاد قابل للتبديل");
  checkWithFont(fontReady, "تشوّه رقمي: الحارس الحالي يرصد عدّاد المجموعة المشوّه",
    Boolean(built.group) && !text.some((lines) => printedGroup(lines, built.group)),
    `عدّاد «${built.group?.name}» مشوّه ومع ذلك اعتبره الحارس مطبوعاً سليماً`);
}

// ===== 2ب-٣) شاهد سالب: تبديل ترتيب كلمات الاسم يُرصد =====
// ملاحظة Codex P1 الرابعة (على c34a75e8): كروم يرسم كل كلمة من خلية الاسم في
// كتلة مستقلة، فتبليطٌ يقبل أي ترتيب للكتل كان يقبل «سليم ماستر أزرق» مكان
// «ماستر سليم أزرق» — تشوّه عربي يراه الزبون. الآن كتل المقطع الواحد تُضمّ
// بأصلها الأفقي في مقطع ذرّي ترتيبه مصون، فيُرصد التبديل.
{
  const { context, page, fontReady } = await bootApp(1440, 900);
  const built = await page.evaluate(async () => {
    const state = (0, eval)("state");
    state.syriaRateConfirmed = true;
    // راجع تعليق الانتظار المماثل أعلى هذا الملف — نفس سباق التوقيت.
    await window.loadPublicBulletinHidden();
    const ds = window.buildBulletinDataset(true, "dark").dataset;
    const plan = window.bulletinRenderPlan(ds);
    const doc = new DOMParser().parseFromString(plan.markup, "text/html");

    // نبدّل أول كلمتين مختلفتين في اسم صنف — نفس الكلمات بترتيب مختلف.
    const swapWords = (name) => {
      const parts = name.trim().split(/\s+/);
      if (parts.length < 2 || parts[0] === parts[1]) return null;
      return [parts[1], parts[0], ...parts.slice(2)].join(" ");
    };
    const cell = [...doc.querySelectorAll("tbody tr td.name")]
      .find((td) => swapWords(td.textContent.trim()));
    const rowEl = cell.closest("tr");
    const original = {
      name: cell.textContent.trim(),
      unit: rowEl.querySelector(".price-unit")?.textContent.trim() || "",
      price: rowEl.querySelector(".price-value").textContent.trim()
    };
    cell.textContent = swapWords(original.name);

    const styleTag = plan.markup.slice(0, plan.markup.indexOf("</style>") + "</style>".length);
    return {
      original, scrambled: swapWords(original.name),
      documentHtml: window.OZKPriceListTemplate.printDocument({
        theme: "dark", title: "word-order",
        bodyHtml: styleTag + doc.querySelector(".ozk-price-list").outerHTML
      })
    };
  });
  await context.close();

  const printed = await printDocument(built.documentHtml);
  const text = printed.pages;

  // القاعدة القديمة: كل كلمة كتلةٌ مستقلة تُبلَّط بأي ترتيب — أي «تساوي محتوى
  // بلا ترتيب». نُمثّلها بتساوي مجموعة الحروف والطول معاً.
  const oldPerBlockTiling = (lines, row) => {
    const target = normalizeArabic(row.name) + normalizeArabic(row.unit) + normalizeArabic(row.price);
    const wanted = [...target].sort().join("");
    return lines.some((line) => {
      const flat = line.join("");
      return flat.length === target.length && [...flat].sort().join("") === wanted;
    });
  };

  check(`تبديل الكلمات: «${built.original.name}» شُوّه إلى «${built.scrambled}»`,
    Boolean(built.scrambled) && built.scrambled !== built.original.name,
    `${built.original.name} → ${built.scrambled}`);
  checkWithFont(fontReady, "تبديل الكلمات: القاعدة القديمة (تبليط كل كتلة على حدة) كانت تمرّ زوراً",
    text.some((lines) => oldPerBlockTiling(lines, built.original)),
    "الشاهد فقد معناه — لم تعد القاعدة القديمة تمرّ أصلاً");
  checkWithFont(fontReady, "تبديل الكلمات: الحارس الحالي يرصد الاسم المبدَّل",
    !text.some((lines) => printedRow(lines, built.original)),
    `«${built.original.name}» بُدّلت كلماته ومع ذلك اعتبره الحارس مطبوعاً سليماً`);
}

// ===== 2ج) الاسم الملتفّ: يُقرأ كاملاً من الملف، ويُرصد أي نقص فيه =====
{
  const { context, page, fontReady } = await bootApp(1440, 900);
  const LONG = "ماستر طويل أزرق سليم نعنع مثلج بعلبة مزدوجة طويلة الاسم جداً للاختبار";
  const row = { name: LONG, unit: "", price: "1,000 ل.س" };
  const documentHtml = await page.evaluate((row) => {
    const T = window.OZKPriceListTemplate;
    return T.printDocument({ theme: "dark", title: "wrapped-name", bodyHtml: T.render({
      logoSrc: `${location.origin}/public/icons/ozk-logo-2026-lockup.png`, issueDate: T.formatArabicIssueDate(new Date()),
      badgeClass: "badge-syp", badgeLabelHtml: "ليرة", unitLabel: "سعر", theme: "dark",
      groups: [{ name: "ماستر", items: [row, { name: "ماستر صنف قصير", unit: "", price: "2,000 ل.س" }] }]
    }) });
  }, row);
  await context.close();
  const sheets = (await printDocument(documentHtml)).pages;
  const found = (candidate) => sheets.some((lines) => printedRow(lines, candidate));
  checkWithFont(fontReady, "اسم ملتفّ: لا يقع على سطر واحد (الحالة بُنيت) ويُقرأ كاملاً من الملف",
    !sheets.some((lines) => lines.some((line) => lineText(line).includes(normalizeArabic(LONG)))) && found(row), "لم يُعثر عليه");
  checkWithFont(fontReady, "اسم ملتفّ: كلمة ناقصة من آخره تُرصد", !found({ ...row, name: LONG.replace(" للاختبار", "") }), "مرّ اسم ناقص");
  checkWithFont(fontReady, "اسم ملتفّ: سعر صفّ آخر لا يُنسب إليه", !found({ ...row, price: "2,000 ل.س" }), "مرّ سعر خاطئ");
}

await browser.close();
server.close();

if (skipped) {
  console.log(`\nℹ️  ${skipped} تأكيداً نصّياً معلَّقاً: ${SKIP_NOTE}.`);
}

if (failed > 0) {
  console.error(`\n✗ فشل ${failed} فحصاً في محتوى نسخة الطباعة لنشرة الأسعار.`);
  process.exit(1);
}
console.log("\n✓ كل فحوص محتوى نسخة الطباعة لنشرة الأسعار نجحت.");
