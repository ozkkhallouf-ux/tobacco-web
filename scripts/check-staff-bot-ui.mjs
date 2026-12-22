// حارس إعدادات بوت الموظفين (src/staff-bot-panel.js): للمالك وحده، تختفي بلا هجرة أو جلسة، تحفظ المفاتيح الخمسة عبر دالة
// المالك، تهرّب الأسماء، وتطلب تأكيداً ثانياً قبل إعادة مستند غير مؤكد الوصول. متصفح حقيقي وعميل وهمي؛ لا شبكة.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";

const PANEL = readFileSync(new URL("../src/staff-bot-panel.js", import.meta.url), "utf8");
const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
}

await test("الوحدة محمّلة في index.html بمعامل النسخة وفي غلاف التطبيق", () => {
  assert.match(readFileSync("index.html", "utf8"), /src="src\/staff-bot-panel\.js\?v=tobacco-\d+"/);
  assert.ok(readFileSync("public/service-worker.js", "utf8").includes('"src/staff-bot-panel.js"'));
});

const edgeCalls = [];
let edgeReply = [200, {}];
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/panel.js")) { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" }); return res.end(PANEL); }
  if (req.url.startsWith("/functions/")) { edgeCalls.push([req.url, req.headers.authorization]); res.writeHead(edgeReply[0], { "Content-Type": "application/json" }); return res.end(JSON.stringify(edgeReply[1])); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end("<!doctype html><html dir=\"rtl\" lang=\"ar\"><head><meta charset=\"utf-8\"><link rel=\"icon\" href=\"data:,\"></head><body><script src=\"/panel.js\"></script></body></html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

const now = () => new Date().toISOString();
const STATUS = () => ({
  settings: { enabled: true, receipts_enabled: true, payments_enabled: true, invoices_enabled: false, returns_enabled: false },
  worker: { last_seen_at: now(), pending: [{ doc_type: "receipt", doc_no: "R.V 12", action: "send", attempts: 1, error: "rate_limited" }], pending_count: 1, held: null },
  last_sent: { doc_type: "receipt", doc_no: "R.V 11", customer_name: "<img src=x onerror=window.__xss=1>", amount: 1500000, currency: "SYP", sent_at: now() }, sent_today: 3,
  failed: [{ id: "d-unknown", doc_type: "payment_voucher", doc_no: "P.V 6", customer_name: "محل تجريبي", amount: 40, currency: "USD", state: "unknown", claimed_at: now(), last_error: "sendDocument_network" }],
});
async function open(fake) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 800 } });
  await context.addInitScript(({ f, origin }) => {
    window.appConfig = { supabase: { url: origin, publishableKey: "pk" } };
    window.__rpc = [];
    const session = f.role ? { access_token: "jwt", user: { id: "u1", app_metadata: { role: f.role } } } : null;
    window.ozkSupabaseClient = {
      auth: { getSession: async () => ({ data: { session } }), onAuthStateChange: (cb) => { window.__signOut = () => cb("SIGNED_OUT", null); } },
      rpc: async (name, args) => { window.__rpc.push([name, args]); return name === "staff_bot_status" ? (f.status ? { data: f.status, error: null } : { data: null, error: { code: "PGRST202" } }) : { data: true, error: f.saveError ? { message: "x" } : null }; },
    };
  }, { f: fake, origin: ORIGIN });
  const page = await context.newPage();
  await page.goto(ORIGIN);
  await page.waitForTimeout(150);
  return { page, close: () => context.close() };
}
const CHIP = "[data-ozk-staff-bot]", BOX = "[data-ozk-staff-bot-panel]";

await test("غير المالك أو بلا جلسة أو بلا هجرة 63: لا شارة، وغير المالك لا يطلب شيئاً", async () => {
  for (const fake of [{ role: "employee", status: STATUS() }, { role: null, status: STATUS() }, { role: "owner", status: null }]) {
    const { page, close } = await open(fake);
    assert.equal(await page.locator(CHIP).count(), 0);
    if (fake.role !== "owner") assert.equal((await page.evaluate(() => window.__rpc)).length, 0);
    await close();
  }
});
await test("المالك: الحالة والمعلّقة والفاشلة، والأسماء مهرّبة، ضمن عرض الهاتف؛ والخروج يمسحها", async () => {
  const { page, close } = await open({ role: "owner", status: STATUS() });
  await page.click(CHIP);
  const text = await page.innerText(BOX);
  for (const x of ["آخر إرسال: سند قبض R.V 11", "1,500,000", "ل.س", "معلّقة: 1", "R.V 12", "تيليغرام طلب التمهّل", "P.V 6", "غير مؤكد الوصول"]) assert.ok(text.includes(x), x);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  const box = await page.locator(BOX).boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0, JSON.stringify(box));
  if (process.env.STAFF_BOT_SHOT) await page.screenshot({ path: process.env.STAFF_BOT_SHOT });
  await page.evaluate(() => window.__signOut());
  assert.equal(await page.locator(`${CHIP}, ${BOX}`).count(), 0);
  await close();
});
await test("الحفظ يرسل المفاتيح الخمسة كما هي على الشاشة", async () => {
  const { page, close } = await open({ role: "owner", status: STATUS() });
  await page.click(CHIP);
  await page.uncheck("[name=payments_enabled]");
  await page.check("[name=returns_enabled]");
  await page.click("[data-switches] button");
  await page.waitForFunction(() => /حُفظ/.test(document.querySelector("[data-msg]").textContent));
  assert.deepEqual((await page.evaluate(() => window.__rpc)).find((x) => x[0] === "staff_bot_set")[1], { p_enabled: true, p_receipts: true, p_payments: false, p_invoices: false, p_returns: true });
  await close();
});
await test("إعادة غير المؤكد: ضغطة أولى تنبّه فقط، والثانية تطلب", async () => {
  const { page, close } = await open({ role: "owner", status: STATUS() });
  await page.click(CHIP);
  const retries = () => page.evaluate(() => window.__rpc.filter((x) => x[0] === "staff_bot_retry"));
  await page.click("[data-retry]");
  assert.equal((await retries()).length, 0);
  await page.click("[data-retry]");
  await page.waitForTimeout(50);
  assert.deepEqual(await retries(), [["staff_bot_retry", { p_id: "d-unknown" }]]);
  await close();
});
await test("الاختباران يستعملان جلسة المالك، ويشرحان ما ينقص", async () => {
  const { page, close } = await open({ role: "owner", status: STATUS() });
  await page.click(CHIP);
  const press = async (route, reply, expect) => {
    edgeReply = reply;
    await page.click(`[data-test=${route}]`);
    await page.waitForFunction((e) => document.querySelector("[data-msg]").textContent.includes(e), expect, { timeout: 3000 });
  };
  await press("test-connection", [200, { ok: true, status: "needs_chat", bot: "@b", chats: [{ id: "987654321", kind: "private", title: "محاسب @acc" }] }], "987654321");
  await press("test-connection", [200, { ok: true, status: "ok", bot: "@b", kind: "private", chat: "محاسب @acc", can_delete: true }], "محادثة «محاسب @acc»");
  await press("test-connection", [200, { ok: true, status: "ok", bot: "@b", kind: "group", chat: "موظفون", private_group: true, can_delete: false }], "مشرفاً");
  await press("test-connection", [503, { ok: false, error: "staff_token_missing" }], "توكن البوت غير مضبوط");
  await press("test-send", [200, { ok: true, status: "ok" }], "وصلت الرسالة");
  await press("test-send", [404, {}], "غير منشورة");
  assert.deepEqual(edgeCalls[0], ["/functions/v1/staff-voucher-notify/test-connection", "Bearer jwt"]);
  await close();
});

await browser.close();
server.close();
console.log("check-staff-bot-ui:");
console.log(results.join("\n"));
if (failed) { console.error(`check-staff-bot-ui: فشل ${failed}`); process.exit(1); }
console.log("check-staff-bot-ui: OK");
