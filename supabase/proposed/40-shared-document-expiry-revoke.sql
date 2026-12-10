-- Migration 40: صلاحية روابط المستندات المشتركة وإلغاؤها (receipt.html?t=<public_token>).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- الوضع اليوم (فحص قراءة 2026-12-10): 207 مستندات (وصولات ومبيعات الموقع)، آخرها 2026-11-07. القراءة العامة
-- عبر get_shared_document(p_token) وحدها (SECURITY DEFINER، anon ينفّذ)، بالرمز public_token UUID. anon لا يقرأ
-- الجدول، ومسار المعرّف القصير القديم مغلق منذ 2026-08-24. **لا صلاحية زمنية ولا إلغاء:** الرابط يعمل إلى الأبد.
-- فواتير الزبائن من الإداري (PR #499) لا تمرّ بهذه الروابط أصلاً: PDF يُبنى في متصفح الموظف ويُنزَّل محلياً.
--
-- ما يضيفه (ولا يعطّل أي رابط قائم):
--   • عمودان اختياريان: expires_at وrevoked_at (+ revoked_by). كل الصفوف القائمة تبقى null ⇒ تعمل كما هي.
--   • get_shared_document يُرجع null لرابط ملغى أو منتهٍ. المسار القديم يبقى كما هو حرفياً (مغلق بالتاريخ أصلاً).
--   • revoke_shared_document(p_token uuid) وset_shared_document_expiry(p_token uuid, p_expires_at timestamptz)
--     للموظفين وحدهم (is_staff())، بلا أي حذف للمستند.
-- لا صلاحية افتراضية للروابط الجديدة: اختيار المدة (مثلاً 90 يوماً) قرار منفصل للمالك.

begin;

do $$
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'get_shared_document'
                    and pg_get_function_identity_arguments(p.oid) = 'p_token text' and p.prosecdef) then
    raise exception 'migration 40 guard: get_shared_document(p_token text) security definer not found';
  end if;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'is_staff') then
    raise exception 'migration 40 guard: public.is_staff() missing';
  end if;
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'shared_documents' and column_name in ('expires_at', 'revoked_at')) then
    raise exception 'migration 40 guard: already applied (expires_at/revoked_at exist)';
  end if;
end $$;

alter table public.shared_documents
  add column expires_at timestamptz null,
  add column revoked_at timestamptz null,
  add column revoked_by uuid null;

create or replace function public.get_shared_document(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_doc  jsonb;
  v_uuid uuid;
  c_legacy_docs_before constant timestamptz := timestamptz '2026-07-26 00:00:00+00';
  c_legacy_expires_at  constant timestamptz := timestamptz '2026-08-24 00:00:00+00';
begin
  if p_token is null or length(btrim(p_token)) < 10 then
    return null;
  end if;

  begin
    v_uuid := btrim(p_token)::uuid;
  exception when others then
    v_uuid := null;
  end;

  if v_uuid is not null then
    -- رابط ملغى أو منتهٍ = لا مستند، بلا أي تمييز في الرد عن رمز غير موجود.
    select d.doc into v_doc
      from public.shared_documents d
     where d.public_token = v_uuid
       and d.revoked_at is null
       and (d.expires_at is null or d.expires_at > now());
    return v_doc;
  end if;

  if now() >= c_legacy_expires_at then
    return null;
  end if;

  select d.doc into v_doc
    from public.shared_documents d
   where d.id = btrim(p_token)
     and d.created_at < c_legacy_docs_before
     and d.revoked_at is null
     and (d.expires_at is null or d.expires_at > now());

  return v_doc;
end;
$fn$;

create function public.revoke_shared_document(p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_n int;
begin
  if not public.is_staff() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update public.shared_documents
     set revoked_at = now(), revoked_by = auth.uid()
   where public_token = p_token and revoked_at is null;
  get diagnostics v_n = row_count;
  return v_n = 1;
end;
$fn$;

create function public.set_shared_document_expiry(p_token uuid, p_expires_at timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_n int;
begin
  if not public.is_staff() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update public.shared_documents
     set expires_at = p_expires_at
   where public_token = p_token and revoked_at is null;
  get diagnostics v_n = row_count;
  return v_n = 1;
end;
$fn$;

revoke all on function public.revoke_shared_document(uuid) from public, anon;
revoke all on function public.set_shared_document_expiry(uuid, timestamptz) from public, anon;
grant execute on function public.revoke_shared_document(uuid) to authenticated;
grant execute on function public.set_shared_document_expiry(uuid, timestamptz) to authenticated;
-- get_shared_document يحتفظ بصلاحياته (create or replace لا يغيّرها): anon ينفّذ كما اليوم.

do $$
begin
  if (select count(*) from public.shared_documents where expires_at is not null or revoked_at is not null) <> 0 then
    raise exception 'migration 40 verify: existing links changed';
  end if;
  if not has_function_privilege('anon', 'public.get_shared_document(text)', 'execute') then
    raise exception 'migration 40 verify: anon lost execute on get_shared_document';
  end if;
  if has_function_privilege('anon', 'public.revoke_shared_document(uuid)', 'execute') then
    raise exception 'migration 40 verify: anon can revoke';
  end if;
end $$;

insert into supabase_migrations.schema_migrations (version, name)
values ('20261211090000', 'shared_document_expiry_revoke');

notify pgrst, 'reload schema';

commit;
