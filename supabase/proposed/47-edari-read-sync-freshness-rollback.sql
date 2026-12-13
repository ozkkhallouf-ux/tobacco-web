-- Rollback of migration 47 (حداثة مجالات القراءة من آخر مزامنة ناجحة للإداري).
-- ملف لصق ذرّي: يُلصق وحده. يعيد نص private.monitor_project_tasks حرفياً كما قبل 47، ويحذف الدالة والعمود، ويحذف
-- تسجيل الإصدار. لا يمسّ أي تقرير ولا حالة ولا وضع مجال. بعده يعود الموقع والمراقب إلى وقت كتابة التقرير وحده.

begin;

do $$
begin
  if current_setting('ozk.migration47_apply_ran', true) = 'yes' then
    raise exception 'migration 47 rollback guard: the apply ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213130000') then
    raise exception 'migration 47 rollback guard: migration 47 is not applied';
  end if;
end $$;

do $$
declare
  v_def text := pg_get_functiondef('private.monitor_project_tasks()'::regprocedure);
  v_new text;
  v_anchor text := 'select max(created_at) into last_at from public.inventory_reports where source=cfg.report_source;';
  nl text := chr(10);
  v_added text;
begin
  v_added := nl
    || '   -- 47: مجال على الإداري ينشر عند التغيّر فقط؛ آخر مزامنة ناجحة (حالة ok) تشهد أن التقرير ما زال مطابقاً.' || nl
    || '   if cfg.provider_domain is not null then' || nl
    || '    last_at:=greatest(last_at,(select s.last_sync_at from public.accounting_provider_modes m join public.accounting_provider_status s on s.domain=m.domain and s.provider=m.primary_provider where m.domain=cfg.provider_domain and m.primary_provider=''edari'' and s.connection=''ok'' and s.last_sync_at<=now()+interval ''1 minute''));' || nl
    || '   end if;';
  v_new := replace(v_def, v_anchor || v_added, v_anchor);
  if v_new = v_def or position('provider_domain' in v_new) > 0 then
    raise exception 'migration 47 rollback: monitor_project_tasks is not the migration 47 text';
  end if;
  execute v_new;
end $$;

drop function public.accounting_read_sync_status();
alter table private.project_task_monitors drop column provider_domain;

delete from supabase_migrations.schema_migrations where version = '20261213130000';

select set_config('ozk.migration47_rollback_ran', 'yes', false);

commit;

notify pgrst, 'reload schema';
