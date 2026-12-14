-- تراجع Migration 45: يسحب SELECT على accounting_provider_status من service_role ويحذف سطر الإصدار.
-- ملف لصق ذرّي: يُلصق وحده. يرفض إن كانت الهجرة غير مطبّقة. بعده تعود الدالتان إلى وقت التقرير وحده.

begin;

do $$
begin
  if current_setting('ozk.migration45_apply_ran', true) = 'yes' then
    raise exception 'migration 45 rollback: the apply file ran in this same session; run the rollback alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213100000') then
    raise exception 'migration 45 rollback: migration 45 is not applied';
  end if;
end $$;

revoke select on table public.accounting_provider_status from service_role;

select set_config('ozk.migration45_rollback_ran', 'yes', false);

delete from supabase_migrations.schema_migrations where version = '20261213100000';

commit;
