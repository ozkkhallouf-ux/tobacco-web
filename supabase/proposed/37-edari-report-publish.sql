-- Migration 37: نشر تقارير الموقع من الإداري بحساب عامل المحاسبة (المرحلة A للتحويل من الأمين).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد 32 و33 و34 و36.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة ← منح ← توسيع قائمة العامل ← تسجيل ← commit.
--
-- لماذا: عامل المحاسبة معزول (33) فلا يكتب في inventory_reports ولا daily_movement_reports. بعد أن يبدّل المالك
-- مجالاً إلى الإداري يجب أن تصل تقارير الإداري إلى الجداول نفسها التي يقرؤها الموقع والبوت ومشغّلات تيليغرام اليوم،
-- بالشكل نفسه، فلا يتغيّر عندها شيء. هذه الدالة هي الباب الوحيد لذلك، ولا تكتب إلا:
--   * للعامل المسجّل وحده (accounting_provider_assert_worker)،
--   * ووسيلة قراءة الإداري الرسمية متحقق منها (accounting_provider_edari_access.read_verified)،
--   * والمجال المطلوب أساسيّه الإداري فعلاً وقد حلّ موعد تحويله (accounting_provider_modes، قفل مشاركة على السطر
--     فلا يُحسم تبديل معاكس أثناء الكتابة).
--
-- الأنواع (p_kind) ← المجال (p_domain) ← الهدف، كما تكتبه سكربتات الأمين اليوم حرفياً:
--   stock              ← stock          ← inventory_reports  source=ameen_sql_agent          (ameen-sync-agent.ps1)
--   balances           ← receivables    ← inventory_reports  source=ameen_customer_balances  (ameen-sync-agent.ps1)
--   customer_invoices  ← receivables    ← inventory_reports  source=ameen_customer_invoices  (push-customer-invoices.ps1، v2)
--                                          + حذف ما أقدم من يومين لهذا المصدر كما يفعل سكربت الأمين بعد كل رفع
--   customer_movements ← receivables    ← inventory_reports  source=ameen_customer_movements (push-customer-movements.ps1)
--                                          كشف الحساب الرسمي في الموقع؛ + حذف ما أقدم من يومين كسكربت الأمين
--   daily_movement     ← supabase_sync  ← daily_movement_reports (report_date, payload)       (push-daily-movement.ps1)
--   daily_profit       ← reports_profit ← inventory_reports  source=ameen_daily_profit، upsert على الفهرس الجزئي
--                                          inventory_reports_ameen_daily_profit_date_uidx كما upsert_ameen_daily_profit
--
-- الوسم: المصدر (source) لا يتغيّر عمداً، فالموقع والبوت ومشغّلات الإشعار (trg_notify_* ومنع التكرار مرة لكل
-- تاريخ في 19/20) تعمل بلا تعديل. الإداري يُعرف من: created_by = معرّف العامل، و"provider":"edari" تفرضه الدالة
-- نفسها داخل summary (أو داخل payload للحركة اليومية)، فلا يستطيع العامل أن يكتب صفاً يُقرأ على أنه من الأمين.
-- صفوف الأمين القديمة بلا provider.
--
-- ما يتغيّر: دالة كتابة واحدة + سطر واحد في قائمة مسارات العامل المسموحة (حارس 33/36 يُعاد إنشاؤه بالقائمة نفسها
-- زائد هذا المسار: 14). لا يغيّر أوضاع المجالات، ولا وسيلة الإداري، ولا صلاحية أي جدول، ولا يمسّ دوال الأمين.

begin;

do $$
declare
  v_paths text;
begin
  if current_setting('ozk.migration37_rollback_ran', true) = 'yes' then
    raise exception 'migration 37 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regprocedure('public.accounting_provider_assert_worker()') is null or to_regclass('public.accounting_provider_modes') is null
     or to_regclass('public.accounting_provider_edari_access') is null then
    raise exception 'migration 37 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'migration 37 guard: migration 33 is not applied';
  end if;
  if to_regprocedure('public.accounting_edari_price_feed()') is null
     or not exists (select 1 from supabase_migrations.schema_migrations where version = '20261202140000') then
    raise exception 'migration 37 guard: migration 36 is not applied';
  end if;
  if to_regclass('public.inventory_reports') is null or to_regclass('public.daily_movement_reports') is null then
    raise exception 'migration 37 guard: report tables missing';
  end if;
  if to_regclass('public.inventory_reports_ameen_daily_profit_date_uidx') is null then
    raise exception 'migration 37 guard: unique index inventory_reports_ameen_daily_profit_date_uidx missing';
  end if;
  if to_regprocedure('public.accounting_edari_publish_report(text,text,jsonb)') is not null then
    raise exception 'migration 37 guard: function already exists';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261205200000') then
    raise exception 'migration 37 guard: version 20261205200000 already registered';
  end if;
  -- الحارس يُعاد إنشاؤه بقائمة حرفية: يجب أن تكون القائمة الحالية قائمة 36 بالضبط، وإلا فقد أضافت هجرة أخرى مساراً
  -- سيُحذف هنا بصمت.
  select string_agg(m[1], ',' order by n) into v_paths
    from pg_proc p, regexp_matches(p.prosrc, '(/rpc/[a-z_]+)', 'g') with ordinality as t(m, n)
   where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if v_paths is distinct from '/rpc/accounting_provider_resolve_switch,/rpc/accounting_provider_report_status,/rpc/accounting_shadow_record_run,/rpc/accounting_provider_record_rollback_check,/rpc/accounting_provider_acquire_write_lease,/rpc/accounting_provider_release_write_lease,/rpc/accounting_write_batch_begin,/rpc/accounting_write_batch_finish,/rpc/accounting_emitter_claim,/rpc/accounting_emitter_begin_effect,/rpc/accounting_emitter_finish,/rpc/accounting_reprint_authorize,/rpc/accounting_edari_price_feed' then
    raise exception 'migration 37 guard: worker request guard is not the migration 36 list (found %)', coalesce(v_paths, '-');
  end if;
end $$;

create function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid;
  v_access public.accounting_provider_edari_access;
  m public.accounting_provider_modes;
  v_domain text;
  v_source text;
  v_date date;
  v_today date := (now() at time zone 'Asia/Damascus')::date;
  v_summary jsonb;
  v_items jsonb;
  v_body jsonb;
  v_id text;
  v_pruned integer := 0;
begin
  perform public.accounting_provider_assert_worker();
  v_uid := auth.uid();

  v_domain := case p_kind
    when 'stock' then 'stock'
    when 'balances' then 'receivables'
    when 'customer_invoices' then 'receivables'
    when 'customer_movements' then 'receivables'
    when 'daily_movement' then 'supabase_sync'
    when 'daily_profit' then 'reports_profit'
  end;
  if v_domain is null then raise exception 'unknown_kind' using errcode = '22023'; end if;
  if p_domain is distinct from v_domain then
    raise exception 'kind_domain_mismatch: % belongs to %', p_kind, v_domain using errcode = '22023';
  end if;

  -- وسيلة القراءة الرسمية أولاً، ثم المجال بقفل مشاركة (ترتيب 32 نفسه: الأوضاع قبل أي كتابة).
  select * into v_access from public.accounting_provider_edari_access where id;
  if not coalesce(v_access.read_verified, false) then
    raise exception 'edari_read_unverified' using errcode = '42501';
  end if;
  select * into m from public.accounting_provider_modes where domain = v_domain for share;
  if not found then raise exception 'unknown_domain' using errcode = '22023'; end if;
  if m.primary_provider is distinct from 'edari' then
    raise exception 'domain_not_edari: % primary is %', v_domain, m.primary_provider using errcode = '42501';
  end if;
  if m.cutover_at is null or m.cutover_at > now() then
    raise exception 'before_cutover: %', v_domain using errcode = '42501';
  end if;

  -- شكل أدنى: كائن، تاريخ تقرير صالح قريب، وحجم معقول.
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'bad_payload: not an object' using errcode = '22023'; end if;
  if octet_length(p_payload::text) > 20971520 then raise exception 'bad_payload: larger than 20 MB' using errcode = '22023'; end if;
  if coalesce(p_payload ->> 'report_date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'bad_payload: report_date must be YYYY-MM-DD' using errcode = '22023';
  end if;
  v_date := (p_payload ->> 'report_date')::date;
  if v_date > v_today + 1 or v_date < v_today - 7 then
    raise exception 'bad_payload: report_date % out of range', v_date using errcode = '22023';
  end if;

  if p_kind = 'daily_movement' then
    v_body := p_payload -> 'payload';
    if jsonb_typeof(v_body) is distinct from 'object' or v_body ->> 'date' is distinct from to_char(v_date, 'YYYY-MM-DD')
       or jsonb_typeof(v_body -> 'cashboxes') is distinct from 'array' or jsonb_typeof(v_body -> 'payments') is distinct from 'array' then
      raise exception 'bad_payload: daily movement needs payload {date = report_date, cashboxes[], payments[]}' using errcode = '22023';
    end if;
    insert into public.daily_movement_reports (report_date, payload)
    values (v_date, v_body || jsonb_build_object('provider', 'edari'))
    returning id::text into v_id;
    return jsonb_build_object('published', true, 'kind', p_kind, 'domain', v_domain, 'table', 'daily_movement_reports',
                              'report_date', v_date, 'id', v_id);
  end if;

  v_summary := p_payload -> 'summary';
  v_items := coalesce(p_payload -> 'items', '[]'::jsonb);
  if jsonb_typeof(v_summary) is distinct from 'object' then raise exception 'bad_payload: summary must be an object' using errcode = '22023'; end if;
  if jsonb_typeof(v_items) is distinct from 'array' then raise exception 'bad_payload: items must be an array' using errcode = '22023'; end if;

  v_source := case p_kind
    when 'stock' then 'ameen_sql_agent'
    when 'balances' then 'ameen_customer_balances'
    when 'customer_invoices' then 'ameen_customer_invoices'
    when 'customer_movements' then 'ameen_customer_movements'
    when 'daily_profit' then 'ameen_daily_profit'
  end;
  if p_kind in ('stock', 'balances') then
    -- كما يبنيها Build-InventoryReport / Build-CustomerBalanceReport: المصدر في الملخص، وتقرير بلا أصناف يُرفض هناك.
    if v_summary ->> 'source' is distinct from v_source then
      raise exception 'bad_payload: summary.source must be %', v_source using errcode = '22023';
    end if;
    if jsonb_array_length(v_items) = 0 or jsonb_typeof(v_items -> 0) <> 'object' or not (v_items -> 0 ? 'key') then
      raise exception 'bad_payload: % report needs items with key', p_kind using errcode = '22023';
    end if;
  elsif p_kind = 'customer_invoices' then
    if v_summary ->> 'payloadVersion' is distinct from '2' then
      raise exception 'bad_payload: customer invoices summary.payloadVersion must be 2' using errcode = '22023';
    end if;
  elsif p_kind = 'customer_movements' then
    -- كما يكتبه push-customer-movements.ps1: الفترة وبدايتها في الملخص، والعناصر كائنات زبائن بمصفوفة حركات.
    if jsonb_typeof(v_summary -> 'periodDays') is distinct from 'number' or coalesce(v_summary ->> 'fromDate', '') !~ '^\d{4}-\d{2}-\d{2}$' then
      raise exception 'bad_payload: customer movements summary needs periodDays and fromDate' using errcode = '22023';
    end if;
    if exists (select 1 from jsonb_array_elements(v_items) x
                where jsonb_typeof(x) <> 'object' or jsonb_typeof(x -> 'movements') is distinct from 'array') then
      raise exception 'bad_payload: customer movements items need movements[]' using errcode = '22023';
    end if;
  elsif p_kind = 'daily_profit' then
    if v_summary ->> 'report_date' is distinct from to_char(v_date, 'YYYY-MM-DD') or jsonb_typeof(v_summary -> 'net_profit') is distinct from 'number'
       or jsonb_typeof(v_summary -> 'sales_gross') is distinct from 'number' then
      raise exception 'bad_payload: daily profit summary needs report_date = report_date, sales_gross and net_profit' using errcode = '22023';
    end if;
  end if;
  v_summary := v_summary || jsonb_build_object('provider', 'edari');

  if p_kind = 'daily_profit' then
    -- upsert ذرّي على الفهرس الجزئي نفسه الذي يستعمله upsert_ameen_daily_profit: صف واحد لكل يوم.
    insert into public.inventory_reports (source, report_date, summary, items, created_by)
    values (v_source, v_date, v_summary, v_items, v_uid)
    on conflict (report_date) where source = 'ameen_daily_profit'
    do update set summary = excluded.summary, items = excluded.items, created_by = excluded.created_by, created_at = now()
    returning id::text into v_id;
  else
    insert into public.inventory_reports (report_date, source, summary, items, created_by)
    values (v_date, v_source, v_summary, v_items, v_uid)
    returning id::text into v_id;
  end if;

  if p_kind in ('customer_invoices', 'customer_movements') then
    -- الاحتفاظ نفسه في push-customer-invoices.ps1 وpush-customer-movements.ps1: تقارير المصدر الأقدم من يومين
    -- تُحذف بعد كل رفع.
    delete from public.inventory_reports where source = v_source and created_at < now() - interval '2 days';
    get diagnostics v_pruned = row_count;
  end if;

  return jsonb_build_object('published', true, 'kind', p_kind, 'domain', v_domain, 'table', 'inventory_reports',
                            'source', v_source, 'report_date', v_date, 'id', v_id, 'pruned', v_pruned);
end; $$;

revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

-- حارس 33 بقائمة 36 نفسها حرفياً + مسار الدالة الجديدة (14 مساراً).
create or replace function public.accounting_worker_request_guard()
returns void language plpgsql stable set search_path = '' as $$
declare
  v_claims jsonb;
  v_path text;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_claims := null;
  end;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_resolve_switch',
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_shadow_record_run',
      '/rpc/accounting_provider_record_rollback_check',
      '/rpc/accounting_provider_acquire_write_lease',
      '/rpc/accounting_provider_release_write_lease',
      '/rpc/accounting_write_batch_begin',
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_emitter_claim',
      '/rpc/accounting_emitter_begin_effect',
      '/rpc/accounting_emitter_finish',
      '/rpc/accounting_reprint_authorize',
      '/rpc/accounting_edari_price_feed',
      '/rpc/accounting_edari_publish_report']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $$;

select set_config('ozk.migration37_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261205200000', 'accounting_edari_publish_report', array['-- applied from supabase/proposed/37-edari-report-publish.sql (atomic paste)']);

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
