-- Migration 46: تبديل مصدر مجال قراءة إلى الإداري بقرار المالك، بلا شرط مطابقة مع الأمين (قرار المالك 2026-12-13).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، بعد 32 و38.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← عمود ← دالة الطلب ← تعديل الحسم ← تحقق ← تسجيل ← commit.
--
-- لماذا: قرار المالك 2026-12-13 10:17Z: «أوقف أعمال المطابقة بين الأمين والإداري. لم يعد مطلوباً أن تتطابق بيانات
-- البرنامجين. اعتمد الإداري مصدراً أساسياً وحيداً لبيانات الموقع». شرط 38 (فترة ظل بلا أي فرق + نتيجة نظيفة حديثة)
-- يقيس تطابق الإداري مع الأمين، فلا يمكن أن يُستوفى بعد أن صار الاختلاف مقبولاً.
--
-- ما يتغيّر (ولا شيء غيره):
--   1. عمود اختياري accounting_provider_switch_requests.owner_waiver (نص السبب)؛ الطلبات القائمة كلها null.
--   2. دالة للمالك وحده accounting_provider_request_owner_cutover(domain, to_primary, cutover_at, reason):
--      * مجالات القراءة الستة فقط: site, items_prices_read, stock, receivables, supabase_sync, reports_profit.
--        لا كتابة (prices_write) ولا مُصدِر (طباعة/أرشفة/تيليغرام) ولا invoices.
--      * إلى edari من ameen (بموعد تحويل لا يسبق الآن)، أو إلى ameen من edari (رجوع يدوي بقرار المالك، بلا موعد).
--      * سبب مكتوب 10 أحرف على الأقل، يُحفظ في الطلب وفي سجل الأوضاع (عبر request_id).
--   3. accounting_provider_resolve_switch: لطلب يحمل owner_waiver فقط، يُتخطّى شرط الظل (38) عند الانتقال إلى الإداري
--      وشرط دليل التراجع المحاسبي عند الرجوع إلى الأمين. مجالات القراءة لا تكتب شيئاً في أي برنامج: المصدر يحدد ما
--      يُعرض في الموقع فقط. كل الشروط الأخرى باقية كما هي: الحسم من العامل لا من الطالب، قراءة الإداري موثّقة
--      (edari_read_verified)، موعد التحويل، لا قفل كتابة ولا دفعة غير محسومة ولا إصدار جارٍ، والسجل في
--      accounting_provider_modes_audit. الطلبات العادية (request_switch) تُحسم بالشروط نفسها بلا أي تغيير.
-- لا تغيّر صلاحيات الحسم ولا مالكه (create or replace يحفظهما)، ولا أوضاع المجالات (التبديل نفسه طلب منفصل بعد التطبيق).
-- العودة: 46-owner-source-cutover-rollback.sql (يعيد نص 38 حرفياً؛ يرفض ما دام طلب بتنازل معلّقاً).

begin;

do $$
declare
  v_def text;
  q text := chr(39);
begin
  if current_setting('ozk.migration46_rollback_ran', true) = 'yes' then
    raise exception 'migration 46 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regprocedure('public.accounting_provider_resolve_switch(bigint)') is null then
    raise exception 'migration 46 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_provider_shadow_min_days()') is null then
    raise exception 'migration 46 guard: migration 38 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213120000') then
    raise exception 'migration 46 guard: version 20261213120000 already registered';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'accounting_provider_switch_requests' and column_name = 'owner_waiver') then
    raise exception 'migration 46 guard: column owner_waiver already exists';
  end if;
  if to_regprocedure('public.accounting_provider_request_owner_cutover(text,text,timestamptz,text)') is not null then
    raise exception 'migration 46 guard: function already exists';
  end if;
  v_def := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  if (length(v_def) - length(replace(v_def, '    elsif cur.shadow_provider is distinct from ' || q || 'edari' || q || ' or cur.shadow_since > now() - pg_catalog.make_interval(', '')))
       / length('    elsif cur.shadow_provider is distinct from ' || q || 'edari' || q || ' or cur.shadow_since > now() - pg_catalog.make_interval(') <> 1
     or (length(v_def) - length(replace(v_def, '  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || chr(10), '')))
       / length('  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || chr(10)) <> 1
     or position('owner_waiver' in v_def) > 0 then
    raise exception 'migration 46 guard: accounting_provider_resolve_switch is not the migration 38 text';
  end if;
end $$;

alter table public.accounting_provider_switch_requests add column owner_waiver text
  check (owner_waiver is null or length(btrim(owner_waiver)) between 10 and 300);
comment on column public.accounting_provider_switch_requests.owner_waiver is
  'Owner-declared source switch for a read domain without Ameen parity (owner decision 2026-12-13; migration 46): the written reason. Null for every ordinary request.';

create function public.accounting_provider_request_owner_cutover(p_domain text, p_to_primary text, p_cutover_at timestamptz default null, p_reason text default '')
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := public.accounting_provider_assert_owner();
  v_cur public.accounting_provider_modes;
  v_id bigint;
begin
  if p_domain is null or p_domain not in ('site', 'items_prices_read', 'stock', 'receivables', 'supabase_sync', 'reports_profit') then
    raise exception 'owner_cutover_domain_not_allowed: read domains only (site, items_prices_read, stock, receivables, supabase_sync, reports_profit)' using errcode = '22023';
  end if;
  select * into v_cur from public.accounting_provider_modes where domain = p_domain;
  if not found then raise exception 'unknown_domain'; end if;
  if v_cur.kind <> 'read' then raise exception 'owner_cutover_domain_not_allowed: % is not a read domain', p_domain using errcode = '22023'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 10 then
    raise exception 'owner_cutover_reason_required: a written reason of at least 10 characters' using errcode = '22023';
  end if;
  if p_to_primary = 'edari' then
    if v_cur.primary_provider <> 'ameen' then raise exception 'owner_cutover_not_on_ameen: % is on %', p_domain, v_cur.primary_provider using errcode = '22023'; end if;
    if p_cutover_at is null or p_cutover_at < now() then
      raise exception 'cutover_required: edari needs a cutover_at not in the past' using errcode = '22023';
    end if;
  elsif p_to_primary = 'ameen' then
    if v_cur.primary_provider <> 'edari' then raise exception 'owner_cutover_not_on_edari: % is on %', p_domain, v_cur.primary_provider using errcode = '22023'; end if;
    if p_cutover_at is not null then raise exception 'cutover_only_for_edari' using errcode = '22023'; end if;
  else
    raise exception 'owner_cutover_target_invalid: edari or ameen only' using errcode = '22023';
  end if;
  insert into public.accounting_provider_switch_requests (domain, to_primary, to_shadow, cutover_at, note, owner_waiver, requested_by_uid, requested_by_email)
  values (p_domain, p_to_primary, null, p_cutover_at, left('owner cutover without parity: ' || btrim(p_reason), 300), left(btrim(p_reason), 300), auth.uid(), v_email)
  returning id into v_id;
  return v_id;
end; $$;
comment on function public.accounting_provider_request_owner_cutover(text, text, timestamptz, text) is
  'Owner-only: request a read-domain source switch (ameen->edari or edari->ameen) without the shadow-parity / rollback-evidence conditions. Resolved by the worker like any request (migration 46).';
revoke all on function public.accounting_provider_request_owner_cutover(text, text, timestamptz, text) from public, anon, authenticated, service_role;
grant execute on function public.accounting_provider_request_owner_cutover(text, text, timestamptz, text) to authenticated;

do $$
declare
  v_def text := pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);
  v_new text;
  q text := chr(39);
  nl text := chr(10);
begin
  v_new := replace(v_def,
    '    elsif cur.shadow_provider is distinct from ' || q || 'edari' || q || ' or cur.shadow_since > now() - pg_catalog.make_interval(',
    '    elsif r.owner_waiver is not null then' || nl
    || '      -- 46: تبديل مجال قراءة بقرار المالك المكتوب (accounting_provider_request_owner_cutover): لا شرط مطابقة مع الأمين.' || nl
    || '      null;' || nl
    || '    elsif cur.shadow_provider is distinct from ' || q || 'edari' || q || ' or cur.shadow_since > now() - pg_catalog.make_interval(');
  v_new := replace(v_new,
    '  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || nl,
    '  -- 46: رجوع مجال قراءة بقرار المالك المكتوب لا يحتاج دليل تراجع محاسبي (لا كتابة فيه).' || nl
    || '  if r.to_primary = ' || q || 'ameen' || q || ' and cur.kind <> ' || q || 'emitter' || q || ' and r.owner_waiver is null' || nl);
  if v_new = v_def
     or (length(v_new) - length(replace(v_new, 'r.owner_waiver is', ''))) / length('r.owner_waiver is') <> 2
     or array_length(string_to_array(v_new, nl), 1) <> array_length(string_to_array(v_def, nl), 1) + 4 then
    raise exception 'migration 46: resolve_switch rewrite did not verify';
  end if;
  execute v_new;
end $$;

do $$
begin
  if position('r.owner_waiver is not null' in pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure)) = 0 then
    raise exception 'migration 46: verify failed after apply';
  end if;
  if has_function_privilege('anon', 'public.accounting_provider_request_owner_cutover(text,text,timestamptz,text)', 'execute')
     or has_function_privilege('service_role', 'public.accounting_provider_request_owner_cutover(text,text,timestamptz,text)', 'execute') then
    raise exception 'migration 46: request function must not be callable by anon or service_role';
  end if;
end $$;

select set_config('ozk.migration46_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213120000', 'owner_source_cutover', array['-- applied from supabase/proposed/46-owner-source-cutover.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
