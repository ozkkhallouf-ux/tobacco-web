-- تراجع Migration 60: يعيد قيد doc_type إلى (wholesale_invoice, receipt, payment_voucher). يرفض إن وُجد سجل فاتورة
-- مشتريات أو مرتجع مشتريات، فلا يُحذف شيء من الأرشيف أبداً. أطفئ purchases في إعداد عامل أرشيف الإداري قبل التراجع.
begin;

do $$
begin
  if exists (select 1 from public.document_archive_items where doc_type in ('purchase_invoice', 'purchase_return')) then
    raise exception 'rollback 60 refused: purchase_invoice/purchase_return rows exist';
  end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher'));

commit;
