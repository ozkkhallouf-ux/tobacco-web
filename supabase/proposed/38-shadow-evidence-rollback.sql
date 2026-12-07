-- تراجع Migration 38: يعيد شرط الظل الرسمي إلى 7 أيام بنص migration 32 حرفياً، ويحذف دالة الحد والإصدار.
-- يعيد إنشاء accounting_provider_resolve_switch من نصها الحالي بالاستبدال العكسي للمواضع الأربعة وشرط الحداثة.
-- لا يغيّر أوضاع المجالات ولا نتائج الظل المخزّنة. مجال انتقل إلى الإداري تحت 38 يبقى عليه.
begin;

do $$
declare
  v_def text;
  v_old text;
  q text := chr(39);
  v_fresh text;
begin
  if current_setting('ozk.migration38_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261207160000') then
    raise exception 'migration 38 is not applied';
  end if;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  v_fresh := '-- 38: آخر نتيجة نظيفة للفترة الحالية عمرها ساعة على الأكثر.' || chr(10)
    || '      if not exists (select 1 from public.accounting_shadow_compare_runs s' || chr(10)
    || '                      where s.domain = r.domain and s.shadow_provider = ' || q || 'edari' || q || ' and s.shadow_since = cur.shadow_since' || chr(10)
    || '                        and s.primary_provider = cur.primary_provider and s.total_diffs = 0' || chr(10)
    || '                        and s.run_at >= now() - interval ' || q || '60 minutes' || q || ') then' || chr(10)
    || '        v_reasons := array_append(v_reasons, ' || q || 'shadow_not_fresh' || q || ');' || chr(10)
    || '      end if;' || chr(10)
    || '      if v_days < greatest(public.accounting_provider_shadow_min_days(), 1) then';
  if position(v_fresh in v_def) = 0 then
    raise exception 'refusing rollback: accounting_provider_resolve_switch is not the migration 38 text';
  end if;
  v_old := v_def;
  v_old := replace(v_old, v_fresh, 'if v_days < 7 then');
  v_old := replace(v_old, 'cur.shadow_since > now() - pg_catalog.make_interval(days => public.accounting_provider_shadow_min_days())',
    'cur.shadow_since > now() - interval ' || q || '7 days' || q);
  v_old := replace(v_old, 's.run_at >= cur.shadow_since and s.total_diffs > 0',
    's.run_at >= now() - interval ' || q || '7 days' || q || ' and s.total_diffs > 0');
  v_old := replace(v_old, 's.run_at >= cur.shadow_since;',
    's.run_at >= greatest(cur.shadow_since, now() - interval ' || q || '7 days' || q || ');');
  if position('accounting_provider_shadow_min_days' in v_old) > 0 or position('shadow_not_fresh' in v_old) > 0 then
    raise exception 'rollback 38: resolve_switch still carries the migration 38 text';
  end if;
  execute v_old;
end $$;

drop function public.accounting_provider_shadow_min_days();

select set_config('ozk.migration38_rollback_ran', 'yes', false);

delete from supabase_migrations.schema_migrations where version = '20261207160000';

commit;

notify pgrst, 'reload schema';
