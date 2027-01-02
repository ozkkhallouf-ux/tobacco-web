-- Migration 81: تنبيه مزامنة الأسعار باسم الصنف، وبلا الأصناف القديمة التي لا كمية لها.
-- الحالة: **مقترحة، غير مطبَّقة**. الاختبار: scripts/check-edari-price-sync-queue-sql.mjs. العودة: 81-price-sync-alert-names-rollback.sql.
--
-- السبب: بعد الانتقال إلى شركة 2027 صار كل تعديل جماعي يرسل قائمة معرّفات طويلة لأصناف من 2026 لا بطاقة لها.
-- التعديل في edari_price_sync_report وحدها (الهجرة 50). حالات الطابور والكتابة كما هي.

begin;

do $guard$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20270102110000') then
    raise exception 'migration 81 guard: version 20270102110000 already registered';
  end if;
end $guard$;

create or replace function public.edari_price_sync_report(p_results jsonb)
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
  v_name text;
  v_stock numeric;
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
        select p.item_name, p.stock_qty into v_name, v_stock from public.approved_price_items p where lower(p.item_guid) = lower(r ->> 'item_guid') limit 1;
        -- صنف قديم بلا بطاقة في شركة السنة الجديدة وبلا كمية: لا سعر يُكتب ولا مراجعة تلزم. يبقى skipped في الطابور.
        if not (coalesce(r ->> 'error', '') like 'NO_IDENTITY%' and coalesce(v_stock, 0) <= 0) then
          v_problem := v_problem || (coalesce(v_name, r ->> 'item_code', r ->> 'item_guid') || ': '
            || case when coalesce(r ->> 'error', '') like 'NO_IDENTITY%' then 'موجود بالمخزون وبلا بطاقة مربوطة' else coalesce(left(r ->> 'error', 80), v_status) end);
        end if;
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

  select array_agg(distinct coalesce(q.item_name, q.item_code, q.item_guid)) into v_stuck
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

insert into supabase_migrations.schema_migrations (version, name) values ('20270102110000', 'price_sync_alert_names');
commit;
