-- Migration 55: منظومة الرقابة — التنبؤ بالسيولة (المشروع 4).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 و54 مطبّقتين. التطبيق بأمر منفصل من المالك فقط.
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_cash_boxes          أرصدة الصناديق الفعلية الحالية من الإداري (Tot1−Tot2، أو بعملة الحساب لصناديق الليرة). يكتبها العامل.
--   control_cash_box_history    رصيد كل صندوق آخر النهار (يوم دمشق)، للمقارنة مع التوقعات السابقة. لا حذف.
--   control_cash_items          بنود المالك: مستحقات موردين، مشتريات مخططة، مصاريف ثابتة/متغيرة، التزامات، وارد آخر.
--                               الحقول ثابتة بعد الإدخال؛ الإلغاء مرة واحدة ويبقى السجل.
--   control_cash_settings       حد الأمان لكل عملة (USD / SYP).
--   control_cash_forecast_points لقطة التوقع اليومية (أول لقطة في اليوم تُحفظ، لا تُعدّل) لقياس الدقة لاحقاً.
--   دوال المالك: control_cash_data / control_cash_item_add / _cancel / control_cash_settings_set / control_cash_snapshot_save
--   دوال العامل (عبر control_ingest_batch): cash_boxes, cash_pull, cash_snapshot, cash_alerts
--
-- الحساب نفسه في src/control-cash-forecast.js (محرك واحد للواجهة والعامل). لا تحويل بين العملتين في أي مكان.
-- ما لا يمسّه: الصناديق في الإداري، الأرصدة، الأمين، daily_movement_reports.
-- العودة: 55-control-cash-forecast-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 55 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217140000') then
    raise exception 'migration 55 guard: migration 54 (20261217140000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217150000') then
    raise exception 'migration 55 guard: version 20261217150000 already registered';
  end if;
  if to_regclass('public.control_cash_items') is not null then
    raise exception 'migration 55 guard: control_cash_items already exists';
  end if;
end $$;

create table public.control_cash_boxes (
  code text primary key check (length(code) between 1 and 40),
  name text not null,
  currency text not null check (currency in ('USD','SYP')),
  balance numeric,
  observed_at timestamptz not null
);
alter table public.control_cash_boxes enable row level security;
create policy control_cash_boxes_owner_read on public.control_cash_boxes for select to authenticated using (public.is_owner());

create table public.control_cash_box_history (
  code text not null,
  day date not null,
  currency text not null check (currency in ('USD','SYP')),
  balance numeric,
  observed_at timestamptz not null,
  primary key (code, day)
);
alter table public.control_cash_box_history enable row level security;
create policy control_cash_box_history_owner_read on public.control_cash_box_history for select to authenticated using (public.is_owner());
create trigger control_cash_box_history_no_delete before delete on public.control_cash_box_history for each row execute function public.control_no_delete();
create trigger control_cash_box_history_no_truncate before truncate on public.control_cash_box_history for each statement execute function public.control_forbid_mutation();

create table public.control_cash_items (
  id bigserial primary key,
  kind text not null check (kind in ('supplier_due','planned_purchase','fixed_expense','variable_expense','commitment','other_inflow')),
  label text not null check (length(label) between 1 and 200),
  currency text not null check (currency in ('USD','SYP')),
  amount numeric not null check (amount > 0),
  due_date date not null,
  recurrence text not null default 'none' check (recurrence in ('none','weekly','monthly')),
  until_date date,
  status text not null check (status in ('confirmed','planned')),
  party_id text check (party_id is null or length(party_id) between 1 and 40),
  note text not null default '' check (length(note) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancel_note text,
  check (until_date is null or until_date >= due_date)
);
alter table public.control_cash_items enable row level security;
create policy control_cash_items_owner_read on public.control_cash_items for select to authenticated using (public.is_owner());
-- لا حذف ولا تعديل؛ الإلغاء وحده مرة واحدة (cancelled_at + cancel_note).
create function public.control_cash_item_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'control_record_immutable: DELETE on control_cash_items is not allowed' using errcode = '42501'; end if;
  if old.cancelled_at is not null or new.cancelled_at is null
     or (to_jsonb(new) - 'cancelled_at' - 'cancel_note') is distinct from (to_jsonb(old) - 'cancelled_at' - 'cancel_note') then
    raise exception 'control_record_immutable: a cash item can only be cancelled once' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger control_cash_item_guard before update or delete on public.control_cash_items for each row execute function public.control_cash_item_guard();
create trigger control_cash_items_no_truncate before truncate on public.control_cash_items for each statement execute function public.control_forbid_mutation();

create table public.control_cash_settings (
  currency text primary key check (currency in ('USD','SYP')),
  safety numeric not null default 0 check (safety >= 0),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into public.control_cash_settings (currency, safety) values ('USD', 0), ('SYP', 0);
alter table public.control_cash_settings enable row level security;
create policy control_cash_settings_owner_read on public.control_cash_settings for select to authenticated using (public.is_owner());

create table public.control_cash_forecast_points (
  made_on date not null,
  currency text not null check (currency in ('USD','SYP')),
  day date not null,
  base numeric not null,
  conservative numeric,
  optimistic numeric,
  source text not null check (source in ('worker','owner')),
  created_at timestamptz not null default now(),
  primary key (made_on, currency, day),
  check (day > made_on)
);
alter table public.control_cash_forecast_points enable row level security;
create policy control_cash_forecast_points_owner_read on public.control_cash_forecast_points for select to authenticated using (public.is_owner());
create trigger control_cash_forecast_points_immutable before update or delete on public.control_cash_forecast_points for each row execute function public.control_forbid_mutation();
create trigger control_cash_forecast_points_no_truncate before truncate on public.control_cash_forecast_points for each statement execute function public.control_forbid_mutation();

-- يوم دمشق (UTC+3) لطابع زمني.
create function public.control_damascus_day(p_at timestamptz)
returns date language sql immutable set search_path = '' as $$ select (p_at at time zone 'UTC' + interval '3 hours')::date $$;

-- نقاط لقطة توقع: أول لقطة لليوم تبقى (لا تعديل)، ولا تُقبل نقطة في الماضي.
create function public.control_cash_points_insert(p_made_on date, p_rows jsonb, p_source text)
returns integer language plpgsql security definer set search_path = '' as $$
declare r jsonb; n integer := 0; v_new boolean;
begin
  if p_made_on is null or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 400 then
    raise exception 'bad_batch: madeOn and rows[] (≤400) required' using errcode = '22023';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if (r ->> 'day')::date <= p_made_on then continue; end if;
    insert into public.control_cash_forecast_points (made_on, currency, day, base, conservative, optimistic, source)
    values (p_made_on, r ->> 'currency', (r ->> 'day')::date, (r ->> 'base')::numeric, nullif(r ->> 'conservative', '')::numeric, nullif(r ->> 'optimistic', '')::numeric, p_source)
    on conflict do nothing
    returning true into v_new;
    if v_new then n := n + 1; end if;
    v_new := null;
  end loop;
  return n;
end; $$;
revoke all on function public.control_cash_points_insert(date, jsonb, text) from public;

-- ---------------------------------------------------------------------------
-- العامل.
-- ---------------------------------------------------------------------------
create function public.control_ingest_cash_boxes(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare b jsonb; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; n integer := 0; v_day date;
begin
  if v_at is null or jsonb_typeof(p_batch -> 'boxes') is distinct from 'array' or jsonb_array_length(p_batch -> 'boxes') > 100 then
    raise exception 'bad_batch: observedAt and boxes[] (≤100) required' using errcode = '22023';
  end if;
  v_day := public.control_damascus_day(v_at);
  for b in select * from jsonb_array_elements(p_batch -> 'boxes') loop
    insert into public.control_cash_boxes as t (code, name, currency, balance, observed_at)
    values (b ->> 'code', coalesce(nullif(b ->> 'name', ''), b ->> 'code'), b ->> 'currency', nullif(b ->> 'balance', '')::numeric, v_at)
    on conflict (code) do update set name = excluded.name, currency = excluded.currency, balance = excluded.balance, observed_at = excluded.observed_at
    where t.observed_at <= excluded.observed_at;
    insert into public.control_cash_box_history as h (code, day, currency, balance, observed_at)
    values (b ->> 'code', v_day, b ->> 'currency', nullif(b ->> 'balance', '')::numeric, v_at)
    on conflict (code, day) do update set balance = excluded.balance, currency = excluded.currency, observed_at = excluded.observed_at
    where h.observed_at <= excluded.observed_at;
    n := n + 1;
  end loop;
  return jsonb_build_object('upserted', n);
end; $$;

-- مدخلات التوقع للعامل: بنود المالك، حدود الأمان، الأطراف وأرصدتها، وملخص التحصيل في النافذة.
create function public.control_cash_inputs(p_window_days integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_from date := public.control_damascus_day(now()) - greatest(least(coalesce(p_window_days, 60), 365), 7);
begin
  return jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'label', label, 'currency', currency, 'amount', amount,
               'date', due_date, 'recurrence', recurrence, 'until', until_date, 'status', status, 'partyId', party_id,
               'cancelled', cancelled_at is not null, 'note', note, 'createdAt', created_at) order by due_date, id)
             from public.control_cash_items where cancelled_at is null or cancelled_at > now() - interval '30 days'), '[]'::jsonb),
    'safety', (select jsonb_object_agg(currency, safety) from public.control_cash_settings),
    'receivables', coalesce((select jsonb_agg(jsonb_build_object('partyId', party_id, 'name', name, 'currency', account_currency,
               'balance', case when account_currency = 'SYP' then balance_native else balance_usd end))
             from public.control_parties where kind = 'customer' and account_currency is not null
              and (case when account_currency = 'SYP' then balance_native else balance_usd end) > 0), '[]'::jsonb),
    'suppliers', coalesce((select jsonb_agg(jsonb_build_object('partyId', party_id, 'name', name, 'currency', account_currency,
               'balance', case when account_currency = 'SYP' then balance_native else balance_usd end))
             from public.control_parties where kind = 'supplier' and account_currency is not null
              and (case when account_currency = 'SYP' then balance_native else balance_usd end) < 0), '[]'::jsonb),
    'collections', coalesce((select jsonb_agg(jsonb_build_object('partyId', party_id, 'currency', currency, 'collected', s, 'receipts', c))
             from (select party_id, currency, sum(amount) s, count(*) c from public.control_receipts
                    where status = 'active' and posted and receipt_date >= v_from group by party_id, currency) x), '[]'::jsonb),
    'collectionWindowDays', greatest(least(coalesce(p_window_days, 60), 365), 7),
    'boxes', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'name', name, 'currency', currency, 'balance', balance) order by code)
             from public.control_cash_boxes), '[]'::jsonb),
    'boxesObservedAt', (select max(observed_at) from public.control_cash_boxes),
    'receiptsObservedAt', (select max(last_seen_at) from public.control_receipts)
  );
end; $$;
revoke all on function public.control_cash_inputs(integer) from public;

create function public.control_ingest_cash_pull(p_batch jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return public.control_cash_inputs(nullif(p_batch ->> 'windowDays', '')::integer);
end; $$;

create function public.control_ingest_cash_snapshot(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  return jsonb_build_object('inserted', public.control_cash_points_insert((p_batch ->> 'madeOn')::date, p_batch -> 'rows', 'worker'));
end; $$;

create function public.control_ingest_cash_alerts(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a jsonb; n integer := 0;
begin
  if jsonb_typeof(p_batch -> 'alerts') is distinct from 'array' or jsonb_array_length(p_batch -> 'alerts') > 20 then
    raise exception 'bad_batch: alerts[] (≤20) required' using errcode = '22023';
  end if;
  for a in select * from jsonb_array_elements(p_batch -> 'alerts') loop
    if coalesce(a ->> 'dedupeKey', '') !~ '^cash:(USD|SYP):(shortage|safety|conservative):[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'bad_alert_key' using errcode = '22023';
    end if;
    if public.control_enqueue_alert(a ->> 'dedupeKey', 'cash', a ->> 'severity', a ->> 'title', a ->> 'body', a -> 'ref') then n := n + 1; end if;
  end loop;
  return jsonb_build_object('alertsQueued', n);
end; $$;

-- ---------------------------------------------------------------------------
-- المالك.
-- ---------------------------------------------------------------------------
create function public.control_cash_data()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  perform public.control_assert_owner();
  v := public.control_cash_inputs(60);
  return v || jsonb_build_object(
    'history', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'day', day, 'currency', currency, 'balance', balance) order by day, code)
               from public.control_cash_box_history where day >= public.control_damascus_day(now()) - 120), '[]'::jsonb),
    'points', coalesce((select jsonb_agg(jsonb_build_object('madeOn', made_on, 'currency', currency, 'day', day, 'base', base) order by made_on, day)
               from public.control_cash_forecast_points where made_on >= public.control_damascus_day(now()) - 120), '[]'::jsonb)
  );
end; $$;

create function public.control_cash_item_add(p_item jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); x jsonb := coalesce(p_item, '{}'::jsonb); v_id bigint;
begin
  if coalesce(x ->> 'currency', '') not in ('USD','SYP') or coalesce((x ->> 'amount')::numeric, 0) <= 0 or (x ->> 'date') is null then
    raise exception 'bad_item: currency, amount > 0 and date required' using errcode = '22023';
  end if;
  insert into public.control_cash_items (kind, label, currency, amount, due_date, recurrence, until_date, status, party_id, note, created_by)
  values (x ->> 'kind', left(coalesce(nullif(x ->> 'label', ''), x ->> 'kind'), 200), x ->> 'currency', (x ->> 'amount')::numeric, (x ->> 'date')::date,
          coalesce(nullif(x ->> 'recurrence', ''), 'none'), nullif(x ->> 'until', '')::date, coalesce(nullif(x ->> 'status', ''), 'planned'),
          nullif(x ->> 'partyId', ''), left(coalesce(x ->> 'note', ''), 2000), v_uid)
  returning id into v_id;
  return v_id;
end; $$;

create function public.control_cash_item_cancel(p_id bigint, p_note text default '')
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform public.control_assert_owner();
  update public.control_cash_items set cancelled_at = now(), cancel_note = left(coalesce(p_note, ''), 2000) where id = p_id and cancelled_at is null;
  return found;
end; $$;

create function public.control_cash_settings_set(p_currency text, p_safety numeric)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner();
begin
  if p_currency not in ('USD','SYP') or p_safety is null or p_safety < 0 then raise exception 'bad_setting' using errcode = '22023'; end if;
  update public.control_cash_settings set safety = p_safety, updated_at = now(), updated_by = v_uid where currency = p_currency;
  return found;
end; $$;

create function public.control_cash_snapshot_save(p_made_on date, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
begin
  perform public.control_assert_owner();
  if p_made_on is distinct from public.control_damascus_day(now()) then raise exception 'bad_snapshot: madeOn must be today' using errcode = '22023'; end if;
  return public.control_cash_points_insert(p_made_on, p_rows, 'owner');
end; $$;

insert into public.control_rpc_registry (proname) values
  ('control_cash_data'), ('control_cash_item_add'), ('control_cash_item_cancel'), ('control_cash_settings_set'), ('control_cash_snapshot_save');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217150000', 'control_cash_forecast', array['-- applied from supabase/proposed/55-control-cash-forecast.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
