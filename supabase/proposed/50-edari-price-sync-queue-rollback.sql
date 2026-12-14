-- Rollback 50: يزيل طابور مزامنة الأسعار ودواله ومهمته. لا يمس approved_price_items ولا الأسعار في الإداري.
-- سجل الطابور (القديم والجديد ونتائج المزامنة) يُحذف معه: صدّره قبل التشغيل إن لزم.
begin;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.unschedule(jobid) from cron.job where jobname = 'edari-price-sync-watch'$q$;
  end if;
end $$;
do $$
declare
  c_lines constant text := E'      ''/rpc/edari_price_sync_pending'',\n'
    || E'      ''/rpc/edari_price_sync_report'',\n'
    || E'      ''/rpc/edari_price_sync_heartbeat'',\n';
  v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if v_src is not null and position(c_lines in v_src) > 0 then
    execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', replace(v_src, c_lines, ''));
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
