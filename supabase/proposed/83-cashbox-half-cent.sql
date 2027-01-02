-- Migration 83: باقي نصف سنت في صندوق السنة القديمة لا يمنع ربطه. الحالة: مقترحة، غير مطبَّقة. تتبع 75.
-- السبب: round(-0.005, 2) = -0.01، فيُرفض الربط بصندوق افتتاحيه صفر مع أن الباقي أثر تقريب. أي فرق فوق نصف سنت يبقى مرفوضاً.
-- لا تغيّر رصيداً ولا ربطاً. التعديل سطر واحد في جسم الدالة الحية، وصلاحياتها كما هي.
begin;
do $$
declare
  d text := pg_get_functiondef('public.fiscal_link_approve(text,integer,integer,text[],text[],boolean)'::regprocedure);
  o constant text := 'if round(bf / div, 2) <> round(bt, 2) then raise exception ''balance_difference''; end if;';
  n constant text := 'if round(bf / div, 2) <> round(bt, 2) and abs(bf / div - bt) > 0.005 then raise exception ''balance_difference''; end if;';
begin
  if (length(d) - length(replace(d, o, ''))) <> length(o) then raise exception 'migration 83 guard: unexpected body'; end if;
  execute replace(d, o, n);
end $$;
commit;
