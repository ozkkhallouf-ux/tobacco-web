-- Migration 59: مبالغ الزبائن بالدولار بلا كسور في تقارير تيليغرام المجدولة (طلب عمر 2026-12-19).
-- الحالة: **مقترح، غير مطبَّق**. لا يُطبَّق إلا بموافقة عمر الصريحة (لصق ذرّي في SQL Editor).
-- اختباره: scripts/check-customer-usd-money-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج)، وفحص المراسي على
-- الإنتاج قراءةً فقط (SELECT) قبل اللصق — الخطوات في docs/ai/topics/customer-usd-whole.md.
--
-- القاعدة: حذف الكسر باتجاه الصفر (trunc)، بلا «.00»، بفواصل الآلاف، وما دون الدولار صفر. نفس دالة الموقع
-- والطباعة (src/customer-usd-money.js) ومتجهاتها الذهبية. عرض فقط: لا تُكتب أي قيمة ولا يُمسّ أي جدول.
--
-- ما ينشئه:
--   public.ozk_fmt_customer_usd(numeric)              النص بلا كسور («1,234» / «-1,234» / «0»).
--   public.ozk_customer_usd_applies(jsonb)            هل صف تقرير الأرصدة زبون بالدولار؟ (لا مورد، لا حساب ليرة).
--   public.ozk_fmt_customer_usd_if(bool, numeric, text) بلا كسور إن انطبقت، وإلا to_char بالصيغة القديمة حرفياً.
-- ما يعدّله (رقعة نصية دقيقة على التعريف الحي، كما في proposed/11 — لا نسخ للدالة كاملة فلا تُلغى أي تعديلات لاحقة):
--   send_morning_report    إجمالي الديون، ورصيد كل مدين وآخر دفعته في قائمة المدينين.
--   send_evening_report    إجمالي دفعات اليوم وكل دفعة زبون.
--   tg_notify_credit_risk  الرصيد والحد في تنبيهَي تجاوز الحد والاقتراب منه.
-- لا يمسّ: المبيعات والأرباح والمصاريف والمشتريات والأسعار والمخزون، ولا مفاتيح منع التكرار ولا الجدولة.
-- كل مرساة يجب أن توجد بعددها المتوقع بالضبط وإلا يُرفض كل شيء بلا تغيير (المعاملة واحدة).
-- العودة: 59-customer-usd-whole-telegram-rollback.sql (الرقع العكسية نفسها، فتعود الدوال الثلاث بايتاً ببايت).

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261219160000') then
    raise exception 'migration 59 guard: version 20261219160000 already registered';
  end if;
  if to_regprocedure('public.ozk_fmt_customer_usd(numeric)') is not null then
    raise exception 'migration 59 guard: ozk_fmt_customer_usd already exists';
  end if;
end $$;

create function public.ozk_fmt_customer_usd(v numeric)
returns text language sql immutable set search_path = '' as $$
  -- round(v, 6) قبل trunc: يطابق نظافة الفاصلة العائمة في src/customer-usd-money.js (لا أثر على numeric الدقيق).
  select case when v is null then null else to_char(trunc(round(v, 6)), 'FM999,999,999,999,990') end
$$;

create function public.ozk_customer_usd_applies(e jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(e ->> 'accountCurrencyIsBase', '') <> 'false'
     and case when coalesce(e ->> 'accountClass', '') <> '' then e ->> 'accountClass' = 'customer'
              else coalesce(e ->> 'isSupplier', 'false') <> 'true' end
$$;

create function public.ozk_fmt_customer_usd_if(applies boolean, v numeric, legacy_format text)
returns text language sql immutable set search_path = '' as $$
  select case when coalesce(applies, false) then public.ozk_fmt_customer_usd(v) else to_char(v, legacy_format) end
$$;

revoke all on function public.ozk_fmt_customer_usd(numeric) from public, anon, authenticated;
revoke all on function public.ozk_customer_usd_applies(jsonb) from public, anon, authenticated;
revoke all on function public.ozk_fmt_customer_usd_if(boolean, numeric, text) from public, anon, authenticated;

-- الرقع: {الدالة، md5(prosrc) الحي المثبَّت قبل الرقعة، النص القديم، النص الجديد، العدد المتوقع}.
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
  body text;
  n int;
begin
  for f in select distinct fn, src_md5 from ozk59_patches order by fn loop
    select prosrc into body from pg_proc where oid = to_regprocedure(f.fn);
    if body is null then raise exception 'migration 59: % not found', f.fn; end if;
    if md5(body) <> f.src_md5 then
      raise exception 'migration 59: % changed since 2026-12-19 (md5 % ≠ %); aborting without change', f.fn, md5(body), f.src_md5;
    end if;
    def := pg_get_functiondef(to_regprocedure(f.fn));
    for p in select * from ozk59_patches where fn = f.fn order by seq loop
      n := (length(def) - length(replace(def, p.old_text, ''))) / length(p.old_text);
      if n <> p.expected then
        raise exception 'migration 59: patch % on % found % time(s), expected %; aborting without change', p.seq, f.fn, n, p.expected;
      end if;
      def := replace(def, p.old_text, p.new_text);
    end loop;
    execute def;
  end loop;
end
$patch$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261219160000', 'customer_usd_whole_telegram', array['-- applied from supabase/proposed/59-customer-usd-whole-telegram.sql (atomic paste)']);

commit;
