-- Migration 63: بوت الموظفين المستقل «OZK STAFF» (سندات وفواتير ومرتجعات الزبائن إلى مجموعة الموظفين).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- طلب المالك 2026-12-22 (السندات)، ووسّعه 12:17Z إلى فواتير الجملة ومرتجعاتها. المشتريات (كلفة) والمفرق والتقارير لا نوع لها
-- هنا، فقيد CHECK يرفضها. كل شيء هنا جديد ومستقل (بادئة staff_bot_): لا يُقرأ ولا يُعدَّل أي جدول أو دالة لبوت الإدارة
-- (document_archive_*، telegram_outbox، bot_config)، ولا صف محاسبي. التوكن ومعرّف المجموعة أسرار دالة Edge وليسا هنا.
--
--   staff_bot_settings    صف واحد؛ كل المفاتيح **مطفأة افتراضياً**. تشغيل أي مفتاح يسجّل لحظته (since)، ولا يُقبل
--                         سند أُنشئ قبلها: لا إرسال تاريخي عند التفعيل الأول ولا لما أُدخل أثناء الإيقاف.
--   staff_bot_deliveries  حجز وحالة كل إرسال. لسند واحد (source_guid) رسالة حيّة واحدة على الأكثر، يفرضها فهرس فريد.
--   staff_bot_events      سجل مستقل للإرسال والإلغاء والأخطاء وتغيير الإعدادات (رموز فقط، بلا توكن ولا نص طلب).
--   staff_bot_worker      آخر نبضة للعامل والسندات المعلّقة عنده.
--
-- الدلالة «مرة واحدة على الأكثر» كالهجرة 26: حجز ذرّي قبل الإرسال؛ رفض صريح ⇒ failed ويُعاد تلقائياً؛ ردّ ضائع ⇒ unknown
-- بلا إعادة حتى يطلبها المالك. سند تعدّل محتواه لا يُحجز له إرسال جديد قبل سحب رسالته القديمة (must_void).
--
-- التراجع: 63-staff-telegram-bot-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.staff_bot_settings') is not null then raise exception 'migration 63 guard: already applied'; end if;
  if to_regprocedure('public.is_owner()') is null then raise exception 'migration 63 guard: public.is_owner() missing'; end if;
end $$;

create table public.staff_bot_settings (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  receipts_enabled boolean not null default false,
  payments_enabled boolean not null default false,
  invoices_enabled boolean not null default false,
  returns_enabled boolean not null default false,
  enabled_since timestamptz,
  receipts_since timestamptz,
  payments_since timestamptz,
  invoices_since timestamptz,
  returns_since timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into public.staff_bot_settings (id) values (1);

create table public.staff_bot_deliveries (
  id uuid primary key default gen_random_uuid(),
  source_guid text not null check (source_guid ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  seq int not null check (seq > 0),
  doc_type text not null check (doc_type in ('receipt', 'payment_voucher', 'wholesale_invoice', 'sale_return')),
  doc_no text not null check (length(doc_no) between 1 and 30),
  doc_date date not null,
  customer_name text not null check (length(customer_name) between 1 and 200),
  amount numeric not null check (amount > 0),
  currency text not null check (currency in ('USD', 'SYP')),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  voucher_created_at timestamptz not null,
  revision boolean not null default false,
  -- superseded: محاولة فاشلة لم تصل، ثم تعدّل السند أو أُلغي فلا تُعاد.
  state text not null check (state in ('sending', 'sent', 'failed', 'unknown', 'released', 'superseded')),
  claim_token uuid,
  claimed_at timestamptz not null default now(),
  attempts int not null default 1,
  message_id bigint,
  sent_at timestamptz,
  last_error text,
  -- سحب رسالة سند تعدّل أو أُلغي: deleted حُذفت، marked عُلّم وصفها «لا تحوّله»، unverifiable تعذّر الاثنان ونُبّهت المجموعة.
  void_state text check (void_state in ('voiding', 'deleted', 'marked', 'unverifiable', 'failed')),
  void_reason text check (void_reason in ('edited', 'cancelled')),
  void_token uuid,
  void_claimed_at timestamptz,
  voided_at timestamptz,
  void_error text,
  notice_at timestamptz,
  created_at timestamptz not null default now(),
  unique (source_guid, seq)
);
create unique index staff_bot_one_live_message on public.staff_bot_deliveries (source_guid)
  where state in ('sending', 'sent', 'unknown') and (void_state is null or void_state in ('voiding', 'failed'));
create index staff_bot_deliveries_recent on public.staff_bot_deliveries (created_at desc);

create table public.staff_bot_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  event text not null check (length(event) <= 40),
  delivery_id uuid references public.staff_bot_deliveries (id),
  detail text check (length(detail) <= 200)
);
create index staff_bot_events_recent on public.staff_bot_events (at desc);

create table public.staff_bot_worker (
  id smallint primary key default 1 check (id = 1),
  last_seen_at timestamptz,
  host text,
  pending jsonb not null default '[]'::jsonb,
  pending_count int not null default 0,
  held text
);
insert into public.staff_bot_worker (id) values (1);

alter table public.staff_bot_settings enable row level security;
alter table public.staff_bot_deliveries enable row level security;
alter table public.staff_bot_events enable row level security;
alter table public.staff_bot_worker enable row level security;
revoke all on public.staff_bot_settings, public.staff_bot_deliveries, public.staff_bot_events, public.staff_bot_worker from public, anon, authenticated;
grant select on public.staff_bot_settings, public.staff_bot_deliveries, public.staff_bot_events, public.staff_bot_worker to authenticated;
create policy staff_bot_settings_owner_read on public.staff_bot_settings for select to authenticated using (public.is_owner());
create policy staff_bot_deliveries_owner_read on public.staff_bot_deliveries for select to authenticated using (public.is_owner());
create policy staff_bot_events_owner_read on public.staff_bot_events for select to authenticated using (public.is_owner());
create policy staff_bot_worker_owner_read on public.staff_bot_worker for select to authenticated using (public.is_owner());

-- ── دوال الدالة Edge (service_role وحده) ─────────────────────────────────────

create function public.staff_bot_log(p_event text, p_delivery uuid, p_detail text) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.staff_bot_events (event, delivery_id, detail) values (left(p_event, 40), p_delivery, left(p_detail, 200));
$$;

-- الإعداد الفعّال: since = الأحدث من لحظة تشغيل البوت ولحظة تشغيل النوع.
create function public.staff_bot_effective_settings() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('enabled', s.enabled, 'kinds', jsonb_build_object(
    'receipt', jsonb_build_object('on', s.enabled and s.receipts_enabled, 'since', greatest(s.enabled_since, s.receipts_since)),
    'payment_voucher', jsonb_build_object('on', s.enabled and s.payments_enabled, 'since', greatest(s.enabled_since, s.payments_since)),
    'wholesale_invoice', jsonb_build_object('on', s.enabled and s.invoices_enabled, 'since', greatest(s.enabled_since, s.invoices_since)),
    'sale_return', jsonb_build_object('on', s.enabled and s.returns_enabled, 'since', greatest(s.enabled_since, s.returns_since))))
  from public.staff_bot_settings s where s.id = 1;
$$;

-- حجز إرسال سند. النتائج: claimed | sent | in_progress | unknown | must_void | disabled | before_activation.
create function public.staff_bot_claim(p jsonb, p_lease_seconds int default 300) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_guid text := p ->> 'source_guid';
  v_type text := p ->> 'doc_type';
  v_hash text := p ->> 'content_hash';
  v_created timestamptz := (p ->> 'voucher_created_at')::timestamptz;
  st jsonb;
  v_since timestamptz;
  live public.staff_bot_deliveries;
  prior public.staff_bot_deliveries;
  v_rev boolean;
  v_delivered boolean;
  v_id uuid;
  v_token uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtext('staff_bot:' || v_guid));
  update public.staff_bot_deliveries set state = 'unknown', last_error = coalesce(last_error, 'lease_expired')
   where source_guid = v_guid and state = 'sending' and claimed_at < now() - make_interval(secs => p_lease_seconds);

  select * into live from public.staff_bot_deliveries
   where source_guid = v_guid and state in ('sending', 'sent', 'unknown') and (void_state is null or void_state in ('voiding', 'failed'));
  if found then
    if live.content_hash = v_hash and live.void_state is null then
      return jsonb_build_object('status', case live.state when 'sending' then 'in_progress' else live.state end, 'id', live.id, 'message_id', live.message_id);
    end if;
    if live.state = 'sending' then return jsonb_build_object('status', 'in_progress', 'id', live.id); end if;
    return jsonb_build_object('status', 'must_void', 'id', live.id);
  end if;

  st := public.staff_bot_effective_settings() -> 'kinds' -> v_type;
  if (st ->> 'on')::boolean is not true then return jsonb_build_object('status', 'disabled'); end if;
  v_since := (st ->> 'since')::timestamptz;
  -- سند سبق أن وصل المجموعة تُقبل نسخته المعدّلة مهما كان وقت إنشائه؛ غيره يُشترط إنشاؤه بعد التفعيل.
  v_delivered := exists (select 1 from public.staff_bot_deliveries where source_guid = v_guid and state in ('sent', 'unknown'));
  if not v_delivered and (v_since is null or v_created is null or v_created < v_since) then return jsonb_build_object('status', 'before_activation'); end if;
  v_rev := exists (select 1 from public.staff_bot_deliveries where source_guid = v_guid and state in ('sent', 'unknown') and content_hash <> v_hash);

  select * into prior from public.staff_bot_deliveries where source_guid = v_guid order by seq desc limit 1;
  if found and prior.state in ('failed', 'released') and prior.content_hash = v_hash then
    update public.staff_bot_deliveries set state = 'sending', claim_token = v_token, claimed_at = now(), attempts = attempts + 1, revision = v_rev
     where id = prior.id returning id into v_id;
  else
    update public.staff_bot_deliveries set state = 'superseded' where source_guid = v_guid and state in ('failed', 'released');
    insert into public.staff_bot_deliveries (source_guid, seq, doc_type, doc_no, doc_date, customer_name, amount, currency, content_hash, voucher_created_at, revision, state, claim_token)
    values (v_guid, coalesce(prior.seq, 0) + 1, v_type, p ->> 'doc_no', (p ->> 'doc_date')::date, p ->> 'customer_name', (p ->> 'amount')::numeric,
            p ->> 'currency', v_hash, v_created, v_rev, 'sending', v_token)
    returning id into v_id;
  end if;
  return jsonb_build_object('status', 'claimed', 'id', v_id, 'token', v_token, 'revision', v_rev);
end $$;

create function public.staff_bot_finish(p_id uuid, p_token uuid, p_outcome text, p_message_id bigint, p_error text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_outcome not in ('sent', 'failed', 'unknown') or (p_outcome = 'sent' and p_message_id is null) then raise exception 'staff_bot_finish: bad outcome'; end if;
  update public.staff_bot_deliveries
     set state = p_outcome, message_id = p_message_id, last_error = case when p_outcome = 'sent' then null else left(p_error, 120) end,
         sent_at = case when p_outcome = 'sent' then now() end, claim_token = null
   -- unknown مقبولة أيضاً: ردّ وصل بعد انتهاء المهلة يحسم الحالة بالتوكن نفسه.
   where id = p_id and claim_token = p_token and state in ('sending', 'unknown');
  if not found then return false; end if;
  perform public.staff_bot_log(p_outcome, p_id, p_error);
  return true;
end $$;

-- سحب الرسالة الحيّة لسند. none: لا رسالة حيّة (والمحاولات الفاشلة تُطوى) | busy | ready.
create function public.staff_bot_void_begin(p_source_guid text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  live public.staff_bot_deliveries;
  v_token uuid := gen_random_uuid();
begin
  if p_reason not in ('edited', 'cancelled') then raise exception 'staff_bot_void_begin: bad reason'; end if;
  perform pg_advisory_xact_lock(hashtext('staff_bot:' || p_source_guid));
  update public.staff_bot_deliveries set state = 'superseded' where source_guid = p_source_guid and state in ('failed', 'released');
  update public.staff_bot_deliveries set state = 'unknown', last_error = coalesce(last_error, 'lease_expired')
   where source_guid = p_source_guid and state = 'sending' and claimed_at < now() - interval '300 seconds';
  select * into live from public.staff_bot_deliveries
   where source_guid = p_source_guid and state in ('sending', 'sent', 'unknown') and (void_state is null or void_state in ('voiding', 'failed'));
  if not found then return jsonb_build_object('status', 'none'); end if;
  if live.state = 'sending' or (live.void_state = 'voiding' and live.void_claimed_at > now() - interval '120 seconds') then return jsonb_build_object('status', 'busy'); end if;
  update public.staff_bot_deliveries set void_state = 'voiding', void_reason = p_reason, void_token = v_token, void_claimed_at = now() where id = live.id;
  return jsonb_build_object('status', 'ready', 'id', live.id, 'token', v_token, 'message_id', live.message_id, 'doc_type', live.doc_type, 'doc_no', live.doc_no,
    'doc_date', live.doc_date, 'customer_name', live.customer_name);
end $$;

-- يرجع {ok, notice}: notice=true مرة واحدة فقط، حين يحتاج السحب رسالة تنبيه والبوت مفعّل.
create function public.staff_bot_void_finish(p_id uuid, p_token uuid, p_state text, p_error text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r public.staff_bot_deliveries;
  v_notice boolean := false;
begin
  if p_state not in ('deleted', 'marked', 'unverifiable', 'failed') then raise exception 'staff_bot_void_finish: bad state'; end if;
  update public.staff_bot_deliveries
     set void_state = p_state, void_error = left(p_error, 120), void_token = null, voided_at = case when p_state <> 'failed' then now() end
   where id = p_id and void_token = p_token and void_state = 'voiding' returning * into r;
  if not found then return jsonb_build_object('ok', false, 'notice', false); end if;
  if p_state <> 'failed' and (r.void_reason = 'cancelled' or p_state = 'unverifiable') and r.notice_at is null
     and (select enabled from public.staff_bot_settings where id = 1) then
    update public.staff_bot_deliveries set notice_at = now() where id = p_id;
    v_notice := true;
  end if;
  perform public.staff_bot_log('void_' || p_state, p_id, coalesce(p_error, r.void_reason));
  return jsonb_build_object('ok', true, 'notice', v_notice);
end $$;

-- نبضة العامل: تحفظ معلّقاته، وتعيد الإعداد الفعّال والسندات التي طلب المالك إعادتها.
create function public.staff_bot_sync(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.staff_bot_worker
     set last_seen_at = now(), host = left(p ->> 'host', 64), held = left(p ->> 'held', 60),
         pending = case when jsonb_typeof(p -> 'pending') = 'array' and jsonb_array_length(p -> 'pending') <= 50 then p -> 'pending' else '[]'::jsonb end,
         pending_count = least(greatest(coalesce((p ->> 'pending_count')::int, 0), 0), 100000)
   where id = 1;
  return public.staff_bot_effective_settings() || jsonb_build_object('retry',
    coalesce((select jsonb_agg(source_guid) from public.staff_bot_deliveries where state = 'released'), '[]'::jsonb));
end $$;

-- ── دوال لوحة المالك ─────────────────────────────────────────────────────────

create function public.staff_bot_set(p_enabled boolean, p_receipts boolean, p_payments boolean, p_invoices boolean, p_returns boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  if num_nulls(p_enabled, p_receipts, p_payments, p_invoices, p_returns) > 0 then raise exception 'staff_bot_set: null'; end if;
  update public.staff_bot_settings set
    enabled_since = case when p_enabled and not enabled then now() else enabled_since end,
    receipts_since = case when p_receipts and not receipts_enabled then now() else receipts_since end,
    payments_since = case when p_payments and not payments_enabled then now() else payments_since end,
    invoices_since = case when p_invoices and not invoices_enabled then now() else invoices_since end,
    returns_since = case when p_returns and not returns_enabled then now() else returns_since end,
    enabled = p_enabled, receipts_enabled = p_receipts, payments_enabled = p_payments,
    invoices_enabled = p_invoices, returns_enabled = p_returns, updated_at = now(), updated_by = auth.uid()
  where id = 1;
  perform public.staff_bot_log('settings', null, format('enabled=%s receipts=%s payments=%s invoices=%s returns=%s', p_enabled, p_receipts, p_payments, p_invoices, p_returns));
end $$;

-- إعادة سند فاشل أو مجهول الوصول. المجهول قد يكون وصل: اللوحة تطلب من المالك التحقق من المجموعة أولاً.
create function public.staff_bot_retry(p_id uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  update public.staff_bot_deliveries set state = 'released', claim_token = null
   where id = p_id and state in ('failed', 'unknown') and void_state is null;
  if not found then return false; end if;
  perform public.staff_bot_log('owner_retry', p_id, null);
  return true;
end $$;

create function public.staff_bot_status() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  cols text := 'id, doc_type, doc_no, doc_date, customer_name, amount, currency, state, revision, attempts, last_error, sent_at, claimed_at, void_state, void_reason';
  v_last jsonb; v_failed jsonb;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  execute format('select to_jsonb(x) from (select %s from public.staff_bot_deliveries where state = ''sent'' order by sent_at desc limit 1) x', cols) into v_last;
  execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]'') from (select %s from public.staff_bot_deliveries
    where (state in (''failed'', ''unknown'', ''released'') and void_state is null) or void_state = ''failed'' order by claimed_at desc limit 50) x', cols) into v_failed;
  return jsonb_build_object(
    'settings', (select to_jsonb(s) - 'id' - 'updated_by' from public.staff_bot_settings s where id = 1),
    'worker', (select to_jsonb(w) - 'id' from public.staff_bot_worker w where id = 1),
    'last_sent', v_last, 'failed', v_failed,
    'sent_today', (select count(*) from public.staff_bot_deliveries where state = 'sent' and sent_at >= (date_trunc('day', now() at time zone 'Asia/Damascus') at time zone 'Asia/Damascus')),
    'events', (select coalesce(jsonb_agg(to_jsonb(e)), '[]') from (
        select v.at, v.event, v.detail, d.doc_type, d.doc_no from public.staff_bot_events v left join public.staff_bot_deliveries d on d.id = v.delivery_id
        order by v.id desc limit 20) e));
end $$;

do $$
declare f text;
begin
  foreach f in array array['staff_bot_log(text, uuid, text)', 'staff_bot_effective_settings()', 'staff_bot_claim(jsonb, int)', 'staff_bot_finish(uuid, uuid, text, bigint, text)',
    'staff_bot_void_begin(text, text)', 'staff_bot_void_finish(uuid, uuid, text, text)', 'staff_bot_sync(jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
  foreach f in array array['staff_bot_set(boolean, boolean, boolean, boolean, boolean)', 'staff_bot_retry(uuid)', 'staff_bot_status()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- فحص ذاتي قبل الالتزام.
do $$
begin
  if (select enabled or receipts_enabled or payments_enabled or invoices_enabled or returns_enabled from public.staff_bot_settings where id = 1) then raise exception 'migration 63 self-check: must start disabled'; end if;
  if has_function_privilege('anon', 'public.staff_bot_status()', 'execute') or has_function_privilege('authenticated', 'public.staff_bot_claim(jsonb, int)', 'execute')
     or has_table_privilege('anon', 'public.staff_bot_deliveries', 'select') then raise exception 'migration 63 self-check: grants'; end if;
end $$;

commit;
