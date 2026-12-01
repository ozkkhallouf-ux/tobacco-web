-- تراجع Migration 32 — يحذف جداول ودوال التحكم بالمزوّد فقط.
-- لا يمسّ أي جدول قائم. لا أثر إنتاجي ما دامت الأوضاع كلها «ameen» (وهي البذر).
-- إن كان أي مجال على الإداري وقت التراجع: أعده للأمين أولاً عبر اللوحة وبشروط التراجع الآمن.

begin;

do $$ begin
  if to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 32 is not applied';
  end if;
  if exists (select 1 from public.accounting_provider_modes where primary_provider <> 'ameen') then
    raise exception 'refusing rollback: some domain is not on ameen';
  end if;
end $$;

drop function if exists public.accounting_shadow_record_run(text, integer, jsonb, jsonb);
drop function if exists public.accounting_emitter_finish(text, text, text, text, text, boolean);
drop function if exists public.accounting_emitter_claim(text, text, text, text, text, text, integer);
drop function if exists public.accounting_provider_release_write_lease(text, text);
drop function if exists public.accounting_provider_acquire_write_lease(text, text, text, integer);
drop function if exists public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer);
drop function if exists public.accounting_provider_resolve_switch(bigint, boolean, jsonb);
drop function if exists public.accounting_provider_request_switch(text, text, text, timestamptz, text);
drop table if exists public.accounting_shadow_compare_runs;
drop table if exists public.accounting_emitter_ledger;
drop table if exists public.accounting_write_leases;
drop table if exists public.accounting_provider_switch_requests;
drop table if exists public.accounting_provider_status;
drop table if exists public.accounting_provider_modes_audit;
drop table if exists public.accounting_provider_modes;
drop function if exists public.accounting_provider_modes_validate();
drop function if exists public.accounting_provider_assert_owner();
drop table if exists public.accounting_provider_edari_access;
delete from supabase_migrations.schema_migrations where version = '20261201180000';

commit;
