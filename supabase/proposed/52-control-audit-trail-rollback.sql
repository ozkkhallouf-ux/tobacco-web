-- Rollback 52: إزالة أساس منظومة الرقابة وسجل الرقابة.
-- ⚠️ يحذف جداول المنظومة وبياناتها (الأحداث والنسخ والمراجعات والطابور). صدّرها أولاً إن كانت مطلوبة.
-- الترتيب: تُعاد 57..53 أولاً (الحارس يرفض إن بقيت دوال إدخال لمشاريع لاحقة).
-- لا يمسّ أي جدول قائم قبل 52، ولا الإداري ولا الأمين ولا تيليغرام.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'rollback 52 guard: version 20261217120000 is not registered';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'control\_ingest\_%'
               and p.proname not in ('control_ingest_batch', 'control_ingest_doc_versions', 'control_ingest_audit_events')) then
    raise exception 'rollback 52 guard: later control migrations (53+) still applied; roll them back first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217170000') then
    raise exception 'rollback 52 guard: migration 57 (control_integration) still applied; roll it back first';
  end if;
end $$;

drop function public.control_alerts_flush();
drop function public.control_settings_set(boolean, text, jsonb);
drop function public.control_settings_get();
drop function public.control_audit_review(bigint, text, text);
drop function public.control_audit_detail(bigint);
drop function public.control_audit_list(jsonb, integer, integer);
drop function public.control_audit_matches(public.control_audit_events, text, jsonb);
drop function public.control_ingest_batch(text, jsonb);
drop function public.control_ingest_audit_events(jsonb);
drop function public.control_ingest_doc_versions(jsonb);
drop function public.control_enqueue_alert(text, text, text, text, text, jsonb);
drop function public.control_apply_grants();
drop table public.control_rpc_registry;
drop table public.control_alert_outbox;
drop table public.control_audit_reviews;
drop table public.control_audit_events;
drop table public.control_doc_versions;
drop table public.control_settings;
drop function public.control_severity_rank(text);
drop function public.control_assert_owner();
drop function public.control_forbid_mutation();

do $$
declare v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  v_src := replace(v_src, ',' || chr(10) || '      ''/rpc/control_ingest_batch''', '');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/control_' in v_src) > 0 then raise exception 'check: control path still in the worker guard'; end if;
end $$;

delete from supabase_migrations.schema_migrations where version = '20261217120000';

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
