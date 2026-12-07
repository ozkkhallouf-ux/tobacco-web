-- Migration 38: فترة الظل الرسمي للانتقال إلى الإداري 3 أيام نظيفة بدل 7 (قرار المالك 2026-12-07).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، بعد 32.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة الحد ← تعديل الحسم ← تحقق ← تسجيل ← commit.
--
-- لماذا: الأيام السبعة كانت إجراءً احترازياً لا شرطاً تقنياً مثبتاً. المالك اعتمد 3 أيام عمل كاملة بشرط تحقيق
-- كل معايير المطابقة والتغطية، وتمديدها عند أي خلل. القاعدة تفرض الجزء القابل للقياس فيها:
--   * فترة ظل عمرها 3 أيام فأكثر،
--   * نتائج مقارنة في 3 أيام مختلفة (توقيت دمشق) من الفترة الحالية والمصدر الحالي،
--   * ولا نتيجة بفروقات في آخر 3 أيام. النافذة متحركة: أي فرق يؤجل التحويل حتى 3 أيام نظيفة بعده (التمديد).
-- تغطية أنواع المستندات وأيام العمل يثبتها تقرير GO/NO-GO قبل طلب التبديل، ولا تغني عنه هذه الدالة.
--
-- ما يتغيّر: دالة ثابتة جديدة accounting_provider_shadow_min_days() = 3، واستبدال الرقم 7 في
-- accounting_provider_resolve_switch بها في أربعة مواضع فقط. يُعاد إنشاء الدالة من نصها الحالي في القاعدة نفسها
-- (pg_get_functiondef) بعد التحقق أن كل موضع موجود بالعدد المتوقع، فلا يتغيّر أي سطر آخر. لا تتغيّر صلاحياتها
-- ولا مالكها (create or replace يحفظهما)، ولا أوضاع المجالات، ولا أي جدول.
-- العودة إلى 7: 38-shadow-three-days-rollback.sql.

begin;

do $$
declare
  v_def text;
begin
  if current_setting('ozk.migration38_rollback_ran', true) = 'yes' then
    raise exception 'migration 38 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regprocedure('public.accounting_provider_resolve_switch(bigint)') is null then
    raise exception 'migration 38 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_provider_shadow_min_days()') is not null then
    raise exception 'migration 38 guard: function already exists';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261207160000') then
    raise exception 'migration 38 guard: version 20261207160000 already registered';
  end if;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  if (length(v_def) - length(replace(v_def, 'interval ''7 days''', ''))) / length('interval ''7 days''') <> 3
     or (length(v_def) - length(replace(v_def, 'v_days < 7 then', ''))) / length('v_days < 7 then') <> 1 then
    raise exception 'migration 38 guard: accounting_provider_resolve_switch is not the migration 32 text (7-day markers changed)';
  end if;
end $$;

create function public.accounting_provider_shadow_min_days()
returns integer language sql immutable set search_path = '' as $$ select 3 $$;
comment on function public.accounting_provider_shadow_min_days() is
  'Minimum clean official shadow days before switching a domain to Edari (owner decision 2026-12-07; migration 38).';
revoke all on function public.accounting_provider_shadow_min_days() from public, anon, authenticated, service_role;
grant execute on function public.accounting_provider_shadow_min_days() to authenticated;

do $$
declare
  v_def text := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
begin
  v_def := replace(v_def, 'interval ''7 days''', 'pg_catalog.make_interval(days => public.accounting_provider_shadow_min_days())');
  v_def := replace(v_def, 'v_days < 7 then', 'v_days < public.accounting_provider_shadow_min_days() then');
  execute v_def;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  if position('interval ''7 days''' in v_def) > 0 or position('v_days < 7' in v_def) > 0
     or (length(v_def) - length(replace(v_def, 'public.accounting_provider_shadow_min_days()', ''))) / length('public.accounting_provider_shadow_min_days()') <> 4 then
    raise exception 'migration 38: resolve_switch rewrite did not verify';
  end if;
end $$;

select set_config('ozk.migration38_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207160000', 'accounting_shadow_three_days', array['-- applied from supabase/proposed/38-shadow-three-days.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
