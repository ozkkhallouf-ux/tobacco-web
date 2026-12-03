-- تراجع Migration 36: يحذف دالة المصدر ويعيد حارس 33 بقائمته الأصلية، ويزيل تسجيل الإصدار.
begin;

do $$ begin
  if current_setting('ozk.migration36_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261202140000') then
    raise exception 'migration 36 is not applied';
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
      '/rpc/accounting_reprint_authorize']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $$;

drop function public.accounting_edari_price_feed();
delete from supabase_migrations.schema_migrations where version = '20261202140000';
do $$ begin perform set_config('ozk.migration36_rollback_ran', 'yes', false); end $$;

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
