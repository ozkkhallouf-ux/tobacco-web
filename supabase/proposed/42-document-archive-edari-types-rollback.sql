-- تراجع Migration 42: يعيد قيد doc_type إلى (wholesale_invoice, receipt). يرفض إن وُجد سجل سند دفع أو فاتورة مفرق،
-- فلا يُحذف شيء من الأرشيف أبداً.
begin;

do $$
begin
  if exists (select 1 from public.document_archive_items where doc_type in ('payment_voucher', 'retail_invoice')) then
    raise exception 'rollback 42 refused: payment_voucher/retail_invoice rows exist';
  end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt'));

commit;
