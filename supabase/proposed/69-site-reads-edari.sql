-- Migration 69: مخزون المستودعات ولقطة المواد من الإداري بدل الأمين المجمّد.
-- الحالة: **مطبَّقة على الإنتاج 2026-12-26** بموافقة عمر (النسخة 20261226150000). لا تُعاد.
-- الاختبار: scripts/check-site-reads-edari-sql.mjs. العودة: 69-site-reads-edari-rollback.sql.
--
-- السبب: بعد إيقاف مهام الأمين (2026-12-22) بقي الجرد الذكي والجرد بحسب المستودع وصفحة المستودعات تقرأ آخر تقرير
-- من ameen_warehouse_stock_reports (كميات الأمين المجمّدة منذ 09/12)، ولوحة القرار تكتب مخزون ameen_item_snapshot
-- المجمّد فوق مخزون الإداري الصحيح. ناشر الإداري يرفع البيانات نفسها أصلاً في inventory_reports.
--
-- ماذا تفعل:
--   1) private.refresh_edari_warehouse_stock() كل 30 دقيقة: تبني تقرير كل مستودع من آخر ameen_item_details للإداري،
--      بمعرّف المستودع نفسه. لا تكتب شيئاً إن كانت مزامنة الإداري متوقفة، فيظهر وقت آخر تقرير على حقيقته.
--   2) دوال الجرد الذكي تختار تقارير الإداري وحدها.
--   3) list_ameen_item_snapshot() تُحسب من تقارير الإداري (مخزون، مبيع 30 يوماً، كلفة). آخر سعر شراء والمورد
--      يرجعان فارغين: الإداري لا ينشرهما بعد، ولا يُعرض سعر من الأمين المجمّد.
-- لا تمسّ: صفوف الأمين القديمة (تبقى كما هي)، ولا جلسات الجرد السابقة، ولا أي بيانات محاسبية.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261226150000') then
    raise exception 'migration 69 guard: version 20261226150000 already registered';
  end if;
  if (select primary_provider from public.accounting_provider_modes where domain = 'stock') is distinct from 'edari' then
    raise exception 'migration 69 guard: stock provider is not edari';
  end if;
end $$;

-- سياسات inventory_reports تكتفي بـis_staff() ولا تتحقق من created_by، فموظف يستطيع انتحال معرّف العامل.
-- تقارير الإداري لا تُكتب إلا عبر accounting_edari_publish_report (SECURITY DEFINER يتحقق من العامل ويتجاوز RLS)،
-- فيُمنع وسم provider=edari وتعديل صفوفه على كل كتابة مباشرة. الحذف كما هو: لا يزرع رقماً.
create policy inventory_reports_edari_insert_rpc_only on public.inventory_reports
  as restrictive for insert to authenticated
  with check ((summary ->> 'provider') is distinct from 'edari');
create policy inventory_reports_edari_update_rpc_only on public.inventory_reports
  as restrictive for update to authenticated
  using ((summary ->> 'provider') is distinct from 'edari')
  with check ((summary ->> 'provider') is distinct from 'edari');

-- آخر تقرير إداري لمصدر ما، من حساب العامل المحاسبي وحده.
create function private.latest_edari_report(p_source text)
returns public.inventory_reports language sql stable security definer set search_path = '' as $$
  select r.* from public.inventory_reports r
   where r.source = p_source and r.summary ->> 'provider' = 'edari'
     and r.created_by in (select w.user_id from public.accounting_provider_workers w)
   order by r.created_at desc limit 1
$$;

create function private.refresh_edari_warehouse_stock()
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

revoke all on function private.latest_edari_report(text), private.refresh_edari_warehouse_stock()
  from public, anon, authenticated;

-- الجرد الذكي: شرط واحد يضاف إلى اختيار التقرير، ويبقى باقي جسم كل دالة وصلاحياتها كما هي.
do $mig$
declare
  r record;
  v_def text;
begin
  for r in select * from (values
    ('public.smart_inventory_available_warehouses(date)', $o$where nullif(r.summary ->> 'warehouseKey','') is not null$o$),
    ('public.smart_inventory_owner_dashboard(date)', $o$where nullif(r.summary->>'warehouseKey','') is not null$o$),
    ('public.smart_inventory_enqueue_daily_summary()', $o$where nullif(r.summary->>'warehouseKey','') is not null$o$),
    ('public.smart_inventory_start_or_join(text)', $o$where r.summary ->> 'warehouseKey'=p_warehouse_key$o$)
  ) v(fn, old) loop
    v_def := pg_get_functiondef(to_regprocedure(r.fn));
    if v_def is null or (length(v_def) - length(replace(v_def, r.old, ''))) / length(r.old) <> 1 then
      raise exception 'migration 69 guard: % differs from the reviewed version', r.fn;
    end if;
    execute replace(v_def, r.old, r.old || $n$ and r.summary ->> 'provider' = 'edari'$n$);
  end loop;
end $mig$;

create or replace function public.list_ameen_item_snapshot()
returns setof public.ameen_item_snapshot language plpgsql stable security definer set search_path to '' as $function$
declare
  v_role text := lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', ''));
  v_owner boolean := (select public.is_owner());
  v_stock public.inventory_reports;
  v_sales public.inventory_reports;
  v_asof timestamptz;
begin
  if auth.uid() is null or v_role = 'inventory_counter'
     or not (v_owner or (select public.is_staff())) then
    raise exception 'list_ameen_item_snapshot: غير مصرّح' using errcode = '42501';
  end if;

  v_stock := private.latest_edari_report('ameen_sql_agent');
  if v_stock.id is null then return; end if;
  v_sales := private.latest_edari_report('ameen_item_sales');
  -- التقرير يُنشر عند التغيّر فقط: آخر مزامنة ناجحة لمجال المخزون تشهد أنه ما زال مطابقاً.
  select greatest(v_stock.created_at, s.last_sync_at) into v_asof
    from public.accounting_provider_status s
   where s.domain = 'stock' and s.provider = 'edari' and s.connection = 'ok';
  v_asof := coalesce(v_asof, v_stock.created_at);

  return query
  with sold as (
    select lower(x ->> 'itemGuid') g,
           sum(coalesce((x ->> 'saleQty')::numeric, 0) - coalesce((x ->> 'returnQty')::numeric, 0)) q
      from jsonb_array_elements(coalesce(v_sales.items, '[]'::jsonb)) x group by 1
  ), cost as (
    select distinct on (lower(c.item_guid)) lower(c.item_guid) g, c.avg_cost, c.currency
      from public.item_costs c where v_owner order by lower(c.item_guid), c.updated_at desc
  ), base as (
    select i.v, i.v ->> 'itemGuid' guid,
           case when v_sales.id is null then null else coalesce(sold.q, 0) end sold30,
           rank() over (order by sold.q desc nulls last) sold_rank, cost.avg_cost, cost.currency
      from jsonb_array_elements(v_stock.items) i(v)
      left join sold on sold.g = lower(i.v ->> 'itemGuid')
      left join cost on cost.g = lower(i.v ->> 'itemGuid')
     where nullif(i.v ->> 'itemGuid', '') is not null
  )
  select r.* from base b cross join lateral jsonb_populate_record(null::public.ameen_item_snapshot, jsonb_build_object(
    'id', md5(b.guid), 'item_key', upper(b.guid), 'item_guid', upper(b.guid),
    'item_number', b.v ->> 'itemCode', 'item_name', b.v ->> 'name',
    'unit1_name', b.v ->> 'unit1Name', 'unit2_name', b.v ->> 'unit2Name', 'unit2_factor', b.v -> 'unit2Factor',
    'stock_unit1', b.v -> 'stockQty', 'stock_unit2', b.v -> 'stockQtyUnit2',
    'average_cost', b.avg_cost, 'average_cost_currency', case when b.currency = '$' then 'USD' else b.currency end,
    'average_cost_basis', case when b.avg_cost is not null then 'item_costs' end,
    'units_sold_30d', b.sold30,
    'movement_rank', case when b.sold30 > 0 then b.sold_rank end,
    'generated_at', v_asof)) r;
end $function$;

select cron.schedule('edari-warehouse-stock', '*/30 * * * *', 'select private.refresh_edari_warehouse_stock();');
select private.refresh_edari_warehouse_stock();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261226150000', 'site_reads_edari', array['-- applied from supabase/proposed/69-site-reads-edari.sql (atomic paste)']);

commit;
