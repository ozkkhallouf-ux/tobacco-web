-- Migration 42: نوعا «سند دفع» (payment_voucher) و«فاتورة مفرق» (retail_invoice) في أرشيف المستندات.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- طلب المالك 2026-12-12: سندات القبض والدفع من الإداري PDF على تيليغرام. عامل أرشيف الإداري
-- (accounting-provider/workers/edari-archive.js) يرسل سند القبض بالنوع القائم receipt، وسند الدفع بنوع جديد
-- payment_voucher كي لا يُسمّى سند الدفع «سند قبض» في Drive ولا في تيليغرام ولا في الموقع.
-- خطة المالك 2026-12-12 16:50Z: فواتير المفرق مشمولة أيضاً، بنوع retail_invoice ومجلد مستقل عن الجملة.
--
-- ما يغيّره: قيد CHECK على document_archive_items.doc_type وحده (يضيف قيمتين، لا يحذف قيمة). لا بيانات تُمسّ،
-- ولا دالة ولا سياسة ولا صلاحية. الدوال document_archive_* لا تفحص النوع (مثبت بالقراءة 2026-12-12).
-- قبل التطبيق: لا شيء يكتب هذا النوع (العامل غير مفعّل)، وبعده تحتاج دالة Edge document-archive-notify إعادة نشر
-- (_shared/document-archive.js يعرف النوع الجديد) قبل أول سند دفع أو فاتورة مفرق.
--
-- التراجع: 42-document-archive-edari-types-rollback.sql (يرفض إن وُجد سجل بأحد النوعين الجديدين).

begin;

do $$
declare
  def text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
   where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check';
  if def is null then raise exception 'migration 42 guard: document_archive_items_doc_type_check missing'; end if;
  if def not like '%wholesale_invoice%' or def not like '%receipt%' then raise exception 'migration 42 guard: unexpected doc_type check: %', def; end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher', 'retail_invoice'));

-- فحص ذاتي قبل الالتزام.
do $$
begin
  if (select pg_get_constraintdef(c.oid) from pg_constraint c
       where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check')
     not like '%payment_voucher%'
     or (select pg_get_constraintdef(c.oid) from pg_constraint c
          where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check')
     not like '%retail_invoice%' then
    raise exception 'migration 42 self-check failed';
  end if;
end $$;

commit;
