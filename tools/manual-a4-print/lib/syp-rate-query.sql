-- syp-rate-query.sql — سعر الليرة المسجّل في الأمين (my000)، لخيار «طباعة بالليرة السورية» وحده.
-- READ-ONLY: SELECT وحده. القيمة تبقى على الخادم ولا تُرسل للواجهة.
-- CurrencyVal = قيمة الليرة الواحدة بعملة الأساس (الدولار)، كما في bu000.CurrencyVal لفواتير الليرة.

SELECT
  LTRIM(RTRIM(ISNULL(cur.CurrencyISO, N'')))        AS currency_iso,
  CAST(ISNULL(cur.CurrencyVal, 0) AS decimal(28,12)) AS currency_val
FROM dbo.my000 cur
WHERE LTRIM(RTRIM(ISNULL(cur.CurrencyISO, N''))) = N'SYP'
