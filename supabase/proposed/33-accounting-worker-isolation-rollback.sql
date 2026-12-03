-- تراجع Migration 33 — يزيل فحص ما قبل الطلب ودالته فقط. لا يمسّ أي صلاحية أو جدول.
-- يرفض العمل إن نُفّذ ملف التطبيق في جلسة SQL Editor نفسها، أو إن كان عامل مسجّلاً (إزالة العزل
-- مع عامل نشط تعيد إليه صلاحيات authenticated الموروثة كلها).

begin;

do $$ begin
  if current_setting('ozk.migration33_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'migration 33 is not applied';
  end if;
  if to_regclass('public.accounting_provider_workers') is not null
     and exists (select 1 from public.accounting_provider_workers) then
    raise exception 'refusing rollback: workers still registered (remove them first)';
  end if;
end $$;

alter role authenticator reset pgrst.db_pre_request;
drop function public.accounting_worker_request_guard();
delete from supabase_migrations.schema_migrations where version = '20261201190000';
select set_config('ozk.migration33_rollback_ran', 'yes', false);

commit;

notify pgrst, 'reload config';
