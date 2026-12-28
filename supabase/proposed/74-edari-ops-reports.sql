-- Migration 74: المشتريات ومناقلات المستودعات وأرصدة الحسابات من الإداري (تتمة إنهاء الأمين، طلب المالك 2026-12-28).
-- الحالة: **مقترح، غير مطبَّق**. يُطبَّق **قبل** إصدار Windows الذي يحمل الناشر الجديد، وإلا رُفضت الأنواع بـunknown_kind
-- فسُجّل مجالا stock وreceivables خطأً.
--
-- لماذا: الموقع والمساعد المالي يعرضان «غير متاح» لهذه الثلاثة، لأن جداولها كان يملؤها الأمين المجمّد وحده.
-- ما يتغيّر (تعديل مواضع في الجسم الحي ببصمة md5 قبل التعديل وبعده، لا نص يُعاد لصقه):
--   1) accounting_edari_publish_report: ثلاثة أنواع إلى الجداول القائمة نفسها بوسم provider=edari:
--      purchase_invoices ← stock، warehouse_transfers ← stock، account_balances ← receivables.
--      يبقى من صفوف الإداري أحدث تقرير واحد (المشتريات والمناقلات)، وأحدث تقرير لكل يوم (الحسابات). صفوف الأمين القديمة لا تُمس.
--   2) list_ameen_item_snapshot: آخر سعر شراء وتاريخه ومورده من تقرير المشتريات، للمالك وحده (كالكلفة).
--   3) سياسة مقيّدة لكل جدول: وسم provider=edari لا يُكتب مباشرة، بل عبر الدالة وحدها (كما في 69).
-- لا يمسّ أي بيانات محاسبية ولا صلاحيات القراءة. العودة: 74-edari-ops-reports-rollback.sql. الفحص: scripts/check-edari-ops-reports-sql.mjs.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261228150000') then
    raise exception 'migration 74 guard: version 20261228150000 already registered';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261226150000') then
    raise exception 'migration 74 guard: migration 69 is not applied';
  end if;
end $$;

do $$
declare
  c_pub constant text[][] := array[
    array[
      E'    when ''item_costs'' then ''stock''\n',
      E'    when ''item_costs'' then ''stock''\n'
      || E'    when ''purchase_invoices'' then ''stock''\n'
      || E'    when ''warehouse_transfers'' then ''stock''\n'
      || E'    when ''account_balances'' then ''receivables''\n'],
    array[
      E'  v_summary := p_payload -> ''summary'';\n  v_items := coalesce(p_payload -> ''items'', ''[]''::jsonb);\n',
      E'  if p_kind in (''purchase_invoices'', ''warehouse_transfers'', ''account_balances'') then\n'
      || E'    v_summary := p_payload -> ''summary'';\n'
      || E'    v_items := p_payload -> ''items'';\n'
      || E'    if jsonb_typeof(v_summary) is distinct from ''object'' or v_summary ->> ''source'' is distinct from ''edari_'' || p_kind\n'
      || E'       or v_summary ->> ''payloadVersion'' is distinct from ''1'' then\n'
      || E'      raise exception ''bad_payload: % summary needs source edari_% and payloadVersion 1'', p_kind, p_kind using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if p_kind <> ''account_balances'' and (coalesce(v_summary ->> ''fromDate'', '''') !~ ''^\\d{4}-\\d{2}-\\d{2}$''\n'
      || E'       or v_summary ->> ''toDate'' is distinct from to_char(v_date, ''YYYY-MM-DD'')) then\n'
      || E'      raise exception ''bad_payload: % summary needs fromDate and toDate = report_date'', p_kind using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if jsonb_typeof(v_items) is distinct from ''array'' or (p_kind = ''account_balances'' and jsonb_array_length(v_items) = 0)\n'
      || E'       or exists (select 1 from jsonb_array_elements(v_items) x where jsonb_typeof(x) <> ''object'' or case p_kind\n'
      || E'            when ''purchase_invoices'' then coalesce(x ->> ''name'', '''') = '''' or jsonb_typeof(x -> ''invoices'') is distinct from ''array''\n'
      || E'            when ''warehouse_transfers'' then coalesce(x ->> ''date'', '''') !~ ''^\\d{4}-\\d{2}-\\d{2}$'' or coalesce(x ->> ''sourceWarehouseName'', '''') = ''''\n'
      || E'              or coalesce(x ->> ''destinationWarehouseName'', '''') = '''' or jsonb_typeof(x -> ''items'') is distinct from ''array''\n'
      || E'            else coalesce(x ->> ''accountGuid'', '''') !~ ''^edari-account:[0-9]+$'' or jsonb_typeof(x -> ''balance'') is distinct from ''number'' end) then\n'
      || E'      raise exception ''bad_payload: % items do not match the expected shape'', p_kind using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    v_summary := v_summary || jsonb_build_object(''provider'', ''edari'');\n'
      || E'    if p_kind = ''purchase_invoices'' then\n'
      || E'      v_source := ''ameen_purchase_invoice_reports'';\n'
      || E'      insert into public.ameen_purchase_invoice_reports (report_date, summary, items, created_by) values (v_date, v_summary, v_items, v_uid) returning id::text into v_id;\n'
      || E'      delete from public.ameen_purchase_invoice_reports r where r.summary ->> ''provider'' = ''edari'' and r.id::text <> v_id;\n'
      || E'    elsif p_kind = ''warehouse_transfers'' then\n'
      || E'      v_source := ''ameen_warehouse_transfer_reports'';\n'
      || E'      insert into public.ameen_warehouse_transfer_reports (report_date, summary, items, created_by) values (v_date, v_summary, v_items, v_uid) returning id::text into v_id;\n'
      || E'      delete from public.ameen_warehouse_transfer_reports r where r.summary ->> ''provider'' = ''edari'' and r.id::text <> v_id;\n'
      || E'    else\n'
      || E'      v_source := ''ameen_account_balance_reports'';\n'
      || E'      insert into public.ameen_account_balance_reports (report_date, summary, items, created_by) values (v_date, v_summary, v_items, v_uid) returning id::text into v_id;\n'
      || E'      delete from public.ameen_account_balance_reports r where r.summary ->> ''provider'' = ''edari'' and r.report_date = v_date and r.id::text <> v_id;\n'
      || E'    end if;\n'
      || E'    get diagnostics v_pruned = row_count;\n'
      || E'    return jsonb_build_object(''published'', true, ''kind'', p_kind, ''domain'', v_domain, ''table'', v_source,\n'
      || E'                              ''report_date'', v_date, ''id'', v_id, ''pruned'', v_pruned);\n'
      || E'  end if;\n'
      || E'  v_summary := p_payload -> ''summary'';\n'
      || E'  v_items := coalesce(p_payload -> ''items'', ''[]''::jsonb);\n']
  ];
  c_snap constant text[][] := array[
    array[
      E'  ), base as (\n',
      E'  ), bought as (\n'
      || E'    select distinct on (lower(l ->> ''itemGuid'')) lower(l ->> ''itemGuid'') g, (l ->> ''price'')::numeric price, i.v ->> ''currency'' currency,\n'
      || E'           (i.v ->> ''date'')::date bought_on, l ->> ''unit'' unit, s.v ->> ''name'' supplier\n'
      || E'      from (select r.items from public.ameen_purchase_invoice_reports r\n'
      || E'             where v_owner and r.summary ->> ''provider'' = ''edari'' order by r.created_at desc limit 1) rep\n'
      || E'     cross join lateral jsonb_array_elements(rep.items) s(v)\n'
      || E'     cross join lateral jsonb_array_elements(s.v -> ''invoices'') with ordinality i(v, n)\n'
      || E'     cross join lateral jsonb_array_elements(i.v -> ''items'') l\n'
      || E'     where not coalesce((i.v ->> ''isReturn'')::boolean, false) and (l ->> ''qty'')::numeric > 0 and (l ->> ''price'')::numeric > 0\n'
      || E'     order by lower(l ->> ''itemGuid''), (i.v ->> ''date'')::date desc, nullif(regexp_replace(i.v ->> ''guid'', ''\\D'', '''', ''g''), '''')::bigint desc nulls last\n'
      || E'  ), base as (\n'],
    array[
      E'cost.avg_cost, cost.currency\n      from jsonb_array_elements(v_stock.items) i(v)\n',
      E'cost.avg_cost, cost.currency,\n'
      || E'           bought.price, bought.currency bought_currency, bought.bought_on, bought.unit bought_unit, bought.supplier\n'
      || E'      from jsonb_array_elements(v_stock.items) i(v)\n'
      || E'      left join bought on bought.g = lower(i.v ->> ''itemGuid'')\n'],
    array[
      E'    ''units_sold_30d'', b.sold30,\n',
      E'    ''last_purchase_price'', b.price, ''last_purchase_currency'', b.bought_currency, ''last_purchase_date'', b.bought_on,\n'
      || E'    ''last_purchase_unit'', b.bought_unit, ''last_supplier_name'', b.supplier,\n'
      || E'    ''units_sold_30d'', b.sold30,\n']
  ];
  v_sig text;
  v_pairs text[][];
  v_src text;
  v_new text;
  v_before text;
  v_after text;
  i int;
begin
  foreach v_sig in array array['public.accounting_edari_publish_report(text,text,jsonb)', 'public.list_ameen_item_snapshot()'] loop
    if v_sig like '%publish_report%' then
      v_pairs := c_pub; v_before := '11ab44e8d2c5d6a48fc56b4b24374032'; v_after := '1a71794e316f147837c1895831353aa9';
    else
      v_pairs := c_snap; v_before := '0103af9bac74c079a4ffa0439e090f44'; v_after := '5290d14cefabf5b883c7033c08823a70';
    end if;
    select p.prosrc into v_src from pg_proc p where p.oid = v_sig::regprocedure;
    if md5(v_src) <> v_before then raise exception 'migration 74 guard: % body is not the expected one (%)', v_sig, md5(v_src); end if;
    v_new := v_src;
    for i in 1 .. array_length(v_pairs, 1) loop
      v_new := replace(v_new, v_pairs[i][1], v_pairs[i][2]);
    end loop;
    if md5(v_new) <> v_after then raise exception 'migration 74 check: % replacement mismatch (%)', v_sig, md5(v_new); end if;
    -- pg_get_functiondef يحمل التوقيع وsecurity definer وsearch_path كما هي حية؛ الجسم وحده يتبدّل.
    execute replace(pg_get_functiondef(v_sig::regprocedure), v_src, v_new);
    select p.prosrc into v_src from pg_proc p where p.oid = v_sig::regprocedure;
    if md5(v_src) <> v_after then raise exception 'migration 74 check: % not updated', v_sig; end if;
  end loop;
end $$;

create policy ameen_purchase_invoice_reports_edari_rpc_only on public.ameen_purchase_invoice_reports
  as restrictive for insert to authenticated
  with check ((summary ->> 'provider') is distinct from 'edari');
create policy ameen_warehouse_transfer_reports_edari_rpc_only on public.ameen_warehouse_transfer_reports
  as restrictive for insert to authenticated
  with check ((summary ->> 'provider') is distinct from 'edari');
create policy ameen_account_balance_reports_edari_rpc_only on public.ameen_account_balance_reports
  as restrictive for insert to authenticated
  with check ((summary ->> 'provider') is distinct from 'edari');

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261228150000', 'edari_ops_reports', array['-- applied from supabase/proposed/74-edari-ops-reports.sql']);

commit;

notify pgrst, 'reload schema';
