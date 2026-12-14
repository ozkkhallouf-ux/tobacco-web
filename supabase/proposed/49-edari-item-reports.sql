-- Migration 49: مبيعات الأصناف وتوزيع المستودعات من الإداري (حمولتا item_sales وitem_details على مجال stock).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، قبل إصدار Windows الذي يحمل الناشر الجديد
-- (ناشر يرسل النوعين قبل هذه الهجرة يُرفض بـunknown_kind فيُسجَّل مجال stock خطأً).
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← تعديل ثلاثة مواضع في الجسم الحي ← تحقق ← تسجيل ← commit.
-- مستقلة عن 48 (مواضعها لا تتداخل معها): تُطبَّق قبلها أو بعدها.
--
-- لماذا: ترتيب تنبيه النفاد يقرأ ameen_item_sales (tools/push-item-sales.ps1)، وزر معلومات الصنف في شاشة البيع يقرأ
-- ameen_item_details (tools/push-item-details.ps1). الأمين مجمّد منذ 2026-12-10، فالتقريران يُنشران حديثين وبياناتهما
-- قديمة: الترتيب على مبيعات ما قبل التحويل، والمتوفر بالمستودعات رصيد الأمين لا الإداري. منتِج الإداري يبني الحمولتين
-- بالشكل نفسه (accounting-provider/lib/edari-item-reports.js) وينشرهما عبر الدالة الوحيدة المسموحة للعامل، إلى الهدفين
-- نفسيهما مع summary.provider = edari، فلا يتغيّر أي مستهلك.
--
-- ما يتغيّر في accounting_edari_publish_report (والجسم الحي نفسه، كما في 39، لا نص يُعاد لصقه):
--   1. نوعان جديدان item_sales وitem_details ← مجال stock (المخزون وترتيبه ومستودعاته على المزوّد نفسه).
--   2. الهدفان ameen_item_sales وameen_item_details.
--   3. فحص الحمولة: item_sales (payloadVersion 1، toDate = report_date، windowDays، ولكل عنصر itemGuid وكميات غير سالبة
--      وعدد فواتير)، item_details (summary.source = ameen_item_details، عناصر غير فارغة لكل منها name وstores[]).
-- لا شيء آخر: لا الأوضاع، ولا الصلاحيات، ولا حارس العامل، ولا الاحتفاظ، ولا أي جدول.
-- العودة: 49-edari-item-reports-rollback.sql (يعيد الجسم حرفياً).

begin;

do $$
begin
  if current_setting('ozk.migration49_rollback_ran', true) = 'yes' then
    raise exception 'migration 49 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261210200000') then
    raise exception 'migration 49 guard: migration 39 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213150000') then
    raise exception 'migration 49 guard: version 20261213150000 already registered';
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
  if position('item_sales' in v_src) > 0 or position('item_details' in v_src) > 0 then
    raise exception 'guard: item_sales or item_details already present in the live function body';
  end if;
  v_new := v_src;
  for i in 1 .. array_length(c_pairs, 1) loop
    -- كل موضع يجب أن يوجد مرة واحدة بالضبط في الجسم الحي.
    if (length(v_new) - length(replace(v_new, c_pairs[i][1], ''))) / length(c_pairs[i][1]) <> 1 then
      raise exception 'guard: expected exactly one occurrence of anchor % in the live function body', i;
    end if;
    v_new := replace(v_new, c_pairs[i][1], c_pairs[i][2]);
  end loop;
  execute format('create or replace function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) '
                 'returns jsonb language plpgsql security definer set search_path = '''' as %L', v_new);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  -- item_sales: نوعان في الحالتين + فرع الفحص + ameen_item_sales = 4؛ item_details مثله = 4.
  if v_src is distinct from v_new
     or (length(v_src) - length(replace(v_src, 'item_sales', ''))) / length('item_sales') <> 4
     or (length(v_src) - length(replace(v_src, 'item_details', ''))) / length('item_details') <> 4 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

-- الصلاحيات كما في 37 و39 (create or replace يحفظها؛ تُعاد صراحة للوضوح).
revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration49_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213150000', 'edari_item_reports', array['-- applied from supabase/proposed/49-edari-item-reports.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
