SELECT Mat, Mst, SUM(CASE WHEN Kind IN (0, 1, 3, 5, 7) THEN Quant + OBonus ELSE -(Quant + OBonus) END) AS Qty FROM file14n WHERE "Date" < ? GROUP BY Mat, Mst
