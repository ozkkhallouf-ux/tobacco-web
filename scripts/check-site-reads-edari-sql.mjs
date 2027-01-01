#!/usr/bin/env node
// فحص الهجرة المقترحة 69 (مخزون المستودعات ولقطة المواد من الإداري) على Postgres مؤقت معزول: initdb في مجلد مؤقت،
// ومعها 79 (حماية سعر الصرف) و80 (مستودعات السنة النشطة). مقبس محلي، بلا شبكة وبلا بيانات إنتاج (كل الأسماء والكميات وهمية). دوال الجرد الذكي من supabase/smart-inventory.sql.
import { readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const MIG = readFileSync("supabase/proposed/69-site-reads-edari.sql", "utf8");
const RB = readFileSync("supabase/proposed/69-site-reads-edari-rollback.sql", "utf8");
const proposed = (f) => readFileSync(`supabase/proposed/${f}.sql`, "utf8");
// كما في الإنتاج: numeric(12,4)، صف واحد، والموظفون يكتبون عبر RLS.
const RATE_TABLE = `create table public.bulletin_exchange_rate (id smallint primary key default 1 check (id = 1), syp_per_usd numeric(12,4) not null check (syp_per_usd > 0),
  updated_at timestamptz not null default now(), updated_by uuid);
alter table public.bulletin_exchange_rate enable row level security;
create policy r on public.bulletin_exchange_rate for select to authenticated using (true);
create policy i on public.bulletin_exchange_rate for insert to authenticated with check (public.is_staff());
create policy u on public.bulletin_exchange_rate for update to authenticated using (public.is_staff()) with check (public.is_staff());`;
const SMART = readFileSync("supabase/smart-inventory.sql", "utf8");
const M24 = readFileSync("supabase/migrations/20261025024900_cost_data_owner_only.sql", "utf8");
const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${String(e && e.message).split("\n").slice(0, 12).join("\n     ")}`); }
};
const fnText = (src, name) => {
  const at = src.search(new RegExp(`create( or replace)? function public\\.${name}\\(`, "i"));
  assert.ok(at >= 0, `${name} غير موجودة في المصدر`);
  const tag = src.slice(at).match(/as\s+(\$\w*\$)/i)[1];
  const open = src.indexOf(tag, at);
  return `${src.slice(at, src.indexOf(tag, open + tag.length) + tag.length)};`;
};

test("69: لا تحذف ولا تعدّل صفوف الأمين ولا جلسات الجرد", () => {
  const code = MIG.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /drop\s+table|truncate|^\s*update\s/im);
  const deletes = [...code.matchAll(/delete\s+from[\s\S]*?;/gi)].map((m) => m[0]);
  assert.equal(deletes.length, 1);
  assert.match(deletes[0], /'provider' = 'edari'/);
});

const pgRoot = "/usr/lib/postgresql";
const pgBin = [...(existsSync(pgRoot) ? readdirSync(pgRoot).sort().reverse().map((v) => path.join(pgRoot, v, "bin")) : []),
  ...(process.env.PATH || "").split(path.delimiter)].find((d) => d && ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));

const WRITER = "9724dbe4-ecb0-49f7-a6b4-12f7f73c68f3";
const WORKER = "b9466417-ffc9-4449-89c8-c5ac522230fa";
const STAFF = "0effbc8d-0000-4000-8000-000000000001";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const KEY_MAIN = "42764130-63A7-4144-8A53-3FE83626AB22";
const KEY_AMANA = "CA3BACBB-87FE-4826-B051-CAC335CDB670";
const KEY_OLD = "8E476E3E-92F1-45AD-8816-829539050812";
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
const j = (v) => `${q(JSON.stringify(v))}::jsonb`;

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema private; create schema cron; create schema auth; create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, name text, statements text[]);
create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text);
create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n returning true $$;
create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job(jobname, schedule, command) values (n, s, c) returning jobid $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('t.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('app_metadata', jsonb_build_object('role', current_setting('t.role', true))) $$;
create function public.is_owner() returns boolean language sql stable as $$ select current_setting('t.role', true) = 'owner' $$;
create function public.is_staff() returns boolean language sql stable as $$ select current_setting('t.role', true) in ('owner', 'employee') $$;
create function public.smart_inventory_is_owner() returns boolean language sql stable as $$ select public.is_owner() $$;
create function public.smart_inventory_is_counter() returns boolean language sql stable as $$ select current_setting('t.role', true) = 'inventory_counter' $$;
create function public.smart_inventory_actor_name() returns text language sql stable as $$ select 'عدّاد'::text $$;
create function public.smart_inventory_counter_session(p uuid) returns jsonb language sql stable as $$ select jsonb_build_object('id', p) $$;
create table public.accounting_provider_modes (domain text primary key, primary_provider text);
create table public.accounting_provider_status (domain text, provider text, connection text, last_sync_at timestamptz, primary key (domain, provider));
create table public.accounting_provider_workers (user_id uuid primary key);
insert into public.accounting_provider_modes values ('stock', 'edari');
insert into public.accounting_provider_status values ('stock', 'edari', 'ok', now());
insert into public.accounting_provider_workers values ('${WORKER}');
create table public.inventory_reports (id uuid primary key default gen_random_uuid(), report_date date default current_date, source text, summary jsonb, items jsonb, created_by uuid, created_at timestamptz default clock_timestamp());
grant usage on schema public, auth to authenticated; grant all on public.inventory_reports to authenticated;
alter table public.inventory_reports enable row level security;
create policy inventory_reports_staff_select on public.inventory_reports for select to authenticated using (public.is_staff());
create policy inventory_reports_staff_insert on public.inventory_reports for insert to authenticated with check (public.is_staff());
create policy inventory_reports_staff_update on public.inventory_reports for update to authenticated using (public.is_staff()) with check (public.is_staff());
create table public.item_costs (item_guid text, avg_cost numeric, currency text, updated_at timestamptz default now());
create table public.ameen_warehouse_stock_reports (id uuid primary key default gen_random_uuid(), report_date date, summary jsonb, items jsonb, created_by uuid, created_at timestamptz default clock_timestamp());
create table public.ameen_item_snapshot (id uuid primary key default gen_random_uuid(), item_key text not null, item_guid text, item_number text, item_name text not null,
  unit1_name text, unit2_name text, unit2_factor numeric, stock_unit1 numeric, stock_unit2 numeric, last_purchase_price numeric(15,4), last_purchase_currency text,
  last_purchase_date date, last_purchase_unit text, average_cost numeric(15,4), average_cost_currency text, average_cost_basis text, last_supplier_name text,
  last_supplier_guid text, units_sold_30d numeric, movement_rank integer, generated_at timestamptz not null default now());
create table public.smart_inventory_settings (singleton boolean primary key, daily_cutoff time);
insert into public.smart_inventory_settings values (true, '23:59');
create table public.smart_inventory_sessions (id uuid primary key default gen_random_uuid(), inventory_date date, warehouse_key text, warehouse_name text, status text,
  cutoff_at timestamptz, source_report_id uuid references public.ameen_warehouse_stock_reports(id), source_report_created_at timestamptz, total_items integer, created_by uuid,
  created_by_display_name text, created_at timestamptz default now(), completed_at timestamptz, completed_by_display_name text, unique (inventory_date, warehouse_key));
create table public.smart_inventory_items (id uuid primary key default gen_random_uuid(), session_id uuid, item_key text, item_guid text, item_code text, item_name text, shelf_location text,
  sort_index integer, unit1_name text, unit2_name text, unit2_factor numeric, count_state text default 'uncounted', counted_at timestamptz, recount_completed_at timestamptz, unique (session_id, item_key));
create table public.smart_inventory_expectations (session_id uuid, item_id uuid, expected_qty_unit1 numeric, unique (session_id, item_id));
create table public.smart_inventory_participants (session_id uuid, user_id uuid, display_name text, joined_at timestamptz default now(), last_activity_at timestamptz default now(), unique (session_id, user_id));
create table public.smart_inventory_audit_log (session_id uuid, action text, actor_user_id uuid, actor_display_name text, after_data jsonb);
create table public.inventory_recon_sessions (id uuid primary key default gen_random_uuid(), source_report_id uuid references public.ameen_warehouse_stock_reports(id) on delete set null);
`;

const details = (extra = {}, stores = [[{ name: "مركز", qty: -71 }, { name: "دوما", qty: 100 }], [{ name: "مركز", qty: 5 }]]) => ({
  summary: { source: "ameen_item_details", provider: "edari", ...extra },
  items: [
    { key: "ماستر", num: "0000", name: "ماستر", itemGuid: A, unit2Factor: 50, stores: stores[0] },
    { key: "كينغ", num: "7", name: "كينغ", itemGuid: B, unit2Factor: 50, stores: stores[1] }
  ]
});

if (!pgBin) {
  if (process.env.CI) { console.error("check-site-reads-edari-sql: Postgres غير متاح في CI"); process.exit(1); }
  results.push("  ⚠️ Postgres غير متاح محلياً — تخطّي الاختبار الحي");
} else {
  mkdirSync("/tmp", { recursive: true });
  const work = mkdtempSync("/tmp/ozk69-");
  const data = path.join(work, "data");
  const port = String(56000 + (process.pid % 4000));
  const run = (bin, args, input) => spawnSync(path.join(pgBin, bin), args, { encoding: "utf8", input, env: { ...process.env, LC_ALL: "C.UTF-8", TZ: "UTC" } });
  const psql = (sql, { fail = false } = {}) => {
    const r = run("psql", ["-h", work, "-p", port, "-U", "postgres", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], sql);
    if (fail) { assert.notEqual(r.status, 0, "كان يجب أن يفشل"); return r.stderr; }
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const as = (role, sql) => psql(`set t.uid = '${STAFF}'; set t.role = '${role}'; ${sql}`);
  const report = (source, body, by = WORKER) => psql(`insert into public.inventory_reports(source, summary, items, created_by) values (${q(source)}, ${j(body.summary)}, ${j(body.items)}, '${by}')`);
  const refresh = () => psql("select private.refresh_edari_warehouse_stock()");
  const latest = (name) => JSON.parse(psql(`select jsonb_build_object('s', summary, 'by', created_by, 'q', (select jsonb_object_agg(i->>'itemName', i->'qty') from jsonb_array_elements(items) i), 'i0', items->0) from public.ameen_warehouse_stock_reports where summary->>'warehouseName' = ${q(name)} order by created_at desc limit 1`));
  try {
    const init = run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
    if (init.status !== 0) throw new Error(init.stderr);
    const st = run("pg_ctl", ["-D", data, "-o", `-k ${work} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
    if (st.status !== 0) throw new Error(st.stderr || st.stdout);
    psql(STUB);
    for (const f of ["available_warehouses", "start_or_join", "owner_dashboard", "enqueue_daily_summary"]) psql(fnText(SMART, `smart_inventory_${f}`));
    psql(fnText(M24, "list_ameen_item_snapshot"));
    const state = () => psql("select string_agg(p.oid::regprocedure::text || md5(prosrc) || coalesce(proacl::text, ''), '|' order by p.oid::regprocedure::text) from pg_proc p where pronamespace in ('public'::regnamespace, 'private'::regnamespace)") + psql("select string_agg(polname, '|' order by polname) from pg_policy");
    // صفوف الأمين المجمّدة.
    for (const [key, name] of [[KEY_MAIN, "مركز"], [KEY_AMANA, "مستودع الامانة"], [KEY_OLD, "حرستا"]]) {
      psql(`insert into public.ameen_warehouse_stock_reports(report_date, summary, items, created_by, created_at) values ('2026-12-22', ${j({ source: "ameen_warehouse_stock", warehouseKey: key, warehouseName: name })}, ${j([{ itemKey: "x", itemGuid: A, itemName: "ماستر", qty: 999 }])}, '${WRITER}', now() - interval '4 days')`);
    }
    psql(`insert into public.ameen_item_snapshot(item_key, item_guid, item_name, stock_unit1, last_purchase_price) values ('${A.toUpperCase()}', '${A.toUpperCase()}', 'ماستر', 999, 3)`);
    report("ameen_sql_agent", { summary: { provider: "edari" }, items: [
      { itemGuid: A, itemCode: "0000", name: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, stockQty: 29, stockQtyUnit2: 0.58 },
      { itemGuid: B, itemCode: "7", name: "كينغ", unit1Name: "علبة", unit2Name: "كرتونة", unit2Factor: 50, stockQty: 5, stockQtyUnit2: 0.1 }] });
    report("ameen_item_details", details());
    report("ameen_item_sales", { summary: { provider: "edari" }, items: [{ itemGuid: A, saleQty: 40, returnQty: 4 }] });
    psql(`insert into public.item_costs values ('${A.toUpperCase()}', 2.5, '$', now())`);
    const before = state();

    test("ترفض التطبيق إن لم يكن الإداري مصدر المخزون", () => {
      psql("update public.accounting_provider_modes set primary_provider = 'ameen'");
      assert.match(psql(MIG, { fail: true }), /not edari/);
      psql("update public.accounting_provider_modes set primary_provider = 'edari'");
    });
    test("تُطبَّق مرة واحدة وتجدول المهمة", () => {
      psql(MIG);
      assert.match(psql(MIG, { fail: true }), /already registered/);
      assert.equal(psql("select jobname || ' ' || schedule from cron.job"), "edari-warehouse-stock */30 * * * *");
    });
    test("تقرير المستودع بكميات الإداري (السالب كما هو) وبالمعرّف القديم والوحدة وصفر لما لا رصيد له", () => {
      const main = latest("مركز");
      assert.equal(main.s.warehouseKey, KEY_MAIN);
      assert.equal(main.s.provider, "edari");
      assert.equal(main.by, WRITER);
      assert.deepEqual(main.q, { "ماستر": -71, "كينغ": 5 });
      const duma = latest("دوما");
      assert.equal(duma.s.warehouseKey, "edari:دوما");
      assert.deepEqual(duma.q, { "ماستر": 100, "كينغ": 0 });
      assert.deepEqual([main.i0.itemName, main.i0.itemKey, main.i0.unitName, main.i0.itemNumber], ["كينغ", "كينغ_BBBBBBBB", "علبة", "7"]);
    });
    test("الجرد الذكي يعرض مستودعات الإداري وحدها ويبدأ بكمياتها", () => {
      const names = JSON.parse(as("inventory_counter", "select public.smart_inventory_available_warehouses()")).map((w) => w.warehouseName).sort();
      assert.deepEqual(names, ["دوما", "مركز"].sort());
      as("inventory_counter", `select public.smart_inventory_start_or_join('${KEY_MAIN}')`);
      assert.equal(psql("select string_agg(i.item_name || '=' || e.expected_qty_unit1, ',' order by i.item_name) from public.smart_inventory_items i join public.smart_inventory_expectations e on e.item_id = i.id"), "كينغ=5,ماستر=-71");
      assert.match(psql(`set t.uid = '${STAFF}'; set t.role = 'inventory_counter'; select public.smart_inventory_start_or_join('${KEY_OLD}')`, { fail: true }), /warehouse_not_found/);
      assert.equal(JSON.parse(as("owner", "select public.smart_inventory_owner_dashboard()")).length, 2);
    });
    test("تقرير يزرعه موظف باسم الإداري لا يُقرأ", () => {
      report("ameen_item_details", details({}, [[{ name: "مركز", qty: 5000 }], []]), STAFF);
      refresh();
      assert.equal(latest("مركز").q["ماستر"], -71);
    });
    test("موظف ينتحل معرّف العامل: الإدراج والتعديل مرفوضان، وتقاريره العادية تعمل", () => {
      const direct = (sql, opts) => psql(`set t.role = 'employee'; set role authenticated; ${sql}`, opts);
      const insert = (summary) => `insert into public.inventory_reports(source, summary, items, created_by) values ('ameen_item_details', ${j(summary)}, '[]', '${WORKER}')`;
      assert.match(direct(insert({ provider: "edari" }), { fail: true }), /row-level security/);
      direct(insert({ note: "عادي" }));
      assert.match(direct("update public.inventory_reports set summary = summary || '{\"provider\":\"edari\"}' where summary->>'note' = 'عادي'", { fail: true }), /row-level security/);
      direct("update public.inventory_reports set items = '[]' where summary->>'provider' = 'edari'");
      assert.equal(psql("select count(*) from public.inventory_reports where summary->>'provider' = 'edari' and items = '[]'"), "0");
      refresh();
      assert.equal(latest("مركز").q["ماستر"], -71);
    });
    test("مستودع الامانة يظهر فقط حين ينشره الناشر، ولا يختلط بغيره", () => {
      report("ameen_item_details", details({ separateStores: [{ name: "مستودع الامانة", items: [{ itemGuid: B, qty: 12 }] }] }));
      assert.equal(refresh(), "3");
      const amana = latest("مستودع الامانة");
      assert.equal(amana.s.warehouseKey, KEY_AMANA);
      assert.deepEqual(amana.q, { "ماستر": 0, "كينغ": 12 });
      assert.deepEqual(latest("مركز").q, { "ماستر": -71, "كينغ": 5 });
    });
    test("مستودع فرغ يُكتب صفراً لا كميته القديمة", () => {
      report("ameen_item_details", details({ separateStores: [] }, [[{ name: "مركز", qty: 1 }], []]));
      refresh();
      assert.deepEqual(latest("دوما").q, { "ماستر": 0, "كينغ": 0 });
      assert.deepEqual(latest("مستودع الامانة").q, { "ماستر": 0, "كينغ": 0 });
    });
    test("ناشر قديم بلا separateStores لا يصفّر مستودع الامانة", () => {
      const n = psql("select count(*) from public.ameen_warehouse_stock_reports where summary->>'warehouseName' = 'مستودع الامانة'");
      report("ameen_item_details", details());
      assert.equal(refresh(), "2");
      assert.equal(psql("select count(*) from public.ameen_warehouse_stock_reports where summary->>'warehouseName' = 'مستودع الامانة'"), n);
    });
    test("توقف المزامنة أو خطأ الاتصال: لا يُكتب تقرير جديد", () => {
      psql("update public.accounting_provider_status set last_sync_at = now() - interval '31 minutes'");
      assert.equal(refresh(), "0");
      psql("update public.accounting_provider_status set last_sync_at = now(), connection = 'error'");
      assert.equal(refresh(), "0");
      psql("update public.accounting_provider_status set connection = 'ok'");
    });
    test("التنظيف: تقارير الإداري القديمة غير المرتبطة بجلسة فقط", () => {
      psql("update public.ameen_warehouse_stock_reports set created_at = created_at - interval '3 days' where summary->>'provider' = 'edari'");
      refresh();
      assert.equal(psql("select count(*) from public.ameen_warehouse_stock_reports where summary->>'provider' = 'edari' and created_at < now() - interval '2 days'"), "1");
      assert.equal(psql("select count(*) from public.ameen_warehouse_stock_reports where summary->>'provider' is null"), "3");
    });
    // ── 80: بعد الانتقال إلى شركة جديدة بأسماء مستودعات أخرى ──
    test("80: بلا storeNames السلوك كما كان، ومعها تخرج مستودعات السنة المقفلة وتظهر الجديدة ولو فارغة، والعودة تعيدها", () => {
      const shown = () => JSON.parse(as("inventory_counter", "select public.smart_inventory_available_warehouses()")).map((w) => w.warehouseName).sort();
      const fn = () => psql("select md5(prosrc) || coalesce(proacl::text, '') from pg_proc where proname = 'refresh_edari_warehouse_stock'");
      const was = fn();
      const sessions = () => psql("select string_agg(s::text, '|' order by s.id) from public.smart_inventory_sessions s");
      const quantities = () => psql("select md5(string_agg(id || items::text, '|' order by id)) from public.ameen_warehouse_stock_reports");
      psql(proposed("80-warehouses-by-active-year"));
      assert.match(psql(proposed("80-warehouses-by-active-year"), { fail: true }), /already registered/);
      const old = shown();
      refresh();
      assert.deepEqual(shown(), old);
      const sess = sessions();
      const y27 = { storeNames: ["مستودع المركز", "مستودع الإحتياطي"], separateStores: [{ name: "بضاعة الأمانة", items: [{ itemGuid: B, qty: 9 }] }] };
      report("ameen_item_details", details(y27, [[{ name: "مستودع المركز", qty: 7 }], []]));
      assert.equal(refresh(), "3");
      assert.deepEqual(shown(), ["بضاعة الأمانة", "مستودع الإحتياطي", "مستودع المركز"].sort());
      assert.deepEqual(latest("مستودع المركز").q, { "ماستر": 7, "كينغ": 0 });
      assert.deepEqual(latest("مستودع الإحتياطي").q, { "ماستر": 0, "كينغ": 0 });
      assert.deepEqual([latest("بضاعة الأمانة").s.separate, latest("بضاعة الأمانة").q["كينغ"]], [true, 9]);
      assert.equal(latest("مركز").s.provider, "edari_closed_year");
      assert.equal(sessions(), sess);
      const q1 = quantities();
      psql(proposed("80-warehouses-by-active-year-rollback"));
      assert.equal(quantities(), q1);
      assert.equal(fn(), was);
      for (const n of old) assert.ok(shown().includes(n), n);
      psql("delete from public.ameen_warehouse_stock_reports where summary->>'warehouseName' in ('مستودع المركز', 'مستودع الإحتياطي', 'بضاعة الأمانة')");
      report("ameen_item_details", details());
    });
    test("79: التحديث اليومي يمر، والقفزة تُرفض، والتبديل للمالك مرة واحدة", () => {
      const rate = () => psql("select trim_scale(syp_per_usd) from public.bulletin_exchange_rate");
      const staff = (sql, opts) => psql(`set t.role = 'employee'; set t.uid = '${STAFF}'; set role authenticated; ${sql}`, opts);
      const save = (v) => `insert into public.bulletin_exchange_rate(id, syp_per_usd) values (1, ${v}) on conflict (id) do update set syp_per_usd = excluded.syp_per_usd`;
      const swap = (a, b, opts, role = "owner") => psql(`set t.role = '${role}'; set role authenticated; select public.bulletin_rate_redenominate(${a}, ${b})`, opts);
      psql(RATE_TABLE);
      psql("grant select, insert, update on public.bulletin_exchange_rate to authenticated; grant execute on all functions in schema auth to authenticated");
      psql(save(15000));
      psql(proposed("79-bulletin-rate-guard"));
      assert.equal(rate(), "15000", "لا تغيّر السعر الحالي");
      staff(save(15250.5));
      assert.match(staff(save(150), { fail: true }), /بعيد جداً/);
      assert.match(swap(15250.5, 150.25, { fail: true }, "employee"), /owner only/);
      assert.match(swap(15000, 150.25, { fail: true }), /لم يتغيّر شيء/);
      swap(15250.5, 150.25);
      assert.equal(rate(), "150.25");
      assert.match(swap(15250.5, 1.5, { fail: true }), /لم يتغيّر شيء/, "لا تبديل مرتين");
      assert.match(staff(save(15250.5), { fail: true }), /بعيد جداً/, "تبويب قديم لا يعيد الليرة القديمة");
      staff(save(151.75));
      assert.equal(rate(), "151.75");
      psql(proposed("79-bulletin-rate-guard-rollback"));
      assert.equal(rate(), "151.75");
      psql("drop table public.bulletin_exchange_rate");
    });
    const snap = (role) => JSON.parse(as(role, "select jsonb_agg(to_jsonb(s) order by item_number) from public.list_ameen_item_snapshot() s"));
    test("لقطة المواد من الإداري: المخزون والمبيع الصافي والكلفة، وبلا سعر شراء من الأمين", () => {
      const rows = snap("owner");
      assert.equal(rows.length, 2);
      const a = rows.find((r) => r.item_guid === A.toUpperCase());
      assert.deepEqual([a.stock_unit1, a.units_sold_30d, a.movement_rank, a.average_cost, a.average_cost_currency, a.unit1_name], [29, 36, 1, 2.5, "USD", "كروز"]);
      assert.equal(a.last_purchase_price, null);
      const b = rows.find((r) => r.item_guid === B.toUpperCase());
      assert.deepEqual([b.stock_unit1, b.units_sold_30d, b.movement_rank], [5, 0, null]);
    });
    test("الموظف لا يرى الكلفة، وحساب الجرد مرفوض", () => {
      assert.ok(snap("employee").every((r) => r.average_cost === null && r.average_cost_basis === null));
      assert.match(psql(`set t.uid = '${STAFF}'; set t.role = 'inventory_counter'; select * from public.list_ameen_item_snapshot()`, { fail: true }), /غير مصرّح/);
    });
    test("الدوال الخاصة غير متاحة للمستخدمين", () => {
      assert.equal(psql("select bool_or(has_function_privilege(r, f, 'execute')) from unnest(array['anon','authenticated']) r, unnest(array['private.refresh_edari_warehouse_stock()','private.latest_edari_report(text)']) f"), "f");
    });
    test("العودة تعيد الدوال والصلاحيات حرفياً", () => {
      psql(RB);
      assert.equal(state(), before);
      assert.equal(psql("select count(*) from cron.job"), "0");
      assert.match(psql(RB, { fail: true }), /not registered/);
    });
  } finally {
    run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}
console.log("check-site-reads-edari-sql:\n" + results.join("\n"));
process.exit(failed ? 1 : 0);
