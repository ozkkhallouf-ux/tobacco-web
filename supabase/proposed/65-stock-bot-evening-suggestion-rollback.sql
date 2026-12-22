-- تراجع Migration 65: يوقف الاقتراح المسائي ويحذف مهمته ودالته ورمزه وحدها.
begin;
select cron.unschedule('stock-bot-negative-stock');
drop function public.dispatch_stock_bot_negative_stock();
delete from public.app_secrets where name = 'stock_bot_cron_token';
commit;
