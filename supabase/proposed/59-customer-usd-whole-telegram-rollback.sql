-- Rollback 59: يعيد send_morning_report وsend_evening_report وtg_notify_credit_risk إلى تعريفها قبل 59 بايتاً ببايت
-- (الرقع نفسها معكوسة وبالترتيب العكسي، مع الحارس نفسه: كل نص جديد يجب أن يوجد بعدده بالضبط)، ثم يحذف الدوال المساعدة.
-- لا يمسّ أي بيانات ولا جدولة ولا مفاتيح منع التكرار.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261219160000') then
    raise exception 'rollback 59 guard: version 20261219160000 is not registered';
  end if;
end $$;

create temporary table ozk59_patches (seq int primary key, fn text not null, src_md5 text not null, old_text text not null, new_text text not null, expected int not null) on commit drop;
insert into ozk59_patches values
  (1, 'public.send_morning_report()', 'f82cfebba3ef6627b87c1770943ee224',
   $o$' زبون مدين — الإجمالي ' || to_char(total_debt, 'FM999,999,990.00') || ' $'$o$,
   $n$' زبون مدين — الإجمالي ' || public.ozk_fmt_customer_usd(total_debt) || ' $'$n$, 1),
  (2, 'public.send_morning_report()', 'f82cfebba3ef6627b87c1770943ee224',
   $o$name, bal, last_pay_date, last_pay_amt$o$,
   $n$name, bal, last_pay_date, last_pay_amt, usd_cust$n$, 1),
  (3, 'public.send_morning_report()', 'f82cfebba3ef6627b87c1770943ee224',
   $o$e->>'name' as name,$o$,
   $n$e->>'name' as name, public.ozk_customer_usd_applies(e) as usd_cust,$n$, 1),
  (4, 'public.send_morning_report()', 'f82cfebba3ef6627b87c1770943ee224',
   $o$' — الرصيد: ' || to_char(r.bal, 'FM999,999,990.00') || ' $'$o$,
   $n$' — الرصيد: ' || public.ozk_fmt_customer_usd_if(r.usd_cust, r.bal, 'FM999,999,990.00') || ' $'$n$, 1),
  (5, 'public.send_morning_report()', 'f82cfebba3ef6627b87c1770943ee224',
   $o$coalesce(to_char(r.last_pay_amt, 'FM999,999,990.00'), '—')$o$,
   $n$coalesce(public.ozk_fmt_customer_usd_if(r.usd_cust, r.last_pay_amt, 'FM999,999,990.00'), '—')$n$, 1),
  (6, 'public.send_evening_report()', '55e0ea2829ae695fe1f5f545235f90ca',
   $o$' دفعة — الإجمالي ' || to_char(total_amt, 'FM999,999,990.00') || ' $'$o$,
   $n$' دفعة — الإجمالي ' || public.ozk_fmt_customer_usd(total_amt) || ' $'$n$, 1),
  (7, 'public.send_evening_report()', '55e0ea2829ae695fe1f5f545235f90ca',
   $o$select name, amt, notes$o$,
   $n$select name, amt, notes, usd_cust$n$, 1),
  (8, 'public.send_evening_report()', '55e0ea2829ae695fe1f5f545235f90ca',
   $o$nullif(p->>'notes', '') as notes$o$,
   $n$nullif(p->>'notes', '') as notes, public.ozk_customer_usd_applies(e) as usd_cust$n$, 1),
  (9, 'public.send_evening_report()', '55e0ea2829ae695fe1f5f545235f90ca',
   $o$coalesce(to_char(r.amt, 'FM999,999,990.00'), '—') || ' $'$o$,
   $n$coalesce(public.ozk_fmt_customer_usd_if(r.usd_cust, r.amt, 'FM999,999,990.00'), '—') || ' $'$n$, 1),
  (10, 'public.tg_notify_credit_risk()', 'a49cedfbe21473267c78370b2ec6fb87',
   $o$select e->>'name' as name,$o$,
   $n$select e->>'name' as name, public.ozk_customer_usd_applies(e) as usd_cust,$n$, 2),
  (11, 'public.tg_notify_credit_risk()', 'a49cedfbe21473267c78370b2ec6fb87',
   $o$to_char(r.bal, 'FM999,999,999,990.##')$o$,
   $n$public.ozk_fmt_customer_usd_if(r.usd_cust, r.bal, 'FM999,999,999,990.##')$n$, 2),
  (12, 'public.tg_notify_credit_risk()', 'a49cedfbe21473267c78370b2ec6fb87',
   $o$to_char(r.lim, 'FM999,999,999,990.##')$o$,
   $n$public.ozk_fmt_customer_usd_if(r.usd_cust, r.lim, 'FM999,999,999,990.##')$n$, 2);

do $patch$
declare
  f record;
  p record;
  def text;
  n int;
begin
  for f in select distinct fn, src_md5 from ozk59_patches order by fn loop
    def := pg_get_functiondef(to_regprocedure(f.fn));
    for p in select * from ozk59_patches where fn = f.fn order by seq desc loop
      n := (length(def) - length(replace(def, p.new_text, ''))) / length(p.new_text);
      if n <> p.expected then
        raise exception 'rollback 59: patch % on % found % time(s), expected %; aborting without change', p.seq, f.fn, n, p.expected;
      end if;
      def := replace(def, p.new_text, p.old_text);
    end loop;
    execute def;
    if (select md5(prosrc) from pg_proc where oid = to_regprocedure(f.fn)) <> f.src_md5 then
      raise exception 'rollback 59: % did not return to its pre-59 body; aborting', f.fn;
    end if;
  end loop;
end
$patch$;

drop function public.ozk_fmt_customer_usd_if(boolean, numeric, text);
drop function public.ozk_customer_usd_applies(jsonb);
drop function public.ozk_fmt_customer_usd(numeric);

delete from supabase_migrations.schema_migrations where version = '20261219160000';

commit;
