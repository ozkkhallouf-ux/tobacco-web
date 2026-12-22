#!/usr/bin/env node
// أوامر بوت المالك من الإداري وحده (طلب عمر 2026-12-22). يشغّل دالة telegram-webhook الحقيقية بشبكة وهمية: يرسل لها
// تحديثات تيليغرام ويقرأ ما كانت سترسله. لا شبكة ولا بيانات حقيقية.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SRC = "supabase/functions/telegram-webhook/index.ts";
const code = readFileSync(SRC, "utf8");
const OWNER = 111;
const now = Date.now();
const today = new Date(now + 3 * 3600000).toISOString().slice(0, 10);
const iso = (min) => new Date(now - min * 60000).toISOString();

const DOMAINS = ["stock", "receivables", "invoices", "supabase_sync", "reports_profit"];
const freshSync = () => DOMAINS.map((domain) => ({ domain, provider: "edari", connection: "ok", last_sync_at: iso(1) }));
const balances = [
  { name: "زبون كبير", accountClass: "customer", accountCurrencyIsBase: true, balance: 1250.75, recentPayments: [{ date: "2026-12-20", amount: 99.5 }] },
  { name: "دين سنتات", accountClass: "customer", accountCurrencyIsBase: true, balance: 0.25 },
  { name: "كسر تقريب", accountClass: "customer", accountCurrencyIsBase: true, balance: 0.004 },
  { name: "دائن دولار", accountClass: "customer", accountCurrencyIsBase: true, balance: -300 },
  { name: "مورد كبير", accountClass: "supplier", isSupplier: true, balance: 99999 },
  { name: "ليرة مدين", accountClass: "customer", accountCurrencyIsBase: false, balance: 721.5, balanceAccountCcy: 10062499.76, recentPayments: [{ date: "2026-12-19", amount: 4.73 }] },
  { name: "ليرة دائن", accountClass: "customer", accountCurrencyIsBase: false, balance: 57.5, balanceAccountCcy: -1639047.5 },
  { name: "ليرة ناقص", accountClass: "customer", accountCurrencyIsBase: false, balance: 10, balanceAccountCcy: null },
  { name: "زبون سوري", customerGuid: "2C7F511B-1cf7-4245-9b9c-973a0cb8c79d", accountClass: "customer", accountCurrencyIsBase: false, balance: 1212.3, balanceAccountCcy: 18769996.4 },
  { name: "زبون دولار", customerGuid: "d470d1c2-bc09-4f30-a2a0-f81bea488b70", accountClass: "customer", accountCurrencyIsBase: true, balance: 16.32 }
];
const profit = (day, net) => ({ created_at: iso(5), summary: { provider: "edari", source: "edari", report_date: day, net_sales: net, sales_gross: net, sales_bill_count: 20, discounts: 0, returns: 0, expenses: 200, net_profit: -22.7089, sales_cost: 13508.19 } });
const movement = {
  provider: "edari",
  sales: [{ label: "مبيعات الجملة", unit: "كرتونة", units: 34.28, billType: "sale:wholesale" }, { label: "مبيعات المركز", unit: "كرتونة", units: 3.72, billType: "sale:retail" }],
  payments: [{ customer: "ليرة مدين", amount: 4.73, currency: "SYP", amountOriginal: 70000 }, { customer: "زبون كبير", amount: 99.5, currency: "USD", amountOriginal: 99.5 }],
  cashboxes: [
    { name: "صندوق دولار", currency: "USD", opening: 39077, closing: 42527, externalIncoming: 103450, externalOutgoing: 100000, transferIn: 0, transferOut: 0 },
    { name: "صندوق سوري", currency: "SYP", opening: 757.71, closing: 2015.53, externalIncoming: 1377.8, externalOutgoing: 0, transferIn: 0, transferOut: 120, native: { opening: 0.24, closing: 18730500.24, incoming: 20519500, outgoing: 1789000 } },
    { name: "صندوق بلا ليرة", currency: "SYP", opening: 5, closing: 6 }]
};
const base = () => ({
  sync: freshSync(), balances, movement, profitRows: [profit(today, 13685.4857), profit("2026-12-20", 100), profit("2026-12-20", 90)],
  itemSales: { summary: { fromDate: "2026-11-23", toDate: today }, items: [{ name: "ماستر أزرق", saleQty: 500, returnQty: 50, unit2Factor: 50, unit2Name: "كرتونة", saleInvoiceCount: 7, returnInvoiceCount: 1 }] },
  worker: [{ last_seen_at: iso(0) }], queue: [], prices: [{ item_name: "ماستر أزرق", item_key: "k", sale_price: 6.72, stock_qty: 0 }]
});

let world = base();
let sent = [];
let paths = [];
let grokPrompt = "";
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
function rest(p) {
  paths.push(p);
  const table = p.split("?")[0];
  if (table === "bot_config") return p.includes("owner_chat_id") ? [{ value: String(OWNER) }] : [{ value: "50" }];
  if (table === "accounting_provider_status") return world.sync;
  if (table === "daily_movement_reports") return world.movement ? [{ payload: world.movement, report_date: today }] : [];
  if (table === "edari_price_sync_worker") return world.worker;
  if (table === "edari_price_sync_queue") return world.queue;
  if (table === "approved_price_items") return world.prices;
  if (table === "price_change_log" || table === "customer_requests") return [];
  if (table === "inventory_reports") {
    if (p.includes("ameen_customer_balances")) return [{ items: world.balances }];
    if (p.includes("ameen_daily_profit")) return p.includes("limit=1&") ? world.profitRows.slice(0, 1) : world.profitRows;
    if (p.includes("ameen_item_sales")) return world.itemSales ? [world.itemSales] : [];
  }
  throw new Error(`قراءة غير متوقعة: ${p}`);
}

const dir = mkdtempSync(path.join(tmpdir(), "tg-edari-"));
mkdirSync(path.join(dir, "telegram-webhook"));
cpSync("supabase/functions/_shared", path.join(dir, "_shared"), { recursive: true });
writeFileSync(path.join(dir, "package.json"), '{"type":"commonjs"}');
for (const f of ["grok-ask.mjs", "edari-reports.mjs"]) cpSync(`supabase/functions/telegram-webhook/${f}`, path.join(dir, "telegram-webhook", f));
writeFileSync(path.join(dir, "telegram-webhook", "index.mjs"), ts.transpileModule(code.replace(/^import "jsr:[^\n]*\n/m, ""),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);

let handler;
const env = { SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "k", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_WEBHOOK_SECRET: "s", XAI_API_KEY: "x" };
globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith("https://db.test/rest/v1/")) return json(rest(u.slice("https://db.test/rest/v1/".length)));
  if (u.startsWith("https://api.telegram.org/")) { if (u.endsWith("/sendMessage")) sent.push(JSON.parse(init.body)); return json({ ok: true }); }
  grokPrompt = String(init?.body ?? "");
  return json({ output: [{ type: "message", content: [{ type: "output_text", text: "جواب" }] }] });
};
await import(pathToFileURL(path.join(dir, "telegram-webhook", "index.mjs")).href);

const ask = async (text, { from = OWNER, secret = "s" } = {}) => {
  sent = []; paths = [];
  const r = await handler(new Request("https://fn.test/", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify({ message: { chat: { id: from }, from: { id: from }, text } }) }));
  return { status: r.status, text: sent.map((m) => m.text).join("\n---\n") };
};

let failed = 0;
const test = async (name, fn) => {
  world = base();
  try { await fn(); console.log(`  ✅ ${name}`); } catch (e) { failed += 1; console.log(`  ❌ ${name}\n     ${String(e.message).split("\n").slice(0, 14).join("\n     ")}`); }
};

console.log("check-telegram-edari-reports:");
await test("لا قراءة من جداول الأمين المتوقفة ولا نصوص «الأمين» موجّهة للمالك", () => {
  const noComments = code.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(noComments, /sales_line_items|daily_sales_summary|ameen_price_sync_status|expense_entries|الأمين|بالأمين/);
});
await test("الديون: زبائن فقط، بلا أصفار ولا دائنين ولا موردين، وكل عملة بمجموعها", async () => {
  const { text } = await ask("الديون");
  assert.match(text, /3 زبون مدين/);
  assert.match(text, /حسابات الدولار: 2 — الإجمالي 1,251 \$\n1\. زبون كبير: 1,250 \$\n2\. دين سنتات: 0\.25 \$/);
  assert.match(text, /حسابات الليرة: 1 — الإجمالي 10,062,500 ل\.س\n1\. ليرة مدين: 10,062,500 ل\.س/);
  assert.doesNotMatch(text, /كسر تقريب|دائن|مورد|ليرة ناقص|: 0 \$/);
  assert.match(text, /المصدر: الإداري — آخر مزامنة/);
});
await test("الحسابات النقدية العامة: خارج الديون، ورصيدها بالاسم باقٍ، والقائمة واحدة في البوت والهجرة والموقع", async () => {
  assert.doesNotMatch((await ask("الديون")).text, /زبون سوري|زبون دولار/);
  assert.match((await ask("رصيد زبون سوري")).text, /18,769,996 ل\.س/);
  world.balances = [...world.balances, { name: "بسطة", customerGuid: "63102e1d-7063-4dcf-abad-37e4f94eb37f", accountClass: "customer", accountCurrencyIsBase: false, balance: 1212.3, balanceAccountCcy: 28769996.4 }];
  assert.match((await ask("الديون")).text, /1\. بسطة: 28,769,996 ل\.س/);
  const list = readFileSync("supabase/functions/telegram-webhook/edari-reports.mjs", "utf8").match(/GENERIC_CASH_ACCOUNT_GUIDS = [\s\S]*?\]\)/)[0].match(/[0-9a-f]{8}-[0-9a-f-]{27}/g);
  assert.equal(list.length, 3);
  for (const f of ["supabase/proposed/64-retire-ameen-reports.sql", "src/customer-intelligence.js"]) {
    const src = readFileSync(f, "utf8");
    for (const guid of list) assert.ok(src.includes(`'${guid}'`) || src.includes(`"${guid}"`), `${f}: ${guid}`);
  }
});
await test("رصيد حساب ليرة: بالليرة كما هو، ولو خالف إشارة معادل الدولار", async () => {
  assert.match((await ask("رصيد ليرة دائن")).text, /1,639,04[78] ل\.س — له \(دائن\)/);
  const t = (await ask("رصيد ليرة مدين")).text;
  assert.match(t, /10,062,500 ل\.س — عليه/); assert.match(t, /آخر دفعة: ما يعادل 4\.73 \$ بتاريخ 2026-12-19/);
  assert.match((await ask("رصيد ليرة ناقص")).text, /غير متاح بالليرة/);
});
await test("رصيد زبون دولار: قاعدة «بلا كسور» كما كانت", async () => assert.match((await ask("رصيد زبون كبير")).text, /1,250 \$ — عليه[\s\S]*آخر دفعة: 99 \$ بتاريخ 2026-12-20/));
await test("الصناديق: الليرة من native، والدولار كما كان، والناقص «غير متاح»", async () => {
  const { text } = await ask("حركة الصندوق");
  assert.match(text, /صندوق سوري\n• بداية اليوم: 0 ل\.س\n• الوارد \(مع المناقلات\): 20,519,500 ل\.س\n• الصادر \(مع المناقلات\): 1,789,000 ل\.س\n• نهاية الصندوق: 18,730,500 ل\.س/);
  assert.match(text, /صندوق دولار\n• بداية اليوم: 39,077 \$[\s\S]*نهاية الصندوق: 42,527 \$/);
  assert.match(text, /صندوق بلا ليرة\n• ⚠️ رصيد الليرة غير متاح/);
  assert.match(text, /ليرة مدين — 70,000 ل\.س \(4\.73 \$\)/);
  assert.doesNotMatch(text, /SYP|2,015/);
});
await test("مبيعات اليوم والكميات والرسم من الإداري", async () => {
  assert.match((await ask("مبيعات اليوم")).text, /صافي المبيعات: 13,685\.49 \$\nالفواتير: 20/);
  assert.match((await ask("مبيعات اليوم بالكرتونة")).text, /الإجمالي: 38 كرتونة\n• مبيعات الجملة: 34\.28 كرتونة/);
  const chart = (await ask("رسم المبيعات")).text;
  assert.match(chart, /آخر 2 يوم/); assert.match(chart, new RegExp(`2026-12-20: 100 \\$\\n${today}: 13,685\\.49 \\$`));
});
await test("تقرير أمس لا يُعرض كمبيعات اليوم", async () => {
  world.profitRows = [profit("2026-12-20", 777)];
  assert.match((await ask("مبيعات اليوم")).text, /لم يصل تقرير اليوم/);
  assert.doesNotMatch((await ask("ربح اليوم")).text, /777/);
});
await test("حركة مادة: مبيعات 30 يوماً بالكرتونة", async () => {
  assert.match((await ask("حركة مادة ماستر ازرق")).text, /المبيع: 10 كرتونة في 7 فاتورة\n• المرتجع: 1 كرتونة في 1 فاتورة\n• الصافي: 9 كرتونة/);
  world.itemSales.summary.toDate = "2026-12-09";
  assert.match((await ask("حركة مادة ماستر ازرق")).text, /لم يصل تقرير مبيعات الأصناف/);
});
await test("الإداري متوقف (قديم أو خطأ أو بلا صف): لا رقم في أي أمر، ووقت آخر مزامنة", async () => {
  for (const sync of [freshSync().map((r) => ({ ...r, last_sync_at: iso(120) })), freshSync().map((r) => ({ ...r, connection: "error" })), []]) {
    world.sync = sync;
    for (const cmd of ["الديون", "رصيد زبون كبير", "كشف حساب زبون كبير", "حركة الصندوق", "مبيعات اليوم", "ربح اليوم", "مبيعات اليوم بالكرتونة", "حركة مادة ماستر", "شو ناقص"]) {
      const { text } = await ask(cmd);
      assert.match(text, /غير متاح: بيانات الإداري غير محدّثة \(آخر مزامنة ناجحة/, cmd);
      assert.doesNotMatch(text, /[\d,]+(\.\d+)? (\$|ل\.س)/, cmd);
    }
    assert.match((await ask("حالة النظام")).text, /5 بند يحتاج متابعة/);
    assert.match((await ask("سعر ماستر")).text, /6\.72 \$[\s\S]*قديم، آخر مزامنة/);
  }
});
await test("حالة النظام ومزامنة الأسعار من عامل الإداري", async () => {
  assert.match((await ask("حالة النظام")).text, /✅ كل الأنظمة/);
  assert.match((await ask("فحص الأسعار")).text, /متزامنة/);
  world.queue = [{ status: "failed" }, { status: "pending" }]; world.worker = [{ last_seen_at: iso(60) }];
  assert.match((await ask("فحص الأسعار")).text, /لا يستجيب\n• 1 سعر فشلت كتابته\n• 1 سعر بانتظار/);
  assert.match((await ask("حالة النظام")).text, /1 بند/);
});
await test("السؤال الحر: سياق الذكاء الاصطناعي من الإداري وبالعملات الصحيحة", async () => {
  await ask("اسأل كم الديون؟");
  assert.match(grokPrompt, /المصدر المحاسبي الوحيد: برنامج الإداري/); assert.match(grokPrompt, /18,730,500 ل\.س/); assert.match(grokPrompt, /ليرة مدين: 10,062,500 ل\.س/);
  assert.doesNotMatch(grokPrompt, /مورد كبير|-22\.7|الأمين/);
  world.sync = [];
  await ask("اسأل كم الديون؟"); assert.doesNotMatch(grokPrompt, /18,730,500|زبون كبير|13,685/);
});
await test("كل قراءة تقرير مشترك تشترط مزوّد الإداري", async () => {
  for (const cmd of ["الديون", "ربح اليوم", "رسم المبيعات", "حركة الصندوق"]) {
    await ask(cmd);
    for (const p of paths.filter((x) => /ameen_customer_balances|ameen_daily_profit|daily_movement_reports/.test(x))) assert.match(p, /provider=eq\.edari/, p);
  }
});
await test("خصوصية البوت: غير المالك وسر خاطئ مرفوضان", async () => {
  assert.equal((await ask("الديون", { from: 222 })).text, "🔒 هذا بوت خاص.");
  assert.equal((await ask("الديون", { secret: "x" })).status, 401);
});
rmSync(dir, { recursive: true, force: true });
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ أوامر البوت من الإداري وحده");
