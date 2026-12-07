-- إيقاف ظل الإداري الرسمي لمجالات القطع الثلاثة: invoices وsupabase_sync وreports_profit — ملف لصق للمالك.
-- الحالة: **مقترح، غير مُنفَّذ**. ليس هجرة. نسخة من shadow-stop-read-domains.sql حرفياً بقائمة مجالات مختلفة:
-- يزيل الظل فوراً بدالة المالك (accounting_provider_emergency_off)، والأساسي يبقى الأمين، ويرفض مجالاً
-- مصدره الإداري. اللصق مرتين آمن. بعده يبدأ أي ظل لاحق بفترة جديدة (shadow_since جديد) فلا يُحمل فرق قديم.

begin;

do $$
declare
  v_domains constant text[] := array['invoices', 'supabase_sync', 'reports_profit'];
  v_owner_email constant text := 'ozkkhallouf@gmail.com';
  v_owner record;
  v_count integer;
  d text;
  v_out text := '';
begin
  if to_regprocedure('public.accounting_provider_emergency_off(text,text)') is null then
    raise exception 'shadow stop guard: migration 32 is not applied';
  end if;
  if exists (select 1 from public.accounting_provider_modes where domain = any (v_domains) and primary_provider = 'edari') then
    raise exception 'shadow stop guard: a read domain is already on edari as primary; use the documented rollback, not this file';
  end if;
  select count(*) into v_count from auth.users u where lower(u.email) = v_owner_email;
  if v_count <> 1 then raise exception 'shadow stop guard: expected exactly one owner account, found %', v_count; end if;
  select u.id, u.email, u.raw_app_meta_data into v_owner from auth.users u where lower(u.email) = v_owner_email;
  if lower(coalesce(v_owner.raw_app_meta_data ->> 'role', '')) <> 'owner' then
    raise exception 'shadow stop guard: the owner account does not have the owner role';
  end if;

  perform set_config('request.jwt.claims',
    json_build_object('sub', v_owner.id, 'email', v_owner.email, 'role', 'authenticated', 'app_metadata', v_owner.raw_app_meta_data)::text, true);
  foreach d in array v_domains loop
    v_out := v_out || d || '=' || (public.accounting_provider_emergency_off(d,
      'owner stopped the official Edari read shadow (phase A); primary stays ameen') ->> 'status') || ' ';
  end loop;
  perform set_config('request.jwt.claims', '', true);
  raise notice 'shadow stop: %', btrim(v_out);
end $$;

commit;

-- النتيجة: المجالات الثلاثة على الأمين بلا ظل.
select m.domain, m.primary_provider, m.shadow_provider, m.shadow_since, m.updated_at
  from public.accounting_provider_modes m
 where m.domain in ('invoices', 'supabase_sync', 'reports_profit')
 order by m.domain;
