-- رجوع Migration 82: أجسام الدوال كما كانت حية في 2027-01-02.
begin;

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
