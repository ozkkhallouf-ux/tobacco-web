// ============================================================================
// فحص انحداري: **تقرير الذمم الإجمالي A4 بطباعة PDF حقيقية عبر Chromium.**
//
// التصميم (2026-11-30، طلب المالك): جدول للزبائن وجدول للموردين وجدول «حسابات أخرى»،
// لكلٍّ ستة أعمدة (# | الاسم | الرصيد | آخر فاتورة | آخر دفعة | ملاحظات)، والأرصدة
// المعاكسة لطبيعة الفئة في قسم فرعي بآخر جدولها. التوزيع على الأوراق صريح: كل ورقة
// برأسها ورقمها ورأس جدولها، ولا ينقسم صف، و@page بلا هوامش فلا ترويسة متصفح.
//
// يحرس:
//   • عدد أوراق الـPDF الفعلي = عدد الأوراق التي وزّعها الكود (أي فيضان = ورقة زائدة).
//   • كل حساب يظهر مرة واحدة بالضبط، والترقيم متصل داخل كل جدول عبر الأوراق.
//   • رأس الأعمدة في كل ورقة فيها جدول، وخانات الملاحظات فارغة وعمودها ≥ 30%.
//   • التاريخ والمبالغ لا تلتف (white-space:nowrap فعلياً).
//   • exportReportPdf بلا تغيير (10mm)، وقاعدة @page بلا هوامش داخل مستند الذمم تغلبه.
// كل البيانات مصطنعة؛ الدوال حقيقية من src/app.js.
// ============================================================================
import { chromium } from "playwright";
import { readFileSync } from "node:fs";

const appJs = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
let failed = false;
function check(label, condition, detail = "") {
  if (!condition) { console.error(`FAIL: ${label}${detail ? ` — ${detail}` : ""}`); failed = true; }
  else console.log(`ok: ${label}`);
}
const grab = (re, name) => {
  const m = appJs.match(re);
  if (!m) { console.error(`FAIL: تعذّر استخراج ${name} من src/app.js`); failed = true; return ""; }
  return m[0];
};

const ENGINE = [
  grab(/const REPORT_STYLE = `<style>[\s\S]*?<\/style>`;/, "REPORT_STYLE"),
  grab(/function inventoryPageGeometry\(mode\) \{[\s\S]*?\n\}\n/, "inventoryPageGeometry"),
  grab(/function customerBalance\(item\) \{[\s\S]*?\n\}\n/, "customerBalance"),
  grab(/function customerLimit\(item\) \{[\s\S]*?\n\}\n/, "customerLimit"),
  grab(/function customerLastPaymentAmount\(item\) \{[\s\S]*?\n\}\n/, "customerLastPaymentAmount"),
  grab(/function customerLastPaymentDate\(item\) \{[\s\S]*?\n\}\n/, "customerLastPaymentDate"),
  grab(/const LAST_ACTIVITY_MARKER = [\s\S]*?\nfunction customerLastActivityHtml\(rows\) \{[\s\S]*?\n\}\n/, "lastActivity"),
  grab(/function customerBalanceTotals\(items\) \{[\s\S]*?\n\}\n/, "customerBalanceTotals"),
  grab(/const RECEIVABLES_NATIVE_SETTLED_BELOW = [^;]+;/, "threshold"),
  grab(/function receivablesNativeBalance\(item\) \{[\s\S]*?\n\}\n/, "receivablesNativeBalance"),
  // مبالغ الزبائن بالدولار بلا كسور (2026-12-19): المحرك الحقيقي، فيُقاس التخطيط بالأرقام كما تُطبع فعلاً.
  readFileSync(new URL("../src/customer-usd-money.js", import.meta.url), "utf8"),
  grab(/function formatMoney\(value\) \{[\s\S]*?\n\}\n/, "formatMoney"),
  grab(/function formatCustomerUsd\(value\) \{[\s\S]*?\n\}\n/, "formatCustomerUsd"),
  grab(/function customerUsdWholeApplies\(item\) \{[\s\S]*?\n\}\n/, "customerUsdWholeApplies"),
  grab(/function receivablesReportGroups\(items\) \{[\s\S]*?\n\}\n/, "receivablesReportGroups"),
  grab(/const RECEIVABLES_PAGE_SAFETY_PX = [\s\S]*?\nfunction receivablesPdfMarkup\(mode = "print"\) \{[\s\S]*?\n\}\n/, "receivablesReport")
].join("\n");

// exportReportPdf لا يتغيّر (10mm لكل التقارير)، وتقرير الذمم يحمل @page بلا هوامش في مستنده.
check("exportReportPdf يُبقي @page 10mm وتوقيعه",
  /async function exportReportPdf\(bodyHtml, archive\) \{/.test(appJs)
  && appJs.includes("'<style>@page{size:A4 portrait;margin:10mm}' +"));
check("مستند الذمم المطبوع يحمل @page بلا هوامش",
  appJs.includes('const pageRule = mode === "print" ? "<style>@page{size:A4 portrait;margin:0}</style>" : "";'));
if (failed) process.exit(1);

// بيانات مصطنعة: زبائن مدينون ودائنون بالدولار والليرة، موردون دائنون ومدينون، حساب
// موظف، أسماء طويلة، وحسابات بدورين — بأحجام تفرض عدة أوراق.
function fixture(n) {
  const items = [];
  const day = (k) => `2026-11-${String(1 + (k % 28)).padStart(2, "0")}T00:00:00`;
  for (let i = 0; i < n; i += 1) {
    const dual = i % 7 === 0;
    items.push({
      name: i % 9 === 0 ? `زبون باسم طويل نسبياً للتجربة رقم ${i} / فرع المدينة` : `زبون ${i}`,
      balance: i % 11 === 5 ? -(i + 0.5) : 100000 / (i + 1) + 0.255,
      accountClass: "customer",
      lastSaleInvoiceDate: i % 13 === 3 ? "" : day(i),
      lastPurchaseInvoiceDate: dual ? day(i + 3) : "",
      lastReceiptDate: i % 6 === 2 ? "" : day(i + 1),
      lastDisbursementDate: dual ? day(i + 2) : "",
      lastPaymentAmount: i % 6 === 2 ? 0 : 1000 + i * 37.5,
      lastPaymentDate: i % 6 === 2 ? "" : day(i + 1)
    });
  }
  for (let i = 0; i < 9; i += 1) {
    items.push({ name: `حساب ليري ${i}`, balance: 3, accountCurrency: "ل.س.", accountCurrencyIsBase: false,
      balanceAccountCcy: i === 4 ? -2500 : 125000000 / (i + 1), accountClass: "customer", lastSaleInvoiceDate: day(i) });
  }
  for (let i = 0; i < 14; i += 1) {
    items.push({ name: `مورد ${i}`, balance: i % 5 === 0 ? 2500 + i : -(400000 / (i + 1)), accountClass: "supplier",
      lastPurchaseInvoiceDate: day(i), lastDisbursementDate: day(i + 1), lastPaymentAmount: 5000 + i, lastPaymentDate: day(i + 1) });
  }
  items.push({ name: "سلفة موظف", balance: 771.59, accountClass: "employee", lastReceiptDate: day(4) });
  items.push({ name: "حساب مسدَّد", balance: 0, accountClass: "customer" });
  return items;
}

const DOC = (body) => '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تقرير الذمم</title>'
  + '<style>@page{size:A4 portrait;margin:10mm}'
  + 'html,body{margin:0;padding:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
  + 'img{max-width:100%}table{page-break-inside:auto}tr{page-break-inside:avoid}thead{display:table-header-group}tfoot{display:table-footer-group}'
  + '@media print{.ozk-rpt,.ozk-inv{padding:0}}</style></head><body>' + body + '</body></html>';

const SCENARIOS = [["تقرير كبير (120 زبوناً)", 120], ["تقرير متوسط (40)", 40], ["تقرير صغير (3)", 3]];

const browser = await chromium.launch();
try {
  for (const [label, size] of SCENARIOS) {
    const page = await browser.newPage({ viewport: { width: 794, height: 1123 } });
    // صفحة القياس تحمل إعادة الضبط العامة للتطبيق (src/styles.css: border-box)، بينما وثيقة
    // الطباعة لا تحملها؛ القياس يجب أن يطابق الطباعة رغم هذا الفرق.
    await page.setContent('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>*,*::before,*::after{box-sizing:border-box}</style></head><body></body></html>');
    const items = fixture(size);
    const built = await page.evaluate(({ engine, items }) => {
      const esc = (v) => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
      const ctx = { items };
      // eslint-disable-next-line no-new-func
      const run = new Function("ctx", `
        const escapeHtml = ${esc.toString()};
        const todayIsoDate = () => "2026-11-30";
        const state = { customerBalanceReports: [{ summary: { lastActivity: "v1" } }] };
        const latestCustomerBalanceItems = () => ctx.items;
        ${engine}
        const markup = receivablesPdfMarkup("print");
        const model = receivablesReportModel(ctx.items);
        return { markup, domPages: (markup.match(/<section class="recv-page"/g) || []).length,
          expected: model.tables.flatMap((t) => t.blocks.filter((b) => b.kind === "row").map((b) => t.key + "|" + b.name)) };`);
      return run(ctx);
    }, { engine: ENGINE, items });

    await page.setContent(DOC(built.markup), { waitUntil: "load" });
    await page.emulateMedia({ media: "print" });
    const dom = await page.evaluate(() => {
      const sections = [...document.querySelectorAll(".recv-page")];
      const rows = [];
      const perPage = sections.map((s) => {
        const tables = [...s.querySelectorAll("table")];
        tables.forEach((t) => {
          const key = t.querySelector("thead th:nth-child(2)").textContent;
          t.querySelectorAll("tbody tr").forEach((tr) => {
            const n = tr.querySelector("td.n");
            if (n) rows.push({ key, seq: Number(n.textContent), name: tr.querySelector("td.nm").childNodes[0].textContent,
              notes: tr.querySelector("td.notes").innerHTML });
          });
        });
        return { tables: tables.length, theads: s.querySelectorAll("table > thead").length, head: Boolean(s.querySelector(".rhead")) };
      });
      const notesTh = document.querySelector("thead th:last-child");
      const table = notesTh.closest("table");
      const wraps = [...document.querySelectorAll(".dt, .amt, .pay-amt")].filter((el) => getComputedStyle(el).whiteSpace !== "nowrap").length;
      const multiLine = [...document.querySelectorAll(".dt, .pay-amt, td > .amt")].filter((el) => new Set([...el.getClientRects()].map((r) => Math.round(r.top))).size > 1).length;
      return { perPage, rows, notesShare: notesTh.getBoundingClientRect().width / table.getBoundingClientRect().width, wraps, multiLine };
    });
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const pdfPages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;

    check(`${label}: أوراق PDF = الأوراق الموزَّعة (${built.domPages})`, pdfPages === built.domPages, `PDF=${pdfPages}`);
    check(`${label}: كل ورقة برأسها ورأس كل جدول فيها`, dom.perPage.every((p) => p.head && p.theads === p.tables));
    const nameKey = { "اسم الزبون": "customer", "اسم المورد": "supplier", "اسم الحساب": "other" };
    const seen = dom.rows.map((r) => `${nameKey[r.key]}|${r.name}`);
    check(`${label}: كل حساب مرة واحدة بالترتيب (${built.expected.length})`, JSON.stringify(seen) === JSON.stringify(built.expected));
    const expectedNames = new Set(items.filter((it) => it.name !== "حساب مسدَّد").map((it) => it.name));
    check(`${label}: لا حساب مفقود ولا حساب بلا رصيد`, seen.length === expectedNames.size && seen.every((s) => expectedNames.has(s.split("|")[1])));
    const continuous = ["اسم الزبون", "اسم المورد", "اسم الحساب"].every((k) => dom.rows.filter((r) => r.key === k).every((r, i) => r.seq === i + 1));
    check(`${label}: الترقيم متصل داخل كل جدول عبر الأوراق`, continuous);
    check(`${label}: خانات الملاحظات فارغة`, dom.rows.every((r) => r.notes === ""));
    check(`${label}: عمود الملاحظات ≥ 30% من عرض الجدول`, dom.notesShare >= 0.3, dom.notesShare.toFixed(3));
    check(`${label}: التواريخ والمبالغ لا تلتف`, dom.wraps === 0 && dom.multiLine === 0, `wraps=${dom.wraps} multi=${dom.multiLine}`);
    await page.close();
  }
} finally {
  await browser.close();
}

if (failed) process.exit(1);
console.log("\nفحص طباعة تقرير الذمم A4 اجتاز.");
