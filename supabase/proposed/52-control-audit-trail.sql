-- Migration 52: منظومة الرقابة — الأساس وسجل الرقابة المحاسبية والإدارية (المشروع 1).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط (ملف لصق ذرّي، معاملة واحدة).
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_settings          إعدادات المنظومة (صف واحد). التنبيهات مطفأة افتراضياً: alerts_enabled = false.
--   control_doc_versions      النسخ التاريخية لوثائق الإداري (بصمة + الوثيقة). append-only.
--   control_audit_events      أحداث الرقابة (إنشاء/تعديل/حذف مؤكد) بقيم قديمة/جديدة. append-only.
--   control_audit_reviews     مراجعات الإدارة على الحدث (ملاحظة + حالة). append-only؛ الحدث نفسه لا يتغيّر.
--   control_alert_outbox      طابور تنبيهات موحّد بمفتاح منع تكرار فريد. لا يُرسل شيء ما دامت التنبيهات مطفأة.
--   control_ingest_batch      المدخل الوحيد للعامل (accounting_worker)؛ موجّه إلى control_ingest_<kind>.
--   control_audit_list / control_audit_detail / control_audit_review / control_settings_get / control_settings_set
--                             دوال المالك وحده (is_owner()).
--   control_alerts_flush      يجمع الطابور في رسالة واحدة ويمرّرها إلى notify_telegram **فقط** إن فُعّلت التنبيهات.
--                             غير مجدول: التفعيل = تعديل الإعداد + جدولة cron، بموافقة المالك.
-- ويضيف مساراً واحداً إلى حارس طلبات العامل (هجرة 33): /rpc/control_ingest_batch.
--
-- ما لا يمسّه: أي جدول قائم، الأوضاع، الصلاحيات القائمة، الإداري، الأمين، تيليغرام الفعلي.
-- الحماية: RLS مفعّل، لا سياسة كتابة لأي دور؛ triggers تمنع UPDATE/DELETE على الأحداث والنسخ والمراجعات
-- حتى لـservice_role (السجل غير قابل للتعديل). القراءة المباشرة للمالك وحده.
-- العودة: 52-control-audit-trail-rollback.sql (يحذف جداول المنظومة وبياناتها — صدّرها أولاً إن لزم).

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 52 guard: version 20261217120000 already registered';
  end if;
  if to_regclass('public.control_audit_events') is not null then
    raise exception 'migration 52 guard: control_audit_events already exists';
  end if;
  if to_regprocedure('public.is_owner()') is null
     or to_regprocedure('public.accounting_provider_assert_worker()') is null
     or to_regprocedure('public.notify_telegram(text,text,text,integer,jsonb)') is null
     or to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'migration 52 guard: missing dependency (is_owner / worker guard / notify_telegram)';
  end if;
  -- الحارس يُعاد كتابته بجسمه الحي + مسار واحد؛ البصمة تثبت أنه الجسم المراجَع نفسه (لقطة الإنتاج 2026-12-17).
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure)
       <> '93f7a802725268fefb077cfb63659ff6' then
    raise exception 'migration 52 guard: accounting_worker_request_guard body changed since review (md5 pin)';
  end if;
  if (select (length(p.prosrc) - length(replace(p.prosrc, '''/rpc/accounting_edari_publish_report''', ''))) / length('''/rpc/accounting_edari_publish_report''')
        from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure) <> 1
     or (select position('/rpc/control_' in p.prosrc) from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure) > 0 then
    raise exception 'migration 52 guard: expected exactly one publish_report path and no control path in the live worker guard';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- منع التعديل والحذف (السجل التاريخي غير قابل للتعديل من أي مستخدم).
-- ---------------------------------------------------------------------------
create function public.control_forbid_mutation()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'control_record_immutable: % on % is not allowed', tg_op, tg_table_name using errcode = '42501';
end; $$;
revoke all on function public.control_forbid_mutation() from public;

create function public.control_assert_owner()
returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_owner() then
    raise exception 'owner_only' using errcode = '42501';
  end if;
  return auth.uid();
end; $$;
revoke all on function public.control_assert_owner() from public;

-- ---------------------------------------------------------------------------
-- الإعدادات (صف واحد).
-- ---------------------------------------------------------------------------
create table public.control_settings (
  id boolean primary key default true check (id),
  alerts_enabled boolean not null default false,
  min_alert_severity text not null default 'high' check (min_alert_severity in ('info','low','medium','high','critical')),
  digest_max_lines integer not null default 15 check (digest_max_lines between 1 and 50),
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into public.control_settings (id) values (true);
alter table public.control_settings enable row level security;
create policy control_settings_owner_read on public.control_settings for select to authenticated using (public.is_owner());

create function public.control_severity_rank(p text)
returns integer language sql immutable set search_path = '' as $$
  select case p when 'info' then 0 when 'low' then 1 when 'medium' then 2 when 'high' then 3 when 'critical' then 4 else -1 end;
$$;

-- ---------------------------------------------------------------------------
-- النسخ التاريخية.
-- ---------------------------------------------------------------------------
create table public.control_doc_versions (
  doc_key text not null check (doc_key ~ '^(invoice|voucher|fx|setting):[A-Za-z0-9_:.\-]{1,80}$'),
  version integer not null check (version >= 1),
  doc_hash text not null check (doc_hash ~ '^[0-9a-f]{64}$'),
  doc jsonb not null,
  observed_at timestamptz not null,
  ingested_at timestamptz not null default now(),
  primary key (doc_key, version)
);
create index control_doc_versions_observed_idx on public.control_doc_versions (observed_at desc);
alter table public.control_doc_versions enable row level security;
create policy control_doc_versions_owner_read on public.control_doc_versions for select to authenticated using (public.is_owner());
create trigger control_doc_versions_immutable before update or delete on public.control_doc_versions
  for each row execute function public.control_forbid_mutation();

-- ---------------------------------------------------------------------------
-- الأحداث.
-- ---------------------------------------------------------------------------
create table public.control_audit_events (
  id bigserial primary key,
  event_key text not null unique check (event_key ~ '^[0-9a-f]{64}$'),
  doc_kind text not null check (doc_kind in ('invoice','voucher','fx_rate','setting')),
  doc_key text not null,
  doc_number text,
  doc_date date,
  party_id text,
  party_name text,
  event_type text not null check (event_type ~ '^[a-z_]{3,40}$'),
  tags text[] not null default '{}',
  severity text not null check (severity in ('info','low','medium','high','critical')),
  from_version integer,
  to_version integer,
  from_hash text,
  to_hash text,
  changes jsonb not null default '{}'::jsonb,
  amount_usd numeric,
  impact_usd numeric,
  detected_at timestamptz not null,
  occurred_at timestamptz,
  occurred_evidence text not null,
  window_from timestamptz,
  window_to timestamptz,
  actor text,
  actor_evidence text not null,
  evidence jsonb,
  source text not null default 'edari',
  ingested_at timestamptz not null default now(),
  -- لا ادعاء: موظف بلا دليل مرفوض، ووقت حدوث بلا دليل مرفوض.
  constraint control_audit_actor_needs_evidence check (actor is null or actor_evidence <> 'not_available_in_source'),
  constraint control_audit_occurred_needs_evidence check (occurred_at is null or occurred_evidence <> 'not_available_in_source')
);
create index control_audit_events_detected_idx on public.control_audit_events (detected_at desc);
create index control_audit_events_doc_idx on public.control_audit_events (doc_key);
create index control_audit_events_party_idx on public.control_audit_events (party_id);
create index control_audit_events_sev_idx on public.control_audit_events (severity, detected_at desc);
alter table public.control_audit_events enable row level security;
create policy control_audit_events_owner_read on public.control_audit_events for select to authenticated using (public.is_owner());
create trigger control_audit_events_immutable before update or delete on public.control_audit_events
  for each row execute function public.control_forbid_mutation();

create table public.control_audit_reviews (
  id bigserial primary key,
  event_id bigint not null references public.control_audit_events(id),
  status text not null check (status in ('reviewed','approved','escalated','false_positive')),
  note text not null default '' check (length(note) <= 2000),
  reviewer uuid not null,
  created_at timestamptz not null default now()
);
create index control_audit_reviews_event_idx on public.control_audit_reviews (event_id, created_at desc);
alter table public.control_audit_reviews enable row level security;
create policy control_audit_reviews_owner_read on public.control_audit_reviews for select to authenticated using (public.is_owner());
create trigger control_audit_reviews_immutable before update or delete on public.control_audit_reviews
  for each row execute function public.control_forbid_mutation();

-- ---------------------------------------------------------------------------
-- طابور التنبيهات الموحّد (كل المشاريع). مفتاح منع التكرار فريد.
-- ---------------------------------------------------------------------------
create table public.control_alert_outbox (
  id bigserial primary key,
  dedupe_key text not null unique check (length(dedupe_key) between 3 and 200),
  domain text not null check (domain in ('audit','sales','promises','cash','profit','integration')),
  severity text not null check (severity in ('info','low','medium','high','critical')),
  title text not null check (length(title) <= 300),
  body text not null default '' check (length(body) <= 2000),
  ref jsonb,
  status text not null default 'pending' check (status in ('pending','sent','suppressed')),
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index control_alert_outbox_pending_idx on public.control_alert_outbox (status, created_at) where status = 'pending';
alter table public.control_alert_outbox enable row level security;
create policy control_alert_outbox_owner_read on public.control_alert_outbox for select to authenticated using (public.is_owner());

-- إدراج تنبيه (داخلي): بلا تكرار، وما دون الحد الأدنى للخطورة لا يُدرج.
create function public.control_enqueue_alert(p_dedupe text, p_domain text, p_severity text, p_title text, p_body text, p_ref jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_min text; v_id bigint;
begin
  select min_alert_severity into v_min from public.control_settings where id;
  if public.control_severity_rank(p_severity) < public.control_severity_rank(coalesce(v_min, 'high')) then return false; end if;
  insert into public.control_alert_outbox (dedupe_key, domain, severity, title, body, ref)
  values (p_dedupe, p_domain, p_severity, left(p_title, 300), left(coalesce(p_body, ''), 2000), p_ref)
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  return v_id is not null;
end; $$;
revoke all on function public.control_enqueue_alert(text,text,text,text,text,jsonb) from public;

-- ---------------------------------------------------------------------------
-- الإدخال من العامل: موجّه واحد، وكل نوع دالته الداخلية (تضيفها الهجرات اللاحقة).
-- ---------------------------------------------------------------------------
create function public.control_ingest_doc_versions(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; n_in integer := 0; n_dup integer := 0; n_conflict integer := 0; v_existing text;
begin
  if jsonb_typeof(p_batch -> 'versions') is distinct from 'array' or jsonb_array_length(p_batch -> 'versions') > 500 then
    raise exception 'bad_batch: versions[] (≤500) required' using errcode = '22023';
  end if;
  for v in select * from jsonb_array_elements(p_batch -> 'versions') loop
    select doc_hash into v_existing from public.control_doc_versions where doc_key = v ->> 'docKey' and version = (v ->> 'version')::integer;
    if found then
      if v_existing = v ->> 'hash' then n_dup := n_dup + 1; else n_conflict := n_conflict + 1; end if;
      continue;
    end if;
    insert into public.control_doc_versions (doc_key, version, doc_hash, doc, observed_at)
    values (v ->> 'docKey', (v ->> 'version')::integer, v ->> 'hash', v -> 'doc', (v ->> 'observedAt')::timestamptz);
    n_in := n_in + 1;
  end loop;
  -- تعارض = نسخة بالرقم نفسه وبصمة مختلفة: ضياع حالة العامل غالباً. لا يُكتب فوق التاريخ؛ تنبيه للمالك.
  if n_conflict > 0 then
    perform public.control_enqueue_alert('versions-conflict:' || to_char(now(), 'YYYY-MM-DD'), 'audit', 'high',
      'سجل الرقابة: تعارض نسخ تاريخية', n_conflict || ' نسخة بالرقم نفسه وبصمة مختلفة (حالة العامل ضاعت غالباً). لم يُكتب فوق التاريخ.', null);
  end if;
  return jsonb_build_object('inserted', n_in, 'duplicates', n_dup, 'conflicts', n_conflict);
end; $$;
revoke all on function public.control_ingest_doc_versions(jsonb) from public;

create function public.control_ingest_audit_events(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare e jsonb; v_id bigint; n_in integer := 0; n_dup integer := 0; n_alert integer := 0; v_title text;
begin
  if jsonb_typeof(p_batch -> 'events') is distinct from 'array' or jsonb_array_length(p_batch -> 'events') > 500 then
    raise exception 'bad_batch: events[] (≤500) required' using errcode = '22023';
  end if;
  for e in select * from jsonb_array_elements(p_batch -> 'events') loop
    insert into public.control_audit_events (
      event_key, doc_kind, doc_key, doc_number, doc_date, party_id, party_name, event_type, tags, severity,
      from_version, to_version, from_hash, to_hash, changes, amount_usd, impact_usd, detected_at, occurred_at,
      occurred_evidence, window_from, window_to, actor, actor_evidence, evidence)
    values (
      e ->> 'eventKey', e ->> 'docKind', e ->> 'docKey', e ->> 'docNumber', nullif(e ->> 'docDate', '')::date,
      e ->> 'partyId', e ->> 'partyName', e ->> 'eventType',
      coalesce(array(select jsonb_array_elements_text(coalesce(e -> 'tags', '[]'::jsonb))), '{}'), e ->> 'severity',
      nullif(e ->> 'fromVersion', '')::integer, nullif(e ->> 'toVersion', '')::integer, e ->> 'fromHash', e ->> 'toHash',
      coalesce(e -> 'changes', '{}'::jsonb), nullif(e ->> 'amountUsd', '')::numeric, nullif(e ->> 'impactUsd', '')::numeric,
      (e ->> 'detectedAt')::timestamptz, nullif(e ->> 'occurredAt', '')::timestamptz,
      coalesce(e ->> 'occurredEvidence', 'not_available_in_source'),
      nullif(e ->> 'windowFrom', '')::timestamptz, nullif(e ->> 'windowTo', '')::timestamptz,
      nullif(e ->> 'actor', ''), coalesce(e ->> 'actorEvidence', 'not_available_in_source'), e -> 'evidence')
    on conflict (event_key) do nothing
    returning id into v_id;
    if v_id is null then n_dup := n_dup + 1; continue; end if;
    n_in := n_in + 1;
    v_title := case e ->> 'docKind' when 'invoice' then 'فاتورة' when 'voucher' then 'سند' when 'fx_rate' then 'سعر صرف' else 'إعداد' end
      || coalesce(' ' || nullif(e ->> 'docNumber', ''), '') || ': ' || (e ->> 'eventType');
    if public.control_enqueue_alert('audit:' || (e ->> 'eventKey'), 'audit', e ->> 'severity', v_title,
         coalesce(e ->> 'partyName', ''), jsonb_build_object('eventId', v_id, 'docKey', e ->> 'docKey')) then
      n_alert := n_alert + 1;
    end if;
    v_id := null;
  end loop;
  return jsonb_build_object('inserted', n_in, 'duplicates', n_dup, 'alertsQueued', n_alert);
end; $$;
revoke all on function public.control_ingest_audit_events(jsonb) from public;

create function public.control_ingest_batch(p_kind text, p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_fn text; v_out jsonb;
begin
  perform public.accounting_provider_assert_worker();
  if p_kind is null or p_kind !~ '^[a-z_]{3,40}$' then raise exception 'unknown_kind' using errcode = '22023'; end if;
  v_fn := 'control_ingest_' || p_kind;
  if to_regprocedure(format('public.%I(jsonb)', v_fn)) is null then
    raise exception 'unknown_kind: %', p_kind using errcode = '22023';
  end if;
  if jsonb_typeof(p_batch) is distinct from 'object' or pg_column_size(p_batch) > 4000000 then
    raise exception 'bad_batch' using errcode = '22023';
  end if;
  execute format('select public.%I($1)', v_fn) into v_out using p_batch;
  return v_out;
end; $$;
revoke all on function public.control_ingest_batch(text, jsonb) from public;
grant execute on function public.control_ingest_batch(text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- دوال المالك.
-- ---------------------------------------------------------------------------
-- مطابقة حدث لمرشحات البحث (داخلية). p_filters: { fromDay, toDay, severities[], types[], docKinds[], party, docNumber,
-- actor, reviewStatus }. الفرز والصفحات في control_audit_list.
create function public.control_audit_matches(e public.control_audit_events, p_status text, f jsonb)
returns boolean language sql stable set search_path = '' as $$
  select (f ->> 'fromDay' is null or (e.detected_at at time zone 'Asia/Damascus')::date >= (f ->> 'fromDay')::date)
     and (f ->> 'toDay' is null or (e.detected_at at time zone 'Asia/Damascus')::date <= (f ->> 'toDay')::date)
     and (jsonb_typeof(f -> 'severities') is distinct from 'array' or jsonb_array_length(f -> 'severities') = 0
          or e.severity in (select jsonb_array_elements_text(f -> 'severities')))
     and (jsonb_typeof(f -> 'types') is distinct from 'array' or jsonb_array_length(f -> 'types') = 0
          or e.event_type in (select jsonb_array_elements_text(f -> 'types'))
          or e.tags && array(select jsonb_array_elements_text(f -> 'types')))
     and (jsonb_typeof(f -> 'docKinds') is distinct from 'array' or jsonb_array_length(f -> 'docKinds') = 0
          or e.doc_kind in (select jsonb_array_elements_text(f -> 'docKinds')))
     and (coalesce(f ->> 'party', '') = '' or e.party_id = f ->> 'party'
          or e.party_name ilike '%' || replace(replace(replace(f ->> 'party', '\', ''), '%', ''), '_', '') || '%')
     and (coalesce(f ->> 'docNumber', '') = '' or e.doc_number = f ->> 'docNumber')
     and (coalesce(f ->> 'actor', '') = '' or e.actor = f ->> 'actor')
     and (coalesce(f ->> 'reviewStatus', '') = '' or coalesce(p_status, 'open') = f ->> 'reviewStatus');
$$;
revoke all on function public.control_audit_matches(public.control_audit_events, text, jsonb) from public;

create function public.control_audit_list(p_filters jsonb default '{}'::jsonb, p_limit integer default 100, p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare f jsonb := coalesce(p_filters, '{}'::jsonb); v_rows jsonb; v_total bigint;
begin
  perform public.control_assert_owner();
  if jsonb_typeof(f) <> 'object' then raise exception 'bad_filters' using errcode = '22023'; end if;
  with matched as (
    select e, r.status, r.note
    from public.control_audit_events e
    left join lateral (select x.status, x.note from public.control_audit_reviews x where x.event_id = e.id order by x.created_at desc, x.id desc limit 1) r on true
    where public.control_audit_matches(e, r.status, f)
  ), page as (
    select * from matched order by (e).detected_at desc, (e).id desc
    limit least(greatest(coalesce(p_limit, 100), 1), 500) offset greatest(coalesce(p_offset, 0), 0)
  )
  select (select count(*) from matched),
         coalesce((select jsonb_agg((to_jsonb(p.e) - 'from_hash' - 'to_hash' - 'evidence')
                     || jsonb_build_object('review_status', coalesce(p.status, 'open'), 'review_note', p.note)
                     order by (p.e).detected_at desc, (p.e).id desc) from page p), '[]'::jsonb)
    into v_total, v_rows;
  return jsonb_build_object('rows', v_rows, 'total', v_total);
end; $$;
revoke all on function public.control_audit_list(jsonb, integer, integer) from public;
grant execute on function public.control_audit_list(jsonb, integer, integer) to authenticated;

create function public.control_audit_detail(p_event_id bigint)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare e public.control_audit_events; v_from jsonb; v_to jsonb; v_reviews jsonb;
begin
  perform public.control_assert_owner();
  select * into e from public.control_audit_events where id = p_event_id;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select doc into v_from from public.control_doc_versions where doc_key = e.doc_key and version = e.from_version;
  select doc into v_to from public.control_doc_versions where doc_key = e.doc_key and version = e.to_version;
  select coalesce(jsonb_agg(jsonb_build_object('status', status, 'note', note, 'reviewer', reviewer, 'createdAt', created_at) order by created_at desc, id desc), '[]'::jsonb)
    into v_reviews from public.control_audit_reviews where event_id = p_event_id;
  return jsonb_build_object('event', to_jsonb(e), 'fromDoc', v_from, 'toDoc', v_to, 'reviews', v_reviews);
end; $$;
revoke all on function public.control_audit_detail(bigint) from public;
grant execute on function public.control_audit_detail(bigint) to authenticated;

create function public.control_audit_review(p_event_id bigint, p_status text, p_note text default '')
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); v_id bigint;
begin
  if not exists (select 1 from public.control_audit_events where id = p_event_id) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_status not in ('reviewed','approved','escalated','false_positive') then raise exception 'bad_status' using errcode = '22023'; end if;
  insert into public.control_audit_reviews (event_id, status, note, reviewer)
  values (p_event_id, p_status, left(coalesce(p_note, ''), 2000), v_uid) returning id into v_id;
  return v_id;
end; $$;
revoke all on function public.control_audit_review(bigint, text, text) from public;
grant execute on function public.control_audit_review(bigint, text, text) to authenticated;

create function public.control_settings_get()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare s public.control_settings;
begin
  perform public.control_assert_owner();
  select * into s from public.control_settings where id;
  return to_jsonb(s) || jsonb_build_object('pendingAlerts', (select count(*) from public.control_alert_outbox where status = 'pending'));
end; $$;
revoke all on function public.control_settings_get() from public;
grant execute on function public.control_settings_get() to authenticated;

-- تغيير الإعدادات: المالك وحده. alerts_enabled = true هو قرار تفعيل التنبيهات الفعلية.
create function public.control_settings_set(p_alerts_enabled boolean default null, p_min_severity text default null, p_config jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner();
begin
  if p_min_severity is not null and public.control_severity_rank(p_min_severity) < 0 then raise exception 'bad_severity' using errcode = '22023'; end if;
  if p_config is not null and jsonb_typeof(p_config) <> 'object' then raise exception 'bad_config' using errcode = '22023'; end if;
  update public.control_settings set
    alerts_enabled = coalesce(p_alerts_enabled, alerts_enabled),
    min_alert_severity = coalesce(p_min_severity, min_alert_severity),
    config = case when p_config is null then config else config || p_config end,
    updated_at = now(), updated_by = v_uid
  where id;
  return public.control_settings_get();
end; $$;
revoke all on function public.control_settings_set(boolean, text, jsonb) from public;
grant execute on function public.control_settings_set(boolean, text, jsonb) to authenticated;

-- تفريغ الطابور: رسالة موجزة واحدة مرتبة بالخطورة. مطفأ ⇒ لا يرسل ولا يغيّر شيئاً.
-- يُستدعى من المالك يدوياً أو من cron لاحقاً (غير مجدول هنا).
create function public.control_alerts_flush()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.control_settings; v_msg text; v_ids bigint[]; v_n integer; v_lines text;
begin
  if auth.uid() is not null then perform public.control_assert_owner(); end if;
  select * into s from public.control_settings where id;
  if not s.alerts_enabled then
    return jsonb_build_object('sent', 0, 'reason', 'alerts_disabled');
  end if;
  select array_agg(id), count(*), string_agg(line, chr(10))
    into v_ids, v_n, v_lines
  from (
    select id, (case severity when 'critical' then '🚨 ' when 'high' then '⚠️ ' else '• ' end) || title || coalesce(nullif(' — ' || body, ' — '), '') as line
    from public.control_alert_outbox
    where status = 'pending'
    order by public.control_severity_rank(severity) desc, created_at
    limit s.digest_max_lines
  ) q;
  if coalesce(v_n, 0) = 0 then return jsonb_build_object('sent', 0); end if;
  v_msg := '🛡️ رقابة OZK — ' || v_n || ' تنبيه' || chr(10) || v_lines;
  perform public.notify_telegram('control_alert', left(v_msg, 3800), 'control:' || md5(array_to_string(v_ids, ',')), 60);
  update public.control_alert_outbox set status = 'sent', processed_at = now() where id = any (v_ids);
  return jsonb_build_object('sent', v_n);
end; $$;
revoke all on function public.control_alerts_flush() from public;
grant execute on function public.control_alerts_flush() to authenticated;

-- سجل الدوال العامة (التي يناديها الموقع أو العامل). كل هجرة لاحقة تضيف دوالها هنا ثم تستدعي control_apply_grants().
create table public.control_rpc_registry (proname text primary key check (proname ~ '^control_[a-z_]{3,60}$'));
alter table public.control_rpc_registry enable row level security;
insert into public.control_rpc_registry (proname) values
  ('control_ingest_batch'), ('control_audit_list'), ('control_audit_detail'), ('control_audit_review'),
  ('control_settings_get'), ('control_settings_set'), ('control_alerts_flush');

-- الصلاحيات: Supabase يمنح anon/authenticated/service_role كل شيء افتراضياً (default privileges)، فلا يكفي
-- «revoke from public». نسحب صراحة من كل الأدوار ثم نمنح authenticated ما يلزم فقط (كل دالة تتحقق بنفسها).
create function public.control_apply_grants()
returns void language plpgsql set search_path = '' as $$
declare r record; v_roles text;
begin
  select string_agg(quote_ident(rolname), ', ') into v_roles from pg_roles where rolname in ('anon', 'authenticated', 'service_role');
  for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'control\_%' loop
    execute format('revoke all on function %s from public', r.sig);
    if v_roles is not null then execute format('revoke all on function %s from %s', r.sig, v_roles); end if;
  end loop;
  for r in select c.oid::regclass as rel from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'control\_%' loop
    if v_roles is not null then execute format('revoke all on table %s from %s', r.rel, v_roles); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('grant select on table %s to authenticated', r.rel); -- RLS: المالك وحده يرى صفوفاً
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname in (select proname from public.control_rpc_registry) loop
      execute format('grant execute on function %s to authenticated', r.sig);
    end loop;
  end if;
end; $$;

create trigger control_doc_versions_no_truncate before truncate on public.control_doc_versions
  for each statement execute function public.control_forbid_mutation();
create trigger control_audit_events_no_truncate before truncate on public.control_audit_events
  for each statement execute function public.control_forbid_mutation();
create trigger control_audit_reviews_no_truncate before truncate on public.control_audit_reviews
  for each statement execute function public.control_forbid_mutation();

select public.control_apply_grants();

-- حارس طلبات العامل: الجسم الحي نفسه بإضافة مسار control_ingest_batch بعد مسار publish_report.
do $$
declare v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  v_src := replace(v_src, '''/rpc/accounting_edari_publish_report''', '''/rpc/accounting_edari_publish_report'',' || chr(10) || '      ''/rpc/control_ingest_batch''');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/control_ingest_batch' in v_src) = 0 then
    raise exception 'check: the worker guard does not carry the control path';
  end if;
end $$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217120000', 'control_audit_trail', array['-- applied from supabase/proposed/52-control-audit-trail.sql (atomic paste)']);

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
