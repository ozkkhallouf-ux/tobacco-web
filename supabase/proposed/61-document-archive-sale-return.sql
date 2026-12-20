-- Migration 61: نوع «مرتجع مبيعات» (sale_return) في أرشيف المستندات.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- طلب المالك 2026-12-20: كل مرتجع جديد من الإداري PDF على تيليغرام (حسابه الخاص وحده). مرتجع المشتريات مقبول منذ
-- الهجرة 60؛ هذه تضيف مرتجع مبيعات الجملة بنوع مستقل كي لا يُسمّى «فاتورة جملة» في Drive ولا في تيليغرام، ولا يختلط
-- مفتاحه في دفتر المُصدِرات بفاتورة بيع تحمل الرقم نفسه. مرتجع المفرق لا يُرسل أبداً (قرار المالك الدائم 2026-12-12).
--
-- ما يغيّره: قيد CHECK على document_archive_items.doc_type وحده (يضيف قيمة، لا يحذف قيمة). لا بيانات تُمسّ، ولا دالة
-- ولا سياسة ولا صلاحية. الدوال document_archive_* ودفتر المُصدِرات لا تفحص النوع (مثبت بالقراءة 2026-12-19).
-- ترتيب التفعيل: هذه الهجرة ← إعادة نشر document-archive-notify (_shared/document-archive.js يعرف النوع) ← إصدار Windows
-- ← وحده مفتاح saleReturns:true في إعداد عامل أرشيف الإداري. قبلها: document_archive_ingest_report يرفض الدفعة كلها عند
-- أول صف بنوع غير مقبول، فالمفتاح يبقى مطفأً.
--
-- التراجع: 61-document-archive-sale-return-rollback.sql (يرفض إن وُجد سجل مرتجع مبيعات).

begin;

do $$
declare
  def text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
   where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check';
  if def is null then raise exception 'migration 61 guard: document_archive_items_doc_type_check missing'; end if;
  if def not like '%purchase_invoice%' or def not like '%purchase_return%' or def not like '%payment_voucher%' then
    raise exception 'migration 61 guard: unexpected doc_type check (migration 60 first): %', def;
  end if;
end $$;

alter table public.document_archive_items drop constraint document_archive_items_doc_type_check;
alter table public.document_archive_items add constraint document_archive_items_doc_type_check
  check (doc_type in ('wholesale_invoice', 'receipt', 'payment_voucher', 'purchase_invoice', 'purchase_return', 'sale_return'));

-- فحص ذاتي قبل الالتزام.
do $$
begin
  if (select pg_get_constraintdef(c.oid) from pg_constraint c
       where c.conrelid = 'public.document_archive_items'::regclass and c.conname = 'document_archive_items_doc_type_check')
     not like '%purchase_return%sale_return%' then
    raise exception 'migration 61 self-check failed';
  end if;
end $$;

commit;
