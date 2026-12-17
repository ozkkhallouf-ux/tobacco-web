-- Rollback 53: إزالة امتثال المبيعات وسلامة الأسعار (المشروع 2) وحده.
-- ⚠️ يحذف المخالفات والاستثناءات والمراجعات وتنبيهات المبيعات المعلّقة. صدّرها أولاً إن كانت مطلوبة.
-- لا يمسّ أساس 52 ولا أي جدول قائم ولا الأسعار ولا الفواتير.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217130000') then
    raise exception 'rollback 53 guard: version 20261217130000 is not registered';
  end if;
end $$;

delete from public.control_rpc_registry where proname in (
  'control_sales_list', 'control_sales_summary', 'control_sales_review',
  'control_sales_exception_add', 'control_sales_exception_revoke', 'control_sales_exceptions_list');
delete from public.control_alert_outbox where domain = 'sales' and status = 'pending';

drop function public.control_sales_exceptions_list();
drop function public.control_sales_exception_revoke(bigint);
drop function public.control_sales_exception_add(jsonb);
drop function public.control_sales_review(text, text, text);
drop function public.control_sales_summary(jsonb);
drop function public.control_sales_list(jsonb, integer, integer);
drop function public.control_sales_effective(jsonb);
drop function public.control_sales_exception_for(public.control_sales_findings);
drop function public.control_ingest_sales_scope(jsonb);
drop function public.control_ingest_sales_findings(jsonb);
drop table public.control_sales_reviews;
drop table public.control_sales_exceptions;
drop table public.control_sales_findings;
drop function public.control_sales_findings_no_delete();
drop function public.control_sales_exceptions_guard();

delete from supabase_migrations.schema_migrations where version = '20261217130000';

commit;

notify pgrst, 'reload schema';
