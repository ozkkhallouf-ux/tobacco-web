-- تراجع Migration 72: يعود تحديث ملفات PDF إلى التوليد الدوري وحده. لا يمسّ أي قاعدة إخفاء ولا سجل التدقيق.
-- الرمز في Vault لا يُحذف هنا؛ يُلغى من GitHub إن لم يعد مطلوباً.
begin;
select cron.unschedule('bulletin-rebuild');
drop trigger bulletin_rebuild_after_visibility_change on public.item_bulletin_visibility;
drop function private.dispatch_bulletin_rebuild(timestamptz);
drop function private.mark_bulletin_rebuild();
drop table private.bulletin_rebuild_state;
delete from supabase_migrations.schema_migrations where version = '20261227140000';
commit;
