// حارس تبويبات التسوية والجرد (src/fiscal-settlement.js) داخل صفحة ربط السنتين: لا قرار بلا تأكيد يعرض مجموع كل عملة وحدها، ومدة
// التوقف لا تصفّر شيئاً، والشطب بسبب، والجرد من الربط المعتمد وحده. متصفح حقيقي وعميل وهمي وبيانات وهمية؛ لا شبكة.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
const JS = { "/a.js": src("fiscal-settlement.js"), "/b.js": src("fiscal-link-panel.js") };
const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
}
await test("الوحدة محمّلة قبل صفحة الربط في index.html وفي غلاف التطبيق", () => {
  const h = readFileSync("index.html", "utf8");
  assert.ok(h.search(/src="src\/fiscal-settlement\.js\?v=tobacco-\d+"/) > 0 && h.indexOf("src/fiscal-settlement.js") < h.indexOf("src/fiscal-link-panel.js"));
  assert.ok(readFileSync("public/service-worker.js", "utf8").includes('"src/fiscal-settlement.js"'));
});
const server = http.createServer((req, res) => {
  if (JS[req.url]) { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" }); return res.end(JS[req.url]); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end('<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"></head><body><script src="/a.js"></script><script src="/b.js"></script></body></html>');
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

const ago = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
const base = { code: null, unit: null, unit2: null, factor: null, missing: false };
const party = (seq, name, currency, balance, activity, o = {}) => ({ ...base, year: 2026, entity: "party", seq, name, currency, balance, nature: "balance", grp: currency === "USD" ? "زبائن دولار" : "زبائن سوري", activity: { since: "2026-01-01", ...activity }, ...o });
const item = (year, seq, name) => ({ ...base, year, entity: "item", seq, name, unit: "كروز", unit2: "كرتونة", factor: 50 });
const link = (id, entity, from, to) => ({ id, entity, relation: "one_to_one", from_cards: [from], to_cards: [to], approved_at: "2026-12-30T10:00:00Z" });
const A = party("1", "زبون ألف", "USD", 1000, { last_payment: ago(10), last_payment_amount: 50, last_payment_currency: "USD", last_move: ago(3), last_invoice: ago(3) });
const B = party("2", "زبون باء", "USD", 300, { last_payment: ago(120), last_payment_amount: 20, last_payment_currency: "USD", last_move: ago(119) });
const C = party("3", "زبون جيم", "SYP", 200000, { last_move: ago(200) });
const D = party("4", "زبون دال", "USD", -80, { last_payment: ago(400), last_payment_amount: 80, last_payment_currency: "USD" });
const E = { ...party("9", "إيراد وهمي", "USD", 5, {}), entity: "account", nature: "nominal", grp: "إيرادات" };
const A27 = { ...A, year: 2027, seq: "61", balance: 0 };
const I = [item(2026, "1", "مادة ألف"), item(2026, "2", "مادة باء"), item(2026, "3", "مادة جيم"), item(2026, "4", "مادة بلا ربط"), item(2026, "5", "مادة بلا كلفة")];
const J = [item(2027, "11", "مادة ألف"), item(2027, "12", "مادة باء جديدة"), item(2027, "13", "مادة جيم"), item(2027, "15", "مادة بلا كلفة")];
const DATA = () => ({ from_year: 2026, to_year: 2027, syp_divisor: 100, cards: [A, B, C, D, E, A27, ...I, ...J], log: [],
  links: [link("L0", "party", A, A27), link("L1", "item", I[0], J[0]), link("L2", "item", I[1], J[1]), link("L3", "item", I[2], J[2]), link("L5", "item", I[4], J[3])] });
const st = (seq, name, qty, cost, stores) => ({ seq, code: null, name, unit: "كروز", unit2: "كرتونة", factor: 50, cost, qty, stores });
const BOOK = () => ({ decisions: [], log: [], stock: {
  2026: { id: 1, year: 2026, taken_at: "2026-12-30T18:06:19Z", final_at: null, stores: [], rows: [st("1", "مادة ألف", 500, 2, { 1: 300, 4: 200 }), st("2", "مادة باء", 100, 3, { 1: 100 }), st("3", "مادة جيم", 50, 4, { 1: 50 }), st("4", "مادة بلا ربط", 70, 5, { 1: 70 }), st("5", "مادة بلا كلفة", 10, null, { 1: 10 })] },
  2027: { id: 2, year: 2027, taken_at: "2026-12-31T18:00:00Z", final_at: null, stores: [], rows: [st("11", "مادة ألف", 450, null, { 1: 450 }), st("12", "مادة باء جديدة", 120, null, { 2: 120 }), st("13", "مادة جيم", 50, null, { 1: 25, 2: 25 }), st("15", "مادة بلا كلفة", 8, null, { 1: 8 })] } } });
const decision = (c, action, opening, o = {}) => ({ from_year: 2026, to_year: 2027, entity: "party", seq: c.seq, action, kind: null, reason: null, currency: c.currency, original: c.balance, opening, settlement: opening === null ? null : c.balance - opening, decided_at: "2026-12-30T19:00:00Z", approved_at: null, ...o });

async function open(fake = {}, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport, deviceScaleFactor: process.env.SHOT ? 2 : 1 });
  await context.addInitScript((f) => {
    window.__rpc = [];
    window.ozkSupabaseClient = {
      auth: { getSession: async () => ({ data: { session: { user: { id: "u1", app_metadata: { role: "owner" } } } } }), onAuthStateChange: () => {} },
      rpc: async (name, args) => {
        window.__rpc.push([name, args]);
        if (name === "fiscal_links_read") return { data: f.data, error: null };
        if (name === "fiscal_settlements_read") return f.book ? { data: f.book, error: null } : { data: null, error: { code: "PGRST202" } };
        return { data: 1, error: f.error ? { message: f.error } : null };
      },
    };
    window.printHtmlDocument = (h) => { window.__print = h; };
    window.XLSX = { utils: { aoa_to_sheet: (a) => { window.__aoa = a; return {}; }, book_new: () => ({}), book_append_sheet: () => {} }, writeFile: (_, n) => { window.__file = n; } };
  }, { data: DATA(), book: BOOK(), ...fake });
  const page = await context.newPage();
  await page.goto(ORIGIN);
  await page.click("[data-ozk-fiscal-link]");
  return { page, writes: () => page.evaluate(() => window.__rpc.filter((x) => !/_read$/.test(x[0]))), msg: () => page.locator("[data-msg]").innerText(), close: () => context.close() };
}
const row = (p, text) => p.locator(".fl .fs-t tbody tr", { hasText: text }).first();
const pick = (p, name) => row(p, name).locator("[data-pickrow]").check();
const wait = (p) => p.waitForTimeout(80);
const shot = (p, n) => (process.env.SHOT ? p.screenshot({ path: `${process.env.SHOT}-${n}.png`, fullPage: false }) : null);

await test("بلا الهجرة 76: صفحة الربط تعمل بلا تبويبات التسوية", async () => {
  const o = await open({ book: null });
  assert.equal(await o.page.locator("[data-tab=settle], [data-tab=count]").count(), 0);
  assert.ok(await o.page.locator("[data-tab=item]").count());
  await o.close();
});

await test("التسوية: كل حساب له رصيد يظهر، وحساب النتيجة لا، والعملتان منفصلتان، ولا شيء يُحفظ بفتح الصفحة", async () => {
  const o = await open();
  await o.page.click("[data-tab=settle]");
  await shot(o.page, "settle");
  assert.equal(await o.page.locator(".fs-t tbody tr").count(), 4);
  assert.equal(await row(o.page, "إيراد وهمي").count(), 0);
  assert.match(await o.page.locator(".fs-sum").innerText(), /الأرصدة الأصلية\s+1,300\s+80\s+200,000\s+0/);
  assert.match(await row(o.page, "زبون دال").innerText(), /له 80 \$/);
  assert.match(await row(o.page, "زبون جيم").innerText(), /لا دفعة منذ بداية السجل 2026-01-01/);
  assert.deepEqual(await o.writes(), []);
  await o.close();
});

await test("إنهاء جماعي بعملتين: السبب والنوع مطلوبان، والتأكيد يعرض مجموع كل عملة، ثم يُرسل بالمعرّفات", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=settle]");
  for (const n of ["زبون باء", "زبون جيم", "زبون دال"]) await pick(p, n);
  await p.selectOption("[data-g=action]", "close");
  await p.click("[data-fs=plan]");
  assert.match(await o.msg(), /نوع التسوية/);
  await p.selectOption("[data-g=kind]", "write_off");
  await p.click("[data-fs=plan]");
  assert.match(await o.msg(), /سبب التسوية/);
  await p.fill("[data-g=reason]", "دين قديم");
  await p.click("[data-fs=plan]");
  await shot(p, "confirm");
  assert.match(await p.locator("[data-confirm]").innerText(), /3 حساب[\s\S]*دولار\s+2\s+220 \$\s+220 \$\s+0 \$[\s\S]*ليرة\s+1\s+200,000 ل\.س\s+200,000 ل\.س\s+0/);
  assert.deepEqual(await o.writes(), []);
  await p.click("[data-fs=confirm]"); await wait(p);
  const [name, args] = (await o.writes())[0];
  assert.equal(name, "fiscal_settlement_decide");
  assert.deepEqual(args.p_items.map((x) => [x.seq, x.action, x.kind, x.balance]).sort(), [["2", "close", "dead_debt", 300], ["3", "close", "dead_debt", 200000], ["4", "close", "waive_credit", -80]]);
  assert.deepEqual(args.p_expected, { USD: { count: 2, settlement: 220, opening: 0 }, SYP: { count: 1, settlement: 200000, opening: 0 } });
  await o.close();
});

await test("ترحيل معدّل: الليرة تُكتب بالجديدة وتُحفظ بعملة 2026، وتغيير التحديد يُسقط المعاينة", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=settle]");
  await pick(p, "زبون جيم");
  await p.selectOption("[data-g=action]", "carry_adjusted");
  await p.fill("[data-g=opening]", "1500"); await p.selectOption("[data-g=kind]", "difference"); await p.fill("[data-g=reason]", "فرق قديم");
  await p.click("[data-fs=plan]");
  assert.match(await p.locator("[data-confirm]").innerText(), /1,500 ل\.س جديدة/);
  await pick(p, "زبون باء");
  assert.equal(await p.locator("[data-confirm]").count(), 0);
  await p.click("[data-fs=plan]");
  assert.match(await o.msg(), /لحساب واحد/);
  await row(p, "زبون باء").locator("[data-pickrow]").uncheck();
  await p.click("[data-fs=plan]"); await p.click("[data-fs=confirm]"); await wait(p);
  assert.deepEqual((await o.writes())[0][1].p_items, [{ entity: "party", seq: "3", action: "carry_adjusted", balance: 200000, opening: 150000, kind: "difference", reason: "فرق قديم" }]);
  await o.close();
});

await test("التعليق يُحسب في المجموع بلا قيمة، كما يحسبه الخادم", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=settle]"); await pick(p, "زبون ألف"); await p.selectOption("[data-g=action]", "hold"); await p.click("[data-fs=plan]");
  assert.match(await p.locator("[data-confirm]").innerText(), /بلا قرار/);
  await p.click("[data-fs=confirm]"); await wait(p);
  assert.deepEqual((await o.writes())[0][1].p_expected, { USD: { count: 1, settlement: 0, opening: 0 } });
  await o.close();
});

await test("الاعتماد النهائي: لقرار محفوظ وبطاقته مرتبطة ورصيده لم يتغيّر فقط", async () => {
  const book = { ...BOOK(), decisions: [decision(A, "carry_full", 1000), decision(B, "carry_full", 300), decision(C, "close", 0, { kind: "dead_debt", reason: "قديم" }), decision(D, "close", 0, { kind: "waive_credit", reason: "ق", original: -70 })] };
  const o = await open({ book }), p = o.page;
  await p.click("[data-tab=settle]");
  assert.match(await row(p, "زبون دال").innerText(), /تغيّر الرصيد/);
  await pick(p, "زبون ألف"); await pick(p, "زبون دال"); await p.click("[data-fs=approve]");
  assert.match(await o.msg(), /1 من المحدَّد/);
  await row(p, "زبون دال").locator("[data-pickrow]").uncheck(); await pick(p, "زبون باء"); await p.click("[data-fs=approve]");
  assert.match(await o.msg(), /يحتاج ربط[\s\S]*زبون باء/);
  await row(p, "زبون باء").locator("[data-pickrow]").uncheck(); await pick(p, "زبون جيم"); await p.click("[data-fs=approve]"); await p.click("[data-fs=confirm]"); await wait(p);
  const [name, args] = (await o.writes())[0];
  assert.equal(name, "fiscal_settlements_approve");
  assert.deepEqual(args.p_keys.map((k) => k.seq).sort(), ["1", "3"]);
  assert.deepEqual(args.p_expected, { USD: { count: 1, settlement: 0, opening: 1000 }, SYP: { count: 1, settlement: 200000, opening: 0 } });
  // المنتهي التعامل معه مراجَع في تبويب الزبائن وخارج البطاقات المطلوب ربطها.
  await p.click("[data-tab=party]");
  assert.match(await p.locator(".fl tbody tr", { hasText: "زبون جيم" }).innerText(), /مراجَع[\s\S]*أُنهي التعامل/);
  await o.close();
});

await test("الديون الميتة: الفترات تصفّي ولا تقرّر، والدائن خارجها، ومن بلا دفعة في السجل داخلها بعبارة صريحة", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=dead]");
  await shot(p, "dead");
  assert.deepEqual((await p.locator(".fs-t tbody tr td:nth-child(2)").allInnerTexts()).map((t) => t.split("\n")[0].trim()).sort(), ["زبون باء", "زبون جيم"]);
  await p.click("[data-fs=idle][data-v='180']");
  assert.equal(await p.locator(".fs-t tbody tr").count(), 1);
  assert.match(await p.locator("[data-body]").innerText(), /دولار: 0 زبون[\s\S]*ليرة 2026: 1 زبون، 200,000/);
  assert.deepEqual(await o.writes(), []);
  await p.click("[data-fs=excel]");
  assert.equal(await p.evaluate(() => window.__aoa.length), 2);
  await o.close();
});

await test("الجرد: الربط المعتمد وحده، كل المستودعات مجموعة، والقيم والأقسام صحيحة، وExcel وPDF", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=count]");
  await shot(p, "count");
  const text = await p.locator("[data-body]").innerText();
  assert.match(text, /قيمة النقص\s*100 \$[\s\S]*قيمة الزيادة\s*60 \$[\s\S]*صافي الفرق\s*-40 \$/);
  assert.match(text, /نقص: 2[\s\S]*زيادة: 1[\s\S]*مطابقة تامة: 1/);
  assert.match(text, /ليست فروقات: 1 مادة من 2026/);
  assert.match(await row(p, "مادة ألف").innerText(), /10 كرتونة[\s\S]*9 كرتونة[\s\S]*1 كرتونة\s*50 كروز[\s\S]*-10%/);
  assert.match(await row(p, "مادة بلا كلفة").innerText(), /غير معروفة/);
  assert.equal(await row(p, "مادة بلا ربط").count(), 0);
  await p.click("[data-fs=excel]");
  assert.deepEqual(await p.evaluate(() => window.__aoa.find((r) => r[0] === "مادة باء جديدة").slice(5, 11)), [100, 120, 20, 0, 3, 60]);
  await p.click("[data-fs=print]");
  assert.match(await p.evaluate(() => window.__print), /--ozk-font[\s\S]*فروقات الجرد السنوي 2026–2027[\s\S]*مادة ألف/);
  const f = p.locator("[data-fs=final][data-id='2']");
  await f.click();
  assert.deepEqual(await o.writes(), []);
  await f.click(); await wait(p);
  assert.deepEqual((await o.writes())[0], ["fiscal_stock_finalize", { p_id: 2, p_final: true }]);
  await o.close();
});

await test("الجرد: مادة موقوفة نهائياً لها رصيد تظهر في قسم مستقل، خارج الفروقات وخارج غير المرتبط، وفي Excel وPDF", async () => {
  const data = DATA(), book = BOOK();
  data.links.push({ ...link("L9", "item", I[3], null), relation: "retired", to_cards: [] });
  book.stock[2026].stores = [{ num: "1", name: "المركز" }];
  const o = await open({ data, book }), p = o.page;
  await p.click("[data-tab=count]");
  const text = await p.locator("[data-body]").innerText();
  assert.match(text, /قيمة النقص\s*100 \$[\s\S]*صافي الفرق\s*-40 \$/);
  assert.doesNotMatch(text, /ليست فروقات/);
  assert.match(text, /موقوفة نهائياً لها رصيد دفتري: 1/);
  assert.match(await row(p, "مادة بلا ربط").innerText(), /70 كروز[\s\S]*المركز: 70[\s\S]*350 \$/);
  await p.click("[data-fs=excel]");
  assert.deepEqual(await p.evaluate(() => window.__aoa.find((r) => r[0] === "مادة بلا ربط").slice(5, 9)), [70, 5, 350, "المركز: 70"]);
  await p.click("[data-fs=print]");
  assert.match(await p.evaluate(() => window.__print), /موقوفة نهائياً[\s\S]*مادة بلا ربط/);
  assert.deepEqual(await o.writes(), []);
  await o.close();
});

await test("من تبويب الزبائن: «إنهاء التعامل» لمن عليه رصيد يفتح التسوية محدَّداً، ولا يكتب شيئاً", async () => {
  const o = await open(), p = o.page;
  await p.click("[data-tab=party]");
  await p.locator(".fl tbody tr", { hasText: "زبون باء" }).locator("[data-act=settle]").click();
  assert.equal(await p.locator("[data-count]").innerText(), "1");
  assert.equal(await p.locator("[data-g=action]").inputValue(), "close");
  assert.deepEqual(await o.writes(), []);
  await o.close();
});

await test("رفض الخادم يظهر بنص مفهوم؛ والهاتف 390 بلا تمرير أفقي في التبويبات الثلاثة", async () => {
  const o = await open({ error: "totals_changed" }, { width: 390, height: 800 }), p = o.page;
  for (const t of ["dead", "count", "settle"]) {
    await p.click(`[data-tab=${t}]`);
    await shot(p, `phone-${t}`);
    assert.ok(await p.evaluate(() => { const e = document.querySelector(".fl"); return e.scrollWidth <= e.clientWidth; }), t);
  }
  await pick(p, "زبون ألف"); await p.selectOption("[data-g=action]", "carry_full"); await p.click("[data-fs=plan]"); await p.click("[data-fs=confirm]"); await wait(p);
  assert.match(await o.msg(), /المجموع لم يعد/);
  await o.close();
});

await browser.close(); server.close();
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ تبويبات التسوية والجرد: كل الفحوص نجحت");
