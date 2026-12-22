-- Migration 65: جدولة اقتراح المناقلات المسائي لبوت المستودعات «OZK STOCK».
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك، بعد نشر الدالة stock-bot وأسرارها.
--
-- كل يوم 15:00 UTC (18:00 دمشق) تستدعي pg_cron الدالة stock-bot/negative-stock، فترسل إلى مجموعة المستودعات اقتراح مناقلة لكل
-- مادة رصيدها سالب. جديد كله: رمز واحد في app_secrets يولَّد هنا ولا يُعرض، ودالة استدعاء، ومهمة cron. لا يُقرأ ولا يُعدَّل أي صف
-- محاسبي أو مخزني. تغيير الساعة: cron.schedule بالاسم نفسه. التراجع: 65-stock-bot-evening-suggestion-rollback.sql.

begin;

do $$
begin
  if to_regprocedure('public.dispatch_stock_bot_negative_stock()') is not null then raise exception 'migration 65 guard: already applied'; end if;
  if to_regclass('public.app_secrets') is null then raise exception 'migration 65 guard: public.app_secrets missing'; end if;
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then raise exception 'migration 65 guard: pg_cron missing'; end if;
  if exists (select 1 from public.app_secrets where name = 'stock_bot_cron_token') then raise exception 'migration 65 guard: token already exists'; end if;
end $$;

insert into public.app_secrets (name, value)
values ('stock_bot_cron_token', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));

create function public.dispatch_stock_bot_negative_stock()
returns void
language plpgsql
security definer
set search_path = public, net
as $$
declare
  cron_token text;
begin
  select value into cron_token from public.app_secrets where name = 'stock_bot_cron_token';
  if coalesce(cron_token, '') = '' then return; end if;
  perform net.http_post(
    url := 'https://dyxbirfpxeocqffnfdeb.supabase.co/functions/v1/stock-bot/negative-stock',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-OZK-Stock-Token', cron_token),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
end;
$$;
revoke all on function public.dispatch_stock_bot_negative_stock() from public, anon, authenticated;

select cron.schedule('stock-bot-negative-stock', '0 15 * * *', 'select public.dispatch_stock_bot_negative_stock();');

commit;
