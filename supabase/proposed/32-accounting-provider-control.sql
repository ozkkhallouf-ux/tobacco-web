-- Migration 32: التحكم بمزوّد المحاسبة لكل مجال (Dual Provider: الأمين + الإداري).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط.
-- ملف لصق ذرّي: يُلصق كاملاً في SQL Editor. معاملة واحدة: حارس ← إنشاء ← صلاحيات ←
-- تسجيل الإصدار 20261201180000 في supabase_migrations.schema_migrations ← commit.
-- أي خطأ في أي خطوة يُرجع كل شيء. بعد التطبيق يُنسخ إلى supabase/migrations/ بنفس الإصدار.
--
-- لماذا: منظومة OZK ستقرأ من الأمين أو الإداري لكل مجال على حدة (المواد والأسعار،
-- الفواتير، الطباعة، المخزون، الذمم...). يلزم مكان واحد موثوق يحدد مصدر كل مجال،
-- ويمنع الكتابة المتزامنة، ويمنع تكرار الطباعة والأرشفة والإشعارات، ويعرض للمالك
-- حالة كل مزوّد. المرجع: accounting-provider/lib/*.js (نفس القواعد، مختبرة).
--
-- ما تفعله:
--   * accounting_provider_modes: سطر لكل مجال من المجالات الـ13 — primary وshadow.
--     البذر = سلوك الإنتاج اليوم حرفياً: الأمين لكل مجال، بلا ظل.
--   * accounting_provider_edari_access: سطر واحد ثابت (read/write غير متحقق منهما).
--     لا دالة تعدّله: إثبات وسيلة الإداري الرسمية يحتاج هجرة جديدة بموافقة المالك.
--     ما دام غير متحقق منه، يرفض قيدٌ أي ظهور للإداري في الأوضاع (primary أو shadow).
--   * accounting_provider_status: حالة كل (مجال، مزوّد): آخر مزامنة، **آخر حركة حقيقية**،
--     آخر خطأ، التجميد، عدد الفروقات. للعرض في لوحة المالك.
--   * accounting_provider_switch_requests: طلبات تبديل من اللوحة. الطلب لا يبدّل شيئاً؛
--     عامل Windows يقيّمه (switch-guard.js) ثم يطبّقه أو يرفضه عبر دالة واحدة.
--   * accounting_write_leases + دالتا acquire/release: كاتب واحد لكل مجال كتابة.
--   * accounting_emitter_ledger + دالة claim: مستند واحد ⇐ أثر واحد لكل مُصدِر.
--   * accounting_shadow_compare_runs: نتائج المقارن. الكتابة مسموحة فقط لمجال فيه ظل.
--
-- قواعد ثابتة:
--   * لا يمسّ أي جدول قائم ولا أي سكريبت أمين ولا أي سلوك إنتاجي: لا مستهلك لهذه
--     الجداول بعد. وجودها وحده لا يغيّر طباعة ولا أرشفة ولا مزامنة.
--   * القراءة: المالك وحده (is_owner). الكتابة: عبر دوال security definer فقط، للمالك وحده.
--   * لا بيانات إنتاج في البذر.

begin;

do $$ begin
  if to_regclass('public.accounting_provider_modes') is not null then
    raise exception 'migration 32 guard: already applied';
  end if;
  if to_regprocedure('public.is_owner()') is null then
    raise exception 'migration 32 guard: public.is_owner() missing';
  end if;
  if to_regclass('supabase_migrations.schema_migrations') is null then
    raise exception 'migration 32 guard: supabase_migrations.schema_migrations missing';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations
             where version = '20261201180000' or name = 'accounting_provider_control') then
    raise exception 'migration 32 guard: version 20261201180000 already registered';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- وسيلة الإداري الرسمية — سطر واحد، غير متحقق منه.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_edari_access (
  id boolean primary key default true check (id),
  read_verified boolean not null default false,
  read_method text,
  read_evidence text,
  write_verified boolean not null default false,
  write_method text,
  write_evidence text,
  check (not read_verified or (read_method is not null and read_evidence is not null)),
  check (not write_verified or (write_method is not null and write_evidence is not null and read_verified)),
  -- الإثبات وصف ومرجع (وثيقة، رقم إصدار)، لا إعداد اتصال: يُرفض أي نص يشبه بيانات دخول.
  check (concat_ws(' ', read_method, read_evidence, write_method, write_evidence)
         !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]')
);
insert into public.accounting_provider_edari_access (id) values (true);

-- ---------------------------------------------------------------------------
-- أوضاع المجالات.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_modes (
  domain text primary key check (domain in (
    'items_prices_read', 'prices_write', 'invoices', 'print_auto', 'print_manual', 'reprint',
    'archive', 'stock', 'receivables', 'supabase_sync', 'reports_profit', 'telegram', 'site')),
  kind text not null check (kind in ('read', 'write', 'emitter')),
  primary_provider text not null default 'ameen' check (primary_provider in ('ameen', 'edari', 'off')),
  shadow_provider text check (shadow_provider in ('ameen', 'edari')),
  cutover_at timestamptz,
  approved_by_email text,
  approved_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by_email text not null default '',
  check (shadow_provider is null or shadow_provider <> primary_provider),
  check (kind <> 'emitter' or shadow_provider is null),
  check (primary_provider <> 'edari' or (cutover_at is not null and approved_by_email is not null and approved_at is not null))
);

insert into public.accounting_provider_modes (domain, kind) values
  ('items_prices_read', 'read'), ('prices_write', 'write'), ('invoices', 'read'),
  ('print_auto', 'emitter'), ('print_manual', 'emitter'), ('reprint', 'emitter'),
  ('archive', 'emitter'), ('stock', 'read'), ('receivables', 'read'),
  ('supabase_sync', 'read'), ('reports_profit', 'read'), ('telegram', 'emitter'), ('site', 'read');

create table public.accounting_provider_modes_audit (
  id bigint generated always as identity primary key,
  domain text not null,
  before jsonb not null,
  after jsonb not null,
  request_id bigint,
  changed_by_email text not null default '',
  changed_at timestamptz not null default now()
);

-- قواعد عابرة للأسطر: تُفحص عند نهاية كل معاملة تلمس الأوضاع.
create function public.accounting_provider_modes_validate()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_access public.accounting_provider_edari_access;
  v_inv text;
  v_bad text;
begin
  select * into v_access from public.accounting_provider_edari_access where id;
  if exists (select 1 from public.accounting_provider_modes where primary_provider = 'edari' or shadow_provider = 'edari')
     and not coalesce(v_access.read_verified, false) then
    raise exception 'edari_read_unverified' using errcode = '23514';
  end if;
  if exists (select 1 from public.accounting_provider_modes where kind = 'write' and primary_provider = 'edari')
     and not coalesce(v_access.write_verified, false) then
    raise exception 'edari_write_unverified' using errcode = '23514';
  end if;
  select primary_provider into v_inv from public.accounting_provider_modes where domain = 'invoices';
  select string_agg(domain, ',') into v_bad from public.accounting_provider_modes
   where domain in ('print_auto', 'print_manual', 'reprint', 'archive')
     and primary_provider <> 'off' and primary_provider <> v_inv;
  if v_bad is not null then
    raise exception 'emitter_mismatch: % must follow invoices (%) or be off', v_bad, v_inv using errcode = '23514';
  end if;
  if (select count(*) from public.accounting_provider_modes) <> 13 then
    raise exception 'modes_incomplete' using errcode = '23514';
  end if;
  return null;
end; $$;

create constraint trigger accounting_provider_modes_validate
  after insert or update or delete on public.accounting_provider_modes
  deferrable initially deferred
  for each row execute function public.accounting_provider_modes_validate();

-- ---------------------------------------------------------------------------
-- حالة كل مزوّد في كل مجال.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_status (
  domain text not null references public.accounting_provider_modes(domain),
  provider text not null check (provider in ('ameen', 'edari')),
  connection text not null default 'unknown' check (connection in ('unknown', 'ok', 'error', 'not_configured')),
  last_sync_at timestamptz,
  last_source_txn_at timestamptz,
  last_error_at timestamptz,
  last_error text check (length(last_error) <= 500),
  frozen_since timestamptz,
  diff_count integer check (diff_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (domain, provider)
);

-- ---------------------------------------------------------------------------
-- طلبات التبديل.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_switch_requests (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  to_primary text not null check (to_primary in ('ameen', 'edari', 'off')),
  to_shadow text check (to_shadow in ('ameen', 'edari')),
  cutover_at timestamptz,
  note text not null default '' check (length(note) <= 300),
  status text not null default 'pending' check (status in ('pending', 'applied', 'rejected', 'cancelled')),
  reasons jsonb not null default '[]'::jsonb,
  requested_by_email text not null,
  requested_at timestamptz not null default now(),
  decided_by_email text,
  decided_at timestamptz
);
create unique index accounting_provider_switch_one_pending
  on public.accounting_provider_switch_requests (domain) where status = 'pending';

-- ---------------------------------------------------------------------------
-- قفل الكتابة.
-- ---------------------------------------------------------------------------
create table public.accounting_write_leases (
  domain text primary key references public.accounting_provider_modes(domain),
  holder text not null check (holder in ('ameen', 'edari')),
  token text not null check (length(token) between 8 and 100),
  acquired_at timestamptz not null,
  expires_at timestamptz not null
);

-- ---------------------------------------------------------------------------
-- دفتر المُصدِرات.
-- ---------------------------------------------------------------------------
create table public.accounting_emitter_ledger (
  id bigint generated always as identity primary key,
  emitter text not null check (emitter in ('print_auto', 'print_manual', 'archive', 'telegram')),
  provider text not null check (provider in ('ameen', 'edari')),
  doc_type text not null check (length(doc_type) between 1 and 40),
  doc_id text not null check (length(doc_id) between 1 and 100),
  claim_token text not null check (length(claim_token) between 8 and 100),
  claimed_at timestamptz not null default now(),
  confirmed_at timestamptz,
  fingerprint text check (length(fingerprint) <= 128),
  unique (emitter, provider, doc_type, doc_id)
);

-- ---------------------------------------------------------------------------
-- نتائج مقارن الظل.
-- ---------------------------------------------------------------------------
create table public.accounting_shadow_compare_runs (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  primary_provider text not null check (primary_provider in ('ameen', 'edari')),
  shadow_provider text not null check (shadow_provider in ('ameen', 'edari')),
  total_diffs integer not null check (total_diffs >= 0),
  by_kind jsonb not null default '{}'::jsonb,
  sample jsonb not null default '[]'::jsonb check (jsonb_array_length(sample) <= 50),
  run_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- الصلاحيات: قراءة المالك وحده، لا كتابة مباشرة لأي دور.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['accounting_provider_edari_access', 'accounting_provider_modes',
    'accounting_provider_modes_audit', 'accounting_provider_status', 'accounting_provider_switch_requests',
    'accounting_write_leases', 'accounting_emitter_ledger', 'accounting_shadow_compare_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant select on table public.%I to authenticated', t);
    -- service_role يتجاوز RLS ويرث كل شيء افتراضياً: يبقى له القراءة فقط، فالكتابة عبر الدوال وحدها.
    execute format('revoke insert, update, delete, truncate, references, trigger on table public.%I from service_role', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select public.is_owner()))', t || '_owner_select', t);
  end loop;
  -- أعمدة identity: صلاحيات Supabase الافتراضية تمنح anon/authenticated تسلسلاتها؛ تُسحب.
  for t in select pg_get_serial_sequence('public.' || c, 'id') from unnest(array['accounting_provider_modes_audit',
    'accounting_provider_switch_requests', 'accounting_emitter_ledger', 'accounting_shadow_compare_runs']) c loop
    execute format('revoke all on sequence %s from public, anon, authenticated', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- الدوال. كلها للمالك وحده، security definer، بلا search_path.
-- ---------------------------------------------------------------------------
create function public.accounting_provider_assert_owner()
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_owner() or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  return lower(coalesce(auth.jwt() ->> 'email', ''));
end; $$;

-- طلب تبديل من اللوحة: لا يبدّل شيئاً.
create function public.accounting_provider_request_switch(
  p_domain text, p_to_primary text, p_to_shadow text default null, p_cutover_at timestamptz default null, p_note text default ''
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_owner(); v_id bigint;
begin
  insert into public.accounting_provider_switch_requests (domain, to_primary, to_shadow, cutover_at, note, requested_by_email)
  values (p_domain, p_to_primary, p_to_shadow, p_cutover_at, left(coalesce(p_note, ''), 300), v_email)
  returning id into v_id;
  return v_id;
end; $$;

-- قرار العامل بعد تقييم الشروط. التطبيق والتدقيق في نفس المعاملة، والقيود المؤجلة تحكم أخيراً.
create function public.accounting_provider_resolve_switch(p_request_id bigint, p_allowed boolean, p_reasons jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := public.accounting_provider_assert_owner();
  r public.accounting_provider_switch_requests;
  v_before jsonb;
  v_after jsonb;
begin
  select * into r from public.accounting_provider_switch_requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;
  if r.status <> 'pending' then raise exception 'request_not_pending'; end if;
  if p_allowed is null then raise exception 'invalid_decision'; end if;
  if not p_allowed then
    update public.accounting_provider_switch_requests
       set status = 'rejected', reasons = coalesce(p_reasons, '[]'::jsonb), decided_by_email = v_email, decided_at = now()
     where id = p_request_id;
    return jsonb_build_object('id', p_request_id, 'status', 'rejected');
  end if;
  select to_jsonb(m) into v_before from public.accounting_provider_modes m where domain = r.domain for update;
  update public.accounting_provider_modes
     set primary_provider = r.to_primary,
         shadow_provider = r.to_shadow,
         cutover_at = case when r.to_primary = 'edari' then r.cutover_at else null end,
         approved_by_email = case when r.to_primary = 'edari' then r.requested_by_email else null end,
         approved_at = case when r.to_primary = 'edari' then r.requested_at else null end,
         updated_at = now(), updated_by_email = v_email
   where domain = r.domain;
  select to_jsonb(m) into v_after from public.accounting_provider_modes m where domain = r.domain;
  insert into public.accounting_provider_modes_audit (domain, before, after, request_id, changed_by_email)
  values (r.domain, v_before, v_after, p_request_id, v_email);
  update public.accounting_provider_switch_requests
     set status = 'applied', reasons = '[]'::jsonb, decided_by_email = v_email, decided_at = now()
   where id = p_request_id;
  return jsonb_build_object('id', p_request_id, 'status', 'applied', 'domain', r.domain);
end; $$;

create function public.accounting_provider_report_status(
  p_domain text, p_provider text, p_connection text, p_last_sync_at timestamptz, p_last_source_txn_at timestamptz,
  p_last_error text default null, p_frozen_since timestamptz default null, p_diff_count integer default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.accounting_provider_assert_owner();
  insert into public.accounting_provider_status as s
    (domain, provider, connection, last_sync_at, last_source_txn_at, last_error_at, last_error, frozen_since, diff_count, updated_at)
  values (p_domain, p_provider, p_connection, p_last_sync_at, p_last_source_txn_at,
          case when p_last_error is not null then now() end,
          -- رسالة الخطأ قد تحمل سلسلة اتصال من استثناء SQL: تُطمس القيم الحساسة قبل التخزين.
          left(regexp_replace(p_last_error, '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)(\s*[=:]\s*)[^;,\s]*', '\1\2***', 'gi'), 500), p_frozen_since, p_diff_count, now())
  on conflict (domain, provider) do update set
    connection = excluded.connection,
    last_sync_at = coalesce(excluded.last_sync_at, s.last_sync_at),
    last_source_txn_at = coalesce(excluded.last_source_txn_at, s.last_source_txn_at),
    last_error_at = coalesce(excluded.last_error_at, s.last_error_at),
    last_error = coalesce(excluded.last_error, s.last_error),
    frozen_since = excluded.frozen_since,
    diff_count = coalesce(excluded.diff_count, s.diff_count),
    updated_at = now();
end; $$;

-- القفل: الهدف النشط وحده، ودورة واحدة في كل مرة.
create function public.accounting_provider_acquire_write_lease(p_domain text, p_holder text, p_token text, p_ttl_seconds integer default 300)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  m public.accounting_provider_modes;
  l public.accounting_write_leases;
begin
  perform public.accounting_provider_assert_owner();
  if p_ttl_seconds is null or p_ttl_seconds < 30 or p_ttl_seconds > 3600 then raise exception 'invalid_ttl'; end if;
  select * into m from public.accounting_provider_modes where domain = p_domain for share;
  if not found or m.kind <> 'write' then raise exception 'not_a_write_domain'; end if;
  if m.primary_provider <> p_holder then
    return jsonb_build_object('granted', false, 'reason', 'not_active_target');
  end if;
  -- استحواذ شرطي ذري: الإدراج الأول يحجز المفتاح الفريد، والمتزامن معه ينتظر ثم يرى صفاً
  -- حياً لغيره فلا يستبدله (WHERE على DO UPDATE). لا يمرّ إلا قفل غائب أو منتهٍ أو بنفس الرمز.
  insert into public.accounting_write_leases as w (domain, holder, token, acquired_at, expires_at)
  values (p_domain, p_holder, p_token, now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (domain) do update set holder = excluded.holder, token = excluded.token,
    acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
    where w.expires_at <= now() or w.token = excluded.token
  returning w.* into l;
  if l.token is distinct from p_token then
    select * into l from public.accounting_write_leases where domain = p_domain;
    return jsonb_build_object('granted', false, 'reason', case when l.holder = p_holder then 'held_by_other_run' else 'held_by_other' end, 'until', l.expires_at);
  end if;
  return jsonb_build_object('granted', true, 'expires_at', l.expires_at);
end; $$;

create function public.accounting_provider_release_write_lease(p_domain text, p_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform public.accounting_provider_assert_owner();
  delete from public.accounting_write_leases where domain = p_domain and token = p_token;
  return found;
end; $$;

-- المُصدِر: مطالبة قبل الأثر، ثم تأكيد بعد نجاحه أو تحرير عند فشله.
--   emit=true   ⇒ نفّذ الأثر ثم confirm (أو release إن فشل) بنفس token.
--   emit=false  ⇒ لا تفعل شيئاً: already_emitted | in_progress | emitter_off | suppress_inactive_provider.
-- مطالبة غير مؤكدة أقدم من p_stale_seconds تُستعاد (عامل مات بعد المطالبة وقبل التأكيد)،
-- فلا يضيع مستند بسبب عطل، ولا يُطبع مرتين ما دامت المطالبة حيّة.
create function public.accounting_emitter_claim(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_token text,
  p_fingerprint text default null, p_stale_seconds integer default 900
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_active text;
  v_doc text := lower(btrim(coalesce(p_doc_id, '')));
  r public.accounting_emitter_ledger;
begin
  perform public.accounting_provider_assert_owner();
  if p_stale_seconds is null or p_stale_seconds < 60 or p_stale_seconds > 86400 then raise exception 'invalid_stale_seconds'; end if;
  select case when p_emitter = 'telegram' then e.primary_provider else
           case when e.primary_provider = 'off' then 'off' else i.primary_provider end end
    into v_active
    from public.accounting_provider_modes e, public.accounting_provider_modes i
   where e.domain = p_emitter and i.domain = 'invoices';
  if v_active is null then raise exception 'unknown_emitter'; end if;
  if v_active = 'off' then return jsonb_build_object('emit', false, 'reason', 'emitter_off'); end if;
  if v_active <> p_provider then return jsonb_build_object('emit', false, 'reason', 'suppress_inactive_provider'); end if;

  insert into public.accounting_emitter_ledger (emitter, provider, doc_type, doc_id, claim_token, fingerprint)
  values (p_emitter, p_provider, p_doc_type, v_doc, p_token, p_fingerprint)
  on conflict (emitter, provider, doc_type, doc_id) do nothing
  returning * into r;
  if found then return jsonb_build_object('emit', true, 'reason', 'claimed'); end if;

  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if r.confirmed_at is not null then return jsonb_build_object('emit', false, 'reason', 'already_emitted'); end if;
  if r.claim_token = p_token then return jsonb_build_object('emit', true, 'reason', 'claimed'); end if;
  if r.claimed_at > now() - make_interval(secs => p_stale_seconds) then
    return jsonb_build_object('emit', false, 'reason', 'in_progress');
  end if;
  update public.accounting_emitter_ledger set claim_token = p_token, claimed_at = now(), fingerprint = p_fingerprint where id = r.id;
  return jsonb_build_object('emit', true, 'reason', 'reclaimed_stale');
end; $$;

create function public.accounting_emitter_finish(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_token text, p_success boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare v_doc text := lower(btrim(coalesce(p_doc_id, ''))); r public.accounting_emitter_ledger;
begin
  perform public.accounting_provider_assert_owner();
  if p_success is null then raise exception 'invalid_success'; end if;
  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if not found then return 'not_claimed'; end if;
  if r.confirmed_at is not null then return 'already_confirmed'; end if;
  if r.claim_token <> p_token then return 'token_mismatch'; end if;
  if p_success then
    update public.accounting_emitter_ledger set confirmed_at = now() where id = r.id;
    return 'confirmed';
  end if;
  delete from public.accounting_emitter_ledger where id = r.id;
  return 'released';
end; $$;

create function public.accounting_shadow_record_run(p_domain text, p_total integer, p_by_kind jsonb, p_sample jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare m public.accounting_provider_modes; v_id bigint;
begin
  perform public.accounting_provider_assert_owner();
  select * into m from public.accounting_provider_modes where domain = p_domain;
  if not found then raise exception 'unknown_domain'; end if;
  if m.shadow_provider is null or m.primary_provider = 'off' then raise exception 'domain_has_no_shadow'; end if;
  insert into public.accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, total_diffs, by_kind, sample)
  values (p_domain, m.primary_provider, m.shadow_provider, p_total, coalesce(p_by_kind, '{}'::jsonb), coalesce(p_sample, '[]'::jsonb))
  returning id into v_id;
  return v_id;
end; $$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.accounting_provider_modes_validate()',
    'public.accounting_provider_assert_owner()',
    'public.accounting_provider_request_switch(text, text, text, timestamptz, text)',
    'public.accounting_provider_resolve_switch(bigint, boolean, jsonb)',
    'public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer)',
    'public.accounting_provider_acquire_write_lease(text, text, text, integer)',
    'public.accounting_provider_release_write_lease(text, text)',
    'public.accounting_emitter_claim(text, text, text, text, text, text, integer)',
    'public.accounting_emitter_finish(text, text, text, text, text, boolean)',
    'public.accounting_shadow_record_run(text, integer, jsonb, jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array[
    'public.accounting_provider_request_switch(text, text, text, timestamptz, text)',
    'public.accounting_provider_resolve_switch(bigint, boolean, jsonb)',
    'public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer)',
    'public.accounting_provider_acquire_write_lease(text, text, text, integer)',
    'public.accounting_provider_release_write_lease(text, text)',
    'public.accounting_emitter_claim(text, text, text, text, text, text, integer)',
    'public.accounting_emitter_finish(text, text, text, text, text, boolean)',
    'public.accounting_shadow_record_run(text, integer, jsonb, jsonb)'] loop
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;


-- تسجيل الإصدار داخل المعاملة نفسها: يُسجَّل فقط إن نجح كل ما سبق.
insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261201180000', 'accounting_provider_control', array['-- applied from supabase/proposed/32-accounting-provider-control.sql (atomic paste)']);

commit;
