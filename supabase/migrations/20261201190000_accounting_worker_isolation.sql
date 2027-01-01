-- Migration 33: عزل حساب عامل المحاسبة (accounting_worker) عن بقية بيانات الإنتاج.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد Migration 32.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة ← إعداد ← تسجيل الإصدار
-- 20261201190000 ← commit. الإعداد يسري على PostgREST بعد «reload config» (آخر الملف).
--
-- المشكلة (قراءة كتالوج الإنتاج 2026-12-01، بلا بيانات): حساب العامل مستخدم Supabase عادي، فطلباته
-- تعمل بدور authenticated ويرث كل ما مُنح له: 68 جدولاً بـRLS ممنوحة لـauthenticated، منها 8 سياسات
-- «true» (بلا شرط)، و10 كائنات بلا RLS ممنوحة لـauthenticated (منها v_profit_loss وv_monthly_sales
-- وv_customer_summary، و4 عروض تعمل بصلاحية مالكها فتتجاوز RLS)، و35 دالة security definer قابلة للتنفيذ. أي أن حساب العامل يرى أرباحاً ومبيعات وأرصدة لا علاقة لعمله بها.
--
-- لماذا لا نعدّل الصلاحيات القائمة: سحبها من authenticated يكسر الموظف والمالك والجرد، وسياسات
-- «restrictive» على كل جدول لا تغطي العروض ولا الدوال. الطريق الذي لا يمسّ أي حساب قائم:
-- فحص قبل كل طلب في PostgREST (pgrst.db_pre_request). إن كان الطلب بهوية عامل المحاسبة
-- (app_metadata.role = accounting_worker) فلا يُسمح إلا بنداء دوال عمله المحددة بالاسم (POST /rpc/…)،
-- وأي جدول أو عرض أو دالة أخرى يُرفض قبل التنفيذ. أي هوية أخرى: الدالة تعود فوراً بلا أي أثر.
--
-- الحدود المعروفة:
--   * يغطي PostgREST (REST/RPC). لا Realtime (لا جدول في نشره اليوم) ولا GraphQL (غير مثبّت)
--     ولا Storage (بلا سياسات). أي تفعيل لها لاحقاً يحتاج مراجعة هذا العزل.
--   * دوال Edge التي تقبل أي JWT: claude-assistant (أي مستخدم مسجَّل يستطيع استعماله)؛ وameen-read-broker
--     وfinancial-assistant يتحققان من البريد أو الدور فيرفضان العامل. خارج هذه الهجرة.
--   * request.path كما يراه PostgREST (/rpc/<name>)؛ يُتحقق منه حياً بعد التطبيق بنداء مرفوض من العامل.
--
-- لا يغيّر صلاحية أي حساب قائم: المالك والموظف وحساب الجرد وanon وservice_role يمرّون كما هم.

begin;

do $$ begin
  if to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 33 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_worker_request_guard()') is not null then
    raise exception 'migration 33 guard: already applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261201190000') then
    raise exception 'migration 33 guard: version 20261201190000 already registered';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    raise exception 'migration 33 guard: role authenticator missing';
  end if;
  -- لا نستبدل فحصاً قائماً قبل الطلب (لا يوجد اليوم): الدمج قرار منفصل.
  if exists (select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
             where r.rolname = 'authenticator' and exists (select 1 from unnest(s.setconfig) c where c like 'pgrst.db_pre_request=%')) then
    raise exception 'migration 33 guard: pgrst.db_pre_request already configured; merge manually';
  end if;
  if current_setting('ozk.migration33_rollback_ran', true) = 'yes' then
    raise exception 'migration 33 guard: the rollback ran in this same session; run the apply file alone';
  end if;
end $$;

-- تُستدعى من PostgREST قبل كل طلب، بدور الطلب نفسه. لا تقرأ أي جدول، ولا ترمي إلا للعامل.
create function public.accounting_worker_request_guard()
returns void language plpgsql stable set search_path = '' as $$
declare
  v_claims jsonb;
  v_path text;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_claims := null;  -- لا يصل إلى هنا من PostgREST؛ ولا يكسر طلبات غير العامل أبداً.
  end;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_resolve_switch',
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_shadow_record_run',
      '/rpc/accounting_provider_record_rollback_check',
      '/rpc/accounting_provider_acquire_write_lease',
      '/rpc/accounting_provider_release_write_lease',
      '/rpc/accounting_write_batch_begin',
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_emitter_claim',
      '/rpc/accounting_emitter_begin_effect',
      '/rpc/accounting_emitter_finish',
      '/rpc/accounting_reprint_authorize']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $$;

revoke all on function public.accounting_worker_request_guard() from public;
-- PostgREST ينفّذها بدور كل طلب، فيلزم التنفيذ لكل الأدوار التي يستعملها؛ وهي لا تكشف شيئاً.
grant execute on function public.accounting_worker_request_guard() to anon, authenticated, service_role;

alter role authenticator set pgrst.db_pre_request = 'public.accounting_worker_request_guard';

-- التسجيل في supabase_migrations.schema_migrations محذوف من هذه النسخة وحدها: Supabase CLI وPreview يسجّلان
-- إصدار كل ملف بأنفسهما بـinsert عادي، فالتسجيل المزدوج يُفشل إعادة التشغيل (duplicate key). ملف اللصق
-- اليدوي في supabase/proposed/ يبقى يسجّله. على الإنتاج الإصدار مسجّل، فلا يُعاد تشغيل هذا الملف.

select set_config('ozk.migration33_apply_ran', 'yes', false);

commit;

-- بعد commit فقط: PostgREST يعيد قراءة إعداده.
notify pgrst, 'reload config';
