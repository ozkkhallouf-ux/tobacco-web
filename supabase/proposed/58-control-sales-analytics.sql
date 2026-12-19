-- Migration 58: تحليل المبيعات للمالك — حقائق كميات يومية من الإداري (Sales Analytics & Inventory Intelligence).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة (أساس منظومة الرقابة: control_assert_owner، control_ingest_batch،
-- control_rpc_registry، control_apply_grants). التطبيق بأمر منفصل من المالك فقط.
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_sales_facts       حقيقة يومية: يوم × مادة × قناة × نوع × مرحّل ← أسطر، فواتير، كمية، بونص، كمية بسعر صفري.
--                             كميات فقط بالوحدة الأولى: لا زبون، لا رصيد، لا كلفة، لا سعر. لا حذف: ما اختفى يصير stale.
--   control_sales_days        بصمة كل يوم مغطّى (وجود الصف = اليوم مقروء في مرور كامل؛ غيابه = غير متاح).
--   control_sales_items       أبعاد المواد (المفتاح الثابت، الرمز والاسم للعرض، المجموعة بمعرّفها، الوحدات والمعامل).
--   control_sales_item_units  سجل تغيّر الوحدات/المعامل (إضافة فقط) — لا يُفترض أن المعامل الحالي صالح لكل التاريخ.
--   control_sales_passes      سجل مرورات العامل (بداية/نهاية، التغطية الموثقة) — إضافة فقط.
--   control_sales_readers     من يقرأ التحليل: حساب المالك بمعرّفه الثابت (ozkkhallouf@gmail.com)، لا كل دور owner —
--                             فحساب مزامنة Windows (دوره owner) والموظف والجرد وanon والعامل لا يقرؤون.
--   دوال المالك: control_sales_analytics_meta()، control_sales_analytics_facts(from, to, grain).
--   دوال العامل (عبر control_ingest_batch القائم؛ لا مسار جديد في حارس العامل): sales_pass، sales_items،
--   sales_days_pull، sales_day.
--
-- ما لا يمسّه: inventory_reports (قراءة فقط لأحدث تقرير مخزون من الإداري)، الأسعار، الذمم، الأرصدة، الفواتير،
-- حقائق الربحية (control_profit_facts)، الإداري، الأمين، تيليغرام، cron.
-- العودة: 58-control-sales-analytics-rollback.sql.

begin;

do $$
declare v_reader boolean;
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 58 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261219150000') then
    raise exception 'migration 58 guard: version 20261219150000 already registered';
  end if;
  if to_regclass('public.control_sales_facts') is not null then
    raise exception 'migration 58 guard: control_sales_facts already exists';
  end if;
  if to_regprocedure('public.control_assert_owner()') is null or to_regprocedure('public.control_apply_grants()') is null
     or to_regprocedure('public.control_ingest_batch(text,jsonb)') is null or to_regclass('public.control_rpc_registry') is null then
    raise exception 'migration 58 guard: control base (52) objects missing';
  end if;
  -- قارئ التحليل الوحيد = حساب المالك نفسه بدور owner (نفس المعرّف الثابت لمستلم إشعارات المالك، web-push/policy.ts).
  if to_regclass('auth.users') is not null then
    execute $q$select exists (select 1 from auth.users u where u.id = '3e5f16bb-1cc5-4acd-ade0-7189e54d7dde'
                  and lower(coalesce(u.raw_app_meta_data ->> 'role', '')) = 'owner')$q$ into v_reader;
    if not v_reader then
      raise exception 'migration 58 guard: owner reader 3e5f16bb-… not found with role owner';
    end if;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- القرّاء.
-- ---------------------------------------------------------------------------
create table public.control_sales_readers (
  user_id uuid primary key,
  note text not null,
  added_at timestamptz not null default now()
);
alter table public.control_sales_readers enable row level security; -- بلا سياسة: لا يقرؤه أحد عبر API.
insert into public.control_sales_readers (user_id, note) values ('3e5f16bb-1cc5-4acd-ade0-7189e54d7dde', 'owner account (ozkkhallouf@gmail.com) — migration 58');

create function public.control_sales_is_reader()
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and public.is_owner()
     and exists (select 1 from public.control_sales_readers r where r.user_id = auth.uid());
$$;

create function public.control_sales_assert_reader()
returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.control_assert_owner();
  if not public.control_sales_is_reader() then
    raise exception 'owner_only' using errcode = '42501', detail = 'sales analytics reader allow-list';
  end if;
  return auth.uid();
end; $$;

-- ---------------------------------------------------------------------------
-- الجداول.
-- ---------------------------------------------------------------------------
create table public.control_sales_passes (
  pass_id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  observed_at timestamptz not null,
  snapshot_at timestamptz not null,
  from_day date not null,
  to_day date not null check (to_day >= from_day),
  finished_at timestamptz,
  complete boolean,
  fact_count integer,
  days_changed integer,
  problems integer,
  coverage jsonb,
  warnings jsonb
);
alter table public.control_sales_passes enable row level security;
create policy control_sales_passes_reader on public.control_sales_passes for select to authenticated using (public.control_sales_is_reader());
create trigger control_sales_passes_no_delete before delete on public.control_sales_passes for each row execute function public.control_forbid_mutation();
create trigger control_sales_passes_no_truncate before truncate on public.control_sales_passes for each statement execute function public.control_forbid_mutation();

create table public.control_sales_items (
  item_key text primary key check (length(item_key) between 1 and 120),
  edari_item_id text,
  item_code text,
  item_name text,
  group_id text,
  group_name text,
  unit1_name text,
  unit2_name text,
  unit2_factor numeric check (unit2_factor is null or unit2_factor > 0),
  unit_status text not null check (unit_status in ('ok', 'single', 'factor_missing')),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null
);
alter table public.control_sales_items enable row level security;
create policy control_sales_items_reader on public.control_sales_items for select to authenticated using (public.control_sales_is_reader());
create trigger control_sales_items_no_delete before delete on public.control_sales_items for each row execute function public.control_forbid_mutation();
create trigger control_sales_items_no_truncate before truncate on public.control_sales_items for each statement execute function public.control_forbid_mutation();

create table public.control_sales_item_units (
  id bigint generated always as identity primary key,
  item_key text not null references public.control_sales_items (item_key),
  unit1_name text,
  unit2_name text,
  unit2_factor numeric,
  unit_status text not null,
  observed_at timestamptz not null
);
create index control_sales_item_units_item_idx on public.control_sales_item_units (item_key, observed_at);
alter table public.control_sales_item_units enable row level security;
create policy control_sales_item_units_reader on public.control_sales_item_units for select to authenticated using (public.control_sales_is_reader());
create trigger control_sales_item_units_no_update before update or delete on public.control_sales_item_units for each row execute function public.control_forbid_mutation();
create trigger control_sales_item_units_no_truncate before truncate on public.control_sales_item_units for each statement execute function public.control_forbid_mutation();

create table public.control_sales_days (
  day date primary key,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  fact_count integer not null check (fact_count >= 0),
  pass_id bigint not null references public.control_sales_passes (pass_id),
  updated_at timestamptz not null
);
alter table public.control_sales_days enable row level security;
create policy control_sales_days_reader on public.control_sales_days for select to authenticated using (public.control_sales_is_reader());
create trigger control_sales_days_no_delete before delete on public.control_sales_days for each row execute function public.control_forbid_mutation();
create trigger control_sales_days_no_truncate before truncate on public.control_sales_days for each statement execute function public.control_forbid_mutation();

create table public.control_sales_facts (
  fact_key text primary key check (fact_key ~ '^[0-9a-f]{64}$'),
  day date not null,
  item_key text not null references public.control_sales_items (item_key),
  channel text not null check (channel in ('wholesale', 'retail')),
  kind text not null check (kind in ('sale', 'sale_return')),
  posted boolean not null,
  lines integer not null check (lines >= 0),
  docs integer not null check (docs >= 0),
  qty numeric not null,
  bonus_qty numeric not null default 0,
  zero_price_qty numeric not null default 0,
  zero_price_lines integer not null default 0,
  unit2_input_lines integer not null default 0,
  negative_lines integer not null default 0,
  status text not null default 'active' check (status in ('active', 'stale')),
  pass_id bigint not null references public.control_sales_passes (pass_id),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null
);
create index control_sales_facts_day_idx on public.control_sales_facts (day) where status = 'active';
alter table public.control_sales_facts enable row level security;
create policy control_sales_facts_reader on public.control_sales_facts for select to authenticated using (public.control_sales_is_reader());
create trigger control_sales_facts_no_delete before delete on public.control_sales_facts for each row execute function public.control_forbid_mutation();
create trigger control_sales_facts_no_truncate before truncate on public.control_sales_facts for each statement execute function public.control_forbid_mutation();

-- أيام مرور غير منتهٍ: تُخزَّن هنا ولا تمسّ الحقائق المعروضة. إنهاء المرور يطبّقها كلها في معاملة واحدة، فلا يرى المالك أبداً
-- خليطاً من مرورين (فاتورة نُقل تاريخها بين يومين لا تظهر مرتين ولا تختفي)، ومرور فشل في منتصفه لا يغيّر شيئاً معروضاً.
-- لا سياسة قراءة: لا يراها أحد عبر الـAPI.
create table public.control_sales_day_stage (
  pass_id bigint not null references public.control_sales_passes (pass_id),
  day date not null,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  facts jsonb not null check (jsonb_typeof(facts) = 'array'),
  observed_at timestamptz not null,
  primary key (pass_id, day)
);
alter table public.control_sales_day_stage enable row level security;

-- ---------------------------------------------------------------------------
-- العامل (تُستدعى عبر control_ingest_batch الذي يتحقق من accounting_provider_assert_worker()).
-- ---------------------------------------------------------------------------
create function public.control_ingest_sales_pass(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_phase text := p_batch ->> 'phase'; v_id bigint; v_from date; v_to date; v_staged integer := 0; v_facts integer := 0; v_stale integer := 0;
  v_row record; v_res jsonb;
begin
  if v_phase = 'start' then
    v_from := (p_batch ->> 'fromDay')::date; v_to := (p_batch ->> 'toDay')::date;
    if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 1500
       or (p_batch ->> 'observedAt') is null or (p_batch ->> 'snapshotAt') is null then
      raise exception 'bad_batch: observedAt, snapshotAt, fromDay ≤ toDay required' using errcode = '22023';
    end if;
    -- مرور سابق لم يُنهَ (فشل العامل): أيامه المرحلية تُهمل، فلم تُعرض أصلاً.
    delete from public.control_sales_day_stage s using public.control_sales_passes p where p.pass_id = s.pass_id and p.finished_at is null;
    insert into public.control_sales_passes (observed_at, snapshot_at, from_day, to_day)
    values ((p_batch ->> 'observedAt')::timestamptz, (p_batch ->> 'snapshotAt')::timestamptz, v_from, v_to)
    returning pass_id into v_id;
    return jsonb_build_object('passId', v_id);
  elsif v_phase = 'finish' then
    v_id := (p_batch ->> 'passId')::bigint;
    if coalesce((p_batch ->> 'complete')::boolean, false) is not true then
      raise exception 'bad_batch: only a complete pass can be finished' using errcode = '22023';
    end if;
    perform 1 from public.control_sales_passes where pass_id = v_id and finished_at is null
       and pass_id = (select max(pass_id) from public.control_sales_passes) for update;
    if not found then raise exception 'bad_batch: pass % unknown or already finished', v_id using errcode = '22023'; end if;
    select count(*) into v_staged from public.control_sales_day_stage where pass_id = v_id;
    if (p_batch ->> 'daysChanged') is not null and v_staged <> (p_batch ->> 'daysChanged')::integer then
      raise exception 'bad_batch: % days staged but daysChanged = %', v_staged, p_batch ->> 'daysChanged' using errcode = '22023';
    end if;
    for v_row in select day, digest, facts, observed_at from public.control_sales_day_stage where pass_id = v_id order by day loop
      v_res := public.control_sales_apply_day(v_id, v_row.day, v_row.digest, v_row.facts, v_row.observed_at);
      v_facts := v_facts + (v_res ->> 'facts')::integer;
      v_stale := v_stale + (v_res ->> 'stale')::integer;
    end loop;
    delete from public.control_sales_day_stage where pass_id = v_id;
    update public.control_sales_passes set finished_at = now(), complete = true,
      fact_count = (p_batch ->> 'factCount')::integer, days_changed = (p_batch ->> 'daysChanged')::integer,
      problems = coalesce((p_batch ->> 'problems')::integer, 0),
      coverage = case when jsonb_typeof(p_batch -> 'coverage') = 'object' then p_batch -> 'coverage' else null end,
      warnings = case when jsonb_typeof(p_batch -> 'warnings') = 'array' then p_batch -> 'warnings' else '[]'::jsonb end
    where pass_id = v_id and finished_at is null;
    return jsonb_build_object('passId', v_id, 'finished', true, 'daysApplied', v_staged, 'facts', v_facts, 'stale', v_stale);
  end if;
  raise exception 'bad_batch: phase start|finish' using errcode = '22023';
end; $$;

create function public.control_ingest_sales_items(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare i jsonb; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; n integer := 0; n_units integer := 0;
  v_key text; v_prev record; v_factor numeric;
begin
  if v_at is null or jsonb_typeof(p_batch -> 'items') is distinct from 'array' or jsonb_array_length(p_batch -> 'items') > 1000 then
    raise exception 'bad_batch: observedAt and items[] (≤1000) required' using errcode = '22023';
  end if;
  for i in select * from jsonb_array_elements(p_batch -> 'items') loop
    v_key := i ->> 'itemKey';
    v_factor := nullif(i ->> 'unit2Factor', '')::numeric;
    if v_key is null or length(v_key) = 0 then raise exception 'bad_batch: itemKey required' using errcode = '22023'; end if;
    select unit1_name, unit2_name, unit2_factor, unit_status into v_prev from public.control_sales_items where item_key = v_key;
    insert into public.control_sales_items as t (item_key, edari_item_id, item_code, item_name, group_id, group_name, unit1_name, unit2_name, unit2_factor, unit_status, first_seen_at, last_seen_at)
    values (v_key, i ->> 'edariItemId', i ->> 'itemCode', i ->> 'itemName', i ->> 'groupId', i ->> 'groupName', i ->> 'unit1Name', i ->> 'unit2Name', v_factor,
            coalesce(i ->> 'unitStatus', 'single'), v_at, v_at)
    on conflict (item_key) do update set edari_item_id = excluded.edari_item_id, item_code = excluded.item_code, item_name = excluded.item_name,
      group_id = excluded.group_id, group_name = excluded.group_name, unit1_name = excluded.unit1_name, unit2_name = excluded.unit2_name,
      unit2_factor = excluded.unit2_factor, unit_status = excluded.unit_status, last_seen_at = greatest(t.last_seen_at, excluded.last_seen_at);
    if v_prev is null or v_prev.unit1_name is distinct from (i ->> 'unit1Name') or v_prev.unit2_name is distinct from (i ->> 'unit2Name')
       or v_prev.unit2_factor is distinct from v_factor or v_prev.unit_status is distinct from coalesce(i ->> 'unitStatus', 'single') then
      insert into public.control_sales_item_units (item_key, unit1_name, unit2_name, unit2_factor, unit_status, observed_at)
      values (v_key, i ->> 'unit1Name', i ->> 'unit2Name', v_factor, coalesce(i ->> 'unitStatus', 'single'), v_at);
      n_units := n_units + 1;
    end if;
    n := n + 1;
  end loop;
  return jsonb_build_object('items', n, 'unitChanges', n_units);
end; $$;

create function public.control_ingest_sales_days_pull(p_batch jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_from date := (p_batch ->> 'fromDay')::date; v_to date := (p_batch ->> 'toDay')::date;
begin
  if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 1500 then
    raise exception 'bad_batch: fromDay ≤ toDay required' using errcode = '22023';
  end if;
  return jsonb_build_object('days', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'digest', digest) order by day)
    from public.control_sales_days where day between v_from and v_to), '[]'::jsonb));
end; $$;

-- تطبيق يوم واحد (داخلية، يستدعيها إنهاء المرور وحده؛ ليست control_ingest_* فلا تصلها control_ingest_batch): كل حقائق
-- اليوم في الدفعة؛ ما كان نشطاً ولم يرد ⇒ stale (فاتورة حُذفت أو نُقل تاريخها أو تغيّر ترحيلها أو مادتها). المجموع
-- يُستبدل بالمفتاح، فإعادة الإرسال لا تضاعف شيئاً.
create function public.control_sales_apply_day(p_pass bigint, p_day date, p_digest text, p_facts jsonb, p_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare f jsonb; v_keys text[] := '{}'; n integer := 0; n_stale integer;
begin
  for f in select * from jsonb_array_elements(p_facts) loop
    insert into public.control_sales_facts as t (fact_key, day, item_key, channel, kind, posted, lines, docs, qty, bonus_qty, zero_price_qty, zero_price_lines,
      unit2_input_lines, negative_lines, status, pass_id, first_seen_at, last_seen_at)
    values (f ->> 'factKey', p_day, f ->> 'itemKey', f ->> 'channel', f ->> 'kind', (f ->> 'posted')::boolean, (f ->> 'lines')::integer, (f ->> 'docs')::integer,
      (f ->> 'qty')::numeric, coalesce((f ->> 'bonusQty')::numeric, 0), coalesce((f ->> 'zeroPriceQty')::numeric, 0), coalesce((f ->> 'zeroPriceLines')::integer, 0),
      coalesce((f ->> 'unit2InputLines')::integer, 0), coalesce((f ->> 'negativeLines')::integer, 0), 'active', p_pass, p_at, p_at)
    on conflict (fact_key) do update set lines = excluded.lines, docs = excluded.docs, qty = excluded.qty, bonus_qty = excluded.bonus_qty,
      zero_price_qty = excluded.zero_price_qty, zero_price_lines = excluded.zero_price_lines, unit2_input_lines = excluded.unit2_input_lines,
      negative_lines = excluded.negative_lines, status = 'active', pass_id = excluded.pass_id, last_seen_at = excluded.last_seen_at
    where t.day = excluded.day and t.last_seen_at <= excluded.last_seen_at;
    v_keys := v_keys || (f ->> 'factKey');
    n := n + 1;
  end loop;
  update public.control_sales_facts set status = 'stale', last_seen_at = p_at, pass_id = p_pass
   where day = p_day and status = 'active' and not (fact_key = any (v_keys));
  get diagnostics n_stale = row_count;
  insert into public.control_sales_days as d (day, digest, fact_count, pass_id, updated_at) values (p_day, p_digest, n, p_pass, p_at)
  on conflict (day) do update set digest = excluded.digest, fact_count = excluded.fact_count, pass_id = excluded.pass_id, updated_at = excluded.updated_at;
  return jsonb_build_object('day', p_day, 'facts', n, 'stale', n_stale);
end; $$;
revoke all on function public.control_sales_apply_day(bigint, date, text, jsonb, timestamptz) from public, anon, authenticated, service_role;

-- يوم من مرور مفتوح: يُتحقق منه كاملاً الآن (فيُرفض الخطأ فوراً) ثم يُخزَّن مرحلياً؛ لا يتغيّر شيء معروض حتى إنهاء المرور.
-- إعادة إرسال اليوم نفسه في المرور نفسه تستبدل نسخته المرحلية.
create function public.control_ingest_sales_day(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_day date := (p_batch ->> 'day')::date; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz;
  v_pass bigint := (p_batch ->> 'passId')::bigint; v_digest text := p_batch ->> 'digest'; f jsonb; v_keys text[] := '{}'; n integer := 0;
begin
  if v_day is null or v_at is null or v_pass is null or v_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_batch -> 'facts') is distinct from 'array' or jsonb_array_length(p_batch -> 'facts') > 5000 then
    raise exception 'bad_batch: day, observedAt, passId, digest and facts[] (≤5000) required' using errcode = '22023';
  end if;
  -- المرور المفتوح الأحدث وحده: مرور قديم تُرك مفتوحاً (عامل فشل) لا يقبل أياماً ولا يُنهى بعد بدء مرور أحدث.
  if not exists (select 1 from public.control_sales_passes where pass_id = v_pass and finished_at is null and v_day between from_day and to_day
                  and pass_id = (select max(pass_id) from public.control_sales_passes)) then
    raise exception 'bad_batch: pass % is not open or day % is outside its range', v_pass, v_day using errcode = '22023';
  end if;
  for f in select * from jsonb_array_elements(p_batch -> 'facts') loop
    if (f ->> 'day')::date is distinct from v_day then raise exception 'bad_batch: fact of another day' using errcode = '22023'; end if;
    if (f ->> 'qty') is null or (f ->> 'posted') is null then raise exception 'bad_batch: qty and posted required' using errcode = '22023'; end if;
    if coalesce(f ->> 'factKey', '') !~ '^[0-9a-f]{64}$' or (f ->> 'factKey') = any (v_keys) then
      raise exception 'bad_batch: factKey must be unique 64-hex' using errcode = '22023';
    end if;
    if (f ->> 'channel') not in ('wholesale', 'retail') or (f ->> 'kind') not in ('sale', 'sale_return') then
      raise exception 'bad_batch: channel wholesale|retail, kind sale|sale_return' using errcode = '22023';
    end if;
    if not exists (select 1 from public.control_sales_items where item_key = f ->> 'itemKey') then
      raise exception 'bad_batch: unknown itemKey %', f ->> 'itemKey' using errcode = '22023';
    end if;
    v_keys := v_keys || (f ->> 'factKey');
    n := n + 1;
  end loop;
  insert into public.control_sales_day_stage (pass_id, day, digest, facts, observed_at) values (v_pass, v_day, v_digest, p_batch -> 'facts', v_at)
  on conflict (pass_id, day) do update set digest = excluded.digest, facts = excluded.facts, observed_at = excluded.observed_at;
  return jsonb_build_object('day', v_day, 'facts', n, 'staged', true);
end; $$;

-- ---------------------------------------------------------------------------
-- المالك (قارئ التحليل وحده).
-- ---------------------------------------------------------------------------
-- الأبعاد وحالة المزامنة وأحدث تقرير مخزون من الإداري (مفتاح المادة والكمية فقط؛ مستودع الأمانة مستبعد أصلاً فيه).
create function public.control_sales_analytics_meta()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_last record; v_running record; v_stock record;
begin
  perform public.control_sales_assert_reader();
  select pass_id, observed_at, snapshot_at, from_day, to_day, finished_at, fact_count, days_changed, problems, coverage, warnings into v_last
    from public.control_sales_passes where finished_at is not null and complete order by pass_id desc limit 1;
  select pass_id, started_at into v_running
    from public.control_sales_passes where finished_at is null and pass_id > coalesce(v_last.pass_id, 0) order by pass_id desc limit 1;
  select created_at, report_date, items into v_stock from public.inventory_reports
   where source = 'ameen_sql_agent' and summary ->> 'provider' = 'edari' order by created_at desc limit 1;
  return jsonb_build_object(
    'lastPass', case when v_last.pass_id is null then null else jsonb_build_object('passId', v_last.pass_id, 'observedAt', v_last.observed_at,
      'snapshotAt', v_last.snapshot_at, 'fromDay', v_last.from_day, 'toDay', v_last.to_day, 'finishedAt', v_last.finished_at, 'factCount', v_last.fact_count,
      'daysChanged', v_last.days_changed, 'problems', v_last.problems, 'coverage', v_last.coverage, 'warnings', v_last.warnings) end,
    'runningPass', case when v_running.pass_id is null then null else jsonb_build_object('passId', v_running.pass_id, 'startedAt', v_running.started_at) end,
    'coveredDays', jsonb_build_object('from', (select min(day) from public.control_sales_days), 'to', (select max(day) from public.control_sales_days),
      'count', (select count(*) from public.control_sales_days)),
    'items', coalesce((select jsonb_agg(jsonb_build_object('itemKey', item_key, 'code', item_code, 'name', item_name, 'groupId', group_id, 'groupName', group_name,
      'unit1Name', unit1_name, 'unit2Name', unit2_name, 'unit2Factor', unit2_factor, 'unitStatus', unit_status) order by item_key) from public.control_sales_items), '[]'::jsonb),
    'unitHistory', coalesce((select jsonb_agg(jsonb_build_object('itemKey', u.item_key, 'unit1Name', u.unit1_name, 'unit2Name', u.unit2_name, 'unit2Factor', u.unit2_factor,
      'unitStatus', u.unit_status, 'observedAt', u.observed_at) order by u.item_key, u.observed_at)
      from public.control_sales_item_units u where u.item_key in (select item_key from public.control_sales_item_units group by item_key having count(*) > 1)), '[]'::jsonb),
    'stock', case when v_stock.created_at is null then null else jsonb_build_object('createdAt', v_stock.created_at, 'reportDate', v_stock.report_date, 'provider', 'edari',
      'items', coalesce((select jsonb_agg(jsonb_build_object('k', e ->> 'itemGuid', 'q', e -> 'stockQty')) from jsonb_array_elements(v_stock.items) e
        where coalesce(e ->> 'itemGuid', '') <> '' and jsonb_typeof(e -> 'stockQty') = 'number'), '[]'::jsonb)) end
  );
end; $$;

-- مجاميع الحقائق النشطة لفترة: مادة × قناة × نوع (× شهر أو يوم حسب grain)، المرحّل وحده (كتقرير الإداري)، وغير
-- المرحّل مجموعاً منفصلاً للإعلان. التغطية: الأيام المغطّاة في الفترة وقائمة الناقص. لا اسم زبون ولا مبلغ.
create function public.control_sales_analytics_facts(p_from date, p_to date, p_grain text default 'total')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_days integer; v_covered integer; v_rows integer; v_limit constant integer := 60000;
begin
  perform public.control_sales_assert_reader();
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 800 then
    raise exception 'bad_range: from ≤ to, up to 800 days' using errcode = '22023';
  end if;
  if p_grain not in ('total', 'month', 'day') then raise exception 'bad_grain: total|month|day' using errcode = '22023'; end if;
  if p_grain = 'day' and p_to - p_from > 93 then raise exception 'bad_range: day grain up to 93 days' using errcode = '22023'; end if;
  v_days := p_to - p_from + 1;
  select count(*) into v_covered from public.control_sales_days where day between p_from and p_to;
  select count(*) into v_rows from (
    select 1 from public.control_sales_facts f where f.status = 'active' and f.posted and f.day between p_from and p_to
     group by f.item_key, f.channel, f.kind, case p_grain when 'month' then to_char(f.day, 'YYYY-MM') when 'day' then to_char(f.day, 'YYYY-MM-DD') else '' end) x;
  return jsonb_build_object(
    'from', p_from, 'to', p_to, 'grain', p_grain, 'days', v_days, 'coveredDays', v_covered,
    'missingDays', case when v_covered = v_days then '[]'::jsonb else coalesce((select jsonb_agg(d::date order by d) from generate_series(p_from, p_to, interval '1 day') d
      where not exists (select 1 from public.control_sales_days s where s.day = d::date)), '[]'::jsonb) end,
    'rowCount', v_rows, 'truncated', v_rows > v_limit,
    'rows', coalesce((select jsonb_agg(jsonb_build_array(r.period, r.item_key, r.channel, r.kind, r.qty, r.bonus_qty, r.zero_price_qty, r.lines, r.docs) order by r.period, r.item_key, r.channel, r.kind)
      from (select case p_grain when 'month' then to_char(f.day, 'YYYY-MM') when 'day' then to_char(f.day, 'YYYY-MM-DD') else '' end as period,
                   f.item_key, f.channel, f.kind, sum(f.qty) qty, sum(f.bonus_qty) bonus_qty, sum(f.zero_price_qty) zero_price_qty, sum(f.lines) lines, sum(f.docs) docs
              from public.control_sales_facts f where f.status = 'active' and f.posted and f.day between p_from and p_to
             group by 1, 2, 3, 4 order by 1, 2, 3, 4 limit v_limit) r), '[]'::jsonb),
    'unposted', (select jsonb_build_object('lines', coalesce(sum(lines), 0), 'qty', coalesce(sum(qty), 0)) from public.control_sales_facts
                  where status = 'active' and not posted and day between p_from and p_to)
  );
end; $$;

insert into public.control_rpc_registry (proname) values ('control_sales_analytics_meta'), ('control_sales_analytics_facts'), ('control_sales_is_reader');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261219150000', 'control_sales_analytics', array['-- applied from supabase/proposed/58-control-sales-analytics.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
