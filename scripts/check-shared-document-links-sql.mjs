#!/usr/bin/env node
// فحص الهجرة المقترحة 40 (صلاحية روابط المستندات المشتركة وإلغاؤها) على قاعدة Postgres مؤقتة معزولة
// (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج). get_shared_document قبل 40 نسخة الإنتاج
// كما قُرئت من pg_proc (2026-12-10). المطلوب: الروابط القائمة تعمل كما هي بعد التطبيق، الإلغاء والصلاحية
// للموظفين وحدهم، الرابط الملغى أو المنتهي لا يُرجع شيئاً، والتراجع يعيد الدالة كما كانت.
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
const apply40 = readFileSync("supabase/proposed/40-shared-document-expiry-revoke.sql", "utf8");
const rollback40 = readFileSync("supabase/proposed/40-shared-document-expiry-revoke-rollback.sql", "utf8");

test("40 مقترحة لا هجرة مطبّقة آلياً، ولا صلاحية افتراضية للروابط الجديدة", () => {
  assert.ok(!existsSync("supabase/migrations/40-shared-document-expiry-revoke.sql"));
  assert.doesNotMatch(apply40, /alter column expires_at set default|expires_at\s+timestamptz\s+(not null|default)/i);
  assert.doesNotMatch(apply40.replace(/^\s*--.*$/gm, ""), /\bdelete\s+from\s+public\.shared_documents/i, "لا حذف مستندات");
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

const PROD_FN = `create function public.get_shared_document(p_token text) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $fn$
declare
  v_doc  jsonb;
  v_uuid uuid;
  c_legacy_docs_before constant timestamptz := timestamptz '2026-07-26 00:00:00+00';
  c_legacy_expires_at  constant timestamptz := timestamptz '2026-08-24 00:00:00+00';
begin
  if p_token is null or length(btrim(p_token)) < 10 then
    return null;
  end if;
  begin
    v_uuid := btrim(p_token)::uuid;
  exception when others then
    v_uuid := null;
  end;
  if v_uuid is not null then
    select d.doc into v_doc from public.shared_documents d where d.public_token = v_uuid;
    return v_doc;
  end if;
  if now() >= c_legacy_expires_at then
    return null;
  end if;
  select d.doc into v_doc from public.shared_documents d where d.id = btrim(p_token) and d.created_at < c_legacy_docs_before;
  return v_doc;
end;
$fn$;`;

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
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "shdoc-"));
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
  const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";
  const read = (tok) => sql(`set role anon; select coalesce(public.get_shared_document('${tok}') ->> 'no', 'NULL');`);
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
      create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
      grant execute on all functions in schema auth to anon, authenticated;
      create function public.is_staff() returns boolean language sql stable as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) in ('owner', 'staff') $$;
      create table public.shared_documents (id text primary key, doc jsonb, created_by uuid, created_at timestamptz default now(), public_token uuid not null);
      alter table public.shared_documents enable row level security;
      ${PROD_FN}
      revoke all on function public.get_shared_document(text) from public; grant execute on function public.get_shared_document(text) to anon;
      insert into public.shared_documents (id, doc, public_token) values ('a000000001', '{"no":"A"}', '${A}'), ('b000000002', '{"no":"B"}', '${B}');
    `);

    test("قبل 40: الرابطان يعملان", () => { assert.equal(read(A), "A"); assert.equal(read(B), "B"); });
    sql(apply40);
    test("بعد 40: الروابط القائمة تعمل كما هي، ولا صف تغيّر", () => {
      assert.equal(read(A), "A"); assert.equal(read(B), "B");
      assert.equal(sql("select count(*) from public.shared_documents where expires_at is not null or revoked_at is not null;"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261211090000';"), "1");
    });
    test("إعادة التطبيق يرفضها الحارس", () => assert.match(sqlError(apply40) || "", /already applied/));
    test("anon وغير الموظف لا يلغيان ولا يغيّران الصلاحية", () => {
      assert.match(sqlError(`set role anon; select public.revoke_shared_document('${A}');`) || "", /permission denied/);
      assert.match(sqlError(`${PLAIN}select public.revoke_shared_document('${A}');`) || "", /not allowed/);
      assert.match(sqlError(`${PLAIN}select public.set_shared_document_expiry('${A}', now());`) || "", /not allowed/);
      assert.equal(read(A), "A");
    });
    test("الموظف يلغي رابطاً: لا يُرجع شيئاً، والمستند نفسه باقٍ", () => {
      assert.equal(sql(`${STAFF}select public.revoke_shared_document('${A}');`), "t");
      assert.equal(sql(`${STAFF}select public.revoke_shared_document('${A}');`), "f", "إلغاء مكرر بلا أثر");
      assert.equal(read(A), "NULL");
      assert.equal(sql("select count(*) from public.shared_documents;"), "2");
      assert.equal(sql(`select revoked_by from public.shared_documents where public_token = '${A}';`), "00000000-0000-0000-0000-00000000000b");
    });
    test("الصلاحية: منتهٍ لا يُرجع شيئاً، والتمديد يعيده", () => {
      assert.equal(sql(`${STAFF}select public.set_shared_document_expiry('${B}', now() - interval '1 minute');`), "t");
      assert.equal(read(B), "NULL");
      assert.equal(sql(`${STAFF}select public.set_shared_document_expiry('${B}', now() + interval '1 day');`), "t");
      assert.equal(read(B), "B");
      assert.equal(sql(`${STAFF}select public.set_shared_document_expiry('${A}', now() + interval '1 day');`), "f", "الملغى لا يُعاد بتمديد");
    });
    test("التراجع يعيد الدالة كما كانت، ويحذف الدوال والأعمدة", () => {
      sql(rollback40);
      assert.equal(sql("select count(*) from information_schema.columns where table_name = 'shared_documents' and column_name in ('expires_at', 'revoked_at', 'revoked_by');"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname in ('revoke_shared_document', 'set_shared_document_expiry');"), "0");
      assert.equal(read(A), "A", "التراجع يعيد الرابط الملغى فعّالاً (مذكور في رأس ملف التراجع)");
      assert.match(sqlError(rollback40) || "", /not registered/);
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-shared-document-links-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-shared-document-links-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-shared-document-links-sql: OK");
