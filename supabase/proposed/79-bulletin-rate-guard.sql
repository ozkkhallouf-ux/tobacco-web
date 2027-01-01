-- Migration 79: حماية سعر صرف الموقع (bulletin_exchange_rate) من قفزة خاطئة ومن تبديل العملة مرتين.
-- الحالة: **مقترحة، غير مطبَّقة**. الاختبار: scripts/check-site-reads-edari-sql.mjs. العودة: 79-bulletin-rate-guard-rollback.sql.
--
-- السبب: معاينة النشرة ونشرها يحفظان السعر المكتوب في المتصفح. تبويب مفتوح من قبل الانتقال إلى الليرة الجديدة يعيد السعر
-- القديم (آلاف بدل مئات)، فتخرج أسعار الليرة كلها أكبر بمئة مرة.
--
-- ماذا تفعل:
--   1) كل حفظ عادي يمر كما هو، إلا سعراً يزيد على ثلاثة أضعاف الحالي أو يقل عن ثلثه: يُرفض برسالة واضحة.
--   2) bulletin_rate_redenominate(القديم المتوقع, الجديد): للمالك وحده، لحظة تبديل العملة. تشترط أن السعر الحالي هو المتوقع،
--      فتكرارها لا يبدّل مرتين.
-- لا تغيّر السعر الحالي، ولا تثبّت أي سعر.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20270101170000') then
    raise exception 'migration 79 guard: version 20270101170000 already registered';
  end if;
  if to_regclass('public.bulletin_exchange_rate') is null or to_regprocedure('public.is_owner()') is null then
    raise exception 'migration 79 guard: bulletin_exchange_rate or is_owner() missing';
  end if;
end $$;

create function private.bulletin_rate_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if coalesce(current_setting('ozk.rate_redenomination', true), '') = 'on' then return new; end if;
  if new.syp_per_usd > old.syp_per_usd * 3 or new.syp_per_usd < old.syp_per_usd / 3 then
    raise exception 'سعر الصرف المدخل بعيد جداً عن السعر المعتمد حالياً (%). حدّث الصفحة وتأكد من العملة: ليرة جديدة أم قديمة.', trim_scale(old.syp_per_usd)
      using errcode = '22023';
  end if;
  return new;
end $$;
-- المحفّز لا يحتاج EXECUTE من المستخدم؛ لا استدعاء مباشر.
revoke all on function private.bulletin_rate_guard() from public, anon, authenticated;

create trigger bulletin_rate_guard before update of syp_per_usd on public.bulletin_exchange_rate
  for each row execute function private.bulletin_rate_guard();

create function public.bulletin_rate_redenominate(p_expected numeric, p_new numeric)
returns numeric language plpgsql security definer set search_path = '' as $$
declare v_current numeric;
begin
  if not coalesce(public.is_owner(), false) then raise exception 'owner only' using errcode = '42501'; end if;
  if p_new is null or not (p_new > 0) then raise exception 'سعر الصرف يجب أن يكون رقماً موجباً.' using errcode = '22023'; end if;
  select r.syp_per_usd into v_current from public.bulletin_exchange_rate r where r.id = 1 for update;
  if v_current is null or v_current is distinct from p_expected then
    raise exception 'السعر المعتمد حالياً (%) ليس السعر المتوقع (%): لم يتغيّر شيء.', trim_scale(v_current), p_expected using errcode = '40001';
  end if;
  perform set_config('ozk.rate_redenomination', 'on', true);
  update public.bulletin_exchange_rate set syp_per_usd = p_new, updated_at = now(), updated_by = auth.uid() where id = 1;
  perform set_config('ozk.rate_redenomination', 'off', true);
  return p_new;
end $$;
revoke all on function public.bulletin_rate_redenominate(numeric, numeric) from public, anon;
grant execute on function public.bulletin_rate_redenominate(numeric, numeric) to authenticated;

insert into supabase_migrations.schema_migrations (version, name) values ('20270101170000', 'bulletin_rate_guard');
commit;
