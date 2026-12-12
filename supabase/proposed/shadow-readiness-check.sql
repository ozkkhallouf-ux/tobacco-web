-- جاهزية المراقبة الموازية الرسمية (الظل) لمجالات القراءة — قراءة فقط، للمالك في SQL Editor.
-- ليس هجرة ولا يكتب شيئاً: SELECT واحد، سطر لكل مجال قراءة يحتاج دليل ظل قبل التبديل
-- (items_prices_read، stock، receivables، invoices، supabase_sync، reports_profit).
--
-- القاعدة المطبَّقة تُقرأ من القاعدة نفسها، نسخة حرفية لشرط accounting_provider_resolve_switch:
--   * قبل الهجرة 38 (نص 32): فترة ظل عمرها 7 أيام، ونتائج في 7 أيام مختلفة، ولا فرق في آخر 7 أيام.
--   * بعد الهجرة 38: نتيجة واحدة على الأقل في الفترة الحالية (والأيام ≥ max(الحد، 1) والعمر ≥ الحد)،
--     ولا فرق في **كامل** الفترة، وآخر نتيجة نظيفة عمرها ساعة على الأكثر.
--
-- الأعمدة:
--   primary_provider / shadow_provider / shadow_since   الوضع الحالي (accounting_provider_modes)
--   rule                                                 'migration32_7days' أو 'migration38_evidence'
--   min_shadow_days                                      الحد الأدنى للأيام في القاعدة المطبَّقة
--   edari_read_verified                                  وسيلة القراءة الرسمية في القاعدة
--   edari_connection / edari_last_sync_at / edari_diff_count / edari_last_error   آخر بلاغ للعامل (accounting_provider_status)
--   last_run_at / last_run_total_diffs                   آخر نتيجة مسجّلة في فترة الظل الحالية
--   runs_window / clean_days_window                      نتائج النافذة في الفترة الحالية، وعدد أيامها (توقيت دمشق)
--   runs_with_diffs_window                               منها بفروقات (total_diffs > 0)، كما يعدّها الحسم
--   diffs_by_kind_window                                 مجموع الفروقات حسب النوع (stock:value، party:unmapped...)
--   identity_diffs_window / identity_clean_window        فروقات الهوية وحدها (*:unmapped)
--   fresh_clean_run                                      نتيجة نظيفة خلال آخر 60 دقيقة (شرط 38 وحده)
--   switch_criterion_met / not_met_reasons               الحكم وأسبابه
-- القاعدة تبقى الحكم عند الحسم؛ هذا عرض فقط.
with domains(domain) as (
  values ('items_prices_read'), ('stock'), ('receivables'), ('invoices'), ('supabase_sync'), ('reports_profit')
),
policy as (
  -- query_to_xml يُحلَّل عند التنفيذ فقط، فلا خطأ قبل الهجرة 38 حين لا توجد الدالة.
  select to_regprocedure('public.accounting_provider_shadow_min_days()') is not null as v38,
         case when to_regprocedure('public.accounting_provider_shadow_min_days()') is null then 7
              else ((xpath('/row/d/text()', query_to_xml('select public.accounting_provider_shadow_min_days() as d', false, true, '')))[1])::text::int
         end as min_days
),
access as (
  select coalesce(bool_or(a.read_verified), false) as read_verified from public.accounting_provider_edari_access a
),
cur as (
  select d.domain, m.primary_provider, m.shadow_provider, m.shadow_since,
         case when p.v38 then m.shadow_since else greatest(m.shadow_since, now() - interval '7 days') end as window_from,
         case when p.v38 then m.shadow_since else now() - interval '7 days' end as diffs_from,
         case when p.v38 then greatest(p.min_days, 1) else p.min_days end as days_needed
    from domains d left join public.accounting_provider_modes m on m.domain = d.domain cross join policy p
),
runs as (
  -- نتائج فترة الظل الحالية وحدها (نفس shadow_since ونفس المصدر)، كما يعدّها الحسم.
  select s.*
    from public.accounting_shadow_compare_runs s
    join cur c on c.domain = s.domain
   where c.shadow_provider = 'edari' and s.shadow_provider = 'edari'
     and s.shadow_since = c.shadow_since and s.primary_provider = c.primary_provider
),
runsw as (
  select r.* from runs r join cur c on c.domain = r.domain where r.run_at >= c.window_from
),
kinds as (
  select r.domain, k.key, sum(k.value::numeric)::bigint as n
    from runsw r cross join lateral jsonb_each_text(coalesce(r.by_kind, '{}'::jsonb)) k
   group by r.domain, k.key
),
agg as (
  select c.domain,
         (select count(*) from runsw r where r.domain = c.domain) as runs_window,
         (select count(distinct (r.run_at at time zone 'Asia/Damascus')::date) from runsw r where r.domain = c.domain) as clean_days_window,
         -- كالحسم حرفياً: كل نتيجة للفترة الحالية (shadow_since) بفروقات منذ diffs_from، أياً كان مصدرها.
         (select count(*) from public.accounting_shadow_compare_runs s
           where s.domain = c.domain and c.shadow_provider = 'edari' and s.shadow_since = c.shadow_since
             and s.run_at >= c.diffs_from and s.total_diffs > 0) as runs_with_diffs_window,
         (select coalesce(jsonb_object_agg(k.key, k.n order by k.key), '{}'::jsonb) from kinds k where k.domain = c.domain) as diffs_by_kind_window,
         (select coalesce(sum(k.n), 0) from kinds k where k.domain = c.domain and k.key like '%:unmapped') as identity_diffs_window,
         exists (select 1 from runs r where r.domain = c.domain and r.total_diffs = 0 and r.run_at >= now() - interval '60 minutes') as fresh_clean_run,
         (select r.run_at from runs r where r.domain = c.domain order by r.run_at desc, r.id desc limit 1) as last_run_at,
         (select r.total_diffs from runs r where r.domain = c.domain order by r.run_at desc, r.id desc limit 1) as last_run_total_diffs
    from cur c
)
select c.domain, c.primary_provider, c.shadow_provider, c.shadow_since,
       case when p.v38 then 'migration38_evidence' else 'migration32_7days' end as rule, p.min_days as min_shadow_days,
       a.read_verified as edari_read_verified,
       st.connection as edari_connection, st.last_sync_at as edari_last_sync_at, st.diff_count as edari_diff_count, st.last_error as edari_last_error,
       g.last_run_at, g.last_run_total_diffs, g.runs_window, g.clean_days_window, g.runs_with_diffs_window, g.diffs_by_kind_window,
       g.identity_diffs_window, (g.identity_diffs_window = 0 and g.runs_window > 0) as identity_clean_window, g.fresh_clean_run,
       (c.shadow_provider = 'edari' and c.shadow_since <= now() - pg_catalog.make_interval(days => p.min_days)
        and g.clean_days_window >= c.days_needed and g.runs_with_diffs_window = 0
        and (g.fresh_clean_run or not p.v38)) as switch_criterion_met,
       array_remove(array[
         case when not a.read_verified then 'edari_read_unverified' end,
         case when c.shadow_provider is distinct from 'edari' then 'no_edari_shadow' end,
         case when c.shadow_provider = 'edari' and c.shadow_since > now() - pg_catalog.make_interval(days => p.min_days) then 'shadow_younger_than_min_days' end,
         case when c.shadow_provider = 'edari' and g.clean_days_window < c.days_needed then 'fewer_days_with_runs_than_min' end,
         case when g.runs_with_diffs_window > 0 then 'diffs_in_window' end,
         case when g.identity_diffs_window > 0 then 'identity_diffs_in_window' end,
         case when p.v38 and c.shadow_provider = 'edari' and not g.fresh_clean_run then 'no_clean_run_in_last_60_minutes' end
       ], null) as not_met_reasons
  from cur c
  cross join access a
  cross join policy p
  join agg g on g.domain = c.domain
  left join public.accounting_provider_status st on st.domain = c.domain and st.provider = 'edari'
 order by c.domain;
