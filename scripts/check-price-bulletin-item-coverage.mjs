// حارس تغطية أصناف نشرة الأسعار: **لا صنف يسقط بصمت، ولا عدّاد صفحات يكذب.**
//
// مكمّل لـ`check-price-bulletin-export-integrity.mjs` ولا يكرّره: ذاك يغطّي
// تطابق الـdataset بين المعاينة والتصدير، وسعر الصرف A→B، والصفحات البيضاء
// (عدد صفحات الملف = عدد كتل الصفحات)، وأساسيات الهاتف. هذا الملف يغطّي ما لا
// يقيسه أيٌّ منها:
//
//   1) مجموعة «نخلة» (4 أصناف) كانت تختفي من النشرة بلا أثر لأن قوائم المجموعات
//      الخاصة كُتبت يدوياً بلا وجهة لها. التوزيع اليوم بلا قوائم وجهة أصلاً، ويبقى
//      الفحص السلوكي: كل مجموعة تدخل تخرج.
//   2) ترويسة المعاينة كانت تقول «2 صفحة» بينما الملف 3، لأن عدّادها كان تقديراً
//      مستقلاً. هنا نقارن **رقم الترويسة** بعدد صفحات ملف PDF حقيقي.
//   3) سعر كل صف ووحدته كما في الـdataset حرفياً، والوحدة المخالفة لوحدة الترويسة ظاهرة.
//
// المبدأ: نقارن **هويات الأصناف** (أسماء العرض، وهي فريدة عبر النشرة) بين
// الـdataset والمعاينة والمستند المصدَّر. أي فارق = فشل.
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

const A4_H = 297 / 25.4 * 96;
// صفحة النشرة الأخيرة قد تمتلئ جزئياً بشكل مشروع (المجموعات لا تُقصّ)، لكن أي
// صفحة تحت هذه النسبة من ارتفاع الورقة هي ورق مهدور بلا سبب.
const MIN_PAGE_FILL_RATIO = 0.12;

const raw = JSON.parse(readFileSync(resolve(root, "scripts/price-data.json"), "utf8"));
const ITEMS = raw.map((r) => ({
  key: r.item_key, name: r.name, groupName: r.group,
  stockQty: (r.unitFactor || 50) * 8, // كرتونات كاملة: نشرة الجملة تشترط hasFullSecondUnit
  unit1Name: r.unit1 || "كروز", unit2Name: r.unit || "كرتونة", unit2Factor: r.unitFactor || 50
}));
const PRICES = raw.map((r) => ({
  itemKey: r.item_key, unit1Name: r.unit1 || "كروز", unit2Name: r.unit || "كرتونة",
  unit2Factor: r.unitFactor || 50, unit2Price: r.usd,
  pricePayload: { retail: { price: r.usd } }, updatedAt: "2026-08-31T00:00:00.000Z"
}));

const browser = await chromium.launch();

async function boot(vw, vh) {
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, bypassCSP: true, serviceWorkers: "block" });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.buildBulletinDataset === "function", null, { timeout: 20000 });
  await page.evaluate(({ items, prices }) => {
    // `state` تصريح const في سكربت كلاسيكي: مرئي لـeval العام لا كخاصية window.
    // نجعل المتجر نفسه مصدر التجهيزات كي لا تمسحها مُحمِّلات بدء التشغيل.
    const state = (0, eval)("state");
    const reports = [{ items, summary: { syncedAt: "2026-08-31T00:00:00.000Z" } }];
    window.tobaccoData.isConfigured = () => false;
    window.tobaccoData.listInventoryReports = async () => reports;
    window.tobaccoData.listApprovedPriceItems = async () => prices;
    window.tobaccoData.getSyriaExchangeRate = async () => 14050;
    window.tobaccoData.setSyriaExchangeRate = async (v) => Number(v);
    // بلا هذا: openPricePreview يستدعي النافذة العامة الحقيقية bulletin_hidden_items_feed
    // عبر شبكة فعلية على Supabase الإنتاج — هذا الفحص يختبر تغطية الأصناف لا منطق الإخفاء.
    window.tobaccoData.listPublicBulletinHiddenKeys = async () => ({ rows: [], available: true });
    state.inventoryReports = reports;
    state.approvedPriceItems = prices;
    state.syriaExchangeRate = 14050;
    state.syriaRateConfirmed = true;
  }, { items: ITEMS, prices: PRICES });
  return { ctx, page };
}

// ===== 1) كل مجموعة لها مكان — بما فيها «مزايا» و«نخلة» وأي اسم مجهول =====
{
  const { ctx, page } = await boot(1440, 900);
  const probe = await page.evaluate(() => {
    const names = ["معسل", "مزايا", "نخلة", "فحم", "ورق", "فيبات", "قداحات", "سلفان", "ماستر", "غلواز", "مجموعة مجهولة"];
    const groups = names.map((n) => ({ name: n, items: [{ name: `${n} صنف`, unit: "كرتونة", price: "1.00 $" }] }));
    const T = window.OZKPriceListTemplate;
    const ordered = T.defaultGroupOrder(groups).map((g) => g.name);
    const drawn = [...new DOMParser().parseFromString(T.render({ groups }), "text/html")
      .querySelectorAll(".price-list-group-name")].map((el) => el.textContent.trim());
    return { names, ordered, drawn };
  });
  const same = (list) => [...list].sort().join("|") === [...probe.names].sort().join("|");
  check("الترتيب الافتراضي لا يُسقط مجموعة ولا يكررها", same(probe.ordered), JSON.stringify(probe.ordered));
  check("التوزيع يرسم كل مجموعة مرة واحدة (بما فيها مزايا ونخلة)", same(probe.drawn), JSON.stringify(probe.drawn));
  await ctx.close();
}

// ===== 2) تطابق الهويات وعدّاد الصفحات، في كل ثيم/عملة/عرض نافذة =====
for (const sc of [
  { label: "USD/dark @1440", useSyria: false, theme: "dark", vw: 1440, vh: 900 },
  { label: "USD/light @1440", useSyria: false, theme: "light", vw: 1440, vh: 900 },
  { label: "SYP/dark @1440", useSyria: true, theme: "dark", vw: 1440, vh: 900 },
  { label: "USD/dark @390", useSyria: false, theme: "dark", vw: 390, vh: 844 }
]) {
  const { ctx, page } = await boot(sc.vw, sc.vh);

  const got = await page.evaluate(async (sc) => {
    const state = (0, eval)("state");
    state.syriaRateConfirmed = true;
    // بلا هذا الانتظار: استدعاء buildBulletinDataset هنا مباشرة بلا المرور
    // بـopenPricePreview قد يسبق اكتمال مرحلة الإقلاع غير المتزامنة التي تملأ
    // state.publicBulletinHidden (سباق توقيت)، فتُفعَّل بوابة الأمان fail-safe
    // وتُرجع نتيجة بلا `dataset`.
    await window.loadPublicBulletinHidden();
    const ds = window.buildBulletinDataset(sc.useSyria, sc.theme).dataset;
    const groups = window.bulletinTemplateGroups(ds);
    const plan = window.bulletinRenderPlan(ds);

    // هويات الـdataset: أسماء العرض داخل المجموعات (فريدة عبر النشرة).
    const datasetIds = [];
    groups.forEach((g) => g.items.forEach((i) => datasetIds.push(i.name)));

    // هويات المعاينة: من الشاشة المرسومة فعلاً.
    window.openPricePreview(sc.useSyria, sc.theme);
    await new Promise((r) => setTimeout(r, 300));
    const previewIds = [...document.querySelectorAll(".price-preview-scroll .ozk-price-list tbody tr td.name")]
      .map((td) => td.textContent.trim());
    const headerText = document.querySelector(".price-preview-titles p")?.textContent || "";
    const previewPageCount = Number((headerText.match(/(\d+)\s*صفحة/) || [])[1] || 0);

    // هويات المستند المصدَّر: من نفس الرسم الذي يُطبع.
    const doc = new DOMParser().parseFromString(plan.markup, "text/html");
    const exportIds = [...doc.querySelectorAll(".ozk-price-list tbody tr td.name")].map((td) => td.textContent.trim());
    const exportGroups = [...doc.querySelectorAll(".ozk-price-list .price-list-group")].map((g) => {
      const h = g.querySelector(".price-list-group-header").cloneNode(true);
      h.querySelectorAll(".price-list-group-count, .price-list-group-part").forEach((n) => n.remove());
      return { name: h.textContent.replace(/\s+/g, " ").trim(), rows: g.querySelectorAll("tbody tr").length,
        continued: Boolean(g.querySelector(".price-list-group-part")) };
    });
    // كل صف كما رُسم، مقابل الصنف نفسه في الـdataset: الاسم والسعر حرفياً، والوحدة
    // الحقيقية على الصف، وظاهرةٌ بجانب السعر حين تخالف وحدة الترويسة وحدها.
    const base = sc.useSyria ? "كروز" : "كرتونة";
    const source = new Map(groups.flatMap((g) => g.items).map((i) => [i.name, i]));
    const wrongCells = [...doc.querySelectorAll(".ozk-price-list tbody tr")].filter((tr) => {
      const item = source.get(tr.querySelector("td.name").textContent.trim());
      return !item || tr.querySelector(".price-value").textContent !== String(item.price)
        || tr.dataset.unit !== String(item.unit).trim()
        || (tr.querySelector(".price-unit")?.textContent || base) !== String(item.unit).trim();
    }).map((tr) => tr.textContent.replace(/\s+/g, " ").trim());

    return {
      datasetItems: ds.items.length, datasetIds, previewIds, exportIds,
      previewPageCount, planPageCount: plan.pageCount, dropped: plan.dropped,
      wrongCells, exportGroups, groupNames: groups.map((g) => g.name),
      printDoc: window.OZKPriceListTemplate.printDocument({
        theme: ds.theme, title: "coverage", bodyHtml: plan.markup
      })
    };
  }, sc);
  await ctx.close();

  const exportSet = new Set(got.exportIds);
  const datasetSet = new Set(got.datasetIds);
  const missing = got.datasetIds.filter((id) => !exportSet.has(id));
  const extra = got.exportIds.filter((id) => !datasetSet.has(id));
  const dupExport = got.exportIds.filter((id, i) => got.exportIds.indexOf(id) !== i);

  check(`${sc.label}: لا مجموعة سقطت من التوزيع`, got.dropped.length === 0, JSON.stringify(got.dropped));
  check(`${sc.label}: عدد أصناف dataset = المعاينة = التصدير`,
    got.datasetItems === got.previewIds.length && got.previewIds.length === got.exportIds.length,
    `dataset=${got.datasetItems} preview=${got.previewIds.length} export=${got.exportIds.length}`);
  check(`${sc.label}: لا هوية صنف مفقودة من التصدير`, missing.length === 0, JSON.stringify(missing.slice(0, 8)));
  check(`${sc.label}: لا هوية صنف زائدة في التصدير`, extra.length === 0, JSON.stringify(extra.slice(0, 8)));
  check(`${sc.label}: لا هوية صنف مكررة في التصدير`, dupExport.length === 0, JSON.stringify(dupExport.slice(0, 8)));

  check(`${sc.label}: سعر كل صف ووحدته مطابقان للـdataset`, got.wrongCells.length === 0, JSON.stringify(got.wrongCells.slice(0, 5)));

  const nakhla = got.exportGroups.find((g) => g.name === "نخلة");
  check(`${sc.label}: مجموعة «نخلة» موجودة بأصنافها الأربعة`,
    Boolean(nakhla) && nakhla.rows === 4, `نخلة = ${JSON.stringify(nakhla)}`);

  // المجموعة تُقسم عند الضرورة فقط، وكل جزء بعد الأول يحمل عنوانها و«متابعة».
  const names = got.exportGroups.map((g) => g.name);
  const badParts = got.exportGroups.filter((g, i) => g.continued !== (names.indexOf(g.name) !== i));
  check(`${sc.label}: كل جزء متابعة موسوم، ولا جزء أول موسوم زوراً`, badParts.length === 0, JSON.stringify(badParts));
  check(`${sc.label}: كل مجموعات الـdataset ظهرت في المستند`,
    got.groupNames.every((n) => names.includes(n)),
    `مفقودة: ${JSON.stringify(got.groupNames.filter((n) => !names.includes(n)))}`);

  // ===== رقم الترويسة = عدد صفحات ملف PDF حقيقي، ولا صفحة شبه فارغة =====
  const pctx = await browser.newContext({ viewport: { width: 794, height: 1123 }, bypassCSP: true, serviceWorkers: "block" });
  const pp = await pctx.newPage();
  await pp.route(`${BASE}/__coverage`, (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: got.printDoc }));
  await pp.goto(`${BASE}/__coverage`, { waitUntil: "networkidle" });
  await pp.emulateMedia({ media: "print" });
  const fills = await pp.evaluate(() => [...document.querySelectorAll(".price-list-columns")]
    .map((el) => +el.getBoundingClientRect().height.toFixed(1)));
  const pdf = await pp.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true,
    margin: { top: "0", bottom: "0", left: "0", right: "0" } });
  await pctx.close();
  const pdfPages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;

  check(`${sc.label}: عدد صفحات المعاينة = عدد صفحات ملف PDF`,
    got.previewPageCount === pdfPages,
    `المعاينة تعرض ${got.previewPageCount} صفحة بينما الملف ${pdfPages}`);
  check(`${sc.label}: عدّاد المعاينة مشتقّ من الـlayout المقاس نفسه`,
    got.previewPageCount === got.planPageCount,
    `header=${got.previewPageCount} plan=${got.planPageCount}`);
  const nearlyEmpty = fills.filter((h) => h / A4_H < MIN_PAGE_FILL_RATIO);
  check(`${sc.label}: لا صفحة شبه فارغة (< ${(MIN_PAGE_FILL_RATIO * 100).toFixed(0)}% من الورقة)`,
    nearlyEmpty.length === 0,
    `نسب الامتلاء = ${fills.map((h) => (h / A4_H * 100).toFixed(0) + "%").join(", ")}`);
}

await browser.close();
server.close();

if (failed > 0) {
  console.error(`\n✗ فشل ${failed} فحصاً في تغطية أصناف نشرة الأسعار.`);
  process.exit(1);
}
console.log("\n✓ كل فحوص تغطية أصناف نشرة الأسعار وعدّاد صفحاتها نجحت.");
