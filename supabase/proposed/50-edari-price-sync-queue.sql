-- Migration 50: طابور مزامنة الأسعار الفورية من الموقع إلى الإداري (edari_price_sync_queue).
-- الحالة: مقترح. يُطبَّق بأمر المالك (أمر تنفيذ 2026-12-13 19:14Z يشمل هجرات نطاق مزامنة الأسعار).
-- ملف لصق ذرّي: معاملة واحدة: حارس ← جداول ← دوال ← مشغّل ← مهمة cron ← تسجيل ← commit.
--
-- لماذا: كتابة الأسعار على الإداري (prices_write = edari منذ 2026-12-10 03:29Z) تمر بعامل الجهاز
-- (accounting-provider/workers/edari-price-live.js). كان العامل يقارن كل المواد في كل دورة مجدولة (كل 5 دقائق)، ولا
-- يترك أثراً يراه الموقع. هذه الهجرة:
--   1. edari_price_sync_queue: سطر لكل حفظ يغيّر سعراً معتمداً (جملة/كرتونة جملة/عامل/كرتونة مفرق/الرمز)، بالقيم القديمة
--      والجديدة ومن غيّرها ومتى، ثم نتيجة المزامنة (synced / partial / skipped / failed) وقيم الإداري قبل وبعد.
--      يكتبه مشغّل على approved_price_items فقط حين تتغيّر قيمة سعر فعلاً (مزامنة المخزون لا تُدخل شيئاً).
--   2. العامل المقيم يسأل edari_price_sync_pending كل ثوانٍ (رخيص)، ويكتب السعر الحالي في الموقع (لا قيمة الطابور)،
--      فلا يستبدل طلب قديم سعراً أحدث، والتكرار لا يكتب شيئاً (الفرق فقط). النتيجة تُسجَّل بـedari_price_sync_report
--      لكل الأسطر المعلّقة حتى upto_id؛ ما وصل بعد القراءة يبقى معلّقاً للدورة التالية.
--   3. edari_price_sync_status للموظفين: آخر حالة لكل مادة لشارة صغيرة بجانب السعر.
--   4. تنبيه تيليغرام عند فشل مستمر فقط: محاولات >= 3، أو مادة رُفضت (عامل تحويل/غير موجودة...)، أو معلّق > 10 دقائق
--      (مهمة cron كل 5 دقائق، تعمل فقط و prices_write = edari). لا رسالة عند النجاح.
-- لا يتغيّر: approved_price_items وسياساتها، الأوضاع، القفل، العامل القديم، أي جدول محاسبي.
-- الرجوع: 50-edari-price-sync-queue-rollback.sql.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213190000') then
    raise exception 'migration 50 guard: version 20261213190000 already registered';
  end if;
  if to_regclass('public.edari_price_sync_queue') is not null then
    raise exception 'migration 50 guard: edari_price_sync_queue already exists';
  end if;
  if to_regprocedure('public.accounting_provider_assert_worker()') is null
     or to_regprocedure('private.notify_telegram_dispatch(text,text,text,integer,jsonb)') is null
     or to_regprocedure('public.is_staff()') is null then
    raise exception 'migration 50 guard: missing dependency (worker guard / telegram dispatch / is_staff)';
  end if;
  -- Codex P1 (#541): مسارات العامل يجب أن تمر من حارس طلبات عامل المحاسبة (هجرة 33).
  if to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'migration 50 guard: accounting_worker_request_guard missing';
  end if;
  if (select (length(p.prosrc) - length(replace(p.prosrc, E'      ''/rpc/accounting_edari_price_feed'',\n', ''))) / length(E'      ''/rpc/accounting_edari_price_feed'',\n')
        from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure) <> 1
     or (select position('/rpc/edari_price_sync_' in p.prosrc) from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure) > 0 then
    raise exception 'migration 50 guard: expected exactly one price_feed path and no edari_price_sync path in the live worker guard';
  end if;
end $$;

create table public.edari_price_sync_queue (
  id bigserial primary key,
  item_guid text not null,
  item_code text,
  item_name text,
  source text not null default 'site' check (source in ('site', 'reconcile')),
  old_sale_price numeric, new_sale_price numeric,
  old_unit2_price numeric, new_unit2_price numeric,
  old_unit2_factor numeric, new_unit2_factor numeric,
  old_retail_carton numeric, new_retail_carton numeric,
  changed_by uuid,
  changed_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'synced', 'partial', 'skipped', 'failed')),
  attempts integer not null default 0,
  last_error text,
  last_attempt_at timestamptz,
  result jsonb,
  processed_at timestamptz
);
create index edari_price_sync_queue_pending on public.edari_price_sync_queue (id) where status = 'pending';
create index edari_price_sync_queue_item on public.edari_price_sync_queue (item_guid, id desc);
alter table public.edari_price_sync_queue enable row level security;
revoke all on public.edari_price_sync_queue from anon, authenticated;
revoke all on sequence public.edari_price_sync_queue_id_seq from anon, authenticated;

create table public.edari_price_sync_worker (
  id boolean primary key default true check (id),
  last_seen_at timestamptz,
  state jsonb
);
alter table public.edari_price_sync_worker enable row level security;
revoke all on public.edari_price_sync_worker from anon, authenticated;

-- المشغّل: سطر طابور لكل تغيير فعلي في قيمة سعر معتمدة لمادة لها هوية (item_guid + item_code).
create function public.tg_enqueue_edari_price_sync()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_old_retail numeric;
  v_new_retail numeric := nullif((new.price_payload -> 'retail') ->> 'price', '')::numeric;
begin
  if new.item_guid is null or new.item_code is null then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    v_old_retail := nullif((old.price_payload -> 'retail') ->> 'price', '')::numeric;
    if old.sale_price is not distinct from new.sale_price
       and old.unit2_price is not distinct from new.unit2_price
       and old.unit2_factor is not distinct from new.unit2_factor
       and v_old_retail is not distinct from v_new_retail
       and old.item_code is not distinct from new.item_code
       and old.item_guid is not distinct from new.item_guid then
      return null;
    end if;
  end if;
  insert into public.edari_price_sync_queue (item_guid, item_code, item_name,
    old_sale_price, new_sale_price, old_unit2_price, new_unit2_price,
    old_unit2_factor, new_unit2_factor, old_retail_carton, new_retail_carton, changed_by)
  values (new.item_guid, new.item_code, new.item_name,
    case when tg_op = 'UPDATE' then old.sale_price end, new.sale_price,
    case when tg_op = 'UPDATE' then old.unit2_price end, new.unit2_price,
    case when tg_op = 'UPDATE' then old.unit2_factor end, new.unit2_factor,
    v_old_retail, v_new_retail, auth.uid());
  return null;
end;
$$;
revoke all on function public.tg_enqueue_edari_price_sync() from public, anon, authenticated;

create trigger trg_enqueue_edari_price_sync
after insert or update on public.approved_price_items
for each row execute function public.tg_enqueue_edari_price_sync();

-- العامل: آخر سطر معلّق لكل مادة (الأقدم أولاً). بلا تغيير حالة: الحالة تتغيّر بالتقرير وحده.
create function public.edari_price_sync_pending(p_limit integer default 300)
returns table(item_guid text, upto_id bigint, pending_count integer, oldest_at timestamptz, attempts integer)
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  perform public.accounting_provider_assert_worker();
  return query
  select q.item_guid, max(q.id), count(*)::integer, min(q.changed_at), max(q.attempts)
    from public.edari_price_sync_queue q
   where q.status = 'pending'
   group by q.item_guid
   order by min(q.id)
   limit greatest(1, least(coalesce(p_limit, 300), 1000));
end;
$$;

-- العامل: نتائج الدورة. عنصر لكل مادة: {item_guid, upto_id, status, error, result, item_code}.
--   status = synced | partial | skipped | failed ⇒ تُغلق الأسطر المعلّقة حتى upto_id بهذه النتيجة.
--   status = retry ⇒ تبقى معلّقة: attempts + 1 والخطأ ووقت المحاولة (انقطاع، قفل، كتابة غير محسومة).
--   upto_id = null مع synced ⇒ تصحيح من المقارنة الدورية (الإداري تغيّر خارج الموقع): سطر reconcile جديد مغلق.
create function public.edari_price_sync_report(p_results jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  r jsonb;
  v_status text;
  v_upto bigint;
  v_closed integer := 0;
  v_retry integer := 0;
  v_rows integer;
  v_problem text[] := '{}';
  v_stuck text[];
begin
  perform public.accounting_provider_assert_worker();
  if jsonb_typeof(p_results) is distinct from 'array' then
    raise exception 'bad_payload: results must be an array' using errcode = '22023';
  end if;
  for r in select * from jsonb_array_elements(p_results) loop
    v_status := r ->> 'status';
    v_upto := nullif(r ->> 'upto_id', '')::bigint;
    if coalesce(r ->> 'item_guid', '') = '' or coalesce(v_status, '') not in ('synced', 'partial', 'skipped', 'failed', 'retry') then
      raise exception 'bad_payload: each result needs item_guid and a known status' using errcode = '22023';
    end if;
    if v_status = 'retry' then
      update public.edari_price_sync_queue q
         set attempts = q.attempts + 1, last_error = left(r ->> 'error', 500), last_attempt_at = now()
       where q.item_guid = r ->> 'item_guid' and q.status = 'pending' and q.id <= coalesce(v_upto, 0);
      get diagnostics v_rows = row_count;
      v_retry := v_retry + v_rows;
    elsif v_upto is null then
      if v_status <> 'synced' then
        raise exception 'bad_payload: only synced corrections may omit upto_id' using errcode = '22023';
      end if;
      insert into public.edari_price_sync_queue (item_guid, item_code, source, status, attempts, result, processed_at, last_attempt_at)
      values (r ->> 'item_guid', r ->> 'item_code', 'reconcile', 'synced', 1, r -> 'result', now(), now());
      v_closed := v_closed + 1;
    else
      update public.edari_price_sync_queue q
         set status = v_status, attempts = q.attempts + 1, last_error = left(r ->> 'error', 500),
             result = r -> 'result', processed_at = now(), last_attempt_at = now()
       where q.item_guid = r ->> 'item_guid' and q.status = 'pending' and q.id <= v_upto;
      get diagnostics v_rows = row_count;
      v_closed := v_closed + v_rows;
      -- استثناء المالك الدائم (EXCLUDED_BY_OWNER) قرار لا عطل: يظهر في الحالة ولا يُرسل تنبيهاً.
      if v_rows > 0 and v_status in ('skipped', 'failed', 'partial') and coalesce(r ->> 'error', '') not like 'EXCLUDED_BY_OWNER%' then
        v_problem := v_problem || (coalesce(r ->> 'item_code', r ->> 'item_guid') || ': ' || coalesce(left(r ->> 'error', 80), v_status));
      end if;
    end if;
  end loop;

  if array_length(v_problem, 1) > 0 then
    perform private.notify_telegram_dispatch('price_sync',
      '⚠️ مزامنة الأسعار إلى الإداري: تعذّرت ' || array_length(v_problem, 1) || ' مادة وتحتاج مراجعة:' || chr(10)
      || array_to_string(v_problem[1:15], chr(10))
      || case when array_length(v_problem, 1) > 15 then chr(10) || '… و' || (array_length(v_problem, 1) - 15) || ' أخرى' else '' end,
      'edari-price-sync-problem:' || md5(array_to_string(v_problem, '|')), 360, null);
  end if;

  select array_agg(distinct coalesce(q.item_code, q.item_guid)) into v_stuck
    from public.edari_price_sync_queue q where q.status = 'pending' and q.attempts >= 3;
  if array_length(v_stuck, 1) > 0 then
    perform private.notify_telegram_dispatch('price_sync',
      '🚨 مزامنة الأسعار إلى الإداري تفشل متكرراً (3 محاولات أو أكثر) لـ' || array_length(v_stuck, 1) || ' مادة: '
      || array_to_string(v_stuck[1:15], '، ') || chr(10) || 'آخر خطأ: '
      || coalesce((select left(q.last_error, 200) from public.edari_price_sync_queue q
                    where q.status = 'pending' and q.last_error is not null order by q.last_attempt_at desc nulls last limit 1), '-'),
      'edari-price-sync-retry-failing', 60, null);
  end if;

  return jsonb_build_object('closed', v_closed, 'retry', v_retry);
end;
$$;

-- العامل: نبضة (العامل المقيم كل دقيقة تقريباً). state بلا أسرار: الوضع، آخر دورة، عدد المعلّق.
create function public.edari_price_sync_heartbeat(p_state jsonb)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform public.accounting_provider_assert_worker();
  insert into public.edari_price_sync_worker (id, last_seen_at, state) values (true, now(), p_state)
  on conflict (id) do update set last_seen_at = excluded.last_seen_at, state = excluded.state;
end;
$$;

-- الموقع (الموظفون): آخر حالة لكل مادة لها سطر خلال 30 يوماً. pending إن بقي أي سطر معلّق.
create function public.edari_price_sync_status()
returns table(item_guid text, item_code text, status text, last_error text, changed_at timestamptz,
              processed_at timestamptz, attempts integer, worker_seen_at timestamptz)
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  if public.is_staff() is not true then
    raise exception 'not_staff' using errcode = '42501';
  end if;
  return query
  with last_row as (
    select distinct on (q.item_guid) q.item_guid, q.item_code, q.status, q.last_error, q.changed_at, q.processed_at, q.attempts
      from public.edari_price_sync_queue q
     where q.changed_at > now() - interval '30 days'
     order by q.item_guid, q.id desc
  ), pend as (
    select q.item_guid, min(q.changed_at) as since, max(q.attempts) as attempts, max(q.last_error) filter (where q.last_error is not null) as err
      from public.edari_price_sync_queue q where q.status = 'pending' group by q.item_guid
  )
  select l.item_guid, l.item_code,
         case when p.item_guid is not null then 'pending' else l.status end,
         case when p.item_guid is not null then p.err else l.last_error end,
         coalesce(p.since, l.changed_at), l.processed_at, coalesce(p.attempts, l.attempts),
         (select w.last_seen_at from public.edari_price_sync_worker w where w.id)
    from last_row l left join pend p on p.item_guid = l.item_guid;
end;
$$;

-- المراقب: معلّق > 10 دقائق و prices_write على الإداري ⇒ رسالة واحدة كل ساعة (العامل متوقف أو الإداري لا يُقرأ).
create function private.edari_price_sync_watch(p_now timestamptz default now())
returns text
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_n integer;
  v_oldest timestamptz;
  v_seen timestamptz;
begin
  if not exists (select 1 from public.accounting_provider_modes m where m.domain = 'prices_write' and m.primary_provider = 'edari') then
    return 'not_edari';
  end if;
  select count(distinct q.item_guid), min(q.changed_at) into v_n, v_oldest
    from public.edari_price_sync_queue q where q.status = 'pending';
  if v_n = 0 or v_oldest > p_now - interval '10 minutes' then
    return 'ok';
  end if;
  select w.last_seen_at into v_seen from public.edari_price_sync_worker w where w.id;
  perform private.notify_telegram_dispatch('price_sync',
    '🚨 أسعار بانتظار المزامنة إلى الإداري منذ ' || floor(extract(epoch from p_now - v_oldest) / 60)::integer
    || ' دقيقة (' || v_n || ' مادة). آخر نبضة لعامل الأسعار على OZK2026: '
    || coalesce(to_char(v_seen at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI'), 'لا يوجد') || ' (دمشق).',
    'edari-price-sync-stale', 60, null);
  return 'alerted';
end;
$$;
revoke all on function private.edari_price_sync_watch(timestamptz) from public, anon, authenticated;

revoke all on function public.edari_price_sync_pending(integer) from public, anon;
revoke all on function public.edari_price_sync_report(jsonb) from public, anon;
revoke all on function public.edari_price_sync_heartbeat(jsonb) from public, anon;
revoke all on function public.edari_price_sync_status() from public, anon;
grant execute on function public.edari_price_sync_pending(integer) to authenticated;
grant execute on function public.edari_price_sync_report(jsonb) to authenticated;
grant execute on function public.edari_price_sync_heartbeat(jsonb) to authenticated;
grant execute on function public.edari_price_sync_status() to authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on function public.edari_price_sync_pending(integer), public.edari_price_sync_report(jsonb), public.edari_price_sync_heartbeat(jsonb), public.edari_price_sync_status() from service_role';
  end if;
end $$;

-- الحارس: الجسم الحي نفسه بإضافة مسارات العامل الثلاثة بعد مسار price_feed.
do $$
declare
  c_line constant text := E'      ''/rpc/accounting_edari_price_feed'',\n';
  v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  v_src := replace(v_src, c_line, c_line
    || E'      ''/rpc/edari_price_sync_pending'',\n'
    || E'      ''/rpc/edari_price_sync_report'',\n'
    || E'      ''/rpc/edari_price_sync_heartbeat'',\n');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/edari_price_sync_pending' in v_src) = 0 or position('/rpc/edari_price_sync_report' in v_src) = 0
     or position('/rpc/edari_price_sync_heartbeat' in v_src) = 0 then
    raise exception 'check: the worker guard does not carry the price sync paths';
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('edari-price-sync-watch', '*/5 * * * *', 'select private.edari_price_sync_watch();');
  end if;
end $$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213190000', 'edari_price_sync_queue', array['-- applied from supabase/proposed/50-edari-price-sync-queue.sql']);

commit;
