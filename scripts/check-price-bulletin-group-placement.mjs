// فحص التوزيع الثلاثي للنشرة على DOM حقيقي وملف PDF حقيقي: أعمدة متساوية بلا تداخل ولا
// خروج عن الورقة، أسماء طويلة تلتفّ ولا تُقصّ، وحدات استثنائية وأسعار كبيرة وعشرية،
// ونفس الهندسة في الثيمين. منطق التوزيع نفسه في check-price-bulletin-group-packing.mjs.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import path from "node:path";

const source = ["src/bulletin-layout.js", "src/price-list-template.js"]
  .map((file) => readFileSync(path.resolve(file), "utf8")).join("\n");
const fontFace = (subset, range) => {
  const data = readFileSync(path.resolve(`public/fonts/cairo/cairo-3.130-${subset}-700.woff2`)).toString("base64");
  return `@font-face{font-family:Cairo;font-weight:100 900;src:url(data:font/woff2;base64,${data}) format("woff2");unicode-range:${range}}`;
};
const fontCss = fontFace("arabic", "U+0600-06FF,U+FB50-FEFF") + fontFace("latin", "U+0000-00FF");

let failed = 0;
const check = (label, condition, detail) => {
  if (condition) console.log(`  ✅ ${label}`);
  else { failed += 1; console.error(`  ❌ ${label}\n     ${JSON.stringify(detail)}`); }
};

const LONG = "صنف باسم طويل جداً جداً يتجاوز عرض الخلية بشكل واضح — مع ملاحظة طويلة أيضاً تشرح تفاصيل كثيرة عن هذا الصنف";
const item = (name, price = "1,234.50 $", unit = "كرتونة") => ({ name, price, unit });
const group = (name, count, make = (i) => item(`${name} صنف ${i + 1}`)) => ({ name, items: Array.from({ length: count }, (_, i) => make(i)) });
const SCENARIOS = {
  "أصناف قليلة": [group("ماستر", 3), group("غلواز", 2), group("فحم", 1)],
  "ورقة ممتلئة بحالات خاصة": [
    { name: "ماستر", items: [item(LONG), item("سعر كبير", "123,456,789 ل.س"), item("سعر عشري", "0.125 $"), item("وحدة مختلفة", "15 $", "شرحة"),
      item("كلمةبلافراغاتطويلةجداًجداًجداًجداًجداًجداًجداًجداًجداًجداً", "123,456,789 ل.س", "كروز")] },
    ...Array.from({ length: 24 }, (_, i) => group(`مجموعة ${i + 1}`, 1 + (i * 5) % 9)),
    { name: "اسم مجموعة طويل جداً لا يتّسع في سطر واحد داخل عمود ضيق أبداً", items: [item("صنف")] }
  ],
  "أصناف كثيرة جداً": Array.from({ length: 60 }, (_, i) => group(`مجموعة ${i + 1}`, i % 7 === 0 ? 30 : 1 + (i % 9)))
};

const browser = await chromium.launch();
try {
  for (const [name, groups] of Object.entries(SCENARIOS)) {
    const geometry = {};
    for (const theme of ["dark", "light"]) {
      const page = await browser.newPage({ viewport: { width: 794, height: 1123 } });
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8">
        <style>${fontCss}body{margin:0}</style>
        <script>${source}</script></head><body></body></html>`);
      await page.evaluate(async ({ groups, theme }) => {
        await document.fonts.load("700 12px Cairo", "ا1");
        const T = window.OZKPriceListTemplate;
        const options = { logoSrc: "", issueDate: T.formatArabicIssueDate(new Date()), badgeClass: "badge-usd",
          badgeLabelHtml: "دولار", unitLabel: "سعر الكرتونة (جملة)", baseUnit: "كرتونة", theme };
        document.body.innerHTML = T.render({ ...options, groups });
        const layout = T.measureLayout(document.querySelector(".ozk-price-list"), groups, options);
        document.body.innerHTML = T.render({ ...options, groups, layout });
        window.layout = layout;
      }, { groups, theme });
      await page.emulateMedia({ media: "print" });
      const seen = await page.evaluate(() => {
        const A4 = window.OZKPriceListTemplate.A4_HEIGHT_PX;
        const box = (el) => el.getBoundingClientRect();
        const textBox = (el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect(); };
        const pages = [...document.querySelectorAll(".price-list-columns")];
        const problems = { overlap: [], clipped: [], outside: [], orphan: [], gap: [] };
        const pageInfo = pages.map((el, index) => {
          const top = index ? box(el).top : box(document.querySelector(".ozk-price-list")).top;
          const stacks = [...el.querySelectorAll(".price-list-column-stack")];
          return {
            widths: stacks.map((s) => box(s).width),
            lefts: stacks.map((s) => box(s).left),
            bottoms: stacks.map((s) => { const last = s.querySelector(".price-list-group:last-child"); return last ? box(last).bottom - top : 0; }),
            limit: A4
          };
        });
        document.querySelectorAll(".price-list-column-stack").forEach((stack) => {
          const groups = [...stack.children];
          groups.forEach((g, i) => {
            if (!g.querySelector("tr")) problems.orphan.push(g.textContent.trim());
            if (i && box(g).top < box(groups[i - 1]).bottom - 0.1) problems.overlap.push(g.textContent.trim().slice(0, 40));
            if (i && box(g).top - box(groups[i - 1]).bottom > 6) problems.gap.push(box(g).top - box(groups[i - 1]).bottom);
          });
        });
        document.querySelectorAll(".ozk-price-list tr").forEach((tr) => {
          const nameEl = tr.querySelector("td.name"), priceEl = tr.querySelector("td.price");
          const n = textBox(nameEl), p = textBox(priceEl), stack = box(tr.closest(".price-list-column-stack"));
          const label = nameEl.textContent.slice(0, 30);
          if (n.left < p.right - 0.5) problems.overlap.push(label);
          if (p.left < stack.left - 0.5 || n.right > stack.right + 0.5) problems.outside.push(label);
          if (nameEl.scrollWidth > nameEl.clientWidth + 1 || n.height > box(tr).height + 1) problems.clipped.push(label);
        });
        document.querySelectorAll(".price-list-group-header").forEach((h) => {
          if (h.scrollWidth > h.clientWidth + 1) problems.clipped.push(h.textContent.trim().slice(0, 40));
        });
        return {
          pageInfo, problems, fontPx: window.layout.fontPx, wrapped: window.layout.wrapped,
          fonts: [...new Set([...document.querySelectorAll("td, .price-list-group-header")].map((el) => getComputedStyle(el).fontFamily.split(",")[0].replace(/["']/g, "")))],
          rows: [...document.querySelectorAll(".ozk-price-list tr")].map((tr) => [tr.querySelector(".name").textContent,
            tr.querySelector(".price-value").textContent, tr.dataset.unit, tr.querySelector(".price-unit")?.textContent || ""].join("|")),
          fills: window.ozkBulletinLayout.layoutMetrics(window.layout)
        };
      });
      const pdf = await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true, margin: { top: "0", bottom: "0", left: "0", right: "0" } });
      await page.close();
      const sheets = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
      geometry[theme] = JSON.stringify([seen.pageInfo, seen.fontPx, seen.rows]);

      const at = `${name} [${theme}]`;
      const expected = groups.flatMap((g) => g.items.map((i) => [i.name, i.price, i.unit, i.unit === "كرتونة" ? "" : i.unit].join("|")));
      check(`${at}: كل صنف مرة واحدة باسمه الكامل وسعره ووحدته`,
        [...seen.rows].sort().join("\n") === [...expected].sort().join("\n"), { drawn: seen.rows.length, expected: expected.length });
      check(`${at}: ثلاثة أعمدة متساوية من اليمين لليسار`, seen.pageInfo.every((p) => p.widths.length === 3
        && Math.max(...p.widths) - Math.min(...p.widths) < 0.5 && p.lefts[0] > p.lefts[1] && p.lefts[1] > p.lefts[2]), seen.pageInfo);
      check(`${at}: لا تداخل ولا قصّ ولا خروج عن العمود ولا عنوان يتيم ولا فراغ مصطنع بين المجموعات`,
        Object.values(seen.problems).every((list) => !list.length), seen.problems);
      check(`${at}: كل عمود داخل ورقته`, seen.pageInfo.every((p) => Math.max(...p.bottoms) <= p.limit - 8), seen.pageInfo.map((p) => p.bottoms));
      check(`${at}: أوراق الملف = الصفحات المخطَّطة (${seen.pageInfo.length})`, sheets === seen.pageInfo.length, { sheets });
      check(`${at}: خط Cairo وحده في الجدول والعناوين`, seen.fonts.join() === "Cairo", seen.fonts);
      if (name !== "أصناف قليلة") {
        check(`${at}: امتلاء كل عمود ≥ 98%`, seen.fills.flat().every((fill) => fill >= 98), seen.fills);
      }
      if (name.startsWith("ورقة ممتلئة")) check(`${at}: الاسم الطويل التفّ فعلاً (الحالة بُنيت)`, seen.wrapped > 0, seen.wrapped);
      if (name === "أصناف كثيرة جداً") check(`${at}: أكثر من ورقة فعلاً`, seen.pageInfo.length > 1, seen.pageInfo.length);
    }
    check(`${name}: الهندسة متطابقة بين الداكن والفاتح`, geometry.dark === geometry.light, "اختلف التوزيع بين الثيمين");
  }
} finally {
  await browser.close();
}

if (failed) {
  console.error(`\n✗ فشل ${failed} فحصاً في توزيع أعمدة النشرة.`);
  process.exit(1);
}
console.log("\n✓ كل فحوص توزيع أعمدة النشرة على DOM وPDF حقيقيين نجحت.");
