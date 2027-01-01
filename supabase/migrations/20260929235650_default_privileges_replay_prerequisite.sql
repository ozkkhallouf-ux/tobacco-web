-- متطلبات إعادة التشغيل على قاعدة فارغة (٤): الصلاحيات الافتراضية لمخطط public كما هي في الإنتاج.
--
-- مشاريع Supabase الجديدة (ومنها كل Preview) لم تعد تمنح anon/authenticated/service_role صلاحية تلقائية على ما
-- ينشئه postgres في public. الإنتاج أُنشئ بالإعداد السابق، والهجرات من هنا فصاعداً كُتبت وتتحقق على أساسه: تسحب
-- صراحةً ما لا يجوز لـanon/authenticated، وتفترض أن service_role يقرأ.
--
-- على الإنتاج: الصلاحيات الافتراضية موجودة ⇒ بلا أي أثر. على قاعدة جديدة: تُضبط لما سيُنشأ لاحقاً، وما أُنشئ قبل
-- هذا الملف يُعاد إلى ما كان الإعداد السابق سيعطيه: الدور الذي ما زال يحمل TRUNCATE (بقية الافتراضي الجديد) لم
-- تسحب منه أي هجرة ⇒ كان سيأخذ الكل؛ ومن سُحبت منه يبقى محروماً. RLS على الجداول كما هي. التفسير الكامل في
-- 20260905170000.
-- الفحص: scripts/check-migrations-fresh-replay.mjs
do $guard$
declare
  v record;
begin
  if exists (
    select 1 from pg_default_acl d, aclexplode(d.defaclacl) a
     where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
       and d.defaclobjtype = 'r' and a.grantee = 'service_role'::regrole and a.privilege_type = 'SELECT'
  ) then
    return;
  end if;
  execute $ddl$
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
  $ddl$;
  for v in
    select c.oid::regclass as rel, r.rolname
      from pg_class c, aclexplode(c.relacl) a join pg_roles r on r.oid = a.grantee
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'p')
       and a.privilege_type = 'TRUNCATE' and r.rolname in ('anon', 'authenticated', 'service_role')
  loop
    execute format('grant all on %s to %I', v.rel, v.rolname);
  end loop;
  raise notice '20260929235650: public default privileges set as in production (fresh database).';
end
$guard$;
