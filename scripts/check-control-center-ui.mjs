// ============================================================================
// حارس واجهة «مركز الرقابة» (منظومة الرقابة المالية والإدارية).
//   1. المالك يرى سجل الأحداث من control_audit_list وتفاصيل الحدث بالقيم القديمة والجديدة.
//   2. المرشحات تصل إلى الدالة بالشكل الصحيح (خطورة «فأعلى»، نوع، طرف، تاريخ).
//   3. المراجعة تُرسل control_audit_review فقط، ولا تحذف الحدث ولا تغيّره.
//   4. لا ادعاء: وقت حدوث غير متاح ⇒ نافذة؛ موظف غير متاح ⇒ «غير متاح في المصدر».
//   5. قبل تطبيق الهجرة: «غير مفعّلة» بدل خطأ خام.
//   6. غير المالك لا يرى شيئاً ولا تُستدعى أي دالة.
//   7. الواجهة لا تستدعي غير دوال control_*، ولا نص معطوب، والهاتف بلا فيض.
// متصفح حقيقي ودوال وهمية تعيد بيانات اصطناعية — لا بيانات إنتاج ولا شبكة.
// CONTROL_SCREENSHOTS_DIR=<مجلد> يحفظ لقطات للتقرير (اختياري).
// ============================================================================
import { chromium } from "playwright";
import { readFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const SCRIPTS = ["src/control-core.js", "src/control-audit-trail.js", "src/control-center-view.js"];
const EXTRA_SCRIPTS = ["src/control-sales-compliance.js", "src/control-collections.js", "src/control-cash-forecast.js", "src/control-profitability.js", "src/control-integration.js", "src/control-center-tabs.js"];
const exists = (path) => { try { read(path); return true; } catch { return false; } };
const ALL_SCRIPTS = [...SCRIPTS, ...EXTRA_SCRIPTS.filter(exists)];
const FILES = {
  "/src/styles.css": ["text/css", read("src/styles.css")],
  "/src/control-center.css": ["text/css", read("src/control-center.css")]
};
for (const path of ALL_SCRIPTS) FILES[`/${path}`] = ["application/javascript", read(path)];

const SHOTS = process.env.CONTROL_SCREENSHOTS_DIR || "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

const PAGE = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/src/styles.css"><link rel="stylesheet" href="/src/control-center.css"><title>حارس مركز الرقابة</title></head>
<body><div id="app"></div></body></html>`;
const server = http.createServer((req, res) => {
  const file = FILES[String(req.url || "/").split("?")[0]];
  if (file) { res.writeHead(200, { "Content-Type": `${file[0]}; charset=utf-8` }); return res.end(file[1]); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end(PAGE);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

// أحداث اصطناعية بشكل صفوف control_audit_list (أسماء وهمية).
const EVENTS = [
  {
    id: 11, doc_kind: "invoice", doc_key: "invoice:9001", doc_number: "9001", doc_date: "2026-12-14", party_id: "501", party_name: "زبون تجريبي أ",
    event_type: "price_change", tags: ["price_change", "backdated"], severity: "high", from_version: 1, to_version: 2,
    changes: { changed: [], added: [], removed: [], rowChanged: [{ id: "L1", label: "مادة تجريبية 1", changes: [{ field: "price", old: 10, new: 7.5 }] }] },
    amount_usd: 750, impact_usd: -25, detected_at: "2026-12-16T09:10:00Z", occurred_at: null, occurred_evidence: "not_available_in_source",
    window_from: "2026-12-16T08:00:00Z", window_to: "2026-12-16T09:10:00Z", actor: null, actor_evidence: "not_available_in_source",
    review_status: "open", review_note: null
  },
  {
    id: 12, doc_kind: "invoice", doc_key: "invoice:9002", doc_number: "9002", doc_date: "2026-12-15", party_id: "502", party_name: "زبون تجريبي ب",
    event_type: "deleted", tags: ["deleted"], severity: "critical", from_version: 3, to_version: null,
    changes: { changed: [], added: [], removed: [{ id: "L9", label: "مادة تجريبية 2", qty: 2, price: 30 }], rowChanged: [] },
    amount_usd: 60, impact_usd: -60, detected_at: "2026-12-16T10:00:00Z", occurred_at: null, occurred_evidence: "not_available_in_source",
    window_from: "2026-12-16T09:10:00Z", window_to: "2026-12-16T10:00:00Z", actor: null, actor_evidence: "not_available_in_source",
    review_status: "reviewed", review_note: "تمت المراجعة"
  },
  {
    id: 13, doc_kind: "voucher", doc_key: "voucher:u1:77", doc_number: "77", doc_date: "2026-12-16", party_id: "503", party_name: "زبون تجريبي ج",
    event_type: "amount_change", tags: ["amount_change"], severity: "high", from_version: 1, to_version: 2,
    changes: { changed: [{ field: "amount", old: 100, new: 90 }], added: [], removed: [], rowChanged: [] },
    amount_usd: 90, impact_usd: -10, detected_at: "2026-12-16T11:00:00Z", occurred_at: "2026-12-16T10:40:00Z", occurred_evidence: "edari_line_timestamp",
    window_from: null, window_to: null, actor: null, actor_evidence: "not_available_in_source",
    review_status: "open", review_note: null
  }
];

async function open({ width = 1280, height = 860, owner = true, installed = true } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(ORIGIN + "/");
  await page.evaluate(({ events, owner, installed }) => {
    window.__calls = [];
    window.__reviews = [];
    window.state = { session: { id: "owner-test" }, route: "control" };
    window.app = document.getElementById("app");
    window.shell = (html) => `<div class="app-shell route-control"><aside class="sidebar"><nav><button class="nav-link" data-route="overview">الرئيسية</button></nav></aside><main class="main">${html}</main></div>`;
    window.render = () => {};
    window.allowedRoutes = new Set();
    window.setRoute = () => {};
    window.applyTheme = () => {};
    window.ozkCanAccessRoute = () => owner;
    const missing = () => { const e = new Error("control_not_installed"); throw e; };
    window.tobaccoData = {
      async controlRpc(name, params) {
        window.__calls.push({ name, params: JSON.parse(JSON.stringify(params || {})) });
        if (!installed) missing();
        if (name === "control_audit_list") {
          const f = params.p_filters || {};
          let rows = events.filter((e) => (!f.severities || f.severities.includes(e.severity))
            && (!f.types || f.types.includes(e.event_type) || e.tags.some((t) => f.types.includes(t)))
            && (!f.party || e.party_name.includes(f.party)));
          rows = rows.map((e) => ({ ...e, review_status: window.__reviews.filter((r) => r.id === e.id).at(-1)?.status || e.review_status }));
          return { rows, total: rows.length };
        }
        if (name === "control_settings_get") return { alerts_enabled: false, min_alert_severity: "high", pendingAlerts: 2 };
        if (name === "control_audit_detail") {
          const e = events.find((x) => x.id === params.p_event_id);
          return { event: e, fromDoc: null, toDoc: null, reviews: window.__reviews.filter((r) => r.id === e.id).map((r) => ({ status: r.status, note: r.note, createdAt: "2026-12-16T12:00:00Z" })) };
        }
        if (name === "control_audit_review") { window.__reviews.push({ id: params.p_event_id, status: params.p_status, note: params.p_note }); return 1; }
        if (window.__controlFakeRpc) return window.__controlFakeRpc(name, params);
        throw new Error(`unexpected ${name}`);
      }
    };
  }, { events: EVENTS, owner, installed });
  for (const path of ALL_SCRIPTS) await page.addScriptTag({ url: `/${path}` });
  await page.waitForTimeout(150);
  return { page, errors };
}

const calls = (page) => page.evaluate(() => window.__calls);
const settle = (page) => page.waitForTimeout(120);

await test("المالك: الجدول يعرض الأحداث مع الخطورة والنوع والأثر والوصف، والإعدادات (التنبيهات مطفأة)", async () => {
  const { page, errors } = await open();
  await page.waitForSelector(".cc-table tbody tr[data-cc-event]");
  assert.equal(await page.locator("tr[data-cc-event]").count(), 3);
  const text = await page.$eval(".control-center", (el) => el.textContent);
  assert.ok(text.includes("تغيير سعر"));
  assert.ok(text.includes("حذف"));
  assert.ok(text.includes("مادة تجريبية 1"));
  assert.ok(text.includes("مطفأة"));
  assert.ok(text.includes("-25 $"));
  for (const bad of ["NaN", "undefined", "null", "Infinity", "[object Object]"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-audit-list.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("المرشحات: خطورة «عالٍ فأعلى» ترسل high+critical، والطرف والنوع يصلان", async () => {
  const { page } = await open();
  await page.waitForSelector("tr[data-cc-event]");
  await page.selectOption("[data-cc-filter='severity']", "high");
  await page.selectOption("[data-cc-filter='type']", "price_change");
  await page.fill("[data-cc-filter='party']", "تجريبي أ");
  await page.click(".cc-filters button[type='submit']");
  await settle(page);
  const last = (await calls(page)).filter((c) => c.name === "control_audit_list").at(-1);
  assert.deepEqual(last.params.p_filters.severities, ["high", "critical"]);
  assert.deepEqual(last.params.p_filters.types, ["price_change"]);
  assert.equal(last.params.p_filters.party, "تجريبي أ");
  assert.equal(last.params.p_offset, 0);
  assert.equal(await page.locator("tr[data-cc-event]").count(), 1);
  await page.close();
});

await test("التفاصيل: القيمة القديمة والجديدة، ونافذة زمنية بدل وقت حدوث، و«غير متاح في المصدر» للموظف", async () => {
  const { page } = await open();
  await page.click("tr[data-cc-event='11']");
  await page.waitForSelector(".cc-detail .cc-diff");
  const detail = await page.$eval(".cc-detail", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(detail.includes("مادة تجريبية 1"));
  assert.ok(/10\s*7\.5/.test(detail), "القيمتان القديمة والجديدة غير معروضتين");
  assert.ok(detail.includes("وقت الحدوث غير متاح في المصدر"));
  assert.ok(detail.includes("غير متاح في المصدر"));
  assert.ok(!/الموظف: [^غ]/.test(detail), "اسم موظف معروض بلا دليل");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-audit-detail.png`, fullPage: true });
  await page.close();
});

await test("وقت حدوث بدليل يُعرض مع مصدر الدليل", async () => {
  const { page } = await open();
  await page.click("tr[data-cc-event='13']");
  await page.waitForSelector(".cc-detail .cc-diff");
  const detail = await page.$eval(".cc-detail", (el) => el.textContent);
  assert.ok(detail.includes("edari_line_timestamp"));
  assert.ok(!detail.includes("وقت الحدوث غير متاح"));
  await page.close();
});

await test("المراجعة: تُرسل control_audit_review بالحالة والملاحظة وتظهر في السجل، بلا أي دالة كتابة أخرى", async () => {
  const { page } = await open();
  await page.click("tr[data-cc-event='12']");
  await page.waitForSelector(".cc-review");
  await page.selectOption("[data-cc-review='status']", "approved");
  await page.fill("[data-cc-review='note']", "اعتماد تجريبي");
  await page.click(".cc-review button[type='submit']");
  await page.waitForSelector(".cc-reviews li");
  const list = await page.$eval(".cc-reviews", (el) => el.textContent);
  assert.ok(list.includes("معتمد") && list.includes("اعتماد تجريبي"));
  const names = [...new Set((await calls(page)).map((c) => c.name))].sort();
  // control_doc_links قراءة فقط (57): ربط الوثيقة بمخالفات البيع — ليست دالة كتابة.
  assert.deepEqual(names, ["control_audit_detail", "control_audit_list", "control_audit_review", "control_doc_links", "control_settings_get"]);
  const review = (await calls(page)).find((c) => c.name === "control_audit_review");
  assert.deepEqual(review.params, { p_event_id: 12, p_status: "approved", p_note: "اعتماد تجريبي" });
  await page.close();
});

await test("قبل تطبيق الهجرة: رسالة «غير مفعّلة» واضحة بلا خطأ خام", async () => {
  const { page, errors } = await open({ installed: false });
  await page.waitForSelector(".cc-warning");
  const text = await page.$eval(".control-center", (el) => el.textContent);
  assert.ok(text.includes("غير مفعّلة"));
  assert.ok(!text.includes("control_not_installed"));
  assert.deepEqual(errors, []);
  await page.close();
});

await test("غير المالك: لا جدول ولا اسم زبون ولا أي استدعاء", async () => {
  const { page } = await open({ owner: false });
  const text = await page.evaluate(() => document.body.textContent);
  assert.equal(await page.locator(".cc-table").count(), 0);
  assert.ok(!text.includes("زبون تجريبي"));
  assert.deepEqual(await calls(page), []);
  await page.close();
});

await test("الهاتف (390px): لا فيض أفقي للصفحة، والجدول يمرّر داخل حاويته", async () => {
  const { page } = await open({ width: 390, height: 844 });
  await page.waitForSelector("tr[data-cc-event]");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `فيض أفقي ${overflow}px`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-audit-phone.png`, fullPage: true });
  await page.close();
});

// تبويبات المشاريع اللاحقة تضيف فحوصها في ملفاتها؛ هذا الحارس يتأكد فقط أن
// التبنقل بين التبويبات لا يكسر الشاشة.
await test("التنقل بين كل التبويبات بلا أخطاء", async () => {
  const { page, errors } = await open();
  await page.evaluate(() => { window.__controlFakeRpc = async () => null; });
  for (const tab of ["sales", "promises", "cash", "profit", "overview", "audit"]) {
    await page.click(`[data-cc-tab='${tab}']`);
    await settle(page);
    assert.equal(await page.locator(`[data-cc-tab='${tab}'].active`).count(), 1);
  }
  assert.deepEqual(errors, []);
  await page.close();
});

// ---------------------------------------------------------------------------
// المشروع 2: تبويب مخالفات البيع
// ---------------------------------------------------------------------------
const SALES_ROWS = [
  { finding_key: "a".repeat(64), finding_type: "below_approved", effective_class: "confirmed", sale_date: "2026-12-15", channel: "wholesale", doc_number: "9001",
    party_name: "زبون تجريبي أ", item_name: "مادة تجريبية 1", actual_unit_usd: 10.5, expected_unit_usd: 11, impact_usd: -2.5, reason: "انحراف -4.55% عن السعر المعتمد الساري يوم البيع.",
    recurring: true, recurring_count: 3, review_status: "open" },
  { finding_key: "b".repeat(64), finding_type: "zero_price", effective_class: "approved_exception", exception_id: 4, sale_date: "2026-12-14", channel: "retail", doc_number: "9002",
    party_name: "زبون تجريبي ب", item_name: "مادة تجريبية 2", actual_unit_usd: 0, expected_unit_usd: 12, impact_usd: -24, reason: "سطر بيع بكمية موجبة وسعر صفر.",
    recurring: false, recurring_count: 1, review_status: "approved" }
];
const SALES_SUMMARY = { total: 2, confirmedImpactUsd: -2.5, possibleImpactUsd: 0, recurring: 1, actorAvailable: false,
  dims: { party: [{ key: "501", label: "زبون تجريبي أ", count: 1, confirmed: 1, possible: 0, confirmedImpactUsd: -2.5, possibleImpactUsd: 0 }], item: [], group: [], month: [] } };

async function openSales(extra = {}) {
  const ctx = await open(extra);
  await ctx.page.evaluate(({ rows, summary }) => {
    window.__salesExceptions = [];
    window.__controlFakeRpc = async (name, params) => {
      if (name === "control_sales_list") return { rows: params.p_filters.classification ? rows.filter((r) => r.effective_class === params.p_filters.classification) : rows, total: rows.length };
      if (name === "control_sales_summary") return summary;
      if (name === "control_sales_exceptions_list") return window.__salesExceptions;
      if (name === "control_sales_exception_add") { window.__salesExceptions.push({ id: 9, label: params.p_exception.label, item_id: params.p_exception.itemId, finding_types: [], valid_from: "2026-12-17", valid_to: null, revoked_at: null }); return 9; }
      if (name === "control_sales_exception_revoke") { window.__salesExceptions[0].revoked_at = "x"; return true; }
      if (name === "control_sales_review") return 1;
      throw new Error(`unexpected ${name}`);
    };
  }, { rows: SALES_ROWS, summary: SALES_SUMMARY });
  await ctx.page.click("[data-cc-tab='sales']");
  await ctx.page.waitForSelector(".cc-cards");
  return ctx;
}

await test("مخالفات البيع: البطاقات تفصل المؤكد عن المحتمل، والجدول يعرض التصنيف والأثر والسبب والتكرار", async () => {
  const { page, errors } = await openSales();
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(text.includes("أثر المخالفات المؤكدة") && text.includes("-2.5 $"));
  assert.ok(text.includes("غير نهائي"));
  assert.ok(text.includes("استثناء معتمد"));
  assert.ok(text.includes("متكرر ×3"));
  assert.ok(text.includes("الموظف المسؤول غير متاح"));
  for (const bad of ["NaN", "undefined", "null", "[object Object]"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-sales.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("مخالفات البيع: التصفية بالتصنيف تصل للدالة، والمراجعة والاستثناء وإلغاؤه عبر دوالها فقط", async () => {
  const { page } = await openSales();
  await page.selectOption("[data-cc-form='tab:sales-filters'] [name='classification']", "confirmed");
  await page.click("[data-cc-form='tab:sales-filters'] button[type='submit']");
  await settle(page);
  let list = (await calls(page)).filter((c) => c.name === "control_sales_list").at(-1);
  assert.equal(list.params.p_filters.classification, "confirmed");
  await page.click("[data-cc-tab-action='sales-review']");
  await page.waitForSelector("[data-cc-form='tab:sales-review']");
  await page.fill("[data-cc-form='tab:sales-review'] [name='note']", "مراجعة تجريبية");
  await page.click("[data-cc-form='tab:sales-review'] button[type='submit']");
  await settle(page);
  const review = (await calls(page)).find((c) => c.name === "control_sales_review");
  assert.deepEqual(review.params, { p_finding_key: "a".repeat(64), p_status: "reviewed", p_note: "مراجعة تجريبية" });
  await page.click(".cc-exceptions summary");
  await page.fill("[data-cc-form='tab:sales-exception'] [name='label']", "عرض تجريبي");
  await page.fill("[data-cc-form='tab:sales-exception'] [name='itemId']", "11");
  await page.click("[data-cc-form='tab:sales-exception'] button[type='submit']");
  await settle(page);
  const add = (await calls(page)).find((c) => c.name === "control_sales_exception_add");
  assert.equal(add.params.p_exception.itemId, "11");
  await page.click(".cc-exceptions summary").catch(() => {});
  await page.click("[data-cc-tab-action='sales-revoke']");
  await settle(page);
  assert.ok((await calls(page)).some((c) => c.name === "control_sales_exception_revoke" && c.params.p_id === 9));
  const names = new Set((await calls(page)).map((c) => c.name));
  for (const n of names) assert.match(n, /^control_/);
  await page.close();
});

await test("مخالفات البيع قبل تطبيق الهجرة 53: «غير مفعّلة» لا خطأ خام", async () => {
  const { page } = await open();
  await page.evaluate(() => { window.__controlFakeRpc = async () => { throw new Error("control_not_installed"); }; });
  await page.click("[data-cc-tab='sales']");
  await page.waitForSelector(".cc-warning");
  const text = await page.$eval(".control-center", (el) => el.textContent);
  assert.ok(text.includes("الهجرة 53"));
  await page.close();
});


// ---------------------------------------------------------------------------
// المشروع 3: تبويب تعهدات السداد
// ---------------------------------------------------------------------------
const DAY_MS = 86400000;
const dDay = (offset) => new Date(Date.now() + 3 * 3600000 + offset * DAY_MS).toISOString().slice(0, 10);
const PROMISE_DATA = {
  installments: [
    { id: "1", promiseId: "1", partyId: "501", partyName: "زبون تجريبي أ", currency: "USD", amount: 300, dueDate: dDay(-10), createdAt: `${dDay(-20)}T08:00:00Z`, state: "active", accountCurrency: "USD", responsible: "موظف تجريبي" },
    { id: "2", promiseId: "2", partyId: "502", partyName: "زبون تجريبي ب", currency: "USD", amount: 100, dueDate: dDay(0), createdAt: `${dDay(-5)}T08:00:00Z`, state: "active", accountCurrency: "USD" },
    { id: "3", promiseId: "3", partyId: "503", partyName: "زبون تجريبي ج", currency: "SYP", amount: 1500000, dueDate: dDay(3), createdAt: `${dDay(-2)}T08:00:00Z`, state: "active", accountCurrency: "SYP" },
    { id: "4", promiseId: "4", partyId: "504", partyName: "زبون تجريبي د", currency: "SYP", amount: 700000, dueDate: dDay(2), createdAt: `${dDay(-2)}T08:00:00Z`, state: "active", accountCurrency: "USD" }
  ],
  receipts: [
    { receiptKey: "voucher:u1:1:1", partyId: "501", date: dDay(-25), currency: "USD", amount: 80, posted: true },
    { receiptKey: "voucher:u1:2:1", partyId: "501", date: dDay(-8), currency: "USD", amount: 120, posted: true }
  ],
  events: [], receiptsObservedAt: `${dDay(0)}T06:00:00Z`
};

async function openPromises(extra = {}) {
  const ctx = await open(extra);
  await ctx.page.evaluate((data) => {
    window.__controlFakeRpc = async (name, params) => {
      if (name === "control_promises_data") return data;
      if (name === "control_parties_list") return [{ partyId: "501", code: "82001", name: "زبون تجريبي أ", kind: "customer", accountCurrency: "USD", balanceUsd: 950, balanceNative: 950 }];
      if (["control_promise_create", "control_promise_reschedule", "control_promise_cancel", "control_promise_note"].includes(name)) return 7;
      throw new Error(`unexpected ${name}`);
    };
  }, PROMISE_DATA);
  await ctx.page.click("[data-cc-tab='promises']");
  await ctx.page.waitForSelector(".cc-cards");
  return ctx;
}

await test("تعهدات السداد: الأولويات (غير ملتزم/مستحق اليوم/قادم)، المطابقة الجزئية، والعملة المختلفة للمراجعة لا مطابقة", async () => {
  const { page, errors } = await openPromises();
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(text.includes("غير ملتزم"), "قسط متأخر أكثر من 7 أيام = غير ملتزم");
  // سند قبل إنشاء التعهد (80) لا يُحتسب؛ 120 فقط ⇒ المتبقي 180.
  assert.ok(text.includes("120 $") && text.includes("180 $"));
  assert.ok(text.includes("مستحق اليوم"));
  assert.ok(text.includes("1,500,000 ل.س"));
  assert.ok(text.includes("عملة الحساب مختلفة"));
  assert.ok(text.includes("آخر قراءة لسندات القبض"));
  for (const bad of ["NaN", "undefined", "null", "[object Object]"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-promises.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("تعهدات السداد: الإنشاء بأقساط، والملاحظة وإعادة الجدولة والإلغاء عبر دوالها فقط؛ سطر قسط خاطئ لا يُرسل", async () => {
  const { page } = await openPromises();
  await page.click("details.cc-exceptions >> nth=0 >> summary").catch(() => {});
  await page.locator("[data-cc-form='tab:promise-create'] [name='partyId']").selectOption("501");
  await page.fill("[data-cc-form='tab:promise-create'] [name='installments']", "2026-12-30 abc");
  await page.click("[data-cc-form='tab:promise-create'] button[type='submit']");
  await settle(page);
  assert.ok(!(await calls(page)).some((c) => c.name === "control_promise_create"));
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("سطر قسط غير صالح"));
  await page.click("details.cc-exceptions >> nth=0 >> summary").catch(() => {});
  await page.locator("[data-cc-form='tab:promise-create'] [name='partyId']").selectOption("501");
  await page.fill("[data-cc-form='tab:promise-create'] [name='installments']", "2026-12-30 250\n2027-01-15 250");
  await page.click("[data-cc-form='tab:promise-create'] button[type='submit']");
  await settle(page);
  const create = (await calls(page)).find((c) => c.name === "control_promise_create");
  assert.deepEqual(create.params.p_promise.installments, [{ dueDate: "2026-12-30", amount: 250 }, { dueDate: "2027-01-15", amount: 250 }]);
  assert.equal(create.params.p_promise.currency, "USD");
  await page.click("[data-cc-tab-action='promise-edit'][data-id='1']");
  await page.waitForSelector("[data-cc-form='tab:promise-note']");
  await page.selectOption("[data-cc-form='tab:promise-note'] [name='outcome']", "no_answer");
  await page.click("[data-cc-form='tab:promise-note'] button[type='submit']");
  await settle(page);
  assert.deepEqual((await calls(page)).find((c) => c.name === "control_promise_note").params, { p_promise_id: 1, p_outcome: "no_answer", p_note: "" });
  await page.click("[data-cc-tab-action='promise-edit'][data-id='1']");
  await page.fill("[data-cc-form='tab:promise-reschedule'] [name='dueDate']", "2027-01-05");
  await page.click("[data-cc-form='tab:promise-reschedule'] button[type='submit']");
  await settle(page);
  assert.deepEqual((await calls(page)).find((c) => c.name === "control_promise_reschedule").params, { p_installment_id: 1, p_due_date: "2027-01-05", p_amount: null, p_note: "" });
  await page.click("[data-cc-tab-action='promise-edit'][data-id='2']");
  await page.fill("[data-cc-form='tab:promise-cancel'] [name='note']", "إلغاء تجريبي");
  await page.click("[data-cc-form='tab:promise-cancel'] button[type='submit']");
  await settle(page);
  assert.deepEqual((await calls(page)).find((c) => c.name === "control_promise_cancel").params, { p_installment_id: 2, p_note: "إلغاء تجريبي" });
  for (const n of new Set((await calls(page)).map((c) => c.name))) assert.match(n, /^control_/);
  await page.close();
});

await test("تعهدات السداد قبل تطبيق الهجرة 54: «غير مفعّلة» لا خطأ خام", async () => {
  const { page } = await open();
  await page.evaluate(() => { window.__controlFakeRpc = async () => { throw new Error("control_not_installed"); }; });
  await page.click("[data-cc-tab='promises']");
  await page.waitForSelector(".cc-warning");
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("الهجرة 54"));
  await page.close();
});


// ---------------------------------------------------------------------------
// المشروع 4: تبويب السيولة
// ---------------------------------------------------------------------------
const CASH_DATA = {
  boxes: [{ code: "132", name: "صندوق دولار تجريبي", currency: "USD", balance: 1000 }, { code: "135", name: "صندوق ليرة تجريبي", currency: "SYP", balance: 3000000 }],
  receivables: [{ partyId: "501", name: "زبون تجريبي أ", currency: "USD", balance: 900 }],
  collections: [{ partyId: "501", currency: "USD", collected: 600, receipts: 4 }],
  suppliers: [{ partyId: "601", name: "مورد تجريبي", currency: "USD", balance: -2000 }],
  items: [{ id: 1, kind: "supplier_due", label: "مورد تجريبي", currency: "USD", amount: 1400, date: dDay(4), recurrence: "none", status: "confirmed", partyId: "601", cancelled: false }],
  safety: { USD: 200, SYP: 0 }, collectionWindowDays: 60,
  receiptsObservedAt: new Date().toISOString(), history: [], points: []
};

async function openCash(extra = {}) {
  const ctx = await open(extra);
  await ctx.page.evaluate(({ cash, promises }) => {
    window.__controlFakeRpc = async (name) => {
      if (name === "control_cash_data") return cash;
      if (name === "control_promises_data") return promises;
      if (["control_cash_item_add", "control_cash_item_cancel", "control_cash_settings_set"].includes(name)) return 1;
      if (name === "control_cash_snapshot_save") return 120;
      throw new Error(`unexpected ${name}`);
    };
  }, { cash: CASH_DATA, promises: PROMISE_DATA });
  await ctx.page.click("[data-cc-tab='cash']");
  await ctx.page.waitForSelector(".cc-currency");
  return ctx;
}

await test("السيولة: كتلتان منفصلتان للدولار والليرة، السيناريوهات الثلاثة، وأيام العجز، وديون الموردين بلا موعد معلنة", async () => {
  const { page, errors } = await openCash();
  assert.equal(await page.locator(".cc-currency").count(), 2);
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  for (const t of ["متحفظ", "أساسي", "متفائل", "القدرة على الشراء", "المطلوب تحصيله", "الليرة السورية", "1,000 $", "3,000,000 ل.س"]) assert.ok(text.includes(t), t);
  assert.ok(text.includes("عجز من"), "الصادر 1400 يتجاوز الرصيد ⇒ عجز معلن");
  assert.ok(text.includes("ديون موردين بلا مواعيد"));
  for (const bad of ["NaN", "undefined", "null", "[object Object]", "Infinity"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-cash.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("السيولة: المحاكاة محلية بلا أي استدعاء كتابة، والبنود والحدود واللقطة عبر دوالها فقط", async () => {
  const { page } = await openCash();
  const before = (await calls(page)).length;
  await page.fill("[data-cc-form='tab:cash-simulate'] [name='amount']", "500");
  await page.fill("[data-cc-form='tab:cash-simulate'] [name='day']", dDay(2));
  await page.click("[data-cc-form='tab:cash-simulate'] button[type='submit']");
  await settle(page);
  assert.equal((await calls(page)).length, before, "المحاكاة لا تستدعي الخادم");
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("محاكاة مفعّلة"));
  await page.click("[data-cc-tab-action='cash-sim-clear']");
  await settle(page);
  await page.fill("[data-cc-form='tab:cash-safety'] [name='USD']", "300");
  await page.click("[data-cc-form='tab:cash-safety'] button[type='submit']");
  await settle(page);
  const sets = (await calls(page)).filter((c) => c.name === "control_cash_settings_set");
  assert.deepEqual(sets.map((c) => c.params), [{ p_currency: "USD", p_safety: 300 }, { p_currency: "SYP", p_safety: 0 }]);
  await page.locator("details.cc-exceptions", { hasText: "مستحقات ومصاريف" }).locator("summary").click();
  await page.selectOption("[data-cc-form='tab:cash-item'] [name='kind']", "fixed_expense");
  await page.fill("[data-cc-form='tab:cash-item'] [name='label']", "إيجار تجريبي");
  await page.fill("[data-cc-form='tab:cash-item'] [name='amount']", "250");
  await page.fill("[data-cc-form='tab:cash-item'] [name='date']", dDay(10));
  await page.selectOption("[data-cc-form='tab:cash-item'] [name='recurrence']", "monthly");
  await page.click("[data-cc-form='tab:cash-item'] button[type='submit']");
  await settle(page);
  const add = (await calls(page)).find((c) => c.name === "control_cash_item_add");
  assert.equal(add.params.p_item.kind, "fixed_expense");
  assert.equal(add.params.p_item.amount, 250);
  assert.equal(add.params.p_item.recurrence, "monthly");
  await page.click("[data-cc-tab-action='cash-cancel']");
  await settle(page);
  assert.ok((await calls(page)).some((c) => c.name === "control_cash_item_cancel" && c.params.p_id === 1));
  await page.locator("details.cc-exceptions", { hasText: "دقة التوقعات" }).locator("summary").click();
  await page.click("[data-cc-tab-action='cash-snapshot']");
  await settle(page);
  const snap = (await calls(page)).find((c) => c.name === "control_cash_snapshot_save");
  assert.equal(snap.params.p_rows.length, 120);
  for (const n of new Set((await calls(page)).map((c) => c.name))) assert.match(n, /^control_/);
  await page.close();
});

await test("السيولة: صندوق بلا رصيد ⇒ «غير مكتمل» ظاهر؛ وقبل الهجرة 55 «غير مفعّلة»", async () => {
  const { page } = await open();
  await page.evaluate(({ cash }) => {
    window.__controlFakeRpc = async (name) => {
      if (name === "control_cash_data") return { ...cash, boxes: [{ code: "132", name: "صندوق", currency: "USD", balance: null }] };
      if (name === "control_promises_data") return { installments: [], receipts: [], events: [] };
      throw new Error(`unexpected ${name}`);
    };
  }, { cash: CASH_DATA });
  await page.click("[data-cc-tab='cash']");
  await page.waitForSelector(".cc-warning");
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("غير مكتمل"));
  await page.close();
  const fresh = await open();
  await fresh.page.evaluate(() => { window.__controlFakeRpc = async () => { throw new Error("control_not_installed"); }; });
  await fresh.page.click("[data-cc-tab='cash']");
  await fresh.page.waitForSelector(".cc-warning");
  assert.ok((await fresh.page.$eval(".control-center", (el) => el.textContent)).includes("الهجرة 55"));
  await fresh.page.close();
});


// ---------------------------------------------------------------------------
// المشروع 5: تبويب الربحية
// ---------------------------------------------------------------------------
// الفترة الافتراضية من أول الشهر إلى اليوم: «أمس» يقع خارجها في اليوم الأول من كل شهر، فالبيانات بتاريخ اليوم.
const PF_DAY = dDay(0);
const pfFact = (n, extra = {}) => ({ factKey: String(n).padStart(64, "0"), day: PF_DAY, partyId: "501", partyName: "زبون تجريبي أ", itemId: String(n), itemName: `مادة تجريبية ${n}`,
  groupId: "1", groupName: "مجموعة تجريبية", channel: "wholesale", kind: "sale", posted: true, lines: 1, qty: 10, bonusQty: 0, grossUsd: 100, discountUsd: 0, cogsUsd: 80,
  costedLines: 1, missingCostLines: 0, missingFxLines: 0, ...extra });
const PROFIT_DATA = (reports) => ({
  facts: [pfFact(1), pfFact(2, { partyId: "502", partyName: "زبون تجريبي ب", grossUsd: 300, cogsUsd: 290, channel: "retail" }), pfFact(3, { kind: "sale_return", grossUsd: -20, cogsUsd: -16 })],
  reports, receivables: [{ partyId: "502", balanceUsd: 4000 }], total: 3, truncated: false, observedAt: new Date().toISOString()
});
const PROFIT_REPORT = { report_date: PF_DAY, source: "edari", sales_gross: 400, sales_cost: 370, discounts_from_heads: 0, returns: 20, returns_cost: 16,
  discounts_from_journal: 0, extras_from_journal: 0, gross_profit: 26, expenses: 6, net_profit: 20, missing_cost_lines: 0 };
// الحكم النهائي يتطلب تقريراً لكل يوم في الفترة: باقي الأيام تقارير صفرية (لا بيع ولا مصاريف). ما خارج الفترة يُهمل.
const PROFIT_REPORTS_FULL = [PROFIT_REPORT, ...Array.from({ length: 41 }, (_, i) => -40 + i).filter((o) => o !== 0).map((o) => ({
  report_date: dDay(o), source: "edari", sales_gross: 0, sales_cost: 0, discounts_from_heads: 0, returns: 0, returns_cost: 0,
  discounts_from_journal: 0, extras_from_journal: 0, gross_profit: 0, expenses: 0, net_profit: 0, missing_cost_lines: 0 }))];

async function openProfit(reports) {
  const ctx = await open();
  await ctx.page.evaluate(({ data, promises }) => {
    window.__controlFakeRpc = async (name) => {
      if (name === "control_profit_data") return data;
      if (name === "control_promises_data") return promises;
      if (name === "control_sales_summary") return { dims: { party: [{ key: "501", confirmedImpactUsd: -7 }] } };
      throw new Error(`unexpected ${name}`);
    };
  }, { data: PROFIT_DATA(reports), promises: PROMISE_DATA });
  await ctx.page.click("[data-cc-tab='profit']");
  await ctx.page.waitForSelector(".cc-cards");
  return ctx;
}

await test("الربحية: مطابقة تقرير الإداري ⇒ «مؤكد» مع صافٍ بعد المصاريف؛ المرتجع والهامش وأثر المخالفات المؤكدة", async () => {
  const { page, errors } = await openProfit(PROFIT_REPORTS_FULL);
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(text.includes("مؤكد (مطابق لتقرير الإداري)"));
  assert.ok(text.includes("380 $"), "صافي المبيعات 400 − 20");
  assert.ok(text.includes("26 $"), "الربح الإجمالي");
  assert.ok(text.includes("20 $"), "صافي الربح من التقرير");
  assert.ok(text.includes("مبيعات عالية بهامش منخفض") || text.includes("مصفوفة المواد"));
  assert.ok(text.includes("7 $"), "أثر المخالفات المؤكدة");
  for (const bad of ["NaN", "undefined", "null", "[object Object]", "Infinity"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-profit.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("الربحية: بلا تقرير مطابق ⇒ «غير مؤكد» بلا صافٍ؛ تغيير البعد لا يعيد التحميل؛ الفترة تصل للدالة", async () => {
  const { page } = await openProfit([]);
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(text.includes("غير مؤكد") && text.includes("ليست نهائية"));
  assert.ok(text.includes("يتطلب مطابقة كل الأيام"));
  const n = (await calls(page)).filter((c) => c.name === "control_profit_data").length;
  await page.selectOption("[data-cc-form='tab:profit-filters'] [name='dim']", "channel");
  await page.click("[data-cc-form='tab:profit-filters'] button[type='submit']");
  await settle(page);
  assert.equal((await calls(page)).filter((c) => c.name === "control_profit_data").length, n);
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("مفرق"));
  await page.fill("[data-cc-form='tab:profit-filters'] [name='from']", "2026-11-01");
  await page.click("[data-cc-form='tab:profit-filters'] button[type='submit']");
  await settle(page);
  const last = (await calls(page)).filter((c) => c.name === "control_profit_data").at(-1);
  assert.equal(last.params.p_from, "2026-11-01");
  await page.close();
});

await test("الربحية قبل تطبيق الهجرة 56: «غير مفعّلة» لا خطأ خام", async () => {
  const { page } = await open();
  await page.evaluate(() => { window.__controlFakeRpc = async () => { throw new Error("control_not_installed"); }; });
  await page.click("[data-cc-tab='profit']");
  await page.waitForSelector(".cc-warning");
  assert.ok((await page.$eval(".control-center", (el) => el.textContent)).includes("الهجرة 56"));
  await page.close();
});

// ---------------------------------------------------------------------------
// التكامل: الصورة الموحّدة + ربط الوثيقة عبر المشاريع
// ---------------------------------------------------------------------------
const FEED = {
  alertsEnabled: false, minSeverity: "high",
  counts: [{ domain: "audit", severity: "critical", status: "pending", count: 1 }, { domain: "promises", severity: "medium", status: "pending", count: 1 }],
  rows: [
    { id: 1, dedupe_key: "ev-deleted-9002", domain: "audit", severity: "critical", title: "حذف فاتورة تجريبية 9002", body: "", status: "pending", created_at: `${dDay(0)}T07:00:00Z` },
    { id: 2, dedupe_key: "promise:1:not_kept", domain: "promises", severity: "medium", title: "تعهد سداد غير ملتزم به: زبون تجريبي أ", body: "", status: "pending", created_at: `${dDay(0)}T07:05:00Z` }
  ]
};
const READ_ONLY_OVERVIEW = new Set(["control_settings_get", "control_alerts_feed", "control_promises_data", "control_cash_data", "control_profit_data", "control_sales_summary", "control_audit_list"]);

async function openOverview({ feedMissing = false } = {}) {
  const ctx = await open();
  await ctx.page.evaluate(({ feed, cash, promises, profit, feedMissing }) => {
    window.__controlFakeRpc = async (name) => {
      if (name === "control_alerts_feed") { if (feedMissing) throw new Error("control_not_installed"); return feed; }
      if (name === "control_cash_data") return cash;
      if (name === "control_promises_data") return promises;
      if (name === "control_profit_data") return profit;
      if (name === "control_sales_summary") return { total: 3, confirmedImpactUsd: -150, recurring: 1, dims: { party: [{ key: "501", label: "زبون تجريبي أ", confirmed: 3, confirmedImpactUsd: -150 }] } };
      throw new Error(`unexpected ${name}`);
    };
  }, { feed: FEED, cash: CASH_DATA, promises: PROMISE_DATA, profit: PROFIT_DATA([]), feedMissing });
  await ctx.page.click("[data-cc-tab='overview']");
  await ctx.page.waitForSelector(".cc-subtitle");
  return ctx;
}

await test("الصورة الموحّدة: حالة كل مشروع، أولويات بلا تكرار من الطابور والحساب، والزبون من كل الزوايا، قراءة فقط", async () => {
  const { page, errors } = await openOverview();
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  for (const label of ["سجل الرقابة", "مخالفات البيع", "تعهدات السداد", "السيولة", "الربحية"]) assert.ok(text.includes(label), label);
  assert.ok(text.includes("الإرسال إلى تيليغرام مطفأ"));
  assert.ok(text.includes("حذف فاتورة تجريبية 9002"));
  const overdueRows = await page.$$eval(".control-center .cc-table", (tables) => [...tables[0].querySelectorAll("tbody tr")].filter((r) => r.textContent.includes("زبون تجريبي أ") && r.textContent.includes("تعهد سداد")).length);
  assert.equal(overdueRows, 1, "تعهد متأخر موجود في الطابور ومحسوب الآن ⇒ بند واحد");
  assert.ok(text.includes("في الطابور + محسوب الآن"));
  assert.ok(text.includes("مخالفات بيع مؤكدة تخفض الربح 150 $"));
  assert.ok(text.includes("القدرة على الشراء"), "السيولة ↔ المشتريات");
  assert.ok(text.includes("الزبون من كل الزوايا") && text.includes("مخالفات مؤكدة تأكل الربح"));
  assert.ok(text.includes("ربح منخفض وذمة عالية") || text.includes("أقساط متأخرة"));
  for (const bad of ["NaN", "undefined", "[object Object]", "Infinity"]) assert.ok(!text.includes(bad), `نص معطوب «${bad}»`);
  const names = (await calls(page)).map((c) => c.name);
  assert.ok(names.every((n) => READ_ONLY_OVERVIEW.has(n)), `استدعاء غير قراءة: ${names.join(",")}`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/control-overview.png`, fullPage: true });
  assert.deepEqual(errors, []);
  await page.close();
});

await test("الصورة الموحّدة قبل الهجرة 57: الطابور «غير مفعّل» والمشاريع الأخرى تعمل", async () => {
  const { page, errors } = await openOverview({ feedMissing: true });
  await page.click(".cc-exceptions summary");
  const text = await page.$eval(".control-center", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(text.includes("الهجرة 57"));
  assert.ok(text.includes("القدرة على الشراء") && text.includes("الأولويات الموحّدة"));
  assert.deepEqual(errors, []);
  await page.close();
});

await test("ربط الوثيقة: تفاصيل حدث التعديل تعرض مخالفات البيع على الوثيقة نفسها وأثرها؛ وغياب 57 لا يكسر التفاصيل", async () => {
  const { page, errors } = await open();
  await page.evaluate(() => {
    window.__controlFakeRpc = async (name, params) => {
      if (name === "control_doc_links") return { docKey: params.p_doc_key, salesAvailable: true,
        audit: [{ id: 11, event_type: "price_change", impact_usd: -25 }],
        sales: [{ finding_key: "a".repeat(64), effective_class: "confirmed", item_name: "مادة تجريبية 1", reason: "أقل من السعر المعتمد", impact_usd: -25 }] };
      throw new Error(`unexpected ${name}`);
    };
  });
  await page.click("tr[data-cc-event='11']");
  await page.waitForSelector(".cc-links");
  const detail = await page.$eval(".cc-detail", (el) => el.textContent.replace(/\s+/g, " "));
  assert.ok(detail.includes("عُدّلت هذه الوثيقة وعليها مخالفة بيع مؤكدة"));
  assert.ok(detail.includes("25 $"));
  assert.equal((await calls(page)).find((c) => c.name === "control_doc_links").params.p_doc_key, "invoice:9001");
  await page.evaluate(() => { window.__controlFakeRpc = async () => { throw new Error("control_not_installed"); }; });
  await page.click("[data-cc-action='close-detail']");
  await page.click("tr[data-cc-event='12']");
  await page.waitForSelector(".cc-detail h3");
  const d2 = await page.$eval(".cc-detail", (el) => el.textContent);
  assert.ok(d2.includes("الهجرة 57") && d2.includes("المراجعات"));
  assert.deepEqual(errors, []);
  await page.close();
});


await browser.close();
server.close();
console.log("حارس مركز الرقابة:");
console.log(results.join("\n"));
if (failed) {
  console.error(`\n${failed} فحص فشل.`);
  process.exit(1);
}
console.log(`\nاجتاز ${results.length} فحصاً.`);
