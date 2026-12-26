-- عودة الهجرة 69: دوال الجرد الذكي ولقطة المواد ترجع إلى ما قبلها، وتتوقف مهمة مخزون المستودعات.
-- لا يُطبَّق إلا بموافقة عمر الصريحة. تقارير الإداري المكتوبة تبقى (قد ترتبط بها جلسات جرد)، وصفوف الأمين لم تُمسّ أصلاً.
-- انتبه: بعد العودة تقرأ لوحة القرار مخزون الأمين المجمّد من جديد.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261226150000') then
    raise exception 'migration 69 rollback guard: version 20261226150000 is not registered';
  end if;
end $$;

select cron.unschedule('edari-warehouse-stock');

do $mig$
declare
  r record;
  v_def text;
  v_add constant text := $n$ and r.summary ->> 'provider' = 'edari'$n$;
begin
  for r in select * from (values
    ('public.smart_inventory_available_warehouses(date)', $o$where nullif(r.summary ->> 'warehouseKey','') is not null$o$),
    ('public.smart_inventory_owner_dashboard(date)', $o$where nullif(r.summary->>'warehouseKey','') is not null$o$),
    ('public.smart_inventory_enqueue_daily_summary()', $o$where nullif(r.summary->>'warehouseKey','') is not null$o$),
    ('public.smart_inventory_start_or_join(text)', $o$where r.summary ->> 'warehouseKey'=p_warehouse_key$o$)
  ) v(fn, old) loop
    v_def := pg_get_functiondef(to_regprocedure(r.fn));
    if v_def is null or (length(v_def) - length(replace(v_def, r.old || v_add, ''))) / length(r.old || v_add) <> 1 then
      raise exception 'migration 69 rollback guard: % differs from the reviewed version', r.fn;
    end if;
    execute replace(v_def, r.old || v_add, r.old);
  end loop;
end $mig$;

create or replace function public.list_ameen_item_snapshot()
returns setof public.ameen_item_snapshot
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  v_role text := lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', ''));
  v_owner boolean := (select public.is_owner());
begin
  if auth.uid() is null or v_role = 'inventory_counter'
     or not (v_owner or (select public.is_staff())) then
    raise exception 'list_ameen_item_snapshot: غير مصرّح' using errcode = '42501';
  end if;

  return query
  select s.id, s.item_key, s.item_guid, s.item_number, s.item_name, s.unit1_name, s.unit2_name,
         s.unit2_factor, s.stock_unit1, s.stock_unit2,
         -- الأنواع صريحة: CASE يعيد numeric بلا دقة، وRETURN QUERY يرفضه أمام numeric(15,4).
         (case when v_owner then s.last_purchase_price end)::numeric(15,4),
         case when v_owner then s.last_purchase_currency end,
         s.last_purchase_date,
         case when v_owner then s.last_purchase_unit end,
         (case when v_owner then s.average_cost end)::numeric(15,4),
         case when v_owner then s.average_cost_currency end,
         case when v_owner then s.average_cost_basis end,
         s.last_supplier_name, s.last_supplier_guid, s.units_sold_30d, s.movement_rank, s.generated_at
  from public.ameen_item_snapshot s;
end;
$function$;

drop function private.refresh_edari_warehouse_stock();
drop function private.latest_edari_report(text);
drop policy inventory_reports_edari_insert_rpc_only on public.inventory_reports;
drop policy inventory_reports_edari_update_rpc_only on public.inventory_reports;

delete from supabase_migrations.schema_migrations where version = '20261226150000';

commit;
