-- إيقاف المراقبة الموازية الرسمية (الظل) للإداري على مجالات القراءة — ملف لصق للمالك في SQL Editor.
-- الحالة: **مقترح، غير مُنفَّذ**. ليس هجرة: لا ينشئ ولا يغيّر أي جدول أو دالة أو صلاحية.
--
-- ما يفعله: يزيل ظل الإداري عن items_prices_read و stock و receivables فوراً (shadow = null)، والمصدر
-- الأساسي يبقى الأمين كما هو. بدالة المالك وحده في الهجرة 32 (accounting_provider_emergency_off):
--   * لا تنتظر العامل (الإيقاف لا يُعلَّق على جهاز قد يكون متوقفاً)؛
--   * تزيل ظل الإداري ولا تُطفئ مجالاً مصدره الأمين؛
--   * تلغي أي طلب تبديل معلّق على المجال، وتكتب سطر تدقيق بالسبب لكل مجال.
-- مجال بلا ظل إداري ⇒ not_on_edari بلا أي أثر، فاللصق مرتين آمن.
-- بعده: كل تسجيل ظل لهذه المجالات ترفضه القاعدة (domain_has_no_shadow)، ونتائج الفترة المنتهية تبقى
-- محفوظة لكنها لا تُحتسب لأي فترة ظل لاحقة (shadow_since جديد عند البدء التالي).
-- على الجهاز: يُعاد ملف الأوضاع المحلي إلى بلا ظل لهذه المجالات أيضاً.
--
-- حارس: يرفض إن كان أيٌّ من المجالات الثلاثة مصدره الإداري (primary = edari): الإيقاف الطارئ هناك
-- يُطفئ المجال نفسه، وليس هذا غرض هذا الملف. العودة من الإداري مسار التراجع الموثّق (دليل تراجع).
--
-- الهوية: حساب المالك كما هو في auth.users بإعداد محلي ينتهي مع المعاملة (كملف البدء).

begin;

do $$
declare
  v_domains constant text[] := array['items_prices_read', 'stock', 'receivables'];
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
 where m.domain in ('items_prices_read', 'stock', 'receivables')
 order by m.domain;
