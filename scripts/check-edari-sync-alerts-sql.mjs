#!/usr/bin/env node
// فحص الهجرة المقترحة 41 (مراقبة مزامنة فواتير الإداري وتنبيهاتها) على قاعدة Postgres مؤقتة معزولة
// (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج). notify_telegram وpg_cron بديلان يسجّلان فقط.
// المطلوب (قرار المالك 2026-12-12): لا تنبيه قبل التفعيل الصريح؛ 3 أعطال متتالية ⇒ تنبيه واحد؛ أكثر من 10
// دقائق بلا مزامنة ناجحة ⇒ تنبيه واحد؛ أول نجاح بعد تنبيه ⇒ رسالة عودة واحدة؛ لا تكرار؛ لا تنبيه حين لا يكون
// المجال على الإداري؛ مؤشر آخر مزامنة للموظفين وحدهم؛ خطأ التنبيه لا يُفشل كتابة الحالة؛ التراجع يزيل كل شيء.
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
const apply41 = readFileSync("supabase/proposed/41-edari-invoices-sync-alerts.sql", "utf8");
const rollback41 = readFileSync("supabase/proposed/41-edari-invoices-sync-alerts-rollback.sql", "utf8");

test("41 مقترحة لا هجرة مطبّقة آلياً، تبدأ معطّلة، ولا تحذف ولا تعدّل تقارير", () => {
  assert.ok(!existsSync("supabase/migrations/41-edari-invoices-sync-alerts.sql"));
  const code = apply41.replace(/^\s*--.*$/gm, "");
  assert.match(code, /values \('invoices', 'edari', false\)/);
  assert.doesNotMatch(code, /\b(delete\s+from|update)\s+public\.(inventory_reports|accounting_provider_status|accounting_provider_modes)\b/i);
  assert.doesNotMatch(code, /\bdrop\s+(table|function)\b/i);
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
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "syncalert-"));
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
  const jwt = (sub, role) => `\\o /dev/null\nset role authenticated; select set_config('request.jwt.claims', '{"sub":"${sub}","app_metadata":{"role":"${role}"}}', false);\n\\o\n`;
  const STAFF = jwt("00000000-0000-0000-0000-00000000000b", "staff");
  const PLAIN = jwt("00000000-0000-0000-0000-00000000000d", "inventory_counter");
  // كتابة حالة كما يكتبها العامل عبر accounting_provider_report_status (المنطق نفسه: coalesce لـ last_sync_at).
  const status = (connection, syncAt = null, err = null) => sql(`
    insert into public.accounting_provider_status as s (domain, provider, connection, last_sync_at, last_error_at, last_error, updated_at)
    values ('invoices', 'edari', '${connection}', ${syncAt ? `'${syncAt}'::timestamptz` : "null"}, ${err ? "now()" : "null"}, ${err ? `'${err}'` : "null"}, now())
    on conflict (domain, provider) do update set connection = excluded.connection,
      last_sync_at = coalesce(excluded.last_sync_at, s.last_sync_at), last_error_at = coalesce(excluded.last_error_at, s.last_error_at),
      last_error = coalesce(excluded.last_error, s.last_error), updated_at = now();`);
  const sent = (kind) => Number(sql(`select count(*) from public.tg_log where dedupe_key like 'edari-sync:${kind}:%';`));
  const enable = (on) => sql(`update public.accounting_sync_alert_state set enabled = ${on} where domain = 'invoices' and provider = 'edari';`);
  const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
  try {
    spawnSync("mkdir", ["-p", sock]);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, `initdb: ${r.stderr}`);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, `pg_ctl start: ${r.stderr}`);
    started = true;
    sql(`
      create role anon nologin; create role authenticated nologin;
      grant usage on schema public to anon, authenticated;
      alter default privileges in schema public grant execute on functions to anon, authenticated;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      create schema auth; grant usage on schema auth to anon, authenticated;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      grant execute on all functions in schema auth to anon, authenticated;
      create function public.is_staff() returns boolean language sql stable as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) in ('owner', 'staff') $$;
      create schema cron;
      create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text);
      create function cron.schedule(p_name text, p_schedule text, p_command text) returns bigint language sql as
        $$ insert into cron.job (jobname, schedule, command) values (p_name, p_schedule, p_command) returning jobid $$;
      create function cron.unschedule(p_jobid bigint) returns boolean language sql as $$ delete from cron.job where jobid = p_jobid returning true $$;
      create table public.accounting_provider_modes (domain text primary key, primary_provider text not null);
      insert into public.accounting_provider_modes values ('invoices', 'edari'), ('stock', 'ameen');
      create table public.accounting_provider_status (domain text not null, provider text not null, connection text not null,
        last_sync_at timestamptz, last_source_txn_at timestamptz, last_error_at timestamptz, last_error text,
        frozen_since timestamptz, diff_count integer, updated_at timestamptz not null default now(), primary key (domain, provider));
      alter table public.accounting_provider_status enable row level security;
      create table public.tg_log (id bigserial primary key, event_type text, message text, dedupe_key text, at timestamptz default now());
      create function public.notify_telegram(p_event_type text, p_message text, p_dedupe_key text default null, p_dedupe_minutes integer default 60, p_reply_markup jsonb default null)
        returns void language plpgsql security definer as $$
      begin
        if current_setting('test.tg_fail', true) = 'on' then raise exception 'telegram outbox down'; end if;
        insert into public.tg_log (event_type, message, dedupe_key) values (p_event_type, p_message, p_dedupe_key);
      end $$;
      insert into public.accounting_provider_status (domain, provider, connection, last_sync_at) values ('invoices', 'edari', 'ok', '2026-12-12T10:20:40Z');
    `);

    sql(apply41);
    test("بعد 41: معطّلة، cron مسجّل، الإصدار مسجّل، وإعادة التطبيق يرفضها الحارس", () => {
      assert.equal(sql("select enabled from public.accounting_sync_alert_state where domain = 'invoices';"), "f");
      assert.equal(sql("select schedule || ' ' || command from cron.job where jobname = 'accounting-sync-watchdog';"), "* * * * * select public.accounting_sync_watchdog(10);");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261212120000';"), "1");
      assert.match(sqlError(apply41) || "", /already applied/);
    });
    test("قبل التفعيل: تقرير قديم وأعطال لا تنبّه أبداً", () => {
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "0");
      for (let i = 0; i < 4; i += 1) status("error", null, "snapshot failed");
      assert.equal(sql("select count(*) from public.tg_log;"), "0");
    });
    enable(true);
    sql("update public.accounting_sync_alert_state set consecutive_failures = 0, failing_since = null;");
    status("ok", minutesAgo(1));
    test("عطلان لا ينبّهان، الثالث ينبّه مرة واحدة، والرابع والخامس بلا تكرار", () => {
      status("error", null, "edari server down"); status("error", null, "edari server down");
      assert.equal(sent("fail"), 0);
      status("error", null, "edari server down");
      assert.equal(sent("fail"), 1);
      assert.match(sql("select message from public.tg_log order by id desc limit 1;"), /3 مرات متتالية[\s\S]*edari server down/);
      status("error", null, "edari server down"); status("error", null, "edari server down");
      assert.equal(sent("fail"), 1);
      assert.equal(sql("select consecutive_failures from public.accounting_sync_alert_state;"), "5");
    });
    test("أول نجاح بعد التنبيه ⇒ رسالة عودة واحدة وتصفير العدّاد؛ نجاح بلا تقدّم الوقت لا يرسل شيئاً", () => {
      status("ok", minutesAgo(0));
      assert.equal(sent("back"), 1);
      assert.equal(sql("select consecutive_failures || ':' || (failure_alerted_at is null) from public.accounting_sync_alert_state;"), "0:true");
      status("ok", null);
      status("ok", minutesAgo(0));
      assert.equal(sent("back"), 1, "no second recovery");
    });
    test("نجاح يقطع السلسلة: عطلان ثم نجاح ثم عطلان ⇒ لا تنبيه", () => {
      status("error", null, "x"); status("error", null, "x");
      status("ok", minutesAgo(0));
      status("error", null, "x"); status("error", null, "x");
      assert.equal(sent("fail"), 1);
    });
    status("ok", minutesAgo(0));
    test("المراقب: مزامنة حديثة لا تنبّه؛ أقدم من 10 دقائق ⇒ تنبيه واحد فقط مهما تكرر", () => {
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "0");
      sql(`update public.accounting_provider_status set last_sync_at = '${minutesAgo(11)}' where domain = 'invoices';`);
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "1");
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "0");
      assert.equal(sent("stale"), 1);
      assert.match(sql("select message from public.tg_log where dedupe_key like 'edari-sync:stale:%';"), /منذ أكثر من 10 دقائق/);
    });
    test("عودة بعد تنبيه التأخر ⇒ رسالة عودة، ثم تأخر جديد ⇒ تنبيه جديد", () => {
      const before = sent("back");
      status("ok", minutesAgo(0));
      assert.equal(sent("back"), before + 1);
      sql(`update public.accounting_provider_status set last_sync_at = '${minutesAgo(12)}' where domain = 'invoices';`);
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "1");
      assert.equal(sent("stale"), 2);
      status("ok", minutesAgo(0));
    });
    test("المجال ليس على الإداري ⇒ لا تنبيه", () => {
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'invoices';");
      const total = Number(sql("select count(*) from public.tg_log;"));
      for (let i = 0; i < 3; i += 1) status("error", null, "x");
      sql(`update public.accounting_provider_status set last_sync_at = '${minutesAgo(30)}' where domain = 'invoices';`);
      assert.equal(sql("select public.accounting_sync_watchdog(10);"), "0");
      assert.equal(Number(sql("select count(*) from public.tg_log;")), total);
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'invoices';");
      status("ok", minutesAgo(0));
    });
    test("عطل في صندوق تيليغرام لا يُفشل كتابة الحالة من العامل", () => {
      sql("update public.accounting_sync_alert_state set consecutive_failures = 2, failure_alerted_at = null, failing_since = now();");
      assert.equal(sqlError("set test.tg_fail = 'on';\n" + `insert into public.accounting_provider_status as s (domain, provider, connection, last_error, updated_at) values ('invoices', 'edari', 'error', 'boom', now()) on conflict (domain, provider) do update set connection = excluded.connection, updated_at = now();`), null);
      assert.equal(sql("select connection from public.accounting_provider_status where domain = 'invoices';"), "error");
      status("ok", minutesAgo(0));
    });
    test("مؤشر آخر مزامنة: الموظف يقرؤه، غير الموظف null، وanon لا ينفّذ", () => {
      const v = JSON.parse(sql(`${STAFF}select public.accounting_invoices_sync_status();`));
      assert.equal(v.provider, "edari");
      assert.equal(v.connection, "ok");
      assert.ok(Date.now() - Date.parse(v.lastSyncAt) < 5 * 60000);
      assert.equal(sql(`${PLAIN}select coalesce(public.accounting_invoices_sync_status()::text, 'NULL');`), "NULL");
      assert.match(sqlError("set role anon; select public.accounting_invoices_sync_status();") || "", /permission denied/);
      assert.match(sqlError(`${STAFF}select public.accounting_sync_watchdog(10);`) || "", /permission denied/);
      assert.match(sqlError(`${STAFF}select * from public.accounting_sync_alert_state;`) || "", /permission denied/);
    });
    test("التراجع يزيل المهمة والـtrigger والدوال والجدول، والحالة نفسها باقية", () => {
      sql(rollback41);
      assert.equal(sql("select count(*) from cron.job where jobname = 'accounting-sync-watchdog';"), "0");
      assert.equal(sql("select count(*) from pg_trigger where tgname = 'accounting_sync_alert_on_status';"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname like 'accounting_sync_%' or proname = 'accounting_invoices_sync_status';"), "0");
      assert.equal(sql("select coalesce(to_regclass('public.accounting_sync_alert_state')::text, 'none');"), "none");
      assert.equal(sql("select count(*) from public.accounting_provider_status;"), "1");
      status("error", null, "after rollback");
      assert.match(sqlError(rollback41) || "", /not registered/);
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-edari-sync-alerts-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-edari-sync-alerts-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-edari-sync-alerts-sql: OK");
