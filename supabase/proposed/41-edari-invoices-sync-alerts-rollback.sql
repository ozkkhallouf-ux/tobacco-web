-- Rollback 41: يحذف مهمة cron والـtrigger ودوال المراقبة وجدول حالة التنبيهات. لا يمسّ accounting_provider_status
-- ولا أي تقرير. بعده يعود الموقع إلى وقت آخر تقرير منشور (الدالة accounting_invoices_sync_status تختفي ويتجاهلها).

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261212120000') then
    raise exception 'rollback 41 guard: migration 41 is not registered';
  end if;
end $$;

select cron.unschedule(jobid) from cron.job where jobname = 'accounting-sync-watchdog';
drop trigger if exists accounting_sync_alert_on_status on public.accounting_provider_status;
drop function if exists public.accounting_invoices_sync_status();
drop function if exists public.accounting_sync_watchdog(integer);
drop function if exists public.accounting_sync_alert_on_status();
drop function if exists public.accounting_sync_alert_watched(text, text);
drop table if exists public.accounting_sync_alert_state;

delete from supabase_migrations.schema_migrations where version = '20261212120000';

notify pgrst, 'reload schema';

commit;
