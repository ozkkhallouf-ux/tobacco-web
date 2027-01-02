#!/usr/bin/env node
// فحص الهجرة 50 (طابور مزامنة الأسعار إلى الإداري) على Postgres مؤقت معزول (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة،
// بلا بيانات إنتاج): المشغّل يُدخل سطراً عند تغيّر سعر فعلاً فقط، صلاحيات العامل والموظف وanon، التقرير يغلق حتى upto_id،
// المحاولات والتنبيهات، المراقب، والتراجع.
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
};
const apply50 = readFileSync("supabase/proposed/50-edari-price-sync-queue.sql", "utf8");
const apply81 = readFileSync("supabase/proposed/81-price-sync-alert-names.sql", "utf8");
const rollback81 = readFileSync("supabase/proposed/81-price-sync-alert-names-rollback.sql", "utf8");
const rollback50 = readFileSync("supabase/proposed/50-edari-price-sync-queue-rollback.sql", "utf8");

test("50: لا تكتب على approved_price_items ولا الأوضاع ولا أي جدول محاسبي، ولا تحذف شيئاً", () => {
  const code = apply50.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /\b(update|delete\s+from|insert\s+into)\s+public\.(approved_price_items|accounting_provider_modes|accounting_provider_status|accounting_write_\w+)\b/i);
  assert.doesNotMatch(code, /^\s*drop\s/im);
  assert.match(code, /security definer/);
  assert.doesNotMatch(code, /grant execute on function[^;]*\bto anon\b/i);
});

function candidateDirs() {
  const dirs = [];
  for (const root of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort().reverse()) {
      if (root.endsWith("postgresql") || name.startsWith("postgresql")) dirs.push(path.join(root, name, "bin"));
    }
  }
  for (const p of (process.env.PATH || "").split(path.delimiter)) if (p) dirs.push(p);
  return dirs;
}
const pgBin = candidateDirs().find((d) => ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));

if (!pgBin) {
  if (process.env.CI) { results.push("  ❌ Postgres غير موجود على CI"); failed += 1; }
  else results.push("  ⚠️ Postgres غير موجود محلياً — تُخطّيت فحوص التنفيذ");
} else if (typeof process.getuid === "function" && process.getuid() === 0) {
  if (process.env.CI) { results.push("  ❌ initdb لا يعمل كـroot على CI"); failed += 1; }
  else results.push("  ⚠️ initdb يرفض العمل كـroot — شغّل الفحص بمستخدم عادي لتنفيذ فحوص Postgres");
} else {
  runDbTests();
}

function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "pricequeue-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  const run = (b, args) => spawnSync(bin(b), args, { encoding: "utf8", env });
  let started = false;
  let n = 0;
  const sql = (text) => {
    const file = path.join(work, `q${++n}.sql`);
    writeFileSync(file, text);
    const out = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", file]);
    if (out.status !== 0) throw new Error(`psql: ${out.stderr.trim()}`);
    return out.stdout.trim();
  };
  const sqlError = (text) => { try { sql(text); } catch (e) { return e.message; } return null; };
  const jwt = (sub, role) => `\\o /dev/null\nset role authenticated; select set_config('request.jwt.claims', '{"sub":"${sub}","role":"authenticated","app_metadata":{"role":"${role}"}}', false);\n\\o\n`;
  const STAFF = jwt("00000000-0000-0000-0000-00000000000b", "staff");
  const WORKER = jwt("00000000-0000-0000-0000-0000000000aa", "accounting_worker");
  const COUNTER = jwt("00000000-0000-0000-0000-00000000000d", "inventory_counter");
  const ANON = "set role anon;\n";
  const q = (where = "true") => sql(`select coalesce(string_agg(item_code || ':' || status || ':' || attempts, ',' order by id), '') from public.edari_price_sync_queue where ${where};`);
  try {
    spawnSync("mkdir", ["-p", sock]);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, `initdb: ${r.stderr}`);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, `pg_ctl start: ${r.stderr}`);
    started = true;
    sql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin;
      grant usage on schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      create schema auth; grant usage on schema auth to anon, authenticated;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
      grant execute on all functions in schema auth to anon, authenticated;
      create function public.is_staff() returns boolean language sql stable as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) in ('owner', 'staff') $$;
      create table public.accounting_provider_workers (user_id uuid primary key);
      insert into public.accounting_provider_workers values ('00000000-0000-0000-0000-0000000000aa');
      create function public.accounting_provider_assert_worker() returns text language plpgsql stable security definer set search_path to '' as $$
      begin
        if auth.uid() is null or lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker'
           or not exists (select 1 from public.accounting_provider_workers w where w.user_id = auth.uid()) then
          raise exception 'not_a_worker' using errcode = '42501';
        end if;
        return 'worker';
      end $$;
      create function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $g$
declare
  v_claims jsonb;
  v_path text;
begin
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_edari_price_feed',
      '/rpc/accounting_edari_publish_report']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501';
end; $g$;
      grant execute on function public.accounting_worker_request_guard() to authenticated;
      create table public.accounting_provider_modes (domain text primary key, primary_provider text not null);
      insert into public.accounting_provider_modes values ('prices_write', 'edari');
      create schema private;
      create table private.outbox (id serial primary key, event_type text, message text, dedupe_key text, minutes integer);
      create function private.notify_telegram_dispatch(p_event_type text, p_message text, p_dedupe_key text, p_dedupe_minutes integer, p_reply_markup jsonb)
      returns void language sql as $$ insert into private.outbox (event_type, message, dedupe_key, minutes) values ($1, $2, $3, $4) $$;
      create table public.approved_price_items (id uuid primary key default gen_random_uuid(), item_key text, item_name text,
        sale_price numeric, unit2_factor numeric, unit2_price numeric, stock_qty numeric, price_payload jsonb, item_code text, item_guid text,
        updated_at timestamptz default now());
      alter table public.approved_price_items enable row level security;
      create policy staff_all on public.approved_price_items for all to authenticated using (public.is_staff()) with check (public.is_staff());
      insert into public.approved_price_items (item_name, sale_price, unit2_factor, unit2_price, stock_qty, price_payload, item_code, item_guid) values
        ('A', 6.2, 50, 310, 10, '{"retail":{"price":365}}', '0005', 'G-0005'),
        ('B', 10, 12, 120, 5, '{"retail":{"price":125}}', '9112', 'G-9112'),
        ('NoCode', 1, 50, 50, 1, null, null, 'G-X');
    `);
    sql(apply50);

    test("التطبيق: الإصدار مسجّل وإعادة التطبيق يرفضها الحارس؛ الصفوف الموجودة لا تُدخل الطابور", () => {
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213190000';"), "1");
      assert.match(sqlError(apply50) || "", /already registered|already exists/);
      assert.equal(q(), "");
    });
    test("المشغّل: تغيير المخزون وحده لا يُدخل شيئاً؛ تغيير السعر يُدخل سطراً بالقديم والجديد ومن غيّر", () => {
      sql(`${STAFF}update public.approved_price_items set stock_qty = 99, updated_at = now() where item_code = '0005';`);
      assert.equal(q(), "");
      sql(`${STAFF}update public.approved_price_items set sale_price = 6.4, unit2_price = 320 where item_code = '0005';`);
      assert.equal(q(), "0005:pending:0");
      assert.equal(sql("select old_sale_price || '>' || new_sale_price || ',' || old_unit2_price || '>' || new_unit2_price || ',' || (changed_by is not null) from public.edari_price_sync_queue;"), "6.2>6.4,310>320,true");
      sql(`${STAFF}update public.approved_price_items set price_payload = '{"retail":{"price":130}}' where item_code = '9112';`);
      assert.equal(sql("select old_retail_carton || '>' || new_retail_carton from public.edari_price_sync_queue where item_code = '9112';"), "125>130");
      sql(`${STAFF}update public.approved_price_items set price_payload = '{"retail":{"price":130},"note":"x"}' where item_code = '9112';`);
      assert.equal(sql("select count(*) from public.edari_price_sync_queue where item_code = '9112';"), "1", "payload change without price change");
      sql(`${STAFF}update public.approved_price_items set sale_price = 2 where item_guid = 'G-X';`);
      assert.equal(sql("select count(*) from public.edari_price_sync_queue where item_guid = 'G-X';"), "0", "no item code ⇒ not queued");
    });
    test("الصلاحيات: anon والعدّاد والموظف لا يقرؤون الطابور ولا ينادون دوال العامل؛ غير الموظف لا يرى الحالة؛ anon لا يعدّل الأسعار", () => {
      assert.match(sqlError(`${ANON}select * from public.edari_price_sync_queue;`) || "", /permission denied/);
      assert.match(sqlError(`${STAFF}select * from public.edari_price_sync_queue;`) || "", /permission denied/);
      assert.match(sqlError(`${ANON}select * from public.edari_price_sync_pending();`) || "", /permission denied/);
      assert.match(sqlError(`${STAFF}select * from public.edari_price_sync_pending();`) || "", /not_a_worker/);
      assert.match(sqlError(`${STAFF}select public.edari_price_sync_report('[]');`) || "", /not_a_worker/);
      assert.match(sqlError(`${COUNTER}select * from public.edari_price_sync_status();`) || "", /not_staff/);
      assert.match(sqlError(`${ANON}select * from public.edari_price_sync_status();`) || "", /permission denied/);
      sql(`${ANON}update public.approved_price_items set sale_price = 1 where item_code = '0005';`);
      sql(`${COUNTER}update public.approved_price_items set sale_price = 1 where item_code = '0005';`);
      assert.equal(sql("select sale_price from public.approved_price_items where item_code = '0005';"), "6.4", "RLS: non-staff update changes nothing");
      assert.match(sqlError("set role service_role; select * from public.edari_price_sync_pending();") || "", /permission denied/);
    });
    test("العامل: المعلّق مجمّع لكل مادة بآخر id؛ synced يغلق حتى upto_id وما بعده يبقى معلّقاً", () => {
      const pend = sql(`${WORKER}select string_agg(item_guid || '=' || upto_id || '/' || pending_count, ',' order by upto_id) from public.edari_price_sync_pending();`);
      assert.equal(pend, "G-0005=1/1,G-9112=2/1");
      sql(`${STAFF}update public.approved_price_items set sale_price = 6.5, unit2_price = 325 where item_code = '0005';`);
      sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-0005","item_code":"0005","upto_id":1,"status":"synced","result":{"written":[{"level":"wholesale","old":6.2,"new":6.4}]}}]');`);
      assert.equal(q("item_code = '0005'"), "0005:synced:1,0005:pending:0");
      assert.equal(sql("select (processed_at is not null) || ',' || (result -> 'written' -> 0 ->> 'new') from public.edari_price_sync_queue where id = 1;"), "true,6.4");
      const st = sql(`${STAFF}select string_agg(item_code || '=' || status, ',' order by item_code) from public.edari_price_sync_status();`);
      assert.equal(st, "0005=pending,9112=pending");
      sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-0005","item_code":"0005","upto_id":3,"status":"synced"}]');`);
      assert.equal(sql(`${STAFF}select status from public.edari_price_sync_status() where item_code = '0005';`), "synced");
    });
    test("المحاولات: retry يُبقي المعلّق ويزيد المحاولات؛ عند 3 رسالة تيليغرام واحدة مكرّرة الإزالة", () => {
      for (let i = 0; i < 3; i++) sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-9112","item_code":"9112","upto_id":2,"status":"retry","error":"EDARI_READ: cannot connect"}]');`);
      assert.equal(q("item_code = '9112'"), "9112:pending:3");
      assert.equal(sql("select count(*) from private.outbox where dedupe_key = 'edari-price-sync-retry-failing';"), "1");
      assert.match(sql("select message from private.outbox where dedupe_key = 'edari-price-sync-retry-failing';"), /9112[\s\S]*EDARI_READ/);
      assert.equal(sql(`${STAFF}select status || ':' || attempts from public.edari_price_sync_status() where item_code = '9112';`), "pending:3");
    });
    test("الرفض: skipped يغلق السطر بسببه ويرسل رسالة مراجعة؛ النجاح لا يرسل شيئاً", () => {
      const before = sql("select count(*) from private.outbox;");
      sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-9112","item_code":"9112","upto_id":2,"status":"skipped","error":"FACTOR_MISMATCH"}]');`);
      assert.equal(q("item_code = '9112'"), "9112:skipped:4");
      assert.equal(Number(sql("select count(*) from private.outbox;")), Number(before) + 1);
      assert.match(sql("select message from private.outbox order by id desc limit 1;"), /9112: FACTOR_MISMATCH/);
      assert.equal(sql(`${STAFF}select status || ':' || last_error from public.edari_price_sync_status() where item_code = '9112';`), "skipped:FACTOR_MISMATCH");
      const n = sql("select count(*) from private.outbox;");
      sql(`${STAFF}update public.approved_price_items set sale_price = 6.6, unit2_price = 330 where item_code = '0005';`);
      sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-0005","item_code":"0005","upto_id":99,"status":"synced"}]');`);
      assert.equal(sql("select count(*) from private.outbox;"), n);
    });
    test("التقرير: حالة مجهولة أو upto_id فارغ لغير synced يُرفض؛ تصحيح المقارنة الشاملة سطر reconcile", () => {
      assert.match(sqlError(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-0005","upto_id":1,"status":"done"}]');`) || "", /bad_payload/);
      assert.match(sqlError(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-0005","status":"skipped"}]');`) || "", /bad_payload/);
      sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"G-9112","item_code":"9112","upto_id":null,"status":"synced","result":{"reconcile":true}}]');`);
      assert.equal(sql("select source || ':' || status from public.edari_price_sync_queue order by id desc limit 1;"), "reconcile:synced");
    });
    test("النبضة والمراقب: معلّق > 10 دقائق ⇒ رسالة واحدة؛ prices_write على الأمين ⇒ صمت", () => {
      sql(`${WORKER}select public.edari_price_sync_heartbeat('{"role":"produce"}');`);
      assert.equal(sql("select state ->> 'role' from public.edari_price_sync_worker;"), "produce");
      sql(`${STAFF}update public.approved_price_items set sale_price = 6.7, unit2_price = 335 where item_code = '0005';`);
      assert.equal(sql("select private.edari_price_sync_watch();"), "ok", "fresh pending");
      sql("update public.edari_price_sync_queue set changed_at = now() - interval '15 minutes' where status = 'pending';");
      assert.equal(sql("select private.edari_price_sync_watch();"), "alerted");
      assert.match(sql("select message from private.outbox where dedupe_key = 'edari-price-sync-stale';"), /15 دقيقة \(1 مادة\)/);
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'prices_write';");
      assert.equal(sql("select private.edari_price_sync_watch();"), "not_edari");
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'prices_write';");
      assert.match(sqlError(`${STAFF}select private.edari_price_sync_watch();`) || "", /permission denied/);
    });
    test("حارس طلبات العامل (Codex P1): مسارات العامل الثلاثة مسموحة بعد التطبيق، وغيرها مرفوض كما كان", () => {
      const call = (p) => sqlError(`${WORKER}select set_config('request.method', 'POST', false), set_config('request.path', '${p}', false);\nselect public.accounting_worker_request_guard();`);
      for (const p of ["/rpc/edari_price_sync_pending", "/rpc/edari_price_sync_report", "/rpc/edari_price_sync_heartbeat", "/rpc/accounting_edari_price_feed", "/rpc/accounting_edari_publish_report"]) {
        assert.equal(call(p), null, p);
      }
      assert.match(call("/rpc/edari_price_sync_status") || "", /accounting_worker_not_allowed/);
      assert.match(call("/rest/v1/approved_price_items") || "", /accounting_worker_not_allowed/);
    });
    test("81: التنبيه باسم الصنف؛ صنف بلا بطاقة وبلا كمية يُغلق بصمت، وبكمية يُنبَّه عنه؛ التراجع يعيد دالة 50 حرفياً", () => {
      const def = () => sql("select md5(prosrc) from pg_proc where oid = 'public.edari_price_sync_report(jsonb)'::regprocedure;");
      const before = def();
      sql(apply81);
      assert.match(sqlError(apply81) || "", /already registered/);
      const report = (stock, error) => {
        sql(`update public.approved_price_items set stock_qty = ${stock}, sale_price = sale_price + 0.1 where item_code = '9112';`);
        const n = Number(sql("select count(*) from private.outbox;"));
        sql(`${WORKER}select public.edari_price_sync_report('[{"item_guid":"g-9112","upto_id":1,"status":"synced"},{"item_guid":"G-9112","upto_id":999,"status":"skipped","error":"${error}"}]');`);
        assert.equal(sql("select status from public.edari_price_sync_queue where item_guid = 'G-9112' and source <> 'reconcile' order by id desc limit 1;"), "skipped");
        return Number(sql("select count(*) from private.outbox;")) > n ? sql("select message from private.outbox order by id desc limit 1;") : "";
      };
      assert.equal(report(0, "NO_IDENTITY: x"), "");
      assert.match(report(5, "NO_IDENTITY: x"), /\nB: موجود بالمخزون وبلا بطاقة مربوطة/);
      assert.match(report(0, "FACTOR_MISMATCH"), /\nB: FACTOR_MISMATCH/);
      sql(rollback81);
      assert.equal(def(), before);
      assert.match(sqlError(rollback81) || "", /not registered/);
    });
    test("التراجع: يزيل الطابور والدوال والمشغّل والإصدار، والأسعار كما هي، والتحديث بعده لا يفشل", () => {
      const prices = sql("select string_agg(item_code || '=' || sale_price, ',' order by item_code) from public.approved_price_items;");
      sql(rollback50);
      assert.equal(sql("select count(*) from pg_proc where proname like 'edari_price_sync%' or proname = 'tg_enqueue_edari_price_sync';"), "0");
      assert.equal(sql("select count(*) from pg_trigger where tgname = 'trg_enqueue_edari_price_sync';"), "0");
      assert.equal(sql("select to_regclass('public.edari_price_sync_queue') is null;"), "t");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213190000';"), "0");
      assert.equal(sql("select position('edari_price_sync' in prosrc) from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure;"), "0", "guard paths removed");
      assert.equal(sql("select string_agg(item_code || '=' || sale_price, ',' order by item_code) from public.approved_price_items;"), prices);
      sql(`${STAFF}update public.approved_price_items set sale_price = 6.8 where item_code = '0005';`);
      sql(apply50);
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213190000';"), "1", "re-apply after rollback works");
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-edari-price-sync-queue-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-edari-price-sync-queue-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-edari-price-sync-queue-sql: OK");
