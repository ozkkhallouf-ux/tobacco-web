-- قراءة الأمين لظل «المواد والأسعار» (items_prices_read) — قراءة فقط، SELECT واحد.
-- يقرؤه tools/edari-read/run-edari-shadow.ps1 بعد Assert-AmeenReadOnlySql، بحساب القراءة.
--
-- المفتاح: mt000.GUID بأحرف صغيرة = ameenId المادة في ملف ربط الهوية (اقتراح المواد بـitemGuid).
-- السعر: سعر الوحدة الأولى (Unit1Price) من قائمتي الأسعار اللتين يكتبهما مسار الموقع إلى الأمين
-- (apply-approved-prices-to-ameen.ps1 وverify-prices.ps1 بالمعرّفين نفسيهما):
--   الجملة  = «جملة الجملة»  41459845-f84b-4146-b3ec-8299b400792e
--   المفرق  = «كروزات مركز» 938cd3b0-75fd-4533-bad8-0fe42e6f7215
-- وهما مقابل SellPr1/SellPr2 في الإداري (edari-odbc.mapping.json priceLevels). مادة بلا سطر في القائمة
-- ⇒ NULL. عامل الوحدة الثانية: Unit2Fact، والصفر ⇒ NULL (لا وحدة ثانية).
select
  lower(cast(mt.GUID as nvarchar(36))) as item_guid,
  nullif(ltrim(rtrim(cast(mt.Code as nvarchar(64)))), '') as item_code,
  cast(nullif(coalesce(mt.Unit2Fact, 0), 0) as decimal(18, 6)) as unit2_factor,
  jumla.unit1_price as wholesale,
  retail.unit1_price as retail
from dbo.mt000 mt
outer apply (
  select top 1 cast(i.Unit1Price as decimal(18, 6)) as unit1_price
  from dbo.MaterialPriceListItem000 i
  where i.MaterialGUID = mt.GUID and i.ParentGUID = '41459845-f84b-4146-b3ec-8299b400792e'
  order by i.Number desc
) jumla
outer apply (
  select top 1 cast(i.Unit1Price as decimal(18, 6)) as unit1_price
  from dbo.MaterialPriceListItem000 i
  where i.MaterialGUID = mt.GUID and i.ParentGUID = '938cd3b0-75fd-4533-bad8-0fe42e6f7215'
  order by i.Number desc
) retail
where mt.Name is not null and ltrim(rtrim(mt.Name)) <> ''
