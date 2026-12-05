-- جاهزية المراقبة الموازية الرسمية (الظل) لمجالات القراءة — قراءة فقط، للمالك في SQL Editor.
-- ليس هجرة ولا يكتب شيئاً: SELECT واحد، سطر لكل مجال (items_prices_read، stock، receivables، invoices).
--
-- الأعمدة:
--   primary_provider / shadow_provider / shadow_since   الوضع الحالي (accounting_provider_modes)
--   edari_read_verified                                  وسيلة القراءة الرسمية في القاعدة
--   edari_connection / edari_last_sync_at / edari_diff_count / edari_last_error   آخر بلاغ للعامل (accounting_provider_status)
--   last_run_at / last_run_total_diffs                   آخر نتيجة مسجّلة في فترة الظل الحالية
--   runs_7d / clean_days_7d                              نتائج آخر 7 أيام في الفترة الحالية، وعدد أيامها (توقيت دمشق)
--   runs_with_diffs_7d                                   منها بفروقات (total_diffs > 0)
--   diffs_by_kind_7d                                     مجموع الفروقات حسب النوع (stock:value، party:unmapped...)
--   identity_diffs_7d                                    فروقات الهوية وحدها (*:unmapped = معرّف بلا ربط معتمد)
--   identity_clean_7d                                    لا فرق هوية في آخر 7 أيام
--   switch_criterion_met                                 نسخة حرفية لشرط accounting_provider_resolve_switch للانتقال
--                                                        إلى الإداري: ظل إداري منذ 7 أيام فأكثر، نتائج في 7 أيام مختلفة
--                                                        من الفترة الحالية والمصدر الحالي، ولا نتيجة بفروقات (أياً كان نوعها)
--   not_met_reasons                                      لماذا لم يتحقق الشرط
-- القاعدة تبقى الحكم عند الحسم؛ هذا عرض فقط. الفواتير بلا عامل ظل بعد، فتبقى بلا نتائج.
with domains(domain) as (
  values ('items_prices_read'), ('stock'), ('receivables'), ('invoices')
),
access as (
  select coalesce(bool_or(a.read_verified), false) as read_verified from public.accounting_provider_edari_access a
),
cur as (
  select d.domain, m.primary_provider, m.shadow_provider, m.shadow_since
    from domains d left join public.accounting_provider_modes m on m.domain = d.domain
),
runs as (
  -- نتائج فترة الظل الحالية وحدها (نفس shadow_since ونفس المصدر)، كما يعدّها الحسم.
  select s.*
    from public.accounting_shadow_compare_runs s
    join cur c on c.domain = s.domain
   where c.shadow_provider = 'edari' and s.shadow_provider = 'edari'
     and s.shadow_since = c.shadow_since and s.primary_provider = c.primary_provider
),
runs7 as (
  select r.* from runs r join cur c on c.domain = r.domain
   where r.run_at >= greatest(c.shadow_since, now() - interval '7 days')
),
kinds as (
  select r.domain, k.key, sum(k.value::numeric)::bigint as n
    from runs7 r cross join lateral jsonb_each_text(coalesce(r.by_kind, '{}'::jsonb)) k
   group by r.domain, k.key
),
agg as (
  select c.domain,
         (select count(*) from runs7 r where r.domain = c.domain) as runs_7d,
         (select count(distinct (r.run_at at time zone 'Asia/Damascus')::date) from runs7 r where r.domain = c.domain) as clean_days_7d,
         -- كالحسم حرفياً: كل نتيجة للفترة الحالية (shadow_since) بفروقات في آخر 7 أيام، أياً كان مصدرها.
         (select count(*) from public.accounting_shadow_compare_runs s
           where s.domain = c.domain and c.shadow_provider = 'edari' and s.shadow_since = c.shadow_since
             and s.run_at >= now() - interval '7 days' and s.total_diffs > 0) as runs_with_diffs_7d,
         (select coalesce(jsonb_object_agg(k.key, k.n order by k.key), '{}'::jsonb) from kinds k where k.domain = c.domain) as diffs_by_kind_7d,
         (select coalesce(sum(k.n), 0) from kinds k where k.domain = c.domain and k.key like '%:unmapped') as identity_diffs_7d,
         (select r.run_at from runs r where r.domain = c.domain order by r.run_at desc, r.id desc limit 1) as last_run_at,
         (select r.total_diffs from runs r where r.domain = c.domain order by r.run_at desc, r.id desc limit 1) as last_run_total_diffs
    from cur c
)
select c.domain, c.primary_provider, c.shadow_provider, c.shadow_since,
       a.read_verified as edari_read_verified,
       st.connection as edari_connection, st.last_sync_at as edari_last_sync_at, st.diff_count as edari_diff_count, st.last_error as edari_last_error,
       g.last_run_at, g.last_run_total_diffs, g.runs_7d, g.clean_days_7d, g.runs_with_diffs_7d, g.diffs_by_kind_7d,
       g.identity_diffs_7d, (g.identity_diffs_7d = 0 and g.runs_7d > 0) as identity_clean_7d,
       (c.shadow_provider = 'edari' and c.shadow_since <= now() - interval '7 days'
        and g.clean_days_7d >= 7 and g.runs_with_diffs_7d = 0) as switch_criterion_met,
       array_remove(array[
         case when not a.read_verified then 'edari_read_unverified' end,
         case when c.shadow_provider is distinct from 'edari' then 'no_edari_shadow' end,
         case when c.shadow_provider = 'edari' and c.shadow_since > now() - interval '7 days' then 'shadow_younger_than_7_days' end,
         case when c.shadow_provider = 'edari' and g.clean_days_7d < 7 then 'fewer_than_7_days_with_runs' end,
         case when g.runs_with_diffs_7d > 0 then 'diffs_in_last_7_days' end,
         case when g.identity_diffs_7d > 0 then 'identity_diffs_in_last_7_days' end
       ], null) as not_met_reasons
  from cur c
  cross join access a
  join agg g on g.domain = c.domain
  left join public.accounting_provider_status st on st.domain = c.domain and st.provider = 'edari'
 order by c.domain;
