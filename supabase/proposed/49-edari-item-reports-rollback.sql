-- تراجع Migration 49: يعيد جسم accounting_edari_publish_report حرفياً إلى ما قبل 49 (بلا item_sales وitem_details)
-- ويزيل التسجيل. لا يحذف أي تقرير منشور. قبله أوقف نشر النوعين على الجهاز (إصدار سابق أو publish-enabled.flag)، وإلا
-- يُرفض النشر بـunknown_kind فيُسجَّل مجال stock خطأً. ويعود التنبيه وشاشة البيع إلى آخر تقرير موجود لكل مصدر.
begin;

do $$
begin
  if current_setting('ozk.migration49_apply_ran', true) = 'yes' then
    raise exception 'refusing rollback: the apply file ran in this same session; run the rollback file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213150000') then
    raise exception 'migration 49 is not applied';
  end if;
end $$;

do $$
declare
  c_pairs constant text[][] := array[
    array[
      E'    when ''daily_profit'' then ''reports_profit''\n',
      E'    when ''item_sales'' then ''stock''\n    when ''item_details'' then ''stock''\n    when ''daily_profit'' then ''reports_profit''\n'],
    array[
      E'    when ''daily_profit'' then ''ameen_daily_profit''\n',
      E'    when ''item_sales'' then ''ameen_item_sales''\n    when ''item_details'' then ''ameen_item_details''\n    when ''daily_profit'' then ''ameen_daily_profit''\n'],
    array[
      E'  elsif p_kind = ''daily_profit'' then\n',
      E'  elsif p_kind = ''item_sales'' then\n'
      || E'    if jsonb_typeof(v_summary -> ''payloadVersion'') is distinct from ''number'' or v_summary ->> ''payloadVersion'' <> ''1''\n'
      || E'       or v_summary ->> ''toDate'' is distinct from to_char(v_date, ''YYYY-MM-DD'') or jsonb_typeof(v_summary -> ''windowDays'') is distinct from ''number'' then\n'
      || E'      raise exception ''bad_payload: item sales summary needs payloadVersion 1, windowDays and toDate = report_date'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if exists (select 1 from jsonb_array_elements(v_items) x\n'
      || E'                where jsonb_typeof(x) <> ''object'' or coalesce(x ->> ''itemGuid'', '''') = ''''\n'
      || E'                   or jsonb_typeof(x -> ''saleQty'') is distinct from ''number'' or jsonb_typeof(x -> ''returnQty'') is distinct from ''number''\n'
      || E'                   or jsonb_typeof(x -> ''saleInvoiceCount'') is distinct from ''number''\n'
      || E'                   or (x ->> ''saleQty'')::numeric < 0 or (x ->> ''returnQty'')::numeric < 0) then\n'
      || E'      raise exception ''bad_payload: item sales items need itemGuid, saleQty >= 0, returnQty >= 0 and saleInvoiceCount'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'  elsif p_kind = ''item_details'' then\n'
      || E'    if v_summary ->> ''source'' is distinct from v_source then\n'
      || E'      raise exception ''bad_payload: summary.source must be %'', v_source using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if jsonb_array_length(v_items) = 0 or exists (select 1 from jsonb_array_elements(v_items) x\n'
      || E'                where jsonb_typeof(x) <> ''object'' or coalesce(x ->> ''name'', '''') = '''' or jsonb_typeof(x -> ''stores'') is distinct from ''array'') then\n'
      || E'      raise exception ''bad_payload: item details items need name and stores[]'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'  elsif p_kind = ''daily_profit'' then\n']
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
  if (length(v_src) - length(replace(v_src, 'item_sales', ''))) / length('item_sales') <> 4
     or (length(v_src) - length(replace(v_src, 'item_details', ''))) / length('item_details') <> 4 then
    raise exception 'guard: the live body does not carry exactly the migration 49 change';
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
     or position('item_sales' in v_src) > 0 or position('item_details' in v_src) > 0 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration49_rollback_ran', 'yes', false);
delete from supabase_migrations.schema_migrations where version = '20261213150000';

commit;

notify pgrst, 'reload schema';
