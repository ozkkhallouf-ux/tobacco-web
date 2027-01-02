// ============================================================================
// فحص التحديث التلقائي لملفات PDF بعد إخفاء/إظهار صنف (Migration 72 + pages.yml + generate-pdfs.mjs):
//   1) سكربت verified الحقيقي من pages.yml مع gh وهمي: متى يُتخطّى الفحص الكامل ومتى لا.
//   2) إعادة استعمال ملفات النشرات غير المتغيّرة، ورفض أي ملف لا يطابق بصمته.
//   3) الهجرة 72 على Postgres محلي: طلب واحد لعدة تعديلات، إعادة المحاولة، التنبيه، التراجع.
// بلا أي اتصال بالإنتاج أو GitHub.
// ============================================================================
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
const work = mkdtempSync(path.join(tmpdir(), "ozk-bulletin-rebuild-"));
const results = [];
const step = async (label, fn) => { await fn(); results.push(`  PASS ${label}`); };

try {
// --- 1) بوابة النشر السريع --------------------------------------------------------------
const PAGES = read(".github/workflows/pages.yml");
const lookup = PAGES.match(/id: lookup[\s\S]*?run: \|\n([\s\S]*?)\n\n(?: {2}#[^\n]*\n)* {2}check-shard:/)[1].replace(/^ {10}/gm, "");
const bin = path.join(work, "bin");
mkdirSync(bin);
writeFileSync(path.join(bin, "gh"), `#!/bin/bash
case "$2" in
  *"/runs?head_sha=SHA1&"*) [ "$RUNS" = fail ] && exit 1; echo "$RUNS" | tr ' ' '\\n' ;;
  */runs/*/jobs) id=\${2%/jobs}; id=\${id##*/}; case " $PASSED " in *" $id "*) echo 1;; *) echo 0;; esac ;;
  *) exit 1 ;;
esac
`);
chmodSync(path.join(bin, "gh"), 0o755);
const fakePath = `${bin}${path.delimiter}${process.env.PATH}`;
// تجربة فعلية: bash موجود ويرى gh الوهمي. على Windows بلا Bash (أو Bash لا يرى مسارنا) يُتخطّى
// هذا الجزء وحده بإعلان صريح، وفي CI غيابه فشل لا تخطٍّ.
const probeBash = spawnSync("bash", ["-c", 'echo "$RUNS" | tr " " "\\n" && gh api "x/runs/7/jobs"'], { encoding: "utf8", env: { ...process.env, PATH: fakePath, RUNS: "ok", PASSED: "7" } });
const hasBash = probeBash.status === 0 && probeBash.stdout.trim().split(/\s+/).join(" ") === "ok 1";
if (!hasBash && process.env.CI === "true") throw new Error(`bash مطلوب في CI: ${probeBash.error?.message || probeBash.stderr}`);
const verified = ({ event, runs, passed = "" }) => {
  const output = path.join(work, "out");
  writeFileSync(output, "");
  const r = spawnSync("bash", ["-e", "-c", lookup], { encoding: "utf8", env: { ...process.env, PATH: fakePath, GITHUB_EVENT_NAME: event, GITHUB_SHA: "SHA1", GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: output, RUNS: runs, PASSED: passed } });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(output, "utf8").trim();
};
if (!hasBash) results.push("  SKIP بوابة النشر: bash غير متوفر في هذه البيئة (يُشغَّل إلزامياً في CI)");
else await step("بوابة النشر: تُتخطّى إعادة الفحص فقط حين نجح check على الـcommit نفسه", () => {
  assert.equal(verified({ event: "workflow_dispatch", runs: "11 12", passed: "12" }), "code=true");
  assert.equal(verified({ event: "workflow_run", runs: "11", passed: "11" }), "code=true");
  assert.equal(verified({ event: "push", runs: "11", passed: "11" }), "code=false", "كل push يُفحص كاملاً");
  assert.equal(verified({ event: "workflow_dispatch", runs: "11 12" }), "code=false", "check فاشل أو متخطّى ليس دليلاً");
  assert.equal(verified({ event: "workflow_dispatch", runs: "" }), "code=false");
  assert.equal(verified({ event: "workflow_dispatch", runs: "fail" }), "code=false", "تعذّر القراءة ⇒ فحص كامل");
});
await step("بوابة النشر: deploy لا يعمل بلا فحص ناجح أو إثبات سابق", () => {
  assert.match(PAGES, /\n {2}check-shard:\n {4}name: [^\n]+\n {4}needs: verified\n {4}if: needs\.verified\.outputs\.code != 'true'\n/);
  assert.match(PAGES, /\n {2}check:\n {4}needs: \[verified, check-shard\]\n {4}if: \$\{\{ always\(\) && needs\.verified\.result == 'success' && needs\.verified\.outputs\.code != 'true' \}\}\n/);
  assert.match(PAGES, /\n {2}deploy:\n {4}needs: \[verified, check\]\n/);
  assert.match(PAGES, /!cancelled\(\) && needs\.verified\.result == 'success' &&\s*\(needs\.check\.result == 'success' \|\| \(needs\.check\.result == 'skipped' && needs\.verified\.outputs\.code == 'true'\)\)/);
  assert.match(PAGES, /group: pages\n {2}cancel-in-progress: false/, "النشر الجاري لا يُقطع");
  assert.match(PAGES, /workflow_run\.conclusion == 'success'/);
});
await step("الموقع لا يطلق تحديثاً ثانياً من المتصفح", () => {
  assert.doesNotMatch(read("src/app.js"), /scheduleBulletinRebuild/);
});

// --- 2) إعادة استعمال ملفات PDF -----------------------------------------------------------
await import("../src/ozk-font.js");
await import("../src/bulletin-layout.js");
await import("../src/price-list-template.js");
const T = globalThis.OZKPriceListTemplate;
const site = path.join(work, "site");
mkdirSync(path.join(site, "public/downloads"), { recursive: true });
mkdirSync(path.join(site, "scripts"));
cpSync(path.join(root, "src"), path.join(site, "src"), { recursive: true });
cpSync(path.join(root, "public/fonts"), path.join(site, "public/fonts"), { recursive: true });
cpSync(path.join(root, "scripts/generate-pdfs.mjs"), path.join(site, "scripts/generate-pdfs.mjs"));
cpSync(path.join(root, "package.json"), path.join(site, "package.json"));
symlinkSync(path.join(root, "node_modules"), path.join(site, "node_modules"), "junction");
const downloads = path.join(site, "public/downloads");
const NAMES = ["price-list-usd", "price-list-syp-14050", "price-list-wazari-usd", "price-list-wazari-syp-14050"];
const writePages = (itemsOf) => NAMES.forEach((name) => {
  const groups = [{ name: "مالبورو", items: itemsOf(name).map((item) => ({ name: item, unit: "كرتونة", price: "10.00 $", keys: [item] })) }];
  const markup = T.render({ groups, logoSrc: "", issueDate: "27 كانون الأول 2026", badgeClass: "badge-usd", badgeLabelHtml: "$", unitLabel: "سعر", baseUnit: "كرتونة", tools: { pdfFile: `${name}.pdf` }, theme: "dark" });
  writeFileSync(path.join(downloads, "bulletin-build.json"), JSON.stringify({ readAt: new Date().toISOString() }));
  writeFileSync(path.join(downloads, `${name}.html`), `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"></head><body>${markup}<script type="application/json" data-ozk-bulletin>${JSON.stringify({ groups, baseUnit: "كرتونة" })}</script></body></html>`);
});
const live = path.join(work, "live");
const requests = [];
const cdn = createServer((req, res) => {
  const name = new URL(req.url, "http://x").pathname.slice(1);
  requests.push(name);
  const file = path.join(live, name);
  if (!existsSync(file)) { res.writeHead(404); return res.end(); }
  return res.end(readFileSync(file));
});
await new Promise((done) => cdn.listen(0, "127.0.0.1", done));
const generate = async ({ ok = true } = {}) => {
  requests.length = 0;
  const child = spawn(process.execPath, ["scripts/generate-pdfs.mjs"], { cwd: site, env: { ...process.env, BULLETIN_REUSE_URL: `http://127.0.0.1:${cdn.address().port}` } });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const code = await new Promise((done) => child.on("close", done));
  if (!ok) return { code, log };
  assert.equal(code, 0, log);
  return { printed: (log.match(/✓ price/g) || []).length, reused: (log.match(/= لم تتغيّر/g) || []).length };
};
const publish = () => { rmSync(live, { recursive: true, force: true }); cpSync(downloads, live, { recursive: true }); };
const bytes = (dir, name) => readFileSync(path.join(dir, name)).toString("base64");
try {
  const all = () => ["سيلفر بلو", "احمر"];
  writePages(all);
  await step("أول نشر بلا سجل سابق: تُطبع النشرات الأربع", async () => {
    assert.deepEqual(await generate(), { printed: 4, reused: 0 });
    publish();
  });
  await step("إخفاء صنف في نشرتين: تُطبع النشرتان وحدهما، وبقية الملفات مطابقة بايتاً ببايت", async () => {
    writePages((name) => (name.includes("wazari") ? all() : ["احمر"]));
    assert.deepEqual(await generate(), { printed: 2, reused: 2 });
    for (const suffix of [".pdf", "-light.pdf"]) {
      for (const name of NAMES) {
        const same = bytes(downloads, name + suffix) === bytes(live, name + suffix);
        assert.equal(same, name.includes("wazari"), name + suffix);
      }
    }
    assert.deepEqual(readdirSync(downloads).filter((f) => f.endsWith(".pdf")).sort(), NAMES.flatMap((n) => [`${n}-light.pdf`, `${n}.pdf`]).sort(), "أسماء الملفات والروابط كما هي");
    publish();
  });
  await step("ملف منشور لا يطابق بصمته (كاش قديم) أو مفقود: يُطبع من جديد", async () => {
    writeFileSync(path.join(live, "price-list-wazari-usd.pdf"), "stale");
    rmSync(path.join(live, "price-list-usd-light.pdf"));
    assert.deepEqual(await generate(), { printed: 2, reused: 2 });
  });
  await step("سجل تالف: تُطبع كل النشرات ولا يفشل النشر", async () => {
    publish();
    writeFileSync(path.join(live, "bulletin-build.json"), "<html>");
    assert.deepEqual(await generate(), { printed: 4, reused: 0 });
  });
  await step("حالة أقدم من المنشورة: يتوقف النشر ولا تعود ملفات قديمة فوق أحدث", async () => {
    publish();
    writeFileSync(path.join(downloads, "bulletin-build.json"), JSON.stringify({ readAt: "2020-01-01T00:00:00Z" }));
    const { code, log } = await generate({ ok: false });
    assert.equal(code, 1);
    assert.match(log, /أُوقف النشر/);
  });
  await step("المولّد يسجّل وقت القراءة قبلها، ووقت النسخة المحفوظة إن استعملها", () => {
    const G = read("scripts/generate-price-lists.mjs");
    assert.ok(G.indexOf("let bulletinReadAt = new Date()") < G.indexOf("await fetch("));
    assert.match(G, /hiddenRows = cached\.rows;\s*bulletinReadAt = cached\.savedAt;/);
  });
} finally { cdn.close(); }

// --- 3) الهجرة 72 -----------------------------------------------------------------------
const M72 = read("supabase/proposed/72-bulletin-rebuild-dispatch.sql");
const M73 = read("supabase/proposed/73-bulletin-rebuild-safeupdate.sql");
const code = M72.replace(/--.*$/gm, "");
assert.doesNotMatch(code, /(update|insert\s+into|delete\s+from|alter\s+table)\s+public\./i, "لا كتابة على أي جدول عام");
assert.doesNotMatch(code, /\bgrant\b|create\s+policy/i, "لا صلاحية جديدة");
assert.doesNotMatch(M72, /gh[pousr]_|github_pat_/, "لا رمز داخل الملف");
if (!new Set(["", "localhost", "127.0.0.1", "::1"]).has(String(process.env.PGHOST || "").trim().toLowerCase())) {
  throw new Error("check-bulletin-rebuild: refusing non-local PGHOST");
}
const viaTcp = Boolean(process.env.PGHOST);
const psql = (args, options = {}) => spawnSync(viaTcp ? "psql" : "sudo",
  viaTcp ? ["-X", "-q", ...args] : ["-n", "-u", "postgres", "psql", "-X", "-q", ...args], { encoding: "utf8", ...options });
const probe = psql(["-d", "postgres", "-tAc", "select 1"]);
if (probe.status !== 0) {
  if (process.env.CI === "true" || process.env.PGHOST) throw new Error(probe.stderr || "psql is not available");
  results.push("  SKIP الهجرة 72 (لا Postgres محلي)");
} else {
  const DB = "ozk_bulletin_rebuild";
  const run = (sql, db = DB) => {
    const r = psql(["-d", db, "-v", "ON_ERROR_STOP=1", "-At"], { input: sql });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  };
  run(`drop database if exists ${DB}`, "postgres");
  run(`create database ${DB}`, "postgres");
  try {
    run(`
do $$ declare r text; begin foreach r in array array['anon','authenticated','service_role'] loop
  if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if; end loop; end $$;
create schema auth; create schema private; create schema price_feed_private; create schema supabase_migrations; create schema net; create schema vault; create schema cron;
create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
create function public.is_owner() returns boolean language sql stable as $$ select true $$;
create table public.approved_price_items(item_key text, item_guid text, item_name text, sale_price numeric, unit1_price numeric, unit1_name text, unit2_name text,
  unit2_factor numeric, unit2_price numeric, price_payload jsonb, updated_at timestamptz, notes text, stock_qty numeric, stock_status text, source_synced_at timestamptz);
insert into public.approved_price_items(item_key, item_guid, stock_qty, sale_price) values ('مالبورو', '${"A".repeat(8)}-1111-2222-3333-444444444444', 5, 1), ('احمر', 'edari-item:7', 9, 2), ('نافد', 'edari-item:8', 0, 3);
create table net._http_response(id bigint, status_code int, content text, error_msg text);
create table net.sent(id bigserial, url text, headers jsonb, body jsonb);
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint
  language sql as $$ insert into net.sent(url, headers, body) values ($1, $4, $2) returning id $$;
create function net.http_get(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint
  language sql as $$ insert into net.sent(url, headers) values ($1, $3) returning id $$;
create table vault.decrypted_secrets(name text, decrypted_secret text);
create table cron.job(jobname text, schedule text, command text);
create function cron.schedule(text, text, text) returns bigint language sql as $$ insert into cron.job values ($1,$2,$3) returning 1::bigint $$;
create function cron.unschedule(text) returns boolean language sql as $$ delete from cron.job where jobname = $1 returning true $$;
create table private.alerts(message text);
create function private.notify_telegram_dispatch(text, text, text, integer, jsonb) returns void language sql as $$ insert into private.alerts values ($2) $$;`);
    run(read("supabase/migrations/20260929235655_price_feeds_security_invoker.sql").match(/create or replace function price_feed_private\.available_price_rows[\s\S]*?\$fn\$;/)[0]);
    run(read("supabase/migrations/20261112120000_item_bulletin_visibility.sql"));
    run(read("supabase/proposed/70-bulletin-visibility-edari-items.sql"));
    const prices = () => run("select md5(string_agg(to_jsonb(p)::text, '|' order by item_key)) from public.approved_price_items p");
    const before = prices();
    run(M72);
    run(M73);
    // 73 تعلّم «يحتاج تحديثاً» لتلحق ما ضاع قبلها؛ هنا نبدأ من حالة نظيفة بعد إثبات ذلك.
    assert.equal(run("select dirty_since is not null and last_change_at is not null from private.bulletin_rebuild_state"), "t");
    run("update private.bulletin_rebuild_state set dirty_since = null, last_change_at = null where id");
    const press = (guid, key, hidden) => run(`select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000f1","email":"o@example.invalid"}', false);
      select public.set_item_bulletin_visibility('${guid}', ${hidden}, '${key}', '${key}')`);
    const tick = (seconds) => run(`select private.dispatch_bulletin_rebuild(now() + interval '${seconds} seconds')`);
    const sent = () => Number(run("select count(*) from net.sent where url like '%/dispatches'"));
    const reply = (status) => run(`insert into net._http_response select max(id), ${status}, 'x', null from net.sent where url like '%/dispatches'`);
    // ما يراه الموقع الحي: وقت قراءة النشرة المنشورة، بالثواني من الآن.
    const live72 = (seconds) => run(`insert into net._http_response select probe_id, 200, json_build_object('readAt', now() + interval '${seconds} seconds')::text, null from private.bulletin_rebuild_state where probe_id is not null`);
    const MARL = "edari-item:130";

    await step("جلسة الموقع (safeupdate): كل UPDATE أو DELETE في محفّز الإخفاء له WHERE", () => {
      // safeupdate غير متوفر محلياً ولا في CI: نفحص نص الدالة المطبَّقة فعلاً.
      const body = run("select prosrc from pg_proc where proname = 'mark_bulletin_rebuild'").replace(/--.*$/gm, "");
      const writes = body.split(";").filter((statement) => /\b(update\s+private|delete\s+from)\b/i.test(statement));
      assert.equal(writes.length, 1);
      for (const statement of writes) assert.match(statement.slice(statement.search(/\b(update\s+private|delete\s+from)\b/i)), /\bwhere\b/i, statement);
    });
    await step("بلا تعديل: لا طلب", () => { assert.equal(tick(0), "idle"); assert.equal(sent(), 0); });
    await step("بلا رمز في Vault: لا طلب، والإخفاء محفوظ", () => {
      press(MARL, "مالبورو", true);
      assert.equal(tick(40), "no_token");
      assert.equal(sent(), 0);
      assert.equal(run("select count(*) from public.item_bulletin_visibility"), "1");
      run("insert into vault.decrypted_secrets values ('github_bulletin_deploy_token', 'test-token')");
    });
    await step("عدة أصناف متتالية: انتظار الهدوء ثم طلب نشر واحد", () => {
      press("edari-item:7", "احمر", true);
      press("edari-item:7", "احمر", false);
      press("edari-item:7", "احمر", true);
      assert.equal(tick(10), "waiting_quiet");
      assert.equal(tick(31), "requested");
      assert.equal(sent(), 1);
      assert.equal(run("select url || ' ' || (body->>'ref') || ' ' || (headers->>'Authorization') from net.sent"),
        "https://api.github.com/repos/ozkkhallouf-ux/tobacco-web/actions/workflows/pages.yml/dispatches main Bearer test-token");
      assert.equal(tick(60), "waiting_reply");
      reply(204);
      assert.equal(tick(90), "waiting_publish");
      live72(-3600);
      assert.equal(tick(150), "waiting_publish", "نشرة أقدم من التعديل ليست دليلاً");
      live72(120);
      assert.equal(tick(210), "idle");
      assert.equal(sent(), 1);
      assert.equal(run("select string_agg(distinct coalesce(headers->>'Authorization', '-'), ',') from net.sent where url like 'https://ozktobacco%'"), "-", "الرمز لا يُرسل لغير GitHub");
    });
    await step("إعادة إخفاء صنف مخفي، أو إخفاء صنف غير متوفر: لا طلب", () => {
      press("edari-item:7", "احمر", true);
      press("edari-item:8", "نافد", true);
      assert.equal(tick(40), "idle");
      assert.equal(sent(), 1);
    });
    await step("تعديل أثناء انتظار الرد: طلب ثانٍ واحد بعده", () => {
      press("edari-item:7", "احمر", false);
      assert.equal(tick(40), "requested");
      press("edari-item:7", "احمر", true);
      assert.equal(tick(41), "waiting_reply");
      reply(204);
      assert.equal(tick(80), "requested");
      reply(204);
      assert.equal(tick(120), "waiting_publish");
      live72(100);
      assert.equal(tick(180), "idle");
      assert.equal(sent(), 3);
    });
    await step("تعديل أثناء نشر جارٍ: يُطلب نشر آخر، ولا يُغلق إلا بنشرة أحدث من التعديل الأخير", () => {
      press("edari-item:7", "احمر", false);
      tick(40); reply(204);
      assert.equal(tick(41), "waiting_publish");
      press("edari-item:7", "احمر", true);
      live72(-1);
      assert.equal(tick(42 + 30), "requested");
      reply(204);
      assert.equal(tick(75), "waiting_publish");
      live72(60);
      assert.equal(tick(135), "idle");
      assert.equal(sent(), 5);
    });
    await step("تعديلات متواصلة: لا تأجيل أكثر من 3 دقائق", () => {
      press("edari-item:7", "احمر", false);
      run("update private.bulletin_rebuild_state set dirty_since = now() - interval '3 minutes'");
      assert.equal(tick(1), "requested");
      reply(204); tick(30); live72(60); assert.equal(tick(90), "idle");
      assert.equal(sent(), 6);
    });
    await step("رفض GitHub أو انقطاع الرد: 3 محاولات ثم تنبيه واحد بلا الرمز", () => {
      press("edari-item:7", "احمر", true);
      assert.equal(tick(40), "requested");
      reply(401);
      assert.equal(tick(100), "requested");
      assert.equal(tick(160), "waiting_reply");
      assert.equal(tick(280), "requested", "بلا رد خلال دقيقتين");
      reply(500);
      assert.equal(tick(340), "idle");
      assert.equal(sent(), 9);
      assert.equal(run("select count(*) from private.alerts"), "1");
    });
    await step("طلب قُبل ثم أُلغي أو فشل نشره: يُعاد بعد ساعة، ثم تنبيه", () => {
      press("edari-item:7", "احمر", false);
      tick(40); reply(204);
      assert.equal(tick(60), "waiting_publish");
      assert.equal(tick(60 + 3600), "requested");
      reply(204);
      assert.equal(tick(3720), "waiting_publish");
      assert.equal(tick(3720 + 3600), "idle");
      assert.equal(sent(), 11);
      assert.equal(run("select count(*) from private.alerts"), "2");
      assert.equal(run("select count(*) from private.alerts where message like '%test-token%'"), "0");
      assert.equal(run("select count(*) from private.bulletin_rebuild_state s where to_jsonb(s)::text like '%test-token%'"), "0");
      press("edari-item:7", "احمر", true);
      assert.equal(tick(40), "requested", "تعديل جديد يعمل بعد الفشل النهائي");
    });
    await step("عطل في خطوة التحديث لا يُفشل زر الإخفاء", () => {
      run("alter table private.bulletin_rebuild_state rename to t");
      press("edari-item:7", "احمر", false);
      assert.equal(run("select count(*) from public.item_bulletin_visibility where item_key = 'احمر'"), "0");
      run("alter table private.t rename to bulletin_rebuild_state");
    });
    await step("لا تنفيذ لأي دور عام، ولا تغيير على الأسعار، والتراجع نظيف", () => {
      assert.equal(run(`select bool_or(has_function_privilege(r, f, 'execute')) from unnest(array['anon','authenticated','service_role']) r,
        unnest(array['private.dispatch_bulletin_rebuild(timestamptz)','private.mark_bulletin_rebuild()']) f`), "f");
      assert.equal(prices(), before);
      const rules = run("select count(*) from public.item_bulletin_visibility");
      run(read("supabase/proposed/73-bulletin-rebuild-safeupdate-rollback.sql"));
      run(read("supabase/proposed/72-bulletin-rebuild-dispatch-rollback.sql"));
      assert.equal(run("select count(*) from public.item_bulletin_visibility"), rules);
      assert.equal(run("select count(*) from cron.job"), "0");
      press("edari-item:7", "احمر", true);
      run(M72);
    });
  } finally { run(`drop database if exists ${DB} with (force)`, "postgres"); }
}
} finally { rmSync(work, { recursive: true, force: true }); }

console.log("check-bulletin-rebuild:");
console.log(results.join("\n"));
