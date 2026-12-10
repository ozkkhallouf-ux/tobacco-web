// ============================================================================
// تقسيم صفحات فاتورة الجملة A4 (tools/ameen-autoprint/invoice-html.js) — القالب
// المشترك بين أداة الطباعة اليدوية A4 ومراقب الطباعة التلقائية وعامل أرشفة Drive.
//
// العطل (فاتورة 1100، 2026-10-25): فاتورة 11 سطراً خرجت صفحتين، الثانية لا تحمل
// إلا سطر التذييل. السبب: حشوة الإطار الرأسية تبقى في الطباعة رغم إخفاء الإطار،
// والتذييل آخر عنصر فينزلق وحده.
//
// العطل الثاني (فاتورة 1400، 2026-11-30): الخاتمة كلها كانت كتلة واحدة لا تُشطر
// (`.closing{break-inside:avoid}`)، فإن لم تتسع كاملة انتقلت كلها إلى ورقة ثانية وتركت
// فراغاً كبيراً تحت الجدول. صار كل سطر ملخص وصفة البيع والختم (ملتصقاً بالتذييل) كتلاً
// مستقلة تملأ الصفحة حتى الهامش.
//
// الفحص يولّد PDF حقيقياً بـChromium (نفس pdfOptions) لفواتير قصيرة وطويلة
// ومتعددة الصفحات وA5، ثم يقرأ محتوى كل صفحة: يلوّن الاختبار وحده (CSS لون فقط،
// بلا أثر على التخطيط) أسطر الجدول وملخص الدفع والختم والتذييل بألوان فريدة،
// ويبحث عن أوامر الرسم بها في تيار كل صفحة بعد فك ضغطه.
// ============================================================================
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { buildInvoiceHtml } = require(path.join(root, "tools/ameen-autoprint/invoice-html.js"));
const { PAPERS, pdfOptions, applyPaperCss } = require(path.join(root, "tools/manual-a4-print/lib/paper.js"));

// ألوان العلامات: قيم صافية يكتبها Chromium في تيار الصفحة «r g b rg» حرفياً.
const MARK = { row: "1 1 0 rg", sums: "1 0 1 rg", seal: "0 1 1 rg", foot: "0 0 1 rg" };
const MARK_CSS = `<style>
  table tbody tr:not(.totrow):not(.closing-row) > td { color:#ffff00 !important; }
  .rows .row, .rows .row b { color:#ff00ff !important; }
  .seal, .seal div { color:#00ffff !important; }
  .seal { opacity:1 !important; } /* الشفافية ترسم الختم في XObject منفصل خارج تيار الصفحة */
  .foot, .foot span { color:#0000ff !important; }
</style>`;

const NAMES = ["اوسكار طويل", "اوسكار سليم فضي", "جيتان قصير", "كابتن بلاك كور اسود جديد", "كابتن بلاك كوين ذهبي",
  "اليغانس طويل فضي", "غلواز كوين أحمر", "غلواز كوين أصفر", "أوريس منغا", "روز طويل فضي", "يونايتد"];
const LONG = " صنف باسم طويل جداً جداً لاختبار التفاف السطر داخل خلية الجدول عند الطباعة";

// prices: عمودا سعر الوحدة والإجمالي (خيار عامل الأرشفة وحده) بأعرض أرقام متوقعة.
// units: عدد الوحدات المختلفة بين الأسطر (سطر «إجمالي الفاتورة» يحمل مجموعاً لكل وحدة).
const UNITS = ["كرتونة", "شرحة", "علبة"];
function invoice(n, { discount = false, longItems = false, extra = false, prices = false, units = 1 } = {}) {
  return {
    number: 9001, date: "2026-10-25", customer: "زبون اختبار", currencyIso: "USD",
    total: 5538, discount: discount ? 38 : 0, extra: extra ? 0.17 : 0, firstPay: 0, customerBalanceFound: true, customerBalance: 12670,
    items: Array.from({ length: n }, (_, i) => ({ name: NAMES[i % NAMES.length] + (longItems ? LONG : ""), unit: UNITS[i % units], qty: (i % 3) + 1,
      ...(prices ? { unitPrice: 12345.678, lineTotal: 123456.789 } : {}) })),
  };
}
const htmlFor = (n, opts) => buildInvoiceHtml(invoice(n, opts), { linePrices: Boolean(opts && opts.prices) });

// تيارات محتوى الصفحات بترتيب /Kids (شجرة الصفحات قد تتداخل).
function pageContents(pdf) {
  const s = pdf.toString("latin1");
  const objects = new Map();
  for (const m of s.matchAll(/(\d+) 0 obj\s*([\s\S]*?)endobj/g)) objects.set(Number(m[1]), { body: m[2], at: m.index + m[0].indexOf(m[2]) });
  const streamOf = (id) => {
    const o = objects.get(id);
    const len = /\/Length (\d+)( 0 R)?/.exec(o.body);
    const n = len[2] ? Number(/^\s*(\d+)/.exec(objects.get(Number(len[1])).body)[1]) : Number(len[1]);
    const start = o.at + o.body.indexOf("stream") + "stream".length + (s[o.at + o.body.indexOf("stream") + 6] === "\r" ? 2 : 1);
    const raw = pdf.subarray(start, start + n);
    return /\/FlateDecode/.test(o.body) ? zlib.inflateSync(raw).toString("latin1") : raw.toString("latin1");
  };
  const rootPages = [...objects.entries()].find(([, o]) => /\/Type\s*\/Pages/.test(o.body) && !/\/Parent/.test(o.body));
  const out = [];
  const walk = (id) => {
    const o = objects.get(id).body;
    if (/\/Type\s*\/Pages/.test(o)) {
      for (const k of /\/Kids\s*\[([^\]]*)\]/.exec(o)[1].matchAll(/(\d+) 0 R/g)) walk(Number(k[1]));
      return;
    }
    const c = /\/Contents\s*(?:\[\s*)?(\d+) 0 R/.exec(o);
    out.push(streamOf(Number(c[1])));
  };
  walk(rootPages[0]);
  return out;
}

const browser = await chromium.launch(process.env.OZK_CHROME_PATH ? { executablePath: process.env.OZK_CHROME_PATH } : {});
const page = await browser.newPage();
async function layout(n, opts, paperKey = "A4") {
  const paper = PAPERS[paperKey];
  const html = applyPaperCss(htmlFor(n, opts), paper).replace("</head>", `${MARK_CSS}</head>`);
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  const pdf = await page.pdf(pdfOptions(paper));
  return pageContents(pdf).map((c) => Object.fromEntries(Object.entries(MARK).map(([k, v]) => [k, new RegExp(`(^|\\s)${v}(\\s|$)`).test(c)])));
}

let cases = 0;
try {
  // ١) فاتورة 1100 (11 سطراً، بلا حسم): صفحة واحدة كاملة.
  const f1100 = await layout(11, {});
  assert.equal(f1100.length, 1, "فاتورة 11 سطراً بلا حسم تخرج صفحة واحدة");
  assert.deepEqual(f1100[0], { row: true, sums: true, seal: true, foot: true }, "الصفحة الواحدة تحمل الجدول والملخص والختم والتذييل");
  // سطرا «تدوير» و«الصافي» يأخذان مكان سطرين من الجدول كسطرَي الحسم والصافي تماماً:
  // صفحة واحدة حتى 10 أسطر بتدوير، و9 بحسم وتدوير معاً (و12 بلا ملخص إضافي).
  for (const [n, opts] of [[10, { extra: true }], [9, { discount: true, extra: true }]]) {
    const one = await layout(n, opts);
    assert.equal(one.length, 1, `فاتورة ${n} أسطر ${JSON.stringify(opts)} تخرج صفحة واحدة`);
    assert.deepEqual(one[0], { row: true, sums: true, seal: true, foot: true }, "الجدول والملخص والختم والتذييل في الصفحة نفسها");
  }

  // ١أ) شكل فاتورة 1400 (2026-11-30) وفاتورة 2926 (13 سطراً بالأسعار، 2026-12-02): الخاتمة لا تتسع للورقة الأولى
  // إلا بقليل، فكان الختم والتذييل ينتقلان وحدهما إلى ورقة ثانية. قرار عمر (2026-12-03): بلا أي تصغير للخط؛
  // الورقة الأولى تمتلئ بالأسطر، وآخر سطر وحده ينتقل مع الإجمالي والخاتمة.
  for (const [n, opts] of [[11, { discount: true }], [11, { discount: true, prices: true }], [13, { prices: true }], [13, {}]]) {
    const pages = await layout(n, opts);
    assert.ok(pages.length <= 2, `${n} سطراً ${JSON.stringify(opts)}: ورقتان على الأكثر`);
    assert.deepEqual(pages[pages.length - 1], { row: true, sums: true, seal: true, foot: true }, "الورقة الأخيرة: أسطر + ملخص + ختم + تذييل");
  }
  // الخاتمة المضغوطة (الختم بجانب ملخص الدفع، 2026-12-03): ورقة واحدة حتى 16 سطراً بلا حسم، و2926 (13 بالأسعار)
  // و1400 (11 بحسم) ورقة واحدة، بلا أي تصغير.
  for (const [n, opts] of [[13, { prices: true }], [11, { discount: true, prices: true }], [16, {}], [16, { prices: true }]]) {
    const pages = await layout(n, opts);
    assert.equal(pages.length, 1, `${n} سطراً ${JSON.stringify(opts)}: ورقة واحدة بالخاتمة المضغوطة`);
    assert.deepEqual(pages[0], { row: true, sums: true, seal: true, foot: true });
  }
  // ذيل الجدول سطر واحد بالضبط (لا 2–3): الورقة الأولى لا تُفرَّغ من أسطر تتسع لها، ولا سكربت ملاءمة ولا zoom.
  for (const n of [1, 2, 3, 13, 20]) {
    await page.setContent(htmlFor(n, {}), { waitUntil: "load" });
    const t = await page.evaluate(() => ({
      tail: document.querySelectorAll("tbody.tail tr:not(.totrow):not(.closing-row)").length,
      scripts: document.querySelectorAll("script").length,
      zebra: [...document.querySelectorAll("tbody tr:not(.closing-row)")].map((tr) => getComputedStyle(tr.cells[0]).backgroundColor),
    }));
    assert.equal(t.tail, 1, `${n} سطراً: سطر واحد يرافق الخاتمة`);
    assert.equal(t.scripts, 0, `${n} سطراً: لا سكربت ملاءمة في القالب`);
    const cream = t.zebra[1] || null;
    t.zebra.forEach((bg, i) => { if (i < n) assert.equal(bg === cream, i % 2 === 1, `${n} سطراً: تناوب لون السطر ${i + 1} كما كان`); });
  }
  // الفاتورة 1415 (4 أوراق) و99015 (2026-12-02): كانت الورقة الأخيرة سطر الرصيد وصفة البيع والختم والتذييل بلا أي سطر
  // من الجدول. قرار عمر: الختم والتذييل لا ينتقلان أبداً إلى ورقة بلا أسطر من الجدول؛ آخر سطرين من الجدول وسطر
  // الإجمالي والخاتمة كلها سلسلة واحدة. عدد الأوراق لا يزيد.
  const f20 = await layout(20, {});
  assert.equal(f20.length, 2, "20 سطراً: ورقتان كما كانت");
  assert.deepEqual(f20[1], { row: true, sums: true, seal: true, foot: true }, "20 سطراً: الورقة الأخيرة تحمل أسطراً من الجدول مع الملخص والختم والتذييل");

  // ١ب) مجموع الكميات بعدة وحدات (#455) على سطر واحد: لا يطيل سطر الإجمالي فلا يزيد ورقة.
  // العطل المصحَّح: الوحدات مفصولة بـ<br> جعلت فاتورة 12 سطراً بوحدتين صفحتين بدل واحدة.
  const multi = await layout(12, { units: 2 });
  assert.equal(multi.length, 1, "فاتورة 12 سطراً بوحدتين تخرج صفحة واحدة");
  for (const opts of [{}, { prices: true }, { discount: true, extra: true }]) {
    for (let n = 1; n <= 25; n++) {
      const single = (await layout(n, opts)).length;
      for (const units of [2, 3]) {
        assert.equal((await layout(n, { ...opts, units })).length, single,
          `${n} سطراً ${JSON.stringify(opts)} بـ${units} وحدات: عدد الصفحات كما بوحدة واحدة`);
        cases++;
      }
    }
  }

  // ٢) لا قص ولا تصغير: أحجام الخط وعرض الجدول كما هي في وسط الطباعة.
  await page.emulateMedia({ media: "print" });
  await page.setContent(buildInvoiceHtml(invoice(3)), { waitUntil: "load" });
  const css = await page.evaluate(() => {
    const px = (sel, prop) => { const el = document.querySelector(sel); return el ? getComputedStyle(el)[prop] : null; };
    return { td: px("td", "fontSize"), th: px("th", "fontSize"), row: px(".row", "fontSize"), foot: px(".foot", "fontSize"),
      big: px(".amount-box .big", "fontSize"), wrapX: px(".wrap", "paddingLeft"), docX: px(".doc", "paddingLeft"),
      repeatHead: px("thead", "display"), zoom: px(".wrap", "zoom") };
  });
  assert.deepEqual(css, { td: "13px", th: "12px", row: "14px", foot: "11px", big: "26px", wrapX: "14px", docX: "22px", repeatHead: "table-header-group", zoom: "1" },
    "أحجام الخط والحشوة الأفقية ثابتة، ورأس الجدول thead يتكرر في كل صفحة");
  // ٢ب) بالأسعار وأسماء طويلة: لا تجاوز لعرض الصفحة، والأرقام لا تلتف، ورأس الجدول يتكرر.
  for (const paperKey of ["A4", "A5"]) {
    await page.setContent(applyPaperCss(htmlFor(45, { prices: true, longItems: true }), PAPERS[paperKey]), { waitUntil: "load" });
    const fit = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      tableOverflow: document.querySelector("table").scrollWidth - document.querySelector(".doc").clientWidth,
      numWrap: [...document.querySelectorAll("td.num")].filter((td) => getComputedStyle(td).whiteSpace !== "nowrap").length,
      repeatHead: getComputedStyle(document.querySelector("thead")).display,
      heads: [...document.querySelectorAll("thead th")].map((th) => th.textContent),
    }));
    assert.ok(fit.overflow <= 0 && fit.tableOverflow <= 0, `${paperKey} بالأسعار: لا تجاوز للعرض ${JSON.stringify(fit)}`);
    assert.equal(fit.repeatHead, "table-header-group", `${paperKey} بالأسعار: رأس الجدول يتكرر`);
    assert.equal(fit.numWrap, 0, `${paperKey} بالأسعار: خلايا الأرقام لا تلتف`);
    assert.deepEqual(fit.heads, ["#", "الصنف", "الكمية", "سعر الوحدة", "الإجمالي"]);
  }
  await page.emulateMedia({ media: null });

  // ٣) قصيرة وطويلة ومتعددة الصفحات، A4 وA5.
  // الحسم والتدوير معاً أطول ملخص ممكن (سطرا الحسم والتدوير والصافي)، ومع عمودي الأسعار أعرض جدول.
  const VARIANTS = [["A4", {}], ["A4", { discount: true }], ["A4", { discount: true, extra: true }], ["A4", { longItems: true }],
    ["A5", {}], ["A5", { discount: true, extra: true }],
    ["A4", { prices: true }], ["A4", { prices: true, discount: true, longItems: true }], ["A5", { prices: true }],
    ["A4", { prices: true, discount: true, extra: true, longItems: true }], ["A5", { prices: true, discount: true, extra: true }]];
  for (const [paperKey, opts] of VARIANTS) {
    for (const n of [1, 8, 10, 11, 12, 13, 15, 20, 22, 25, 30, 40, 45, 50, 60]) {
      const pages = await layout(n, opts, paperKey);
      const label = `${paperKey} ${JSON.stringify(opts)} ${n} سطراً`;
      const last = pages[pages.length - 1];
      // التوزيع ديناميكي (2026-11-30): أقسام الخاتمة تتبع الجدول مباشرة وما لا يتسع ينتقل
      // وحده، فقد ينتهي الجدول وملخص الدفع في صفحة والختم مع التذييل في التالية — لكن الختم
      // لا يُفصل عن التذييل، ولا ورقة فارغة، ولا ورقة بالتذييل وحده.
      assert.ok(last.seal && last.foot, `${label}: الختم والتذييل معاً في الصفحة الأخيرة`);
      assert.ok(last.sums || last.row, `${label}: الختم والتذييل لا ينتقلان وحدهما إلى ورقة (${JSON.stringify(pages)})`);
      assert.ok(last.row && last.sums, `${label}: ورقة الختم تحمل أسطراً من الجدول وملخص الدفع كاملاً معها (${JSON.stringify(pages)})`);
      assert.ok(pages.slice(0, -1).every((p) => !p.sums), `${label}: ملخص الدفع لا يتوزع على ورقتين`);
      assert.ok(pages.some((p) => p.sums), `${label}: ملخص الدفع مطبوع`);
      pages.forEach((p, i) => {
        assert.ok(p.row || p.sums || p.seal, `${label}: الصفحة ${i + 1} ليست فارغة`);
        assert.equal(p.foot, p.seal, `${label}: الصفحة ${i + 1} الختم والتذييل لا ينفصلان`);
        if (i < pages.length - 1) assert.ok(!p.foot && !p.seal, `${label}: الصفحة ${i + 1} لا ختم ولا تذييل قبل الأخيرة`);
      });
      assert.ok(pages.some((p) => p.row), `${label}: أسطر الجدول موجودة`);
      cases++;
    }
  }

  // ٤) التقسيم المرن (flowPages) لفاتورتي الأداة اليدوية: الدولار (usdDetail) والطريق (بالأسعار بلا أسطر الحساب).
  // قرار عمر 2026-12-10 14:59Z يلغي لهما قاعدة 12-02/12-03: الأسطر تملأ كل ورقة، ثم الإجمالي، ثم الحسم/التدوير/الصافي
  // سطراً سطراً، ثم كتلة لا تُشطر: أسطر الرصيد معاً + صفة البيع + الختم + التذييل. يجوز أن تخلو الورقة الأخيرة من الأصناف.
  const FLOW_MARK = `<style>.closing > .row, .closing > .row b { color:#ff0000 !important; }</style>`;
  const EARLY = "1 0 0 rg";
  const flowHtml = (n, { road = false, long = false, flow = true } = {}) => {
    const inv = invoice(n, { discount: true, longItems: long, prices: true });
    if (road) inv.currencyIso = "SYP"; else inv.customerPreviousBalance = 100;
    return buildInvoiceHtml(inv, road ? { linePrices: true, accountRows: false, flowPages: flow } : { usdDetail: true, flowPages: flow });
  };
  async function flowLayout(html) {
    await page.setContent(html.replace("</head>", `${MARK_CSS}${FLOW_MARK}</head>`), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const pdf = await page.pdf(pdfOptions(PAPERS.A4));
    return pageContents(pdf).map((c) => {
      const has = (v) => new RegExp(`(^|\\s)${v}(\\s|$)`).test(c);
      return { row: has(MARK.row), early: has(EARLY), sums: has(MARK.sums), seal: has(MARK.seal), foot: has(MARK.foot) };
    });
  }
  // الخيار مطفأ ⇒ الناتج حرفياً كما كان (الطباعة التلقائية والأرشفة على قاعدة الذيل).
  assert.equal(buildInvoiceHtml(invoice(17), { flowPages: false }), buildInvoiceHtml(invoice(17)));
  assert.equal(buildInvoiceHtml(invoice(17), { flowPages: "yes" }), buildInvoiceHtml(invoice(17)), "الخيار صريح true فقط");
  // الحالات الـ22 في طلب عمر وما حولها: عدد الأوراق لا يزيد أبداً عن قاعدة الذيل، والعدد المتوقع مثبّت.
  const EXPECT = { usd: { 10: 1, 16: 2, 17: 2, 18: 2, 20: 2, 30: 2, 50: 3, 100: 4 }, road: { 10: 1, 16: 1, 17: 1, 18: 2, 20: 2, 30: 2, 50: 3, 100: 4 } };
  for (const road of [false, true]) {
    for (const n of [1, 5, 10, 16, 17, 18, 20, 25, 30, 40, 50, 60, 100]) {
      for (const long of [false, true]) {
        const label = `${road ? "طريق" : "دولار"} ${n} صنفاً${long ? " بأسماء طويلة" : ""}`;
        const pages = await flowLayout(flowHtml(n, { road, long }));
        const tail = await flowLayout(flowHtml(n, { road, long, flow: false }));
        assert.ok(pages.length <= tail.length, `${label}: ${pages.length} ورقة > ${tail.length} بقاعدة الذيل`);
        const kind = road ? "road" : "usd";
        if (!long && EXPECT[kind][n]) assert.equal(pages.length, EXPECT[kind][n], `${label}: عدد الأوراق`);
        const last = pages[pages.length - 1];
        assert.ok(last.seal && last.foot, `${label}: الختم والتذييل في الورقة الأخيرة`);
        assert.ok(last.sums, `${label}: أسطر الملخص والرصيد مع الختم`);
        pages.forEach((pg, i) => {
          assert.ok(pg.row || pg.early || pg.sums || pg.seal, `${label}: الورقة ${i + 1} ليست فارغة`);
          assert.equal(pg.foot, pg.seal, `${label}: الورقة ${i + 1} الختم والتذييل لا ينفصلان`);
          if (i < pages.length - 1) assert.ok(!pg.seal && !pg.sums, `${label}: الورقة ${i + 1} لا رصيد ولا ختم قبل الأخيرة`);
        });
        assert.equal(pages.filter((pg) => pg.sums).length, 1, `${label}: أسطر الملخص والرصيد في ورقة واحدة`);
        cases++;
      }
    }
  }
  // ملء الورقة: فاتورة الدولار 17 و18 و20 صنفاً — الحسم والصافي يتبعان الجدول في الورقة الأولى، والرصيد والختم في الثانية.
  for (const n of [17, 18, 20]) {
    const pages = await flowLayout(flowHtml(n));
    assert.deepEqual(pages.map((pg) => [pg.row, pg.early, pg.sums]), [[true, true, false], [false, false, true]], `دولار ${n}: توزيع الأوراق`);
  }
  // طريق 17 صنفاً: ورقة واحدة كاملة؛ 18: كل الأصناف في الأولى والخاتمة وحدها في الثانية.
  assert.equal((await flowLayout(flowHtml(17, { road: true }))).length, 1);
  assert.deepEqual((await flowLayout(flowHtml(18, { road: true }))).map((pg) => pg.row), [true, false]);
} finally {
  await browser.close();
}
console.log(`check-invoice-a4-pagination: اجتاز ${cases + 4} حالة (فاتورة 1100 صفحة واحدة، والتدوير بلا ورقة زائدة حتى 10 أسطر، الخاتمة مع آخر سطر من الجدول بلا تصغير، لا ختم ولا تذييل بلا أسطر، الخط والعرض ثابتان).`);
