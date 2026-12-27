/**
 * توليد ملفات PDF من نشرات الأسعار HTML
 * الاستخدام: node scripts/generate-pdfs.mjs
 *
 * المخرجات:
 *   public/downloads/price-list-usd.pdf
 *   public/downloads/price-list-usd-light.pdf
 *   public/downloads/price-list-syp-14050.pdf
 *   public/downloads/price-list-syp-14050-light.pdf
 *   public/downloads/price-list-wazari-usd.pdf
 *   public/downloads/price-list-wazari-usd-light.pdf
 *   public/downloads/price-list-wazari-syp-14050.pdf
 *   public/downloads/price-list-wazari-syp-14050-light.pdf
 *
 *   public/downloads/bulletin-build.json   (وقت قراءة الحالة، وبصمة كل نشرة وملفيها)
 *
 * BULLETIN_REUSE_URL (اختياري، يضبطه pages.yml): عنوان النشرات المنشورة. النشرة التي لم
 * يتغيّر محتواها تُنزَّل ملفاتها المنشورة كما هي بدل إعادة طباعتها.
 *
 * متطلبات: npx playwright install chromium
 */

import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { basename, dirname, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
// نفس تعريف ألوان الثيم وقواعد خلفية المستند المستخدمة داخل الموقع، بدل قيم
// حرفية مكررة هنا. تكرارها سابقاً هو ما سمح لتصدير الموقع أن يختلف عن النشرات
// المنشورة (خلفية داكنة سليمة هنا، وأبيض/أسود مقطّع هناك).
import "../src/ozk-font.js";
import "../src/bulletin-layout.js";
import "../src/price-list-template.js";

const priceListTemplate = globalThis.OZKPriceListTemplate;
if (!priceListTemplate) {
  console.error("✗ تعذر تحميل القالب المشترك src/price-list-template.js");
  process.exit(1);
}

const __dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dir, "..");
const downloadsDir = resolve(root, "public/downloads");

const files = [
  {
    html: resolve(downloadsDir, "price-list-usd.html"),
    pdf: resolve(downloadsDir, "price-list-usd.pdf"),
    lightPdf: resolve(downloadsDir, "price-list-usd-light.pdf"),
    label: "نشرة الدولار",
  },
  {
    html: resolve(downloadsDir, "price-list-syp-14050.html"),
    pdf: resolve(downloadsDir, "price-list-syp-14050.pdf"),
    lightPdf: resolve(downloadsDir, "price-list-syp-14050-light.pdf"),
    label: "نشرة الليرة السورية",
  },
  {
    html: resolve(downloadsDir, "price-list-wazari-usd.html"),
    pdf: resolve(downloadsDir, "price-list-wazari-usd.pdf"),
    lightPdf: resolve(downloadsDir, "price-list-wazari-usd-light.pdf"),
    label: "نشرة الوزاري بالدولار",
  },
  {
    html: resolve(downloadsDir, "price-list-wazari-syp-14050.html"),
    pdf: resolve(downloadsDir, "price-list-wazari-syp-14050.pdf"),
    lightPdf: resolve(downloadsDir, "price-list-wazari-syp-14050-light.pdf"),
    label: "نشرة الوزاري بالليرة السورية",
  },
];

// تحقق من وجود الملفات
for (const { html, label } of files) {
  if (!existsSync(html)) {
    console.error(`✗ ملف HTML غير موجود: ${html}`);
    console.error("  شغّل أولاً: node scripts/generate-price-lists.mjs");
    process.exit(1);
  }
}

console.log("جارٍ تشغيل المتصفح...");
const localChromiumPath = String(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "").trim();
const browser = await chromium.launch(localChromiumPath ? { executablePath: localChromiumPath } : undefined);
const page = await browser.newPage();

const applyPdfTheme = async (selectedTheme) => {
  await page.evaluate((theme) => {
    const sheet = document.querySelector(".ozk-price-list");
    if (!sheet) throw new Error("تعذر العثور على قالب النشرة داخل صفحة PDF.");
    sheet.dataset.theme = theme;
    document.body.dataset.theme = theme;
    const background = theme === "light" ? "#fffdf8" : "#0c0a07";
    document.documentElement.style.background = background;
    document.body.style.background = background;
  }, selectedTheme);
};

// ملف HTML القادم من generate-price-lists.mjs موزَّع بتقدير Node. هنا يُقاس كل صف بالخط
// الحقيقي داخل المتصفح بنفس دالة الموقع (measureLayout)، ويُكتب التوزيع النهائي في
// الملف نفسه، فتطابق صفحةُ الويب المنشورة ملفَّ الـPDF.
// بلا src/ozk-font.js: الصفحة تحمل @font-face بعناوينها الصحيحة أصلاً.
const engineSources = ["src/bulletin-layout.js", "src/price-list-template.js"]
  .map((file) => readFileSync(resolve(root, file), "utf8"));

const applyMeasuredLayout = async (html) => {
  for (const content of engineSources) await page.addScriptTag({ content });
  const { layout, groups, options } = await page.evaluate(async () => {
    // لا fallback صامت: كل وزن × (عربي، لاتيني) يجب أن يُحمَّل فعلاً وإلا يفشل التوليد.
    const faces = [...document.fonts].filter((face) => face.family.replace(/["']/g, "") === "Cairo");
    await Promise.all(faces.map((face) => face.load()));
    if (!faces.length || faces.some((face) => face.status !== "loaded")) {
      throw new Error("خط النشرة الرسمي Cairo لم يُحمَّل — أُوقف توليد الـPDF.");
    }
    const { groups, baseUnit } = JSON.parse(document.querySelector("[data-ozk-bulletin]").textContent);
    const options = { baseUnit };
    const layout = window.OZKPriceListTemplate.measureLayout(document.querySelector(".ozk-price-list"), groups, options);
    return { layout, groups, options };
  });
  writeFileSync(html, priceListTemplate.replacePages(readFileSync(html, "utf8"), groups, layout, options));
  return layout;
};

// ── إعادة استعمال ملفات النشرات التي لم تتغيّر ─────────────────────────────────────
// البصمة = الصفحة النهائية كاملة (بأسعارها وأصنافها وتاريخها وقالبها) + نسخة المتصفح.
// الملف المنزَّل يُقبل فقط إن طابق SHA-256 المسجَّل له، فكاش CDN قديم أو ناقص يعني
// إعادة طباعة عادية لا ملفاً خاطئاً. وأي فشل شبكة كذلك.
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const reuseUrl = String(process.env.BULLETIN_REUSE_URL || "").trim().replace(/\/+$/, "");
const download = async (name, version) => {
  const response = await fetch(`${reuseUrl}/${name}?build=${version}`, { cache: "no-store", signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};
let published = {};
if (reuseUrl) {
  try {
    published = JSON.parse((await download("bulletin-build.json", Date.now())).toString("utf8"));
  } catch (error) {
    console.warn(`لا سجل نشرات سابق صالح (${error.message}) — تُطبع كل النشرات.`);
  }
}
const buildFile = resolve(downloadsDir, "bulletin-build.json");
const readAt = existsSync(buildFile) ? JSON.parse(readFileSync(buildFile, "utf8")).readAt : null;
if (Date.parse(published?.readAt) > Date.parse(readAt)) {
  console.error(`✗ النشرة المنشورة أحدث (${published.readAt}) من هذه (${readAt}) — أُوقف النشر كي لا تعود ملفات قديمة فوق أحدث.`);
  process.exit(1);
}
const build = {};
const reusePublished = async (name, source, targets) => {
  const previous = published?.bulletins?.[name];
  if (!previous || previous.source !== source) return false;
  try {
    const contents = await Promise.all(targets.map(async (target) => {
      const file = basename(target);
      const content = await download(file, previous.files[file].slice(0, 16));
      if (sha256(content) !== previous.files[file]) throw new Error(`${file} لا يطابق بصمته`);
      return content;
    }));
    targets.forEach((target, index) => writeFileSync(target, contents[index]));
    return true;
  } catch (error) {
    console.warn(`تعذّرت إعادة استعمال ${name}: ${error.message}`);
    return false;
  }
};

for (const { html, pdf, lightPdf, label } of files) {
  process.stdout.write(`توليد ${label}... `);
  await page.goto(`file://${html}`, { waitUntil: "networkidle" });
  const layout = await applyMeasuredLayout(html);
  const name = basename(html);
  const source = sha256(`${browser.version()}\n${readFileSync(html, "utf8")}`);
  const recordBuild = () => {
    build[name] = { source, files: Object.fromEntries([pdf, lightPdf].map((file) => [basename(file), sha256(readFileSync(file))])) };
  };
  if (await reusePublished(name, source, [pdf, lightPdf])) {
    recordBuild();
    console.log("= لم تتغيّر — أُعيدت الملفات المنشورة كما هي");
    continue;
  }
  await page.goto(`file://${html}`, { waitUntil: "networkidle" });
  await applyPdfTheme("dark");
  const darkBackground = await page.addStyleTag({ content: priceListTemplate.documentBackgroundCss("dark") });
  await page.pdf({
    path: pdf,
    format: "A4",
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: "0", bottom: "0", left: "0", right: "0" },
  });
  await darkBackground.evaluate((element) => element.remove());
  await applyPdfTheme("light");
  const lightBackground = await page.addStyleTag({ content: priceListTemplate.documentBackgroundCss("light") });
  await page.pdf({
    path: lightPdf,
    format: "A4",
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: "0", bottom: "0", left: "0", right: "0" },
  });
  await lightBackground.evaluate((element) => element.remove());
  recordBuild();
  console.log(`✓ ${pdf.split("/").pop()} + ${lightPdf.split("/").pop()} — ${layout.pages.length} صفحة، خط ${layout.fontPx}px`);
}

await browser.close();
writeFileSync(buildFile, `${JSON.stringify({ readAt, bulletins: build }, null, 2)}\n`);
console.log("\nتم توليد ملفات PDF بنجاح.");
