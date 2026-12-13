-- Rollback 50: يزيل طابور مزامنة الأسعار ودواله ومهمته. لا يمس approved_price_items ولا الأسعار في الإداري.
-- سجل الطابور (القديم والجديد ونتائج المزامنة) يُحذف معه: صدّره قبل التشغيل إن لزم.
begin;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.unschedule(jobid) from cron.job where jobname = 'edari-price-sync-watch'$q$;
  end if;
end $$;
drop trigger if exists trg_enqueue_edari_price_sync on public.approved_price_items;
drop function if exists public.tg_enqueue_edari_price_sync();
drop function if exists public.edari_price_sync_pending(integer);
drop function if exists public.edari_price_sync_report(jsonb);
drop function if exists public.edari_price_sync_heartbeat(jsonb);
drop function if exists public.edari_price_sync_status();
drop function if exists private.edari_price_sync_watch(timestamptz);
drop table if exists public.edari_price_sync_worker;
drop table if exists public.edari_price_sync_queue;
delete from supabase_migrations.schema_migrations where version = '20261213190000';
commit;
