#!/usr/bin/env node
// فحص الهجرة المقترحة 51 (متوسط تكلفة المواد من الإداري إلى item_costs) على Postgres مؤقت معزول
// (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج). جسم accounting_edari_publish_report الحي محفوظ حرفياً في
// scripts/fixtures/edari-publish-report-prosrc-797dc2d2.txt (md5 = بصمة الإنتاج بعد 49)، فتُختبر المواضع على النص نفسه.
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
};
const apply51 = readFileSync("supabase/proposed/51-edari-item-costs.sql", "utf8");
const rollback51 = readFileSync("supabase/proposed/51-edari-item-costs-rollback.sql", "utf8");
const LIVE = readFileSync("scripts/fixtures/edari-publish-report-prosrc-797dc2d2.txt", "utf8");
const LIVE_MD5 = "797dc2d27906e10691975f20515ced6f";
const NOTIFY_OLD = "\nbegin\n  perform public.notify_telegram('item_costs', '🧮 تحدّثت تكاليف المواد من الأمين', 'costs', 720);\n  return null;\nend;\n";

test("51 مقترحة: الجسم المحفوظ هو الحي حرفياً، ولا حذف ولا تعديل لأوضاع أو صلاحيات جداول", () => {
  assert.equal(createHash("md5").update(LIVE, "utf8").digest("hex"), LIVE_MD5);
  assert.ok(!existsSync("supabase/migrations/20261214120000_edari_item_costs.sql"));
  const code = apply51.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /^\s*(drop|truncate|alter\s+table)\s/im);
  assert.doesNotMatch(code, /delete\s+from\s+public\.item_costs/i, "لا حذف لصفوف التكلفة");
  assert.doesNotMatch(code, /accounting_provider_modes\s+set|update\s+public\.accounting_provider_modes/i);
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
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "itemcosts-"));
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
  const md5Body = () => sql("select md5(prosrc) from pg_proc where oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;");
  const notifyBody = () => sql("select prosrc from pg_proc where oid = 'public.tg_notify_item_costs()'::regprocedure;");
  const notifyMd5 = () => sql("select md5(prosrc) from pg_proc where oid = 'public.tg_notify_item_costs()'::regprocedure;");
  const AS_WORKER = "\\o /dev/null\nset role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"00000000-0000-0000-0000-0000000000aa\"}', false);\n\\o\n";
  const pub = (kind, domain, payload) => sql(`${AS_WORKER}select public.accounting_edari_publish_report('${domain}', '${kind}', $j$${JSON.stringify(payload)}$j$::jsonb);`);
  const pubError = (kind, domain, payload) => { try { pub(kind, domain, payload); } catch (e) { return e.message; } return null; };
  const today = () => sql("select to_char((now() at time zone 'Asia/Damascus')::date, 'YYYY-MM-DD');");
  const G1 = "00000000-0000-4000-8000-0000000000A1";
  const G2 = "00000000-0000-4000-8000-0000000000B2";
  const G3 = "00000000-0000-4000-8000-0000000000C3";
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
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      insert into supabase_migrations.schema_migrations (version, name) values ('20261213150000', 'edari_item_reports');
      create schema auth; grant usage on schema auth to anon, authenticated;
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'sub', '')::uuid $$;
      grant execute on function auth.uid() to anon, authenticated;
      create function public.accounting_provider_assert_worker() returns void language plpgsql as
        $$ begin if auth.uid() is distinct from '00000000-0000-0000-0000-0000000000aa'::uuid then raise exception 'not_worker' using errcode = '42501'; end if; end $$;
      create table public.accounting_provider_edari_access (id boolean primary key default true, read_verified boolean);
      insert into public.accounting_provider_edari_access values (true, true);
      create table public.accounting_provider_modes (domain text primary key, primary_provider text not null, cutover_at timestamptz);
      insert into public.accounting_provider_modes values ('stock', 'edari', now() - interval '1 day'), ('receivables', 'ameen', null),
        ('reports_profit', 'edari', now() - interval '1 day');
      create table public.inventory_reports (id bigserial primary key, report_date date, source text, summary jsonb, items jsonb,
        created_by uuid, created_at timestamptz default now());
      create unique index inventory_reports_ameen_daily_profit_date_uidx on public.inventory_reports (report_date) where source = 'ameen_daily_profit';
      create table public.daily_movement_reports (id bigserial primary key, report_date date, payload jsonb);
      create table public.item_costs (match_key text primary key, item_name text, avg_cost numeric, currency text, updated_at timestamptz, item_guid text);
      create table public.notified (event text, msg text);
      create function public.notify_telegram(e text, m text, k text, w int) returns void language sql as $$ insert into public.notified values (e, m) $$;
      create function public.tg_notify_item_costs() returns trigger language plpgsql security definer set search_path = public as $q$${NOTIFY_OLD}$q$;
      create trigger trg_notify_item_costs after insert or update on public.item_costs for each statement execute function public.tg_notify_item_costs();
      revoke execute on function public.tg_notify_item_costs() from public;
      insert into public.item_costs values ('${G1}', 'ماستر طويل', 7.283, '$', '2026-12-14T12:11:50Z', '${G1}'),
        ('${G2}', 'ماستر كوين', 7.58, '$', '2026-12-14T12:11:50Z', '${G2}'),
        ('${G3}', 'مادة أمين بلا إداري', 6.72, '$', '2026-12-14T12:11:50Z', '${G3}');
    `);
    sql(`create function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb)
      returns jsonb language plpgsql security definer set search_path = '' as $body$${LIVE}$body$;
      revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
      grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;
      grant select, insert, update, delete on all tables in schema public to postgres;`);
    const D = today();
    const good = () => ({ report_date: D, summary: { source: "edari_item_costs", provider: "edari", payloadVersion: 1, currency: "$", item_count: 3 },
      items: [{ itemGuid: G1, name: "ماستر طويل", avgCost: 7.289 }, { itemGuid: G2, name: "ماستر كوين", avgCost: 7.549 }, { itemGuid: "edari-item:104", name: "مادة إداري", avgCost: 31.25 }] });

    test("قبل 51: الجسم بصمة الإنتاج، وitem_costs نوع مجهول", () => {
      assert.equal(md5Body(), LIVE_MD5);
      assert.match(pubError("item_costs", "stock", good()) || "", /unknown_kind/);
    });

    sql(apply51);
    test("بعد 51: الإصدار مسجّل، نص الإشعار بلا «من الأمين»، وإعادة التطبيق يرفضها الحارس", () => {
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261214120000';"), "1");
      assert.ok(!notifyBody().includes("من الأمين"));
      assert.ok(notifyBody().includes("🧮 تحدّثت تكاليف المواد"));
      assert.match(sqlError(apply51) || "", /already registered/);
      assert.equal(sql("select has_function_privilege('anon', 'public.accounting_edari_publish_report(text,text,jsonb)', 'execute');"), "f");
    });
    test("النشر: الصفان القائمان يُحدَّثان بمفتاحهما (لا صف مكرر)، وصف جديد للمادة غير المربوطة، ومادة الأمين وحدها لا تُمس", () => {
      sql("delete from public.notified;");
      const res = JSON.parse(pub("item_costs", "stock", good()));
      assert.equal(res.table, "item_costs");
      assert.equal(res.upserted, 3);
      assert.equal(sql("select count(*) from public.item_costs;"), "4");
      assert.equal(sql(`select avg_cost from public.item_costs where match_key = '${G1}';`), "7.289");
      assert.equal(sql("select item_guid || '|' || avg_cost || '|' || currency from public.item_costs where match_key = 'edari-item:104';"), "edari-item:104|31.250|$");
      assert.equal(sql(`select avg_cost || '|' || to_char(updated_at at time zone 'UTC', 'HH24:MI') from public.item_costs where match_key = '${G3}';`), "6.72|12:11");
      assert.equal(sql("select count(*) from public.inventory_reports;"), "0", "لا تقرير في inventory_reports");
      assert.equal(sql("select count(*) from public.notified where msg like '%من الأمين%';"), "0");
      // upsert يطلق trigger الجملة للإدراج والتحديث معاً (كما في رفع الأمين عبر PostgREST)؛ notify_telegram يجمعهما بمفتاح costs.
      assert.equal(sql("select count(distinct msg) from public.notified;"), "1", "رسالة واحدة بنص واحد");
    });
    test("الرفض: مفتاح بحروف صغيرة أو مكرر أو بلا اسم أو تكلفة سالبة أو مصدر آخر أو قائمة فارغة أو مجال خاطئ", () => {
      const bad = (mut) => { const p = good(); mut(p); return pubError("item_costs", "stock", p) || ""; };
      assert.match(bad((p) => { p.items[0].itemGuid = G1.toLowerCase(); }), /bad_payload/);
      assert.match(bad((p) => { p.items[1].itemGuid = G1; }), /unique/);
      assert.match(bad((p) => { p.items[0].name = ""; }), /bad_payload/);
      assert.match(bad((p) => { p.items[0].avgCost = -1; }), /bad_payload/);
      assert.match(bad((p) => { p.items[0].avgCost = "7"; }), /bad_payload/);
      assert.match(bad((p) => { p.summary.source = "ameen"; }), /bad_payload/);
      assert.match(bad((p) => { p.summary.currency = "SYP"; }), /bad_payload/);
      assert.match(bad((p) => { p.items = []; }), /bad_payload/);
      assert.match(pubError("item_costs", "reports_profit", good()) || "", /kind_domain_mismatch/);
      assert.equal(sql(`select avg_cost from public.item_costs where match_key = '${G1}';`), "7.289", "الرفض لا يكتب شيئاً");
    });
    test("المجال على الأمين ⇒ domain_not_edari، وغير العامل ⇒ not_worker", () => {
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'stock';");
      assert.match(pubError("item_costs", "stock", good()) || "", /domain_not_edari/);
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'stock';");
      assert.match(sqlError(`set role authenticated; select public.accounting_edari_publish_report('stock', 'item_costs', '{}'::jsonb);`) || "", /not_worker/);
    });
    test("الأنواع الأخرى لم تتغيّر: stock وdaily_profit إلى inventory_reports كما كانا", () => {
      const st = JSON.parse(pub("stock", "stock", { report_date: D, summary: { source: "ameen_sql_agent" }, items: [{ key: "x" }] }));
      assert.equal(st.table, "inventory_reports");
      assert.equal(st.source, "ameen_sql_agent");
      const pr = JSON.parse(pub("daily_profit", "reports_profit", { report_date: D, summary: { report_date: D, net_profit: 1, sales_gross: 2 }, items: [] }));
      assert.equal(pr.source, "ameen_daily_profit");
    });
    test("التراجع يعيد الجسم إلى بصمة الإنتاج ونص الإشعار حرفياً، ولا يمسّ صفوف item_costs، ويرفض الجلسة المشتركة", () => {
      assert.match(sqlError(apply51 + "\n" + rollback51) || "", /already registered/);
      const rows = sql("select string_agg(match_key || '=' || avg_cost, ',' order by match_key) from public.item_costs;");
      sql(rollback51);
      assert.equal(md5Body(), LIVE_MD5);
      assert.equal(notifyMd5(), createHash("md5").update(NOTIFY_OLD, "utf8").digest("hex"));
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261214120000';"), "0");
      assert.equal(sql("select string_agg(match_key || '=' || avg_cost, ',' order by match_key) from public.item_costs;"), rows);
      assert.match(pubError("item_costs", "stock", good()) || "", /unknown_kind/);
      sql(apply51);
      assert.notEqual(md5Body(), LIVE_MD5, "التطبيق بعد التراجع يعمل");
    });
  } catch (e) {
    failed += 1;
    results.push(`  ❌ إعداد Postgres: ${e && e.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("الهجرة 51 — تكلفة المواد من الإداري:");
for (const line of results) console.log(line);
if (failed) { console.error(`❌ ${failed} فشل`); process.exit(1); }
console.log("✓ الهجرة 51");
