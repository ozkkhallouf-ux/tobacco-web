-- Migration 62: نص تنبيه سجل الرقابة بالعربية (ما أُضيف، ما حُذف، ما تغيّر) بدل «فاتورة 7363: line_removed».
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة. التطبيق بأمر منفصل من المالك فقط.
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما يغيّره: الدالة الداخلية control_ingest_audit_events وحدها — تأخذ عنوان التنبيه وجسمه من e.alert {title, body}
-- الذي يبنيه محرك الرقابة (src/control-audit-trail.js: alertText)، وإن غاب (عامل أقدم) عنواناً عربياً عاماً.
-- بقية سلوكها كما هو حرفياً: الإدراج، منع التكرار، الحد الأدنى للخطورة، المرجع.
-- ما لا يمسّه: الجداول، الأحداث المخزنة، الطابور الحالي، الإعدادات، cron، تيليغرام.
-- الحارس: جسم الدالة الحالي يجب أن يطابق نسخة 52 (md5 951dec1c5cb9434128ec9d412357cfa8) وإلا يتوقف بلا تغيير.
-- العودة: 62-control-audit-alert-text-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 62 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261221150000') then
    raise exception 'migration 62 guard: version 20261221150000 already registered';
  end if;
  if (select md5(prosrc) from pg_proc where oid = to_regprocedure('public.control_ingest_audit_events(jsonb)'))
     is distinct from '951dec1c5cb9434128ec9d412357cfa8' then
    raise exception 'migration 62 guard: control_ingest_audit_events differs from migration 52 — review before replacing';
  end if;
end $$;

create or replace function public.control_ingest_audit_events(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare e jsonb; v_id bigint; n_in integer := 0; n_dup integer := 0; n_alert integer := 0; v_title text; v_body text;
begin
  if jsonb_typeof(p_batch -> 'events') is distinct from 'array' or jsonb_array_length(p_batch -> 'events') > 500 then
    raise exception 'bad_batch: events[] (≤500) required' using errcode = '22023';
  end if;
  for e in select * from jsonb_array_elements(p_batch -> 'events') loop
    insert into public.control_audit_events (
      event_key, doc_kind, doc_key, doc_number, doc_date, party_id, party_name, event_type, tags, severity,
      from_version, to_version, from_hash, to_hash, changes, amount_usd, impact_usd, detected_at, occurred_at,
      occurred_evidence, window_from, window_to, actor, actor_evidence, evidence)
    values (
      e ->> 'eventKey', e ->> 'docKind', e ->> 'docKey', e ->> 'docNumber', nullif(e ->> 'docDate', '')::date,
      e ->> 'partyId', e ->> 'partyName', e ->> 'eventType',
      coalesce(array(select jsonb_array_elements_text(coalesce(e -> 'tags', '[]'::jsonb))), '{}'), e ->> 'severity',
      nullif(e ->> 'fromVersion', '')::integer, nullif(e ->> 'toVersion', '')::integer, e ->> 'fromHash', e ->> 'toHash',
      coalesce(e -> 'changes', '{}'::jsonb), nullif(e ->> 'amountUsd', '')::numeric, nullif(e ->> 'impactUsd', '')::numeric,
      (e ->> 'detectedAt')::timestamptz, nullif(e ->> 'occurredAt', '')::timestamptz,
      coalesce(e ->> 'occurredEvidence', 'not_available_in_source'),
      nullif(e ->> 'windowFrom', '')::timestamptz, nullif(e ->> 'windowTo', '')::timestamptz,
      nullif(e ->> 'actor', ''), coalesce(e ->> 'actorEvidence', 'not_available_in_source'), e -> 'evidence')
    on conflict (event_key) do nothing
    returning id into v_id;
    if v_id is null then n_dup := n_dup + 1; continue; end if;
    n_in := n_in + 1;
    -- نص عربي يبنيه محرك الرقابة (alertText): نوع الوثيقة كما في دفترها + ما أُضيف وما حُذف وما تغيّر.
    -- عامل أقدم بلا alert ⇒ عنوان عربي عام بدل رمز النوع الإنجليزي.
    v_title := nullif(btrim(case when jsonb_typeof(e -> 'alert' -> 'title') = 'string' then e -> 'alert' ->> 'title' end), '');
    v_body := case when jsonb_typeof(e -> 'alert' -> 'body') = 'string' then e -> 'alert' ->> 'body' end;
    if v_title is null then
      v_title := case e ->> 'docKind' when 'invoice' then 'فاتورة' when 'voucher' then 'سند' when 'fx_rate' then 'سعر صرف' else 'إعداد' end
        || coalesce(' ' || nullif(e ->> 'docNumber', ''), '') || ': '
        || case e ->> 'eventType' when 'created' then 'إنشاء' when 'deleted' then 'حذف' when 'line_removed' then 'حذف مادة'
             when 'line_added' then 'إضافة مادة' when 'qty_change' then 'تغيير كمية' when 'price_change' then 'تغيير سعر'
             else 'تعديل' end;
      v_body := coalesce(e ->> 'partyName', '');
    end if;
    if public.control_enqueue_alert('audit:' || (e ->> 'eventKey'), 'audit', e ->> 'severity', v_title,
         coalesce(v_body, ''), jsonb_build_object('eventId', v_id, 'docKey', e ->> 'docKey')) then
      n_alert := n_alert + 1;
    end if;
    v_id := null;
  end loop;
  return jsonb_build_object('inserted', n_in, 'duplicates', n_dup, 'alertsQueued', n_alert);
end; $$;
revoke all on function public.control_ingest_audit_events(jsonb) from public;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261221150000', 'control_audit_alert_text', array['-- applied from supabase/proposed/62-control-audit-alert-text.sql (atomic paste)']);

commit;
