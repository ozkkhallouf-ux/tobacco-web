-- Migration 42: نوع «سند دفع» (payment_voucher) في أرشيف المستندات.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- طلب المالك 2026-12-12: سندات القبض والدفع من الإداري PDF على تيليغرام. عامل أرشيف الإداري
-- (accounting-provider/workers/edari-archive.js) يرسل سند القبض بالنوع القائم receipt، وسند الدفع بنوع جديد
-- payment_voucher كي لا يُسمّى سند الدفع «سند قبض» في Drive ولا في تيليغرام ولا في الموقع.
-- قرار المالك الدائم 2026-12-12 17:31Z: فواتير المفرق لا تُرسل أبداً، فلا نوع لها هنا.
--
-- ما يغيّره: قيد CHECK على document_archive_items.doc_type وحده (يضيف قيمة، لا يحذف قيمة). لا بيانات تُمسّ،
-- ولا دالة ولا سياسة ولا صلاحية. الدوال document_archive_* لا تفحص النوع (مثبت بالقراءة 2026-12-12).
-- قبل التطبيق: لا شيء يكتب هذا النوع (العامل غير مفعّل)، وبعده تحتاج دالة Edge document-archive-notify إعادة نشر
-- (_shared/document-archive.js يعرف النوع الجديد) قبل أول سند دفع.
--
-- التراجع: 42-document-archive-payment-voucher-rollback.sql (يرفض إن وُجد سجل بالنوع الجديد).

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
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher'));

-- فحص ذاتي قبل الالتزام.
do $$
begin
  if (select pg_get_constraintdef(c.oid) from pg_constraint c
       where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check')
     not like '%payment_voucher%' then
    raise exception 'migration 42 self-check failed';
  end if;
end $$;

commit;
