-- تراجع Migration 67. انشر أولاً نسخة stock-bot السابقة. يرفض إن كان في الجدول أي استلام: صدّرها أولاً ثم احذف بقرار المالك.
begin;
lock table public.stock_bot_transfers in access exclusive mode;
do $$
begin
  if exists (select 1 from public.stock_bot_transfers where kind = 'receipt') then raise exception 'migration 67 rollback: table has receipts'; end if;
end $$;
alter table public.stock_bot_transfers
  drop constraint stock_bot_transfers_kind_check,
  drop column kind,
  drop column supplier,
  alter column from_key set not null;
commit;
