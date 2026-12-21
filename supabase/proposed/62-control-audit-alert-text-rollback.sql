-- تراجع Migration 62: يعيد control_ingest_audit_events إلى نسخة 52 حرفياً (العنوان «فاتورة N: <رمز النوع>»).
-- لا يمسّ الأحداث ولا الطابور ولا الإعدادات. العامل الأحدث يبقى يرسل e.alert فتتجاهله النسخة القديمة.
begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261221150000') then
    raise exception 'rollback 62 refused: migration 62 (20261221150000) is not registered';
  end if;
end $$;

create or replace function public.control_ingest_audit_events(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare e jsonb; v_id bigint; n_in integer := 0; n_dup integer := 0; n_alert integer := 0; v_title text;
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
    v_title := case e ->> 'docKind' when 'invoice' then 'فاتورة' when 'voucher' then 'سند' when 'fx_rate' then 'سعر صرف' else 'إعداد' end
      || coalesce(' ' || nullif(e ->> 'docNumber', ''), '') || ': ' || (e ->> 'eventType');
    if public.control_enqueue_alert('audit:' || (e ->> 'eventKey'), 'audit', e ->> 'severity', v_title,
         coalesce(e ->> 'partyName', ''), jsonb_build_object('eventId', v_id, 'docKey', e ->> 'docKey')) then
      n_alert := n_alert + 1;
    end if;
    v_id := null;
  end loop;
  return jsonb_build_object('inserted', n_in, 'duplicates', n_dup, 'alertsQueued', n_alert);
end; $$;
revoke all on function public.control_ingest_audit_events(jsonb) from public;

delete from supabase_migrations.schema_migrations where version = '20261221150000';

commit;
