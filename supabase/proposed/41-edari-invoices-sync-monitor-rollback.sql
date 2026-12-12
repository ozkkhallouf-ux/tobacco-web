-- Rollback 41: إزالة مراقبة مزامنة فواتير الإداري (private.edari_sync_monitor + trigger + tick + cron).
-- الحالة: **مقترح، غير مطبَّق**. لا يمسّ public.accounting_provider_status ولا بياناته؛ يزيل فقط ما أضافته 41.
-- مخطط private يبقى (تستخدمه هجرات أخرى).

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261212090000') then
    raise exception 'rollback 41 guard: migration 41 is not registered';
  end if;
end $$;

do $unschedule$
begin
  if to_regnamespace('cron') is not null then
    if exists (select 1 from cron.job where jobname = 'edari-sync-monitor') then
      perform cron.unschedule('edari-sync-monitor');
    end if;
  end if;
end
$unschedule$;

drop trigger if exists edari_sync_monitor_on_status on public.accounting_provider_status;
drop function if exists private.edari_sync_monitor_tick(timestamptz);
drop function if exists private.edari_sync_monitor_on_status();
drop table if exists private.edari_sync_monitor;

delete from supabase_migrations.schema_migrations where version = '20261212090000';

notify pgrst, 'reload schema';

commit;
