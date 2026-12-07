-- Migration 38: شرط الظل الرسمي للانتقال إلى الإداري = دليل مطابقة حديث، لا عدد أيام (قرار المالك 2026-12-07).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، بعد 32.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة الحد ← تعديل الحسم ← تحقق ← تسجيل ← commit.
--
-- لماذا: الأيام السبعة كانت إجراءً احترازياً لا ضرورة تقنية مثبتة. المالك طلب ألا تُفرض مدة انتظار اعتباطية
-- وألا يُضعف أي حارس مطابقة. الشرط الجديد أشدّ في المطابقة وأقصر في الانتظار:
--   * فترة الظل الحالية فيها نتيجة مقارنة واحدة على الأقل (accounting_provider_shadow_min_days() = 0 يوم إضافي)،
--   * ولا نتيجة بفروقات في **كامل** الفترة الحالية (كان: آخر 7 أيام فقط). أي فرق يوقف التحويل حتى يُصلح
--     ويُعاد بدء الظل بفترة جديدة (shadow-stop ثم shadow-start)، فلا يُنسى فرق قديم،
--   * وآخر نتيجة نظيفة عمرها ساعة على الأكثر وقت الحسم (جديد: shadow_not_fresh)، فالتحويل يقوم على حالة اللحظة.
-- الحد الأدنى للأيام يبقى قابلاً للضبط بالدالة نفسها، والقاعدة تطلب أياماً بنتائج ≥ max(الحد، 1).
--
-- ما يتغيّر: دالة ثابتة accounting_provider_shadow_min_days() = 0، وتعديل نصي لأربعة مواضع في
-- accounting_provider_resolve_switch مع إضافة شرط الحداثة. يُعاد إنشاء الدالة من نصها الحالي في القاعدة
-- (pg_get_functiondef) بعد التحقق أن كل موضع موجود بالعدد المتوقع، فلا يتغيّر أي سطر آخر. لا تتغيّر صلاحياتها
-- ولا مالكها (create or replace يحفظهما)، ولا أوضاع المجالات، ولا أي جدول.
-- العودة إلى نص 32 (7 أيام): 38-shadow-evidence-rollback.sql.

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
returns integer language sql immutable set search_path = '' as $$ select 0 $$;
comment on function public.accounting_provider_shadow_min_days() is
  'Extra clean official shadow days required before switching a domain to Edari; 0 = one fresh clean run and no diff in the whole period (owner decision 2026-12-07; migration 38).';
revoke all on function public.accounting_provider_shadow_min_days() from public, anon, authenticated, service_role;
grant execute on function public.accounting_provider_shadow_min_days() to authenticated;

do $$
declare
  v_def text := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  v_new text;
  q text := chr(39);
begin
  v_new := v_def;
  v_new := replace(v_new, 'cur.shadow_since > now() - interval ' || q || '7 days' || q,
    'cur.shadow_since > now() - pg_catalog.make_interval(days => public.accounting_provider_shadow_min_days())');
  v_new := replace(v_new, 's.run_at >= greatest(cur.shadow_since, now() - interval ' || q || '7 days' || q || ')',
    's.run_at >= cur.shadow_since');
  v_new := replace(v_new, 'if v_days < 7 then',
    '-- 38: آخر نتيجة نظيفة للفترة الحالية عمرها ساعة على الأكثر.' || chr(10)
    || '      if not exists (select 1 from public.accounting_shadow_compare_runs s' || chr(10)
    || '                      where s.domain = r.domain and s.shadow_provider = ' || q || 'edari' || q || ' and s.shadow_since = cur.shadow_since' || chr(10)
    || '                        and s.primary_provider = cur.primary_provider and s.total_diffs = 0' || chr(10)
    || '                        and s.run_at >= now() - interval ' || q || '60 minutes' || q || ') then' || chr(10)
    || '        v_reasons := array_append(v_reasons, ' || q || 'shadow_not_fresh' || q || ');' || chr(10)
    || '      end if;' || chr(10)
    || '      if v_days < greatest(public.accounting_provider_shadow_min_days(), 1) then');
  v_new := replace(v_new, 's.run_at >= now() - interval ' || q || '7 days' || q || ' and s.total_diffs > 0',
    's.run_at >= cur.shadow_since and s.total_diffs > 0');
  if v_new = v_def or position('interval ' || q || '7 days' || q in v_new) > 0 or position('v_days < 7' in v_new) > 0
     or position('shadow_not_fresh' in v_new) = 0 then
    raise exception 'migration 38: resolve_switch rewrite did not verify';
  end if;
  execute v_new;
end $$;

select set_config('ozk.migration38_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207160000', 'accounting_shadow_evidence_not_days', array['-- applied from supabase/proposed/38-shadow-evidence.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
