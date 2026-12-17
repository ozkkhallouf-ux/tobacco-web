-- Rollback 54: إزالة تعهدات السداد والتحصيل (المشروع 3) وحده.
-- ⚠️ يحذف التعهدات وأقساطها وسجل الاتصالات ونسخة سندات القبض ولقطة الحسابات وتنبيهات التعهدات المعلّقة.
-- صدّرها أولاً إن كانت مطلوبة. الترتيب: أعد 55/56 أولاً إن كانتا مطبّقتين (تقرآن control_parties/control_receipts).
-- لا يمسّ أي رصيد ولا حداً ائتمانياً ولا الإداري ولا الأمين.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217140000') then
    raise exception 'rollback 54 guard: version 20261217140000 is not registered';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version in ('20261217150000', '20261217160000')) then
    raise exception 'rollback 54 guard: roll back 55/56 first (they read control_parties / control_receipts)';
  end if;
end $$;

delete from public.control_rpc_registry where proname in (
  'control_promise_create', 'control_promise_reschedule', 'control_promise_cancel', 'control_promise_note',
  'control_promises_data', 'control_parties_list');
delete from public.control_alert_outbox where domain = 'promises' and status = 'pending';

drop function public.control_parties_list(text, integer);
drop function public.control_promises_data();
drop function public.control_promise_note(bigint, text, text);
drop function public.control_promise_cancel(bigint, text);
drop function public.control_promise_reschedule(bigint, date, numeric, text);
drop function public.control_promise_create(jsonb);
drop function public.control_ingest_promise_alerts(jsonb);
drop function public.control_ingest_promises_pull(jsonb);
drop function public.control_ingest_receipts_scope(jsonb);
drop function public.control_ingest_receipts(jsonb);
drop function public.control_ingest_parties(jsonb);
drop table public.control_promise_events;
drop table public.control_promise_installments;
drop table public.control_promises;
drop table public.control_receipts;
drop table public.control_parties;
drop function public.control_installment_guard();
drop function public.control_no_delete();

delete from supabase_migrations.schema_migrations where version = '20261217140000';

commit;

notify pgrst, 'reload schema';
