-- تراجع Migration 39: يعيد ربط حمولة customer_invoices بمجال receivables (سطر واحد في الجسم الحي) ويزيل التسجيل.
-- يرفض ما دام مجالا invoices وreceivables على مزوّدين مختلفين: عندها لا يصل تقرير فواتير من أيٍّ منهما
-- (ناشر الإداري يُرفض بـdomain_not_edari، وسكربت الأمين المحدّث خامل لأن invoices ليس على الأمين)، فيتجمّد الموقع بصمت.
-- التراجع السريع الفعلي على الجهاز: حذف publish-enabled.flag (يتوقف النشر)، وإعادة push-customer-invoices.ps1 السابقة.
-- لا يحذف أي صف منشور.
begin;

do $$
declare
  v_inv text;
  v_rec text;
begin
  if current_setting('ozk.migration39_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261210200000') then
    raise exception 'migration 39 is not applied';
  end if;
  select primary_provider into v_inv from public.accounting_provider_modes where domain = 'invoices';
  select primary_provider into v_rec from public.accounting_provider_modes where domain = 'receivables';
  if v_inv is distinct from v_rec then
    raise exception 'refusing rollback: invoices (%) and receivables (%) are on different providers', v_inv, v_rec;
  end if;
end $$;

do $$
declare
  c_from constant text := 'when ''customer_invoices'' then ''invoices''';
  c_to   constant text := 'when ''customer_invoices'' then ''receivables''';
  v_src text;
  v_def boolean;
  v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg
    from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if not v_def or v_cfg is distinct from array['search_path=""'] then
    raise exception 'guard: accounting_edari_publish_report is not security definer with empty search_path (%)', v_cfg;
  end if;
  -- السطر المستبدَل يجب أن يوجد مرة واحدة بالضبط، والسطر الهدف غائباً.
  if (length(v_src) - length(replace(v_src, c_from, ''))) / length(c_from) <> 1 or position(c_to in v_src) > 0 then
    raise exception 'guard: expected exactly one "%" and no "%" in the live function body', c_from, c_to;
  end if;
  -- الجسم الحي نفسه (كما خزّنه Postgres) بتغيير هذا السطر وحده؛ التوقيع والخصائص كما في 37.
  execute format('create or replace function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) '
                 'returns jsonb language plpgsql security definer set search_path = '''' as %L', replace(v_src, c_from, c_to));
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if position(c_to in v_src) = 0 or position(c_from in v_src) > 0 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration39_rollback_ran', 'yes', false);
delete from supabase_migrations.schema_migrations where version = '20261210200000';

commit;

notify pgrst, 'reload schema';
