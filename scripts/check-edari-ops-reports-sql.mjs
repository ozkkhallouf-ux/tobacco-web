#!/usr/bin/env node
// فحص الهجرة المقترحة 74 (المشتريات والمناقلات وأرصدة الحسابات من الإداري) على Postgres مؤقت معزول، بلا شبكة ولا بيانات
// إنتاج. جسم accounting_edari_publish_report الحي (بعد 51) محفوظ حرفياً في scripts/fixtures/edari-publish-report-prosrc-11ab44e8.txt،
// وجسم list_ameen_item_snapshot يؤخذ من ملف 69 المطبَّق؛ بصمتاهما مطابقتان للإنتاج في 2026-12-28.
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const md5 = (t) => createHash("md5").update(t, "utf8").digest("hex");
const apply = read("supabase/proposed/74-edari-ops-reports.sql");
const rollback = read("supabase/proposed/74-edari-ops-reports-rollback.sql");
const LIVE = read("scripts/fixtures/edari-publish-report-prosrc-11ab44e8.txt");
const LIVE_MD5 = "11ab44e8d2c5d6a48fc56b4b24374032";
const SNAP_MD5 = "0103af9bac74c079a4ffa0439e090f44";
const M69 = read("supabase/proposed/69-site-reads-edari.sql");
const SNAP_FN = M69.slice(M69.indexOf("create or replace function public.list_ameen_item_snapshot()"), M69.indexOf("end $function$;", M69.indexOf("create or replace function public.list_ameen_item_snapshot()")) + "end $function$;".length);
const TABLES = ["ameen_purchase_invoice_reports", "ameen_warehouse_transfer_reports", "ameen_account_balance_reports"];

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✅ ${name}`); } catch (e) { failed += 1; console.log(`  ❌ ${name}\n     ${e && e.message}`); }
};
const done = () => { if (failed) { console.error(`❌ ${failed} فشل`); process.exit(1); } console.log("✓ الهجرة 74"); process.exit(0); };

console.log("الهجرة 74 — المشتريات والمناقلات وأرصدة الحسابات من الإداري:");
test("الجسم المحفوظ هو الحي، ولا حذف لصف أمين ولا تعديل أوضاع أو جداول", () => {
  assert.equal(md5(LIVE), LIVE_MD5);
  const code = apply.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /^\s*(drop|truncate|alter\s+table)\s/im);
  assert.doesNotMatch(code, /accounting_provider_modes/i);
  const deletes = code.match(/delete from public\.[^;]+;/g) || [];
  assert.equal(deletes.length, 3);
  for (const d of deletes) assert.match(d, /''provider'' = ''edari''/, "الحذف محصور بصفوف الإداري");
});

const pgBin = [
  ...["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"].filter(existsSync).flatMap((root) => readdirSync(root).sort().reverse()
    .filter((n) => root.endsWith("postgresql") || n.startsWith("postgresql")).map((n) => path.join(root, n, "bin"))),
  ...(process.env.PATH || "").split(path.delimiter),
].find((d) => d && ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!pgBin || isRoot) {
  if (process.env.CI) { console.error("  ❌ Postgres غير متاح على CI"); process.exit(1); }
  console.log("  ⚠️ Postgres غير متاح لهذا المستخدم — تُخطّيت فحوص التنفيذ");
  done();
}

const WORKER = "00000000-0000-0000-0000-0000000000aa";
const work = mkdtempSync("/tmp/ozk74-");
const data = path.join(work, "data");
const port = String(55000 + (process.pid % 5000));
const run = (b, args, input) => spawnSync(path.join(pgBin, b), args, { encoding: "utf8", input, env: { ...process.env, LC_ALL: "C", LANG: "C" } });
const attempt = (text) => run("psql", ["-h", work, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], text);
const sql = (text) => { const r = attempt(text); if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}`); return r.stdout.trim(); };
const sqlError = (text) => { const r = attempt(text); return r.status === 0 ? "" : r.stderr; };
const as = (uid, text) => `\\o /dev/null\nselect set_config('request.jwt.claims', '{"sub":"${uid}"}', false);\nset role authenticated;\n\\o\n${text}`;
const call = (kind, domain, payload) => as(WORKER, `select public.accounting_edari_publish_report('${domain}', '${kind}', $j$${JSON.stringify(payload)}$j$::jsonb);`);
const pub = (...a) => JSON.parse(sql(call(...a)));
const bodyMd5 = (sig) => sql(`select md5(prosrc) from pg_proc where oid = '${sig}'::regprocedure`);
const PUB_SIG = "public.accounting_edari_publish_report(text,text,jsonb)";
const SNAP_SIG = "public.list_ameen_item_snapshot()";
const functionState = () => sql(`select string_agg(pg_get_functiondef(oid) || coalesce(proacl::text, ''), '|' order by proname) from pg_proc where oid in ('${PUB_SIG}'::regprocedure, '${SNAP_SIG}'::regprocedure)`)
  + sql("select coalesce(string_agg(polname, ',' order by polname), '') from pg_policy");

try {
  let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
  if (r.status !== 0) throw new Error(`initdb: ${r.stderr}`);
  r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${work} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
  if (r.status !== 0) throw new Error(`pg_ctl: ${r.stderr}`);
  sql(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin;
    create schema auth; create schema private; create schema supabase_migrations;
    grant usage on schema public, auth to authenticated;
    create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
    insert into supabase_migrations.schema_migrations (version) values ('20261226150000');
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{"app_metadata":{"role":"x"}}'::jsonb $$;
    create function public.is_owner() returns boolean language sql stable as $$ select coalesce(current_setting('t.owner', true), 'no') = 'yes' $$;
    create function public.is_staff() returns boolean language sql stable as $$ select true $$;
    create function public.accounting_provider_assert_worker() returns void language plpgsql as
      $$ begin if auth.uid() is distinct from '${WORKER}'::uuid then raise exception 'not_worker' using errcode = '42501'; end if; end $$;
    create table public.accounting_provider_edari_access (id boolean primary key, read_verified boolean);
    insert into public.accounting_provider_edari_access values (true, true);
    create table public.accounting_provider_modes (domain text primary key, primary_provider text, cutover_at timestamptz);
    insert into public.accounting_provider_modes values ('stock', 'edari', now() - interval '1 day'), ('receivables', 'edari', now() - interval '1 day');
    create table public.accounting_provider_status (domain text, provider text, connection text, last_sync_at timestamptz);
    create table public.accounting_provider_workers (user_id uuid);
    insert into public.accounting_provider_workers values ('${WORKER}');
    create table public.inventory_reports (id uuid primary key default gen_random_uuid(), report_date date, source text, summary jsonb, items jsonb, created_by uuid, created_at timestamptz default clock_timestamp());
    create table public.daily_movement_reports (id bigserial, report_date date, payload jsonb);
    create table public.item_costs (match_key text primary key, item_name text, avg_cost numeric, currency text, updated_at timestamptz, item_guid text);
    create table public.ameen_item_snapshot (id uuid, item_key text, item_guid text, item_number text, item_name text, unit1_name text, unit2_name text, unit2_factor numeric,
      stock_unit1 numeric, stock_unit2 numeric, last_purchase_price numeric(15,4), last_purchase_currency text, last_purchase_date date, last_purchase_unit text,
      average_cost numeric(15,4), average_cost_currency text, average_cost_basis text, last_supplier_name text, last_supplier_guid text, units_sold_30d numeric, movement_rank integer, generated_at timestamptz);
    ${TABLES.map((t) => `create table public.${t} (id uuid primary key default gen_random_uuid(), report_date date, summary jsonb, items jsonb, created_by uuid default auth.uid(), created_at timestamptz default clock_timestamp());
      alter table public.${t} enable row level security; grant select, insert, delete on public.${t} to authenticated;
      create policy ${t}_sel on public.${t} for select to authenticated using (true); create policy ${t}_ins on public.${t} for insert to authenticated with check (true);
      insert into public.${t} (report_date, summary, items, created_at) values ('2026-12-22', '{}', '[{"name":"أمين"}]', now() - interval '6 days');`).join("\n")}
    ${M69.slice(M69.indexOf("create function private.latest_edari_report"), M69.indexOf("$$;", M69.indexOf("create function private.latest_edari_report")) + 3)}
    create function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) returns jsonb language plpgsql security definer set search_path = '' as $body$${LIVE}$body$;
    revoke all on function ${PUB_SIG} from public; grant execute on function ${PUB_SIG} to authenticated;
    ${SNAP_FN}
    revoke all on function ${SNAP_SIG} from public; grant execute on function ${SNAP_SIG} to authenticated;
  `);
  const D = sql("select to_char((now() at time zone 'Asia/Damascus')::date, 'YYYY-MM-DD')");
  const base = (kind, items) => ({ report_date: D, summary: { source: `edari_${kind}`, payloadVersion: 1, ...(kind === "account_balances" ? {} : { fromDate: "2026-10-30", toDate: D }) }, items });
  const inv = (guid, date, price, x = {}) => ({ guid, date, currency: "USD", isReturn: false, items: [{ itemGuid: "edari-item:5", qty: 10, price, unit: "كروز" }], ...x });
  const purchases = () => base("purchase_invoices", [
    { name: "مورد أ", invoices: [inv("edari:9", "2026-12-20", 5), inv("edari:12", "2026-12-25", 9, { isReturn: true })] },
    { name: "مورد ب", invoices: [inv("edari:10", "2026-12-20", 5.5), inv("edari:11", "2026-12-24", 0)] },
  ]);
  const transfers = () => base("warehouse_transfers", [{ date: D, sourceWarehouseName: "دوما", destinationWarehouseName: "مركز", items: [] }]);
  const accounts = () => base("account_balances", [{ accountGuid: "edari-account:701", accountName: "صندوق", balance: 5 }]);
  const before = functionState();

  test("قبل 74: بصمتا الدالتين كالإنتاج، والأنواع الثلاثة مجهولة", () => {
    assert.equal(bodyMd5(PUB_SIG), LIVE_MD5);
    assert.equal(bodyMd5(SNAP_SIG), SNAP_MD5);
    assert.match(sqlError(call("purchase_invoices", "stock", purchases())), /unknown_kind/);
  });
  sql(apply);
  test("بعد 74: مسجّلة مرة واحدة، والصلاحيات كما كانت", () => {
    assert.match(sqlError(apply), /already registered/);
    assert.equal(sql(`select has_function_privilege('anon', '${PUB_SIG}', 'execute') || '|' || has_function_privilege('authenticated', '${PUB_SIG}', 'execute')`), "false|true");
    assert.equal(sql(`select bool_and(prosecdef and proconfig = array['search_path=""']) from pg_proc where oid in ('${PUB_SIG}'::regprocedure, '${SNAP_SIG}'::regprocedure)`), "t");
  });
  test("النشر إلى الجدول الصحيح بوسم الإداري، وأحدث تقرير وحده يبقى، وصف الأمين لا يُمس", () => {
    for (const [kind, domain, body, table] of [["purchase_invoices", "stock", purchases(), TABLES[0]], ["warehouse_transfers", "stock", transfers(), TABLES[1]], ["account_balances", "receivables", accounts(), TABLES[2]]]) {
      assert.equal(pub(kind, domain, body).table, table);
      const second = pub(kind, domain, body);
      assert.equal(second.pruned, 1);
      assert.equal(sql(`select string_agg(coalesce(summary ->> 'provider', 'ameen') || ':' || (id::text = '${second.id}'), ',' order by created_at) from public.${table}`), "ameen:false,edari:true");
    }
  });
  test("أرصدة الحسابات: يبقى آخر تقرير لكل يوم سابق", () => {
    sql(`update public.${TABLES[2]} set report_date = report_date - 1 where summary ->> 'provider' = 'edari'`);
    pub("account_balances", "receivables", accounts());
    assert.equal(sql(`select count(*) from public.${TABLES[2]} where summary ->> 'provider' = 'edari'`), "2");
  });
  test("الرفض: مصدر أو تاريخ أو شكل أو مجال خاطئ، وغير العامل", () => {
    const bad = (kind, domain, body, mut) => { mut(body); return sqlError(call(kind, domain, body)); };
    assert.match(bad("purchase_invoices", "stock", purchases(), (p) => { p.summary.source = "ameen"; }), /bad_payload/);
    assert.match(bad("purchase_invoices", "stock", purchases(), (p) => { p.summary.toDate = "2026-01-01"; }), /bad_payload/);
    assert.match(bad("purchase_invoices", "stock", purchases(), (p) => { p.items[0].invoices = null; }), /bad_payload/);
    assert.match(bad("warehouse_transfers", "stock", transfers(), (p) => { p.items[0].sourceWarehouseName = ""; }), /bad_payload/);
    assert.match(bad("account_balances", "receivables", accounts(), (p) => { p.items = []; }), /bad_payload/);
    assert.match(bad("account_balances", "receivables", accounts(), (p) => { p.items[0].accountGuid = "701"; }), /bad_payload/);
    assert.match(sqlError(call("account_balances", "stock", accounts())), /kind_domain_mismatch/);
    assert.match(sqlError(as("00000000-0000-0000-0000-0000000000bb", `select ${PUB_SIG.split("(")[0]}('stock', 'purchase_invoices', '{}')`)), /not_worker/);
  });
  test("الكتابة المباشرة بوسم الإداري مرفوضة، وبلا وسم كما كانت", () => {
    for (const t of TABLES) {
      const insert = (summary) => as(WORKER, `insert into public.${t} (report_date, summary, items) values (current_date, '${summary}', '[]'); rollback;`);
      assert.match(sqlError(insert('{"provider":"edari"}')), /row-level security/);
      assert.equal(sqlError(`begin; ${insert("{}")}`), "");
    }
  });
  test("آخر سعر شراء: أحدث فاتورة شراء بسعر (لا مرتجع ولا مجاني)، للمالك وحده", () => {
    sql(`insert into public.inventory_reports (source, report_date, summary, items, created_by) values ('ameen_sql_agent', current_date, '{"provider":"edari"}', '[{"itemGuid":"edari-item:5","name":"ماستر"}]', '${WORKER}')`);
    const q = `select concat_ws('|', last_purchase_price, last_purchase_currency, last_purchase_date, last_purchase_unit, last_supplier_name) from public.list_ameen_item_snapshot()`;
    assert.equal(sql(as(WORKER, `set t.owner = 'yes'; ${q}`)), "5.5000|USD|2026-12-20|كروز|مورد ب");
    assert.equal(sql(as(WORKER, q)), "");
  });
  test("التراجع يعيد الدالتين والسياسات حرفياً ويُبقي الصفوف، وإعادة التطبيق تعمل", () => {
    sql(rollback);
    assert.equal(functionState(), before);
    assert.match(sqlError(call("purchase_invoices", "stock", purchases())), /unknown_kind/);
    assert.equal(sql(`select count(*) from public.${TABLES[0]}`), "2");
    sql(apply);
    assert.match(sqlError(apply), /already registered/);
  });
} catch (e) {
  failed += 1;
  console.log(`  ❌ إعداد Postgres: ${e && e.message}`);
} finally {
  run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
  rmSync(work, { recursive: true, force: true });
}
done();
