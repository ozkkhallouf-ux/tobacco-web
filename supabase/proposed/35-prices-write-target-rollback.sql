-- تراجع Migration 35: يحذف دالة القراءة ودالتي القفل ويزيل تسجيل الإصدار. بعده يعود كاتب الأمين إلى السلوك
-- القديم (الدالة غائبة ⇒ يكتب كما كان). يرفض العمل إن نُفّذ ملف التطبيق في الجلسة نفسها.
-- ويرفض إن لم يكن الأمين هدف prices_write، أو وُجد أي سطر قفل للأسعار، أو مُنح قفل أمين خلال آخر 10 دقائق.
-- قبل التشغيل: عطّل مهمة «TOBACCO Approved Prices Pull» مؤقتاً وانتظر 10 دقائق، وبعد نجاح التراجع أعد تفعيلها.

begin;

do $$ begin
  if current_setting('ozk.migration35_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261202130000') then
    raise exception 'migration 35 is not applied';
  end if;
end $$;

-- لا تراجع إلا والأمين هو هدف كتابة الأسعار: بعد التراجع يعود كاتب الأمين إلى السلوك القديم (يكتب بلا
-- سؤال)، فلو كان الهدف غير الأمين لكتب الاثنان معاً. صف الوضع يُقفل حتى نهاية المعاملة فلا يمرّ تبديل
-- متزامن بين هذا الفحص والحذف.
do $$
declare v text;
begin
  select m.primary_provider into v from public.accounting_provider_modes m where m.domain = 'prices_write' for share;
  if v is distinct from 'ameen' then
    raise exception 'refusing rollback: prices_write target is % (must be ameen)', coalesce(v, 'missing');
  end if;
end $$;

-- أي قفل prices_write قائم (ساري أو منتهٍ): لا تراجع. القفل المنتهي لا يُحذف هنا بلا دليل؛ يُكسر أولاً
-- بقرار المالك وبدليل مكتوب عبر accounting_provider_break_write_lease بعد التأكد أن الدورة متوقفة فعلاً.
do $$ begin
  if exists (select 1 from public.accounting_write_leases where domain = 'prices_write') then
    raise exception 'refusing rollback: a prices_write lease row exists; if it is expired, break it with evidence (accounting_provider_break_write_lease) first';
  end if;
end $$;

-- دليل إيقاف الدورات: لا منح قفل أمين خلال آخر 10 دقائق، أي أن مهمة الأسعار متوقفة مؤقتاً فعلاً.
do $$ begin
  if exists (select 1 from public.accounting_write_lease_grants g
              where g.domain = 'prices_write' and g.holder = 'ameen' and g.granted_at > now() - interval '10 minutes') then
    raise exception 'refusing rollback: an Ameen price cycle was granted the lease in the last 10 minutes; pause the price task and retry after 10 quiet minutes';
  end if;
end $$;

drop function public.accounting_prices_ameen_lease_release(text);
drop function public.accounting_prices_ameen_lease_acquire(text, integer);
drop function public.accounting_prices_write_target();
delete from supabase_migrations.schema_migrations where version = '20261202130000';
do $$ begin perform set_config('ozk.migration35_rollback_ran', 'yes', false); end $$;

commit;

-- الدالة جديدة (أو حُذفت): أعد تحميل مخطط PostgREST كي تظهر في REST فوراً، لا ننتظر مراقب DDL.
notify pgrst, 'reload schema';
