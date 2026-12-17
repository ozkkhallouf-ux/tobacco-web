-- Migration 53: منظومة الرقابة — امتثال المبيعات الفعلية وسلامة الأسعار (المشروع 2).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة. التطبيق بأمر منفصل من المالك فقط (ملف لصق ذرّي).
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_sales_findings    مخالفات البيع كما يقيّمها المحرك (src/control-sales-compliance.js) على جهاز الإداري.
--                             مشتقة لا تاريخية: آخر تقييم يحدّث القيم، وأول رصد يبقى؛ ما زال من التقييم الكامل
--                             يصبح cleared (لا يُحذف). الكتابة للعامل وحده عبر control_ingest_batch.
--   control_sales_exceptions  استثناءات/عروض يعتمدها المالك (نطاق: مادة/مجموعة/زبون/قناة/أنواع + صلاحية).
--                             لا حذف: الإلغاء = revoked_at. تُطبَّق عند القراءة ⇒ التصنيف «استثناء معتمد».
--   control_sales_reviews     مراجعات المالك على المخالفة. append-only.
--   control_sales_list / control_sales_summary / control_sales_review /
--   control_sales_exception_add / control_sales_exception_revoke / control_sales_exceptions_list   (المالك وحده)
--
-- ما لا يمسّه: الفواتير، الأسعار المعتمدة (approved_price_items)، الأرصدة، الإداري، الأمين.
-- العودة: 53-control-sales-compliance-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 53 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217130000') then
    raise exception 'migration 53 guard: version 20261217130000 already registered';
  end if;
  if to_regclass('public.control_sales_findings') is not null then
    raise exception 'migration 53 guard: control_sales_findings already exists';
  end if;
end $$;

create table public.control_sales_findings (
  finding_key text primary key check (finding_key ~ '^[0-9a-f]{64}$'),
  finding_type text not null check (finding_type in ('zero_price','below_cost','below_approved','above_approved','unit_factor_error',
    'channel_misuse','stale_price','unusual_discount','fx_mismatch','missing_approved_price')),
  classification text not null check (classification in ('confirmed','possible','needs_review','insufficient_data')),
  severity text not null check (severity in ('info','low','medium','high','critical')),
  doc_key text not null,
  line_id text,
  doc_number text,
  sale_date date not null,
  channel text check (channel in ('wholesale','retail')),
  party_id text,
  party_name text,
  item_id text,
  item_name text,
  group_id text,
  group_name text,
  currency text check (currency in ('USD','SYP')),
  qty numeric,
  actual_unit_usd numeric,
  expected_unit_usd numeric,
  deviation_pct numeric,
  impact_usd numeric,
  reason text not null,
  recurring boolean not null default false,
  recurring_count integer not null default 1,
  posted boolean not null default true,
  status text not null default 'active' check (status in ('active','cleared')),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  cleared_at timestamptz,
  -- لا ادعاء موظف: الإداري لا يسجّل منفّذ السطر بحقل مثبت.
  actor text,
  actor_evidence text not null default 'not_available_in_source',
  constraint control_sales_actor_needs_evidence check (actor is null or actor_evidence <> 'not_available_in_source')
);
create index control_sales_findings_date_idx on public.control_sales_findings (sale_date desc);
create index control_sales_findings_party_idx on public.control_sales_findings (party_id);
create index control_sales_findings_item_idx on public.control_sales_findings (item_id);
alter table public.control_sales_findings enable row level security;
create policy control_sales_findings_owner_read on public.control_sales_findings for select to authenticated using (public.is_owner());

create table public.control_sales_exceptions (
  id bigserial primary key,
  label text not null check (length(label) between 2 and 200),
  item_id text,
  group_id text,
  party_id text,
  channel text check (channel in ('wholesale','retail')),
  finding_types text[] not null default '{}',
  valid_from date not null,
  valid_to date,
  note text not null default '' check (length(note) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid,
  constraint control_sales_exceptions_window check (valid_to is null or valid_to >= valid_from),
  -- استثناء بلا أي نطاق = إسكات كل المخالفات: مرفوض.
  constraint control_sales_exceptions_scoped check (item_id is not null or group_id is not null or party_id is not null)
);
alter table public.control_sales_exceptions enable row level security;
create policy control_sales_exceptions_owner_read on public.control_sales_exceptions for select to authenticated using (public.is_owner());

-- الاستثناء لا يُحذف ولا يُعدَّل نطاقه؛ المسموح الوحيد: ضبط revoked_at/revoked_by مرة واحدة.
create function public.control_sales_exceptions_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'control_record_immutable: DELETE on control_sales_exceptions is not allowed' using errcode = '42501'; end if;
  if old.revoked_at is not null
     or (to_jsonb(new) - 'revoked_at' - 'revoked_by') is distinct from (to_jsonb(old) - 'revoked_at' - 'revoked_by') then
    raise exception 'control_record_immutable: only a single revoke is allowed' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger control_sales_exceptions_guard before update or delete on public.control_sales_exceptions
  for each row execute function public.control_sales_exceptions_guard();
create trigger control_sales_exceptions_no_truncate before truncate on public.control_sales_exceptions
  for each statement execute function public.control_forbid_mutation();

create table public.control_sales_reviews (
  id bigserial primary key,
  finding_key text not null references public.control_sales_findings (finding_key),
  status text not null check (status in ('reviewed','approved','escalated','false_positive')),
  note text not null default '' check (length(note) <= 2000),
  reviewer uuid not null,
  created_at timestamptz not null default now()
);
create index control_sales_reviews_key_idx on public.control_sales_reviews (finding_key, created_at desc);
alter table public.control_sales_reviews enable row level security;
create policy control_sales_reviews_owner_read on public.control_sales_reviews for select to authenticated using (public.is_owner());
create trigger control_sales_reviews_immutable before update or delete on public.control_sales_reviews
  for each row execute function public.control_forbid_mutation();
create trigger control_sales_reviews_no_truncate before truncate on public.control_sales_reviews
  for each statement execute function public.control_forbid_mutation();
-- المخالفة لا تُحذف (cleared فقط)؛ التحديث للعامل عبر الإدخال.
create function public.control_sales_findings_no_delete()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'control_record_immutable: DELETE on control_sales_findings is not allowed' using errcode = '42501';
end; $$;
create trigger control_sales_findings_no_delete before delete on public.control_sales_findings
  for each row execute function public.control_sales_findings_no_delete();
create trigger control_sales_findings_no_truncate before truncate on public.control_sales_findings
  for each statement execute function public.control_forbid_mutation();

-- ---------------------------------------------------------------------------
-- الإدخال من العامل.
-- ---------------------------------------------------------------------------
create function public.control_ingest_sales_findings(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare f jsonb; v_at timestamptz; v_new boolean; n_in integer := 0; n_up integer := 0; n_alert integer := 0;
begin
  if jsonb_typeof(p_batch -> 'findings') is distinct from 'array' or jsonb_array_length(p_batch -> 'findings') > 500 then
    raise exception 'bad_batch: findings[] (≤500) required' using errcode = '22023';
  end if;
  v_at := (p_batch ->> 'observedAt')::timestamptz;
  if v_at is null then raise exception 'bad_batch: observedAt required' using errcode = '22023'; end if;
  for f in select * from jsonb_array_elements(p_batch -> 'findings') loop
    -- missing_cost معلومة للمحرك فقط، لا تُخزَّن كمخالفة.
    if f ->> 'type' = 'missing_cost' then continue; end if;
    insert into public.control_sales_findings as t (
      finding_key, finding_type, classification, severity, doc_key, line_id, doc_number, sale_date, channel,
      party_id, party_name, item_id, item_name, group_id, group_name, currency, qty, actual_unit_usd, expected_unit_usd,
      deviation_pct, impact_usd, reason, recurring, recurring_count, posted, status, first_seen_at, last_seen_at)
    values (
      f ->> 'findingKey', f ->> 'type', f ->> 'classification', f ->> 'severity', f ->> 'docKey', nullif(f ->> 'lineId', ''),
      f ->> 'docNumber', (f ->> 'date')::date, nullif(f ->> 'channel', ''), f ->> 'partyId', f ->> 'partyName',
      f ->> 'itemId', f ->> 'itemName', f ->> 'groupId', f ->> 'groupName', nullif(f ->> 'currency', ''),
      nullif(f ->> 'qty', '')::numeric, nullif(f ->> 'actualUnitUsd', '')::numeric, nullif(f ->> 'expectedUnitUsd', '')::numeric,
      nullif(f ->> 'deviationPct', '')::numeric, nullif(f ->> 'impactUsd', '')::numeric, coalesce(f ->> 'reason', ''),
      coalesce((f ->> 'recurring')::boolean, false), coalesce((f ->> 'recurringCount')::integer, 1),
      coalesce((f ->> 'posted')::boolean, true), 'active', v_at, v_at)
    on conflict (finding_key) do update set
      classification = excluded.classification, severity = excluded.severity, doc_number = excluded.doc_number,
      sale_date = excluded.sale_date, channel = excluded.channel, party_id = excluded.party_id, party_name = excluded.party_name,
      item_name = excluded.item_name, group_id = excluded.group_id, group_name = excluded.group_name, currency = excluded.currency,
      qty = excluded.qty, actual_unit_usd = excluded.actual_unit_usd, expected_unit_usd = excluded.expected_unit_usd,
      deviation_pct = excluded.deviation_pct, impact_usd = excluded.impact_usd, reason = excluded.reason,
      recurring = excluded.recurring, recurring_count = excluded.recurring_count, posted = excluded.posted,
      status = 'active', cleared_at = null, last_seen_at = greatest(t.last_seen_at, excluded.last_seen_at)
    returning (xmax = 0) into v_new;
    if v_new then
      n_in := n_in + 1;
      if f ->> 'classification' = 'confirmed' and public.control_enqueue_alert('sales:' || (f ->> 'findingKey'), 'sales', f ->> 'severity',
           'مخالفة بيع: ' || coalesce(f ->> 'typeLabel', f ->> 'type') || coalesce(' — فاتورة ' || nullif(f ->> 'docNumber', ''), ''),
           coalesce(f ->> 'partyName', '') || coalesce(' · ' || nullif(f ->> 'itemName', ''), '') || coalesce(' · أثر ' || (f ->> 'impactUsd') || '$', ''),
           jsonb_build_object('findingKey', f ->> 'findingKey')) then
        n_alert := n_alert + 1;
      end if;
    else
      n_up := n_up + 1;
    end if;
  end loop;
  return jsonb_build_object('inserted', n_in, 'updated', n_up, 'alertsQueued', n_alert);
end; $$;

-- نهاية تقييم كامل: ما لم يُرَ في هذا التقييم ضمن النافذة يصبح cleared (لا حذف). تقييم غير كامل ⇒ لا شيء.
create function public.control_ingest_sales_scope(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; v_from date := (p_batch ->> 'fromDay')::date; n integer;
begin
  if v_at is null or v_from is null then raise exception 'bad_batch: observedAt and fromDay required' using errcode = '22023'; end if;
  if coalesce((p_batch ->> 'complete')::boolean, false) is not true then
    return jsonb_build_object('cleared', 0, 'reason', 'incomplete_pass');
  end if;
  update public.control_sales_findings set status = 'cleared', cleared_at = v_at
   where status = 'active' and sale_date >= v_from and last_seen_at < v_at;
  get diagnostics n = row_count;
  return jsonb_build_object('cleared', n);
end; $$;

-- ---------------------------------------------------------------------------
-- دوال المالك.
-- ---------------------------------------------------------------------------
-- أحدث استثناء نشط يطابق المخالفة (الأدق نطاقاً أولاً، كقاعدة ERPNext)، أو null.
create function public.control_sales_exception_for(f public.control_sales_findings)
returns bigint language sql stable set search_path = '' as $$
  select x.id from public.control_sales_exceptions x
   where x.revoked_at is null
     and f.sale_date >= x.valid_from and (x.valid_to is null or f.sale_date <= x.valid_to)
     and (x.item_id is null or x.item_id = f.item_id)
     and (x.group_id is null or x.group_id = f.group_id)
     and (x.party_id is null or x.party_id = f.party_id)
     and (x.channel is null or x.channel = f.channel)
     and (cardinality(x.finding_types) = 0 or f.finding_type = any (x.finding_types))
   order by ((x.item_id is not null)::int + (x.party_id is not null)::int + (x.group_id is not null)::int
             + (x.channel is not null)::int + (cardinality(x.finding_types) > 0)::int) desc, x.created_at desc, x.id desc
   limit 1;
$$;

create function public.control_sales_effective(p_filters jsonb)
returns table (f public.control_sales_findings, effective_class text, exception_id bigint, review_status text, review_note text)
language sql stable set search_path = '' as $$
  with base as (
    select t as f, public.control_sales_exception_for(t) as exception_id, r.status as review_status, r.note as review_note
      from public.control_sales_findings t
      left join lateral (select x.status, x.note from public.control_sales_reviews x where x.finding_key = t.finding_key
                          order by x.created_at desc, x.id desc limit 1) r on true
     where (coalesce(p_filters ->> 'includeCleared', 'false') = 'true' or t.status = 'active')
       and (p_filters ->> 'fromDay' is null or t.sale_date >= (p_filters ->> 'fromDay')::date)
       and (p_filters ->> 'toDay' is null or t.sale_date <= (p_filters ->> 'toDay')::date)
       and (coalesce(p_filters ->> 'type', '') = '' or t.finding_type = p_filters ->> 'type')
       and (coalesce(p_filters ->> 'channel', '') = '' or t.channel = p_filters ->> 'channel')
       and (coalesce(p_filters ->> 'itemId', '') = '' or t.item_id = p_filters ->> 'itemId')
       and (coalesce(p_filters ->> 'groupId', '') = '' or t.group_id = p_filters ->> 'groupId')
       and (coalesce(p_filters ->> 'party', '') = '' or t.party_id = p_filters ->> 'party'
            or t.party_name ilike '%' || replace(replace(replace(p_filters ->> 'party', '\', ''), '%', ''), '_', '') || '%')
       and (coalesce(p_filters ->> 'recurringOnly', 'false') <> 'true' or t.recurring)
  )
  select b.f, case when b.exception_id is not null then 'approved_exception' else (b.f).classification end,
         b.exception_id, coalesce(b.review_status, 'open'), b.review_note
    from base b
   where coalesce(p_filters ->> 'classification', '') = ''
      or (case when b.exception_id is not null then 'approved_exception' else (b.f).classification end) = p_filters ->> 'classification';
$$;

create function public.control_sales_list(p_filters jsonb default '{}'::jsonb, p_limit integer default 100, p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare f jsonb := coalesce(p_filters, '{}'::jsonb); v_rows jsonb; v_total bigint;
begin
  perform public.control_assert_owner();
  if jsonb_typeof(f) <> 'object' then raise exception 'bad_filters' using errcode = '22023'; end if;
  select count(*) into v_total from public.control_sales_effective(f);
  select coalesce(jsonb_agg(to_jsonb(p.f) || jsonb_build_object('effective_class', p.effective_class, 'exception_id', p.exception_id,
           'review_status', p.review_status, 'review_note', p.review_note)
           order by (p.f).sale_date desc, (p.f).impact_usd asc nulls last, (p.f).finding_key), '[]'::jsonb)
    into v_rows
    from (select * from public.control_sales_effective(f) e
           order by (e.f).sale_date desc, (e.f).impact_usd asc nulls last, (e.f).finding_key
           limit least(greatest(coalesce(p_limit, 100), 1), 500) offset greatest(coalesce(p_offset, 0), 0)) p;
  return jsonb_build_object('rows', v_rows, 'total', v_total);
end; $$;

-- الملخص: الأثر يجمع «المؤكد» و«المحتمل» منفصلين؛ الاستثناءات المعتمدة وغير الكافية خارج الأثر.
-- بلا عدّ مزدوج (نفس قاعدة countedImpacts في src/control-sales-compliance.js): سطر يحمل مخالفتين لنقص الإيراد نفسه
-- (تحت الكلفة + تحت المعتمد) يُحسب أثره مرة واحدة = أسوأ مؤكد فيه، و«المحتمل» = الزيادة فوقه فقط. المخالفات كلها تبقى.
-- فاتورة غير مرحّلة (posted=false) مسودة: أثرها صفر في المؤكد/المحتمل (كما في countedImpacts ومحرك الربحية)،
-- ويُعرض منفصلاً في unpostedImpactUsd؛ المخالفة نفسها تبقى في العدّ والقائمة للمراجعة.
create function public.control_sales_summary(p_filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare f jsonb := coalesce(p_filters, '{}'::jsonb) - 'classification'; v jsonb;
begin
  perform public.control_assert_owner();
  with e0 as (
    select (x.f).*, x.effective_class,
           min((x.f).impact_usd) filter (where x.effective_class = 'confirmed')
             over (partition by (x.f).doc_key, (x.f).line_id) as line_confirmed_min,
           row_number() over (partition by (x.f).doc_key, (x.f).line_id, x.effective_class
                              order by coalesce((x.f).impact_usd, 0) asc, (x.f).finding_key) as line_rank
      from public.control_sales_effective(f) x
  ), e as (
    select e0.*,
           case when not posted and effective_class in ('confirmed','possible') then 0
                when effective_class not in ('confirmed','possible') or coalesce(line_id, '') = '' then impact_usd
                when line_rank > 1 then 0
                when effective_class = 'confirmed' then impact_usd
                when line_confirmed_min is null then impact_usd
                else least(coalesce(impact_usd, 0), line_confirmed_min) - line_confirmed_min end as counted_impact
      from e0
  ),
  dims as (
    select 'class' as dim, effective_class as key, null::text as label, effective_class as cls, counted_impact from e
    union all select 'type', finding_type, null, effective_class, counted_impact from e
    union all select 'day', sale_date::text, null, effective_class, counted_impact from e
    union all select 'month', to_char(sale_date, 'YYYY-MM'), null, effective_class, counted_impact from e
    union all select 'party', party_id, max(party_name) over (partition by party_id), effective_class, counted_impact from e
    union all select 'item', item_id, max(item_name) over (partition by item_id), effective_class, counted_impact from e
    union all select 'group', group_id, max(group_name) over (partition by group_id), effective_class, counted_impact from e
    union all select 'channel', channel, null, effective_class, counted_impact from e
  ), agg as (
    select dim, key, max(label) as label, count(*) as n,
           count(*) filter (where cls = 'confirmed') as confirmed,
           count(*) filter (where cls = 'possible') as possible,
           round(coalesce(sum(counted_impact) filter (where cls = 'confirmed'), 0), 2) as confirmed_impact,
           round(coalesce(sum(counted_impact) filter (where cls = 'possible'), 0), 2) as possible_impact
      from dims where key is not null group by dim, key
  )
  select jsonb_build_object(
    'total', (select count(*) from e),
    'confirmedImpactUsd', (select round(coalesce(sum(counted_impact), 0), 2) from e where effective_class = 'confirmed'),
    'possibleImpactUsd', (select round(coalesce(sum(counted_impact), 0), 2) from e where effective_class = 'possible'),
    'unpostedFindings', (select count(*) from e where not posted),
    'unpostedImpactUsd', (select round(coalesce(sum(case when effective_class = 'confirmed' then impact_usd
                                                         when line_confirmed_min is null or coalesce(line_id, '') = '' then impact_usd
                                                         else least(coalesce(impact_usd, 0), line_confirmed_min) - line_confirmed_min end), 0), 2)
                            from e where not posted and effective_class in ('confirmed','possible') and (line_rank = 1 or coalesce(line_id, '') = '')),
    'recurring', (select count(*) from e where recurring),
    'actorAvailable', false,
    'dims', coalesce((select jsonb_object_agg(dim, rows) from (
        select dim, jsonb_agg(jsonb_build_object('key', key, 'label', label, 'count', n, 'confirmed', confirmed, 'possible', possible,
                 'confirmedImpactUsd', confirmed_impact, 'possibleImpactUsd', possible_impact)
                 order by confirmed_impact asc, n desc) as rows
          from (select *, row_number() over (partition by dim order by confirmed_impact asc, n desc) as rk from agg) a
         where rk <= 50 group by dim) d), '{}'::jsonb))
    into v;
  return v;
end; $$;

create function public.control_sales_review(p_finding_key text, p_status text, p_note text default '')
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); v_id bigint;
begin
  if not exists (select 1 from public.control_sales_findings where finding_key = p_finding_key) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_status not in ('reviewed','approved','escalated','false_positive') then raise exception 'bad_status' using errcode = '22023'; end if;
  insert into public.control_sales_reviews (finding_key, status, note, reviewer)
  values (p_finding_key, p_status, left(coalesce(p_note, ''), 2000), v_uid) returning id into v_id;
  return v_id;
end; $$;

create function public.control_sales_exception_add(p_exception jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); v_id bigint; x jsonb := coalesce(p_exception, '{}'::jsonb);
begin
  if exists (select 1 from jsonb_array_elements_text(coalesce(x -> 'types', '[]'::jsonb)) t(v)
             where t.v not in ('zero_price','below_cost','below_approved','above_approved','unit_factor_error',
                               'channel_misuse','stale_price','unusual_discount','fx_mismatch','missing_approved_price')) then
    raise exception 'bad_type' using errcode = '22023';
  end if;
  insert into public.control_sales_exceptions (label, item_id, group_id, party_id, channel, finding_types, valid_from, valid_to, note, created_by)
  values (x ->> 'label', nullif(x ->> 'itemId', ''), nullif(x ->> 'groupId', ''), nullif(x ->> 'partyId', ''), nullif(x ->> 'channel', ''),
          coalesce(array(select jsonb_array_elements_text(coalesce(x -> 'types', '[]'::jsonb))), '{}'),
          coalesce(nullif(x ->> 'validFrom', '')::date, current_date), nullif(x ->> 'validTo', '')::date,
          left(coalesce(x ->> 'note', ''), 2000), v_uid)
  returning id into v_id;
  return v_id;
end; $$;

create function public.control_sales_exception_revoke(p_id bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner();
begin
  update public.control_sales_exceptions set revoked_at = now(), revoked_by = v_uid where id = p_id and revoked_at is null;
  return found;
end; $$;

create function public.control_sales_exceptions_list()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.control_assert_owner();
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.revoked_at nulls first, x.created_at desc) from public.control_sales_exceptions x), '[]'::jsonb);
end; $$;

insert into public.control_rpc_registry (proname) values
  ('control_sales_list'), ('control_sales_summary'), ('control_sales_review'),
  ('control_sales_exception_add'), ('control_sales_exception_revoke'), ('control_sales_exceptions_list');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217130000', 'control_sales_compliance', array['-- applied from supabase/proposed/53-control-sales-compliance.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
