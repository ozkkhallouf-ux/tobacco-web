-- تراجع Migration 61: يعيد قيد doc_type إلى ما بعد الهجرة 60 (بلا sale_return). يرفض إن وُجد سجل مرتجع مبيعات، فلا
-- يُحذف شيء من الأرشيف أبداً. أطفئ saleReturns في إعداد عامل أرشيف الإداري قبل التراجع.
begin;

do $$
begin
  if exists (select 1 from public.document_archive_items where doc_type = 'sale_return') then
    raise exception 'rollback 61 refused: sale_return rows exist';
  end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher', 'purchase_invoice', 'purchase_return'));

commit;
