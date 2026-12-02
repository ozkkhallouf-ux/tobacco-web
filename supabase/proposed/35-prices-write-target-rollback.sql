-- تراجع Migration 35: يحذف دالة القراءة ودالتي القفل ويزيل تسجيل الإصدار. بعده يعود كاتب الأمين إلى السلوك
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

-- قفل أمين قائم من دورة جارية: لا تراجع في منتصف كتابة. (قفل الإداري لا يُمسّ.)
do $$ begin
  if exists (select 1 from public.accounting_write_leases where domain = 'prices_write' and holder = 'ameen' and expires_at > now()) then
    raise exception 'refusing rollback: an Ameen price write cycle holds the lease; retry after it finishes';
  end if;
end $$;
-- قفل أمين منتهٍ متروك: يُغلق كي لا يحجب التبديل لاحقاً بعد زوال الدوال.
update public.accounting_write_lease_grants g set ended_at = now(), end_reason = 'broken'
 where g.ended_at is null and g.holder = 'ameen' and g.domain = 'prices_write';
delete from public.accounting_write_leases where domain = 'prices_write' and holder = 'ameen';

drop function public.accounting_prices_ameen_lease_release(text);
drop function public.accounting_prices_ameen_lease_acquire(text, integer);
drop function public.accounting_prices_write_target();
delete from supabase_migrations.schema_migrations where version = '20261202130000';
do $$ begin perform set_config('ozk.migration35_rollback_ran', 'yes', false); end $$;

commit;

-- الدالة جديدة (أو حُذفت): أعد تحميل مخطط PostgREST كي تظهر في REST فوراً، لا ننتظر مراقب DDL.
notify pgrst, 'reload schema';
