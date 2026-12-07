-- قراءة الأمين لظل «المخزون والمستودعات» (stock) — قراءة فقط، SELECT واحد، لكل (مادة|مستودع).
-- يقرؤه tools/edari-read/run-edari-shadow.ps1 بعد Assert-AmeenReadOnlySql، بحساب القراءة.
--
-- الحساب نفسه في tools/ameen-stock-query.sql (v2، من الفواتير): إشارة نوع الفاتورة الرسمية
-- (bt000.bIsInput / bIsOutput) على bi000.Qty، بلا فلترة ترحيل. الفرق الوحيد: لا تجميع عبر المستودعات.
-- المستودع الفعلي للسطر = bi000.StoreGUID، وإن كان فارغاً فمستودع رأس الفاتورة bu000.StoreGUID
-- (القاعدة نفسها في excluded_stores هناك).
--
-- مستودع الامانة: قرار المالك (2026-09-30) يستبعده من «تقرير المخزون» المتاح وكل تجميع مبني عليه.
-- هذا الاستعلام لا يبني تقريراً ولا تجميعاً: كل مستودع مفتاح مستقل في المقارنة، فيبقى سطر الأمانة
-- مستقلاً يُقارن بمستودع الأمانة المقابل في الإداري (عبر ربط هوية store)، ولا يدخل كمية أي مستودع آخر.
-- لذلك لا يُصفَّر هنا: تصفيره يجعل كل كمية أمانة في الإداري «فرقاً» زائفاً.
--
-- المفاتيح بأحرف صغيرة: item = mt000.GUID، store = st000.GUID (ameenId في ملف ربط الهوية).
-- مادة بلا أي سطر فاتورة لا تظهر هنا (تُعدّ صفراً في المقارنة).
select
  lower(cast(bi.MatGUID as nvarchar(36))) as item_guid,
  lower(cast(coalesce(nullif(bi.StoreGUID, '00000000-0000-0000-0000-000000000000'), u.StoreGUID) as nvarchar(36))) as store_guid,
  cast(sum(
    case
      when bt.bIsInput = 1 then coalesce(bi.Qty, 0)
      when bt.bIsOutput = 1 then -coalesce(bi.Qty, 0)
      else 0
    end
  ) as decimal(18, 3)) as qty
from dbo.bi000 bi
join dbo.bu000 u on u.GUID = bi.ParentGUID
join dbo.bt000 bt on bt.GUID = u.TypeGUID
group by bi.MatGUID, coalesce(nullif(bi.StoreGUID, '00000000-0000-0000-0000-000000000000'), u.StoreGUID)
