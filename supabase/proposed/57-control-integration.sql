-- Migration 57: منظومة الرقابة — التكامل بين المشاريع (قراءة فقط).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة (53 اختيارية: بدونها لا مخالفات في ربط الوثيقة).
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه (دوال للمالك فقط، بلا جداول ولا كتابة):
--   control_alerts_feed(status, limit)  طابور التنبيهات الموحّد (control_alert_outbox) مرتباً بالخطورة،
--                                       مع العدّ لكل مجال × خطورة × حالة وحالة الإرسال (مطفأ/مفعّل).
--   control_doc_links(doc_key)          الوثيقة الواحدة عبر المشاريع: أحداث سجل الرقابة + مخالفات البيع
--                                       (بتصنيفها الفعلي بعد الاستثناءات) — أساس ربط «تعديل ↔ مخالفة ↔ ربح».
--
-- الأولويات الموحّدة والزبون من كل الزوايا تُحسب في src/control-integration.js فوق هذه الدوال ودوال 53–56.
-- ما لا يمسّه: أي جدول، الطابور (قراءة فقط؛ لا تغيير حالة ولا إرسال)، الإداري، الأمين، تيليغرام.
-- العودة: 57-control-integration-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 57 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217170000') then
    raise exception 'migration 57 guard: version 20261217170000 already registered';
  end if;
  if to_regprocedure('public.control_alerts_feed(text, integer)') is not null then
    raise exception 'migration 57 guard: control_alerts_feed already exists';
  end if;
end $$;

create function public.control_alerts_feed(p_status text default 'pending', p_limit integer default 200)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_status text := coalesce(p_status, 'pending'); v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 500);
  s public.control_settings;
begin
  perform public.control_assert_owner();
  if v_status not in ('pending', 'sent', 'suppressed', 'all') then raise exception 'bad_status' using errcode = '22023'; end if;
  select * into s from public.control_settings where id;
  return jsonb_build_object(
    'alertsEnabled', coalesce(s.alerts_enabled, false),
    'minSeverity', s.min_alert_severity,
    'counts', coalesce((select jsonb_agg(jsonb_build_object('domain', domain, 'severity', severity, 'status', status, 'count', n) order by domain, severity, status)
                          from (select domain, severity, status, count(*) as n from public.control_alert_outbox group by domain, severity, status) c), '[]'::jsonb),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'dedupe_key', dedupe_key, 'domain', domain, 'severity', severity, 'title', title,
                          'body', body, 'ref', ref, 'status', status, 'created_at', created_at, 'processed_at', processed_at)
                          order by public.control_severity_rank(severity) desc, created_at desc, id desc)
                        from (select * from public.control_alert_outbox
                               where v_status = 'all' or status = v_status
                               order by public.control_severity_rank(severity) desc, created_at desc, id desc
                               limit v_limit) x), '[]'::jsonb)
  );
end; $$;

create function public.control_doc_links(p_doc_key text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_key text := btrim(coalesce(p_doc_key, '')); v_sales jsonb := '[]'::jsonb; v_has_sales boolean := false;
  v_from date; v_to date;
begin
  perform public.control_assert_owner();
  if length(v_key) not between 3 and 200 then raise exception 'bad_doc_key' using errcode = '22023'; end if;
  if to_regprocedure('public.control_sales_effective(jsonb)') is not null then
    v_has_sales := true;
    -- نطاق التاريخ من أسطر الوثيقة نفسها ⇒ لا مسح لكل المخالفات.
    execute 'select min(sale_date), max(sale_date) from public.control_sales_findings where doc_key = $1' into v_from, v_to using v_key;
    if v_from is not null then
      execute $q$select coalesce(jsonb_agg(jsonb_build_object('finding_key', (e.f).finding_key, 'finding_type', (e.f).finding_type,
                   'classification', (e.f).classification, 'effective_class', e.effective_class, 'severity', (e.f).severity,
                   'line_id', (e.f).line_id, 'item_id', (e.f).item_id, 'item_name', (e.f).item_name, 'sale_date', (e.f).sale_date,
                   'impact_usd', (e.f).impact_usd, 'reason', (e.f).reason, 'status', (e.f).status, 'review_status', e.review_status)
                   order by (e.f).impact_usd asc nulls last, (e.f).finding_key), '[]'::jsonb)
                 from public.control_sales_effective(jsonb_build_object('includeCleared', 'true', 'fromDay', $2::text, 'toDay', $3::text)) e
                where (e.f).doc_key = $1$q$
        into v_sales using v_key, v_from, v_to;
    end if;
  end if;
  return jsonb_build_object(
    'docKey', v_key,
    'salesAvailable', v_has_sales,
    'audit', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'severity', severity, 'doc_number', doc_number,
                 'doc_date', doc_date, 'detected_at', detected_at, 'impact_usd', impact_usd, 'tags', tags) order by detected_at, id)
               from public.control_audit_events where doc_key = v_key), '[]'::jsonb),
    'sales', v_sales
  );
end; $$;

insert into public.control_rpc_registry (proname) values ('control_alerts_feed'), ('control_doc_links');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217170000', 'control_integration', array['-- applied from supabase/proposed/57-control-integration.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
