#!/usr/bin/env node
// فحص الهجرة المقترحة 71 (رتب مبيعات النشرة العامة) على Postgres مؤقت معزول: مقبس محلي، بلا شبكة، وبيانات وهمية.
// الجوهر: رتب SQL = رتب src/bulletin-layout.js على البيانات نفسها، ولا كمية تصل إلى anon.
import "../src/bulletin-layout.js";
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const MIG = readFileSync("supabase/proposed/71-bulletin-sales-rank-feed.sql", "utf8");
const RB = readFileSync("supabase/proposed/71-bulletin-sales-rank-feed-rollback.sql", "utf8");
const M69 = readFileSync("supabase/proposed/69-site-reads-edari.sql", "utf8");
const latestReportFn = M69.slice(M69.indexOf("create function private.latest_edari_report"), M69.indexOf("create function private.refresh_edari_warehouse_stock"));

const pgRoot = "/usr/lib/postgresql";
const pgBin = [...(existsSync(pgRoot) ? readdirSync(pgRoot).sort().reverse().map((v) => path.join(pgRoot, v, "bin")) : []),
  ...(process.env.PATH || "").split(path.delimiter)].find((d) => d && ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));
if (!pgBin) {
  if (process.env.CI) { console.error("check-bulletin-sales-rank-sql: Postgres غير متاح في CI"); process.exit(1); }
  console.log("check-bulletin-sales-rank-sql: ⚠️ Postgres غير متاح محلياً — تخطّي الاختبار الحي");
  process.exit(0);
}

const WORKER = "b9466417-ffc9-4449-89c8-c5ac522230fa";
const guid = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
// [اسم، مجموعة، معامل، بيع، مرتجع، مخزون بالموقع]
const ITEMS = [
  ["أ1", "أ", 50, 500, 0, 10],     // 10 كراتين
  ["أ2", "أ", 50, 100, 60, 10],    // 0.8
  ["ب1", "ب", 12, 240, 0, 10],     // 20 كرتونة رغم كمية أصغر من أ1
  ["ج1", "ج", 1, 9000, 0, 10],     // معامل 1: بعد كل قابل للمقارنة
  ["د1", "د", 50, 40, 40, 10],     // صافي صفر: لا رتبة
  ["هـ1", "هـ", 50, 5000, 0, 0],   // نافد: لا يظهر في النافذة العامة
  ["و1", "و", 50, null, null, 10]  // بلا مبيع إطلاقاً
].map(([name, groupName, unit2Factor, saleQty, returnQty, stock], i) => ({ name, groupName, unit2Factor, saleQty, returnQty, stock, itemGuid: guid(i) }));
const stockItems = ITEMS.map(({ name, groupName, itemGuid }) => ({ name, groupName, itemGuid }));
const salesItems = ITEMS.filter((i) => i.saleQty !== null).map(({ itemGuid, saleQty, returnQty, unit2Factor }) => ({ itemGuid, saleQty, returnQty, unit2Factor }));
const j = (v) => `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema private; create schema price_feed_private; create schema supabase_migrations;
grant usage on schema price_feed_private to anon, authenticated;
create table supabase_migrations.schema_migrations (version text primary key, name text, statements text[]);
create table public.accounting_provider_workers (user_id uuid primary key);
insert into public.accounting_provider_workers values ('${WORKER}');
create table public.inventory_reports (id uuid primary key default gen_random_uuid(), source text, summary jsonb, items jsonb, created_by uuid, created_at timestamptz default clock_timestamp());
create table public.approved_price_items (item_key text primary key, item_guid text, stock_qty numeric);
${latestReportFn}
insert into public.inventory_reports(source, summary, items, created_by) values
  ('ameen_sql_agent', '{"provider":"edari"}', ${j(stockItems)}, '${WORKER}'),
  ('ameen_item_sales', '{"provider":"edari"}', ${j(salesItems)}, '${WORKER}'),
  ('ameen_item_sales', '{"provider":"ameen"}', '[]', '${WORKER}');
insert into public.approved_price_items values ${ITEMS.map((i) => `('${i.name}', '${i.itemGuid.toUpperCase()}', ${i.stock})`).join(",")};
`;

const work = mkdtempSync("/tmp/ozk70-");
const data = path.join(work, "data");
const port = String(56000 + (process.pid % 4000));
const run = (bin, args, input) => spawnSync(path.join(pgBin, bin), args, { encoding: "utf8", input, env: { ...process.env, LC_ALL: "C.UTF-8", TZ: "UTC" } });
const psql = (sql, fail = false) => {
  const r = run("psql", ["-h", work, "-p", port, "-U", "postgres", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], sql);
  if (fail) { assert.notEqual(r.status, 0, "كان يجب أن يفشل"); return r.stderr; }
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
try {
  const init = run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
  assert.equal(init.status, 0, init.stderr);
  const start = run("pg_ctl", ["-D", data, "-o", `-k ${work} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
  assert.equal(start.status, 0, start.stderr || start.stdout);
  psql(STUB);
  psql(MIG);

  const rows = JSON.parse(psql("set role anon; select json_agg(f order by item_rank) from public.bulletin_sales_rank_feed f"));
  const engine = globalThis.ozkBulletinLayout;
  const expected = engine.salesRanks(stockItems, engine.buildSalesIndex({ items: salesItems }))
    .map(([g, group_rank, item_rank]) => ({ item_key: ITEMS.find((i) => i.itemGuid === g).name, group_rank, item_rank }))
    .filter((row) => ITEMS.find((i) => i.name === row.item_key).stock > 0);
  assert.deepEqual(rows, expected, "رتب SQL تطابق رتب المحرك");
  assert.deepEqual(rows.map((row) => row.item_key), ["ب1", "أ1", "أ2", "ج1"]);
  assert.deepEqual(Object.keys(rows[0]), ["item_key", "group_rank", "item_rank"], "لا كمية ولا معرّف في النافذة");

  assert.match(psql("set role anon; select items from public.inventory_reports", true), /permission denied/);
  assert.match(psql("set role anon; select private.latest_edari_report('ameen_item_sales')", true), /permission denied/);
  assert.match(psql("set role anon; delete from public.bulletin_sales_rank_feed", true), /permission denied|cannot delete/);
  assert.match(psql(MIG, true), /already applied/);
  psql("delete from public.inventory_reports");
  assert.equal(psql("set role anon; select count(*) from public.bulletin_sales_rank_feed"), "0", "بلا تقارير: نافذة فارغة لا خطأ");
  psql(RB);
  assert.equal(psql("select count(*) from pg_proc where proname = 'bulletin_sales_ranks'"), "0");
  console.log("check-bulletin-sales-rank-sql: passed (رتب SQL = رتب المحرك، بلا كميات لـanon، والتراجع نظيف).");
} finally {
  run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
  rmSync(work, { recursive: true, force: true });
}
