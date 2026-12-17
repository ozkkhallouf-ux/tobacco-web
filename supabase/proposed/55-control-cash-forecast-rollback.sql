-- Rollback 55: إزالة التنبؤ بالسيولة (المشروع 4) وحده.
-- ⚠️ يحذف بنود المالك (موردون/مصاريف/التزامات/مشتريات مخططة) وحدود الأمان ولقطات التوقع وسجل أرصدة
-- الصناديق اليومي وتنبيهات السيولة المعلّقة. صدّرها أولاً إن كانت مطلوبة. الترتيب: أعد 56 أولاً إن كانت مطبّقة.
-- لا يمسّ الصناديق في الإداري ولا أي رصيد ولا الأمين ولا 52/53/54.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217150000') then
    raise exception 'rollback 55 guard: version 20261217150000 is not registered';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217160000') then
    raise exception 'rollback 55 guard: roll back 56 first';
  end if;
end $$;

delete from public.control_rpc_registry where proname in (
  'control_cash_data', 'control_cash_item_add', 'control_cash_item_cancel', 'control_cash_settings_set', 'control_cash_snapshot_save');
delete from public.control_alert_outbox where domain = 'cash' and status = 'pending';

drop function public.control_cash_snapshot_save(date, jsonb);
drop function public.control_cash_settings_set(text, numeric);
drop function public.control_cash_item_cancel(bigint, text);
drop function public.control_cash_item_add(jsonb);
drop function public.control_cash_data();
drop function public.control_ingest_cash_alerts(jsonb);
drop function public.control_ingest_cash_snapshot(jsonb);
drop function public.control_ingest_cash_pull(jsonb);
drop function public.control_ingest_cash_boxes(jsonb);
drop function public.control_cash_inputs(integer);
drop function public.control_cash_points_insert(date, jsonb, text);
drop table public.control_cash_forecast_points;
drop table public.control_cash_settings;
drop table public.control_cash_items;
drop table public.control_cash_box_history;
drop table public.control_cash_boxes;
drop function public.control_cash_item_guard();
drop function public.control_damascus_day(timestamptz);

delete from supabase_migrations.schema_migrations where version = '20261217150000';

commit;

notify pgrst, 'reload schema';
