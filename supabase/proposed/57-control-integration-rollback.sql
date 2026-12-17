-- Rollback 57: إزالة دوال التكامل (قراءة فقط) وحدها.
-- لا يحذف أي بيانات: 57 لا تنشئ جداول. لا يمسّ 52–56 ولا الطابور ولا الإداري ولا الأمين.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217170000') then
    raise exception 'rollback 57 guard: version 20261217170000 is not registered';
  end if;
end $$;

delete from public.control_rpc_registry where proname in ('control_alerts_feed', 'control_doc_links');

drop function public.control_doc_links(text);
drop function public.control_alerts_feed(text, integer);

delete from supabase_migrations.schema_migrations where version = '20261217170000';

commit;

notify pgrst, 'reload schema';
