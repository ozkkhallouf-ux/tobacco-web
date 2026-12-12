#!/usr/bin/env node
// فحص الهجرة المقترحة 41 (مراقبة مزامنة فواتير الإداري وتنبيهات تيليغرام) على قاعدة Postgres مؤقتة معزولة
// (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج). notify_telegram بديل يلتقط الرسائل في جدول.
// المطلوب: ثلاثة أعطال متتالية ⇒ تنبيه واحد، عشر دقائق بلا نجاح ⇒ تنبيه واحد، العودة ⇒ إشعار واحد،
// لا تكرار، لا شيء إن كان الأمين هو المزوّد، فشل الإرسال لا يسجّل حالة (يعاد لاحقاً)، والتراجع نظيف.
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
const APPLY = "supabase/proposed/41-edari-invoices-sync-monitor.sql";
const ROLLBACK = "supabase/proposed/41-edari-invoices-sync-monitor-rollback.sql";
const apply41 = readFileSync(APPLY, "utf8");
const rollback41 = readFileSync(ROLLBACK, "utf8");
const code = (s) => s.replace(/^\s*--.*$/gm, "");

test("41 مقترحة لا هجرة مطبّقة آلياً، ونسخة فريدة", () => {
  assert.ok(!readdirSync("supabase/migrations").some((f) => f.includes("20261212090000") || f.includes("edari_invoices_sync_monitor")));
  assert.match(apply41, /الحالة: \*\*مقترح، غير مطبَّق\*\*/);
  assert.match(apply41, /values \('20261212090000', 'edari_invoices_sync_monitor'\)/);
  assert.match(rollback41, /where version = '20261212090000'/);
});

test("41 لا تكتب إلا على جدول المراقبة وسجل الهجرات (لا الأمين ولا الإداري ولا جدول الحالة)", () => {
  const writes = [...code(apply41).matchAll(/\b(insert\s+into|update|delete\s+from)\s+([a-z_]+\.[a-z_]+)/gi)].map((m) => m[2].toLowerCase());
  assert.ok(writes.length > 0);
  for (const t of writes) assert.ok(["private.edari_sync_monitor", "supabase_migrations.schema_migrations"].includes(t), `كتابة غير متوقعة على ${t}`);
  assert.doesNotMatch(code(apply41), /\b(alter|drop)\s+(table|function)\s+public\./i, "لا تعديل لكائنات public القائمة");
  assert.doesNotMatch(code(apply41), /\bgrant\b/i, "لا منح صلاحيات");
});

test("الدوال security definer بمسار بحث فارغ، والتنبيه عبر notify_telegram بمفتاح منع تكرار", () => {
  const defs = code(apply41).match(/security definer[^\n]*/gi) || [];
  assert.equal(defs.length, 2);
  for (const d of defs) assert.match(d, /set search_path = ''/);
  for (const ev of ["edari_sync_failure", "edari_sync_stale", "edari_sync_recovered"]) assert.ok(apply41.includes(`'${ev}'`), ev);
  assert.match(apply41, /c_stale constant interval := interval '10 minutes'/);
  assert.match(apply41, /c_fail_threshold constant integer := 3/);
});

test("التراجع لا يمسّ جدول الحالة ولا بياناته", () => {
  assert.doesNotMatch(code(rollback41), /drop\s+table[^;]*accounting_provider_status/i);
  assert.doesNotMatch(code(rollback41), /delete\s+from\s+public\./i);
  assert.match(rollback41, /rollback 41 guard: migration 41 is not registered/);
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
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "edmon-"));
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
  // T0 ثابت؛ الدقيقة k = T0 + k دقائق. تبليغ العامل = upsert مماثل لـ accounting_provider_report_status.
  const T = (k) => `(timestamptz '2026-12-12 10:00:00+00' + interval '${k} minutes')`;
  const report = (conn, k) => sql(`insert into public.accounting_provider_status (domain, provider, connection, last_sync_at, last_error, updated_at)
      values ('invoices', 'edari', '${conn}', ${conn === "ok" ? T(k) : "null"}, ${conn === "error" ? "'edari read timeout'" : "null"}, now())
      on conflict (domain, provider) do update set connection = excluded.connection,
        last_sync_at = coalesce(excluded.last_sync_at, accounting_provider_status.last_sync_at),
        last_error = excluded.last_error, updated_at = now();`);
  const tick = (k) => sql(`select private.edari_sync_monitor_tick(${T(k)});`);
  const sent = () => sql("select coalesce(string_agg(event_type, ',' order by id), '') from public.tg_capture;");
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
      alter default privileges grant execute on functions to public;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      create table public.accounting_provider_modes (domain text primary key, kind text not null, primary_provider text not null);
      insert into public.accounting_provider_modes values ('invoices', 'read', 'edari'), ('stock', 'read', 'ameen');
      create table public.accounting_provider_status (domain text, provider text, connection text not null default 'unknown',
        last_sync_at timestamptz, last_source_txn_at timestamptz, last_error_at timestamptz, last_error text,
        frozen_since timestamptz, diff_count integer, updated_at timestamptz not null default now(), primary key (domain, provider));
      create table public.tg_capture (id bigserial primary key, event_type text, message text, dedupe_key text, dedupe_minutes int);
      create table public.tg_fail (on_ boolean not null);
      insert into public.tg_fail values (false);
      create function public.notify_telegram(p_event_type text, p_message text, p_dedupe_key text default null, p_dedupe_minutes int default 60)
        returns void language plpgsql as $$
        begin
          if (select on_ from public.tg_fail) then raise exception 'telegram outbox down'; end if;
          insert into public.tg_capture (event_type, message, dedupe_key, dedupe_minutes) values (p_event_type, p_message, p_dedupe_key, p_dedupe_minutes);
        end; $$;
      insert into public.accounting_provider_status (domain, provider, connection, last_sync_at) values ('invoices', 'edari', 'ok', ${T(0)});
    `);

    sql(apply41);
    test("التطبيق: النسخة مسجّلة، جدول المراقبة مبذور بآخر نجاح قائم", () => {
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261212090000';"), "1");
      assert.equal(sql(`select consecutive_failures || ':' || (last_ok_at = ${T(0)}) from private.edari_sync_monitor;`), "0:true");
    });
    test("إعادة التطبيق يرفضها الحارس", () => assert.match(sqlError(apply41) || "", /already applied/));
    test("anon/authenticated لا يقرآن الجدول ولا ينفّذان الدوال", () => {
      assert.match(sqlError("set role anon; select * from private.edari_sync_monitor;") || "", /permission denied/);
      assert.match(sqlError("set role authenticated; select private.edari_sync_monitor_tick();") || "", /permission denied/);
    });
    test("مزامنة سليمة: لا تنبيه", () => { report("ok", 1); assert.equal(tick(1), "ok"); assert.equal(sent(), ""); });
    test("عطلان متتاليان: لا تنبيه؛ الثالث: تنبيه واحد؛ ما بعده: لا تكرار", () => {
      report("error", 2); assert.equal(tick(2), "ok");
      report("error", 3); assert.equal(tick(3), "ok");
      assert.equal(sent(), "");
      report("error", 4); assert.equal(tick(4), "failure_alerted");
      assert.equal(sent(), "edari_sync_failure");
      assert.match(sql("select message from public.tg_capture order by id desc limit 1;"), /3 دورات فاشلة متتالية[\s\S]*edari read timeout/);
      for (let k = 5; k <= 20; k++) { report("error", k); tick(k); }
      assert.equal(sent(), "edari_sync_failure", "لا تنبيه عطل ثانٍ ولا تنبيه تقادم للحادثة نفسها");
    });
    test("العودة: إشعار واحد ثم الحادثة مغلقة", () => {
      report("ok", 21); assert.equal(tick(21), "recovered");
      report("ok", 22); assert.equal(tick(22), "ok");
      assert.equal(sent(), "edari_sync_failure,edari_sync_recovered");
      assert.equal(sql("select count(*) from private.edari_sync_monitor where failure_alerted_at is null and stale_alerted_at is null;"), "1");
    });
    test("نجاح يقطع السلسلة: عطلان، نجاح، عطلان ⇒ لا تنبيه", () => {
      report("error", 23); tick(23); report("error", 24); tick(24);
      report("ok", 25); tick(25);
      report("error", 26); tick(26); report("error", 27); tick(27);
      assert.equal(sent(), "edari_sync_failure,edari_sync_recovered");
      report("ok", 28); tick(28);
    });
    test("توقف العامل (لا تبليغ): لا شيء حتى عشر دقائق، ثم تنبيه تقادم واحد، ثم عودة واحدة", () => {
      assert.equal(tick(38), "ok", "عشر دقائق بالضبط ليست تجاوزاً");
      assert.equal(tick(39), "stale_alerted");
      for (let k = 40; k <= 60; k++) tick(k);
      assert.equal(sent(), "edari_sync_failure,edari_sync_recovered,edari_sync_stale");
      report("ok", 61); assert.equal(tick(61), "recovered");
      assert.equal(sent(), "edari_sync_failure,edari_sync_recovered,edari_sync_stale,edari_sync_recovered");
    });
    test("فشل الإرسال لا يسجّل الحالة: يعاد في الدقيقة التالية مرة واحدة فقط", () => {
      sql("update public.tg_fail set on_ = true;");
      for (let k = 62; k <= 64; k++) report("error", k);
      assert.equal(tick(64), "notify_failed");
      assert.equal(sql("select count(*) from private.edari_sync_monitor where failure_alerted_at is null;"), "1");
      sql("update public.tg_fail set on_ = false;");
      assert.equal(tick(65), "failure_alerted");
      assert.equal(tick(66), "incident_open");
      assert.equal(sql("select count(*) from public.tg_capture where event_type = 'edari_sync_failure';"), "2");
      report("ok", 67); assert.equal(tick(67), "recovered");
    });
    test("تبليغ العامل لا ينكسر حتى لو تعطّل المراقب", () => {
      sql("alter table private.edari_sync_monitor add constraint boom check (consecutive_failures < 0) not valid;");
      report("error", 68);
      assert.equal(sql("select connection from public.accounting_provider_status where domain = 'invoices';"), "error");
      sql("alter table private.edari_sync_monitor drop constraint boom;");
      report("ok", 69); tick(69);
    });
    test("الأمين مزوّداً للفواتير: لا تنبيهات مهما حدث، والمجالات الأخرى لا تُعدّ", () => {
      const before = sent();
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'invoices';");
      for (let k = 70; k <= 75; k++) { report("error", k); assert.equal(tick(k), "inactive"); }
      assert.equal(tick(200), "inactive");
      assert.equal(sent(), before);
      sql("insert into public.accounting_provider_status (domain, provider, connection) values ('stock', 'ameen', 'error');");
      assert.equal(sql("select count(*) from private.edari_sync_monitor;"), "1");
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'invoices';");
    });
    test("التراجع يزيل كل ما أضافته 41 ويُبقي جدول الحالة وبياناته", () => {
      sql(rollback41);
      assert.equal(sql("select count(*) from pg_proc where proname like 'edari_sync_monitor%';"), "0");
      assert.equal(sql("select coalesce(to_regclass('private.edari_sync_monitor')::text, 'none');"), "none");
      assert.equal(sql("select count(*) from pg_trigger where tgname = 'edari_sync_monitor_on_status';"), "0");
      assert.equal(sql("select count(*) from public.accounting_provider_status;"), "2");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261212090000';"), "0");
      report("error", 80);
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

console.log("check-edari-sync-monitor-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-edari-sync-monitor-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-edari-sync-monitor-sql: OK");
