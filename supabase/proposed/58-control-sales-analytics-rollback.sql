-- Rollback 58: إزالة تحليل المبيعات للمالك وحده.
-- ⚠️ يحذف حقائق الكميات المشتقّة وسجل المرورات (تُعاد بناءً من لقطة الإداري بتشغيل العامل بعد إعادة التطبيق).
-- لا يمسّ inventory_reports ولا حقائق الربحية ولا الأسعار ولا الذمم ولا الإداري ولا الأمين ولا 52–57.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261219150000') then
    raise exception 'rollback 58 guard: version 20261219150000 is not registered';
  end if;
end $$;

delete from public.control_rpc_registry where proname in ('control_sales_analytics_meta', 'control_sales_analytics_facts', 'control_sales_is_reader');

drop function public.control_sales_analytics_facts(date, date, text);
drop function public.control_sales_analytics_meta();
drop function public.control_ingest_sales_day(jsonb);
drop function public.control_sales_apply_day(bigint, date, text, jsonb, timestamptz);
drop function public.control_ingest_sales_days_pull(jsonb);
drop function public.control_ingest_sales_items(jsonb);
drop function public.control_ingest_sales_pass(jsonb);
drop table public.control_sales_day_stage;
drop table public.control_sales_facts;
drop table public.control_sales_days;
drop table public.control_sales_item_units;
drop table public.control_sales_items;
drop table public.control_sales_passes;
drop function public.control_sales_assert_reader();
drop function public.control_sales_is_reader();
drop table public.control_sales_readers;

delete from supabase_migrations.schema_migrations where version = '20261219150000';

commit;

notify pgrst, 'reload schema';
