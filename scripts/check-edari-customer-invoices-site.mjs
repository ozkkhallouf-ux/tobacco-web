// ============================================================================
// فحص: فواتير الزبائن بالدولار من الإداري على الموقع (قرار المالك 2026-12-10).
//
// ما يمنعه كل اختبار — كلها أخطاء في ورقة أو شاشة تخصّ زبوناً بعينه:
//   • تقرير الإداري لا يُدمج فوقه جدول وكيل الأمين المجمّد (فواتير مكرّرة بترقيم آخر).
//   • الموقع يعتمد تقرير الإداري متى وُجد، فلا يتقلّب بين تقريرين يكتبهما طرفان.
//   • زبون الإداري غير المربوط (edari-party:<Seq>) لا يُطابق بالاسم مع بطاقة زبون أمين،
//     لا في شاشة الفواتير ولا في ذكاء الزبائن — فلا تُعرض فواتير زبون لآخر ولا تُصدَّر باسمه.
//   • المصدر وما لم يُعرض (غير المربوطين، فواتير الليرة) مكتوب صراحة على الشاشة.
// رصيدا «قبل/بعد» على PDF فاتورة الإداري مفحوصان بالمعالج الحقيقي في check-invoice-ledger-binding.mjs،
// وبناء التقرير نفسه (الدولار وحده، مفتاح edari-party، الرصيد من دفتر الإداري) في اختبارات طبقة المزوّد
// edari-customer-invoices.test.mjs.
// ============================================================================
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import "../src/live-invoices.js";

const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

const appJs = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const clientJs = readFileSync(new URL("../src/supabase-client.js", import.meta.url), "utf8");
const L = globalThis.ozkLiveInvoices;

const G = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const edariReport = () => ({
  source: "ameen_customer_invoices",
  created_at: "2026-12-10T19:00:05Z",
  summary: { payloadVersion: 2, provider: "edari", currency: "USD", fromDate: "2026-10-11", periodDays: 60, customers: 2, bills: 2,
    excludedNonUsd: 3, unmappedParties: [{ edariSeq: "701", name: "زبون جديد", bills: 1 }], unmappedItemLines: 0, syncedAt: "2026-12-10T19:00:00.000Z" },
  items: [
    { name: "أبو سامر", customerGuid: G(1), identity: "ameen_mapped", invoices: [{ number: "7301", date: "2026-12-10", guid: "edari:13901", total: 100, lines: [] }] },
    { name: "أبو سامر الجديد", customerGuid: "edari-party:701", identity: "edari_only", invoices: [{ number: "7302", date: "2026-12-10", guid: "edari:13902", total: 50, lines: [] }] },
  ],
});
const ameenLiveRow = { bill_guid: G(900), bill_type: 2, status: "active", revision: 1, source_event_at: "2026-12-10T19:05:00Z", source_seq: 1,
  bill_number: 9001, bill_date: "2026-12-10", customer_guid: G(1), is_named: true, payload: { total: 10, lines: [] }, updated_at: "2026-12-10T19:05:00Z" };

test("تقرير الإداري: لا يُدمج فوقه أي صف من جدول وكيل الأمين المجمّد", () => {
  const report = edariReport();
  const { report: out, stats } = L.mergeLiveInvoices(report, [ameenLiveRow], {});
  assert.equal(out, report, "التقرير كما هو");
  assert.equal(stats.applied, 0);
  assert.equal(stats.skippedEdariReport, 1);
});

test("مجال الفواتير: تقرير الإداري وحده، بلا رجوع إلى تقرير الأمين المجمّد حين يغيب", () => {
  const fn = clientJs.slice(clientJs.indexOf("async getCustomerInvoicesReport()"), clientJs.indexOf("async listLiveAmeenInvoices("));
  assert.ok(fn.length > 100, "لم أجد getCustomerInvoicesReport");
  const live = fn.slice(fn.indexOf("getSupabaseSession"));
  assert.equal((live.match(/\.from\(inventoryReportsTable\)/g) || []).length, 1, "استعلام واحد لا احتياط");
  assert.match(live, /\.eq\("summary->>provider", "edari"\)/);
  for (const f of ["customer-credit-snapshot", "customer-inactivity-alert"]) {
    const ts = readFileSync(new URL(`../supabase/functions/${f}/index.ts`, import.meta.url), "utf8");
    assert.match(ts, /if \(source === "ameen_customer_invoices"\) query = query\.eq\("summary->>provider", "edari"\);/, f);
  }
});

test("بلا تقرير لا يُختلق تقرير فواتير من صفوف وكيل الأمين", () => {
  const { report, stats } = L.mergeLiveInvoices(null, [ameenLiveRow], {});
  assert.equal(report, null);
  assert.equal(stats.applied, 0);
  assert.equal(stats.skippedNoReport, 1);
});

// دوال الموقع الحقيقية من src/app.js داخل vm.
const PATTERNS = {
  ZERO_GUID: /const ZERO_GUID = "00000000-0000-0000-0000-000000000000";/,
  normGuid: /function normGuid\(value\) \{[\s\S]*?\n\}\n/,
  customerIdentity: /function customerIdentity\(nameOrItem\) \{[\s\S]*?\n\}\n/,
  customerInvoiceEntries: /function customerInvoiceEntries\(\) \{[\s\S]*?\n\}\n/,
  customerInvoiceEntryFor: /function customerInvoiceEntryFor\(nameOrItem\) \{[\s\S]*?\n\}\n/,
  customerInvoicesFromEdari: /function customerInvoicesFromEdari\(report = state\.customerInvoicesReport\) \{[\s\S]*?\n\}\n/,
  customerInvoicesFor: /function customerInvoicesFor\(nameOrItem\) \{[\s\S]*?\n\}\n/,
  invoiceByGuid: /function invoiceByGuid\(guid\) \{[\s\S]*?\n\}\n/,
  invoiceAmeenRefNote: /function invoiceAmeenRefNote\(inv\) \{[\s\S]*?\n\}\n/,
  invoicesSourceNote: /function invoicesSourceNote\(report = state\.customerInvoicesReport\) \{[\s\S]*?\n\}\n/,
  isEdariInvoice: /function isEdariInvoice\(inv\) \{[\s\S]*?\n\}\n/,
  frozen: /const AMEEN_FROZEN_SINCE_LABEL = [\s\S]*?\nfunction frozenAmeenBalanceNote\(\) \{[\s\S]*?\n\}\n/,
  invoicesIncompleteWarning: /function invoicesIncompleteWarning\(report = state\.customerInvoicesReport\) \{[\s\S]*?\n\}\n/,
  customerInvoicesIncompleteNote: /function customerInvoicesIncompleteNote\(nameOrItem\) \{[\s\S]*?\n\}\n/,
};
const code = Object.entries(PATTERNS).map(([name, re]) => {
  const m = appJs.match(re);
  if (!m) throw new Error(`لم أجد ${name} في src/app.js`);
  return m[0];
}).join("\n");
function site(report, balances, balanceReport = null) {
  // مطابقة اسم متسامحة كما في الموقع: تكفي البادئة المشتركة — هي ما يجعل الاسم احتياطاً خطراً.
  // (التطابق التام أولاً ثم البادئة، كترتيب smartNameMatch في الموقع.)
  const smartNameMatch = (list, getName, name) => list.find((x) => String(getName(x)) === name)
    || list.find((x) => String(getName(x)).startsWith(name) || name.startsWith(String(getName(x)))) || null;
  const ctx = { state: { customerInvoicesReport: report, customerBalanceReports: balanceReport ? [balanceReport] : [] }, smartNameMatch, latestCustomerBalanceItems: () => balances };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

test("بطاقة زبون أمين: فواتيره بمعرّفه، ولا تُلصق بها فواتير زبون الإداري غير المربوط ذي الاسم المشابه", () => {
  const mapped = { name: "أبو سامر", customerGuid: G(1) };
  const unmappedAmeen = { name: "أبو سامر الجديد", customerGuid: G(2) };
  const s = site(edariReport(), [mapped, unmappedAmeen]);
  assert.equal(JSON.stringify(s.customerInvoicesFor(mapped).map((i) => i.number)), JSON.stringify(["7301"]));
  assert.equal(JSON.stringify(s.customerInvoicesFor(unmappedAmeen).map((i) => i.number)), JSON.stringify([]), "لا احتياط بالاسم مع تقرير الإداري");
  assert.equal(JSON.stringify(s.customerInvoicesFor("أبو سامر الجديد").map((i) => i.number)), JSON.stringify([]), "ولا من نصّ الاسم");
  // اسم لا بطاقة له إطلاقاً (زبون جديد في الإداري): لا يُنسب لبطاقة «أبو سامر» بالبادئة، ولا لمجموعة الإداري بالاسم.
  const s2 = site(edariReport(), [mapped]);
  assert.equal(JSON.stringify(s2.customerInvoicesFor({ name: "أبو سامر الجديد", customerGuid: "" }).map((i) => i.number)), JSON.stringify([]));
  assert.equal(s.invoiceByGuid("edari:13902").entry.customerGuid, "edari-party:701", "فاتورة غير المربوط تبقى في مجموعتها");
});

test("هاتف الزبون على فاتورة الموقع: من الفاتورة نفسها (بطاقة الإداري)، بلا بحث بالاسم، ونص العنوان لا يُطبع", () => {
  const cut = (name) => { const i = appJs.indexOf(`function ${name}(`); return appJs.slice(i, appJs.indexOf("\n}\n", i) + 3); };
  const ctx = vm.createContext({});
  vm.runInContext(cut("invoiceCustomerPhone"), ctx);
  assert.equal(ctx.invoiceCustomerPhone({ customerPhone: " 0900  000 001 " }), "0900 000 001", "الصفر الأول باقٍ");
  assert.equal(ctx.invoiceCustomerPhone({ customerPhone: "+963 900 000 002" }), "+963 900 000 002");
  for (const v of [undefined, null, "", "دمشق شارع 12", "<b>0900000001</b>", "12"]) assert.equal(ctx.invoiceCustomerPhone({ customerPhone: v }), "", String(v));
  assert.equal(ctx.invoiceCustomerPhone(null), "");
  // كل مستند فاتورة أو مرتجع يأخذ الرقم من الفاتورة، لا من ملف الزبون المحفوظ بالاسم.
  const docs = [...appJs.matchAll(/const opts = \{ \.\.\.base,[^\n]*type: "(?:invoice|return)"/g)].map((m) => m[0]);
  assert.equal(docs.length, 2);
  for (const d of docs) assert.match(d, /phone: invoiceCustomerPhone\(\w+\)/);
  assert.match(appJs, /name: custName,\n\s*phone: invoiceCustomerPhone\(inv\),/);
  assert.match(cut("saleInvoiceDocument"), /الهاتف: <bdi dir="ltr">\$\{escapeHtml\(v\.phone\)\}<\/bdi>/);
});

test("تقرير الأمين القديم: الاحتياط بالاسم باقٍ كما كان (لا تغيير في السلوك قبل التفعيل)", () => {
  const report = { ...edariReport(), summary: { payloadVersion: 2 }, items: [{ name: "أبو سامر", invoices: [{ number: "1", guid: G(77) }] }] };
  const s = site(report, []);
  assert.equal(JSON.stringify(s.customerInvoicesFor("أبو سامر").map((i) => i.number)), JSON.stringify(["1"]));
  assert.equal(s.invoicesSourceNote(), "");
});

test("الشاشة تقول المصدر وما لم يُعرض، ورقم الأمين القديم للفاتورة المنقولة", () => {
  const s = site(edariReport(), []);
  const note = s.invoicesSourceNote();
  assert.match(note, /المصدر: الإداري/);
  assert.match(note, /1 زبون بلا ربط معتمد/);
  assert.match(note, /3 فاتورة بعملة غير الدولار/);
  assert.doesNotMatch(note, /ليس زبوناً/, "لا سطر بلا فواتير مستبعدة");
  const withBox = site({ ...edariReport(), summary: { ...edariReport().summary, excludedNonCustomer: 3 } }, []).invoicesSourceNote();
  assert.match(withBox, /3 فاتورة على حساب ليس زبوناً \(صندوق مبيعات\) غير معروضة هنا/);
  assert.equal(s.invoiceAmeenRefNote({ migratedFromAmeen: true, ameenRef: "مبيعات 6969" }), " (رقم الأمين القديم مبيعات 6969)");
  assert.equal(s.invoiceAmeenRefNote({ number: "7301" }), "");
  assert.equal(s.isEdariInvoice({ guid: "edari:1" }), true);
  assert.equal(s.isEdariInvoice({ guid: G(1) }), false);
});

test("مستند مرفوض: الفواتير السليمة تُعرض، والتقرير والزبون معلَّمان «غير مكتمل» بأرقام المرفوض", () => {
  const report = edariReport();
  report.summary.complete = false;
  report.summary.refusedCount = 2;
  report.summary.refusedDocuments = [{ docId: "13950", number: "7310", code: "BOOK_UNMAPPED", reason: "BOOK_UNMAPPED" }, { docId: "13951", number: "7311", code: "REFUSED", reason: "x" }];
  report.items[0].incomplete = true;
  report.items[0].refusedBills = 1;
  const mapped = { name: "أبو سامر", customerGuid: G(1) };
  const s = site(report, [mapped]);
  assert.match(s.invoicesIncompleteWarning(), /غير مكتمل: 2 مستند .*\(7310، 7311\)/);
  assert.match(s.customerInvoicesIncompleteNote(mapped), /1 فاتورة مرفوضة/);
  assert.equal(JSON.stringify(s.customerInvoicesFor(mapped).map((i) => i.number)), JSON.stringify(["7301"]), "السليمة باقية");
  const clean = site(edariReport(), [mapped]);
  assert.equal(clean.invoicesIncompleteWarning(), "", "تقرير بلا complete=false لا تحذير");
  assert.equal(clean.customerInvoicesIncompleteNote(mapped), "");
  const capped = edariReport();
  capped.items[0].truncated = true;
  assert.match(site(capped, [mapped]).customerInvoicesIncompleteNote(mapped), /تُعرض أحدث 1 فاتورة فقط .*الأقدم منها غير معروض/, "سقف 200 للزبون يُقال صراحةً");
});

test("رصيد البطاقة من الأمين المجمّد لا يُسمّى «الرصيد الحالي» حين تكون الفواتير من الإداري", () => {
  const ameenBalances = { source: "ameen_customer_balances", summary: {} };
  const s = site(edariReport(), [], ameenBalances);
  assert.equal(s.balancesFromFrozenAmeen(), true);
  assert.match(s.cardBalanceLabel(), /رصيد الأمين المجمّد \(منذ 10\/12\/2026\)/);
  assert.match(s.frozenAmeenBalanceNote(), /لا تشمل فواتير الإداري ودفعاته/);
  const edariBalances = site(edariReport(), [], { source: "ameen_customer_balances", summary: { provider: "edari" } });
  assert.equal(edariBalances.cardBalanceLabel(), "الرصيد الحالي", "أرصدة الإداري رصيد حالي");
  const before = site({ ...edariReport(), summary: { payloadVersion: 2 } }, [], ameenBalances);
  assert.equal(before.cardBalanceLabel(), "الرصيد الحالي", "قبل التفعيل لا تغيير");
  assert.equal(before.frozenAmeenBalanceNote(), "");
  for (const use of ["opts.balanceLabel = cardBalanceLabel();", "opts.currentBalanceLabel = cardBalanceLabel();", "label: v.currentBalanceLabel || \"الرصيد الحالي\",", "inventoryMetric(cardBalanceLabel(),", "cardBalanceLabel(\"رصيده الحالي\")"]) {
    assert.ok(appJs.includes(use), `لم يُوصل: ${use}`);
  }
});

test("ذكاء الزبائن: مجموعة edari-party لا تُطابق بالاسم مع زبون أمين", () => {
  const src = readFileSync(new URL("../src/customer-intelligence.js", import.meta.url), "utf8");
  const shared = readFileSync(new URL("../supabase/functions/_shared/customer-intelligence.js", import.meta.url), "utf8");
  assert.equal(src, shared, "نسخة الدوال الطرفية مطابقة");
  assert.match(src, /rawGroupKey\.startsWith\("edari-party:"\) \? rawGroupKey : normalizeName\(groupName\)/);
  assert.match(src, /nameKey: groupNameKey,/);
});

console.log("check-edari-customer-invoices-site:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-edari-customer-invoices-site: فشل ${failed}`);
  process.exit(1);
}
console.log(`check-edari-customer-invoices-site: OK (${results.length})`);
