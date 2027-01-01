-- Migration 80: تقارير المستودعات تتبع شركة الإداري النشطة.
-- الحالة: **مقترحة، غير مطبَّقة**. الاختبار: scripts/check-site-reads-edari-sql.mjs. العودة: 80-warehouses-by-active-year-rollback.sql.
--
-- السبب: private.refresh_edari_warehouse_stock() (الهجرة 69) تعيد نشر كل مستودع سبق أن ظهر، بصفر إن غاب. بعد الانتقال إلى شركة
-- جديدة بأسماء مستودعات أخرى تبقى مستودعات السنة المقفلة في صفحة المستودعات والجرد الذكي إلى الأبد.
-- التعديل: الناشر يرسل summary.storeNames، والمستودع الذي ليس فيها يخرج من القوائم. بلا storeNames السلوك كما كان حرفياً.
-- لا تمسّ كميات ولا جلسات جرد ولا بيانات محاسبية.

begin;

do $$
begin
  if  exists (select 1 from supabase_migrations.schema_migrations where version = '20270101170100') then
    raise exception 'migration 80 guard: version 20270101170100 already registered';
  end if;
end $$;
do $$
begin
  if to_regprocedure('private.refresh_edari_warehouse_stock()') is null then raise exception 'migration 80 guard: migration 69 missing'; end if;
end $$;

create or replace function private.refresh_edari_warehouse_stock()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  -- الحساب الذي تثق به inventory_recon_warehouse_stock_report_is_trusted.
  c_writer constant uuid := '9724dbe4-ecb0-49f7-a6b4-12f7f73c68f3';
  v_det public.inventory_reports;
  v_stock public.inventory_reports;
  v_sync timestamptz;
  v_date date := (now() at time zone 'Asia/Damascus')::date;
  v_store record;
  v_key text;
  v_items jsonb;
  v_count integer := 0;
  v_open text[];
begin
  select s.last_sync_at into v_sync
    from public.accounting_provider_modes m
    join public.accounting_provider_status s on s.domain = m.domain and s.provider = m.primary_provider
   where m.domain = 'stock' and m.primary_provider = 'edari' and s.connection = 'ok';
  if v_sync is null or v_sync < now() - interval '30 minutes' then return 0; end if;

  v_det := private.latest_edari_report('ameen_item_details');
  v_stock := private.latest_edari_report('ameen_sql_agent');
  if v_det.id is null or v_stock.id is null or jsonb_array_length(v_det.items) = 0 then return 0; end if;

  -- مستودعات شركة السنة النشطة كما ينشرها الناشر. ما سواها يخص سنة مقفلة: يُخرج من القوائم بتغيير وسمه، وتبقى كمياته وجلساته
  -- كما هي، ويعود تلقائياً إن عادت سنته نشطة. ناشر أقدم بلا storeNames ⇒ لا إخراج.
  if jsonb_typeof(v_det.summary -> 'storeNames') = 'array' and jsonb_array_length(v_det.summary -> 'storeNames') > 0 then
    select array_agg(n) into v_open from (
      select jsonb_array_elements_text(v_det.summary -> 'storeNames') n
      union select st ->> 'name' from jsonb_array_elements(v_det.items) i, jsonb_array_elements(i -> 'stores') st
      union select sp ->> 'name' from jsonb_array_elements(coalesce(v_det.summary -> 'separateStores', '[]'::jsonb)) sp) x;
    update public.ameen_warehouse_stock_reports r set summary = r.summary || '{"provider": "edari_closed_year"}'::jsonb
     where r.summary ->> 'provider' = 'edari' and not (r.summary ->> 'warehouseName' = any (v_open));
  end if;

  for v_store in
    -- مستودعات السنة النشطة ولو كانت فارغة، والظاهرة الآن، والمستبعدة من المخزون المتاح (مستودع الامانة) حين ينشرها الناشر في separateStores،
    -- وكل مستودع سبق أن نُشر من الإداري ثم فرغ: يُكتب صفراً بدل أن تبقى كميته القديمة.
    select x.name, bool_or(x.separate) separate from (
      select st ->> 'name' as name, false as separate
        from jsonb_array_elements(v_det.items) i, jsonb_array_elements(i -> 'stores') st
      union all
      select jsonb_array_elements_text(v_det.summary -> 'storeNames'), false where v_open is not null
      union all
      select sp ->> 'name', true from jsonb_array_elements(coalesce(v_det.summary -> 'separateStores', '[]'::jsonb)) sp
      union all
      select distinct r.summary ->> 'warehouseName', coalesce((r.summary ->> 'separate')::boolean, false)
        from public.ameen_warehouse_stock_reports r
       where r.summary ->> 'provider' = 'edari'
         and (not coalesce((r.summary ->> 'separate')::boolean, false) or v_det.summary ? 'separateStores')
         and (v_open is null or r.summary ->> 'warehouseName' = any (v_open))
    ) x where nullif(btrim(x.name), '') is not null group by x.name order by x.name
  loop
    -- المعرّف نفسه الذي عرفته الجلسات السابقة؛ مستودع جديد في الإداري يأخذ معرّفاً باسمه.
    select r.summary ->> 'warehouseKey' into v_key from public.ameen_warehouse_stock_reports r
     where r.summary ->> 'warehouseName' = v_store.name and nullif(r.summary ->> 'warehouseKey', '') is not null
     order by r.created_at desc limit 1;
    v_key := coalesce(v_key, 'edari:' || v_store.name);

    with qty as (
      select lower(i ->> 'itemGuid') g, sum((st ->> 'qty')::numeric) q
        from jsonb_array_elements(v_det.items) i, jsonb_array_elements(i -> 'stores') st
       where not v_store.separate and st ->> 'name' = v_store.name group by 1
      union all
      select lower(it ->> 'itemGuid'), sum((it ->> 'qty')::numeric)
        from jsonb_array_elements(coalesce(v_det.summary -> 'separateStores', '[]'::jsonb)) sp,
             jsonb_array_elements(sp -> 'items') it
       where v_store.separate and sp ->> 'name' = v_store.name group by 1
    ), units as (
      select distinct on (lower(u ->> 'itemGuid')) lower(u ->> 'itemGuid') g, u ->> 'unit1Name' unit1
        from jsonb_array_elements(v_stock.items) u order by 1
    )
    select jsonb_agg(jsonb_build_object(
             'itemKey', (i ->> 'key') || '_' || case when i ->> 'itemGuid' like 'edari-item:%' then i ->> 'itemGuid'
                                                     else upper(left(i ->> 'itemGuid', 8)) end,
             'itemGuid', i ->> 'itemGuid', 'itemNumber', i ->> 'num', 'itemName', i ->> 'name',
             'unitName', coalesce(units.unit1, ''), 'qty', coalesce(qty.q, 0)) order by i ->> 'name', i ->> 'itemGuid')
      into v_items
      from jsonb_array_elements(v_det.items) i
      left join qty on qty.g = lower(i ->> 'itemGuid')
      left join units on units.g = lower(i ->> 'itemGuid');

    insert into public.ameen_warehouse_stock_reports (report_date, summary, items, created_by)
    values (v_date, jsonb_build_object('source', 'ameen_warehouse_stock', 'provider', 'edari', 'warehouseKey', v_key,
              'warehouseName', v_store.name, 'separate', v_store.separate, 'item_count', jsonb_array_length(v_items),
              'generated_at', v_sync), v_items, c_writer);
    v_count := v_count + 1;
  end loop;

  -- تقارير الإداري وحدها، أقدم من يومين، وبلا جلسة جرد مرتبطة بها. صفوف الأمين لا تُحذف.
  delete from public.ameen_warehouse_stock_reports r
   where r.summary ->> 'provider' in ('edari', 'edari_closed_year') and r.created_at < now() - interval '2 days'
     and not exists (select 1 from public.smart_inventory_sessions s where s.source_report_id = r.id)
     and not exists (select 1 from public.inventory_recon_sessions s where s.source_report_id = r.id);
  return v_count;
end $$;

insert into supabase_migrations.schema_migrations (version, name) values ('20270101170100', 'warehouses_by_active_year');
commit;
