-- Migration 34: تسجيل حساب عامل المحاسبة الوحيد في accounting_provider_workers.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد 32 و33.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← تسجيل ← تسجيل الإصدار
-- 20261201200000 ← commit. يطبع في النهاية معرّف الحساب المسجَّل ليطابقه المالك بعينه.
--
-- لا هوية مكتوبة في الملف: يسجّل الحساب الوحيد في auth.users الذي دوره
-- app_metadata.role = accounting_worker، ويرفض إن لم يكن واحداً بالضبط، أو كان غير مؤكَّد البريد،
-- أو محظوراً، أو محذوفاً، أو مجهولاً، أو SSO. أي أن الدور يُعطى لحظة الإنشاء (Admin API) لا هنا.
--
-- ما يتغيّر: سطر واحد في accounting_provider_workers. بعده يستطيع العامل نداء دوال عمله الـ12
-- (حارس 33 يبقى يرفض عنه كل ما سواها). لا يغيّر أوضاع المجالات (كلها على الأمين)، ولا يفعّل
-- الإداري، ولا يمنح أي صلاحية جدول أو دالة، ولا يمسّ أي حساب آخر.

begin;

do $$
declare
  v_count integer;
  u record;
begin
  if current_setting('ozk.migration34_rollback_ran', true) = 'yes' then
    raise exception 'migration 34 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regclass('public.accounting_provider_workers') is null then
    raise exception 'migration 34 guard: migration 32 is not applied';
  end if;
  -- العزل (33) شرط: بلاه يرث العامل المسجّل كل صلاحيات authenticated.
  if to_regprocedure('public.accounting_worker_request_guard()') is null
     or not exists (select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
                    where r.rolname = 'authenticator'
                      and 'pgrst.db_pre_request=public.accounting_worker_request_guard' = any (s.setconfig)) then
    raise exception 'migration 34 guard: migration 33 (worker isolation) is not active';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261201200000') then
    raise exception 'migration 34 guard: version 20261201200000 already registered';
  end if;
  if exists (select 1 from public.accounting_provider_workers) then
    raise exception 'migration 34 guard: a worker is already registered';
  end if;

  select count(*) into v_count from auth.users
   where lower(coalesce(raw_app_meta_data ->> 'role', '')) = 'accounting_worker';
  -- قاعدة فارغة (Supabase Preview، reset محلي): لا حسابات إطلاقاً، فلا عامل يُسجَّل والإدراج أدناه يبقى بلا صفوف.
  -- أي قاعدة فيها حساب واحد على الأقل تبقى تحت الشرط الكامل.
  if not exists (select 1 from auth.users) then
    raise warning 'migration 34: no auth users (fresh database), no accounting worker registered';
    return;
  end if;
  if v_count <> 1 then
    raise exception 'migration 34 guard: expected exactly one accounting_worker account, found %', v_count;
  end if;
  select id, email_confirmed_at, banned_until, deleted_at, is_anonymous, is_sso_user into u
    from auth.users where lower(coalesce(raw_app_meta_data ->> 'role', '')) = 'accounting_worker';
  if u.email_confirmed_at is null then raise exception 'migration 34 guard: worker email is not confirmed'; end if;
  if u.banned_until is not null and u.banned_until > now() then raise exception 'migration 34 guard: worker is banned'; end if;
  if u.deleted_at is not null then raise exception 'migration 34 guard: worker is deleted'; end if;
  if coalesce(u.is_anonymous, false) or coalesce(u.is_sso_user, false) then
    raise exception 'migration 34 guard: worker must be a regular password account';
  end if;
end $$;

insert into public.accounting_provider_workers (user_id, label, added_by)
select id, 'accounting worker (Windows)', 'migration 34 (owner approval)'
  from auth.users where lower(coalesce(raw_app_meta_data ->> 'role', '')) = 'accounting_worker';

-- التسجيل في supabase_migrations.schema_migrations محذوف من هذه النسخة وحدها: Supabase CLI وPreview يسجّلان
-- إصدار كل ملف بأنفسهما بـinsert عادي، فالتسجيل المزدوج يُفشل إعادة التشغيل (duplicate key). ملف اللصق
-- اليدوي في supabase/proposed/ يبقى يسجّله. على الإنتاج الإصدار مسجّل، فلا يُعاد تشغيل هذا الملف.

do $$ begin perform set_config('ozk.migration34_apply_ran', 'yes', false); end $$;

commit;

-- للمطابقة: المعرّف المسجَّل وعدد العمال (المتوقع 1).
select user_id as registered_worker, (select count(*) from public.accounting_provider_workers) as workers
  from public.accounting_provider_workers;
