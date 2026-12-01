// ============================================================================
// فحص Migration 32 المقترحة (التحكم بمزوّد المحاسبة لكل مجال) على Postgres مؤقت.
//
// يشغّل الملف الحقيقي supabase/proposed/32-accounting-provider-control.sql في
// قاعدة مؤقتة معزولة (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج)،
// ثم يثبت بالتنفيذ:
//   * البذر = الإنتاج اليوم: 13 مجالاً كلها على الأمين بلا ظل.
//   * لا ظهور للإداري (primary أو shadow) ما دامت وسيلته الرسمية غير متحقق منها.
//   * المُصدِرات لا تعمل في الظل وتتبع مزوّد الفواتير.
//   * قفل الكتابة: الهدف النشط وحده، دورة واحدة.
//   * دفتر المُصدِرات: نفس المستند لا يُصدَر مرتين، ولو بطلبين متوازيين فعلاً.
//   * طلب التبديل لا يبدّل شيئاً؛ القرار يطبّق مع سطر تدقيق، والرفض لا يغيّر شيئاً.
//   * غير المالك (و anon) لا يقرأ ولا يكتب.
//   * التراجع يحذف كل شيء ويُعاد التطبيق نظيفاً.
// Postgres غائب محلياً ⇒ تخطٍّ صريح؛ وفي CI غيابه فشل.
// ============================================================================

import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import assert from "node:assert/strict";

const migration = readFileSync(new URL("../supabase/proposed/32-accounting-provider-control.sql", import.meta.url), "utf8");
const rollback = readFileSync(new URL("../supabase/proposed/32-accounting-provider-control-rollback.sql", import.meta.url), "utf8");

const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

// ── فحوص ثابتة ───────────────────────────────────────────────────────────────
test("الهجرة لا تلمس أي جدول قائم ولا الأمين", () => {
  const code = migration.replace(/^\s*--.*$/gm, "");
  const touched = [...code.matchAll(/\b(?:alter|drop|update|delete\s+from|insert\s+into)\s+(?:table\s+)?public\.([a-z_%]+)/gi)]
    .map((m) => m[1]).filter((t) => !t.startsWith("accounting_") && t !== "%I");
  assert.deepEqual(touched, [], "الهجرة تلمس جداول خارج accounting_*");
  assert.ok(!/approved_price_items|inventory_reports|telegram_outbox|customer_requests/.test(code), "الهجرة تذكر جداول إنتاج قائمة");
});
test("الهجرة محاطة بمعاملة وحارس تطبيق مكرر", () => {
  assert.match(migration, /^begin;/m);
  assert.match(migration, /^commit;/m);
  assert.match(migration, /migration 32 guard: already applied/);
});
test("لا دالة تعدّل وسيلة الإداري الرسمية", () => {
  assert.doesNotMatch(migration, /update\s+public\.accounting_provider_edari_access/i);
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
  await runDbTests();
}

async function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "acctp-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  const run = (b, args) => spawnSync(bin(b), args, { encoding: "utf8", env });
  const psqlArgs = (file) => ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", file];
  let started = false;
  let n = 0;
  const sql = (text) => {
    const file = path.join(work, `q${++n}.sql`);
    writeFileSync(file, text);
    const out = run("psql", psqlArgs(file));
    if (out.status !== 0) throw new Error(`psql: ${out.stderr.trim()}`);
    return out.stdout.trim();
  };
  const sqlError = (text) => {
    try { sql(text); } catch (e) { return e.message; }
    return null;
  };
  const OWNER = `set role authenticated; select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000a","email":"owner@test.invalid","app_metadata":{"role":"owner"}}', false);`;
  const STAFF = `set role authenticated; select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000b","email":"staff@test.invalid","app_metadata":{"role":"staff"}}', false);`;
  const asOwner = (q) => sql(`\\o /dev/null\n${OWNER}\n\\o\n${q}`);
  const asStaffErr = (q) => sqlError(`\\o /dev/null\n${STAFF}\n\\o\n${q}`);
  const asAnonErr = (q) => sqlError(`set role anon;\n${q}`);
  try {
    spawnSync("mkdir", ["-p", sock]);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, `initdb: ${r.stderr}`);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, `pg_ctl start: ${r.stderr}`);
    started = true;

    sql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      create schema auth; grant usage on schema auth to anon, authenticated, service_role;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
      grant execute on all functions in schema auth to anon, authenticated, service_role;
      create function public.is_owner() returns boolean language sql stable security invoker set search_path = public, pg_temp as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) = 'owner' $$;
      grant execute on function public.is_owner() to anon, authenticated;
    `);
    sql(migration);

    test("البذر: 13 مجالاً على الأمين بلا ظل، والإداري غير متحقق منه", () => {
      assert.equal(asOwner("select count(*) from accounting_provider_modes where primary_provider='ameen' and shadow_provider is null;"), "13");
      assert.equal(asOwner("select read_verified::text || write_verified::text from accounting_provider_edari_access;"), "falsefalse");
    });
    test("إعادة التطبيق يرفضها الحارس", () => {
      assert.match(sqlError(migration) || "", /already applied/);
    });
    test("غير المالك و anon لا يقرؤون ولا يكتبون", () => {
      assert.equal(sql(`\\o /dev/null\n${STAFF}\n\\o\nselect count(*) from accounting_provider_modes;`), "0");
      assert.match(asStaffErr("select accounting_provider_request_switch('stock','ameen');") || "", /not_allowed/);
      assert.match(asAnonErr("select count(*) from accounting_provider_modes;") || "", /permission denied/);
      assert.match(asAnonErr("select accounting_emitter_claim('print_auto','ameen','invoice','x','token-anon-1');") || "", /permission denied/);
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nupdate accounting_provider_modes set primary_provider='off' where domain='site';`) || "", /permission denied/);
    });
    test("الإداري مرفوض في primary وshadow حتى بقرار مالك (وسيلة رسمية غير متحقق منها)", () => {
      const id = asOwner("select accounting_provider_request_switch('stock','ameen','edari');");
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_resolve_switch(${id}, true);`) || "", /edari_read_unverified/);
      assert.equal(asOwner("select shadow_provider is null from accounting_provider_modes where domain='stock';"), "t");
      assert.equal(asOwner(`select status from accounting_provider_switch_requests where id=${id};`), "pending");
      asOwner(`select accounting_provider_resolve_switch(${id}, false, '["edari_read_unverified"]');`);
    });
    test("المُصدِر لا يعمل في الظل ولا يخالف مزوّد الفواتير", () => {
      const a = asOwner("select accounting_provider_request_switch('print_auto','ameen','edari');");
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_resolve_switch(${a}, true);`) || "", /check constraint|edari_read_unverified/);
      asOwner(`select accounting_provider_resolve_switch(${a}, false);`);
      const b = asOwner("select accounting_provider_request_switch('invoices','off');");
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_resolve_switch(${b}, true);`) || "", /emitter_mismatch/);
      asOwner(`select accounting_provider_resolve_switch(${b}, false);`);
    });
    test("طلب معلّق واحد لكل مجال، والقبول يطبّق مع تدقيق", () => {
      const id = asOwner("select accounting_provider_request_switch('archive','off',null,null,'اختبار');");
      assert.ok(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_request_switch('archive','ameen');`));
      assert.match(asOwner(`select accounting_provider_resolve_switch(${id}, true);`), /applied/);
      assert.equal(asOwner("select primary_provider from accounting_provider_modes where domain='archive';"), "off");
      assert.equal(asOwner("select count(*) from accounting_provider_modes_audit where domain='archive';"), "1");
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_resolve_switch(${id}, true);`) || "", /request_not_pending/);
      assert.match(asOwner("select accounting_emitter_claim('archive','ameen','invoice','doc-1','token-off-001');"), /emitter_off/);
      const back = asOwner("select accounting_provider_request_switch('archive','ameen');");
      asOwner(`select accounting_provider_resolve_switch(${back}, true);`);
    });
    test("قفل الكتابة: الهدف النشط وحده ودورة واحدة", () => {
      assert.match(asOwner("select accounting_provider_acquire_write_lease('prices_write','edari','token-edari-1');"), /not_active_target/);
      assert.match(asOwner("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-1');"), /"granted": true/);
      assert.match(asOwner("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-2');"), /held_by_other_run/);
      assert.match(asOwner("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-1');"), /"granted": true/);
      assert.equal(asOwner("select accounting_provider_release_write_lease('prices_write','token-ameen-1');"), "t");
      assert.match(asOwner("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-2');"), /"granted": true/);
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_acquire_write_lease('stock','ameen','token-ameen-3');`) || "", /not_a_write_domain/);
    });
    test("دفتر المُصدِرات: مطالبة ثم تأكيد ⇒ مرة واحدة لكل مستند، ومستند المزوّد غير النشط لا يُصدَر", () => {
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-A','token-a-0001');"), /"emit": true/);
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','doc-a','token-b-0001');"), /in_progress/);
      assert.equal(asOwner("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-A','token-b-0001', true);"), "token_mismatch");
      assert.equal(asOwner("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-A','token-a-0001', true);"), "confirmed");
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','doc-a','token-c-0001');"), /already_emitted/);
      assert.match(asOwner("select accounting_emitter_claim('archive','ameen','invoice','DOC-A','token-d-0001');"), /"emit": true/);
      assert.match(asOwner("select accounting_emitter_claim('print_auto','edari','invoice','E-1','token-e-0001');"), /suppress_inactive_provider/);
    });
    test("فشل الأثر ⇒ تحرير المطالبة، فتُعاد المحاولة ولا يضيع المستند", () => {
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-F','token-f-0001');"), /"emit": true/);
      assert.equal(asOwner("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-F','token-f-0001', false);"), "released");
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-F','token-f-0002');"), /"emit": true/);
    });
    test("مطالبة عامل مات قبل التأكيد تُستعاد بعد المهلة، لا قبلها", () => {
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-S','token-s-0001');"), /"emit": true/);
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-S','token-s-0002', null, 60);"), /in_progress/);
      sql("update accounting_emitter_ledger set claimed_at = now() - interval '2 minutes' where doc_id = 'doc-s';");
      assert.match(asOwner("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-S','token-s-0002', null, 60);"), /reclaimed_stale/);
      assert.equal(asOwner("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-S','token-s-0001', true);"), "token_mismatch");
    });

    // تزامن حقيقي: 8 عمليات psql متوازية تطالب بنفس المستند.
    const claimFile = path.join(work, "claim.sql");
    writeFileSync(claimFile, `\\o /dev/null\n${OWNER}\n\\o\nselect (accounting_emitter_claim('print_auto','ameen','invoice','RACE-1', 'token-race-' || pg_backend_pid()))->>'emit';`);
    const outs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const p = spawn(bin("psql"), psqlArgs(claimFile), { env });
      let o = "";
      p.stdout.on("data", (d) => { o += d; });
      p.on("close", () => resolve(o.trim()));
    })));
    test("8 مطالبات متوازية بنفس المستند ⇒ إصدار واحد فقط", () => {
      assert.equal(outs.filter((o) => o === "true").length, 1, outs.join(","));
      assert.equal(outs.filter((o) => o === "false").length, 7);
    });

    // تزامن حقيقي على قفل الكتابة: 8 عمليات تبدأ معاً على قفل غائب (أول استحواذ).
    sql("delete from accounting_write_leases where domain = 'prices_write';");
    const leaseFile = path.join(work, "lease.sql");
    const startAt = new Date(Date.now() + 1500).toISOString();
    writeFileSync(leaseFile, `\\o /dev/null\n${OWNER}\nselect pg_sleep(greatest(0, extract(epoch from ('${startAt}'::timestamptz - clock_timestamp()))));\n\\o\nselect (accounting_provider_acquire_write_lease('prices_write','ameen', 'lease-race-' || pg_backend_pid()))->>'granted';`);
    const leaseOuts = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const p = spawn(bin("psql"), psqlArgs(leaseFile), { env });
      let o = "";
      p.stdout.on("data", (d) => { o += d; });
      p.on("close", () => resolve(o.trim()));
    })));
    test("8 استحواذات متوازية على قفل غائب ⇒ كاتب واحد فقط، والقفل باسمه", () => {
      assert.equal(leaseOuts.filter((o) => o === "true").length, 1, leaseOuts.join(","));
      assert.equal(leaseOuts.filter((o) => o === "false").length, 7);
      assert.equal(sql("select count(*) from accounting_write_leases where domain = 'prices_write';"), "1");
    });

    test("حالة المزوّد تُحدَّث دون مسح القيم السابقة", () => {
      asOwner("select accounting_provider_report_status('stock','ameen','ok', now(), '2026-12-01T10:00:00Z');");
      asOwner("select accounting_provider_report_status('stock','ameen','error', null, null, 'timeout');");
      assert.equal(asOwner("select connection || '|' || (last_source_txn_at is not null)::text || '|' || last_error from accounting_provider_status where domain='stock' and provider='ameen';"), "error|true|timeout");
    });
    test("نتائج المقارن مرفوضة لمجال بلا ظل", () => {
      assert.match(sqlError(`\\o /dev/null\n${OWNER}\n\\o\nselect accounting_shadow_record_run('stock', 0, '{}', '[]');`) || "", /domain_has_no_shadow/);
    });
    test("التراجع يحذف كل شيء، ثم إعادة التطبيق نظيفة", () => {
      sql(rollback);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace;"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname like 'accounting\\_%';"), "0");
      sql(migration);
      assert.equal(sql("select count(*) from accounting_provider_modes;"), "13");
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-accounting-provider-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-accounting-provider-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-accounting-provider-sql: OK");
