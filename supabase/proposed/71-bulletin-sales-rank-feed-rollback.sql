-- تراجع Migration 71: تعود النشرة المنشورة تلقائياً إلى آخر رتب محفوظة ثم إلى التسلسل المعتمد. لا بيانات تُحذف.
begin;
drop view public.bulletin_sales_rank_feed;
drop function price_feed_private.bulletin_sales_ranks();
delete from supabase_migrations.schema_migrations where version = '20261227130000';
commit;
