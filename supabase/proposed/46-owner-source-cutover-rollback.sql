-- تراجع Migration 46: يعيد accounting_provider_resolve_switch إلى نص 38 حرفياً، ويحذف دالة طلب المالك وعمود owner_waiver.
-- يرفض ما دام طلب بتنازل معلّقاً (pending). لا يغيّر أوضاع المجالات: مجال انتقل إلى الإداري بطلب المالك يبقى عليه،
-- والرجوع عنه بعد التراجع يمرّ بشروط 32/38 العادية (دليل تراجع). سجل الطلبات المحسومة يحفظ سببها في note قبل حذف العمود.
begin;

do $$
declare
  v_def text;
  v_old text;
  q text := chr(39);
  nl text := chr(10);
begin
  if current_setting('ozk.migration46_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213120000') then
    raise exception 'migration 46 is not applied';
  end if;
  if exists (select 1 from public.accounting_provider_switch_requests where owner_waiver is not null and status = 'pending') then
    raise exception 'refusing rollback: an owner cutover request is still pending; cancel or resolve it first';
  end if;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  v_old := replace(v_def,
    '    elsif r.owner_waiver is not null then' || nl
    || '      -- 46: تبديل مجال قراءة بقرار المالك المكتوب (accounting_provider_request_owner_cutover): لا شرط مطابقة مع الأمين.' || nl
    || '      null;' || nl, '');
  v_old := replace(v_old,
    '  -- 46: رجوع مجال قراءة بقرار المالك المكتوب لا يحتاج دليل تراجع محاسبي (لا كتابة فيه).' || nl
    || '  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || ' and r.owner_waiver is null' || nl,
    '  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || nl);
  if position('owner_waiver' in v_old) > 0
     or array_length(string_to_array(v_old, nl), 1) <> array_length(string_to_array(v_def, nl), 1) - 4 then
    raise exception 'refusing rollback: accounting_provider_resolve_switch is not the migration 46 text';
  end if;
  execute v_old;
end $$;

drop function public.accounting_provider_request_owner_cutover(text, text, timestamptz, text);
alter table public.accounting_provider_switch_requests drop column owner_waiver;

select set_config('ozk.migration46_rollback_ran', 'yes', false);

delete from supabase_migrations.schema_migrations where version = '20261213120000';

commit;

notify pgrst, 'reload schema';
