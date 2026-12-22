-- المجالان الباقيان على الأمين (items_prices_read وsite) إلى الإداري — ملف لصق للمالك في SQL Editor.
-- الحالة: **مقترح، غير مُنفَّذ**. ليس هجرة. النسخة نفسها من owner-cutover-read-domains.sql بقائمة مجالين فقط؛ راجع شرحه.
-- لا يقرأ من المجالين أي ناشر اليوم، فالأثر إزالة آخر «أمين» من لوحة المصادر، لا تغيير في الأرقام.
-- بعد اللصق على OZK2026: run-edari-shadow.ps1 -ResolveSwitchRequestIds <الأرقام>، ثم primary = edari للمجالين في modes.json.

begin;

do $$
declare
  v_to constant text := 'edari';            -- 'edari' للنقل، 'ameen' للرجوع اليدوي
  v_domains constant text[] := array['items_prices_read', 'site'];
  v_reason constant text := 'قرار المالك 2026-12-22: الإداري المصدر المحاسبي التشغيلي الوحيد، ولا مجال يبقى على الأمين';
  v_owner_email constant text := 'ozkkhallouf@gmail.com';
  v_from text;
  v_owner record;
  v_count integer;
  m record;
  d text;
  v_ids text := '';
begin
  if v_to not in ('edari', 'ameen') then raise exception 'owner cutover guard: v_to must be edari or ameen'; end if;
  v_from := case v_to when 'edari' then 'ameen' else 'edari' end;
  if to_regprocedure('public.accounting_provider_request_owner_cutover(text,text,timestamptz,text)') is null then
    raise exception 'owner cutover guard: migration 46 is not applied';
  end if;
  if not exists (select 1 from public.accounting_provider_workers) then
    raise exception 'owner cutover guard: no accounting worker is registered; nobody could resolve the requests';
  end if;
  if v_to = 'edari' and not coalesce((select read_verified from public.accounting_provider_edari_access where id), false) then
    raise exception 'owner cutover guard: Edari official read access is not verified';
  end if;

  perform 1 from public.accounting_provider_modes where domain = any (v_domains) order by domain for share;
  select count(*) into v_count from public.accounting_provider_modes where domain = any (v_domains);
  if v_count <> cardinality(v_domains) then raise exception 'owner cutover guard: domain rows missing'; end if;
  for m in select * from public.accounting_provider_modes where domain = any (v_domains) order by domain loop
    if m.primary_provider is distinct from v_from then
      raise exception 'owner cutover guard: % primary is % (expected %)', m.domain, m.primary_provider, v_from;
    end if;
  end loop;
  if exists (select 1 from public.accounting_provider_switch_requests r where r.domain = any (v_domains) and r.status = 'pending') then
    raise exception 'owner cutover guard: a switch request is already pending on one of these domains (cancel or resolve it first)';
  end if;

  select count(*) into v_count from auth.users u where lower(u.email) = v_owner_email;
  if v_count <> 1 then raise exception 'owner cutover guard: expected exactly one owner account, found %', v_count; end if;
  select u.id, u.email, u.raw_app_meta_data into v_owner from auth.users u where lower(u.email) = v_owner_email;
  if lower(coalesce(v_owner.raw_app_meta_data ->> 'role', '')) <> 'owner' then
    raise exception 'owner cutover guard: the owner account does not have the owner role';
  end if;

  perform set_config('request.jwt.claims',
    json_build_object('sub', v_owner.id, 'email', v_owner.email, 'role', 'authenticated', 'app_metadata', v_owner.raw_app_meta_data)::text, true);
  foreach d in array v_domains loop
    v_ids := v_ids || public.accounting_provider_request_owner_cutover(d, v_to,
      case when v_to = 'edari' then now() + interval '2 minutes' end, v_reason)::text || ' ';
  end loop;
  perform set_config('request.jwt.claims', '', true);
  raise notice 'owner cutover: requests %', btrim(v_ids);
end $$;

commit;

-- النتيجة: الطلبات المعلّقة وأمر الحسم على الجهاز (العامل).
select r.id, r.domain, r.to_primary, r.cutover_at, r.status,
       '.\tools\edari-read\run-edari-shadow.ps1 -ResolveSwitchRequestIds '
         || (select string_agg(x.id::text, ',' order by x.id) from public.accounting_provider_switch_requests x
              where x.status = 'pending' and x.owner_waiver is not null) as next_step_on_device
  from public.accounting_provider_switch_requests r
 where r.status = 'pending' and r.owner_waiver is not null
 order by r.id;
