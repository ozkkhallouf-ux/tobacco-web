-- Migration 67: استلام البضائع من الشركات في سجل بوت المستودعات «OZK STOCK».
-- الحالة: مقترحة، غير مطبَّقة. تُطبَّق بموافقة المالك، وقبل نشر نسخة stock-bot التي تكتب الاستلام.
--
-- النوع الجديد على الجدول stock_bot_transfers نفسه (الهجرة 66): الحالات والأزرار وrev والأرقام المتسلسلة واحدة للحركتين.
-- الصفوف القائمة تصير kind = 'transfer' بلا أي تغيير آخر. نسخة الدالة السابقة تعمل بعد الهجرة كما هي. لا صلاحية جديدة.
-- ورقة متابعة: لا يغيّر أي مخزون ولا قيد محاسبي. التراجع: 67-stock-bot-receipts-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.stock_bot_transfers') is null then raise exception 'migration 67 guard: migration 66 missing'; end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'stock_bot_transfers' and column_name = 'kind') then
    raise exception 'migration 67 guard: already applied';
  end if;
end $$;

alter table public.stock_bot_transfers
  add column kind text not null default 'transfer',
  add column supplier text check (char_length(supplier) between 1 and 80),
  alter column from_key drop not null,
  add constraint stock_bot_transfers_kind_check check (
    (kind = 'transfer' and from_key is not null and supplier is null)
    or (kind = 'receipt' and from_key is null and supplier is not null)
  );

commit;
