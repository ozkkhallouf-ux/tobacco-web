-- Migration 39: فواتير الزبائن على الموقع تتبع مجال «الفواتير» (invoices) لا «الذمم» (receivables).
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
-- معاملة واحدة: حارس ← تعديل سطر واحد في جسم الدالة الحي ← تحقق ← تسجيل ← commit.
--
-- لماذا: قرار المالك (2026-12-10) أن تُفعَّل فواتير الزبائن بالدولار على الموقع من الإداري قبل تحويل الذمم
-- (ترتيب الربط: أسعار ← مخزون/موقع ← فواتير وطباعة ← ذمم ومزامنة). في 37 كانت حمولة customer_invoices مربوطة
-- بمجال receivables، فلا تصل فواتير الإداري إلى الموقع إلا بتحويل الأرصدة وكشف الحساب معها. مجال invoices على
-- الإداري أصلاً (قطع 2026-12-10 10:37Z بموافقة المالك)، والطباعة والأرشفة تتبعه.
-- ما جعل 37 تربطها بالذمم — أن زر PDF يأخذ رصيدَي الفاتورة من دفتر الحركات — حُلّ في المنتِج نفسه: كل فاتورة
-- من الإداري تحمل رصيدَيها من دفتر الإداري (prevBalance/newBalance، balanceProof = edari_ledger)، والموقع
-- يستعملهما ولا يطابقها مع دفتر الأمين المجمّد.
--
-- ما يتغيّر: سطر واحد في accounting_edari_publish_report:
--     when 'customer_invoices' then 'receivables'   ⇒   when 'customer_invoices' then 'invoices'
-- يُبنى الجسم الجديد من الجسم الحي نفسه (prosrc) باستبدال هذا السطر وحده، فلا يُعاد لصق نص قد ينجرف عن المطبَّق.
-- لا شيء آخر: لا الأوضاع، ولا الصلاحيات، ولا حارس العامل (المسار نفسه)، ولا أي جدول.
--
-- قبل التطبيق (ترتيب التفعيل في docs/ai/topics/edari-customer-invoices.md): بعد هذه الهجرة تُنشر نسخة
-- push-customer-invoices.ps1 المحدّثة (حارسها على invoices) ويُفعَّل ناشر الإداري. الموقع المحدّث لا يقرأ إلا تقرير
-- الإداري، فبين نشر الويب وأول نشر من الإداري يقول «لم يصل تقرير فواتير الإداري بعد» بدل أرقام الأمين.

begin;

do $$
begin
  if current_setting('ozk.migration39_rollback_ran', true) = 'yes' then
    raise exception 'migration 39 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261205200000') then
    raise exception 'migration 39 guard: migration 37 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261210200000') then
    raise exception 'migration 39 guard: version 20261210200000 already registered';
  end if;
  if not exists (select 1 from public.accounting_provider_modes where domain = 'invoices') then
    raise exception 'migration 39 guard: domain invoices missing';
  end if;
end $$;

do $$
declare
  c_from constant text := 'when ''customer_invoices'' then ''receivables''';
  c_to   constant text := 'when ''customer_invoices'' then ''invoices''';
  v_src text;
  v_def boolean;
  v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg
    from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if not v_def or v_cfg is distinct from array['search_path=""'] then
    raise exception 'guard: accounting_edari_publish_report is not security definer with empty search_path (%)', v_cfg;
  end if;
  -- السطر المستبدَل يجب أن يوجد مرة واحدة بالضبط، والسطر الهدف غائباً.
  if (length(v_src) - length(replace(v_src, c_from, ''))) / length(c_from) <> 1 or position(c_to in v_src) > 0 then
    raise exception 'guard: expected exactly one "%" and no "%" in the live function body', c_from, c_to;
  end if;
  -- الجسم الحي نفسه (كما خزّنه Postgres) بتغيير هذا السطر وحده؛ التوقيع والخصائص كما في 37.
  execute format('create or replace function public.accounting_edari_publish_report(p_domain text, p_kind text, p_payload jsonb) '
                 'returns jsonb language plpgsql security definer set search_path = '''' as %L', replace(v_src, c_from, c_to));
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;
  if position(c_to in v_src) = 0 or position(c_from in v_src) > 0 then
    raise exception 'check: the new body does not carry the change';
  end if;
end $$;

-- الصلاحيات كما في 37 (create or replace يحفظها؛ تُعاد صراحة للوضوح).
revoke all on function public.accounting_edari_publish_report(text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_publish_report(text, text, jsonb) to authenticated;

select set_config('ozk.migration39_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261210200000', 'customer_invoices_follow_invoices_domain', array['-- applied from supabase/proposed/39-customer-invoices-domain.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
