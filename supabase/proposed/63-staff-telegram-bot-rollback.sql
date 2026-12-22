-- تراجع Migration 63 (بوت الموظفين). يحذف جداول staff_bot_* ودوالها وحدها؛ لا يمسّ بوت الإدارة ولا أي بيانات محاسبية.
-- يرفض والبوت مفعّل، ويرفض إن وُجد سجل إرسال كي لا يضيع السجل: احفظ نسخة ثم نفّذ `set ozk.staff_bot_drop_log = 'yes';` في الجلسة نفسها.
begin;

do $$
begin
  if (select enabled from public.staff_bot_settings where id = 1) then raise exception 'rollback 63 refused: disable the staff bot first'; end if;
  if exists (select 1 from public.staff_bot_deliveries) and coalesce(current_setting('ozk.staff_bot_drop_log', true), '') <> 'yes' then
    raise exception 'rollback 63 refused: delivery log exists';
  end if;
end $$;

drop function public.staff_bot_status();
drop function public.staff_bot_retry(uuid);
drop function public.staff_bot_set(boolean, boolean, boolean, boolean, boolean);
drop function public.staff_bot_sync(jsonb);
drop function public.staff_bot_void_finish(uuid, uuid, text, text);
drop function public.staff_bot_void_begin(text, text);
drop function public.staff_bot_finish(uuid, uuid, text, bigint, text);
drop function public.staff_bot_claim(jsonb, int);
drop function public.staff_bot_effective_settings();
drop function public.staff_bot_log(text, uuid, text);
drop table public.staff_bot_events, public.staff_bot_worker, public.staff_bot_deliveries, public.staff_bot_settings;

commit;
