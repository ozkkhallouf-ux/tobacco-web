SELECT * FROM File15n WHERE Seq IN (SELECT BillSeq FROM file14n WHERE DtCreated > ? OR DtModified > ?)
