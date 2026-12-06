-- قراءة الأمين لظل «الذمم والحسابات» (receivables) — قراءة فقط، SELECT واحد.
-- يقرؤه tools/edari-read/run-edari-shadow.ps1 بعد Assert-AmeenReadOnlySql، بحساب القراءة.
--
-- الأطراف وحدها (كجهة الإداري: حسابات الزبائن والموردين): بطاقة cu000 حسابها تحت شجرة
-- 121 الزبائن (e30187a7…) أو 221 الموردون (85448bf9…) — بالمعرّف لا بالاسم، كجذور account-class في
-- tools/ameen-customer-balances-query.sql. حسابات المصاريف والسلف المسجّلة في cu000 خارجها.
-- المخفية (bHide) داخلة عمداً: الإداري يرجع كل حسابات الأطراف، فإسقاطها هنا يصنع فرقاً زائفاً.
--
-- الرصيد كتقرير الأرصدة: ac000.Debit − ac000.Credit (عملة الأساس، موجب = مدين)، ويقابله
-- Tot1 − Tot2 في الإداري. المفتاح cu000.GUID بأحرف صغيرة = customerGuid (ameenId الطرف في ملف الربط).
with party_tree as (
  select ac.GUID
  from dbo.ac000 ac
  where ac.GUID in ('e30187a7-eccc-4ff8-8a7d-f2df5e660b53', '85448bf9-74f1-4276-afcc-587f7d7a5534')
  union all
  select a.GUID
  from dbo.ac000 a
  join party_tree t on a.ParentGUID = t.GUID
)
select
  lower(cast(cu.GUID as nvarchar(36))) as customer_guid,
  nullif(ltrim(rtrim(cast(ac.Code as nvarchar(64)))), '') as account_code,
  cast(coalesce(ac.Debit, 0) - coalesce(ac.Credit, 0) as decimal(18, 3)) as balance
from dbo.cu000 cu
join dbo.ac000 ac on ac.GUID = cu.AccountGUID
where cu.AccountGUID in (select t.GUID from party_tree t)
