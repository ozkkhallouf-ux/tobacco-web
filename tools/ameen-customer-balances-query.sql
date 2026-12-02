-- Ameen customer balances (read-only). is_supplier = 1 when the account's parent is الموردون.
-- payment-rule:begin
-- تعريف «الدفعة» الموحّد لآخر دفعة وسجل الدفعات وعدّاد نافذة الزخم معاً. كل سطر دائن
-- على الزبون ليس دفعة: حسم الفاتورة (دائن مقابل 43 الحسم الممنوح) والمرتجع (مقابل 42)
-- والقيد الافتتاحي والتسويات والتحويلات كلها دائنة. القبض الحقيقي هو ما دخل صندوقاً،
-- والحكم بالمعرّفات وشجرة الحسابات لا بالأسماء ولا بالتاريخ والمبلغ (مُثبت قراءةً على
-- الأمين في 2026-09-24 على كل الأسطر الدائنة للزبائن، بلا إيجابي ولا سلبي خاطئ معروف):
--   • حساب الزبون تحت شجرة 121 الزبائن (e30187a7…) — يُخرج حسابات المصاريف والسلف
--     المسجّلة في cu000.
--   • مقابل السطر صندوق من شجرة 13 الأموال الجاهزة (c0dc3c06…) عدا 135 فروقات الصندوق
--     (ef5d9f4c…) — يغطي سندات القبض والدفعة الأولى (FirstPay).
--   • أو مقابل صفري (قيد مركب) وفي القيد نفسه (en.ParentGUID) مدين على ذلك الصندوق،
--     والقيد ليس القيد الافتتاحي (ce.TypeGUID ea69ba80…). بلا مطابقة مبلغ عمداً: دفعة
--     واحدة في قيد مركب قد تدخل صندوقين بمبلغين جزئيين.
-- الموردون خارج هذا التعريف ويبقون على شرطهم السابق كما هو.
with cash_tree as (
  select ac.GUID, ac.ParentGUID from dbo.ac000 ac where ac.GUID = 'c0dc3c06-b2ac-4e57-beae-19d7da3f514c'
  union all
  select a.GUID, a.ParentGUID from dbo.ac000 a join cash_tree t on a.ParentGUID = t.GUID
),
cash_accounts as (
  select t.GUID from cash_tree t where t.GUID <> 'ef5d9f4c-db3a-4307-a402-4fefe3e4e2b8'
),
customer_tree as (
  select ac.GUID, ac.ParentGUID from dbo.ac000 ac where ac.GUID = 'e30187a7-eccc-4ff8-8a7d-f2df5e660b53'
  union all
  select a.GUID, a.ParentGUID from dbo.ac000 a join customer_tree t on a.ParentGUID = t.GUID
),
payment_lines as (
  select en.GUID
  from dbo.en000 en
  join customer_tree ct on ct.GUID = en.AccountGUID
  left join dbo.ce000 ce on ce.GUID = en.ParentGUID
  where coalesce(en.Credit, 0) > 0 and coalesce(en.Type, 0) = 0
    and (
      en.ContraAccGUID in (select c.GUID from cash_accounts c)
      or (
        coalesce(en.ContraAccGUID, '00000000-0000-0000-0000-000000000000') = '00000000-0000-0000-0000-000000000000'
        and ce.GUID is not null
        and coalesce(ce.TypeGUID, '00000000-0000-0000-0000-000000000000') <> 'ea69ba80-662d-4fa4-90ee-4d2e1988a8ea'
        and exists (
          select 1 from dbo.en000 d
          where d.ParentGUID = en.ParentGUID and coalesce(d.Debit, 0) > 0
            and d.AccountGUID in (select c.GUID from cash_accounts c)
        )
      )
    )
)
-- payment-rule:end
-- supplier-payment-rule:begin
-- «الدفعة» على حساب المورد (الأب المباشر الموردون، نفس is_supplier) هي ما دفعناه له فعلاً:
-- سطر مدين على حسابه مقابل صندوق من شجرة 13 عدا 135، أو مقابل صفري في قيد غير افتتاحي فيه
-- دائن على ذلك الصندوق — مرآة payment_lines. كان الشرط السابق يعدّ كل سطر دائن على المورد
-- «دفعة»، أي فواتير الشراء نفسها، فساوت «آخر دفعة» تاريخ آخر شراء عند 12 من 43 مورداً
-- (قياس قراءة على AmnDb002 في 2026-10-22). فاتورة الشراء والمرتجع والمبيعات للمورد والحسم
-- والقيد الافتتاحي والمقاصّة مع حساب آخر خارجها بنيوياً لأن مقابلها ليس صندوقاً.
, supplier_payment_lines as (
  select en.GUID
  from dbo.en000 en
  left join dbo.ce000 ce on ce.GUID = en.ParentGUID
  where coalesce(en.Debit, 0) > 0 and coalesce(en.Type, 0) = 0
    and en.AccountGUID in (
      select sa.GUID from dbo.ac000 sa join dbo.ac000 sp on sp.GUID = sa.ParentGUID where sp.Name = N'الموردون'
    )
    and (
      en.ContraAccGUID in (select c.GUID from cash_accounts c)
      or (
        coalesce(en.ContraAccGUID, '00000000-0000-0000-0000-000000000000') = '00000000-0000-0000-0000-000000000000'
        and ce.GUID is not null
        and coalesce(ce.TypeGUID, '00000000-0000-0000-0000-000000000000') <> 'ea69ba80-662d-4fa4-90ee-4d2e1988a8ea'
        and exists (
          select 1 from dbo.en000 d
          where d.ParentGUID = en.ParentGUID and coalesce(d.Credit, 0) > 0
            and d.AccountGUID in (select c.GUID from cash_accounts c)
        )
      )
    )
)
-- supplier-payment-rule:end
-- account-class:begin
-- تصنيف حساب البطاقة من شجرة دليل الحسابات (قرار المالك 2026-09-28): بطاقة cu000 وحدها ليست
-- دليلاً أن الحساب زبون. الانتماء الشجري بمعرّفات جذور الدليل (مُثبتة قراءةً على OZK2026)
-- لا بالاسم ولا ببادئة الرمز، والأولوية بالرقم الأصغر عند تعدد الجذور في السلسلة:
--   1 customer 121 الزبائن | 2 supplier 221 الموردون | 3 employee 125 سلف الموظفين، 501 رواتب وأجور
--   4 asset 11 الموجودات الثابتة، 13 الأموال الجاهزة | 5 expense 5 المصاريف
--   6 revenue 6 الإيرادات، 4 صافي المبيعات | 7 cost 3 صافي تكلفة المبيعات | 8 goods 7 البضاعة
--   وما سوى ذلك other (غامض ⇒ «يحتاج مراجعة» في الموقع).
, account_class_root as (
  select 'e30187a7-eccc-4ff8-8a7d-f2df5e660b53' as root_guid, 1 as pri
  union all select '85448bf9-74f1-4276-afcc-587f7d7a5534', 2
  union all select 'd2f225d2-d7ce-4a03-b711-dc81b2841caf', 3
  union all select 'afe7ebb4-0210-4671-98e1-5621b8cadf1e', 3
  union all select 'ce6e936a-3840-4f80-bf28-274aea4a3614', 4
  union all select 'c0dc3c06-b2ac-4e57-beae-19d7da3f514c', 4
  union all select '6ae0066f-d39e-4805-83d5-b8da92f7d7f1', 5
  union all select '32292636-198d-4ebb-9ada-9a21d24750b2', 6
  union all select '6d845c95-a40f-48e6-b875-e27c21477862', 6
  union all select 'eb3c0ebb-ca78-473e-9c16-f545c85ef1fe', 7
  union all select 'ef1db462-bda5-4946-a865-59ea22b7c4e9', 8
),
account_class_chain as (
  select cu.AccountGUID as acct, a.ParentGUID as anc, 1 as depth
  from dbo.cu000 cu join dbo.ac000 a on a.GUID = cu.AccountGUID
  union all
  select c.acct, p.ParentGUID, c.depth + 1
  from account_class_chain c join dbo.ac000 p on p.GUID = c.anc
  where c.depth < 32
)
-- account-class:end
-- last-activity:begin
-- آخر فاتورة وآخر دفعة لكل بطاقة (تقرير الذمم، 2026-10-22). أعمدة مضافة لا تمسّ balance ولا
-- last_payment_* ولا أي عمود قائم. مجمّعة مرة واحدة على مستوى الجدول ثم تُربط بالبطاقة —
-- لا استعلام لكل حساب. التاريخ تاريخ المستند/القيد (bu000.Date وen000.Date) لا تاريخ
-- الإنشاء أو التعديل، والنوع يُحكم بالمعرّف لا بالاسم:
--   • فاتورة بيع: bt000.BillType = 1، مرحّلة (IsPosted = 1)، مربوطة بالبطاقة بـbu000.CustGUID.
--     تشمل الفاتورة النقدية لزبون مسمّى (قيدها على الصندوق، والمستند مستنده). المرتجع
--     (BillType = 3) خارجها.
--   • فاتورة شراء: TypeGUID 91377a56… حرفياً (نفس pull-purchase-invoices-from-ameen.ps1)؛
--     مرتجع الشراء c9aca8fe… خارجها.
--   • قبض من الحساب: سطر دائن مقابله صندوق من شجرة 13 عدا 135، أو مقابل صفري في قيد غير
--     افتتاحي فيه مدين على ذلك الصندوق — تعريف payment_lines نفسه بلا قيد شجرة 121.
--   • دفع للحساب: مرآته — سطر مدين مقابله صندوق، أو مقابل صفري في قيد غير افتتاحي فيه
--     دائن على الصندوق. الحسم (43) والمرتجع (42) والقيد الافتتاحي والتسويات خارجها بنيوياً.
, last_bills as (
  select u.CustGUID as cust_guid,
         max(case when bt.BillType = 1 then u.Date end) as last_sale_invoice_date,
         max(case when u.TypeGUID = '91377a56-ebfc-48c0-b79e-72063e1d7e3a' then u.Date end) as last_purchase_invoice_date
  from dbo.bu000 u
  join dbo.bt000 bt on bt.GUID = u.TypeGUID
  where coalesce(u.IsPosted, 0) = 1
    and (bt.BillType = 1 or u.TypeGUID = '91377a56-ebfc-48c0-b79e-72063e1d7e3a')
  group by u.CustGUID
),
last_cash as (
  select en.AccountGUID as acct,
         max(case when coalesce(en.Credit, 0) > 0 then en.Date end) as last_receipt_date,
         max(case when coalesce(en.Debit, 0) > 0 then en.Date end) as last_disbursement_date
  from dbo.en000 en
  left join dbo.ce000 ce on ce.GUID = en.ParentGUID
  where coalesce(en.Type, 0) = 0
    and (coalesce(en.Credit, 0) > 0 or coalesce(en.Debit, 0) > 0)
    and en.AccountGUID in (select c2.AccountGUID from dbo.cu000 c2)
    and (
      en.ContraAccGUID in (select c.GUID from cash_accounts c)
      or (
        coalesce(en.ContraAccGUID, '00000000-0000-0000-0000-000000000000') = '00000000-0000-0000-0000-000000000000'
        and ce.GUID is not null
        and coalesce(ce.TypeGUID, '00000000-0000-0000-0000-000000000000') <> 'ea69ba80-662d-4fa4-90ee-4d2e1988a8ea'
        and exists (
          select 1 from dbo.en000 d
          where d.ParentGUID = en.ParentGUID
            and d.AccountGUID in (select c.GUID from cash_accounts c)
            and ((coalesce(en.Credit, 0) > 0 and coalesce(d.Debit, 0) > 0)
              or (coalesce(en.Debit, 0) > 0 and coalesce(d.Credit, 0) > 0))
        )
      )
    )
  group by en.AccountGUID
)
-- last-activity:end
select
  cu.CustomerName as customer_name,
  cast(coalesce(ac.Debit, 0) - coalesce(ac.Credit, 0) as decimal(18, 3)) as balance,
  cast(coalesce(nullif(cu.MaxDebit, 0), nullif(ac.MaxDebit, 0), 0) as decimal(18, 3)) as credit_limit,
  cast(coalesce(nullif(cu.MaxDebit, 0), nullif(ac.MaxDebit, 0), 0) - (coalesce(ac.Debit, 0) - coalesce(ac.Credit, 0)) as decimal(18, 3)) as remaining_limit,
  cu.GUID as customer_guid,
  cu.AccountGUID as customer_account_guid,
  -- رقم الحساب في دليل الحسابات: الإداري ورث أرقام الحسابات نفسها، فهو جسر ربط هوية الزبون (customerGuid ↔ حساب الإداري).
  ac.Code as account_code,
  case when acp.Name = N'الموردون' then 1 else 0 end as is_supplier,
  -- account-class-column:begin
  case (select min(r.pri) from account_class_chain x join account_class_root r on r.root_guid = x.anc where x.acct = cu.AccountGUID)
    when 1 then 'customer' when 2 then 'supplier' when 3 then 'employee' when 4 then 'asset'
    when 5 then 'expense' when 6 then 'revenue' when 7 then 'cost' when 8 then 'goods' else 'other' end as account_class,
  -- account-class-column:end
  cast(coalesce(last_payment.last_payment_amount, 0) as decimal(18, 3)) as last_payment_amount,
  last_payment.last_payment_date,
  last_payment.last_payment_notes,
  coalesce(recent_payments.recent_payments_json, '[]') as recent_payments_json,
  -- عدد الدفعات الفعلي داخل نافذة الزخم (90 يوماً). يقارنه النموذج بعدد ما وصله
  -- فيعرف الاقتطاع يقيناً بدل الاستدلال عليه من تواريخ ما وصل.
  coalesce(payments_window.payments_in_window, 0) as payments_in_window,
  payments_window.payments_window_start,
  coalesce(recent_movements.recent_movements_json, '[]') as recent_movements_json,
  -- رصيد الحساب بعملته الأصلية، إلى جانب balance (عملة الأساس) الذي يبقى كما هو.
  -- الأمين يخزّن كل سطر en000 بالدولار حسب سعر يومه، فحساب ليري سُدِّد كاملاً بعملته
  -- يبقى عليه في ac000 فرق صرف بالدولار (مُثبت قراءةً على الأمين 2026-09-26).
  -- الأساس = العملة التي CurrencyVal لها 1 في my000.
  acc_cur.Code as account_currency,
  case when acc_cur.GUID is null then null
       when abs(coalesce(acc_cur.CurrencyVal, 0) - 1) < 0.000001 then 1 else 0 end as account_currency_is_base,
  account_ccy.balance_account_ccy,
  -- last-activity-columns:begin
  last_bills.last_sale_invoice_date,
  last_bills.last_purchase_invoice_date,
  last_cash.last_receipt_date,
  last_cash.last_disbursement_date
  -- last-activity-columns:end
from dbo.cu000 cu
left join dbo.ac000 ac  on ac.GUID = cu.AccountGUID
left join dbo.ac000 acp on acp.GUID = ac.ParentGUID
left join dbo.my000 acc_cur on acc_cur.GUID = ac.CurrencyGUID
left join last_bills on last_bills.cust_guid = cu.GUID
left join last_cash on last_cash.acct = cu.AccountGUID
-- account-ccy:begin
outer apply (
  -- مجموع (مدين − دائن) ÷ سعر السطر، على أسطر عملة الحساب وحدها. يكفي سطر واحد بعملة
  -- أخرى أو بلا سعر صالح لإرجاع NULL: رصيد ناقص أسوأ من غيابه، والمستهلك يرجع حينها
  -- إلى balance كما كان.
  -- المقارنة بعملة الحساب (ac.) داخل الجدول المشتق لا داخل SUM: SQL Server يرفض
  -- تجميعاً يخلط عموداً خارجياً بعمود داخلي.
  select case
           when count(*) = 0 then cast(0 as decimal(28, 3))
           when sum(l.other_line) > 0 then null
           else cast(sum(l.amount / nullif(l.rate, 0)) as decimal(28, 3))
         end as balance_account_ccy
  from (
    select coalesce(en.Debit, 0) - coalesce(en.Credit, 0) as amount,
           en.CurrencyVal as rate,
           case when en.CurrencyGUID = ac.CurrencyGUID and coalesce(en.CurrencyVal, 0) > 0 then 0 else 1 end as other_line
    from dbo.en000 en
    where en.AccountGUID = cu.AccountGUID
  ) l
) account_ccy
-- account-ccy:end
outer apply (
  -- المبلغ: دائن على الزبون (قبض منه)، ومدين على المورد (دفع له).
  select top 1 case when acp.Name = N'الموردون' then en.Debit else en.Credit end as last_payment_amount, en.Date as last_payment_date, en.Notes as last_payment_notes
  from dbo.en000 en
  where en.AccountGUID = cu.AccountGUID and coalesce(en.Type, 0) = 0
    and (
      (coalesce(acp.Name, N'') <> N'الموردون' and coalesce(en.Credit, 0) > 0 and en.GUID in (select pl.GUID from payment_lines pl))
      or (acp.Name = N'الموردون' and en.GUID in (select sp.GUID from supplier_payment_lines sp))
    )
  order by en.Date desc, en.Number desc, en.GUID desc
) last_payment
outer apply (
  select (
    -- 40 لا 6: نموذج خطر التحصيل يقيس زخم السداد على نافذة 90 يوماً، وسقف الستّ
    -- كان يقتطعها لـ35 زبوناً من 121 (29%) فيُظهر سدادهم أسوأ مما هو.
    select top 40 cast(case when acp.Name = N'الموردون' then en.Debit else en.Credit end as decimal(18, 3)) as amount, en.Date as date, en.Notes as notes, en.Number as number
    from dbo.en000 en
    where en.AccountGUID = cu.AccountGUID and coalesce(en.Type, 0) = 0
      and (
        (coalesce(acp.Name, N'') <> N'الموردون' and coalesce(en.Credit, 0) > 0 and en.GUID in (select pl.GUID from payment_lines pl))
        or (acp.Name = N'الموردون' and en.GUID in (select sp.GUID from supplier_payment_lines sp))
      )
    order by en.Date desc, en.Number desc, en.GUID desc
    for json path
  ) as recent_payments_json
) recent_payments
outer apply (
  -- يُعلَن حدّ النافذة مع العدد كي تَعُدّ طبقة التقييم بالحدّ نفسه بالضبط. من
  -- دونه يقارن الطرفان عدَّين محسوبين بحدَّين مختلفين (منتصف ليل تقويمي هنا،
  -- مقابل 90×24 ساعة متدحرجة في المتصفح) فتظهر فروقات حدّية كاذبة.
  select count_big(*) as payments_in_window,
         cast(dateadd(day, -90, cast(getdate() as date)) as date) as payments_window_start
  from dbo.en000 en
  where en.AccountGUID = cu.AccountGUID and coalesce(en.Type, 0) = 0
    and (
      (coalesce(acp.Name, N'') <> N'الموردون' and coalesce(en.Credit, 0) > 0 and en.GUID in (select pl.GUID from payment_lines pl))
      or (acp.Name = N'الموردون' and en.GUID in (select sp.GUID from supplier_payment_lines sp))
    )
    and en.Date >= dateadd(day, -90, cast(getdate() as date))
) payments_window
outer apply (
  select (
    select top 10 cast(coalesce(en.Debit, 0) as decimal(18, 3)) as debit, cast(coalesce(en.Credit, 0) as decimal(18, 3)) as credit,
      en.Date as date, en.Notes as notes, en.Number as number, en.Type as type
    from dbo.en000 en
    where en.AccountGUID = cu.AccountGUID and (coalesce(en.Debit, 0) > 0 or coalesce(en.Credit, 0) > 0)
    order by en.Date desc, en.Number desc, en.GUID desc
    for json path
  ) as recent_movements_json
) recent_movements
where cu.CustomerName is not null and ltrim(rtrim(cu.CustomerName)) <> '' and (cu.bHide is null or cu.bHide = 0)
order by balance desc, cu.CustomerName;