-- تراجع Migration 48: يعيد جسم accounting_edari_publish_report حرفياً إلى ما قبل 48 (بلا invoice_series) ويزيل التسجيل.
-- لا يحذف أي تقرير منشور. قبله أوقف نشر السلاسل على الجهاز (إصدار سابق أو publish-enabled.flag)، وإلا يُرفض النشر
-- بـunknown_kind فيُسجَّل مجال invoices خطأً. وتعود شاشة البيع إلى آخر تقرير ameen_invoice_series موجود.
begin;

do $$
begin
  if current_setting('ozk.migration48_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213140000') then
    raise exception 'migration 48 is not applied';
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
  if (length(v_src) - length(replace(v_src, 'invoice_series', ''))) / length('invoice_series') <> 5 then
    raise exception 'guard: the live body does not carry exactly the migration 48 change';
  end if;
  v_new := v_src;
  for i in 1 .. array_length(c_pairs, 1) loop
    -- كل موضع مضاف يجب أن يوجد مرة واحدة بالضبط، فيُعاد نصه السابق حرفياً.
    if (length(v_new) - length(replace(v_new, c_pairs[i][2], ''))) / length(c_pairs[i][2]) <> 1 then
      raise exception 'guard: expected exactly one occurrence of anchor % in the live function body', i;
    end if;
    v_new := replace(v_new, c_pairs[i][2], c_pairs[i][1]);
  end loop;
  execute format('create or replace function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) '
                 'returns jsonb language plpgsql security definer set search_path = '''' as %L', v_new);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if v_src is distinct from v_new
     or position('invoice_series' in v_src) > 0 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration48_rollback_ran', 'yes', false);
delete from supabase_migrations.schema_migrations where version = '20261213140000';

commit;

notify pgrst, 'reload schema';
