-- Migration 51: متوسط تكلفة المواد من الإداري إلى item_costs (حمولة item_costs على مجال stock).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، **قبل** إصدار Windows الذي يحمل الناشر الجديد
-- (ناشر يرسل item_costs قبل هذه الهجرة يُرفض بـunknown_kind فيُسجَّل مجال stock خطأً).
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← تعديل موضعين في الجسم الحي ← تحقق ← نص الإشعار ← تسجيل ← commit.
--
-- لماذا: tools/push-item-costs.ps1 يكتب AvgPrice من الأمين المجمّد فوق item_costs كل 15 دقيقة، فتعرض بطاقة التسعير
-- وستارة «تحت التكلفة» وربح سطر شاشة البيع وقيمة تسوية الجرد كلفة الأمين لا كلفة الإداري. منتِج الإداري يبني الحمولة
-- (accounting-provider/lib/edari-item-costs.js: CurAvrg لكل وحدة أولى، بمفاتيح تقرير المخزون) وينشرها الناشر عبر الدالة
-- الوحيدة المسموحة للعامل. السكربت القديم يخمل بحارس مجال stock في الإصدار نفسه.
--
-- ما يتغيّر في accounting_edari_publish_report (الجسم الحي نفسه، كما في 39 و48 و49، لا نص يُعاد لصقه):
--   1. نوع جديد item_costs ← مجال stock (التكلفة تقييم للمخزون، ومفاتيحها مفاتيح تقرير المخزون).
--   2. فرع مبكر (كـdaily_movement) قبل مسار inventory_reports: فحص الحمولة ثم upsert في public.item_costs بمفتاح match_key.
--      المفتاح معرّف الأمين بأحرف كبيرة (match_key الصف القائم نفسه، فلا صف مكرر) أو edari-item:<Seq> لغير المربوطة.
--      لا حذف: صفوف مواد الأمين التي لا مادة إداري لها تبقى كما هي، وستارة التسعير تستبعدها لأنها تتأخر عن أحدث رفع.
-- وتغيير نص واحد: إشعار trigger item_costs يقول «تحدّثت تكاليف المواد» بلا «من الأمين» (الحارس يتحقق من النص الحالي).
-- لا شيء آخر: لا الأوضاع، ولا الصلاحيات، ولا حارس العامل، ولا RLS، ولا أي جدول.
-- العودة: 51-edari-item-costs-rollback.sql (يعيد الجسم والنص حرفياً، ولا يمسّ أي صف كتبه الناشر).

begin;

do $$
begin
  if current_setting('ozk.migration51_rollback_ran', true) = 'yes' then
    raise exception 'migration 51 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261213150000') then
    raise exception 'migration 51 guard: migration 49 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261214120000') then
    raise exception 'migration 51 guard: version 20261214120000 already registered';
  end if;
end $$;

do $$
declare
  c_pairs constant text[][] := array[
    array[
      E'    when ''item_details'' then ''stock''\n',
      E'    when ''item_details'' then ''stock''\n    when ''item_costs'' then ''stock''\n'],
    array[
      E'  v_summary := p_payload -> ''summary'';\n',
      E'  if p_kind = ''item_costs'' then\n'
      || E'    v_summary := p_payload -> ''summary'';\n'
      || E'    v_items := p_payload -> ''items'';\n'
      || E'    if jsonb_typeof(v_summary) is distinct from ''object'' or v_summary ->> ''source'' is distinct from ''edari_item_costs''\n'
      || E'       or v_summary ->> ''payloadVersion'' is distinct from ''1'' or v_summary ->> ''currency'' is distinct from ''$'' then\n'
      || E'      raise exception ''bad_payload: item costs summary needs source edari_item_costs, payloadVersion 1 and currency $'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if jsonb_typeof(v_items) is distinct from ''array'' or jsonb_array_length(v_items) = 0 or exists (select 1 from jsonb_array_elements(v_items) x\n'
      || E'                where jsonb_typeof(x) <> ''object''\n'
      || E'                   or coalesce(x ->> ''itemGuid'', '''') !~ ''^([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|edari-item:[0-9]+)$''\n'
      || E'                   or coalesce(x ->> ''name'', '''') = '''' or jsonb_typeof(x -> ''avgCost'') is distinct from ''number'' or (x ->> ''avgCost'')::numeric < 0) then\n'
      || E'      raise exception ''bad_payload: item costs items need itemGuid (upper-case Ameen GUID or edari-item:<Seq>), name and avgCost >= 0'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    if (select count(distinct x ->> ''itemGuid'') from jsonb_array_elements(v_items) x) <> jsonb_array_length(v_items) then\n'
      || E'      raise exception ''bad_payload: item costs itemGuid must be unique'' using errcode = ''22023'';\n'
      || E'    end if;\n'
      || E'    insert into public.item_costs (match_key, item_guid, item_name, avg_cost, currency, updated_at)\n'
      || E'    select x ->> ''itemGuid'', x ->> ''itemGuid'', x ->> ''name'', round((x ->> ''avgCost'')::numeric, 3), ''$'', now()\n'
      || E'      from jsonb_array_elements(v_items) x\n'
      || E'    on conflict (match_key) do update\n'
      || E'      set item_guid = excluded.item_guid, item_name = excluded.item_name, avg_cost = excluded.avg_cost,\n'
      || E'          currency = excluded.currency, updated_at = excluded.updated_at;\n'
      || E'    get diagnostics v_pruned = row_count;\n'
      || E'    return jsonb_build_object(''published'', true, ''kind'', p_kind, ''domain'', v_domain, ''table'', ''item_costs'',\n'
      || E'                              ''report_date'', v_date, ''upserted'', v_pruned);\n'
      || E'  end if;\n'
      || E'  v_summary := p_payload -> ''summary'';\n']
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
  if position('item_costs' in v_src) > 0 then
    raise exception 'guard: item_costs already present in the live function body';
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
  -- item_costs في الجسم الجديد: النوع في case المجال وفي فرع الفحص، والمصدر edari_item_costs، والجدول مرتين = 6.
  if v_src is distinct from v_new
     or (length(v_src) - length(replace(v_src, 'item_costs', ''))) / length('item_costs') <> 6 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

-- نص إشعار التكلفة: المصدر صار الإداري. الحارس يرفض أي نص غير المتوقع حرفياً.
do $$
declare
  c_old constant text := E'\nbegin\n  perform public.notify_telegram(''item_costs'', ''🧮 تحدّثت تكاليف المواد من الأمين'', ''costs'', 720);\n  return null;\nend;\n';
  c_new constant text := E'\nbegin\n  perform public.notify_telegram(''item_costs'', ''🧮 تحدّثت تكاليف المواد'', ''costs'', 720);\n  return null;\nend;\n';
  v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.tg_notify_item_costs()'::regprocedure;
  if v_src is distinct from c_old then
    raise exception 'guard: tg_notify_item_costs body is not the expected text';
  end if;
  execute format('create or replace function public.tg_notify_item_costs() returns trigger language plpgsql security definer set search_path = public as %L', c_new);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.tg_notify_item_costs()'::regprocedure;
  if v_src is distinct from c_new then raise exception 'check: tg_notify_item_costs not updated'; end if;
end $$;

-- الصلاحيات كما في 37 و39 و49 (create or replace يحفظها؛ تُعاد صراحة للوضوح).
revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;
revoke execute on function public.tg_notify_item_costs() from public, anon, authenticated;

select set_config('ozk.migration51_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261214120000', 'edari_item_costs', array['-- applied from supabase/proposed/51-edari-item-costs.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
