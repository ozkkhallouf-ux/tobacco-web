// ============================================================================
// فحص تكاملي كامل لإخفاء/إظهار الأصناف في النشرة (Migration 70):
//   زر حقيقي في المتصفح ← src/supabase-client.js ومكتبة Supabase الأصلية ← دوال SQL
//   الحقيقية (Migration 30 ثم 70) على Postgres محلي ← مولّد النشرات الحقيقي ← صفحة الزبون.
// الوسيط المحلي يترجم طلبات PostgREST القليلة المستعملة هنا إلى psql بدور صاحب الطلب.
// بيانات اصطناعية، ولا اتصال بالإنتاج: كل طلب خارجي آخر مقطوع.
// ============================================================================
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(root, p), "utf8");
const M30 = read("supabase/migrations/20261112120000_item_bulletin_visibility.sql");
const M70 = read("supabase/proposed/70-bulletin-visibility-edari-items.sql");
const R70 = read("supabase/proposed/70-bulletin-visibility-edari-items-rollback.sql");

// --- ثوابت الهجرة -------------------------------------------------------------------
const M70_CODE = M70.replace(/--.*$/gm, "");
assert.doesNotMatch(M70_CODE, /(update|insert\s+into|delete\s+from|alter\s+table)\s+public\.approved_price_items/i, "الهجرة لا تكتب على لائحة الأسعار");
assert.doesNotMatch(M70_CODE, /create\s+policy|alter\s+policy|disable\s+row|\bgrant\b/i, "لا توسيع لأي صلاحية أو سياسة");
assert.match(M70_CODE, /if not public\.is_owner\(\) or auth\.uid\(\) is null then/);

// --- Postgres محلي فقط ----------------------------------------------------------------
if (!new Set(["", "localhost", "127.0.0.1", "::1"]).has(String(process.env.PGHOST || "").trim().toLowerCase())) {
  console.error("check-bulletin-visibility-flow: refusing non-local PGHOST");
  process.exit(1);
}
const viaTcp = Boolean(process.env.PGHOST);
const psql = (args, options = {}) => spawnSync(viaTcp ? "psql" : "sudo",
  viaTcp ? ["-X", "-q", ...args] : ["-n", "-u", "postgres", "psql", "-X", "-q", ...args], { encoding: "utf8", ...options });
const probe = psql(["-d", "postgres", "-tAc", "select 1"]);
if (probe.status !== 0) {
  if (process.env.CI === "true" || process.env.PGHOST) { console.error(probe.stderr || "psql is not available"); process.exit(1); }
  console.log("check-bulletin-visibility-flow: static contracts passed; flow skipped (no local postgres).");
  process.exit(0);
}
const DB = "ozk_bulletin_visibility_flow";
const run = (sql, { db = DB, ok = true } = {}) => {
  const r = psql(["-d", db, "-v", "ON_ERROR_STOP=1", "-At"], { input: sql });
  if (ok) assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  return r;
};
const scalar = (sql) => run(sql).stdout.trim();
run(`drop database if exists ${DB}`, { db: "postgres" });
run(`create database ${DB}`, { db: "postgres" });

// صف لكل حالة مطلوبة. MARL يطابق الحالة المبلَّغة: بطاقة إداري وصف سعر على معرّف أمين قديم.
const G = (n) => `${String(n).repeat(8)}-1111-2222-3333-444444444444`;
const ITEMS = {
  MARL:   { key: "مالبورو سيلفر بلو حره بوكسات", name: "مالبورو سيلفر بلو حرة بوكسات", live: "edari-item:130", stored: G("a").toUpperCase(), group: "مالبورو", qty: 130, usd: 1200, retail: 1225 },
  EDARI:  { key: "دفيدوف طويل غولد", name: "دفيدوف طويل غولد", live: "edari-item:448", stored: "edari-item:448", group: "دفيدوف", qty: 100, usd: 1000, retail: 1010 },
  AMEEN:  { key: "ماستر طويل ابيض", name: "ماستر طويل ابيض", live: G("b"), stored: G("b").toUpperCase(), group: "ماستر", qty: 200, usd: 340, retail: 345 },
  WAZARI: { key: "كينت وزاري", name: "كينت وزاري", live: G("c"), stored: G("c").toUpperCase(), group: "كينت", qty: 150, usd: 500, retail: 510 },
  UNPRICED: { key: "كينغ دوم جديد", name: "كينغ دوم جديد", live: "edari-item:900", stored: null, group: "كينغ دوم", qty: 100 },
  OUT:    { key: "غلواز نافد", name: "غلواز نافد", live: G("d"), stored: G("d").toUpperCase(), group: "غلواز", qty: 0, usd: 700, retail: 710 },
  OTHER:  { key: "اليغانس ازرق", name: "اليغانس ازرق", live: G("e"), stored: G("e").toUpperCase(), group: "اليغانس", qty: 90, usd: 210, retail: 215 },
};
run(`
do $$ declare r text; begin
  foreach r in array array['anon','authenticated','service_role'] loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop;
end $$;
create schema auth; create schema price_feed_private; create schema supabase_migrations;
create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);
grant usage on schema public, auth, price_feed_private to anon, authenticated;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
create function public.is_owner() returns boolean language sql stable as $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) = 'owner' $$;
create table public.approved_price_items(
  id uuid primary key default gen_random_uuid(), item_key text unique, item_guid text, item_name text, item_number text, item_code text,
  sale_price numeric, stock_qty numeric, stock_status text, unit1_name text, unit2_name text, unit2_factor numeric, unit2_price numeric,
  unit1_price numeric, source_report_id text, source_synced_at timestamptz, price_payload jsonb, notes text,
  approved_by uuid, approved_at timestamptz, updated_at timestamptz default now());
create unique index on public.approved_price_items (upper(item_guid)) where item_guid is not null;
alter table public.approved_price_items enable row level security;
grant select, insert, update on public.approved_price_items to authenticated;
create policy staff_all on public.approved_price_items to authenticated
  using (auth.jwt() -> 'app_metadata' ->> 'role' in ('owner','employee')) with check (public.is_owner());
${Object.values(ITEMS).filter((i) => i.usd).map((i) => `insert into public.approved_price_items
  (item_key, item_guid, item_name, sale_price, stock_qty, stock_status, unit1_name, unit2_name, unit2_factor, unit2_price, unit1_price, price_payload, notes)
  values ('${i.key}', '${i.stored}', '${i.name}', ${i.usd / 50}, ${i.qty}, 'active', 'كروز', 'كرتونة', 50, ${i.usd}, ${i.usd / 50}, '{"retail":{"price":${i.retail}}}', '');`).join("\n")}
`);
run(read("supabase/migrations/20260929235655_price_feeds_security_invoker.sql").match(/create or replace function price_feed_private\.available_price_rows[\s\S]*?\$fn\$;/)[0]);
run(`create view public.available_price_sync_feed with (security_invoker = on) as select * from price_feed_private.available_price_rows();
grant select on public.available_price_sync_feed to anon, authenticated;`);
run(M30);

const STOCK_SQL = "select md5(string_agg(to_jsonb(p)::text, '|' order by item_key)) from public.approved_price_items p";

// --- الوسيط المحلي بدل PostgREST/Auth --------------------------------------------------
const USERS = {
  owner: { id: "00000000-0000-0000-0000-0000000000f1", email: "owner@example.invalid", app_metadata: { role: "owner" } },
  employee: { id: "00000000-0000-0000-0000-0000000000e1", email: "employee@example.invalid", app_metadata: { role: "employee" } },
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const EXP = Math.floor(Date.now() / 1000) + 86400;
const tokenOf = (who) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: USERS[who].id, email: USERS[who].email, app_metadata: USERS[who].app_metadata, role: "authenticated", exp: EXP })}.${b64({ s: 1 })}`;
const sessionOf = (who) => ({
  access_token: tokenOf(who), refresh_token: "r", token_type: "bearer", expires_in: 86400, expires_at: EXP,
  user: { ...USERS[who], aud: "authenticated", role: "authenticated", user_metadata: {}, created_at: new Date().toISOString() },
});
const claimsOf = (authorization) => {
  try { return JSON.parse(Buffer.from(String(authorization).split(".")[1], "base64url").toString()); } catch { return null; }
};
const lit = (v) => (v == null ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const asRequester = (claims, sql) => {
  const r = psql(["-d", DB, "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-At"], { input: `begin;
select set_config('request.jwt.claims', ${lit(JSON.stringify(claims || { role: "anon" }))}, true) \\g /dev/null
set local role ${claims ? "authenticated" : "anon"};
${sql};
commit;` });
  if (r.status === 0) return { status: 200, body: r.stdout.trim() || "null" };
  const [, code, message] = /ERROR:\s+(\w{5}): (.*)/.exec(r.stderr) || [];
  return { status: code === "42501" ? 403 : 400, body: JSON.stringify({ code, message, details: null, hint: null }) };
};

const stockReport = () => [{
  id: "00000000-0000-0000-0000-00000000aaaa", report_date: new Date().toISOString().slice(0, 10), source: "ameen_sql_agent",
  created_at: new Date().toISOString(), summary: { provider: "edari", syncedAt: new Date().toISOString() },
  items: Object.values(ITEMS).map((i) => ({ key: i.key, name: i.name, itemGuid: i.live, groupName: i.group, stockQty: i.qty, status: i.qty > 0 ? "active" : "out", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50 })),
}];
const TABLES = new Set(["item_bulletin_visibility", "bulletin_hidden_items_feed", "available_price_sync_feed", "approved_price_items"]);
const rpcCalls = [];
const writes = [];
const READ_RPCS = new Set(["staff_bot_status", "list_ameen_item_snapshot", "accounting_read_sync_status", "edari_price_sync_status"].map((n) => `POST rpc/${n}`));
let rpcDelay = 0;
let fail = null; // "500" | "lost-reply"
async function visibilityRpc(claims, args, send, req) {
  rpcCalls.push(args);
  if (rpcDelay) await new Promise((done) => setTimeout(done, rpcDelay));
  if (fail === "500") return send(500, JSON.stringify({ code: "XX000", message: "internal" }));
  const out = asRequester(claims, `select public.set_item_bulletin_visibility(${lit(args.p_item_guid)}, ${args.p_hidden}, ${lit(args.p_item_key)}, ${lit(args.p_item_name)}, ${lit(args.p_reason)})`);
  if (fail === "lost-reply") return req.socket.destroy();
  return send(out.status, out.body);
}
function upsertPrices(claims, rows, send) {
  const cols = Object.keys(rows[0]);
  const out = asRequester(claims, `with s as (insert into public.approved_price_items (${cols.join(",")})
    select ${cols.join(",")} from jsonb_populate_recordset(null::public.approved_price_items, ${lit(JSON.stringify(rows))}::jsonb)
    on conflict (item_key) do update set ${cols.map((c) => `${c}=excluded.${c}`).join(",")} returning *) select json_agg(s) from s`);
  return send(out.status, out.body);
}
const api = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  const url = new URL(req.url, "http://x");
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" });
    res.end(body);
  };
  if (req.method === "OPTIONS") return send(200, "");
  const claims = claimsOf(req.headers.authorization);
  if (url.pathname === "/auth/v1/user") return send(claims ? 200 : 401, JSON.stringify(claims ? sessionOf(claims.app_metadata.role).user : {}));
  const name = url.pathname.replace("/rest/v1/", "");
  if (req.method !== "GET") writes.push(`${req.method} ${name}`);
  if (name === "rpc/set_item_bulletin_visibility") return visibilityRpc(claims, JSON.parse(text), send, req);
  if (name === "approved_price_items" && req.method === "POST") return upsertPrices(claims, [].concat(JSON.parse(text)), send);
  if (req.method === "GET" && TABLES.has(name)) {
    const out = asRequester(claims, `select coalesce(json_agg(t), '[]') from public.${name} t`);
    return send(out.status, out.body);
  }
  if (name === "inventory_reports" && /ameen_sql_agent|not\.in/.test(url.search)) return send(200, JSON.stringify(stockReport()));
  if (name === "bulletin_exchange_rate") return send(200, JSON.stringify([{ id: 1, syp_per_usd: RATE }]));
  if (req.method === "GET") return send(200, "[]");
  return send(404, JSON.stringify({ code: "PGRST202", message: "not in test" }));
});
await new Promise((done) => api.listen(0, "127.0.0.1", done));
const API = `http://127.0.0.1:${api.address().port}`;

process.env.HOST = "127.0.0.1";
process.env.PORT = "0";
const { server } = await import("./serve.mjs");
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const BASE = `http://127.0.0.1:${server.address().port}`;
const SUPABASE = "https://dyxbirfpxeocqffnfdeb.supabase.co";

await import("../src/ozk-font.js");
await import("../src/bulletin-layout.js");
await import("../src/price-list-template.js");
const { chromium } = await import("playwright");
const browser = await chromium.launch();
const results = [];
const step = async (label, fn) => { await fn(); results.push(`  PASS ${label}`); };

const wire = (context) => context.route("**", async (route) => {
  const request = route.request();
  const url = request.url();
  const { origin } = new URL(url);
  if (origin === BASE) return route.continue();
  if (origin !== SUPABASE) return route.abort();
  try {
    const response = await fetch(API + url.slice(SUPABASE.length), {
      method: request.method(), body: request.postData() || undefined,
      headers: Object.fromEntries(Object.entries(request.headers()).filter(([k]) => ["authorization", "content-type"].includes(k))),
    });
    return route.fulfill({ status: response.status, contentType: "application/json", headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" }, body: await response.text() });
  } catch { return route.abort("connectionreset"); }
});
async function openApp(who, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  await wire(context);
  await context.addInitScript((s) => localStorage.setItem("sb-dyxbirfpxeocqffnfdeb-auth-token", s), JSON.stringify(sessionOf(who)));
  const page = await context.newPage();
  page.pageErrors = [];
  page.on("pageerror", (error) => page.pageErrors.push(String(error)));
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  await showPricing(page);
  return { context, page };
}
async function showPricing(page) {
  // حلقة evaluate لا waitForFunction: سياسة CSP في الصفحة تمنع الثانية.
  let ready = false;
  for (let i = 0; i < 200 && !ready; i += 1) {
    ready = await page.evaluate(() => { try { const s = (0, eval)("state"); return s.loading === false && s.approvedPriceItems.length > 0; } catch { return false; } });
    if (!ready) await page.waitForTimeout(100);
  }
  assert.ok(ready, "لم يكتمل تحميل التطبيق");
  await page.evaluate(() => { (0, eval)("state").priceMode = "mufrak"; (0, eval)("setRoute")("pricing"); });
  await page.waitForSelector('[data-pricing-section="wazari"]');
  await openGroups(page);
}
const openGroups = (page) => page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
const card = (page, item) => page.locator(".pricing-card", { has: page.locator(`strong[title="${item.name}"]`) });
const buttonOf = (page, item, action) => card(page, item).locator(`[data-action="${action}-bulletin-item"]`);
// كل ضغطة إخفاء/إظهار تُقاس ببصمة كامل جدول الأسعار والمخزون قبلها وبعدها.
let presses = 0;
async function press(page, item, action) {
  await openGroups(page);
  const prices = scalar(STOCK_SQL);
  await buttonOf(page, item, action).click();
  await settled(page);
  assert.equal(scalar(STOCK_SQL), prices, `${action} ${item.name}: تغيّر صف سعر أو مخزون`);
  presses += 1;
}
async function settled(page) {
  for (let i = 0; i < 300 && await page.evaluate(() => (0, eval)("state").bulletinVisibilitySaving.size > 0); i += 1) await page.waitForTimeout(50);
  await openGroups(page);
}
async function assertCard(page, item, hidden) {
  await openGroups(page);
  const line = await card(page, item).locator(".bulletin-visibility-line").innerText();
  assert.match(line, hidden ? /مخفي عن الزبائن/ : /ظاهر للزبائن/, `${item.name}: ${line}`);
  assert.equal(await buttonOf(page, item, "hide").isDisabled(), hidden, `${item.name}: زر الإخفاء`);
  assert.equal(await buttonOf(page, item, "show").isDisabled(), !hidden, `${item.name}: زر الإظهار`);
}
const rules = () => scalar("select coalesce(string_agg(item_guid, ',' order by item_guid), '') from public.item_bulletin_visibility");
const auditCount = () => Number(scalar("select count(*) from public.item_bulletin_visibility_audit"));

// --- مولّد النشرات الحقيقي في نسخة مؤقتة (لا يكتب في المستودع) -------------------------
const work = mkdtempSync(path.join(tmpdir(), "ozk-bulletin-"));
for (const p of ["package.json", "scripts", "src", "public"]) cpSync(path.join(root, p), path.join(work, p), { recursive: true });
rmSync(path.join(work, "scripts/.cache"), { recursive: true, force: true });
writeFileSync(path.join(work, "preload.mjs"), `const real = globalThis.fetch;
globalThis.fetch = (u, o) => { if (new URL(u).origin !== ${JSON.stringify(SUPABASE)}) throw new Error("external " + u);
  const headers = { ...(o?.headers || {}) }; delete headers.Authorization; return real(${JSON.stringify(API)} + String(u).slice(${SUPABASE.length}), { ...o, headers }); };`);
const RATE = 142.5; // سعر بكسر (الليرة الجديدة): يُحسب به ويُطبع كما هو بلا تقريب
const BULLETINS = ["price-list-usd", "price-list-syp-14050", "price-list-wazari-usd", "price-list-wazari-syp-14050"];
async function generate() {
  // غير متزامن: الوسيط يعمل في هذه العملية نفسها.
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--import", path.join(work, "preload.mjs"), path.join(work, "scripts/generate-price-lists.mjs")], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const status = await new Promise((done) => child.on("close", done));
  assert.equal(status, 0, out);
  return Object.fromEntries(BULLETINS.map((f) => [f, readFileSync(path.join(work, "public/downloads", `${f}.html`), "utf8")]));
}
const listedIn = (pages, item) => BULLETINS.filter((f) => pages[f].includes(`<td class="name">${item.name}</td>`));
async function customerView(html, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  await wire(context);
  await context.route("https://bulletin.example.invalid/**", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  const page = await context.newPage();
  await page.addInitScript(() => { window.__printed = 0; window.print = () => { window.__printed += 1; }; });
  const read = page.waitForResponse((r) => r.url().includes("bulletin_hidden_items_feed"));
  await page.goto("https://bulletin.example.invalid/list.html");
  await read;
  await page.waitForTimeout(150);
  return { context, page, sees: (item) => page.locator("td.name:visible", { hasText: item.name }).count().then((n) => n > 0) };
}

let failure = null;
try {
  // 0) إعادة إنتاج العطل: قاعدة الإنتاج الحالية (Migration 30 وحدها).
  let { context, page } = await openApp("owner");
  await step("إعادة إنتاج العطل قبل الهجرة: invalid_item_guid، رسالة خطأ، والحالة تبقى «ظاهر»", async () => {
    await press(page, ITEMS.MARL, "hide");
    await assertCard(page, ITEMS.MARL, false);
    assert.match(await card(page, ITEMS.MARL).locator("[role=status]").innerText(), /تعذّر تعديل الظهور: قاعدة البيانات لا تقبل معرّف هذا الصنف/);
    assert.equal(rules(), "");
  });
  const before = await generate();
  assert.deepEqual(listedIn(before, ITEMS.MARL), ["price-list-usd", "price-list-syp-14050"], "الصنف في النشرتين العامتين قبل الإخفاء");
  for (const f of BULLETINS) assert.equal(before[f].includes("صرف 142.50"), f === "price-list-syp-14050", `${f}: سعر الصرف المطبوع`);
  assert.ok(!Object.values(before).some((html) => /صرف (143|142<|14,?050)/.test(html)), "السعر لا يُقرَّب ولا يُثبَّت");
  await step("واجهة السعر: كسر مقبول، وما يُحسب ويُطبع بالليرة هو السعر المعتمد نفسه", async () => {
    const out = await page.evaluate(async () => {
      const s = (0, eval)("state");
      const { dataset } = window.buildBulletinDataset(true, "dark");
      const markup = window.customerPricePdfMarkup(dataset);
      const input = document.createElement("template");
      input.innerHTML = `<input type="number" min="0" step="0.01" value="${s.syriaExchangeRate}">`;
      return { rate: s.syriaExchangeRate, valid: input.content.firstChild.checkValidity(), badge: markup.includes("صرف 142.50"), none: window.buildBulletinDataset.call(null, (s.syriaExchangeRate = 0, true), "dark").ok, prices: dataset.items.map((i) => i.unit2Price), format: [window.formatExchangeRate(15850), window.formatExchangeRate(142.5), window.formatExchangeRate(142.125)], back: (s.syriaExchangeRate = 142.5) };
    });
    assert.deepEqual([out.rate, out.valid, out.badge, out.none], [142.5, true, true, false]);
    assert.ok(out.prices.length > 0 && out.prices.every((p) => Number.isInteger(p) && p < 100000));
    assert.deepEqual(out.format, ["15,850", "142.50", "142.125"]);
  });

  run(M70);
  assert.match(run(M70, { ok: false }).stderr, /already registered/, "التطبيق المكرر يُرفض");

  await step("1. إخفاء صنف ظاهر (الحالة المبلَّغة)، ورسالة نجاح عربية", async () => {
    await press(page, ITEMS.MARL, "hide");
    await assertCard(page, ITEMS.MARL, true);
    assert.match(await card(page, ITEMS.MARL).locator("[role=status]").innerText(), /أُخفي «مالبورو سيلفر بلو حرة بوكسات» عن نشرة الزبائن/);
    assert.equal(rules(), "EDARI-ITEM:130");
  });
  await step("3. الحالة باقية بعد تحديث الصفحة", async () => {
    await page.reload({ waitUntil: "domcontentloaded" });
    await showPricing(page);
    await assertCard(page, ITEMS.MARL, true);
  });
  await step("4. الحالة باقية في جلسة جديدة", async () => {
    const other = await openApp("owner");
    await assertCard(other.page, ITEMS.MARL, true);
    await other.context.close();
  });
  await step("5/17. صفحة الزبون المنشورة قبل الإخفاء تُسقط الصنف عند فتحها (كمبيوتر وموبايل)، وزر PDF القديم يطبع المصفّى", async () => {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      for (const f of ["price-list-usd", "price-list-syp-14050"]) {
        const view = await customerView(before[f], viewport);
        assert.equal(await view.sees(ITEMS.MARL), false, `${f}: الصنف المخفي ظاهر للزبون`);
        assert.equal(await view.sees(ITEMS.OTHER), true, `${f}: صنف آخر اختفى`);
        await view.page.evaluate(() => document.querySelector("[data-pdf-open]").click());
        assert.equal(await view.page.evaluate(() => window.__printed), 1);
        await view.context.close();
      }
    }
  });
  await step("مجموعة مقسومة على عمودين: جزء «متابعة» بلا عدّاد لا يوقف الإخفاء، والعدد يتبع المجموعة كلها", async () => {
    const template = globalThis.OZKPriceListTemplate;
    const row = (item, name) => ({ name, unit: "كرتونة", price: "1.00 $", keys: [item.key] });
    const group = { name: "مجموعة طويلة", items: [row(ITEMS.OTHER, "سطر أول"), row(ITEMS.MARL, ITEMS.MARL.name), row(ITEMS.OTHER, "سطر أخير")] };
    const parts = [{ start: 0, end: 1 }, { start: 1, end: 3 }].map((part) => template.renderGroup(group, { baseUnit: "كرتونة" }, part)).join("");
    const html = before["price-list-usd"].replace('<div class="price-list-group">', `${parts}<div class="price-list-group">`);
    const view = await customerView(html);
    assert.equal(await view.sees(ITEMS.MARL), false);
    assert.equal(await view.sees({ name: "سطر أخير" }), true);
    assert.equal(await view.page.locator(".price-list-group-count").first().textContent(), "2");
    await view.context.close();
  });
  await step("5/17. النشرات الأربع المولّدة والنافذة العامة بلا الصنف المخفي ولا سعره", async () => {
    const pages = await generate();
    assert.deepEqual(listedIn(pages, ITEMS.MARL), []);
    assert.equal(BULLETINS.some((f) => pages[f].includes(ITEMS.MARL.key)), false, "المفتاح غائب من مصدر الصفحة");
    for (const item of [ITEMS.EDARI, ITEMS.AMEEN, ITEMS.OTHER]) assert.equal(listedIn(pages, item).length, 2, item.name);
    const anon = JSON.parse(asRequester(null, "select json_agg(item_key) from public.available_price_sync_feed").body);
    assert.equal(anon.includes(ITEMS.MARL.key), false);
    assert.equal(asRequester(null, "select count(*) from public.item_bulletin_visibility").status, 403);
  });
  await step("6. أصناف من تصنيفات مختلفة: إداري، أمين، وزاري — كلٌّ في نشرته وحدها", async () => {
    for (const item of [ITEMS.EDARI, ITEMS.AMEEN, ITEMS.WAZARI]) { await press(page, item, "hide"); await assertCard(page, item, true); }
    const pages = await generate();
    for (const item of [ITEMS.EDARI, ITEMS.AMEEN, ITEMS.WAZARI, ITEMS.MARL]) assert.deepEqual(listedIn(pages, item), [], item.name);
    assert.equal(listedIn(pages, ITEMS.OTHER).length, 2);
  });
  await step("2. إظهار صنف مخفي يعيده إلى نشرته بالسعر نفسه", async () => {
    for (const item of [ITEMS.MARL, ITEMS.AMEEN, ITEMS.WAZARI]) { await press(page, item, "show"); await assertCard(page, item, false); }
    const pages = await generate();
    assert.deepEqual(listedIn(pages, ITEMS.MARL), listedIn(before, ITEMS.MARL));
    assert.deepEqual(listedIn(pages, ITEMS.WAZARI), ["price-list-wazari-usd", "price-list-wazari-syp-14050"]);
    assert.ok(pages["price-list-usd"].includes("1200.00 $"));
    assert.equal(rules(), "EDARI-ITEM:448");
  });
  await step("7/12. صنف غير مسعّر يُخفى، ثم تعديل سعر صنف مخفي لا يُظهره", async () => {
    await press(page, ITEMS.UNPRICED, "hide");
    await assertCard(page, ITEMS.UNPRICED, true);
    for (const [item, wholesale] of [[ITEMS.UNPRICED, "400"], [ITEMS.EDARI, "1111"]]) {
      await openGroups(page);
      const form = card(page, item).locator("[data-form=pricing-item]");
      await form.locator("[name=wholesalePrice]").fill(wholesale);
      await form.locator("[name=retailPrice]").fill(wholesale);
      await form.evaluate((f) => f.requestSubmit());
      for (let i = 0; i < 100 && scalar(`select unit2_price from public.approved_price_items where item_key='${item.key}'`) !== wholesale; i += 1) await page.waitForTimeout(100);
      assert.equal(scalar(`select unit2_price from public.approved_price_items where item_key='${item.key}'`), wholesale, `حفظ سعر ${item.name}`);
      await assertCard(page, item, true);
    }
    const pages = await generate();
    assert.deepEqual([...listedIn(pages, ITEMS.UNPRICED), ...listedIn(pages, ITEMS.EDARI)], []);
    run(`update public.approved_price_items set unit2_price=1000 where item_key='${ITEMS.EDARI.key}'`);
  });
  await step("8. صنف نافد مخفي يبقى مخفياً حين يتوفر من جديد", async () => {
    assert.equal(asRequester(JSON.parse(Buffer.from(tokenOf("owner").split(".")[1], "base64url")), `select public.set_item_bulletin_visibility('${ITEMS.OUT.live}', true, '${ITEMS.OUT.key}', '${ITEMS.OUT.name}', '')`).status, 200);
    ITEMS.OUT.qty = 100;
    run(`update public.approved_price_items set stock_qty=100 where item_key='${ITEMS.OUT.key}'`);
    assert.deepEqual(listedIn(await generate(), ITEMS.OUT), []);
    await page.reload({ waitUntil: "domcontentloaded" });
    await showPricing(page);
    await assertCard(page, ITEMS.OUT, true);
  });
  await step("9. ضغط متكرر سريع: طلب واحد وسطر تدقيق واحد", async () => {
    rpcDelay = 400;
    const calls = rpcCalls.length;
    const audits = auditCount();
    await openGroups(page);
    await buttonOf(page, ITEMS.MARL, "hide").evaluate((b) => { for (let i = 0; i < 8; i += 1) { b.disabled = false; b.click(); } });
    await settled(page);
    rpcDelay = 0;
    assert.equal(rpcCalls.length - calls, 1);
    assert.equal(auditCount() - audits, 1);
    await assertCard(page, ITEMS.MARL, true);
  });
  await step("سباق: قراءة دورية بدأت قبل الحفظ لا تُرجع الحالة القديمة", async () => {
    await page.evaluate(async () => {
      const store = window.dataStore || (0, eval)("dataStore");
      const real = store.listItemBulletinVisibility;
      let release;
      store.listItemBulletinVisibility = async () => { const old = await real(); await new Promise((done) => { release = done; }); return old; };
      window.__stale = (0, eval)("loadBulletinVisibility")();
      while (!release) await new Promise((done) => setTimeout(done, 10));
      store.listItemBulletinVisibility = real;
      window.__release = release;
    });
    await press(page, ITEMS.MARL, "show");
    await page.evaluate(async () => { const draw = (0, eval)("render"); window.__release(); await window.__stale; draw(); });
    await assertCard(page, ITEMS.MARL, false);
  });
  await step("10. انقطاع الإنترنت: خطأ واضح والحالة السابقة كما هي", async () => {
    await context.route(`${SUPABASE}/**`, (route) => route.abort("internetdisconnected"));
    await press(page, ITEMS.MARL, "hide");
    assert.match(await card(page, ITEMS.MARL).locator("[role=status]").innerText(), /تعذر الاتصال بالخادم/);
    await assertCard(page, ITEMS.MARL, false);
    await assertCard(page, ITEMS.EDARI, true); // فشل القراءة لا يقلب المخفي إلى ظاهر
    await context.unroute(`${SUPABASE}/**`);
    assert.equal(rules().includes("EDARI-ITEM:130"), false);
  });
  await step("10. وصل الحفظ وضاع الرد: البطاقة تعرض حالة القاعدة الفعلية", async () => {
    fail = "lost-reply";
    await press(page, ITEMS.MARL, "hide");
    fail = null;
    await assertCard(page, ITEMS.MARL, true);
    await press(page, ITEMS.MARL, "show");
  });
  await step("11. فشل API (500): خطأ بلا نجاح وهمي", async () => {
    fail = "500";
    await press(page, ITEMS.MARL, "hide");
    fail = null;
    assert.match(await card(page, ITEMS.MARL).locator("[role=status]").innerText(), /تعذّر تعديل الظهور/);
    await assertCard(page, ITEMS.MARL, false);
  });
  await step("11/16. غير المخوّل: لا أزرار، والقاعدة ترفض النداء المباشر", async () => {
    const staff = await openApp("employee");
    assert.equal(await staff.page.locator(".bulletin-visibility-line").count(), 0);
    const message = await staff.page.evaluate((g) => (0, eval)("dataStore").setItemBulletinVisibility({ itemGuid: g, hidden: true, itemKey: "x", itemName: "x" }).then(() => "saved", (e) => e.message), ITEMS.MARL.live);
    assert.equal(message, "ليس لديك صلاحية لتنفيذ هذه العملية.");
    assert.equal(asRequester(null, "select public.set_item_bulletin_visibility('edari-item:130', true, 'x', 'x', '')").status, 403);
    // معاينة الموظف وتصديره يعتمدان النافذة العامة نفسها.
    const listed = await staff.page.evaluate(async () => { const [load, prepare] = (0, eval)("[loadPublicBulletinHidden, prepareBulletinItems]"); await load(); return prepare(true, 14050).items.map((i) => i.name); });
    assert.equal(listed.includes(ITEMS.EDARI.name), false);
    assert.equal(listed.includes(ITEMS.OTHER.name), true);
    await staff.context.close();
  });
  await step("13. دورات مزامنة الإداري (كمية جديدة، وتغيّر هوية البطاقة) لا تُظهر المخفي", async () => {
    await press(page, ITEMS.MARL, "hide");
    for (const qty of [120, 95, 60]) {
      ITEMS.MARL.qty = qty;
      run(`update public.approved_price_items set stock_qty=${qty}, source_synced_at=now() where item_key='${ITEMS.MARL.key}'`);
      await page.evaluate(async () => { const [load, draw] = (0, eval)("[loadApprovedPriceItems, render]"); await load(); draw(); });
      await assertCard(page, ITEMS.MARL, true);
    }
    // ربط البطاقة لاحقاً بمعرّف الأمين: الإخفاء يبقى، والإظهار يزيل القاعدة القديمة.
    ITEMS.MARL.live = G("a");
    await page.reload({ waitUntil: "domcontentloaded" });
    await showPricing(page);
    await assertCard(page, ITEMS.MARL, true);
    assert.deepEqual(listedIn(await generate(), ITEMS.MARL), []);
    await press(page, ITEMS.MARL, "show");
    assert.equal(rules().includes("EDARI-ITEM:130"), false);
    assert.equal(listedIn(await generate(), ITEMS.MARL).length, 2);
    ITEMS.MARL.live = "edari-item:130";
  });
  await step("15. موبايل 390px: إخفاء وإظهار والبطاقة ضمن الشاشة", async () => {
    const phone = await openApp("owner", { width: 390, height: 844 });
    await press(phone.page, ITEMS.MARL, "hide");
    await assertCard(phone.page, ITEMS.MARL, true);
    // البطاقة وحدها: شريط الموقع العلوي يفيض عند 390px في كل الصفحات قبل هذا الإصلاح.
    const box = await card(phone.page, ITEMS.MARL).boundingBox();
    const inner = await card(phone.page, ITEMS.MARL).evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && inner <= 1, JSON.stringify({ box, inner }));
    if (process.env.BULLETIN_VIS_SHOTS) await card(phone.page, ITEMS.MARL).screenshot({ path: path.join(process.env.BULLETIN_VIS_SHOTS, "phone-hidden.png") });
    await press(phone.page, ITEMS.MARL, "show");
    assert.deepEqual(phone.page.pageErrors, []);
    await phone.context.close();
  });
  await step("14. الأسعار والمخزون لم يتغيّرا بأي إخفاء أو إظهار، ولا كتابة سوى دالة الظهور وحفظ السعر", async () => {
    assert.ok(presses >= 15, `ضغطات مقيسة: ${presses}`);
    // EDARI عُدّل سعره عمداً في 12؛ البقية على أسعارها الأصلية.
    for (const i of Object.values(ITEMS)) if (i.usd && i !== ITEMS.EDARI) {
      assert.equal(scalar(`select unit2_price || '|' || (price_payload->'retail'->>'price') from public.approved_price_items where item_key='${i.key}'`), `${i.usd}|${i.retail}`);
    }
    assert.deepEqual([...new Set(writes)].filter((w) => !READ_RPCS.has(w)).sort(), ["POST approved_price_items", "POST rpc/set_item_bulletin_visibility"]);
    assert.deepEqual(page.pageErrors, []);
  });
  await step("التراجع: القواعد والتدقيق محفوظان، والأسعار كما هي", async () => {
    const prices = scalar(STOCK_SQL);
    const kept = `${rules()}/${auditCount()}`;
    run(R70);
    assert.equal(`${rules()}/${auditCount()}`, kept);
    assert.equal(scalar(STOCK_SQL), prices);
    assert.equal(asRequester(null, "select count(*) from public.available_price_sync_feed").status, 200);
    run(M70); // يُعاد تطبيقها فوق التراجع
  });
  await context.close();
} catch (error) { failure = error; }

await browser.close();
server.close();
api.close();
rmSync(work, { recursive: true, force: true });
run(`drop database if exists ${DB}`, { db: "postgres", ok: false });
console.log("check-bulletin-visibility-flow:");
console.log(results.join("\n"));
if (failure) { console.error("  FAIL", failure); process.exit(1); }
console.log(`check-bulletin-visibility-flow: اجتاز ${results.length} خطوة.`);
process.exit(0);
