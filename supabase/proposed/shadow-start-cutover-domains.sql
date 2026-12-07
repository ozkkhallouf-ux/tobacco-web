-- بدء ظل الإداري الرسمي لمجالات القطع الثلاثة: invoices وsupabase_sync وreports_profit — ملف لصق للمالك.
-- الحالة: **مقترح، غير مُنفَّذ**. ليس هجرة. نسخة من shadow-start-read-domains.sql حرفياً (الحراس، الهوية،
-- طلبات المالك بدالة 32، والحسم للعامل) بقائمة مجالات مختلفة فقط.
--
-- لماذا ملف مستقل: هذه المجالات لا يغطيها عامل الظل الدوري. دليلها يسجّله
-- accounting-provider/workers/edari-cutover-evidence.js من مطابقة القطع (المستندات والصناديق والأرباح)،
-- وبلا ظل إداري عليها ترفض القاعدة ذلك التسجيل (domain_has_no_shadow) ولا يمكن تبديلها أبداً.
-- المُصدِرات (الطباعة والأرشفة) لا ظل لها وتتبع الفواتير. الإيقاف: shadow-stop-cutover-domains.sql.
--
-- بعد اللصق: آخر نتيجة تعرض أرقام الطلبات وأمر الحسم على الجهاز (العامل).

begin;

do $$
declare
  v_domains constant text[] := array['invoices', 'supabase_sync', 'reports_profit'];
  v_owner_email constant text := 'ozkkhallouf@gmail.com';
  v_access public.accounting_provider_edari_access;
  v_owner record;
  v_count integer;
  m record;
  d text;
  v_ids text := '';
begin
  if to_regprocedure('public.accounting_provider_request_switch(text,text,text,timestamptz,text)') is null then
    raise exception 'shadow start guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'shadow start guard: migration 33 (worker isolation) is not applied';
  end if;
  if not exists (select 1 from public.accounting_provider_workers) then
    raise exception 'shadow start guard: no accounting worker is registered (migration 34); nobody could resolve the requests';
  end if;
  select * into v_access from public.accounting_provider_edari_access where id;
  if not coalesce(v_access.read_verified, false) then
    raise exception 'shadow start guard: Edari official read access is not verified (accounting_provider_edari_access.read_verified = false)';
  end if;

  perform 1 from public.accounting_provider_modes where domain = any (v_domains) order by domain for share;
  for m in select * from public.accounting_provider_modes where domain = any (v_domains) order by domain loop
    if m.primary_provider is distinct from 'ameen' then
      raise exception 'shadow start guard: % primary is % (must stay ameen)', m.domain, m.primary_provider;
    end if;
    if m.shadow_provider is not null then
      raise exception 'shadow start guard: % already has shadow % (nothing to start)', m.domain, m.shadow_provider;
    end if;
  end loop;
  select count(*) into v_count from public.accounting_provider_modes where domain = any (v_domains);
  if v_count <> cardinality(v_domains) then raise exception 'shadow start guard: domain rows missing'; end if;
  if exists (select 1 from public.accounting_write_leases l where l.domain = any (v_domains)) then
    raise exception 'shadow start guard: a write lease is held on a read domain';
  end if;
  if exists (select 1 from public.accounting_write_batches b where b.domain = any (v_domains) and b.status in ('started', 'in_doubt', 'mismatch')) then
    raise exception 'shadow start guard: an unresolved write batch exists on a read domain';
  end if;
  if exists (select 1 from public.accounting_provider_switch_requests r where r.domain = any (v_domains) and r.status = 'pending') then
    raise exception 'shadow start guard: a switch request is already pending on a read domain (cancel or resolve it first)';
  end if;

  select count(*) into v_count from auth.users u where lower(u.email) = v_owner_email;
  if v_count <> 1 then raise exception 'shadow start guard: expected exactly one owner account, found %', v_count; end if;
  select u.id, u.email, u.raw_app_meta_data into v_owner from auth.users u where lower(u.email) = v_owner_email;
  if lower(coalesce(v_owner.raw_app_meta_data ->> 'role', '')) <> 'owner' then
    raise exception 'shadow start guard: the owner account does not have the owner role';
  end if;

  -- هوية المالك لهذه المعاملة وحدها (is_local = true).
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_owner.id, 'email', v_owner.email, 'role', 'authenticated', 'app_metadata', v_owner.raw_app_meta_data)::text, true);
  foreach d in array v_domains loop
    v_ids := v_ids || public.accounting_provider_request_switch(d, 'ameen', 'edari', null,
      'official read shadow (phase A): primary stays ameen, shadow edari')::text || ' ';
  end loop;
  perform set_config('request.jwt.claims', '', true);
  raise notice 'shadow start: requests %', btrim(v_ids);
end $$;

commit;

-- النتيجة: الطلبات المعلّقة الثلاثة، وأمر الحسم على الجهاز (العامل).
select r.id, r.domain, r.to_primary, r.to_shadow, r.status,
       '.\tools\edari-read\run-edari-shadow.ps1 -ResolveSwitchRequestIds '
         || (select string_agg(x.id::text, ',' order by x.id) from public.accounting_provider_switch_requests x
              where x.status = 'pending' and x.domain in ('invoices', 'supabase_sync', 'reports_profit')) as next_step_on_device
  from public.accounting_provider_switch_requests r
 where r.status = 'pending' and r.domain in ('invoices', 'supabase_sync', 'reports_profit')
 order by r.id;
