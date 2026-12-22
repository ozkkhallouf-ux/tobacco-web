-- تراجع Migration 66. انشر أولاً نسخة stock-bot السابقة. يرفض الحذف إن كان في الجدول أي مناقلة: صدّرها أولاً ثم احذف بقرار المالك.
begin;
lock table public.stock_bot_transfers in access exclusive mode;
do $$
begin
  if exists (select 1 from public.stock_bot_transfers) then raise exception 'migration 66 rollback: table has transfers'; end if;
end $$;
drop table public.stock_bot_transfers;
commit;
