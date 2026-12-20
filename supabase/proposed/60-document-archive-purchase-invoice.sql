-- Migration 60: نوعا «فاتورة مشتريات» (purchase_invoice) و«مرتجع مشتريات» (purchase_return) في أرشيف المستندات.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- طلب المالك 2026-12-19: فواتير المشتريات من الإداري PDF على تيليغرام (حسابه الخاص وحده)، بنوع مستقل كي لا تُسمّى
-- «فاتورة جملة» في Drive ولا في تيليغرام، ولا يختلط مفتاحها في دفتر المُصدِرات بمستند بيع يحمل الرقم نفسه.
--
-- ما يغيّره: قيد CHECK على document_archive_items.doc_type وحده (يضيف قيمتين، لا يحذف قيمة). لا بيانات تُمسّ، ولا دالة
-- ولا سياسة ولا صلاحية. الدوال document_archive_* ودفتر المُصدِرات لا تفحص النوع (مثبت بالقراءة 2026-12-19).
-- ترتيب التفعيل: هذه الهجرة ← إعادة نشر document-archive-notify (_shared/document-archive.js يعرف النوع) ← ثم وحده
-- مفتاح purchases:true في إعداد عامل أرشيف الإداري. قبلها: document_archive_ingest_report يرفض الدفعة كلها عند أول
-- صف بنوع غير مقبول، فالمفتاح يبقى مطفأً.
--
-- التراجع: 60-document-archive-purchase-invoice-rollback.sql (يرفض إن وُجد سجل بأي من النوعين الجديدين).

begin;

do $$
declare
  def text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
   where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check';
  if def is null then raise exception 'migration 60 guard: document_archive_items_doc_type_check missing'; end if;
  if def not like '%wholesale_invoice%' or def not like '%receipt%' or def not like '%payment_voucher%' then
    raise exception 'migration 60 guard: unexpected doc_type check (migration 42 first): %', def;
  end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher', 'purchase_invoice', 'purchase_return'));

-- فحص ذاتي قبل الالتزام.
do $$
begin
  if (select pg_get_constraintdef(c.oid) from pg_constraint c
       where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check')
     not like '%purchase_invoice%purchase_return%' then
    raise exception 'migration 60 self-check failed';
  end if;
end $$;

commit;
