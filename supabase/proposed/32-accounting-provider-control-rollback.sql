-- تراجع Migration 32 — يحذف جداول ودوال التحكم بالمزوّد فقط، بعد حفظ نسخة من كل سجلاتها.
-- لا يمسّ أي جدول قائم. معاملة واحدة: أي شرط لا يتحقق ⇒ لا يُحذف شيء.
--
-- يرفض التراجع ما لم يتحقق كل ما يلي:
--   1. كل المجالات الـ13 على الأمين أو مطفأة، وبلا ظل (لا شيء يعمل على الإداري).
--   2. لا عامل مسجّل في accounting_provider_workers (المستهلكون أُوقفوا: أي عامل مسجّل
--      يُزال بهجرة صريحة قبل التراجع، فلا يبقى حساب يستدعي الدوال أثناء الحذف).
--   3. لا قفل كتابة قائم، ولا دفعة كتابة جارية أو غير محسومة.
--   4. لا مطالبة إصدار غير مؤكدة (جارية أو غير محسومة).
--   5. لا طلب تبديل معلّق.
--   6. لا نشاط على هذه الجداول منذ 15 دقيقة على الأقل (دليل توقف فعلي، لا افتراض).
--   7. لا مجال أُطفئ من الإداري دون عودة محاسبية للأمين (off_from_provider = edari).
--   8. ملف التطبيق لم يُنفَّذ في جلسة SQL Editor نفسها: لصق الملفين معاً يفشل هنا دون أي أثر.
--
-- التزامن: قبل أي فحص تُقفل الجداول الثلاثة عشر قفلاً حصرياً (access exclusive) حتى نهاية
-- المعاملة، فلا تستطيع أي دالة قراءة أو كتابة بين الفحص والأرشفة والحذف. عملية جارية تمسك
-- قفلاً ⇒ ينتظرها التراجع حتى lock_timeout ثم يفشل كاملاً بلا أثر، ويُعاد لاحقاً.
-- ثم تُحفظ كل الجداول كما هي (JSON) في accounting_provider_archive.snapshots، وهو مخطط
-- خاص لا يصل إليه anon ولا authenticated ولا service_role، ويبقى بعد التراجع للتدقيق.

begin;

set local lock_timeout = '10s';

do $$ begin
  -- فصل التراجع عن التطبيق: ملف التطبيق يضع هذه العلامة في الجلسة.
  if current_setting('ozk.migration32_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone in a new SQL Editor run';
  end if;
  if to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 32 is not applied';
  end if;
  lock table public.accounting_provider_edari_access, public.accounting_provider_workers, public.accounting_provider_modes,
    public.accounting_provider_modes_audit, public.accounting_provider_status, public.accounting_provider_switch_requests,
    public.accounting_shadow_compare_runs, public.accounting_rollback_checks, public.accounting_write_leases,
    public.accounting_write_batches, public.accounting_write_lease_breaks, public.accounting_emitter_ledger,
    public.accounting_emitter_reconciliations, public.accounting_write_lease_grants,
    public.accounting_reprint_requests in access exclusive mode;
end $$;

do $$ begin
  if exists (select 1 from public.accounting_provider_modes where primary_provider not in ('ameen', 'off') or shadow_provider is not null) then
    raise exception 'refusing rollback: some domain is on edari or has a shadow';
  end if;
  if exists (select 1 from public.accounting_provider_modes where off_from_provider = 'edari') then
    raise exception 'refusing rollback: a domain was stopped from edari without an accounting return to ameen';
  end if;
  if exists (select 1 from public.accounting_provider_workers) then
    raise exception 'refusing rollback: workers still registered (stop and remove consumers first)';
  end if;
  if exists (select 1 from public.accounting_write_leases) then
    raise exception 'refusing rollback: a write lease is held';
  end if;
  if exists (select 1 from public.accounting_write_batches where status in ('started', 'in_doubt', 'mismatch')) then
    raise exception 'refusing rollback: unresolved write batch';
  end if;
  if exists (select 1 from public.accounting_emitter_ledger where confirmed_at is null) then
    raise exception 'refusing rollback: unconfirmed emitter claims';
  end if;
  if exists (select 1 from public.accounting_provider_switch_requests where status = 'pending') then
    raise exception 'refusing rollback: pending switch request';
  end if;
  if (select max(t) from (
        select max(updated_at) t from public.accounting_provider_status
        union all select max(greatest(claimed_at, effect_started_at, confirmed_at)) from public.accounting_emitter_ledger
        union all select max(greatest(granted_at, ended_at)) from public.accounting_write_lease_grants
        union all select max(authorized_at) from public.accounting_reprint_requests
        union all select max(greatest(started_at, finished_at, reconciled_at)) from public.accounting_write_batches
        union all select max(run_at) from public.accounting_shadow_compare_runs
        union all select max(checked_at) from public.accounting_rollback_checks
        union all select max(greatest(requested_at, decided_at)) from public.accounting_provider_switch_requests
        union all select max(updated_at) from public.accounting_provider_modes where updated_by_email <> ''
        union all select max(changed_at) from public.accounting_provider_modes_audit
        union all select max(broken_at) from public.accounting_write_lease_breaks
        union all select max(decided_at) from public.accounting_emitter_reconciliations
      ) a) > now() - interval '15 minutes' then
    raise exception 'refusing rollback: activity within the last 15 minutes (consumers not stopped)';
  end if;
end $$;

-- حفظ السجلات قبل الحذف.
create schema if not exists accounting_provider_archive;
revoke all on schema accounting_provider_archive from public, anon, authenticated, service_role;
create table if not exists accounting_provider_archive.snapshots (
  id bigint generated always as identity primary key,
  archived_at timestamptz not null default now(),
  table_name text not null,
  row_count integer not null,
  rows jsonb not null
);
revoke all on table accounting_provider_archive.snapshots from public, anon, authenticated, service_role;

do $$
declare t text; v_rows jsonb; v_n integer;
begin
  foreach t in array array['accounting_provider_edari_access', 'accounting_provider_workers', 'accounting_provider_modes',
    'accounting_provider_modes_audit', 'accounting_provider_status', 'accounting_provider_switch_requests',
    'accounting_shadow_compare_runs', 'accounting_rollback_checks', 'accounting_write_leases', 'accounting_write_batches',
    'accounting_write_lease_breaks', 'accounting_emitter_ledger', 'accounting_emitter_reconciliations',
    'accounting_write_lease_grants', 'accounting_reprint_requests'] loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb), count(*) from public.%I x', t) into v_rows, v_n;
    insert into accounting_provider_archive.snapshots (table_name, row_count, rows) values (t, v_n, v_rows);
  end loop;
end $$;

drop function if exists public.accounting_reprint_authorize(text, text, text, text, date, timestamptz, boolean);
drop function if exists public.accounting_emitter_reconcile(text, text, text, text, text, text);
drop function if exists public.accounting_emitter_finish(text, text, text, text, text, boolean);
drop function if exists public.accounting_emitter_begin_effect(text, text, text, text, text);
drop function if exists public.accounting_emitter_claim(text, text, text, text, text, date, timestamptz, boolean, text, text, integer);
drop function if exists public.accounting_write_batch_reconcile(bigint, text, text);
drop function if exists public.accounting_write_batch_finish(bigint, text, text);
drop function if exists public.accounting_write_batch_begin(text, text, bigint, text, integer);
drop function if exists public.accounting_provider_break_write_lease(text, text, text);
drop function if exists public.accounting_provider_release_write_lease(text, text, bigint);
drop function if exists public.accounting_provider_acquire_write_lease(text, text, text, integer);
drop function if exists public.accounting_provider_record_rollback_check(text, integer, integer, timestamptz, timestamptz, jsonb);
drop function if exists public.accounting_shadow_record_run(text, integer, jsonb, jsonb);
drop function if exists public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer);
drop function if exists public.accounting_provider_resolve_switch(bigint);
drop function if exists public.accounting_provider_emergency_off(text, text);
drop function if exists public.accounting_provider_cancel_switch(bigint);
drop function if exists public.accounting_provider_request_switch(text, text, text, timestamptz, text);
drop table if exists public.accounting_reprint_requests;
drop table if exists public.accounting_emitter_reconciliations;
drop table if exists public.accounting_emitter_ledger;
drop table if exists public.accounting_write_lease_breaks;
drop table if exists public.accounting_write_batches;
drop table if exists public.accounting_write_leases;
drop table if exists public.accounting_write_lease_grants;
drop sequence if exists public.accounting_write_fence_seq;
drop table if exists public.accounting_rollback_checks;
drop table if exists public.accounting_shadow_compare_runs;
drop table if exists public.accounting_provider_switch_requests;
drop table if exists public.accounting_provider_status;
drop table if exists public.accounting_provider_modes_audit;
drop table if exists public.accounting_provider_modes;
drop function if exists public.accounting_provider_modes_validate();
drop function if exists public.accounting_provider_assert_worker();
drop function if exists public.accounting_provider_assert_owner();
drop table if exists public.accounting_provider_workers;
drop table if exists public.accounting_provider_edari_access;
delete from supabase_migrations.schema_migrations where version = '20261201180000';

-- علامة الجلسة: ملف التطبيق يرفض العمل في جلسة SQL Editor نفسها.
select set_config('ozk.migration32_rollback_ran', 'yes', false);

commit;
