-- تراجع Migration 35: يحذف دالة القراءة ويزيل تسجيل الإصدار. بعده يعود كاتب الأمين إلى السلوك
-- القديم (الدالة غائبة ⇒ يكتب كما كان). يرفض العمل إن نُفّذ ملف التطبيق في الجلسة نفسها.

begin;

do $$ begin
  if current_setting('ozk.migration35_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261202130000') then
    raise exception 'migration 35 is not applied';
  end if;
end $$;

drop function public.accounting_prices_write_target();
delete from supabase_migrations.schema_migrations where version = '20261202130000';
do $$ begin perform set_config('ozk.migration35_rollback_ran', 'yes', false); end $$;

commit;

-- الدالة جديدة (أو حُذفت): أعد تحميل مخطط PostgREST كي تظهر في REST فوراً، لا ننتظر مراقب DDL.
notify pgrst, 'reload schema';
