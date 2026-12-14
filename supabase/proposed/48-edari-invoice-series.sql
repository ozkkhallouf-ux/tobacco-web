-- Migration 48: رقم الفاتورة التالي في شاشة البيع من الإداري (حمولة invoice_series على مجال invoices).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، قبل إصدار Windows الذي يحمل الناشر الجديد
-- (ناشر يرسل invoice_series قبل هذه الهجرة يُرفض بـunknown_kind فيُسجَّل مجال invoices خطأً).
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← تعديل أربعة مواضع في الجسم الحي ← تحقق ← تسجيل ← commit.
--
-- لماذا: شاشة البيع تقترح الرقم التالي من تقرير ameen_invoice_series (tools/push-invoice-series.ps1)، والأمين مجمّد منذ
-- 2026-12-10، فتقترح أرقام سلاسل الأمين القديمة (1473/3527) بينما الإداري عند 7211 (جملة) و7266 (مفرق). منتِج الإداري
-- يبني الحمولة نفسها لكل دفتر بيع ومرتجع (accounting-provider/lib/edari-invoice-series.js) وينشرها عبر الدالة الوحيدة
-- المسموحة للعامل، إلى الهدف نفسه (inventory_reports / ameen_invoice_series) مع summary.provider = edari.
--
-- ما يتغيّر في accounting_edari_publish_report (والجسم الحي نفسه، كما في 39، لا نص يُعاد لصقه):
--   1. نوع جديد invoice_series ← مجال invoices (الطباعة والأرشفة والفواتير على المزوّد نفسه).
--   2. الهدف ameen_invoice_series.
--   3. فحص الحمولة: عناصر غير فارغة، typeGuid = edari-book:<Kind>:<Book>، lastNo وnextNo عدديان.
--   4. الاحتفاظ: تُحذف تقاريره الأقدم من يومين بعد كل نشر، كالفواتير والكشوف.
-- لا شيء آخر: لا الأوضاع، ولا الصلاحيات، ولا حارس العامل، ولا أي جدول.
-- العودة: 48-edari-invoice-series-rollback.sql (يعيد الجسم حرفياً).

begin;

do $$
begin
  if current_setting('ozk.migration48_rollback_ran', true) = 'yes' then
    raise exception 'migration 48 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261210200000') then
    raise exception 'migration 48 guard: migration 39 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213140000') then
    raise exception 'migration 48 guard: version 20261213140000 already registered';
  end if;
end $$;

do $$
declare
  c_pairs constant text[][] := array[
    array[
      E'    when ''daily_profit'' then ''reports_profit''\n  end;',
      E'    when ''daily_profit'' then ''reports_profit''\n    when ''invoice_series'' then ''invoices''\n  end;'],
    array[
      E'    when ''daily_profit'' then ''ameen_daily_profit''\n  end;',
      E'    when ''daily_profit'' then ''ameen_daily_profit''\n    when ''invoice_series'' then ''ameen_invoice_series''\n  end;'],
    array[
      E'  elsif p_kind = ''daily_profit'' then\n',
      E'  elsif p_kind = ''invoice_series'' then\n'
      || E'    if jsonb_array_length(v_items) = 0 or exists (select 1 from jsonb_array_elements(v_items) x\n'
      || E'                where jsonb_typeof(x) <> ''object'' or coalesce(x ->> ''typeGuid'', '''') !~ ''^edari-book:[0-9]+:[0-9]+$''\n'
      || E'                   or jsonb_typeof(x -> ''lastNo'') is distinct from ''number'' or jsonb_typeof(x -> ''nextNo'') is distinct from ''number'') then\n'
      || E'      raise exception ''bad_payload: invoice series items need typeGuid edari-book:<kind>:<book>, lastNo and nextNo'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'  elsif p_kind = ''daily_profit'' then\n'],
    array[
      E'  if p_kind in (''customer_invoices'', ''customer_movements'') then',
      E'  if p_kind in (''customer_invoices'', ''customer_movements'', ''invoice_series'') then']
  ];
  v_src text;
  v_new text;
  v_def boolean;
  v_cfg text[];
  i int;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg
    from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if not v_def or v_cfg is distinct from array['search_path=""'] then
    raise exception 'guard: accounting_edari_publish_report is not security definer with empty search_path (%)', v_cfg;
  end if;
  if position('invoice_series' in v_src) > 0 then
    raise exception 'guard: invoice_series already present in the live function body';
  end if;
  v_new := v_src;
  for i in 1 .. array_length(c_pairs, 1) loop
    -- كل موضع يجب أن يوجد مرة واحدة بالضبط في الجسم الحي.
    if (length(v_new) - length(replace(v_new, c_pairs[i][1], ''))) / length(c_pairs[i][1]) <> 1 then
      raise exception 'guard: expected exactly one occurrence of anchor % in the live function body', i;
    end if;
    v_new := replace(v_new, c_pairs[i][1], c_pairs[i][2]);
  end loop;
  execute format('create or replace function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) '
                 'returns jsonb language plpgsql security definer set search_path = '''' as %L', v_new);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if v_src is distinct from v_new
     or (length(v_src) - length(replace(v_src, 'invoice_series', ''))) / length('invoice_series') <> 5 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

-- الصلاحيات كما في 37 و39 (create or replace يحفظها؛ تُعاد صراحة للوضوح).
revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration48_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213140000', 'edari_invoice_series', array['-- applied from supabase/proposed/48-edari-invoice-series.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
