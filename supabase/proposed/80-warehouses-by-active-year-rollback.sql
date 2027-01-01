-- عودة الهجرة 80: الدالة كما في الهجرة 69 حرفياً. لا تُطبَّق إلا بموافقة عمر.
begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20270101170100') then
    raise exception 'migration 80 rollback guard: version 20270101170100 is not registered';
  end if;
end $$;

update public.ameen_warehouse_stock_reports set summary = summary || '{"provider": "edari"}'::jsonb where summary ->> 'provider' = 'edari_closed_year';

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
begin
  select s.last_sync_at into v_sync
    from public.accounting_provider_modes m
    join public.accounting_provider_status s on s.domain = m.domain and s.provider = m.primary_provider
   where m.domain = 'stock' and m.primary_provider = 'edari' and s.connection = 'ok';
  if v_sync is null or v_sync < now() - interval '30 minutes' then return 0; end if;

  v_det := private.latest_edari_report('ameen_item_details');
  v_stock := private.latest_edari_report('ameen_sql_agent');
  if v_det.id is null or v_stock.id is null or jsonb_array_length(v_det.items) = 0 then return 0; end if;

  for v_store in
    -- المستودعات الظاهرة الآن، والمستبعدة من المخزون المتاح (مستودع الامانة) حين ينشرها الناشر في separateStores،
    -- وكل مستودع سبق أن نُشر من الإداري ثم فرغ: يُكتب صفراً بدل أن تبقى كميته القديمة.
    select x.name, bool_or(x.separate) separate from (
      select st ->> 'name' as name, false as separate
        from jsonb_array_elements(v_det.items) i, jsonb_array_elements(i -> 'stores') st
      union all
      select sp ->> 'name', true from jsonb_array_elements(coalesce(v_det.summary -> 'separateStores', '[]'::jsonb)) sp
      union all
      select distinct r.summary ->> 'warehouseName', coalesce((r.summary ->> 'separate')::boolean, false)
        from public.ameen_warehouse_stock_reports r
       where r.summary ->> 'provider' = 'edari'
         and (not coalesce((r.summary ->> 'separate')::boolean, false) or v_det.summary ? 'separateStores')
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
   where r.summary ->> 'provider' = 'edari' and r.created_at < now() - interval '2 days'
     and not exists (select 1 from public.smart_inventory_sessions s where s.source_report_id = r.id)
     and not exists (select 1 from public.inventory_recon_sessions s where s.source_report_id = r.id);
  return v_count;
end $$;

delete from supabase_migrations.schema_migrations where version = '20270101170100';
commit;
