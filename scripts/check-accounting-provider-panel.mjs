// ============================================================================
// حارس لوحة «مزوّد المحاسبة» (src/accounting-provider-panel.js):
//   * لا تظهر ولا تطلب شيئاً ما دام panelUi غير مفعَّل (الإنتاج اليوم).
//   * خطأ قراءة (غير المالك أو الهجرة 32 غير مطبّقة) ⇒ لا شارة.
//   * الحداثة من آخر حركة حقيقية لا من وقت المزامنة؛ لا تحويل بين المزوّدين.
//   * طلب التبديل يستدعي RPC الطلب وحده، ولا يبدّل شيئاً بنفسه؛ النصوص مُهرَّبة.
//   * الخروج يزيل الشارة واللوحة فوراً.
// متصفح حقيقي وعميل Supabase وهمي بالذاكرة؛ لا شبكة ولا بيانات حقيقية.
// ============================================================================
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";

const PANEL = readFileSync(new URL("../src/accounting-provider-panel.js", import.meta.url), "utf8");
const INDEX = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const CONFIG = readFileSync(new URL("../src/config.js", import.meta.url), "utf8");
const SW = readFileSync(new URL("../public/service-worker.js", import.meta.url), "utf8");
// الحزمة ESM، فالملف (IIFE عادي) يُقيَّم في سياق معزول بـmodule.exports.
const sandbox = { module: { exports: {} } };
vm.runInNewContext(PANEL, sandbox, { filename: "accounting-provider-panel.js" });
const api = sandbox.module.exports;

const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

const NOW = Date.parse("2026-12-01T12:00:00Z");
const ALL_AMEEN = api.DOMAINS.map(([domain]) => ({ domain, primary_provider: "ameen", shadow_provider: null, cutover_at: null }));

// ── فحوص ثابتة ونموذج العرض ─────────────────────────────────────────────────
await test("مطفأة في الإنتاج، محمّلة بمعامل النسخة، ومخبّأة في الـService Worker", () => {
  assert.match(CONFIG, /accountingProvider:\s*\{\s*panelUi:\s*false\s*\}/);
  assert.match(INDEX, /src="src\/accounting-provider-panel\.js\?v=tobacco-\d+"/);
  assert.ok(SW.includes('"src/accounting-provider-panel.js"'));
});
await test("لا تكتب إلا طلب التبديل، ولا تذكر إعدادات الأمين الداخلية", () => {
  const rpcs = [...PANEL.matchAll(/\.rpc\("([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rpcs, ["accounting_provider_request_switch"]);
  assert.doesNotMatch(PANEL, /\.(insert|update|upsert|delete)\(/);
  assert.doesNotMatch(PANEL, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
});
await test("نموذج العرض: 13 مجالاً على الأمين، وحداثة من آخر حركة لا من المزامنة", () => {
  const status = [
    { domain: "stock", provider: "ameen", last_sync_at: "2026-12-01T11:59:00Z", last_source_txn_at: "2026-11-28T10:00:00Z" },
    { domain: "invoices", provider: "ameen", last_sync_at: "2026-12-01T11:59:00Z", last_source_txn_at: "2026-12-01T11:50:00Z" },
    { domain: "archive", provider: "ameen", last_sync_at: "2026-12-01T10:00:00Z", last_source_txn_at: "2026-12-01T09:59:00Z" },
  ];
  const v = api.buildView(ALL_AMEEN, status, [], NOW);
  assert.equal(v.rows.length, 13);
  assert.equal(v.counts.ameen, 13);
  const by = Object.fromEntries(v.rows.map((r) => [r.key, r.freshness]));
  assert.equal(by.invoices, "fresh");
  assert.equal(by.stock, "warn", "مزامنة حديثة لمصدر بلا حركة منذ أيام ليست «حديث»");
  assert.equal(by.archive, "stale");
  assert.equal(by.telegram, "unknown");
  assert.equal(v.stale, 1);
  assert.equal(api.buildView([], [], [], NOW), null);
});
await test("مزوّد متأخر لا يُستبدل بالآخر: المصدر المعروض يبقى المصدر المضبوط", () => {
  const modes = ALL_AMEEN.map((m) => (m.domain === "stock" ? { ...m, primary_provider: "edari", shadow_provider: "ameen" } : m));
  const status = [
    { domain: "stock", provider: "edari", last_sync_at: "2026-12-01T09:00:00Z", last_source_txn_at: "2026-12-01T08:00:00Z" },
    { domain: "stock", provider: "ameen", last_sync_at: "2026-12-01T11:59:00Z", last_source_txn_at: "2026-12-01T11:59:00Z", diff_count: 4 },
  ];
  const row = api.buildView(modes, status, [], NOW).rows.find((r) => r.key === "stock");
  assert.equal(row.primary, "edari");
  assert.equal(row.freshness, "stale");
  assert.equal(row.diffCount, 4);
});
await test("كل النصوص مُهرَّبة في اللوحة", () => {
  const v = api.buildView(ALL_AMEEN, [{ domain: "stock", provider: "ameen", last_error: "<img src=x onerror=alert(1)>", last_sync_at: "2026-12-01T11:59:00Z" }], [], NOW);
  const html = api.panelHtml(v);
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x"));
});

await test("قواعد حداثة اللوحة مطابقة لـfreshness.js في مكتبة المزوّد", () => {
  const { evaluate } = createRequire(import.meta.url)("../accounting-provider/lib/freshness.js");
  const at = (min) => (min === null ? null : new Date(NOW - min * 60000).toISOString());
  const cases = [];
  for (const sync of [null, 1, 14, 16, 600]) for (const src of [null, 5, 1439, 1441]) for (const err of [null, 0.5, 20]) for (const frozen of [null, "2026-11-30T00:00:00Z"]) cases.push({ sync, src, err, frozen });
  for (const c of cases) {
    const row = { last_sync_at: at(c.sync), last_source_txn_at: at(c.src), last_error_at: at(c.err), frozen_since: c.frozen };
    const lib = evaluate({ lastSyncAt: row.last_sync_at, lastSourceTxnAt: row.last_source_txn_at, lastErrorAt: row.last_error_at, frozenSince: row.frozen_since }, new Date(NOW).toISOString()).level;
    assert.equal(api.freshness(row, NOW), lib, JSON.stringify(c));
  }
  assert.equal(api.freshness(null, NOW), "unknown");
});

// ── متصفح حقيقي ─────────────────────────────────────────────────────────────
const fixture = (cfg) => `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<script>window.appConfig = ${cfg === undefined ? "{}" : JSON.stringify({ accountingProvider: cfg })};</script></head>
<body><script src="/src/accounting-provider-panel.js"></script></body></html>`;
let currentFixture = fixture(undefined);
const server = http.createServer((req, res) => {
  if (String(req.url).startsWith("/src/accounting-provider-panel.js")) {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    return res.end(PANEL);
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end(currentFixture);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

function installFakeClient(fake) {
  window.__calls = [];
  const builder = (table) => {
    const chain = {
      select() { return chain; }, order() { return chain; }, eq() { return chain; },
      async limit() {
        window.__calls.push({ kind: "from", table });
        if (fake.error) return { data: null, error: { message: "relation does not exist" } };
        return { data: fake[table] || [], error: null };
      },
    };
    return chain;
  };
  window.__authListeners = [];
  window.__signOut = () => { fake.noSession = true; window.__authListeners.forEach((cb) => cb("SIGNED_OUT", null)); };
  window.ozkSupabaseClient = {
    auth: {
      getSession: async () => ({ data: { session: fake.noSession ? null : { user: { id: "owner-1" } } } }),
      onAuthStateChange: (cb) => { window.__authListeners.push(cb); return { data: { subscription: { unsubscribe() {} } } }; },
    },
    from: builder,
    rpc: async (name, args) => { window.__calls.push({ kind: "rpc", name, args }); return { data: 1, error: null }; },
  };
}

async function load(cfg, fake = {}, act = null) {
  currentFixture = fixture(cfg);
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  await context.addInitScript(installFakeClient, fake);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e && e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.ozkAccountingProviderPanel), null, { timeout: 15000 });
  await page.waitForTimeout(500);
  if (act) await act(page);
  const facts = await page.evaluate(() => ({
    chip: (document.querySelector("[data-ozk-accounting-provider]") || {}).textContent || null,
    panel: Boolean(document.querySelector("[data-ozk-accounting-provider-panel]")),
    calls: window.__calls.slice(),
    hScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  }));
  await context.close();
  return { ...facts, errors };
}

try {
  const owner = { accounting_provider_modes: ALL_AMEEN, accounting_provider_status: [], accounting_provider_switch_requests: [] };
  await test("المتصفح: بلا تفعيل ⇒ لا شارة ولا أي قراءة", async () => {
    const r = await load(undefined, owner);
    assert.equal(r.chip, null);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(r.errors, []);
  });
  await test("المتصفح: مفعّلة لكن الهجرة غير مطبّقة أو غير المالك ⇒ لا شارة", async () => {
    const r = await load({ panelUi: true }, { error: true });
    assert.equal(r.chip, null);
    assert.deepEqual(r.errors, []);
  });
  await test("المتصفح: المالك يرى الشارة واللوحة على عرض الهاتف بلا تمرير أفقي", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => { await page.click("[data-ozk-accounting-provider]"); });
    assert.match(r.chip, /مزوّد المحاسبة: الأمين 13/);
    assert.equal(r.panel, true);
    assert.equal(r.hScroll, false);
    assert.deepEqual(r.errors, []);
  });
  await test("المتصفح: طلب التبديل يستدعي RPC الطلب وحده بالقيم المختارة", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.selectOption("[data-switch] select[name=domain]", "stock");
      await page.selectOption("[data-switch] select[name=to]", "ameen");
      await page.selectOption("[data-switch] select[name=shadow]", "edari");
      await page.fill("[data-switch] input[name=note]", "تجربة ظل");
      await page.click("[data-switch] button");
      await page.waitForTimeout(300);
    });
    const rpcs = r.calls.filter((c) => c.kind === "rpc");
    assert.equal(rpcs.length, 1);
    assert.equal(rpcs[0].name, "accounting_provider_request_switch");
    assert.deepEqual(rpcs[0].args, { p_domain: "stock", p_to_primary: "ameen", p_to_shadow: "edari", p_cutover_at: null, p_note: "تجربة ظل" });
  });
  await test("المتصفح: الإداري بلا موعد قطع أو بموعد ماضٍ ⇒ رفض محلي بلا نداء", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.selectOption("[data-switch] select[name=to]", "edari");
      await page.click("[data-switch] button");
      await page.waitForTimeout(200);
      await page.fill("[data-switch] input[name=cutover]", "2020-01-01T10:00");
      await page.click("[data-switch] button");
      await page.waitForTimeout(200);
    });
    assert.equal(r.calls.filter((c) => c.kind === "rpc").length, 0);
  });
  await test("المتصفح: الإداري بموعد قطع مستقبلي ⇒ يُرسل p_cutover_at بتوقيت UTC", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.selectOption("[data-switch] select[name=domain]", "stock");
      await page.selectOption("[data-switch] select[name=to]", "edari");
      await page.fill("[data-switch] input[name=cutover]", "2099-01-01T10:00");
      await page.click("[data-switch] button");
      await page.waitForTimeout(300);
    });
    const rpcs = r.calls.filter((c) => c.kind === "rpc");
    assert.equal(rpcs.length, 1);
    assert.equal(rpcs[0].args.p_to_primary, "edari");
    assert.match(String(rpcs[0].args.p_cutover_at), /^2099-01-01T\d{2}:00:00\.000Z$/);
  });
  await test("المتصفح: مجال على الإداري أصلاً ⇒ تعديل الظل يُرسل بلا موعد قطع (الموعد الأصلي ثابت)", async () => {
    const onEdari = { ...owner, accounting_provider_modes: ALL_AMEEN.map((m) => (m.domain === "stock" ? { ...m, primary_provider: "edari", cutover_at: "2026-12-05T00:00:00Z" } : m)) };
    const r = await load({ panelUi: true }, onEdari, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.selectOption("[data-switch] select[name=domain]", "stock");
      await page.selectOption("[data-switch] select[name=to]", "edari");
      await page.selectOption("[data-switch] select[name=shadow]", "ameen");
      await page.fill("[data-switch] input[name=cutover]", "2099-01-01T10:00");
      await page.click("[data-switch] button");
      await page.waitForTimeout(300);
    });
    const rpcs = r.calls.filter((c) => c.kind === "rpc");
    assert.equal(rpcs.length, 1);
    assert.equal(rpcs[0].args.p_cutover_at, null);
  });
  await test("المتصفح: الظل = المصدر ⇒ رفض محلي بلا أي نداء", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.selectOption("[data-switch] select[name=to]", "ameen");
      await page.selectOption("[data-switch] select[name=shadow]", "ameen");
      await page.click("[data-switch] button");
      await page.waitForTimeout(200);
    });
    assert.equal(r.calls.filter((c) => c.kind === "rpc").length, 0);
  });
  await test("المتصفح: الخروج يزيل الشارة واللوحة فوراً", async () => {
    const r = await load({ panelUi: true }, owner, async (page) => {
      await page.click("[data-ozk-accounting-provider]");
      await page.evaluate(() => window.__signOut());
      await page.waitForTimeout(200);
    });
    assert.equal(r.chip, null);
    assert.equal(r.panel, false);
  });
} finally {
  await browser.close();
  server.close();
}

console.log("check-accounting-provider-panel:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-accounting-provider-panel: فشل ${failed}`);
  process.exit(1);
}
console.log("check-accounting-provider-panel: OK");
