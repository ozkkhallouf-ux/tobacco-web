-- رجوع Migration 82: أجسام الدوال كما كانت حية في 2027-01-02.
begin;

CREATE OR REPLACE FUNCTION public.send_evening_report()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  d date := (now() at time zone 'Asia/Damascus')::date;
  day_start timestamptz := d::timestamp at time zone 'Asia/Damascus';
  day_end timestamptz := (d + 1)::timestamp at time zone 'Asia/Damascus';
  today text := to_char(d, 'YYYY-MM-DD');
  profit jsonb;
  mov jsonb;
  units text;
  low_count int;
  out_count int;
  thr numeric;
  cnt int;
  total_amt numeric;
  msg text;
  totals text;
  r record;
  nl constant text := chr(10);

  -- أسطر قسم ⇒ رسائل من 20 سطراً، بمفاتيح منع التكرار القديمة نفسها.
  lines text[];
  i int;
begin
  msg := '🌙 التقرير المسائي — ' || today || nl || private.edari_asof_note(array['supabase_sync', 'reports_profit', 'stock']) || nl;

  -- المبيعات والمصاريف: تقرير الربح اليومي من الإداري لتاريخ اليوم نفسه.
  if private.edari_day_usable('reports_profit') then
    select x.summary into profit from public.inventory_reports x
     where x.source = 'ameen_daily_profit' and x.summary->>'provider' = 'edari' and x.summary->>'report_date' = today
     order by x.created_at desc limit 1;
  end if;
  if jsonb_typeof(profit->'net_sales') = 'number' and jsonb_typeof(profit->'expenses') = 'number' then
    msg := msg || '📊 مبيعات اليوم' || nl
      || 'الصافي: ' || private.fmt_ccy((profit->>'net_sales')::numeric, 'USD') || ' — ' || coalesce(profit->>'sales_bill_count', '—') || ' فاتورة'
      || case when jsonb_typeof(profit->'returns') = 'number' and (profit->>'returns')::numeric <> 0
              then ' — مرتجعات: ' || private.fmt_ccy((profit->>'returns')::numeric, 'USD') else '' end || nl;
  elsif private.edari_day_usable('reports_profit') then
    msg := msg || '📊 مبيعات اليوم: ⚠️ لم يصل تقرير اليوم من الإداري' || nl;
  else
    msg := msg || '📊 مبيعات اليوم: ' || private.edari_unavailable_text('reports_profit') || nl;
  end if;

  if private.edari_day_usable('supabase_sync') then
    select x.payload into mov from public.daily_movement_reports x
     where x.report_date = d and x.payload->>'provider' = 'edari' order by x.created_at desc limit 1;
  end if;
  if jsonb_typeof(mov->'sales') = 'array' then
    select string_agg(to_char(t.q, 'FM999,999,990.##') || ' ' || t.unit, ' + ' order by t.q desc) into units
      from (select coalesce(nullif(s->>'unit', ''), 'وحدة') as unit, sum(nullif(s->>'units', '')::numeric) as q
              from jsonb_array_elements(mov->'sales') s where s->>'billType' like 'sale:%' group by 1) t
     where t.q <> 0;
    if units is not null then msg := msg || '📦 الكمية: ' || regexp_replace(units, '\.( |$)', '\1', 'g') || nl; end if;
  end if;
  msg := msg || nl;

  -- دفعات الزبائن اليوم.
  if private.edari_day_usable('supabase_sync') and jsonb_typeof(mov->'payments') = 'array' then
    select count(*), coalesce(sum(nullif(x->>'amount', '')::numeric), 0) into cnt, total_amt
      from jsonb_array_elements(mov->'payments') x;
    msg := msg || '💵 الدفعات المستلمة اليوم: ' || cnt || ' دفعة — الإجمالي ' || public.ozk_fmt_customer_usd(total_amt) || ' $' || nl;
  else
    msg := msg || '💵 الدفعات المستلمة اليوم: '
      || case when private.edari_day_usable('supabase_sync') then '⚠️ لم يصل تقرير اليوم من الإداري' else private.edari_unavailable_text('supabase_sync') end || nl;
  end if;

  if jsonb_typeof(profit->'expenses') = 'number' then
    msg := msg || '🧾 المصاريف اليوم: ' || coalesce(profit->>'expense_entry_count', '—') || ' حركة — الإجمالي '
      || private.fmt_ccy((profit->>'expenses')::numeric, 'USD') || nl;
  else
    msg := msg || '🧾 المصاريف اليوم: ⚠️ غير متاحة من الإداري' || nl;
  end if;

  select count(*) into cnt from public.customer_requests where created_at >= day_start and created_at < day_end;
  msg := msg || '📩 طلبات العملاء اليوم: ' || cnt;
  select count(*) into cnt from public.whatsapp_orders where created_at >= day_start and created_at < day_end;
  if cnt > 0 then msg := msg || ' — طلبات واتساب: ' || cnt; end if;
  msg := msg || nl;
  select count(*) into cnt from public.price_change_log where changed_at >= day_start and changed_at < day_end;
  msg := msg || '💰 مواد تغيّر سعرها اليوم: ' || cnt || nl || nl;

  if private.edari_day_usable('stock') then
    begin
      select value::numeric into thr from public.bot_config where key = 'low_stock_threshold' limit 1;
    exception when others then thr := null;
    end;
    select count(*) filter (where coalesce(stock_qty, 0) > 0 and stock_qty <= coalesce(thr, 50)),
           count(*) filter (where coalesce(stock_qty, 0) <= 0) into low_count, out_count
      from public.approved_price_items;
    msg := msg || case when private.edari_is_fresh('stock') then '📦 المخزون الآن: ' else '📦 المخزون: ' end || case when out_count = 0 and low_count = 0 then 'كل شيء تمام ✅'
      else out_count || ' نافد ⛔ — ' || low_count || ' تحت الحد ⚠️' end;
  else
    msg := msg || '📦 المخزون: ' || private.edari_unavailable_text('stock');
  end if;

  begin
    msg := msg || nl || nl || coalesce(private.daily_open_faults_section(now(), greatest(3900 - length(msg) - 2, 200)), '');
  exception when others then
    msg := msg || nl || nl || '🛠 حالة الأنظمة والأعطال' || nl || '⚠️ تعذّر إعداد هذا القسم.';
  end;
  perform public.notify_telegram('evening_report', msg, 'evening:' || today, 720);

  -- 2) تفاصيل دفعات الزبائن: الدفعة بالليرة بمبلغها الأصلي ومعها معادلها.
  if jsonb_typeof(mov->'payments') = 'array' then
    select array_agg('• ' || coalesce(nullif(btrim(x->>'customer'), ''), 'غير محدد') || ' — '
        || case when x->>'currency' = 'SYP' and jsonb_typeof(x->'amountOriginal') = 'number'
                then private.fmt_ccy((x->>'amountOriginal')::numeric, 'SYP') || ' (' || private.fmt_ccy(nullif(x->>'amount', '')::numeric, 'USD') || ')'
                else coalesce(public.ozk_fmt_customer_usd(nullif(x->>'amount', '')::numeric), '—') || ' $' end
        || case when nullif(btrim(x->>'notes'), '') is not null then ' (' || left(btrim(x->>'notes'), 40) || ')' else '' end
        order by nullif(x->>'amount', '')::numeric desc nulls last) into lines
      from jsonb_array_elements(mov->'payments') x;
    for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
      perform public.notify_telegram('evening_report_payments',
        '💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || private.edari_asof_note(array['supabase_sync']) || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
        'evening-pay:' || today || ':' || i, 720);
    end loop;
  end if;

  -- 3) مشتريات الموردين ومرتجعاتها: فواتير اليوم المقيّدة على الحسابات في كشوف الإداري (lineKind المتحقَّق).
  begin
    if not private.edari_day_usable('receivables') then
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || private.edari_unavailable_text('receivables'),
        'evening-pur-warn:' || today || ':stale', 720);
    elsif not exists (select 1 from public.inventory_reports x where x.source = 'ameen_customer_movements'
                       and x.summary->>'provider' = 'edari' and x.summary->>'lineKinds' = 'v1') then
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || '⚠️ غير متاحة: لا يوجد كشف حسابات مصنّف من الإداري.',
        'evening-pur-warn:' || today || ':missing', 720);
    else
      create temporary table if not exists ozk_evening_purchases (kind text, supplier text, amount numeric, bills int) on commit drop;
      truncate pg_temp.ozk_evening_purchases;
      insert into pg_temp.ozk_evening_purchases
      select m->>'lineKind', coalesce(nullif(btrim(c->>'name'), ''), 'غير محدد'),
             sum(case when m->>'lineKind' = 'purchase' then coalesce(nullif(m->>'credit', '')::numeric, 0) - coalesce(nullif(m->>'debit', '')::numeric, 0)
                      else coalesce(nullif(m->>'debit', '')::numeric, 0) - coalesce(nullif(m->>'credit', '')::numeric, 0) end),
             count(distinct coalesce(m->>'billGuid', m->>'notes'))::int
        from (select x.items from public.inventory_reports x
               where x.source = 'ameen_customer_movements' and x.summary->>'provider' = 'edari' and x.summary->>'lineKinds' = 'v1'
               order by x.created_at desc limit 1) rep,
             jsonb_array_elements(rep.items) c, jsonb_array_elements(coalesce(c->'movements', '[]'::jsonb)) m
       where left(m->>'date', 10) = today and m->>'lineKind' in ('purchase', 'purchase_return')
       group by 1, 2;
      for r in select * from (values
          ('purchase', 'evening_report_purchases', '🛒 مشتريات الموردين اليوم', 'evening-pur:'),
          ('purchase_return', 'evening_report_purchase_returns', '↩️ مرتجعات المشتريات اليوم', 'evening-pret:')) v(kind, ev, title, dkey)
      loop
        select array_agg('• ' || q.supplier || ' — ' || private.fmt_ccy(q.amount, 'USD')
                         || case when q.bills > 1 then ' (' || q.bills || ' فواتير)' else '' end order by q.amount desc),
               'الإجمالي: ' || private.fmt_ccy(sum(q.amount), 'USD') || ' — ' || sum(q.bills) || ' فاتورة'
          into lines, totals from pg_temp.ozk_evening_purchases q where q.kind = r.kind;
        if lines is null then
          if r.kind = 'purchase' then
            perform public.notify_telegram(r.ev, r.title || ' — ' || today || nl || private.edari_asof_note(array['receivables']) || nl || 'لا توجد فواتير شراء على حسابات الموردين في الإداري اليوم.',
              'evening-pur-none:' || today, 720);
          end if;
          continue;
        end if;
        for i in 1 .. ceil(cardinality(lines) / 20.0)::int loop
          perform public.notify_telegram(r.ev,
            r.title || ' (' || i || ') — ' || today || nl || private.edari_asof_note(array['receivables']) || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl)
            || case when i * 20 >= cardinality(lines) then nl || nl || totals else '' end,
            r.dkey || today || ':' || i, 720);
        end loop;
      end loop;
    end if;
  exception when others then
    perform public.notify_telegram('evening_report_purchases',
      '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || '⚠️ تعذّرت قراءة المشتريات من تقرير الإداري (' || left(sqlerrm, 120) || ').',
      'evening-pur-warn:' || today || ':error', 720);
  end;

  -- 4) طلبات العملاء
  select array_agg('• ' || coalesce(q.customer, 'غير محدد') || case when q.request_type is not null then ' — ' || q.request_type else '' end
                   || ' — ' || case when q.status = 'closed' then 'مغلق ✅' else 'مفتوح 🟡' end order by q.created_at) into lines
    from public.customer_requests q where q.created_at >= day_start and q.created_at < day_end;
  for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
    perform public.notify_telegram('evening_report_orders',
      '📩 تفاصيل طلبات اليوم (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
      'evening-req:' || today || ':' || i, 720);
  end loop;

  -- 5) تغييرات الأسعار
  select array_agg('• ' || coalesce(q.item_name, 'غير معروف') || ': ' || coalesce('$ ' || to_char(q.old_price, 'FM999,999,999,990.00'), '—')
                   || ' ← ' || coalesce('$ ' || to_char(q.new_price, 'FM999,999,999,990.00'), '—') order by q.changed_at) into lines
    from public.price_change_log q where q.changed_at >= day_start and q.changed_at < day_end;
  for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
    perform public.notify_telegram('evening_report_prices',
      '💰 تفاصيل تغييرات الأسعار (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
      'evening-prc:' || today || ':' || i, 720);
  end loop;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_credit_limit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if tg_op = 'UPDATE' and new.credit_limit is not distinct from old.credit_limit then
    return null;
  end if;
  perform public.notify_telegram(
    'credit_limit',
    '🧾 ' || case when tg_op = 'INSERT' then 'حد ائتمان جديد' else 'تعديل حد ائتمان' end || chr(10)
    || 'العميل: ' || coalesce(new.customer_name, new.customer_key, 'غير محدد') || chr(10)
    || case when tg_op = 'UPDATE'
        then 'الحد: ' || coalesce(to_char(old.credit_limit, 'FM999,999,999,990.##'), '—') || ' ← ' || coalesce(to_char(new.credit_limit, 'FM999,999,999,990.##'), '—')
        else 'الحد: ' || coalesce(to_char(new.credit_limit, 'FM999,999,999,990.##'), '—')
       end,
    null, 0);
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_credit_risk()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r record;
  n_over int := 0;
  n_near int := 0;
begin
  if new.source is distinct from 'ameen_customer_balances'
     or jsonb_typeof(new.items) is distinct from 'array' then
    return null;
  end if;

  select
    count(*) filter (where bal >= lim) as c_over,
    count(*) filter (where bal >= lim * 0.9 and bal < lim) as c_near
  into n_over, n_near
  from (
    select coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
           coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
    from jsonb_array_elements(new.items) e
  ) t
  where lim > 0;

  if n_over > 8 then
    perform public.notify_telegram('credit_over',
      '🚫 ' || n_over || ' زبون تجاوزوا حد الائتمان — راجع تقرير الأرصدة',
      'creditover:bulk', 360);
  elsif n_over > 0 then
    for r in
      select e->>'name' as name, public.ozk_customer_usd_applies(e) as usd_cust,
             coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
             coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
      from jsonb_array_elements(new.items) e
      where coalesce(nullif(e->>'creditLimit','')::numeric, 0) > 0
        and coalesce(nullif(e->>'balance','')::numeric, 0) >= coalesce(nullif(e->>'creditLimit','')::numeric, 0)
      limit 8
    loop
      perform public.notify_telegram('credit_over',
        '🚫 تجاوز حد الائتمان' || chr(10)
        || 'الزبون: ' || coalesce(r.name, 'غير معروف') || chr(10)
        || 'الرصيد: ' || public.ozk_fmt_customer_usd_if(r.usd_cust, r.bal, 'FM999,999,999,990.##')
        || ' / الحد: ' || public.ozk_fmt_customer_usd_if(r.usd_cust, r.lim, 'FM999,999,999,990.##'),
        'creditover:' || coalesce(r.name, '?'), 360);
    end loop;
  end if;

  if n_near > 8 then
    perform public.notify_telegram('credit_near',
      '⚠️ ' || n_near || ' زبون اقتربوا من حد الائتمان (90%+)',
      'creditnear:bulk', 360);
  elsif n_near > 0 then
    for r in
      select e->>'name' as name, public.ozk_customer_usd_applies(e) as usd_cust,
             coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
             coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
      from jsonb_array_elements(new.items) e
      where coalesce(nullif(e->>'creditLimit','')::numeric, 0) > 0
        and coalesce(nullif(e->>'balance','')::numeric, 0) >= coalesce(nullif(e->>'creditLimit','')::numeric, 0) * 0.9
        and coalesce(nullif(e->>'balance','')::numeric, 0) <  coalesce(nullif(e->>'creditLimit','')::numeric, 0)
      limit 8
    loop
      perform public.notify_telegram('credit_near',
        '⚠️ اقتراب من حد الائتمان' || chr(10)
        || 'الزبون: ' || coalesce(r.name, 'غير معروف') || chr(10)
        || 'الرصيد: ' || public.ozk_fmt_customer_usd_if(r.usd_cust, r.bal, 'FM999,999,999,990.##')
        || ' / الحد: ' || public.ozk_fmt_customer_usd_if(r.usd_cust, r.lim, 'FM999,999,999,990.##'),
        'creditnear:' || coalesce(r.name, '?'), 360);
    end loop;
  end if;

  return null;
exception when others then
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_daily_sales()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public.notify_telegram(
    'daily_sales',
    '📊 ملخص المبيعات اليومية' || chr(10)
    || 'المبيعات: '  || to_char(coalesce(new.total_sales, 0),  'FM999,999,999,990.##') || chr(10)
    || 'النقدي: '    || to_char(coalesce(new.total_cash, 0),   'FM999,999,999,990.##') || chr(10)
    || 'الآجل: '     || to_char(coalesce(new.total_credit, 0), 'FM999,999,999,990.##'),
    'sales:' || to_char(now(), 'YYYY-MM-DD'), 120);
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_new_price_items()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n int;
  r record;
begin
  select count(*) into n from new_rows;
  if n = 0 then return null; end if;
  if n > 5 then
    perform public.notify_telegram('price_item_new',
      '🆕 أُضيفت ' || n || ' مادة جديدة إلى لائحة الأسعار',
      'price-new:bulk', 30);
  else
    for r in select coalesce(item_name, item_key) as item_name, sale_price from new_rows loop
      perform public.notify_telegram('price_item_new',
        '🆕 مادة جديدة في اللائحة: ' || r.item_name
        || case when r.sale_price is not null then chr(10) || 'السعر: ' || to_char(r.sale_price, 'FM999,999,999,990.##') else '' end,
        null, 0);
    end loop;
  end if;
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_payment()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public.notify_telegram(
    'payment',
    '💵 دفعة جديدة' || chr(10)
    || 'العميل: ' || coalesce(new.customer_name, new.customer_key, 'غير محدد') || chr(10)
    || 'المبلغ: ' || to_char(coalesce(new.amount, 0), 'FM999,999,999,990.##')
    || case when new.payment_date is not null then chr(10) || 'التاريخ: ' || to_char(new.payment_date, 'YYYY-MM-DD') else '' end
    || case when new.notes is not null and new.notes <> '' then chr(10) || 'ملاحظة: ' || left(new.notes, 200) else '' end,
    null, 0);
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tg_notify_price_changes()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n int;
  r record;
  msg text;
begin
  select count(*) into n
  from new_rows nw join old_rows ow using (id)
  where nw.sale_price  is distinct from ow.sale_price
     or nw.unit1_price is distinct from ow.unit1_price
     or nw.unit2_price is distinct from ow.unit2_price;

  if n = 0 then return null; end if;

  for r in
    select nw.item_key, coalesce(nw.item_name, nw.item_key) as item_name,
           ow.sale_price as old_price, nw.sale_price as new_price
    from new_rows nw join old_rows ow using (id)
    where nw.sale_price  is distinct from ow.sale_price
       or nw.unit1_price is distinct from ow.unit1_price
       or nw.unit2_price is distinct from ow.unit2_price
  loop
    insert into public.price_change_log (item_key, item_name, old_price, new_price)
    values (r.item_key, r.item_name, r.old_price, r.new_price);
  end loop;

  if n > 5 then
    perform public.notify_telegram('price_change',
      '💰 تعديل أسعار جماعي: تغيّرت أسعار ' || n || ' مادة',
      'price:bulk', 30);
  else
    for r in
      select nw.item_key, coalesce(nw.item_name, nw.item_key) as item_name,
             ow.sale_price as old_price, nw.sale_price as new_price
      from new_rows nw join old_rows ow using (id)
      where nw.sale_price  is distinct from ow.sale_price
         or nw.unit1_price is distinct from ow.unit1_price
         or nw.unit2_price is distinct from ow.unit2_price
    loop
      msg := '💰 تعديل سعر: ' || r.item_name;
      if r.old_price is distinct from r.new_price then
        msg := msg || chr(10) || 'السعر: '
            || coalesce(to_char(r.old_price, 'FM999,999,999,990.##'), '—')
            || ' ← '
            || coalesce(to_char(r.new_price, 'FM999,999,999,990.##'), '—');
      end if;
      perform public.notify_telegram('price_change', msg, 'price:' || r.item_key, 10);
    end loop;
  end if;
  return null;
end;
$function$
;

drop function if exists public.ozk_fmt_num(numeric);
commit;
