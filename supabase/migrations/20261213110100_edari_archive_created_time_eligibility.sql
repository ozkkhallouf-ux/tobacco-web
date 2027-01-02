-- Migration 43: أهلية أرشيف/تيليغرام الإداري بوقت الإنشاء لا بالتاريخ المحاسبي.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- قرار المالك 2026-12-12 (17:17Z و17:42Z): المستند الجديد أو المعدّل يُرسل حتى لو كان تاريخه المحاسبي
-- سابقاً لتاريخ التفعيل، دون إعادة إرسال الأرشيف القديم. الدالة accounting_emitter_claim (الهجرة 32) ترفض
-- اليوم كل مستند إداري تاريخه قبل يوم التحويل (suppress_historical_date) حتى لو أُنشئ بعده.
--
-- ما يغيّره: شرط واحد داخل accounting_emitter_claim، للمُصدِرين archive وtelegram وحدهما. تبقى كل الحمايات
-- الأخرى كما هي: المنقول من الأمين لا يُصدر، وقت إنشاء مجهول يُرفض، المُنشأ قبل لحظة التحويل يُرفض
-- (suppress_before_cutover)، ولا إصدار مرتين ولا من المزوّدين. الطباعة (print_auto/print_manual/reprint)
-- تبقى على شرط التاريخ القديم حرفياً. لا جدول ولا بيانات ولا صلاحية تتغيّر (CREATE OR REPLACE يحفظ المالك
-- والصلاحيات وإعدادات الدالة).
--
-- التراجع: 43-edari-archive-created-time-eligibility-rollback.sql.

begin;

do $$
declare
  fn constant regprocedure := 'public.accounting_emitter_claim(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)'::regprocedure;
  old_txt constant text := $q$    if p_doc_date < (v_cutover at time zone 'Asia/Damascus')::date then$q$;
  new_txt constant text := $q$    if p_emitter not in ('archive', 'telegram') and p_doc_date < (v_cutover at time zone 'Asia/Damascus')::date then$q$;
  d text := pg_get_functiondef(fn);
begin
  if position(new_txt in d) > 0 then raise exception 'migration 43 guard: already applied'; end if;
  if (length(d) - length(replace(d, old_txt, ''))) / length(old_txt) <> 1 then
    raise exception 'migration 43 guard: historical-date condition not found exactly once';
  end if;
  if position('suppress_before_cutover' in d) = 0 or position('suppress_migrated' in d) = 0 then
    raise exception 'migration 43 guard: unexpected function body';
  end if;
  execute replace(d, old_txt, new_txt);
end $$;

-- فحص ذاتي قبل الالتزام.
do $$
declare d text := pg_get_functiondef('public.accounting_emitter_claim(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)'::regprocedure);
begin
  if position($q$p_emitter not in ('archive', 'telegram') and p_doc_date <$q$ in d) = 0
     or position('suppress_historical_date' in d) = 0 or position('suppress_before_cutover' in d) = 0 then
    raise exception 'migration 43 self-check failed';
  end if;
end $$;

commit;
