-- Migration 56: منظومة الرقابة — الربحية والهوامش (المشروع 5).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة (53/54 اختياريتان للربط). التطبيق بأمر منفصل من المالك فقط.
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_profit_facts   حقائق يومية مشتقّة من أسطر فواتير الإداري (يوم × زبون × مادة × قناة × نوع × مرحّل):
--                          كمية، بونص، مبيعات إجمالية، حسم موزّع، كلفة وقت البيع، أسطر بلا كلفة/بلا سعر صرف.
--                          يكتبها العامل (upsert بالمفتاح). المرور الكامل يعلّم ما اختفى ضمن نافذته stale (لا حذف).
--   دوال المالك: control_profit_data(from, to) — الحقائق النشطة + تقارير الربح اليومي للإداري للمطابقة
--                (inventory_reports / ameen_daily_profit، قراءة فقط، أحدث تقرير لكل يوم).
--   دوال العامل (عبر control_ingest_batch): profit_facts, profit_scope
--
-- الحساب (KPIs، المطابقة، المصفوفة، الربط بالالتزام والذمم والمخالفات) في src/control-profitability.js.
-- لا رقم «نهائي» قبل مطابقة تقرير الإداري لكل يوم في الفترة.
-- ما لا يمسّه: inventory_reports (قراءة فقط)، item_costs، الأسعار، الفواتير، الإداري، الأمين.
-- العودة: 56-control-profitability-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 56 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217160000') then
    raise exception 'migration 56 guard: version 20261217160000 already registered';
  end if;
  if to_regclass('public.control_profit_facts') is not null then
    raise exception 'migration 56 guard: control_profit_facts already exists';
  end if;
end $$;

create table public.control_profit_facts (
  fact_key text primary key check (fact_key ~ '^[0-9a-f]{64}$'),
  day date not null,
  party_id text,
  party_name text,
  item_id text,
  item_code text,
  item_name text,
  group_id text,
  group_name text,
  channel text,
  kind text not null check (kind in ('sale','sale_return')),
  posted boolean not null,
  lines integer not null check (lines >= 0),
  qty numeric not null,
  bonus_qty numeric not null default 0,
  gross_usd numeric not null,
  discount_usd numeric not null default 0,
  cogs_usd numeric not null default 0,
  costed_lines integer not null default 0,
  missing_cost_lines integer not null default 0,
  missing_fx_lines integer not null default 0,
  status text not null default 'active' check (status in ('active','stale')),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null
);
create index control_profit_facts_day_idx on public.control_profit_facts (day) where status = 'active';
alter table public.control_profit_facts enable row level security;
create policy control_profit_facts_owner_read on public.control_profit_facts for select to authenticated using (public.is_owner());
create trigger control_profit_facts_no_delete before delete on public.control_profit_facts for each row execute function public.control_forbid_mutation();
create trigger control_profit_facts_no_truncate before truncate on public.control_profit_facts for each statement execute function public.control_forbid_mutation();

-- ---------------------------------------------------------------------------
-- العامل.
-- ---------------------------------------------------------------------------
create function public.control_ingest_profit_facts(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare f jsonb; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; n_in integer := 0; n_up integer := 0; v_new boolean;
begin
  if v_at is null or jsonb_typeof(p_batch -> 'facts') is distinct from 'array' or jsonb_array_length(p_batch -> 'facts') > 500 then
    raise exception 'bad_batch: observedAt and facts[] (≤500) required' using errcode = '22023';
  end if;
  for f in select * from jsonb_array_elements(p_batch -> 'facts') loop
    insert into public.control_profit_facts as t (fact_key, day, party_id, party_name, item_id, item_code, item_name, group_id, group_name, channel, kind, posted,
      lines, qty, bonus_qty, gross_usd, discount_usd, cogs_usd, costed_lines, missing_cost_lines, missing_fx_lines, status, first_seen_at, last_seen_at)
    values (f ->> 'factKey', (f ->> 'day')::date, f ->> 'partyId', f ->> 'partyName', f ->> 'itemId', f ->> 'itemCode', f ->> 'itemName', f ->> 'groupId', f ->> 'groupName',
      f ->> 'channel', f ->> 'kind', (f ->> 'posted')::boolean, (f ->> 'lines')::integer, (f ->> 'qty')::numeric, coalesce((f ->> 'bonusQty')::numeric, 0),
      (f ->> 'grossUsd')::numeric, coalesce((f ->> 'discountUsd')::numeric, 0), coalesce((f ->> 'cogsUsd')::numeric, 0),
      coalesce((f ->> 'costedLines')::integer, 0), coalesce((f ->> 'missingCostLines')::integer, 0), coalesce((f ->> 'missingFxLines')::integer, 0), 'active', v_at, v_at)
    on conflict (fact_key) do update set party_name = excluded.party_name, item_code = excluded.item_code, item_name = excluded.item_name,
      group_id = excluded.group_id, group_name = excluded.group_name, lines = excluded.lines, qty = excluded.qty, bonus_qty = excluded.bonus_qty,
      gross_usd = excluded.gross_usd, discount_usd = excluded.discount_usd, cogs_usd = excluded.cogs_usd, costed_lines = excluded.costed_lines,
      missing_cost_lines = excluded.missing_cost_lines, missing_fx_lines = excluded.missing_fx_lines, status = 'active', last_seen_at = excluded.last_seen_at
    where t.last_seen_at <= excluded.last_seen_at
    returning (xmax = 0) into v_new;
    if v_new then n_in := n_in + 1; elsif v_new is not null then n_up := n_up + 1; end if;
    v_new := null;
  end loop;
  return jsonb_build_object('inserted', n_in, 'updated', n_up);
end; $$;

-- نهاية مرور كامل: حقيقة لم تُرَ ضمن النافذة ⇒ stale (فاتورة حُذفت أو تغيّر مفتاحها). مرور ناقص ⇒ لا شيء.
create function public.control_ingest_profit_scope(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; v_from date := (p_batch ->> 'fromDay')::date; n integer;
begin
  if v_at is null or v_from is null then raise exception 'bad_batch: observedAt and fromDay required' using errcode = '22023'; end if;
  if coalesce((p_batch ->> 'complete')::boolean, false) is not true then return jsonb_build_object('stale', 0, 'reason', 'incomplete_pass'); end if;
  update public.control_profit_facts set status = 'stale' where status = 'active' and day >= v_from and last_seen_at < v_at;
  get diagnostics n = row_count;
  return jsonb_build_object('stale', n);
end; $$;

-- ---------------------------------------------------------------------------
-- المالك.
-- ---------------------------------------------------------------------------
create function public.control_profit_data(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_from date := coalesce(p_from, current_date - 30); v_to date := coalesce(p_to, current_date); v_count integer; v_limit constant integer := 60000;
  v_recv jsonb := '[]'::jsonb;
begin
  perform public.control_assert_owner();
  -- ذمم الزبائن بالدولار لربط الربحية بالذمم (الهجرة 54 إن كانت مطبّقة). حسابات الليرة خارجها: لا تحويل عملة.
  if to_regclass('public.control_parties') is not null then
    execute $q$select coalesce(jsonb_agg(jsonb_build_object('partyId', party_id, 'balanceUsd', balance_usd)), '[]'::jsonb)
                 from public.control_parties where kind = 'customer' and account_currency = 'USD' and balance_usd > 0$q$ into v_recv;
  end if;
  if v_to < v_from or v_to - v_from > 400 then raise exception 'bad_range: up to 400 days' using errcode = '22023'; end if;
  select count(*) into v_count from public.control_profit_facts where status = 'active' and day between v_from and v_to;
  return jsonb_build_object(
    'from', v_from, 'to', v_to, 'total', v_count, 'truncated', v_count > v_limit,
    'facts', coalesce((select jsonb_agg(jsonb_build_object('factKey', fact_key, 'day', day, 'partyId', party_id, 'partyName', party_name, 'itemId', item_id,
               'itemCode', item_code, 'itemName', item_name, 'groupId', group_id, 'groupName', group_name, 'channel', channel, 'kind', kind, 'posted', posted,
               'lines', lines, 'qty', qty, 'bonusQty', bonus_qty, 'grossUsd', gross_usd, 'discountUsd', discount_usd, 'cogsUsd', cogs_usd,
               'costedLines', costed_lines, 'missingCostLines', missing_cost_lines, 'missingFxLines', missing_fx_lines))
             from (select * from public.control_profit_facts where status = 'active' and day between v_from and v_to order by day, fact_key limit v_limit) x), '[]'::jsonb),
    'reports', coalesce((
             select jsonb_agg(r.summary || jsonb_build_object('report_date', r.report_date) order by r.report_date)
               from (select distinct on (report_date) report_date, summary from public.inventory_reports
                      where source = 'ameen_daily_profit' and report_date between v_from and v_to
                      order by report_date, created_at desc) r), '[]'::jsonb),
    'receivables', v_recv,
    'observedAt', (select max(last_seen_at) from public.control_profit_facts)
  );
end; $$;

insert into public.control_rpc_registry (proname) values ('control_profit_data');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217160000', 'control_profitability', array['-- applied from supabase/proposed/56-control-profitability.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
