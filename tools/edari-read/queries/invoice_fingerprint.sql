SELECT BillSeq, COUNT(*) AS NLines, SUM(Quant * Price) AS Amt, SUM(Quant + OBonus) AS Qty, MAX(Version) AS MaxVer FROM file14n GROUP BY BillSeq
