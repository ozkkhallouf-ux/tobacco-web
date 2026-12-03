-- priced-lines-query.sql — أسطر فاتورة واحدة مع سعر السطر، لخيار «طباعة بالليرة السورية» وحده.
-- READ-ONLY: SELECT وحده.
--
-- أعمدة العرض الثمانية مطابقة حرفياً لـlines-query.sql (الكمية بوحدة الإدخال)، ويُضاف السعر
-- bi.Price (سعر وحدة إدخال السطر بعملة الأساس) كما في ../drive-invoice-archive/lib/archive-lines-query.sql.
-- السعر يبقى على الخادم: يُحوَّل لليرة في lib/syp-view.js ولا يُرسل للواجهة.
-- استعلام مستقل كي لا يتغيّر شيء في خيار «بدون أسعار».
--
-- المعاملات:  @invoiceGuid

SELECT
  LTRIM(RTRIM(ISNULL(m.Name, N'')))                 AS item_name,
  ISNULL(bi.Unity, 1)                               AS input_unit,
  LTRIM(RTRIM(ISNULL(m.Unity, N'')))                AS unit1_name,
  LTRIM(RTRIM(ISNULL(m.Unit2, N'')))                AS unit2_name,
  LTRIM(RTRIM(ISNULL(m.Unit3, N'')))                AS unit3_name,
  CAST(ISNULL(m.Unit2Fact, 0) AS decimal(18,6))     AS unit2_fact,
  CAST(ISNULL(m.Unit3Fact, 0) AS decimal(18,6))     AS unit3_fact,
  CAST(ISNULL(bi.Qty, 0) AS decimal(18,6))          AS qty,
  CAST(ISNULL(bi.Price, 0) AS decimal(28,6))        AS price
FROM dbo.bi000 bi
JOIN dbo.mt000 m ON m.GUID = bi.MatGUID
WHERE bi.ParentGUID = @invoiceGuid
ORDER BY ISNULL(bi.Number, 0) ASC
