-- Migration 47: حداثة بيانات مجالات القراءة المحوّلة إلى الإداري = آخر مزامنة ناجحة، لا وقت آخر تقرير منشور.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، بعد 32 و41 و46.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← عمود ← دالة القراءة ← تعديل المراقب ← تحقق ← تسجيل ← commit.
--
-- لماذا: منذ 2026-12-13 11:59Z صارت stock/receivables/supabase_sync/reports_profit على الإداري (قرار المالك). ناشر
-- الإداري يعمل كل دقيقة لكنه لا يكتب تقريراً جديداً إلا عند تغيّر البيانات (قرار المالك 2026-12-12)، ويقدّم في كل
-- دورة ناجحة accounting_provider_status.last_sync_at. أما الموقع ومراقب المهام فيقيسان الحداثة بوقت كتابة التقرير،
-- فتظهر «البيانات غير محدثة» على بيانات مطابقة للإداري تماماً، ويرسل المراقب إنذار توقف كاذباً بعد ساعتين بلا تغيير.
--
-- ما يتغيّر (ولا شيء غيره):
--   1. دالة للموظفين public.accounting_read_sync_status(): لكل مجال قراءة أساسه الإداري الآن (stock, receivables,
--      supabase_sync, reports_profit, invoices) حالة الإداري نفسه {provider, connection, lastSyncAt, lastErrorAt,
--      updatedAt}. غير الموظف ⇒ null. لا anon ولا service_role. على نمط accounting_invoices_sync_status (41) تماماً.
--   2. عمود اختياري private.project_task_monitors.provider_domain يربط مهمة المراقبة بمجالها، ويُملأ لخمس مهام:
--      ameen-main→stock، customer-balances وcustomer-movements→receivables، daily-profit→reports_profit،
--      customer-invoices→invoices.
--   3. private.monitor_project_tasks: بعد قراءة max(created_at) للمصدر في inventory_reports وحدها، يُؤخذ الأحدث بينه
--      وبين last_sync_at للإداري، بشرط أن يكون المجال على الإداري الآن وحالته ok. سطر واحد يُضاف بعد سطر القراءة
--      نفسه (استبدال نصي محروس على النص الحي، كما في 46)، فلا يتغيّر أي منطق آخر في الدالة (العتبات، الإنذار، الحسم).
--      المجال على الأمين، أو حالة error، أو مهمة بلا مجال ⇒ السلوك القديم حرفياً.
-- لا يغيّر أي تقرير ولا حالة ولا وضع مجال، ولا يرسل شيئاً إلى تيليغرام.
-- العودة: 47-edari-read-sync-freshness-rollback.sql (يعيد نص المراقب حرفياً ويحذف الدالة والعمود).

begin;

do $$
declare
  v_def text;
  v_anchor text := 'select max(created_at) into last_at from public.inventory_reports where source=cfg.report_source;';
begin
  if current_setting('ozk.migration47_rollback_ran', true) = 'yes' then
    raise exception 'migration 47 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regclass('public.accounting_provider_status') is null or to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 47 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_invoices_sync_status()') is null then
    raise exception 'migration 47 guard: migration 41 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213130000') then
    raise exception 'migration 47 guard: version 20261213130000 already registered';
  end if;
  if to_regprocedure('public.accounting_read_sync_status()') is not null then
    raise exception 'migration 47 guard: function already exists';
  end if;
  if to_regclass('private.project_task_monitors') is null or to_regprocedure('private.monitor_project_tasks()') is null then
    raise exception 'migration 47 guard: project task monitor is not installed';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'private'
              and table_name = 'project_task_monitors' and column_name = 'provider_domain') then
    raise exception 'migration 47 guard: column provider_domain already exists';
  end if;
  v_def := pg_get_functiondef('private.monitor_project_tasks()'::regprocedure);
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1
     or position('provider_domain' in v_def) > 0 then
    raise exception 'migration 47 guard: monitor_project_tasks does not have the expected read line';
  end if;
end $$;

-- 1. مؤشر آخر مزامنة ناجحة لمجالات القراءة (للموظفين وحدهم).
create function public.accounting_read_sync_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v jsonb;
begin
  if not public.is_staff() then
    return null;
  end if;
  select coalesce(jsonb_object_agg(s.domain, jsonb_build_object(
           'domain', s.domain, 'provider', s.provider, 'connection', s.connection,
           'lastSyncAt', s.last_sync_at, 'lastErrorAt', s.last_error_at, 'updatedAt', s.updated_at)), '{}'::jsonb)
    into v
    from public.accounting_provider_modes m
    join public.accounting_provider_status s on s.domain = m.domain and s.provider = m.primary_provider
   where m.domain in ('stock', 'receivables', 'supabase_sync', 'reports_profit', 'invoices')
     and m.primary_provider = 'edari';
  return v;
end;
$$;

revoke all on function public.accounting_read_sync_status() from public, anon;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on function public.accounting_read_sync_status() from service_role';
  end if;
end $$;
grant execute on function public.accounting_read_sync_status() to authenticated;

-- 2. ربط مهام المراقبة بمجالاتها.
alter table private.project_task_monitors add column provider_domain text
  check (provider_domain is null or provider_domain in ('stock', 'receivables', 'supabase_sync', 'reports_profit', 'invoices'));

update private.project_task_monitors set provider_domain = case task_key
    when 'ameen-main' then 'stock'
    when 'customer-balances' then 'receivables'
    when 'customer-movements' then 'receivables'
    when 'daily-profit' then 'reports_profit'
    when 'customer-invoices' then 'invoices'
  end
 where task_key in ('ameen-main', 'customer-balances', 'customer-movements', 'daily-profit', 'customer-invoices')
   and source_table = 'inventory_reports';

-- 3. المراقب: آخر مزامنة ناجحة للإداري تشهد لحداثة تقرير لم يتغيّر.
do $$
declare
  v_def text := pg_get_functiondef('private.monitor_project_tasks()'::regprocedure);
  v_new text;
  v_anchor text := 'select max(created_at) into last_at from public.inventory_reports where source=cfg.report_source;';
  nl text := chr(10);
begin
  v_new := replace(v_def, v_anchor, v_anchor || nl
    || '   -- 47: مجال على الإداري ينشر عند التغيّر فقط؛ آخر مزامنة ناجحة (حالة ok) تشهد أن التقرير ما زال مطابقاً.' || nl
    || '   if cfg.provider_domain is not null then' || nl
    || '    last_at:=greatest(last_at,(select s.last_sync_at from public.accounting_provider_modes m join public.accounting_provider_status s on s.domain=m.domain and s.provider=m.primary_provider where m.domain=cfg.provider_domain and m.primary_provider=''edari'' and s.connection=''ok'' and s.last_sync_at<=now()+interval ''1 minute''));' || nl
    || '   end if;');
  if v_new = v_def
     or array_length(string_to_array(v_new, nl), 1) <> array_length(string_to_array(v_def, nl), 1) + 4
     or (length(v_new) - length(replace(v_new, 'cfg.provider_domain', ''))) / length('cfg.provider_domain') <> 2 then
    raise exception 'migration 47: monitor rewrite did not verify';
  end if;
  execute v_new;
end $$;

do $$
begin
  if position('cfg.provider_domain' in pg_get_functiondef('private.monitor_project_tasks()'::regprocedure)) = 0 then
    raise exception 'migration 47: verify failed after apply';
  end if;
  if has_function_privilege('anon', 'public.accounting_read_sync_status()', 'execute') then
    raise exception 'migration 47: read status must not be callable by anon';
  end if;
  if (select count(*) from private.project_task_monitors where provider_domain is not null) > 5 then
    raise exception 'migration 47: unexpected monitor mapping';
  end if;
end $$;

select set_config('ozk.migration47_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213130000', 'edari_read_sync_freshness', array['-- applied from supabase/proposed/47-edari-read-sync-freshness.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
