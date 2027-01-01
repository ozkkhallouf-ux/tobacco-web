-- Migration 32: التحكم بمزوّد المحاسبة لكل مجال (Dual Provider: الأمين + الإداري).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط.
-- ملف لصق ذرّي: يُلصق كاملاً في SQL Editor. معاملة واحدة: حارس ← إنشاء ← صلاحيات ←
-- تسجيل الإصدار 20261201180000 في supabase_migrations.schema_migrations ← commit.
-- أي خطأ في أي خطوة يُرجع كل شيء. بعد التطبيق يُنسخ إلى supabase/migrations/ بنفس الإصدار.
--
-- لماذا: منظومة OZK ستقرأ من الأمين أو الإداري لكل مجال على حدة. يلزم مكان واحد موثوق
-- يحدد مصدر كل مجال، ويمنع الكتابة المتزامنة، ويمنع تكرار الطباعة والأرشفة والإشعارات،
-- ويعرض للمالك حالة كل مزوّد. المرجع: accounting-provider/lib/*.js.
--
-- القرار في القاعدة لا عند المستدعي (مراجعة المالك 2026-12-01):
--   * قرار التبديل تحسبه accounting_provider_resolve_switch من أدلة مخزّنة في القاعدة
--     (فترة الظل ونتائج المقارن، فحص التراجع، العمليات الجارية). لا تقبل «مسموح» من أحد.
--   * من يحسم الطلب «عامل» (دور accounting_worker، ليس مالكاً) مسجّل في accounting_provider_workers،
--     وليس من طلبه. المالك وحده يكسر الأقفال ويصالح غير المحسوم، والعامل لا يفعل ذلك.
--     الجدول فارغ بعد هذه الهجرة ولا دالة تضيف إليه: تسجيل عامل = هجرة جديدة بموافقة المالك.
--     أي أن الهجرة وحدها لا تمنح أي حساب قدرة تشغيلية.
--   * تبديل الفواتير يجرّ معه الطباعة والأرشفة في المعاملة نفسها، ولا تبديل أثناء كتابة
--     جارية أو إصدار غير مؤكد.
--   * مطالبة إصدار غير مؤكدة لا تُستعاد تلقائياً أبداً: تصير «غير محسومة» حتى مصالحة بدليل.
--   * هوية المستند المحاسبية المشتركة (doc_key) فريدة لكل مُصدِر عبر المزوّدين، والمنقول
--     والتاريخي وما قبل cutover_at لا يُصدَر.
--   * قفل الكتابة برقم سياج (fence) لا يُنتزع بمجرد انتهاء المهلة: يحتاج كسراً صريحاً بدليل.
--
-- المراجعة النهائية للمالك (2026-12-01، على 4561243):
--   * سحب الصلاحيات بقائمة صريحة للدوال والتسلسلات التي تنشئها الهجرة، لا ببادئة الاسم.
--   * لا يُمنح emit=true مرتين لنفس المطالبة، ولا لصاحب الرمز نفسه.
--   * دفعة in_doubt (فقدان قفل، كتابة جزئية) أو mismatch تحجب القفل والدفعات الجديدة حتى
--     المصالحة؛ وفقدان القفل عند الإغلاق يجعل الدفعة in_doubt أياً كانت نتيجتها المعلنة.
--     الرمز والسياج NULL مرفوضان صراحةً، والمقارنات is distinct from.
--   * لا تبديل إلى الإداري قبل حلول cutover_at (الطلب يبقى معلّقاً)، وتعديل الظل وحده لا يغيّر
--     موعد التحويل الأصلي.
--   * دليل التراجع مربوط بفترة التحويل الحالية وبآخر حركة فعلية، وبمزامنة لاحقة للفحص تثبت
--     أن الإداري لم يسجّل حركة بعده.
--   * إيقاف الإداري (off) متاح طارئاً بلا دليل عودة للأمين: بحسم عادي، أو بقرار المالك وحده
--     (accounting_provider_emergency_off). العودة اللاحقة إلى الأمين تحتاج دليل التراجع.
--
-- المراجعة التصحيحية النهائية للمالك (2026-12-01 18:19Z، على 51c239c):
--   * ملف التطبيق وملف التراجع منفصلان، وكلٌّ منهما يرفض العمل إن نُفّذ الآخر في جلسة SQL Editor
--     نفسها (لصق الملفين معاً بأي ترتيب يفشل دون أي أثر للثاني).
--   * عزل حساب العامل عن بقية جداول الإنتاج: هجرة منفصلة مقترحة (33)، لا هنا.
--   * رمز القفل لا يُستعمل إلا مرة واحدة (accounting_write_lease_grants)، والتحرير يحتاج السياج.
--     ترتيب الأقفال ثابت في كل الدوال: الأوضاع ← القفل ← الدفعة ← الدفتر ← الطلب بعد الأوضاع.
--   * batch_id لا يُفتح مرتين داخل دورة القفل نفسها، وإعادة نداء الفتح نفسه بنفس الرمز والسياج تعيد
--     الدفعة نفسها (لا دفعة ثانية).
--   * المُصدِر يعلن بدء الأثر (accounting_emitter_begin_effect) قبل تنفيذه: يُرفض إن أُطفئ المجال أو
--     تغيّر المزوّد أو تقادمت المطالبة. المصالحة لا تُقبل إلا لمطالبة متقادمة (عاملها لم يعد قادراً
--     على البدء)، فلا تُحذف مطالبة ما زال عاملها ينفّذها.
--   * نتائج الظل مربوطة بفترة الظل الحالية (shadow_since) والمصدر الحالي.
--   * دليل التراجع يُرفض مع اتصال غير سليم، أو خطأ بعد الفحص، أو مزامنة قديمة أو من المستقبل، أو آخر
--     حركة مجهولة أو متراجعة زمنياً، للإداري والأمين معاً.
--   * إعادة الطباعة اليدوية المقصودة مسموحة دائماً لكل طلب جديد (request_id)، ونداء الطلب نفسه
--     مرتين لا يطبع مرتين (accounting_reprint_authorize).
--
-- قواعد ثابتة:
--   * لا يمسّ أي جدول قائم ولا أي سكريبت أمين ولا أي سلوك إنتاجي.
--   * القراءة: المالك وحده (is_owner). الكتابة: عبر دوال security definer فقط.
--   * لا صلاحية مباشرة لـanon أو service_role على أي جدول أو تسلسل أو دالة.
--   * لا بيانات إنتاج في البذر.

begin;

do $$ begin
  if to_regclass('public.accounting_provider_modes') is not null then
    raise exception 'migration 32 guard: already applied';
  end if;
  if to_regprocedure('public.is_owner()') is null then
    raise exception 'migration 32 guard: public.is_owner() missing';
  end if;
  if to_regclass('supabase_migrations.schema_migrations') is null then
    raise exception 'migration 32 guard: supabase_migrations.schema_migrations missing';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations
             where version = '20261201180000' or name = 'accounting_provider_control') then
    raise exception 'migration 32 guard: version 20261201180000 already registered';
  end if;
  -- فصل التطبيق عن التراجع: ملف التراجع يضع هذه العلامة في الجلسة. لصق الملفين معاً يفشل هنا.
  if current_setting('ozk.migration32_rollback_ran', true) = 'yes' then
    raise exception 'migration 32 guard: the rollback ran in this same session; run the apply file alone in a new SQL Editor run';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- وسيلة الإداري الرسمية — سطر واحد، غير متحقق منه. لا دالة تعدّله.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_edari_access (
  id boolean primary key default true check (id),
  read_verified boolean not null default false,
  read_method text,
  read_evidence text,
  write_verified boolean not null default false,
  write_method text,
  write_evidence text,
  check (not read_verified or (read_method is not null and read_evidence is not null)),
  check (not write_verified or (write_method is not null and write_evidence is not null and read_verified)),
  -- الإثبات وصف ومرجع (وثيقة، رقم إصدار)، لا إعداد اتصال: يُرفض أي نص يشبه بيانات دخول.
  check (concat_ws(' ', read_method, read_evidence, write_method, write_evidence)
         !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]')
);
insert into public.accounting_provider_edari_access (id) values (true);

-- ---------------------------------------------------------------------------
-- العمّال: هويات مصادَق عليها يحق لها حسم التبديل وتشغيل الدفتر والقفل.
-- فارغ عمداً. الإضافة بهجرة لاحقة بموافقة المالك، لا بدالة.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_workers (
  user_id uuid primary key,
  label text not null check (length(label) between 1 and 80),
  added_at timestamptz not null default now(),
  added_by text not null check (length(added_by) between 1 and 120)
);

-- ---------------------------------------------------------------------------
-- أوضاع المجالات.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_modes (
  domain text primary key check (domain in (
    'items_prices_read', 'prices_write', 'invoices', 'print_auto', 'print_manual', 'reprint',
    'archive', 'stock', 'receivables', 'supabase_sync', 'reports_profit', 'telegram', 'site')),
  kind text not null check (kind in ('read', 'write', 'emitter')),
  primary_provider text not null default 'ameen' check (primary_provider in ('ameen', 'edari', 'off')),
  shadow_provider text check (shadow_provider in ('ameen', 'edari')),
  shadow_since timestamptz,
  cutover_at timestamptz,
  approved_by_email text,
  approved_at timestamptz,
  -- من أين أُطفئ المجال: إطفاء طارئ للإداري لا يُعدّ عودة محاسبية للأمين، فالعودة من
  -- off إلى الأمين بعده تحتاج دليل التراجع نفسه، وتبقى فترة التحويل (cutover_at) محفوظة.
  off_from_provider text check (off_from_provider in ('ameen', 'edari')),
  updated_at timestamptz not null default now(),
  updated_by_email text not null default '',
  check (shadow_provider is null or shadow_provider <> primary_provider),
  check (primary_provider = 'off' or off_from_provider is null),
  check ((shadow_provider is null) = (shadow_since is null)),
  check (kind <> 'emitter' or shadow_provider is null),
  check (primary_provider <> 'edari' or (cutover_at is not null and approved_by_email is not null and approved_at is not null))
);

insert into public.accounting_provider_modes (domain, kind) values
  ('items_prices_read', 'read'), ('prices_write', 'write'), ('invoices', 'read'),
  ('print_auto', 'emitter'), ('print_manual', 'emitter'), ('reprint', 'emitter'),
  ('archive', 'emitter'), ('stock', 'read'), ('receivables', 'read'),
  ('supabase_sync', 'read'), ('reports_profit', 'read'), ('telegram', 'emitter'), ('site', 'read');

create table public.accounting_provider_modes_audit (
  id bigint generated always as identity primary key,
  domain text not null,
  before jsonb not null,
  after jsonb not null,
  request_id bigint,
  note text check (length(note) <= 500
    and note !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]'),
  changed_by_email text not null default '',
  changed_at timestamptz not null default now()
);

-- قواعد عابرة للأسطر: تُفحص عند نهاية كل معاملة تلمس الأوضاع (الحارس الأخير).
create function public.accounting_provider_modes_validate()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_access public.accounting_provider_edari_access;
  v_inv text;
  v_bad text;
begin
  select * into v_access from public.accounting_provider_edari_access where id;
  if exists (select 1 from public.accounting_provider_modes where primary_provider = 'edari' or shadow_provider = 'edari')
     and not coalesce(v_access.read_verified, false) then
    raise exception 'edari_read_unverified' using errcode = '23514';
  end if;
  if exists (select 1 from public.accounting_provider_modes where kind = 'write' and primary_provider = 'edari')
     and not coalesce(v_access.write_verified, false) then
    raise exception 'edari_write_unverified' using errcode = '23514';
  end if;
  select primary_provider into v_inv from public.accounting_provider_modes where domain = 'invoices';
  select string_agg(domain, ',') into v_bad from public.accounting_provider_modes
   where domain in ('print_auto', 'print_manual', 'reprint', 'archive')
     and primary_provider <> 'off' and primary_provider is distinct from v_inv;
  if v_bad is not null then
    raise exception 'emitter_mismatch: % must follow invoices (%) or be off', v_bad, v_inv using errcode = '23514';
  end if;
  if (select count(*) from public.accounting_provider_modes) <> 13 then
    raise exception 'modes_incomplete' using errcode = '23514';
  end if;
  return null;
end; $$;

create constraint trigger accounting_provider_modes_validate
  after insert or update or delete on public.accounting_provider_modes
  deferrable initially deferred
  for each row execute function public.accounting_provider_modes_validate();

-- ---------------------------------------------------------------------------
-- حالة كل مزوّد في كل مجال (للعرض).
-- ---------------------------------------------------------------------------
create table public.accounting_provider_status (
  domain text not null references public.accounting_provider_modes(domain),
  provider text not null check (provider in ('ameen', 'edari')),
  connection text not null default 'unknown' check (connection in ('unknown', 'ok', 'error', 'not_configured')),
  last_sync_at timestamptz,
  last_source_txn_at timestamptz,
  last_error_at timestamptz,
  last_error text check (length(last_error) <= 500),
  frozen_since timestamptz,
  diff_count integer check (diff_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (domain, provider)
);

-- ---------------------------------------------------------------------------
-- طلبات التبديل.
-- ---------------------------------------------------------------------------
create table public.accounting_provider_switch_requests (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  to_primary text not null check (to_primary in ('ameen', 'edari', 'off')),
  to_shadow text check (to_shadow in ('ameen', 'edari')),
  cutover_at timestamptz,
  note text not null default '' check (length(note) <= 300),
  status text not null default 'pending' check (status in ('pending', 'applied', 'rejected', 'cancelled')),
  reasons jsonb not null default '[]'::jsonb,
  applied_domains jsonb not null default '[]'::jsonb,
  requested_by_uid uuid not null,
  requested_by_email text not null,
  requested_at timestamptz not null default now(),
  decided_by_email text,
  decided_at timestamptz
);
create unique index accounting_provider_switch_one_pending
  on public.accounting_provider_switch_requests (domain) where status = 'pending';

-- ---------------------------------------------------------------------------
-- نتائج مقارن الظل (دليل الانتقال إلى الإداري).
-- ---------------------------------------------------------------------------
create table public.accounting_shadow_compare_runs (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  primary_provider text not null check (primary_provider in ('ameen', 'edari')),
  shadow_provider text not null check (shadow_provider in ('ameen', 'edari')),
  -- فترة الظل التي أُخذت فيها النتيجة: نتيجة فترة سابقة لا تُحتسب لفترة لاحقة.
  shadow_since timestamptz not null,
  total_diffs integer not null check (total_diffs >= 0),
  by_kind jsonb not null default '{}'::jsonb,
  sample jsonb not null default '[]'::jsonb check (jsonb_array_length(sample) <= 50),
  recorded_by_email text not null default '',
  run_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- فحوص التراجع (دليل العودة من الإداري): كل عملية في الإداري منذ cutover موجودة في الأمين.
-- ---------------------------------------------------------------------------
create table public.accounting_rollback_checks (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  edari_ops_count integer not null check (edari_ops_count >= 0),
  missing_in_ameen integer not null check (missing_in_ameen >= 0 and missing_in_ameen <= edari_ops_count),
  ameen_last_txn_at timestamptz,
  edari_last_txn_at timestamptz,
  -- فترة التحويل التي يغطيها الفحص: دليل فترة سابقة لا يصلح لفترة لاحقة.
  period_cutover_at timestamptz not null,
  sample jsonb not null default '[]'::jsonb check (jsonb_array_length(sample) <= 50),
  checked_by_email text not null,
  checked_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- قفل الكتابة برقم سياج، ودفعات الكتابة، وكسر القفل.
-- ---------------------------------------------------------------------------
create sequence public.accounting_write_fence_seq;

create table public.accounting_write_leases (
  domain text primary key references public.accounting_provider_modes(domain),
  holder text not null check (holder in ('ameen', 'edari')),
  token text not null check (length(token) between 8 and 100),
  fence bigint not null,
  acquired_at timestamptz not null,
  renewed_at timestamptz not null,
  expires_at timestamptz not null
);

-- كل منح جديد للقفل: الرمز لا يُستعمل مرة ثانية أبداً (ولا بعد تحرير أو كسر).
create table public.accounting_write_lease_grants (
  fence bigint primary key,
  domain text not null references public.accounting_provider_modes(domain),
  holder text not null check (holder in ('ameen', 'edari')),
  token text not null unique check (length(token) between 8 and 100),
  granted_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text check (end_reason in ('released', 'broken'))
);

create table public.accounting_write_batches (
  id bigint generated always as identity primary key,
  domain text not null references public.accounting_provider_modes(domain),
  holder text not null check (holder in ('ameen', 'edari')),
  token text not null check (length(token) between 8 and 100),
  fence bigint not null,
  batch_id text not null check (length(batch_id) between 1 and 100),
  entries integer not null check (entries >= 0),
  status text not null default 'started' check (status in (
    'started', 'verified', 'mismatch', 'failed', 'in_doubt', 'reconciled_applied', 'reconciled_not_applied')),
  lease_lost_at_finish boolean,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  reconcile_evidence text check (length(reconcile_evidence) <= 500
    and reconcile_evidence !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]'),
  reconciled_by_email text,
  reconciled_at timestamptz
);
create unique index accounting_write_batches_one_started
  on public.accounting_write_batches (domain) where status = 'started';
-- مفتاح الدفعة لا يتكرر داخل دورة القفل نفسها (السياج نفسه).
create unique index accounting_write_batches_once_per_fence
  on public.accounting_write_batches (domain, fence, batch_id);

create table public.accounting_write_lease_breaks (
  id bigint generated always as identity primary key,
  domain text not null,
  holder text not null,
  token text not null,
  fence bigint not null,
  expired_at timestamptz not null,
  evidence text not null check (length(evidence) between 20 and 500
    and evidence !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]'),
  broken_by_email text not null,
  broken_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- دفتر المُصدِرات ومصالحاته.
--   (emitter, provider, doc_type, doc_id): هوية المستند داخل مزوّده.
--   (emitter, doc_type, doc_key)         : الهوية المحاسبية المشتركة بين الأمين والإداري
--                                          (نوع + دفتر + رقم + تاريخ)، فلا يُصدَر المستند
--                                          نفسه مرة من كل مزوّد.
-- ---------------------------------------------------------------------------
create table public.accounting_emitter_ledger (
  id bigint generated always as identity primary key,
  emitter text not null check (emitter in ('print_auto', 'print_manual', 'archive', 'telegram')),
  provider text not null check (provider in ('ameen', 'edari')),
  doc_type text not null check (length(doc_type) between 1 and 40),
  doc_id text not null check (length(doc_id) between 1 and 100),
  doc_key text not null check (length(doc_key) between 1 and 200),
  doc_date date not null,
  claim_token text not null check (length(claim_token) between 8 and 100),
  claimed_at timestamptz not null default now(),
  -- بعده تصير المطالبة متقادمة: لا يبدأ أثرها، ولا تُعطى لغيرها، وتصلح للمصالحة.
  stale_after timestamptz not null,
  -- العامل أعلن بدء الأثر (طباعة، رفع، رسالة) بعد إعادة فحص الوضع.
  effect_started_at timestamptz,
  confirmed_at timestamptz,
  fingerprint text check (length(fingerprint) <= 128),
  unique (emitter, provider, doc_type, doc_id),
  unique (emitter, doc_type, doc_key)
);

-- إعادة الطباعة اليدوية المقصودة: لا تمرّ بدفتر الإصدار (الطباعة الأولى)، بل بطلب صريح لكل مرة.
-- request_id معرّف طلب إعادة الطباعة من المالك؛ تكراره (نقرتان، إعادة محاولة شبكة) لا يطبع مرتين،
-- وطلب جديد للمستند نفسه يُطبع دائماً.
create table public.accounting_reprint_requests (
  id bigint generated always as identity primary key,
  request_id text not null unique check (length(request_id) between 8 and 100),
  provider text not null check (provider in ('ameen', 'edari')),
  doc_type text not null check (length(doc_type) between 1 and 40),
  doc_id text not null check (length(doc_id) between 1 and 100),
  authorized_by_email text not null,
  authorized_at timestamptz not null default now()
);

create table public.accounting_emitter_reconciliations (
  id bigint generated always as identity primary key,
  ledger_id bigint not null,
  outcome text not null check (outcome in ('emitted', 'not_emitted', 'distinct_document')),
  before jsonb not null,
  evidence text not null check (length(evidence) between 10 and 500
    and evidence !~* '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)\s*[=:]'),
  decided_by_email text not null,
  decided_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- الصلاحيات: قراءة المالك وحده، لا كتابة مباشرة لأي دور، ولا شيء لـanon وservice_role.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['accounting_provider_edari_access', 'accounting_provider_workers', 'accounting_provider_modes',
    'accounting_provider_modes_audit', 'accounting_provider_status', 'accounting_provider_switch_requests',
    'accounting_shadow_compare_runs', 'accounting_rollback_checks', 'accounting_write_leases', 'accounting_write_batches',
    'accounting_write_lease_breaks', 'accounting_emitter_ledger', 'accounting_emitter_reconciliations',
    'accounting_write_lease_grants', 'accounting_reprint_requests'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select on table public.%I to authenticated', t);
    -- is_owner() تعيد false لا NULL، ومع ذلك يُعامل NULL صراحةً كرفض.
    execute format('create policy %I on public.%I for select to authenticated using (coalesce((select public.is_owner()), false))', t || '_owner_select', t);
  end loop;
  -- التسلسلات التي تنشئها هذه الهجرة وحدها، بقائمة صريحة (لا بالبادئة): السياج وأعمدة identity.
  -- صلاحيات Supabase الافتراضية تمنحها؛ تُسحب كلها.
  foreach t in array array[
    'public.accounting_write_fence_seq',
    pg_get_serial_sequence('public.accounting_provider_modes_audit', 'id'),
    pg_get_serial_sequence('public.accounting_provider_switch_requests', 'id'),
    pg_get_serial_sequence('public.accounting_shadow_compare_runs', 'id'),
    pg_get_serial_sequence('public.accounting_rollback_checks', 'id'),
    pg_get_serial_sequence('public.accounting_write_batches', 'id'),
    pg_get_serial_sequence('public.accounting_write_lease_breaks', 'id'),
    pg_get_serial_sequence('public.accounting_emitter_ledger', 'id'),
    pg_get_serial_sequence('public.accounting_emitter_reconciliations', 'id'),
    pg_get_serial_sequence('public.accounting_reprint_requests', 'id')] loop
    if t is null then raise exception 'migration 32: identity sequence not found'; end if;
    execute format('revoke all on sequence %s from public, anon, authenticated, service_role', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- الهوية: المالك، والعامل. فصل كامل بين الدورين:
--   المالك  (app_metadata.role = owner)             : يطلب، يلغي، يكسر القفل، يصالح. لا يحسم.
--   العامل  (app_metadata.role = accounting_worker
--            + مسجّل في accounting_provider_workers): يحسم، يطالب، يقفل، يبلّغ. لا يكسر ولا يصالح.
-- حساب العامل ليس مالكاً، فلا يرى أي بيانات مالك في بقية المنظومة (is_owner = false)،
-- ولا يستطيع مصالحة ما علّقه هو. وحساب مالك لا يصير عاملاً ولو سُجّل في الجدول.
-- ---------------------------------------------------------------------------
create function public.accounting_provider_assert_owner()
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  -- «is not true» يرفض false وNULL معاً؛ و auth.uid() الفارغ رفض أيضاً.
  if public.is_owner() is not true or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  return lower(coalesce(auth.jwt() ->> 'email', ''));
end; $$;

create function public.accounting_provider_assert_worker()
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null
     or lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker'
     or not exists (select 1 from public.accounting_provider_workers w where w.user_id = auth.uid()) then
    raise exception 'not_a_worker' using errcode = '42501';
  end if;
  return lower(coalesce(auth.jwt() ->> 'email', ''));
end; $$;

-- ---------------------------------------------------------------------------
-- التبديل.
-- ---------------------------------------------------------------------------
-- طلب من اللوحة (المالك): لا يبدّل شيئاً.
create function public.accounting_provider_request_switch(
  p_domain text, p_to_primary text, p_to_shadow text default null, p_cutover_at timestamptz default null, p_note text default ''
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_owner(); v_id bigint; v_cur text;
begin
  select primary_provider into v_cur from public.accounting_provider_modes where domain = p_domain;
  if not found then raise exception 'unknown_domain'; end if;
  if p_to_primary = 'edari' and v_cur = 'edari' then
    -- البقاء على الإداري (تعديل الظل وحده): موعد التحويل الأصلي ثابت لا يُستبدل.
    if p_cutover_at is not null then
      raise exception 'cutover_immutable: domain already on edari; its cutover_at cannot change' using errcode = '22023';
    end if;
  elsif p_to_primary = 'edari' then
    if p_cutover_at is null or p_cutover_at < now() then
      raise exception 'cutover_required: edari needs a cutover_at not in the past' using errcode = '22023';
    end if;
  elsif p_cutover_at is not null then
    raise exception 'cutover_only_for_edari' using errcode = '22023';
  end if;
  insert into public.accounting_provider_switch_requests (domain, to_primary, to_shadow, cutover_at, note, requested_by_uid, requested_by_email)
  values (p_domain, p_to_primary, p_to_shadow, p_cutover_at, left(coalesce(p_note, ''), 300), auth.uid(), v_email)
  returning id into v_id;
  return v_id;
end; $$;

create function public.accounting_provider_cancel_switch(p_request_id bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_owner();
begin
  update public.accounting_provider_switch_requests
     set status = 'cancelled', decided_by_email = v_email, decided_at = now()
   where id = p_request_id and status = 'pending';
  return case when found then 'cancelled' else 'not_pending' end;
end; $$;

-- إيقاف طارئ للإداري بقرار المالك وحده، حين لا يمكن انتظار العامل (العامل نفسه معطّل مثلاً).
-- يُطفئ المجال إن كان الإداري مصدره، ويزيل ظل الإداري، ويجرّ مُصدِرات الفواتير التي على
-- الإداري. لا يُفعّل أي مزوّد ولا يعيد شيئاً إلى الأمين: العودة المحاسبية طلب عادي بدليل تراجع.
create function public.accounting_provider_emergency_off(p_domain text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := public.accounting_provider_assert_owner();
  cur public.accounting_provider_modes;
  v_targets text[];
  d text;
  v_before jsonb;
  v_after jsonb;
begin
  if length(btrim(coalesce(p_reason, ''))) < 20 then raise exception 'reason_required' using errcode = '22023'; end if;
  perform 1 from public.accounting_provider_modes order by domain for update;
  select * into cur from public.accounting_provider_modes where domain = p_domain;
  if not found then raise exception 'unknown_domain'; end if;
  if cur.primary_provider <> 'edari' and cur.shadow_provider is distinct from 'edari' then
    return jsonb_build_object('status', 'not_on_edari');
  end if;
  v_targets := array[p_domain];
  if p_domain = 'invoices' and cur.primary_provider = 'edari' then
    v_targets := v_targets || coalesce((select array_agg(m.domain order by m.domain) from public.accounting_provider_modes m
      where m.domain in ('print_auto', 'print_manual', 'reprint', 'archive') and m.primary_provider = 'edari'), '{}');
  end if;
  foreach d in array v_targets loop
    select to_jsonb(m) into v_before from public.accounting_provider_modes m where m.domain = d;
    update public.accounting_provider_modes m
       set primary_provider = case when m.primary_provider = 'edari' then 'off' else m.primary_provider end,
           off_from_provider = case when m.primary_provider = 'edari' then 'edari' else m.off_from_provider end,
           shadow_provider = case when m.shadow_provider = 'edari' then null else m.shadow_provider end,
           shadow_since = case when m.shadow_provider = 'edari' then null else m.shadow_since end,
           updated_at = now(), updated_by_email = v_email
     where m.domain = d;
    select to_jsonb(m) into v_after from public.accounting_provider_modes m where m.domain = d;
    insert into public.accounting_provider_modes_audit (domain, before, after, note, changed_by_email)
    values (d, v_before, v_after, 'emergency_off: ' || left(btrim(p_reason), 480), v_email);
  end loop;
  -- طلب معلّق على مجال أُطفئ طارئاً قد يعيده إلى الإداري لاحقاً: يُلغى ليُعاد تقديمه بعلم المالك.
  update public.accounting_provider_switch_requests
     set status = 'cancelled', reasons = '["emergency_off"]'::jsonb, decided_by_email = v_email, decided_at = now()
   where domain = any (v_targets) and status = 'pending';
  return jsonb_build_object('status', 'off', 'domains', to_jsonb(v_targets));
end; $$;

-- حسم الطلب: العامل يستدعيها، والقاعدة تحسب القرار من أدلتها هي. لا معامل «مسموح».
create function public.accounting_provider_resolve_switch(p_request_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := public.accounting_provider_assert_worker();
  r public.accounting_provider_switch_requests;
  cur public.accounting_provider_modes;
  inv public.accounting_provider_modes;
  v_access public.accounting_provider_edari_access;
  v_rb public.accounting_rollback_checks;
  v_st public.accounting_provider_status;
  v_sa public.accounting_provider_status;
  v_emergency boolean;
  v_reasons text[] := '{}';
  v_targets text[];
  v_days integer;
  d text;
  v_before jsonb;
  v_after jsonb;
begin
  -- ترتيب الأقفال ثابت في كل الدوال: الأوضاع أولاً (بترتيب المجال) ثم الطلب. الإيقاف الطارئ يأخذها
  -- بالترتيب نفسه، فلا يمسك أحدهما الطلب وينتظر الأوضاع بينما يمسك الآخر الأوضاع وينتظر الطلب.
  -- المطالبات والأقفال تأخذ قفل مشاركة على الأوضاع، فلا تبدأ عملية جديدة أثناء الحسم، وكل
  -- عملية بدأت قبله تظهر في فحوص «الجاري» أدناه.
  perform 1 from public.accounting_provider_modes order by domain for update;
  select * into r from public.accounting_provider_switch_requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;
  -- طلب ألغاه الإيقاف الطارئ أو المالك أثناء انتظار الأقفال يُرى هنا بحالته الجديدة.
  if r.status <> 'pending' then raise exception 'request_not_pending'; end if;

  select * into cur from public.accounting_provider_modes where domain = r.domain;
  select * into inv from public.accounting_provider_modes where domain = 'invoices';
  select * into v_access from public.accounting_provider_edari_access where id;

  if r.requested_by_uid = auth.uid() then v_reasons := array_append(v_reasons, 'resolver_is_requester'); end if;

  -- المجالات التي تتغير معاً: تبديل الفواتير يجرّ كل مُصدِر يتبعها (غير المطفأ) ذرياً.
  v_targets := array[r.domain];
  if r.domain = 'invoices' and r.to_primary is distinct from cur.primary_provider then
    v_targets := v_targets || coalesce((select array_agg(m.domain order by m.domain) from public.accounting_provider_modes m
      where m.domain in ('print_auto', 'print_manual', 'reprint', 'archive') and m.primary_provider <> 'off'), '{}');
  end if;

  -- إيقاف الإداري (off) طارئ: يُسمح بلا دليل عودة محاسبية للأمين وبلا انتظار العمليات الجارية،
  -- لأنه لا يُفعّل أي مزوّد: الكاتب والمُصدِر يُرفضان فور الإطفاء، والجاري يُغلق بقفله القائم.
  v_emergency := cur.primary_provider = 'edari' and r.to_primary = 'off';

  if r.to_shadow is not null and r.to_shadow = r.to_primary then v_reasons := array_append(v_reasons, 'shadow_equals_primary'); end if;
  if cur.kind = 'emitter' and r.to_shadow is not null then v_reasons := array_append(v_reasons, 'emitter_cannot_shadow'); end if;
  if cur.kind = 'emitter' and r.domain <> 'telegram' and r.to_primary <> 'off' and r.to_primary is distinct from inv.primary_provider then
    v_reasons := array_append(v_reasons, 'emitter_must_follow_invoices');
  end if;
  if (r.to_primary = 'edari' or r.to_shadow = 'edari') and not coalesce(v_access.read_verified, false) then
    v_reasons := array_append(v_reasons, 'edari_read_unverified');
  end if;
  if r.to_primary = 'edari' and cur.kind = 'write' and not coalesce(v_access.write_verified, false) then
    v_reasons := array_append(v_reasons, 'edari_write_unverified');
  end if;

  -- الانتقال إلى الإداري: فترة ظل نظيفة 7 أيام محسوبة من نتائج المقارن المخزّنة.
  if r.to_primary = 'edari' and cur.primary_provider = 'edari' and r.cutover_at is not null then
    v_reasons := array_append(v_reasons, 'cutover_immutable');
  end if;
  if r.to_primary = 'edari' and cur.primary_provider <> 'edari' then
    if r.cutover_at is null or r.cutover_at < r.requested_at then v_reasons := array_append(v_reasons, 'cutover_invalid'); end if;
    if cur.kind = 'emitter' then
      if inv.primary_provider <> 'edari' then v_reasons := array_append(v_reasons, 'emitter_source_not_on_edari'); end if;
    elsif cur.shadow_provider is distinct from 'edari' or cur.shadow_since > now() - interval '7 days' then
      v_reasons := array_append(v_reasons, 'no_shadow_period');
    else
      -- نتائج فترة الظل الحالية وحدها (نفس shadow_since ونفس المصدر)، لا نتائج فترة سابقة.
      select count(distinct (s.run_at at time zone 'Asia/Damascus')::date) into v_days
        from public.accounting_shadow_compare_runs s
       where s.domain = r.domain and s.shadow_provider = 'edari' and s.shadow_since = cur.shadow_since
         and s.primary_provider = cur.primary_provider
         and s.run_at >= greatest(cur.shadow_since, now() - interval '7 days');
      if v_days < 7 then v_reasons := array_append(v_reasons, 'shadow_not_clean_enough'); end if;
      if exists (select 1 from public.accounting_shadow_compare_runs s
                  where s.domain = r.domain and s.shadow_since = cur.shadow_since
                    and s.run_at >= now() - interval '7 days' and s.total_diffs > 0) then
        v_reasons := array_append(v_reasons, 'unexplained_diffs');
      end if;
    end if;
  end if;

  -- العودة المحاسبية إلى الأمين (من الإداري، أو من إطفاء طارئ للإداري): فحص تراجع حديث (ساعة)
  -- لفترة التحويل الحالية، يثبت أن كل عملية في الإداري موجودة في الأمين، ثم مزامنة لاحقة
  -- للفحص تثبت أن الإداري لم يسجّل حركة بعده.
  if r.to_primary = 'ameen' and cur.kind <> 'emitter'
     and (cur.primary_provider = 'edari' or (cur.primary_provider = 'off' and cur.off_from_provider = 'edari')) then
    select * into v_rb from public.accounting_rollback_checks c where c.domain = r.domain order by c.checked_at desc, c.id desc limit 1;
    if not found then v_reasons := array_append(v_reasons, 'rollback_evidence_missing');
    elsif v_rb.checked_at < now() - interval '60 minutes' then v_reasons := array_append(v_reasons, 'rollback_evidence_stale');
    elsif v_rb.period_cutover_at is distinct from cur.cutover_at then v_reasons := array_append(v_reasons, 'rollback_evidence_other_period');
    else
      if v_rb.missing_in_ameen > 0 then v_reasons := array_append(v_reasons, 'edari_ops_missing_in_ameen'); end if;
      if v_rb.edari_last_txn_at is not null and (v_rb.ameen_last_txn_at is null or v_rb.ameen_last_txn_at < v_rb.edari_last_txn_at) then
        v_reasons := array_append(v_reasons, 'ameen_older_than_edari');
      end if;
      -- دليل المزامنة: اتصال سليم بلا خطأ بعد الفحص، مزامنة لاحقة للفحص وحديثة وليست من المستقبل،
      -- وآخر حركة معروفة لا تتراجع زمنياً. للإداري (لم يتحرك بعد الفحص) وللأمين (وصله كل شيء).
      select * into v_st from public.accounting_provider_status s where s.domain = r.domain and s.provider = 'edari';
      select * into v_sa from public.accounting_provider_status s where s.domain = r.domain and s.provider = 'ameen';
      if v_st.domain is null or v_st.last_sync_at is null or v_st.last_sync_at < v_rb.checked_at then
        v_reasons := array_append(v_reasons, 'edari_not_synced_after_check');
      elsif v_st.connection <> 'ok' then v_reasons := array_append(v_reasons, 'edari_connection_not_ok');
      elsif v_st.last_error_at is not null and v_st.last_error_at >= v_rb.checked_at then
        v_reasons := array_append(v_reasons, 'edari_error_after_check');
      elsif v_st.last_sync_at > now() + interval '1 minute' then v_reasons := array_append(v_reasons, 'edari_sync_in_future');
      elsif v_st.last_sync_at < now() - interval '15 minutes' then v_reasons := array_append(v_reasons, 'edari_sync_stale');
      elsif v_st.last_source_txn_at is null then v_reasons := array_append(v_reasons, 'edari_last_txn_unknown');
      elsif v_st.last_source_txn_at > now() + interval '1 minute' then v_reasons := array_append(v_reasons, 'edari_txn_in_future');
      elsif v_rb.edari_last_txn_at is not null and v_st.last_source_txn_at < v_rb.edari_last_txn_at then
        v_reasons := array_append(v_reasons, 'edari_txn_regressed');
      elsif v_st.last_source_txn_at > coalesce(v_rb.edari_last_txn_at, v_rb.period_cutover_at) then
        v_reasons := array_append(v_reasons, 'edari_moved_after_check');
      end if;
      if v_sa.domain is null or v_sa.last_sync_at is null or v_sa.last_sync_at < v_rb.checked_at then
        v_reasons := array_append(v_reasons, 'ameen_not_synced_after_check');
      elsif v_sa.connection <> 'ok' then v_reasons := array_append(v_reasons, 'ameen_connection_not_ok');
      elsif v_sa.last_error_at is not null and v_sa.last_error_at >= v_rb.checked_at then
        v_reasons := array_append(v_reasons, 'ameen_error_after_check');
      elsif v_sa.last_sync_at > now() + interval '1 minute' or v_sa.last_sync_at < now() - interval '15 minutes' then
        v_reasons := array_append(v_reasons, 'ameen_sync_not_fresh');
      elsif v_sa.last_source_txn_at is null or v_sa.last_source_txn_at > now() + interval '1 minute' then
        v_reasons := array_append(v_reasons, 'ameen_last_txn_invalid');
      elsif v_rb.ameen_last_txn_at is not null and v_sa.last_source_txn_at < v_rb.ameen_last_txn_at then
        v_reasons := array_append(v_reasons, 'ameen_txn_regressed');
      end if;
    end if;
  end if;

  -- لا تبديل أثناء كتابة أو إصدار جارٍ أو غير محسوم في أي مجال سيتغير (عدا الإيقاف الطارئ للإداري).
  if not v_emergency then
    if exists (select 1 from public.accounting_write_leases l where l.domain = any (v_targets)) then
      v_reasons := array_append(v_reasons, 'write_lease_active');
    end if;
    if exists (select 1 from public.accounting_write_batches b where b.domain = any (v_targets) and b.status in ('started', 'in_doubt', 'mismatch')) then
      v_reasons := array_append(v_reasons, 'write_batch_unresolved');
    end if;
    if exists (select 1 from public.accounting_emitter_ledger e where e.emitter = any (v_targets) and e.confirmed_at is null) then
      v_reasons := array_append(v_reasons, 'emissions_in_flight');
    end if;
  end if;
  -- الإيقاف الطارئ لا ينتظر الجاري، لكنه لا يسمح بأثر جديد: الأوضاع مقفلة الآن، وبعد الإطفاء ترفض
  -- المطالبة وبدء الأثر وفتح الدفعة وتجديد القفل. ما بدأ أثره قبله يُغلق بتأكيده، وما لم يبدأ يُحرَّر.

  if cardinality(v_reasons) > 0 then
    update public.accounting_provider_switch_requests
       set status = 'rejected', reasons = to_jsonb(v_reasons), decided_by_email = v_email, decided_at = now()
     where id = p_request_id;
    return jsonb_build_object('id', p_request_id, 'status', 'rejected', 'reasons', to_jsonb(v_reasons));
  end if;

  -- الشروط مستوفاة لكن موعد التحويل لم يحن: يبقى الطلب معلّقاً بلا أي تغيير، ويُعاد فحص
  -- كل الأدلة عند الحسم التالي بعد حلول الموعد.
  if r.to_primary = 'edari' and cur.primary_provider <> 'edari' and r.cutover_at > now() then
    return jsonb_build_object('id', p_request_id, 'status', 'pending', 'reason', 'cutover_not_reached', 'cutover_at', r.cutover_at);
  end if;

  foreach d in array v_targets loop
    select to_jsonb(m) into v_before from public.accounting_provider_modes m where m.domain = d;
    update public.accounting_provider_modes m
       set primary_provider = r.to_primary,
           shadow_provider = case when d = r.domain then r.to_shadow end,
           shadow_since = case when d <> r.domain or r.to_shadow is null then null
                               when r.to_shadow is not distinct from m.shadow_provider then m.shadow_since
                               else now() end,
           -- فترة التحويل: تبدأ بانتقال إلى الإداري، وتبقى كما هي عند تعديل الظل أو الإطفاء،
           -- وتُغلق بالعودة إلى الأمين.
           cutover_at = case when r.to_primary = 'ameen' then null
                             when r.to_primary = 'edari' and m.primary_provider <> 'edari' then r.cutover_at
                             else m.cutover_at end,
           approved_by_email = case when r.to_primary = 'ameen' then null
                                    when r.to_primary = 'edari' and m.primary_provider <> 'edari' then r.requested_by_email
                                    else m.approved_by_email end,
           approved_at = case when r.to_primary = 'ameen' then null
                              when r.to_primary = 'edari' and m.primary_provider <> 'edari' then r.requested_at
                              else m.approved_at end,
           off_from_provider = case when r.to_primary <> 'off' then null
                                    when m.primary_provider = 'off' then m.off_from_provider
                                    else m.primary_provider end,
           updated_at = now(), updated_by_email = v_email
     where m.domain = d;
    select to_jsonb(m) into v_after from public.accounting_provider_modes m where m.domain = d;
    insert into public.accounting_provider_modes_audit (domain, before, after, request_id, changed_by_email)
    values (d, v_before, v_after, p_request_id, v_email);
  end loop;
  update public.accounting_provider_switch_requests
     set status = 'applied', reasons = '[]'::jsonb, applied_domains = to_jsonb(v_targets), decided_by_email = v_email, decided_at = now()
   where id = p_request_id;
  return jsonb_build_object('id', p_request_id, 'status', 'applied', 'domains', to_jsonb(v_targets));
end; $$;

create function public.accounting_provider_report_status(
  p_domain text, p_provider text, p_connection text, p_last_sync_at timestamptz, p_last_source_txn_at timestamptz,
  p_last_error text default null, p_frozen_since timestamptz default null, p_diff_count integer default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.accounting_provider_assert_worker();
  if p_last_sync_at > now() + interval '1 minute' or p_last_source_txn_at > now() + interval '1 minute' then
    raise exception 'status_time_in_future' using errcode = '22023';
  end if;
  insert into public.accounting_provider_status as s
    (domain, provider, connection, last_sync_at, last_source_txn_at, last_error_at, last_error, frozen_since, diff_count, updated_at)
  values (p_domain, p_provider, p_connection, p_last_sync_at, p_last_source_txn_at,
          case when p_last_error is not null then now() end,
          -- رسالة الخطأ قد تحمل سلسلة اتصال من استثناء SQL: تُطمس القيم الحساسة قبل التخزين.
          left(regexp_replace(p_last_error, '\m(password|pwd|passwd|secret|token|api[_-]?key|user id|uid)(\s*[=:]\s*)[^;,\s]*', '\1\2***', 'gi'), 500), p_frozen_since, p_diff_count, now())
  on conflict (domain, provider) do update set
    connection = excluded.connection,
    last_sync_at = coalesce(excluded.last_sync_at, s.last_sync_at),
    last_source_txn_at = coalesce(excluded.last_source_txn_at, s.last_source_txn_at),
    last_error_at = coalesce(excluded.last_error_at, s.last_error_at),
    last_error = coalesce(excluded.last_error, s.last_error),
    frozen_since = excluded.frozen_since,
    diff_count = coalesce(excluded.diff_count, s.diff_count),
    updated_at = now();
end; $$;

create function public.accounting_shadow_record_run(p_domain text, p_total integer, p_by_kind jsonb, p_sample jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_worker(); m public.accounting_provider_modes; v_id bigint;
begin
  select * into m from public.accounting_provider_modes where domain = p_domain;
  if not found then raise exception 'unknown_domain'; end if;
  if m.shadow_provider is null or m.primary_provider = 'off' then raise exception 'domain_has_no_shadow'; end if;
  insert into public.accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, by_kind, sample, recorded_by_email)
  values (p_domain, m.primary_provider, m.shadow_provider, m.shadow_since, p_total, coalesce(p_by_kind, '{}'::jsonb), coalesce(p_sample, '[]'::jsonb), v_email)
  returning id into v_id;
  return v_id;
end; $$;

create function public.accounting_provider_record_rollback_check(
  p_domain text, p_edari_ops integer, p_missing integer, p_ameen_last_txn_at timestamptz, p_edari_last_txn_at timestamptz, p_sample jsonb default '[]'::jsonb
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_worker(); m public.accounting_provider_modes; v_id bigint;
begin
  select * into m from public.accounting_provider_modes where domain = p_domain;
  if not found or not (m.primary_provider = 'edari' or (m.primary_provider = 'off' and m.off_from_provider = 'edari')) then
    raise exception 'domain_not_on_edari';
  end if;
  -- الفحص يغطي فترة التحويل الحالية حتى آخر حركة فعلية في الإداري: إن وُجدت عمليات فآخرها إلزامي
  -- ويقع داخل الفترة.
  if coalesce(p_edari_ops, 0) > 0 and (p_edari_last_txn_at is null or p_edari_last_txn_at < m.cutover_at) then
    raise exception 'edari_last_txn_required_within_period' using errcode = '22023';
  end if;
  if coalesce(p_edari_ops, 0) > 0 and p_ameen_last_txn_at is null then
    raise exception 'ameen_last_txn_required' using errcode = '22023';
  end if;
  if p_edari_last_txn_at > now() + interval '1 minute' or p_ameen_last_txn_at > now() + interval '1 minute' then
    raise exception 'txn_time_in_future' using errcode = '22023';
  end if;
  insert into public.accounting_rollback_checks (domain, edari_ops_count, missing_in_ameen, ameen_last_txn_at, edari_last_txn_at, period_cutover_at, sample, checked_by_email)
  values (p_domain, p_edari_ops, p_missing, p_ameen_last_txn_at, p_edari_last_txn_at, m.cutover_at, coalesce(p_sample, '[]'::jsonb), v_email)
  returning id into v_id;
  return v_id;
end; $$;

-- ---------------------------------------------------------------------------
-- قفل الكتابة: الهدف النشط وحده، دورة واحدة، ورقم سياج يتغير مع كل مالك جديد للقفل.
-- انتهاء المهلة لا يمنح القفل لغيره: العامل القديم قد يكون متوقفاً مؤقتاً لا ميتاً.
-- ---------------------------------------------------------------------------
create function public.accounting_provider_acquire_write_lease(p_domain text, p_holder text, p_token text, p_ttl_seconds integer default 300)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  m public.accounting_provider_modes;
  l public.accounting_write_leases;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_holder is null or p_holder not in ('ameen', 'edari') then raise exception 'invalid_holder' using errcode = '22023'; end if;
  if p_ttl_seconds is null or p_ttl_seconds < 30 or p_ttl_seconds > 3600 then raise exception 'invalid_ttl'; end if;
  select * into m from public.accounting_provider_modes where domain = p_domain for share;
  if not found or m.kind <> 'write' then raise exception 'not_a_write_domain'; end if;
  if m.primary_provider <> p_holder then
    return jsonb_build_object('granted', false, 'reason', 'not_active_target');
  end if;
  -- دفعة غير محسومة (فقدان قفل، كتابة جزئية) أو غير مطابقة تحجب أي كتابة جديدة حتى المصالحة.
  if exists (select 1 from public.accounting_write_batches b where b.domain = p_domain and b.status in ('in_doubt', 'mismatch')) then
    return jsonb_build_object('granted', false, 'reason', 'write_batch_unreconciled');
  end if;
  -- رمز سبق منحه ولم يعد صاحب القفل الحالي (حُرّر، كُسر، أو لمجال آخر) لا يُمنح مرة ثانية:
  -- عامل قديم يعيد استعمال رمزه لا يحصل على قفل جديد يختلط بدورته القديمة.
  if exists (select 1 from public.accounting_write_lease_grants g where g.token = p_token)
     and not exists (select 1 from public.accounting_write_leases w where w.domain = p_domain and w.token = p_token) then
    return jsonb_build_object('granted', false, 'reason', 'token_reused');
  end if;
  -- أول إدراج يحجز المفتاح الفريد؛ المتزامن معه لا يُدرج شيئاً ثم يرى الصف بقفل تحديث.
  insert into public.accounting_write_leases (domain, holder, token, fence, acquired_at, renewed_at, expires_at)
  values (p_domain, p_holder, p_token, nextval('public.accounting_write_fence_seq'), now(), now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (domain) do nothing
  returning * into l;
  if found then
    insert into public.accounting_write_lease_grants (fence, domain, holder, token) values (l.fence, l.domain, l.holder, l.token);
    return jsonb_build_object('granted', true, 'fence', l.fence, 'expires_at', l.expires_at);
  end if;
  select * into l from public.accounting_write_leases where domain = p_domain for update;
  if l.token is not distinct from p_token then
    if l.expires_at <= now() then
      -- المالك نفسه فقد القفل بانتهاء المهلة: يتوقف ولا يجدّد، فقد يكون غيره قد بدأ بعد كسر.
      return jsonb_build_object('granted', false, 'reason', 'lease_expired_stop', 'fence', l.fence);
    end if;
    update public.accounting_write_leases set renewed_at = now(), expires_at = now() + make_interval(secs => p_ttl_seconds)
     where domain = p_domain returning * into l;
    return jsonb_build_object('granted', true, 'fence', l.fence, 'expires_at', l.expires_at, 'renewed', true);
  end if;
  if l.expires_at <= now() then
    return jsonb_build_object('granted', false, 'reason', 'stale_lease_needs_break', 'until', l.expires_at, 'fence', l.fence);
  end if;
  return jsonb_build_object('granted', false, 'reason', case when l.holder = p_holder then 'held_by_other_run' else 'held_by_other' end, 'until', l.expires_at);
end; $$;

-- التحرير بالرمز والسياج معاً، وبقفل السطر أولاً (الترتيب: القفل ← الدفعة): عامل قديم لا يحرر قفل غيره.
create function public.accounting_provider_release_write_lease(p_domain text, p_token text, p_fence bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare l public.accounting_write_leases;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_fence is null then raise exception 'fence_required' using errcode = '22023'; end if;
  select * into l from public.accounting_write_leases where domain = p_domain for update;
  if not found or l.token is distinct from p_token or l.fence is distinct from p_fence then return false; end if;
  if exists (select 1 from public.accounting_write_batches b where b.domain = p_domain and b.fence = p_fence and b.status = 'started') then
    raise exception 'batch_unfinished: finish the write batch before releasing the lease';
  end if;
  delete from public.accounting_write_leases where domain = p_domain and token = p_token and fence = p_fence;
  update public.accounting_write_lease_grants set ended_at = now(), end_reason = 'released' where fence = p_fence and ended_at is null;
  return true;
end; $$;

-- كسر قفل منتهٍ: قرار المالك بدليل مكتوب أن العامل القديم متوقف فعلاً. الدفعة التي بدأها
-- ولم تُحسم تصير in_doubt، ولا يُمنح قفل جديد حتى تُصالَح.
create function public.accounting_provider_break_write_lease(p_domain text, p_token text, p_evidence text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_owner(); l public.accounting_write_leases;
begin
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  select * into l from public.accounting_write_leases where domain = p_domain for update;
  if not found then return 'no_lease'; end if;
  if l.token is distinct from p_token then return 'token_mismatch'; end if;
  if l.expires_at > now() then raise exception 'lease_still_live'; end if;
  insert into public.accounting_write_lease_breaks (domain, holder, token, fence, expired_at, evidence, broken_by_email)
  values (l.domain, l.holder, l.token, l.fence, l.expires_at, btrim(coalesce(p_evidence, '')), v_email);
  update public.accounting_write_batches set status = 'in_doubt' where domain = p_domain and token = l.token and status = 'started';
  delete from public.accounting_write_leases where domain = p_domain;
  update public.accounting_write_lease_grants set ended_at = now(), end_reason = 'broken' where fence = l.fence and ended_at is null;
  return 'broken';
end; $$;

-- دفعة كتابة: تُفتح فقط والقفل حيّ بنفس الرمز والسياج، والكاتب ما زال الهدف النشط.
create function public.accounting_write_batch_begin(p_domain text, p_token text, p_fence bigint, p_batch_id text, p_entries integer)
returns bigint language plpgsql security definer set search_path = '' as $$
declare m public.accounting_provider_modes; l public.accounting_write_leases; v_id bigint;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_fence is null then raise exception 'fence_required' using errcode = '22023'; end if;
  select * into m from public.accounting_provider_modes where domain = p_domain for share;
  if not found or m.kind <> 'write' then raise exception 'not_a_write_domain'; end if;
  select * into l from public.accounting_write_leases where domain = p_domain for update;
  if not found or l.token is distinct from p_token or l.fence is distinct from p_fence then raise exception 'lease_lost'; end if;
  if l.expires_at <= now() then raise exception 'lease_expired'; end if;
  if m.primary_provider <> l.holder then raise exception 'writer_not_active'; end if;
  if exists (select 1 from public.accounting_write_batches b where b.domain = p_domain and b.status in ('in_doubt', 'mismatch')) then
    raise exception 'write_batch_unreconciled';
  end if;
  if p_batch_id is null or length(p_batch_id) not between 1 and 100 then raise exception 'batch_id_required' using errcode = '22023'; end if;
  -- مفتاح الدفعة داخل دورة القفل: إعادة نداء الفتح نفسه (انقطاع شبكة) تعيد الدفعة الجارية نفسها،
  -- وأي استعمال آخر للمفتاح في الدورة نفسها (بعد إغلاقها) مرفوض: لا تُكتب الدفعة مرتين.
  select id into v_id from public.accounting_write_batches b
   where b.domain = p_domain and b.fence = p_fence and b.batch_id = p_batch_id and b.status = 'started' and b.token = p_token;
  if found then return v_id; end if;
  if exists (select 1 from public.accounting_write_batches b where b.domain = p_domain and b.fence = p_fence and b.batch_id = p_batch_id) then
    raise exception 'batch_id_reused_in_run' using errcode = '23505';
  end if;
  insert into public.accounting_write_batches (domain, holder, token, fence, batch_id, entries)
  values (p_domain, l.holder, p_token, p_fence, p_batch_id, p_entries)
  returning id into v_id;
  return v_id;
end; $$;

create function public.accounting_write_batch_finish(p_batch bigint, p_token text, p_status text)
returns text language plpgsql security definer set search_path = '' as $$
declare b public.accounting_write_batches; v_lost boolean; v_domain text;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_status is null or p_status not in ('verified', 'mismatch', 'failed', 'in_doubt') then raise exception 'invalid_status'; end if;
  -- ترتيب الأقفال كالكسر: سطر القفل أولاً ثم الدفعة، فلا يتقاطعان (deadlock).
  select domain into v_domain from public.accounting_write_batches where id = p_batch;
  if not found then raise exception 'batch_not_found'; end if;
  perform 1 from public.accounting_write_leases where domain = v_domain for update;
  select * into b from public.accounting_write_batches where id = p_batch for update;
  if b.token is distinct from p_token then return 'token_mismatch'; end if;
  if b.status <> 'started' then return 'not_started:' || b.status; end if;
  v_lost := not exists (select 1 from public.accounting_write_leases l
                         where l.domain = b.domain and l.token = p_token and l.fence = b.fence and l.expires_at > now());
  -- فُقد القفل أثناء الكتابة ⇒ لا يُوثق بأي نتيجة يعلنها الكاتب (ولا بـ«فشل بلا أثر»):
  -- تُعلَّق الدفعة in_doubt. وmismatch تبقى كما هي؛ وكلتاهما تحجبان الكتابة حتى المصالحة.
  update public.accounting_write_batches
     set status = case when v_lost then 'in_doubt' else p_status end,
         lease_lost_at_finish = v_lost, finished_at = now()
   where id = p_batch;
  return case when v_lost then p_status || ':lease_lost' else p_status end;
end; $$;

create function public.accounting_write_batch_reconcile(p_batch bigint, p_outcome text, p_evidence text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_email text := public.accounting_provider_assert_owner(); b public.accounting_write_batches;
begin
  if p_outcome is null or p_outcome not in ('applied', 'not_applied') then raise exception 'invalid_outcome'; end if;
  if length(btrim(coalesce(p_evidence, ''))) < 10 then raise exception 'evidence_required'; end if;
  select * into b from public.accounting_write_batches where id = p_batch for update;
  if not found then raise exception 'batch_not_found'; end if;
  if b.status not in ('in_doubt', 'mismatch') then return 'not_unreconciled:' || b.status; end if;
  update public.accounting_write_batches
     set status = 'reconciled_' || p_outcome, reconcile_evidence = btrim(p_evidence), reconciled_by_email = v_email, reconciled_at = now()
   where id = p_batch;
  return 'reconciled_' || p_outcome;
end; $$;

-- ---------------------------------------------------------------------------
-- المُصدِر: مطالبة قبل الأثر، ثم تأكيد بعد نجاحه أو تحرير عند فشل مؤكد قبل أي أثر.
--   emit=true  ⇒ نفّذ الأثر ثم finish(true)؛ finish(false) فقط إن تيقّنت أن لا أثر حصل.
--   emit=false ⇒ لا تفعل شيئاً. in_doubt = مطالبة قديمة بلا تأكيد: قد يكون الأثر حصل
--               ثم مات العامل، فلا إعادة تلقائية أبداً؛ المصالحة بدليل تحسمها.
-- ---------------------------------------------------------------------------
create function public.accounting_emitter_claim(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_doc_key text, p_doc_date date,
  p_created_at timestamptz, p_migrated boolean, p_token text, p_fingerprint text default null, p_stale_seconds integer default 900
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  e public.accounting_provider_modes;
  i public.accounting_provider_modes;
  v_active text;
  v_cutover timestamptz;
  v_doc text := lower(btrim(coalesce(p_doc_id, '')));
  v_key text := lower(btrim(coalesce(p_doc_key, '')));
  r public.accounting_emitter_ledger;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_provider is null or p_provider not in ('ameen', 'edari') then raise exception 'invalid_provider' using errcode = '22023'; end if;
  if p_doc_type is null or length(p_doc_type) not between 1 and 40 then raise exception 'doc_type_required' using errcode = '22023'; end if;
  if p_stale_seconds is null or p_stale_seconds < 60 or p_stale_seconds > 86400 then raise exception 'invalid_stale_seconds'; end if;
  if v_doc = '' or v_key = '' then raise exception 'doc_identity_required'; end if;
  if p_doc_date is null then raise exception 'doc_date_required'; end if;
  -- قفل مشاركة على المُصدِر والفواتير بترتيب ثابت: الحسم (قفل تحديث) ينتظر هذه المطالبة أو العكس.
  perform 1 from public.accounting_provider_modes where domain in (p_emitter, 'invoices') order by domain for share;
  select * into e from public.accounting_provider_modes where domain = p_emitter;
  if not found or e.kind <> 'emitter' then raise exception 'unknown_emitter'; end if;
  select * into i from public.accounting_provider_modes where domain = 'invoices';
  v_active := case when p_emitter = 'telegram' then e.primary_provider
                   when e.primary_provider = 'off' then 'off' else i.primary_provider end;
  if v_active = 'off' then return jsonb_build_object('emit', false, 'reason', 'emitter_off'); end if;
  if v_active <> p_provider then return jsonb_build_object('emit', false, 'reason', 'suppress_inactive_provider'); end if;
  -- المنقول من الأمين لا يُصدَر أبداً؛ وعدم التصريح (NULL) يُعامل كمنقول.
  if p_migrated is not false then return jsonb_build_object('emit', false, 'reason', 'suppress_migrated'); end if;
  if p_provider = 'edari' then
    v_cutover := case when p_emitter = 'telegram' then coalesce(e.cutover_at, i.cutover_at) else i.cutover_at end;
    if v_cutover is null then return jsonb_build_object('emit', false, 'reason', 'suppress_no_cutover'); end if;
    if p_created_at is null then return jsonb_build_object('emit', false, 'reason', 'suppress_unknown_created_at'); end if;
    if p_created_at < v_cutover then return jsonb_build_object('emit', false, 'reason', 'suppress_before_cutover'); end if;
    if p_doc_date < (v_cutover at time zone 'Asia/Damascus')::date then
      return jsonb_build_object('emit', false, 'reason', 'suppress_historical_date');
    end if;
  end if;

  insert into public.accounting_emitter_ledger (emitter, provider, doc_type, doc_id, doc_key, doc_date, claim_token, stale_after, fingerprint)
  values (p_emitter, p_provider, p_doc_type, v_doc, v_key, p_doc_date, p_token, now() + make_interval(secs => p_stale_seconds), p_fingerprint)
  on conflict do nothing
  returning * into r;
  if found then return jsonb_build_object('emit', true, 'reason', 'claimed'); end if;

  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if found then
    if r.confirmed_at is not null then return jsonb_build_object('emit', false, 'reason', 'already_emitted'); end if;
    -- لا يُمنح emit=true مرتين أبداً، ولا لصاحب المطالبة نفسه: تكرار النداء بنفس الرمز قد يكون
    -- إعادة محاولة بعد أثر حصل. المطالبة القديمة غير المحسومة تبقى in_doubt حتى المصالحة.
    if r.stale_after <= now() then
      return jsonb_build_object('emit', false, 'reason', 'in_doubt');
    end if;
    if r.claim_token = p_token then return jsonb_build_object('emit', false, 'reason', 'already_claimed'); end if;
    return jsonb_build_object('emit', false, 'reason', 'in_progress');
  end if;

  -- المفتاح المحاسبي محجوز لمستند آخر.
  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and doc_type = p_doc_type and doc_key = v_key
   for update;
  if not found then return jsonb_build_object('emit', false, 'reason', 'retry'); end if;
  if r.provider <> p_provider then
    return jsonb_build_object('emit', false, 'reason',
      case when r.confirmed_at is not null then 'already_emitted_other_provider' else 'in_progress_other_provider' end);
  end if;
  -- نفس المزوّد ومعرّف داخلي مختلف لنفس الرقم والتاريخ: رقم أُعيد استعماله أو خطأ ربط. يحسمه المالك.
  return jsonb_build_object('emit', false, 'reason', 'doc_key_conflict');
end; $$;

-- إعلان بدء الأثر، مباشرة قبل الطباعة أو الرفع أو الإرسال: يعيد فحص الوضع تحت قفل المشاركة.
--   go=true  ⇒ نفّذ الأثر الآن.
--   go=false ⇒ لا تنفّذ. مجال مطفأ أو مزوّد تغيّر ⇒ تُحرَّر المطالبة (لم يحصل أثر). مطالبة متقادمة ⇒
--              تبقى in_doubt للمصالحة. بدء معلن سابقاً ⇒ لا بدء ثانٍ (قد يكون الأثر حصل).
create function public.accounting_emitter_begin_effect(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_token text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  e public.accounting_provider_modes;
  i public.accounting_provider_modes;
  v_active text;
  v_doc text := lower(btrim(coalesce(p_doc_id, '')));
  r public.accounting_emitter_ledger;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  -- ترتيب الأقفال: الأوضاع (مشاركة) ← سطر الدفتر.
  perform 1 from public.accounting_provider_modes where domain in (p_emitter, 'invoices') order by domain for share;
  select * into e from public.accounting_provider_modes where domain = p_emitter;
  if not found or e.kind <> 'emitter' then raise exception 'unknown_emitter'; end if;
  select * into i from public.accounting_provider_modes where domain = 'invoices';
  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if not found then return jsonb_build_object('go', false, 'reason', 'not_claimed'); end if;
  if r.claim_token is distinct from p_token then return jsonb_build_object('go', false, 'reason', 'token_mismatch'); end if;
  if r.confirmed_at is not null then return jsonb_build_object('go', false, 'reason', 'already_emitted'); end if;
  if r.effect_started_at is not null then return jsonb_build_object('go', false, 'reason', 'effect_already_started'); end if;
  if r.stale_after <= now() then return jsonb_build_object('go', false, 'reason', 'claim_stale'); end if;
  v_active := case when p_emitter = 'telegram' then e.primary_provider
                   when e.primary_provider = 'off' then 'off' else i.primary_provider end;
  if v_active is distinct from r.provider then
    delete from public.accounting_emitter_ledger where id = r.id;
    return jsonb_build_object('go', false, 'reason', case when v_active = 'off' then 'emitter_off' else 'suppress_inactive_provider' end);
  end if;
  update public.accounting_emitter_ledger set effect_started_at = now() where id = r.id;
  return jsonb_build_object('go', true, 'reason', 'effect_started');
end; $$;

create function public.accounting_emitter_finish(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_token text, p_success boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare v_doc text := lower(btrim(coalesce(p_doc_id, ''))); r public.accounting_emitter_ledger;
begin
  perform public.accounting_provider_assert_worker();
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_success is null then raise exception 'invalid_success'; end if;
  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if not found then return 'not_claimed'; end if;
  if r.confirmed_at is not null then return 'already_confirmed'; end if;
  if r.claim_token is distinct from p_token then return 'token_mismatch'; end if;
  if p_success then
    -- لا تأكيد لأثر لم يُعلن بدؤه: البدء هو نقطة الفحص الأخيرة للوضع.
    if r.effect_started_at is null then return 'effect_not_begun'; end if;
    update public.accounting_emitter_ledger set confirmed_at = now() where id = r.id;
    return 'confirmed';
  end if;
  delete from public.accounting_emitter_ledger where id = r.id;
  return 'released';
end; $$;

-- مصالحة مطالبة غير محسومة أو مفتاح متعارض — قرار المالك بدليل (سجل الطابعة، ملف Drive، رسالة...).
--   emitted           : الأثر حصل ⇒ تأكيد، فلا يُعاد.
--   not_emitted       : الأثر لم يحصل ⇒ حذف المطالبة، فتُصدِره المطالبة التالية مرة واحدة.
--   distinct_document : مستند مختلف بنفس المفتاح ⇒ يُميَّز مفتاح السطر القديم بمعرّفه فيتحرر المفتاح.
create function public.accounting_emitter_reconcile(
  p_emitter text, p_provider text, p_doc_type text, p_doc_id text, p_outcome text, p_evidence text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_email text := public.accounting_provider_assert_owner();
  v_doc text := lower(btrim(coalesce(p_doc_id, '')));
  r public.accounting_emitter_ledger;
begin
  if p_outcome is null or p_outcome not in ('emitted', 'not_emitted', 'distinct_document') then raise exception 'invalid_outcome'; end if;
  select * into r from public.accounting_emitter_ledger
   where emitter = p_emitter and provider = p_provider and doc_type = p_doc_type and doc_id = v_doc
   for update;
  if not found then return 'not_claimed'; end if;
  if p_outcome <> 'distinct_document' and r.confirmed_at is not null then return 'already_confirmed'; end if;
  -- لا مصالحة لمطالبة ما زال عاملها قادراً على التنفيذ: قبل تقادمها يستطيع البدء، وبعد إعلان البدء
  -- يُمهل مثل مدتها كاملة. فلا تُحذف مطالبة يطبعها عاملها الآن ثم تُعاد طباعتها.
  if r.confirmed_at is null and (r.stale_after > now()
       or (r.effect_started_at is not null and r.effect_started_at + (r.stale_after - r.claimed_at) > now())) then
    return 'claim_still_active';
  end if;
  insert into public.accounting_emitter_reconciliations (ledger_id, outcome, before, evidence, decided_by_email)
  values (r.id, p_outcome, to_jsonb(r), btrim(coalesce(p_evidence, '')), v_email);
  if p_outcome = 'emitted' then
    update public.accounting_emitter_ledger set confirmed_at = now() where id = r.id;
  elsif p_outcome = 'not_emitted' then
    delete from public.accounting_emitter_ledger where id = r.id;
  else
    update public.accounting_emitter_ledger set doc_key = left(r.doc_key || '~' || r.doc_id, 200) where id = r.id;
  end if;
  return p_outcome;
end; $$;

-- إعادة طباعة يدوية مقصودة: نفس شروط المزوّد النشط والمنقول وما قبل التحويل، بلا منع «طُبع سابقاً».
-- كل طلب (request_id) يُسمح مرة واحدة؛ تكراره ليس إعادة طباعة جديدة.
create function public.accounting_reprint_authorize(
  p_provider text, p_doc_type text, p_doc_id text, p_request_id text, p_doc_date date, p_created_at timestamptz, p_migrated boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := public.accounting_provider_assert_worker();
  e public.accounting_provider_modes;
  i public.accounting_provider_modes;
  v_active text;
  v_doc text := lower(btrim(coalesce(p_doc_id, '')));
begin
  if p_request_id is null or length(p_request_id) not between 8 and 100 then raise exception 'request_id_required' using errcode = '22023'; end if;
  if p_provider is null or p_provider not in ('ameen', 'edari') then raise exception 'invalid_provider' using errcode = '22023'; end if;
  if p_doc_type is null or length(p_doc_type) not between 1 and 40 or v_doc = '' then raise exception 'doc_identity_required' using errcode = '22023'; end if;
  perform 1 from public.accounting_provider_modes where domain in ('invoices', 'reprint') order by domain for share;
  select * into i from public.accounting_provider_modes where domain = 'invoices';
  select * into e from public.accounting_provider_modes where domain = 'reprint';
  v_active := case when e.primary_provider = 'off' then 'off' else i.primary_provider end;
  if v_active = 'off' then return jsonb_build_object('go', false, 'reason', 'emitter_off'); end if;
  if v_active <> p_provider then return jsonb_build_object('go', false, 'reason', 'suppress_inactive_provider'); end if;
  if p_provider = 'edari' then
    if p_migrated is not false then return jsonb_build_object('go', false, 'reason', 'suppress_migrated'); end if;
    if i.cutover_at is null or p_created_at is null or p_created_at < i.cutover_at
       or p_doc_date is null or p_doc_date < (i.cutover_at at time zone 'Asia/Damascus')::date then
      return jsonb_build_object('go', false, 'reason', 'suppress_before_cutover');
    end if;
  end if;
  insert into public.accounting_reprint_requests (request_id, provider, doc_type, doc_id, authorized_by_email)
  values (p_request_id, p_provider, p_doc_type, v_doc, v_email)
  on conflict (request_id) do nothing;
  if not found then return jsonb_build_object('go', false, 'reason', 'request_already_authorized'); end if;
  return jsonb_build_object('go', true, 'reason', 'reprint_authorized');
end; $$;

-- ---------------------------------------------------------------------------
-- صلاحيات الدوال: تُسحب كلها من public/anon/authenticated/service_role، ثم تُمنح
-- الواجهات وحدها لـauthenticated. وكل دالة تتحقق داخلياً من المالك أو العامل.
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  -- الدوال التي تنشئها هذه الهجرة وحدها، بقائمة صريحة (لا بالبادئة)، بما فيها الداخلية.
  foreach f in array array[
    'public.accounting_provider_modes_validate()',
    'public.accounting_provider_assert_owner()',
    'public.accounting_provider_assert_worker()',
    'public.accounting_provider_request_switch(text, text, text, timestamptz, text)',
    'public.accounting_provider_cancel_switch(bigint)',
    'public.accounting_provider_emergency_off(text, text)',
    'public.accounting_provider_resolve_switch(bigint)',
    'public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer)',
    'public.accounting_shadow_record_run(text, integer, jsonb, jsonb)',
    'public.accounting_provider_record_rollback_check(text, integer, integer, timestamptz, timestamptz, jsonb)',
    'public.accounting_provider_acquire_write_lease(text, text, text, integer)',
    'public.accounting_provider_release_write_lease(text, text, bigint)',
    'public.accounting_provider_break_write_lease(text, text, text)',
    'public.accounting_write_batch_begin(text, text, bigint, text, integer)',
    'public.accounting_write_batch_finish(bigint, text, text)',
    'public.accounting_write_batch_reconcile(bigint, text, text)',
    'public.accounting_emitter_claim(text, text, text, text, text, date, timestamptz, boolean, text, text, integer)',
    'public.accounting_emitter_begin_effect(text, text, text, text, text)',
    'public.accounting_emitter_finish(text, text, text, text, text, boolean)',
    'public.accounting_emitter_reconcile(text, text, text, text, text, text)',
    'public.accounting_reprint_authorize(text, text, text, text, date, timestamptz, boolean)'] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f::regprocedure);
  end loop;
  -- الواجهات وحدها لـauthenticated (الداخلية الثلاث لا تُمنح).
  foreach f in array array[
    'public.accounting_provider_request_switch(text, text, text, timestamptz, text)',
    'public.accounting_provider_cancel_switch(bigint)',
    'public.accounting_provider_emergency_off(text, text)',
    'public.accounting_provider_resolve_switch(bigint)',
    'public.accounting_provider_report_status(text, text, text, timestamptz, timestamptz, text, timestamptz, integer)',
    'public.accounting_shadow_record_run(text, integer, jsonb, jsonb)',
    'public.accounting_provider_record_rollback_check(text, integer, integer, timestamptz, timestamptz, jsonb)',
    'public.accounting_provider_acquire_write_lease(text, text, text, integer)',
    'public.accounting_provider_release_write_lease(text, text, bigint)',
    'public.accounting_provider_break_write_lease(text, text, text)',
    'public.accounting_write_batch_begin(text, text, bigint, text, integer)',
    'public.accounting_write_batch_finish(bigint, text, text)',
    'public.accounting_write_batch_reconcile(bigint, text, text)',
    'public.accounting_emitter_claim(text, text, text, text, text, date, timestamptz, boolean, text, text, integer)',
    'public.accounting_emitter_begin_effect(text, text, text, text, text)',
    'public.accounting_emitter_finish(text, text, text, text, text, boolean)',
    'public.accounting_emitter_reconcile(text, text, text, text, text, text)',
    'public.accounting_reprint_authorize(text, text, text, text, date, timestamptz, boolean)'] loop
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;


-- علامة الجلسة: ملف التراجع يرفض العمل في جلسة SQL Editor نفسها (لصق الملفين معاً).
-- set_config غير المحلي داخل معاملة يثبت بعد commit ويُلغى إن فشلت.
select set_config('ozk.migration32_apply_ran', 'yes', false);

-- التسجيل في supabase_migrations.schema_migrations محذوف من هذه النسخة وحدها: Supabase CLI وPreview يسجّلان
-- إصدار كل ملف بأنفسهما بـinsert عادي، فالتسجيل المزدوج يُفشل إعادة التشغيل (duplicate key). ملف اللصق
-- اليدوي في supabase/proposed/ يبقى يسجّله. على الإنتاج الإصدار مسجّل، فلا يُعاد تشغيل هذا الملف.

commit;
