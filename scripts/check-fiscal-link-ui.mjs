// حارس صفحة ربط بطاقات السنتين (src/fiscal-link-panel.js): للمالك وحده، تختفي بلا هجرة 75، الاقتراح لا يُحفظ قبل ضغطة
// المالك، الاسم المكرر لا يُقترح، والصناديق لا تُعتمد بفرق أو بعملتين. متصفح حقيقي وعميل وهمي وبيانات وهمية؛ لا شبكة.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";

const PANEL = readFileSync(new URL("../src/fiscal-link-panel.js", import.meta.url), "utf8");
const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
}
await test("الوحدة محمّلة في index.html بمعامل النسخة وفي غلاف التطبيق", () => {
  assert.match(readFileSync("index.html", "utf8"), /src="src\/fiscal-link-panel\.js\?v=tobacco-\d+"/);
  assert.ok(readFileSync("public/service-worker.js", "utf8").includes('"src/fiscal-link-panel.js"'));
});

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/panel.js")) { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" }); return res.end(PANEL); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end('<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"></head><body><script src="/panel.js"></script></body></html>');
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

const card = (year, entity, seq, name, o = {}) => ({ year, entity, seq, code: `${year === 2026 ? "100" : "1-"}${seq}`, name, grp: null, unit: null, unit2: null, factor: null, currency: null, balance: null, ...o });
const item = (y, s, n, factor = 50, unit = "كروز") => card(y, "item", s, n, { unit, unit2: factor ? "كرتونة" : null, factor });
const box = (y, s, n, currency, balance) => card(y, "cashbox", s, n, { currency, balance });
const DATA = () => ({
  from_year: 2026, to_year: 2027, syp_divisor: 100,
  cards: [
    item(2026, "1", "مادة تجريبية أحمر"), item(2027, "11", "مادة تجريبية احمر جديد"), item(2026, "2", "مادة تجريبية أزرق"), item(2027, "12", "ماده تجريبية ازرق"),
    item(2026, "3", "مادة تجريبية فضي"), item(2027, "13", "مادة تجريبية فضي", 25), item(2026, "4", "مادة <img src=x onerror=window.__xss=1>", null), item(2027, "14", "مادة تجريبية بيضاء"),
    item(2026, "5", "مكرر"), item(2026, "6", "مكرر"), item(2027, "15", "مكرر"), item(2026, "7", "مادة علب"), item(2027, "17", "مادة علب", 50, "علبة"),
    box(2026, "1", "صندوق تجريبي أ", "USD", 1000), box(2026, "2", "صندوق تجريبي ب", "USD", 500), box(2027, "9", "صندوق تجريبي موحّد", "USD", 1500),
    box(2026, "3", "صندوق تجريبي سوري", "SYP", 200000), box(2027, "8", "صندوق تجريبي سوري", "SYP", 1950),
    card(2026, "party", "1", "زبون تجريبي"), card(2027, "party", "21", "زبون تجريبي"),
  ],
  links: [{ id: "L1", entity: "item", relation: "one_to_one", from_year: 2026, to_year: 2027, from_cards: [item(2026, "1", "مادة تجريبية أحمر")], to_cards: [item(2027, "11", "مادة تجريبية احمر جديد")], approved_at: "2027-01-02T08:00:00Z" }],
  log: [{ id: 1, at: "2027-01-02T08:00:00Z", action: "approve", link: { entity: "item", relation: "one_to_one", from_cards: [{ name: "مادة تجريبية أحمر" }], to_cards: [{ name: "مادة تجريبية احمر جديد" }] } }],
});
async function open(fake, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport, deviceScaleFactor: process.env.SHOT ? 2 : 1 });
  await context.addInitScript((f) => {
    window.__rpc = [];
    const session = f.role ? { user: { id: "u1", app_metadata: { role: f.role } } } : null;
    window.ozkSupabaseClient = {
      auth: { getSession: async () => ({ data: { session } }), onAuthStateChange: (cb) => { window.__signOut = () => cb("SIGNED_OUT", null); } },
      rpc: async (name, args) => { window.__rpc.push([name, args]); if (name === "fiscal_match_read") return f.matches ? { data: f.matches, error: null } : { data: null, error: { code: "PGRST202" } }; return name === "fiscal_links_read" ? (f.data ? { data: f.data, error: null } : { data: null, error: { code: "PGRST202" } }) : { data: "id", error: f.error ? { message: f.error } : null }; },
    };
  }, fake);
  const page = await context.newPage();
  await page.goto(ORIGIN);
  await page.waitForTimeout(150);
  return { page, writes: () => page.evaluate(() => window.__rpc.filter((x) => !/_read$/.test(x[0]))), close: () => context.close() };
}
const CHIP = "[data-ozk-fiscal-link]", row = (page, text) => page.locator(".fl tbody tr", { hasText: text }).first();
const openPanel = async (fake, vp) => { const o = await open(fake, vp); await o.page.click(CHIP); return o; };

await test("غير المالك أو بلا جلسة أو بلا هجرة أو بلا بطاقات 2027: لا زر", async () => {
  const none = { ...DATA(), cards: DATA().cards.filter((c) => c.year === 2026) };
  for (const f of [{ role: "employee", data: DATA() }, { role: null, data: DATA() }, { role: "owner", data: null }, { role: "owner", data: none }]) {
    const o = await open(f);
    assert.equal(await o.page.locator(CHIP).count(), 0);
    if (f.role !== "owner") assert.equal(await o.page.evaluate(() => window.__rpc.length), 0);
    await o.close();
  }
});

await test("المواد: الاقتراح لا يُحفظ بفتح الصفحة، ويُعتمد بالمعرّفات؛ والمكرر والوحدة المختلفة بلا اعتماد سريع", async () => {
  const o = await openPanel({ role: "owner", data: DATA() });
  if (process.env.SHOT) await o.page.screenshot({ path: `${process.env.SHOT}-items.png` });
  assert.deepEqual(await o.writes(), []);
  assert.match(await row(o.page, "أحمر").innerText(), /معتمد/);
  assert.match(await row(o.page, "مكرر").innerText(), /بلا مقابل/);
  assert.equal(await row(o.page, "مادة علب").locator("[data-act=approve]").count(), 0);
  assert.equal(await o.page.evaluate(() => window.__xss), undefined);
  await row(o.page, "أزرق").locator("[data-act=approve]").click();
  await o.page.waitForTimeout(80);
  assert.deepEqual(await o.writes(), [["fiscal_link_approve", { p_entity: "item", p_from_year: 2026, p_to_year: 2027, p_from: ["2"], p_to: ["12"], p_factor_ok: false }]]);
  await o.close();
});

await test("العامل المختلف وفك الربط: ضغطة ثانية للتأكيد", async () => {
  const o = await openPanel({ role: "owner", data: DATA() });
  const f = row(o.page, "فضي").locator("[data-act=factor]");
  await f.click();
  assert.deepEqual(await o.writes(), []);
  assert.match(await o.page.locator("[data-msg]").innerText(), /كان 50 وصار 25/);
  await f.click(); await o.page.waitForTimeout(80);
  assert.equal((await o.writes())[0][1].p_factor_ok, true);
  const u = row(o.page, "أحمر").locator("[data-act=unlink]");
  await u.click();
  assert.equal((await o.writes()).length, 1);
  await u.click(); await o.page.waitForTimeout(80);
  assert.deepEqual((await o.writes())[1], ["fiscal_link_remove", { p_id: "L1" }]);
  await o.close();
});

await test("الصناديق: دمج يدوي متطابق يُعتمد، وفرق الليرة بعد حذف الصفرين والعملتان المختلفتان لا يُرسلان", async () => {
  const o = await openPanel({ role: "owner", data: DATA() });
  await o.page.click("[data-tab=cashbox]");
  if (process.env.SHOT) await o.page.screenshot({ path: `${process.env.SHOT}-boxes.png` });
  assert.match(await row(o.page, "سوري").innerText(), /200,000 قديمة = 2,000 جديدة[\s\S]*1,950[\s\S]*-50/);
  assert.equal(await row(o.page, "سوري").locator("[data-act=approve]").count(), 0);
  const pick = (n, v) => o.page.check(`input[name=${n}][value="${v}"]`), submit = async () => { await o.page.click("[data-picker] button"); await o.page.waitForTimeout(80); };
  await pick("from", "1"); await pick("to", "8"); await submit();
  assert.match(await o.page.locator("[data-msg]").innerText(), /عملة/);
  await o.page.uncheck('input[name=to][value="8"]'); await pick("to", "9"); await submit();
  assert.match(await o.page.locator("[data-msg]").innerText(), /لا يطابق/);
  assert.deepEqual(await o.writes(), []);
  await pick("from", "2"); await submit();
  assert.deepEqual((await o.writes())[0][1].p_from, ["1", "2"]);
  await o.close();
});

await test("صندوق قديم باقيه نصف سنت يُعتمد بصندوق افتتاحيه صفر، وما فوقه لا", async () => {
  const d = DATA();
  d.cards.push(box(2026, "30", "صندوق نصف سنت", "USD", -0.005), box(2026, "31", "صندوق أكبر", "USD", -0.006), box(2027, "32", "صندوق صفر", "USD", 0));
  const o = await openPanel({ role: "owner", data: d });
  await o.page.click("[data-tab=cashbox]");
  const submit = async () => { await o.page.click("[data-picker] button"); await o.page.waitForTimeout(80); };
  await o.page.check('input[name=from][value="31"]'); await o.page.check('input[name=to][value="32"]'); await submit();
  assert.deepEqual(await o.writes(), []);
  await o.page.uncheck('input[name=from][value="31"]'); await o.page.check('input[name=from][value="30"]'); await submit();
  assert.deepEqual((await o.writes())[0][1].p_from, ["30"]);
  await o.close();
});

await test("مقترح صندوق افتتاحيه لم يُدخل ينتظر ولا يُعتمد، وافتتاحي مختلف يبقى تعارضاً", async () => {
  const d = DATA();
  d.cards.push(box(2026, "20", "صندوق قديم م", "USD", 70), box(2027, "21", "صندوق جديد م", "USD", 0));
  const p = (from, to, a, b) => ({ entity: "cashbox", from_seq: from, to_seq: to, from_name: a, to_name: b, class: "review", confidence: 85, reason: "الوظيفة والعملة نفسهما" });
  const o = await openPanel({ role: "owner", data: d, matches: [p("20", "21", "صندوق قديم م", "صندوق جديد م"), p("3", "8", "صندوق تجريبي سوري", "صندوق تجريبي سوري")] });
  await o.page.click("[data-tab=cashbox]");
  const waiting = row(o.page, "صندوق قديم م");
  assert.match(await waiting.innerText(), /ينتظر الافتتاحي[\s\S]*ثقة 85%/);
  assert.equal(await waiting.getAttribute("data-cat"), "review");
  assert.equal(await waiting.locator("[data-act=approve], [data-act=factor]").count(), 0);
  assert.equal(await row(o.page, "سوري").getAttribute("data-cat"), "conflict");
  await o.page.check('input[name=from][value="20"]'); await o.page.check('input[name=to][value="21"]'); await o.page.click("[data-picker] button"); await o.page.waitForTimeout(80);
  assert.match(await o.page.locator("[data-msg]").innerText(), /لم يُدخل بعد/);
  assert.deepEqual(await o.writes(), []);
  await o.close();
});

await test("رفض الخادم يظهر بنص مفهوم، والخروج يغلق كل شيء، والسجل يُعرض", async () => {
  const o = await openPanel({ role: "owner", data: DATA(), error: "already_linked" });
  await row(o.page, "أزرق").locator("[data-act=approve]").click();
  await o.page.waitForTimeout(80);
  assert.match(await o.page.locator("[data-msg]").innerText(), /مرتبطة من قبل/);
  await o.page.click("[data-tab=log]");
  assert.match(await o.page.locator("[data-body]").innerText(), /اعتماد[\s\S]*أحمر/);
  await o.page.evaluate(() => window.__signOut());
  assert.equal(await o.page.locator(`.fl, ${CHIP}`).count(), 0);
  await o.close();
});

await test("بطاقة تغيّر عاملها بعد الاعتماد تظهر تنبيهاً؛ والهاتف 390 بلا تمرير أفقي", async () => {
  const d = DATA(); d.cards.find((c) => c.seq === "11").factor = 25;
  const o = await openPanel({ role: "owner", data: d }, { width: 390, height: 800 });
  assert.match(await row(o.page, "أحمر").innerText(), /تغيّرت البطاقة/);
  if (process.env.SHOT) await o.page.screenshot({ path: `${process.env.SHOT}-phone.png` });
  assert.ok(await o.page.evaluate(() => { const p = document.querySelector(".fl"); return p.scrollWidth <= p.clientWidth; }));
  await o.close();
});

await test("الزبائن والحسابات: عملة مختلفة بضغطتين، وزبون يخالف عملة مجموعته تنبيه، والبحث بالمعرّف، والتعديل يفك ثم يفتح الاختيار", async () => {
  const c = (year, entity, seq, name, currency, grp = "زبائن") => ({ year, entity, seq, code: `R${seq}`, name, currency, grp });
  const d = { ...DATA(), cards: [
    c(2026, "party", "1", "سامي", "SYP"), c(2027, "party", "61", "سامي", "USD", "زبائن سوري"), c(2026, "party", "2", "ليلى", "SYP"), c(2027, "party", "62", "ليلى", "SYP", "زبائن سوري"),
    c(2027, "party", "63", "جديد أ", "SYP", "زبائن سوري"), c(2027, "party", "64", "جديد ب", "SYP", "زبائن سوري"), c(2026, "account", "300", "مصروف نقل", "USD", "مصاريف"), c(2027, "account", "301", "مصروف نقل", "USD", "مصاريف"),
  ], links: [] };
  d.links = [{ id: "P2", entity: "party", relation: "one_to_one", from_cards: [d.cards[2]], to_cards: [d.cards[3]], approved_at: "2026-12-30T10:00:00Z" }];
  const o = await openPanel({ role: "owner", data: d });
  await o.page.click("[data-tab=party]");
  assert.match(await o.page.locator(".fl-cards").innerText(), /اكتمال الربط\s*33%/);
  assert.match(await row(o.page, "سامي").innerText(), /ليرة ← دولار[\s\S]*العملة مختلفة[\s\S]*تخالف مجموعتها «زبائن سوري»/);
  assert.equal(await row(o.page, "سامي").locator("[data-act=approve]").count(), 0);
  await o.page.fill("[data-filter]", "63");
  assert.equal(await o.page.locator(".fl tbody tr:visible").count(), 1);
  await o.page.fill("[data-filter]", "");
  const f = row(o.page, "سامي").locator("[data-act=factor]");
  await f.click();
  assert.deepEqual(await o.writes(), []);
  await f.click(); await o.page.waitForTimeout(80);
  assert.equal((await o.writes())[0][1].p_factor_ok, true);
  const e = row(o.page, "ليلى").locator("[data-act=edit]");
  await e.click();
  assert.equal((await o.writes()).length, 1);
  await e.click(); await o.page.waitForTimeout(80);
  assert.deepEqual((await o.writes())[1], ["fiscal_link_remove", { p_id: "P2" }]);
  await o.page.click("[data-tab=account]");
  await row(o.page, "مصروف نقل").locator("[data-act=approve]").click(); await o.page.waitForTimeout(80);
  assert.equal((await o.writes())[2][1].p_entity, "account");
  await o.close();
});

await test("المطابقة الذكية: فئات، واعتماد جماعي لعالية الثقة وحدها بتأكيد، والتعارض والمراجعة وتغيّر الاسم خارج الدفعة", async () => {
  const d = DATA();
  const m = (from, to, cls, confidence, reason, names) => { const n = (y, s) => (s ? d.cards.find((c) => c.year === y && c.entity === "item" && c.seq === s).name : null); return { entity: "item", from_seq: from, to_seq: to, from_name: n(2026, from), to_name: n(2027, to), class: cls, confidence, reason, ...names }; };
  const stopped = item(2026, "30", "مادة أوقفها المالك");
  d.links = [{ id: "R1", entity: "item", relation: "retired", from_cards: [stopped], to_cards: [], approved_at: "2026-12-31T09:00:00Z" }];
  d.cards.push(stopped, item(2026, "8", "سيغار تجريبي", 20, "علبة"), item(2027, "18", "سيغار تجريبي", 20), item(2026, "9", "قديم وحيد"), item(2026, "10", "اسم سابق"), item(2027, "20", "اسم معدّل"));
  const matches = [m("1", "11", "high", 95, "أُضيف وصف"), m("2", "12", "high", 98, "إملاء"), m("3", "13", "high", 99, "الاسم نفسه"), m("7", "17", "high", 99, "الاسم نفسه"), m("8", "18", "high", 99, "الاسم نفسه", { from_name: "سيغار تجريبي", to_name: "سيغار تجريبي" }), m("4", "14", "review", 60, "لون غير مؤكد"),
    m("5", "15", "conflict", 50, "بطاقتان بالاسم نفسه"), { entity: "item", from_seq: "9", to_seq: null, from_name: "قديم وحيد", to_name: null, class: "old_only", confidence: null, reason: "رصيدها الدفتري 40" }, { entity: "item", from_seq: "10", to_seq: "20", from_name: "اسم سابق", to_name: "اسم قبل التعديل", class: "high", confidence: 97, reason: "س" }];
  const o = await openPanel({ role: "owner", data: d, matches }, { width: 1280, height: 1400 });
  if (process.env.SHOT) await o.page.screenshot({ path: `${process.env.SHOT}-smart.png` });
  const cats = (await o.page.locator("[data-catbtn]").allInnerTexts()).join("|");
  assert.match(cats, /عالية الثقة 2\|تحتاج مراجعة 1\|تعارض أو تكرار 5\|2026 بلا مقابل 2\|2027 بلا مقابل 0\|معتمدة 0\|موقوفة نهائياً 1/);
  assert.match(await row(o.page, "مادة أوقفها المالك").innerText(), /موقوفة نهائياً[\s\S]*لا تحتاج بطاقة جديدة/);
  assert.match(await row(o.page, "أزرق").innerText(), /ثقة 98%/);
  assert.match(await row(o.page, "قديم وحيد").innerText(), /رصيدها الدفتري 40/);
  assert.match(await row(o.page, "اسم معدّل").innerText(), /تغيّر اسم البطاقة بعد التحليل/);
  assert.equal(await o.page.locator("[data-high]").count(), 2);
  await o.page.click('[data-catbtn="conflict"]');
  assert.equal(await o.page.locator(".fl tbody tr:visible").count(), 5);
  assert.equal(await row(o.page, "بطاقتان بالاسم نفسه").locator("[data-act=approve], [data-act=factor]").count(), 0);
  await row(o.page, "سيغار").locator("[data-act=factor]").click();
  assert.match(await o.page.locator("[data-msg]").innerText(), /كانت علبة وصارت كروز/);
  assert.equal(await row(o.page, "مادة علب").locator("[data-act=factor]").count(), 1);
  await o.page.click('[data-catbtn="high"]');
  await row(o.page, "أحمر").locator("[data-high]").uncheck();
  assert.equal(await o.page.locator("[data-bulkn]").innerText(), "1");
  await o.page.click("[data-bulk]");
  assert.deepEqual(await o.writes(), []);
  await o.page.click("[data-bulk]"); await o.page.waitForTimeout(80);
  assert.deepEqual(await o.writes(), [["fiscal_links_approve_high", { p_entity: "item", p_from_year: 2026, p_to_year: 2027, p_pairs: [{ from: "2", to: "12" }], p_expected: 1 }]]);
  await o.close();
});

await browser.close(); server.close();
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ صفحة ربط السنتين: كل الفحوص نجحت");
