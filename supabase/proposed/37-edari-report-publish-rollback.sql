-- تراجع Migration 37: يحذف دالة نشر تقارير الإداري ويعيد حارس 33 بقائمة 36 (13 مساراً)، ويزيل تسجيل الإصدار.
-- يرفض العمل ما دام أي مجال من مجالات التقارير الأربعة (stock، receivables، supabase_sync، reports_profit) على
-- الإداري: بلا الدالة لا يصل تقرير الإداري، وسكربتات الأمين تبقى خاملة لهذه المجالات، فيتوقف الموقع عن التحديث
-- بصمت. أعد المجال إلى الأمين أولاً (accounting_provider_request_switch ثم الحسم).
-- لا يحذف أي صف نُشر: صفوف الإداري تبقى في inventory_reports وdaily_movement_reports موسومة "provider":"edari".
begin;

do $$
declare
  v_paths text;
  v_edari text;
begin
  if current_setting('ozk.migration37_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261205200000') then
    raise exception 'migration 37 is not applied';
  end if;
  select string_agg(domain, ',' order by domain) into v_edari from public.accounting_provider_modes
   where domain in ('stock', 'receivables', 'supabase_sync', 'reports_profit') and primary_provider = 'edari';
  if v_edari is not null then
    raise exception 'refusing rollback: report domains still on edari (%); switch them back to ameen first', v_edari;
  end if;
  select string_agg(m[1], ',' order by n) into v_paths
    from pg_proc p, regexp_matches(p.prosrc, '(/rpc/[a-z_]+)', 'g') with ordinality as t(m, n)
   where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if v_paths is distinct from '/rpc/accounting_provider_resolve_switch,/rpc/accounting_provider_report_status,/rpc/accounting_shadow_record_run,/rpc/accounting_provider_record_rollback_check,/rpc/accounting_provider_acquire_write_lease,/rpc/accounting_provider_release_write_lease,/rpc/accounting_write_batch_begin,/rpc/accounting_write_batch_finish,/rpc/accounting_emitter_claim,/rpc/accounting_emitter_begin_effect,/rpc/accounting_emitter_finish,/rpc/accounting_reprint_authorize,/rpc/accounting_edari_price_feed,/rpc/accounting_edari_publish_report' then
    raise exception 'refusing rollback: worker request guard is not the migration 37 list (found %)', coalesce(v_paths, '-');
  end if;
end $$;

create or replace function public.accounting_worker_request_guard()
returns void language plpgsql stable set search_path = '' as $$
declare
  v_claims jsonb;
  v_path text;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_claims := null;
  end;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_resolve_switch',
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_shadow_record_run',
      '/rpc/accounting_provider_record_rollback_check',
      '/rpc/accounting_provider_acquire_write_lease',
      '/rpc/accounting_provider_release_write_lease',
      '/rpc/accounting_write_batch_begin',
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_emitter_claim',
      '/rpc/accounting_emitter_begin_effect',
      '/rpc/accounting_emitter_finish',
      '/rpc/accounting_reprint_authorize',
      '/rpc/accounting_edari_price_feed']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $$;

drop function public.accounting_edari_publish_report(text, text, jsonb);
delete from supabase_migrations.schema_migrations where version = '20261205200000';
do $$ begin perform set_config('ozk.migration37_rollback_ran', 'yes', false); end $$;

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
