-- تراجع Migration 34: يلغي تسجيل عامل المحاسبة ويزيل تسجيل الإصدار. لا يحذف الحساب نفسه،
-- ولا يمسّ العزل (33) ولا جداول 32. بعده يعود العامل إلى not_a_worker في كل دوال عمله.
-- يرفض العمل إن نُفّذ ملف التطبيق في جلسة SQL Editor نفسها.

begin;

do $$ begin
  if current_setting('ozk.migration34_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261201200000') then
    raise exception 'migration 34 is not applied';
  end if;
end $$;

delete from public.accounting_provider_workers where added_by = 'migration 34 (owner approval)';
delete from supabase_migrations.schema_migrations where version = '20261201200000';
do $$ begin perform set_config('ozk.migration34_rollback_ran', 'yes', false); end $$;

commit;

select count(*) as workers_after_rollback from public.accounting_provider_workers;
