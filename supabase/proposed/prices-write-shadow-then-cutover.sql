-- مجال كتابة الأسعار (prices_write): بدء ظل الإداري ثم التبديل إليه — ملف لصق للمالك في SQL Editor، على مرحلتين.
-- الحالة: **مقترح، غير مُنفَّذ**. ليس هجرة: لا ينشئ ولا يغيّر أي جدول أو دالة أو صلاحية.
-- قرار المالك 2026-12-10 01:57Z: التبديل بعد نجاح CI وCodex للـPR #480 ودمجه ونشره رسمياً على OZK2026.
--
-- المرحلة 1 (هذا الملف كما هو، STAGE = 'shadow'): طلب «الأمين أساسي، الإداري ظل» لـprices_write.
--   ثم على الجهاز: حسم الطلب بالعامل (run-edari-shadow.ps1 -ResolveSwitchRequestIds <id>)، وملف الأوضاع المحلي
--   يقول الشيء نفسه، ثم دورة edari-price-live.js التي تسجّل دليل الظل (المتوقع صفر).
-- المرحلة 2 (غيّر STAGE إلى 'cutover' وألصقه مرة ثانية): طلب «الإداري أساسي» بموعد تحويل بعد دقيقتين.
--   القاعدة (accounting_provider_resolve_switch) ترفضه إن لم توجد نتيجة ظل نظيفة عمرها ≤ ساعة، أو ظهر أي فرق
--   في فترة الظل، أو الكتابة غير متحقق منها، أو قفل/دفعة معلّقة. والحاسم حساب العامل لا المالك.
-- لا شيء هنا يكتب سعراً، ولا يتجاوز أي شرط في البوابة.

begin;

do $$
declare
  STAGE constant text := 'shadow';   -- 'shadow' ثم 'cutover'
  v_owner_email constant text := 'ozkkhallouf@gmail.com';
  v_access public.accounting_provider_edari_access;
  v_owner record;
  v_count integer;
  m public.accounting_provider_modes;
  v_id bigint;
begin
  if STAGE not in ('shadow', 'cutover') then raise exception 'prices_write guard: STAGE must be shadow or cutover'; end if;
  if to_regprocedure('public.accounting_provider_request_switch(text,text,text,timestamptz,text)') is null then
    raise exception 'prices_write guard: migration 32 is not applied';
  end if;
  if not exists (select 1 from public.accounting_provider_workers) then
    raise exception 'prices_write guard: no accounting worker is registered; nobody could resolve the request';
  end if;
  select * into v_access from public.accounting_provider_edari_access where id;
  if not coalesce(v_access.read_verified, false) or not coalesce(v_access.write_verified, false) then
    raise exception 'prices_write guard: Edari official read/write access is not verified';
  end if;

  select * into m from public.accounting_provider_modes where domain = 'prices_write' for share;
  if not found then raise exception 'prices_write guard: domain row missing'; end if;
  if m.primary_provider is distinct from 'ameen' then
    raise exception 'prices_write guard: primary is % (must be ameen before either stage)', m.primary_provider;
  end if;
  if STAGE = 'shadow' and m.shadow_provider is not null then
    raise exception 'prices_write guard: shadow already % (go to stage cutover)', m.shadow_provider;
  end if;
  if STAGE = 'cutover' and m.shadow_provider is distinct from 'edari' then
    raise exception 'prices_write guard: Edari is not the shadow yet (run stage shadow first)';
  end if;
  if exists (select 1 from public.accounting_write_leases l where l.domain = 'prices_write') then
    raise exception 'prices_write guard: a write lease is held';
  end if;
  if exists (select 1 from public.accounting_write_batches b where b.domain = 'prices_write' and b.status in ('started', 'in_doubt', 'mismatch')) then
    raise exception 'prices_write guard: an unresolved write batch exists';
  end if;
  if exists (select 1 from public.accounting_provider_switch_requests r where r.domain = 'prices_write' and r.status = 'pending') then
    raise exception 'prices_write guard: a switch request is already pending (cancel or resolve it first)';
  end if;

  select count(*) into v_count from auth.users u where lower(u.email) = v_owner_email;
  if v_count <> 1 then raise exception 'prices_write guard: expected exactly one owner account, found %', v_count; end if;
  select u.id, u.email, u.raw_app_meta_data into v_owner from auth.users u where lower(u.email) = v_owner_email;
  if lower(coalesce(v_owner.raw_app_meta_data ->> 'role', '')) <> 'owner' then
    raise exception 'prices_write guard: the owner account does not have the owner role';
  end if;

  -- هوية المالك لهذه المعاملة وحدها (is_local = true)، كما في shadow-start-read-domains.sql.
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_owner.id, 'email', v_owner.email, 'role', 'authenticated', 'app_metadata', v_owner.raw_app_meta_data)::text, true);
  if STAGE = 'shadow' then
    v_id := public.accounting_provider_request_switch('prices_write', 'ameen', 'edari', null,
      'owner 2026-12-10: Edari shadow on prices_write before cutover (PR #480)');
  else
    v_id := public.accounting_provider_request_switch('prices_write', 'edari', null, now() + interval '2 minutes',
      'owner 2026-12-10 01:57Z: prices_write cutover to Edari after #480 merge+deploy and clean shadow');
  end if;
  perform set_config('request.jwt.claims', '', true);
  raise notice 'prices_write %: request %', STAGE, v_id;
end $$;

commit;

select r.id, r.domain, r.to_primary, r.to_shadow, r.cutover_at, r.status,
       '.\tools\edari-read\run-edari-shadow.ps1 -ResolveSwitchRequestIds ' || r.id as next_step_on_device
  from public.accounting_provider_switch_requests r
 where r.status = 'pending' and r.domain = 'prices_write'
 order by r.id;
