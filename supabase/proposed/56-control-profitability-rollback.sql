-- Rollback 56: إزالة الربحية والهوامش (المشروع 5) وحده.
-- ⚠️ يحذف الحقائق المشتقّة (تُعاد بناءً من لقطة الإداري عند إعادة التطبيق). لا يمسّ inventory_reports ولا
-- item_costs ولا الأسعار ولا الإداري ولا الأمين ولا 52–55.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217160000') then
    raise exception 'rollback 56 guard: version 20261217160000 is not registered';
  end if;
end $$;

delete from public.control_rpc_registry where proname in ('control_profit_data');
delete from public.control_alert_outbox where domain = 'profit' and status = 'pending';

drop function public.control_profit_data(date, date);
drop function public.control_ingest_profit_scope(jsonb);
drop function public.control_ingest_profit_facts(jsonb);
drop table public.control_profit_facts;

delete from supabase_migrations.schema_migrations where version = '20261217160000';

commit;

notify pgrst, 'reload schema';
