#!/usr/bin/env node
// إعادة تشغيل `supabase/migrations/` كاملة على قاعدة فارغة، كما يفعل Supabase Preview و`supabase db reset`.
//
// لماذا: السلسلة ليست تاريخ الإنتاج الكامل (جداول الأساس أُنشئت خارجها)، فأي هجرة تفترض كائناً لا ينشئه ملف
// قبلها تُسقط Preview على كل PR. Postgres مؤقت معزول: مقبس محلي، بلا شبكة وبلا بيانات إنتاج. الدور `postgres`
// غير superuser كما في Supabase، و`auth` ملك `supabase_auth_admin`، وبعد كل ملف يُسجَّل إصداره بـinsert عادي
// بلا on conflict كما يفعل CLI. ثم يثبت أن ملفات المتطلبات بلا أي أثر على قاعدة فيها الكائنات (حالة الإنتاج).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const DIR = "supabase/migrations";
const files = readdirSync(DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
const PREREQUISITES = [
  "20260905170000_credit_and_reports_replay_prerequisite.sql",
  "20260914130100_out_of_chain_features_replay_prerequisite.sql",
  "20260914130200_smart_inventory_replay_prerequisite.sql",
  "20260929235650_default_privileges_replay_prerequisite.sql",
];
const read = (f) => readFileSync(f, "utf8");

for (const f of PREREQUISITES) {
  assert.ok(files.includes(f), `${f}: متطلب إعادة التشغيل مفقود`);
  // لا عبارة خارج كتلة محروسة: هذا ما يجعل الملف بلا أثر على الإنتاج.
  const outside = read(`${DIR}/${f}`).replace(/do \$guard\$\n(?:declare\n  v record;\n)?begin\n  if [\s\S]*?\nend\n\$guard\$;/g, "").replace(/--.*$/gm, "").trim();
  assert.equal(outside, "", `${f}: عبارة خارج كتلة الحراسة`);
}
const inventory = read("supabase/smart-inventory.sql");
const inventoryBody = inventory.slice(inventory.indexOf("\nbegin;\n") + 8, inventory.lastIndexOf("\ncommit;")).trim();
assert.ok(read(`${DIR}/${PREREQUISITES[2]}`).includes(`\n${inventoryBody}\n`), "متطلب الجرد الذكي يختلف عن supabase/smart-inventory.sql");
for (const f of files) {
  assert.doesNotMatch(read(`${DIR}/${f}`).replace(/--.*$/gm, ""), /insert\s+into\s+supabase_migrations\.schema_migrations/i,
    `${f}: يسجّل إصداره بنفسه، وSupabase CLI يسجّله أيضاً ⇒ duplicate key`);
}

// نسخ أربع هجرات مطبَّقة تختلف عن ملف اللصق المجمَّد في supabase/proposed/ بهذه الأسطر وحدها (والتعليقات)، لتعمل
// على قاعدة فارغة ويسجّلها CLI. الإنتاج سجّل إصداراتها فلا تُعاد عليه. أي فرق آخر = انحراف عن النص المطبَّق.
const FRESH_COPIES = [
  ["24-cost-data-owner-only", "20261025024900_cost_data_owner_only", [
    "  select count(*) into v_n from public.list_ameen_item_snapshot()",
    "    where average_cost is not null or last_purchase_price is not null;",
    "  if v_n <> 0 then raise exception 'verify: snapshot RPC leaks cost to employee (%)', v_n; end if;",
    "  if v_n = 0 then raise exception 'verify: owner lost sales_line_items'; end if;",
    "  if v_n = 0 then raise exception 'verify: owner lost ameen_item_snapshot'; end if;",
  ], [
    "  v_sales_rows boolean := exists (select 1 from public.sales_line_items);",
    "  v_snapshot_rows boolean := exists (select 1 from public.ameen_item_snapshot);",
    "  if v_staff_email is not null then",
    "    select count(*) into v_n from public.list_ameen_item_snapshot()",
    "      where average_cost is not null or last_purchase_price is not null;",
    "    if v_n <> 0 then raise exception 'verify: snapshot RPC leaks cost to employee (%)', v_n; end if;",
    "  end if;",
    "  if v_n = 0 and v_sales_rows then raise exception 'verify: owner lost sales_line_items'; end if;",
    "  if v_n = 0 and v_snapshot_rows then raise exception 'verify: owner lost ameen_item_snapshot'; end if;",
  ]],
  ["32-accounting-provider-control", "20261201180000_accounting_provider_control", "register", []],
  ["33-accounting-worker-isolation", "20261201190000_accounting_worker_isolation", "register", []],
  ["34-accounting-worker-register", "20261201200000_accounting_worker_register", "register", [
    "  if not exists (select 1 from auth.users) then",
    "    raise warning 'migration 34: no auth users (fresh database), no accounting worker registered';",
    "    return;",
    "  end if;",
  ]],
];
for (const [proposed, copy, removed, added] of FRESH_COPIES) {
  const lines = (f) => read(f).replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim() && !l.trim().startsWith("--"));
  const minus = (a, b) => { const rest = [...b]; return a.filter((l) => { const i = rest.indexOf(l); if (i < 0) return true; rest.splice(i, 1); return false; }); };
  const from = lines(`supabase/proposed/${proposed}.sql`);
  const to = lines(`${DIR}/${copy}.sql`);
  const gone = minus(from, to);
  if (removed === "register") {
    assert.match(gone.join("\n"), /^insert into supabase_migrations\.schema_migrations [^;]*;$/, `${copy}: حُذف من النص المطبَّق غير سطر التسجيل`);
  } else assert.deepEqual(gone, removed, `${copy}: حُذف من النص المطبَّق غير المسموح`);
  assert.deepEqual(minus(to, from).sort(), [...added].sort(), `${copy}: أُضيف إلى النص المطبَّق غير المسموح`);
}

const BOOTSTRAP = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role authenticator login noinherit; create role supabase_auth_admin nologin;
create role postgres login createrole createdb bypassrls;
grant anon, authenticated, service_role, authenticator to postgres with admin option;
grant anon, authenticated, service_role to authenticator;
-- Supabase يسمح للدور postgres بضبط إعدادات PostgREST على authenticator.
grant set on parameter "pgrst.db_pre_request" to postgres;
create database replay owner postgres;
`;
const PLATFORM = `
alter schema public owner to postgres;
create schema auth authorization supabase_auth_admin; create schema extensions; create schema vault; create schema net;
create extension pgcrypto schema extensions; create extension "uuid-ossp" schema extensions;
grant usage on schema public, auth, extensions, net to postgres, anon, authenticated, service_role;
grant all on schema extensions to postgres; grant usage on schema vault to postgres;
create table auth.users (id uuid primary key, email text, role text, raw_app_meta_data jsonb, raw_user_meta_data jsonb,
  email_confirmed_at timestamptz, banned_until timestamptz, deleted_at timestamptz, is_anonymous boolean, is_sso_user boolean,
  created_at timestamptz, updated_at timestamptz);
create table auth.sessions (id uuid primary key, user_id uuid references auth.users(id));
alter table auth.users owner to supabase_auth_admin; alter table auth.sessions owner to supabase_auth_admin;
grant all on auth.users, auth.sessions to postgres;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select auth.jwt() ->> 'role' $$;
create view vault.decrypted_secrets as select null::text as name, null::text as decrypted_secret where false;
grant select on vault.decrypted_secrets to postgres;
create table net._http_response (id bigint, status_code int, content text, timed_out boolean, error_msg text, created timestamptz);
grant select on net._http_response to postgres;
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000)
  returns bigint language plpgsql as $$ begin raise exception 'no network in replay'; end $$;
create schema supabase_migrations authorization postgres;
create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
alter table supabase_migrations.schema_migrations owner to postgres;
-- مشاريع Supabase الجديدة: بلا select/insert/update/delete تلقائي (مقروء من قاعدة Preview، 2027-01-01).
alter default privileges for role postgres in schema public grant truncate, references, trigger on tables to anon, authenticated, service_role;
alter database replay set search_path = "$user", public, extensions;
`;
// كل ما قد يغيّره ملف متطلبات: كائنات وأعمدة ودوال وسياسات ومشغّلات وصلاحيات وصفوف الإعداد.
const CATALOG = `
select md5(string_agg(x, E'\\n' order by x)) || ':' || count(*) from (
  select 'rel ' || c.oid::regclass || c.relkind::text || coalesce(c.relacl::text, '') || c.relrowsecurity || coalesce(array_to_string(c.reloptions, ','), '')
         || coalesce(obj_description(c.oid, 'pg_class'), '') x from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'private', 'price_feed_private', 'auth')
  union all select 'col ' || attrelid::regclass || attname || atttypid::regtype || attnotnull || coalesce(attacl::text, '') from pg_attribute join pg_class c on c.oid = attrelid
         join pg_namespace n on n.oid = c.relnamespace where attnum > 0 and not attisdropped and n.nspname in ('public', 'private')
  union all select 'fn ' || p.oid::regprocedure || md5(pg_get_functiondef(p.oid)) || coalesce(p.proacl::text, '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname in ('public', 'private', 'price_feed_private') and p.prokind = 'f'
  union all select 'pol ' || polrelid::regclass || polname || polcmd::text || polpermissive || coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') from pg_policy
  union all select 'trg ' || pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
  union all select 'def ' || defaclrole::regrole || defaclobjtype::text || defaclacl::text from pg_default_acl
  union all select 'con ' || conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
) s;`;

function findPostgres() {
  const dirs = [];
  for (const root of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort().reverse()) {
      if (root.endsWith("postgresql") || name.startsWith("postgresql")) dirs.push(path.join(root, name, "bin"));
    }
  }
  dirs.push(...(process.env.PATH || "").split(path.delimiter).filter(Boolean));
  return dirs.find((d) => ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));
}

const pgBin = findPostgres();
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!pgBin || isRoot) {
  const why = pgBin ? "initdb يرفض العمل كـroot" : "Postgres غير موجود";
  if (process.env.CI) { console.error(`❌ check-migrations-fresh-replay: ${why} على CI`); process.exit(1); }
  console.log(`⚠️ check-migrations-fresh-replay: ${why} — الفحوص النصّية نجحت، وتُخطّي التشغيل الفعلي`);
  process.exit(0);
}

const work = mkdtempSync("/tmp/fresh-replay-");
const data = path.join(work, "data");
const sock = path.join(work, "s");
mkdirSync(sock);
chmodSync(work, 0o700);
const port = String(55000 + Math.floor(Math.random() * 5000));
const run = (bin, args, input) => spawnSync(path.join(pgBin, bin), args, { encoding: "utf8", input });
let started = false;
try {
  const init = run("initdb", ["-D", data, "-U", "supabase_admin", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
  assert.equal(init.status, 0, init.stderr);
  const start = run("pg_ctl", ["-D", data, "-o", `-k ${sock} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
  assert.equal(start.status, 0, start.stderr);
  started = true;
  const psql = (user, db, args, input) => run("psql", ["-h", sock, "-p", port, "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-At", ...args], input);
  const ok = (r, what) => { assert.equal(r.status, 0, `${what}:\n${r.stderr}`); return r.stdout.trim(); };
  ok(psql("supabase_admin", "postgres", ["-f", "-"], BOOTSTRAP), "bootstrap");
  ok(psql("supabase_admin", "replay", ["-f", "-"], PLATFORM), "platform");

  // -1: كل ملف معاملة واحدة، كدفعة CLI الواحدة.
  for (const f of files) {
    ok(psql("postgres", "replay", ["-1", "-f", `${DIR}/${f}`]), `${f} يفشل على قاعدة فارغة`);
    const [, version, name] = f.match(/^(\d+)_(.+)\.sql$/);
    ok(psql("postgres", "replay", ["-c", `insert into supabase_migrations.schema_migrations (version, name, statements) values ('${version}', '${name}', '{}')`]), `${f}: تسجيل الإصدار`);
  }
  assert.equal(ok(psql("postgres", "replay", ["-c", "select count(*) from supabase_migrations.schema_migrations"]), "count"), String(files.length));

  const before = ok(psql("supabase_admin", "replay", ["-c", CATALOG]), "catalog");
  for (const f of PREREQUISITES) ok(psql("postgres", "replay", ["-1", "-f", `${DIR}/${f}`]), `${f} مرة ثانية`);
  assert.equal(ok(psql("supabase_admin", "replay", ["-c", CATALOG]), "catalog"), before, "ملفات المتطلبات غيّرت قاعدة فيها الكائنات أصلاً (ستمسّ الإنتاج)");

  // القاعدة الجديدة مغلقة على الزائر: لا قراءة لجداول الأعمال التي أنشأتها ملفات المتطلبات.
  const open = ok(psql("postgres", "replay", ["-c", `select string_agg(t, ',') from unnest(array['customer_credit_limits','inventory_reports','sales_line_items','item_costs','app_secrets',
    'ameen_warehouse_stock_reports','inventory_recon_sessions','ameen_item_snapshot','supplier_item_offers','smart_inventory_sessions','approved_price_sync_feed','bot_config']) t
    where has_table_privilege('anon', 'public.' || t, 'select')`]), "anon");
  assert.equal(open, "", `anon يقرأ: ${open}`);
  const noRls = ok(psql("postgres", "replay", ["-c", `select string_agg(relname, ',') from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity
    and (has_table_privilege('anon', oid, 'select') or has_table_privilege('authenticated', oid, 'select'))`]), "rls");
  assert.equal(noRls, "", `جدول ممنوح لـanon/authenticated بلا RLS: ${noRls}`);
  console.log(`✅ check-migrations-fresh-replay: ${files.length} هجرة طُبّقت على قاعدة فارغة، والمتطلبات بلا أثر على قاعدة قائمة`);
} finally {
  if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
  rmSync(work, { recursive: true, force: true });
}
