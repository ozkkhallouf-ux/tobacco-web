-- Migration 44: مطالبة وبدء أثر في استدعاء واحد (accounting_emitter_claim_begin) لتقليل زمن الطباعة التلقائية.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- لماذا: كل طلب REST إلى Supabase يكلّف ≈0.45 ث حتى على اتصال دافئ، والمطالبة اليوم طلبان متتاليان
-- (accounting_emitter_claim ثم accounting_emitter_begin_effect) ≈1.7 ث في قياس الطباعة الحي 12/12.
--
-- ما يفعله (لا يغيّر أي منطق قائم): دالة جديدة تستدعي الدالتين القائمتين نفسيهما بالترتيب نفسه داخل معاملة واحدة.
--   * لا نسخ للمنطق: قواعد الأوضاع والمنقول والتاريخي وما قبل التحويل والمفتاح المحاسبي والمطالبة الحصرية ومنع
--     إعطاء emit=true مرتين وفحص الوضع عند البدء كلها في الدالتين الأصليتين كما هي، فلا انحراف ممكن بينهما.
--   * الذرّية: كل شيء في معاملة واحدة. فشل أي جزء يتراجع كله (لا مطالبة معلّقة بلا بدء بسبب انقطاع بين الطلبين).
--     مطالبة تُمنح ثم يرفض البدء (مجال أُطفئ أو مزوّد تغيّر) تُحرَّر كما تفعل begin_effect اليوم.
--   * الردّ: {emit, reason, claim, begin}. emit=true فقط حين claim.emit وbegin.go كلاهما صحيح، وreason = سبب المطالبة؛
--     وإلا emit=false وreason = سبب الرفض (من المطالبة، أو من البدء إن رفض). claim وbegin كاملان لوضع observe.
--   * لا finish ولا reconcile ولا أي جدول ولا أي وضع يُمسّ. الدالتان الأصليتان تبقيان وتعملان كما هما (احتياط العميل).
--   * الحارس 33/37: يُضاف مسار الدالة الجديدة وحده إلى قائمة العامل (الجسم الحي نفسه بتغيير سطر واحد).
--
-- العميل لا يستعملها إلا بإعداد صريح (ledgerMergedClaim في config الطباعة)، وإن غابت أو رُفضت يعود تلقائياً للطلبين.
-- التراجع: 44-emitter-claim-begin-rollback.sql.

begin;

do $$
declare
  c_line constant text := E'      ''/rpc/accounting_emitter_claim'',\n';
  v_src text;
begin
  if current_setting('ozk.migration44_rollback_ran', true) = 'yes' then
    raise exception 'migration 44 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261205200000') then
    raise exception 'migration 44 guard: migration 37 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261212201500') then
    raise exception 'migration 44 guard: version 20261212201500 already registered';
  end if;
  if to_regprocedure('public.accounting_emitter_claim(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)') is null
     or to_regprocedure('public.accounting_emitter_begin_effect(text,text,text,text,text)') is null then
    raise exception 'migration 44 guard: migration 32 emitter functions missing';
  end if;
  if to_regprocedure('public.accounting_emitter_claim_begin(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)') is not null then
    raise exception 'migration 44 guard: function already exists';
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if (length(v_src) - length(replace(v_src, c_line, ''))) / length(c_line) <> 1 or position('accounting_emitter_claim_begin' in v_src) > 0 then
    raise exception 'migration 44 guard: expected exactly one claim path and no claim_begin path in the live worker guard';
  end if;
end $$;

create function public.accounting_emitter_claim_begin(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_doc_key text, p_doc_date date,
  p_created_at timestamptz, p_migrated boolean, p_token text, p_fingerprint text default null, p_stale_seconds integer default 900
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c jsonb;
  b jsonb;
  v_go boolean;
begin
  perform public.accounting_provider_assert_worker();
  c := public.accounting_emitter_claim(p_emitter, p_provider, p_doc_type, p_doc_id, p_doc_key, p_doc_date,
                                       p_created_at, p_migrated, p_token, p_fingerprint, p_stale_seconds);
  if not coalesce((c ->> 'emit')::boolean, false) then
    return jsonb_build_object('emit', false, 'reason', c ->> 'reason', 'claim', c, 'begin', null);
  end if;
  b := public.accounting_emitter_begin_effect(p_emitter, p_provider, p_doc_type, p_doc_id, p_token);
  v_go := coalesce((b ->> 'go')::boolean, false);
  return jsonb_build_object('emit', v_go, 'reason', case when v_go then c ->> 'reason' else b ->> 'reason' end, 'claim', c, 'begin', b);
end; $$;

revoke all on function public.accounting_emitter_claim_begin(text, text, text, text, text, date, timestamptz, boolean, text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.accounting_emitter_claim_begin(text, text, text, text, text, date, timestamptz, boolean, text, text, integer)
  to authenticated;

-- الحارس: الجسم الحي نفسه بإضافة مسار الدالة الجديدة بعد مسار المطالبة (سطر واحد).
do $$
declare
  c_line constant text := E'      ''/rpc/accounting_emitter_claim'',\n';
  v_src text;
  v_new text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  v_new := replace(v_src, c_line, c_line || E'      ''/rpc/accounting_emitter_claim_begin'',\n');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_new);
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/accounting_emitter_claim_begin' in v_src) = 0 then
    raise exception 'check: the new guard does not carry the path';
  end if;
end $$;

select set_config('ozk.migration44_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261212201500', 'accounting_emitter_claim_begin', array['-- applied from supabase/proposed/44-emitter-claim-begin.sql (atomic paste)']);

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
