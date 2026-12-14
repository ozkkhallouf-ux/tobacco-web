-- Migration 45: قراءة مؤشر المزامنة (accounting_provider_status) لدور الخادم service_role وحده — SELECT على جدول واحد.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- لماذا (قرار المالك 2026-12-13، بطاقة «صلاحية قراءة لجدول واحد»): الدالتان customer-inactivity-alert وcustomer-credit-snapshot
-- تقرآن حالة مجال الفواتير بمفتاح الخادم كي تعتبرا تقرير الإداري حديثاً ما دامت المزامنة ناجحة (الناشر لا ينشر إلا عند
-- تغيّر فعلي). الهجرة 32 تسحب كل الصلاحيات على جداول accounting_* من service_role، فيفشل الاستعلام بصمت ويُعتمد وقت
-- التقرير نفسه. أول تشغيل في 13/12 07:00Z أرسل بلاغاً كاذباً «تقرير الفواتير عمره 420 دقيقة» بينما آخر مزامنة ناجحة قبل
-- دقائق.
--
-- ما يفعله: GRANT SELECT على public.accounting_provider_status لـservice_role فقط. لا كتابة، ولا جدول آخر، ولا دالة،
-- ولا تسلسل، ولا تغيير لـanon أو authenticated أو السياسات. الجدول لا يحوي أسراراً (المزوّد، الاتصال، الأوقات، آخر خطأ
-- مختصر). لا حاجة لإعادة نشر الدالتين: الكود المنشور (v6) يقرأ الجدول أصلاً ويسري الإصلاح من التشغيل التالي.
-- التراجع: 45-service-role-read-provider-status-rollback.sql.

begin;

do $$
begin
  if current_setting('ozk.migration45_rollback_ran', true) = 'yes' then
    raise exception 'migration 45 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261201180000') then
    raise exception 'migration 45 guard: migration 32 is not applied';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261213100000') then
    raise exception 'migration 45 guard: version 20261213100000 already registered';
  end if;
  if to_regclass('public.accounting_provider_status') is null then
    raise exception 'migration 45 guard: public.accounting_provider_status missing';
  end if;
  if has_table_privilege('service_role', 'public.accounting_provider_status', 'select') then
    raise exception 'migration 45 guard: service_role already reads accounting_provider_status';
  end if;
end $$;

grant select on table public.accounting_provider_status to service_role;

select set_config('ozk.migration45_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261213100000', 'service_role_read_provider_status', array['-- applied from supabase/proposed/45-service-role-read-provider-status.sql (atomic paste)']);

commit;
