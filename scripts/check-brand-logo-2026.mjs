// ============================================================================
// شعار OZK TOBACCO 2026 (2026-12-01): الموقع وPWA وفاتورة الجملة A4.
//
// الشعار الجديد مستخرج من الصورة المرجعية docs/brand/ozk-logo-2026-source.png بـ
// scripts/brand/build-logo-assets.py. هذا الحارس يثبت ما وعد به التغيير:
//   1) الأصول موجودة بأسماء جديدة (لا كاش قديم يخدمها)، شفافة الحواف، والعلامة المائية
//      ذهبية خفيفة بلا أي أسود (لا هالة سوداء ولا حبر).
//   2) رأس فاتورة الجملة لم يرتفع، وعدد أوراق قالب Windows (طباعة تلقائية/يدوية/أرشفة
//      Drive) مطابق حرفياً لنفس الفاتورة بلا شعار ولا علامة مائية، لكل الأحجام.
//   3) نشرات الأسعار (الموقع والنسخ الثابتة للزبائن) وreceipt.html (مستند A4، لا علاقة له
//      بالكاشير الحراري) على الشعار الجديد. الملف القديم ozk-logo.png باقٍ فقط لأن روابط
//      خارجية قديمة قد تشير إليه؛ لا تستعمله أي واجهة نشطة.
// ============================================================================
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`✓ ${name}`); } catch (error) { failed += 1; console.error(`✗ ${name}\n  ${error.message}`); }
}

const ICONS = {
  "ozk-logo-2026.png": null, "ozk-logo-2026-lockup.png": null, "ozk-logo-2026-dark.png": null,
  "ozk-logo-2026-mono.png": null, "ozk-watermark-2026.png": null,
  "ozk-app-icon-2026-512.png": [512, 512], "ozk-app-icon-2026-192.png": [192, 192],
  "ozk-apple-touch-icon-2026.png": [180, 180], "ozk-favicon-2026.png": [48, 48],
};

// ===== 1) نصّي =====
const invJs = read("src/documents/invoice/ozk-invoice.js");
const winJs = read("tools/ameen-autoprint/invoice-html.js");
const appJs = read("src/app.js");
const indexHtml = read("index.html");
const manifest = JSON.parse(read("public/manifest.webmanifest"));
const sw = read("public/service-worker.js");

await check("كل الأصول الجديدة موجودة، والمرجع الأصلي محفوظ، والشعار القديم باقٍ لمستهلكيه", () => {
  for (const name of Object.keys(ICONS)) assert.ok(existsSync(path.join(root, "public/icons", name)), name);
  assert.ok(existsSync(path.join(root, "docs/brand/ozk-logo-2026-source.png")), "المرجع الأصلي");
  assert.ok(existsSync(path.join(root, "public/icons/ozk-logo.png")), "ozk-logo.png القديم");
});
await check("فاتورة الموقع: الشعار الأفقي بارتفاع 46px كما كان، والعلامة المائية للطباعة وحدها", () => {
  assert.ok(invJs.includes('src="public/icons/ozk-logo-2026-lockup.png" class="rlogo"'));
  assert.ok(invJs.includes(".ozk-inv .rlogo{height:46px;width:auto}"));
  assert.ok(invJs.includes(".ozk-inv .inv-wm{display:none}"));
  assert.ok(/@media print\{\.ozk-inv \.inv-wm\{display:block;position:fixed;/.test(invJs));
  assert.ok(invJs.includes('const WATERMARK_SRC = "public/icons/ozk-watermark-2026.png";'));
  assert.ok(!invJs.includes("public/icons/ozk-logo.png"), "بقي الشعار القديم في القالب");
});
await check("PDF الهاتف يرسم العلامة المائية لفاتورة الجملة وحدها، وفشلها لا يُفشل التصدير", () => {
  assert.ok(appJs.includes("if (pdf && options.watermark) await stampPortablePdfWatermark(pdf, options.watermark);"));
  assert.ok(appJs.includes(`const watermark = String(bodyHtml).includes('class="ozk-inv"') && typeof OZK_INVOICE !== "undefined" ? OZK_INVOICE.WATERMARK_SRC : "";`));
  assert.ok(/async function stampPortablePdfWatermark\(pdf, src\) \{\n  try \{[\s\S]*?\} catch \(error\) \{\n    console\.warn/.test(appJs));
});
await check("قالب Windows: الشعار 46px ومضمَّن data URI بغياب آمن، والعلامة المائية للطباعة وحدها", () => {
    assert.ok(winJs.includes(".logo { height:46px; width:auto; display:block; }"));
  assert.ok(winJs.includes('${brand.logo ? `<img class="logo" src="${brand.logo}" alt="OZK TOBACCO">` : ""}'));
  assert.ok(winJs.includes(".wm { display:none; }"));
  assert.ok(/@media print \{ \.wm \{ display:block; position:fixed;/.test(winJs));
  assert.ok(read("scripts/build-manual-a4-print-bundle.mjs").includes('["ozk-logo-2026-lockup.png", "ozk-watermark-2026.png"]'));
});
await check("أيقونات PWA والمتصفح بأسماء 2026، والكاش المسبق يشملها", () => {
  const srcs = manifest.icons.map((icon) => icon.src);
  assert.deepEqual(srcs, ["icons/ozk-app-icon-2026-192.png", "icons/ozk-app-icon-2026-512.png"]);
  // الأيقونات بلا منطقة maskable آمنة (هامش 7%)، فإعلانها maskable يقصّ الدخان والحلقة.
  assert.ok(manifest.icons.every((icon) => icon.purpose === "any"), "purpose any فقط");
  assert.ok(indexHtml.includes('href="public/icons/ozk-apple-touch-icon-2026.png?v=tobacco-'));
  assert.ok(indexHtml.includes('href="public/icons/ozk-favicon-2026.png?v=tobacco-'));
  for (const name of ["ozk-logo-2026.png", "ozk-logo-2026-lockup.png", "ozk-watermark-2026.png", "ozk-app-icon-2026-512.png"]) {
    assert.ok(sw.includes(`"public/icons/${name}"`), name);
  }
});
await check("نشرات الأسعار وreceipt.html على الشعار الجديد، ولا أثر للشعار القديم في الواجهات النشطة", () => {
  assert.equal((appJs.match(/\/public\/icons\/ozk-logo-2026-lockup\.png`/g) || []).length, 2, "logoSrc النشرتين");
  assert.ok(read("scripts/generate-price-lists.mjs").includes('readFileSync(resolve(root, "public/icons/ozk-logo-2026-lockup.png"))'));
  assert.ok(read("receipt.html").includes('src="public/icons/ozk-logo-2026-lockup.png" class="logo"'));
  const oldB64 = readFileSync(path.join(root, "public/icons/ozk-logo.png")).toString("base64").slice(0, 400);
  for (const rel of ["src/app.js", "src/documents/invoice/ozk-invoice.js", "src/price-list-template.js", "index.html", "receipt.html",
    "public/downloads/index.html", "public/downloads/price-list-usd.html", "public/downloads/price-list-syp-14050.html",
    "public/downloads/price-list-wazari-usd.html", "public/downloads/price-list-wazari-syp-14050.html",
    "scripts/generate-price-lists.mjs", "tools/ameen-autoprint/invoice-html.js"]) {
    const text = read(rel);
    assert.ok(!text.includes("icons/ozk-logo.png"), `${rel}: مسار الشعار القديم`);
    assert.ok(!text.includes(oldB64), `${rel}: الشعار القديم مضمَّناً base64`);
  }
});
await check("أيقونة إشعارات Push لم تُمسّ (منظومة الإشعارات خارج النطاق)", () => {
  assert.ok(sw.includes('icon:notification.icon||"public/icons/ozk-ios-full-notification-icon.png"'));
});

// ===== 2) بكسلات + تخطيط (Chromium) =====
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const pixels = async (name) => page.evaluate(async (dataUrl) => {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let maxA = 0, darkInk = 0, ink = 0, nonGold = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (!a) continue;
      ink += 1;
      maxA = Math.max(maxA, a);
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (lum < 100) darkInk += 1;
      if (!(d[i] >= d[i + 1] && d[i + 1] >= d[i + 2])) nonGold += 1;
    }
    const corner = (x, y) => d[(y * c.width + x) * 4 + 3];
    return { w: c.width, h: c.height, maxA, darkInk, ink, nonGold,
      corners: [corner(0, 0), corner(c.width - 1, 0), corner(0, c.height - 1), corner(c.width - 1, c.height - 1)] };
  }, "data:image/png;base64," + readFileSync(path.join(root, "public/icons", name)).toString("base64"));

  await check("الشعار الشفاف والأفقي: حواف شفافة تماماً (لا مربع ولا خلفية سوداء)", async () => {
    for (const name of ["ozk-logo-2026.png", "ozk-logo-2026-lockup.png"]) {
      const p = await pixels(name);
      assert.deepEqual(p.corners, [0, 0, 0, 0], name);
      assert.ok(p.ink > p.w * p.h * 0.15, `${name}: الشعار شبه فارغ`);
    }
  });
  await check("العلامة المائية: ذهبية خفيفة (شفافية ≤ 10%) بلا أي بكسل داكن", async () => {
    const p = await pixels("ozk-watermark-2026.png");
    assert.ok(p.maxA <= 26, `أقصى شفافية ${p.maxA}/255`);
    assert.equal(p.darkInk, 0, "بكسلات داكنة في العلامة المائية");
    assert.equal(p.nonGold, 0, "بكسلات خارج درجات الذهبي");
  });
  await check("الأيقونات بأبعادها المعلنة", async () => {
    for (const [name, size] of Object.entries(ICONS)) {
      if (!size) continue;
      const p = await pixels(name);
      assert.deepEqual([p.w, p.h], size, name);
    }
  });

  const { buildInvoiceHtml } = require(path.join(root, "tools/ameen-autoprint/invoice-html.js"));
  const { PAPERS, pdfOptions, applyPaperCss } = require(path.join(root, "tools/manual-a4-print/lib/paper.js"));
  const NAMES = ["اوسكار طويل", "جيتان قصير", "كابتن بلاك كوين ذهبي جديد بعلبة كرتون مقوّى", "غلواز كوين أحمر"];
  const UNITS = ["كرتونة", "شرحة", "علبة"];
  const invoice = (n, units = 1) => ({ number: 9001, date: "2026-12-01", customer: "زبون اختبار", currencyIso: "USD", total: 5538,
    discount: 38, extra: 0.17, firstPay: 0, customerBalanceFound: true, customerBalance: 12670,
    items: Array.from({ length: n }, (_, i) => ({ name: NAMES[i % NAMES.length], unit: UNITS[i % units], qty: (i % 3) + 1 })) });
  const strip = (html) => html.replace(/<img class="logo" [^>]*>/, "").replace(/<img class="wm" [^>]*>/, "");
  const measure = async (html, paper) => {
    await page.emulateMedia({ media: "print" });
    await page.setContent(applyPaperCss(html, paper), { waitUntil: "load" });
    const head = await page.evaluate(() => document.querySelector(".head").getBoundingClientRect().height);
    const pdf = await page.pdf(pdfOptions(paper));
    return { head, pages: (pdf.toString("latin1").match(/\/Type\s*\/Page(?!s)/g) || []).length };
  };

  await check("قالب Windows يحمل الشعار والعلامة المائية فعلاً", async () => {
    const html = buildInvoiceHtml(invoice(3));
    assert.ok(/<img class="logo" src="data:image\/png;base64,/.test(html));
    assert.ok(/<img class="wm" src="data:image\/png;base64,/.test(html));
  });
  for (const [label, paper] of [["A4", PAPERS.A4], ["A5", PAPERS.A5]]) {
    await check(`قالب Windows ${label}: ارتفاع الرأس وعدد الأوراق مطابقان للفاتورة بلا شعار (1…100 صنف)`, async () => {
      for (const n of [1, 5, 11, 14, 15, 16, 20, 30, 50, 100]) {
        const html = buildInvoiceHtml(invoice(n));
        const withBrand = await measure(html, paper);
        const without = await measure(strip(html), paper);
        assert.equal(withBrand.head, without.head, `${n} صنف: الرأس ${without.head} ⇒ ${withBrand.head}`);
        assert.equal(withBrand.pages, without.pages, `${n} صنف: الأوراق ${without.pages} ⇒ ${withBrand.pages}`);
      }
    });
  }
  // مسح 1–25 صنفاً بوحدة واحدة وبثلاث وحدات (درس #455: سطر الإجمالي بعدة وحدات قلب فاتورة 12 صنفاً لورقتين).
  await check("قالب Windows A4: مسح 1–25 صنفاً بوحدة وبثلاث وحدات — الرأس والأوراق مطابقة", async () => {
    for (const units of [1, 3]) {
      for (let n = 1; n <= 25; n += 1) {
        const html = buildInvoiceHtml(invoice(n, units));
        const withBrand = await measure(html, PAPERS.A4);
        const without = await measure(strip(html), PAPERS.A4);
        assert.deepEqual(withBrand, without, `${n} صنف بـ${units} وحدة`);
      }
    }
  });
} finally {
  await browser.close();
}

if (failed) {
  console.error(`\n${failed} فحص فشل`);
  process.exit(1);
}
console.log("\nشعار 2026: كل الفحوص ناجحة");
