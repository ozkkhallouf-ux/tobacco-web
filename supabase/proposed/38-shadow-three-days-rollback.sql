-- تراجع Migration 38: يعيد شرط الظل الرسمي إلى 7 أيام بنص migration 32 حرفياً، ويحذف دالة الحد والإصدار.
-- يعيد إنشاء accounting_provider_resolve_switch من نصها الحالي باستبدال عكسي للمواضع الأربعة وحدها.
-- لا يغيّر أوضاع المجالات ولا نتائج الظل المخزّنة. مجال انتقل إلى الإداري بثلاثة أيام يبقى عليه.
begin;

do $$
declare
  v_def text;
begin
  if current_setting('ozk.migration38_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261207160000') then
    raise exception 'migration 38 is not applied';
  end if;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  if (length(v_def) - length(replace(v_def, 'public.accounting_provider_shadow_min_days()', ''))) / length('public.accounting_provider_shadow_min_days()') <> 4 then
    raise exception 'refusing rollback: accounting_provider_resolve_switch is not the migration 38 text';
  end if;
  v_def := replace(v_def, 'pg_catalog.make_interval(days => public.accounting_provider_shadow_min_days())', 'interval ''7 days''');
  v_def := replace(v_def, 'v_days < public.accounting_provider_shadow_min_days() then', 'v_days < 7 then');
  execute v_def;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  if position('accounting_provider_shadow_min_days' in v_def) > 0 then
    raise exception 'rollback 38: resolve_switch still references the 3-day function';
  end if;
end $$;

drop function public.accounting_provider_shadow_min_days();

select set_config('ozk.migration38_rollback_ran', 'yes', false);

delete from supabase_migrations.schema_migrations where version = '20261207160000';

commit;

notify pgrst, 'reload schema';
