-- Migration 35: قراءة «من يكتب الأسعار الآن» لمزامنة الأمين — منع الكتابة المتزامنة على الأمين والإداري.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد 32.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة ← منح ← تسجيل الإصدار ← commit.
--
-- لماذا: كاتب الإداري لا يكتب إلا بقفل prices_write الذي لا يُمنح إلا للمزوّد الأساسي (32).
-- لكن كاتب الأمين (tools/sync-approved-prices-to-ameen.ps1، كل 5 دقائق) لا يقرأ الأوضاع، وجدول
-- الأوضاع محجوب عن غير المالك. هذه الدالة تعيد كلمة واحدة فقط (ameen | edari | off) للمالك وحساب
-- المزامنة (كلاهما is_owner)، فيتخطّى كاتب الأمين التطبيق حين لا يكون الأمين هو الهدف.
--
-- ما يتغيّر: دالة قراءة واحدة. لا يغيّر الأوضاع (كلها على الأمين)، ولا يمنح صلاحية جدول،
-- ولا يُعطى لـanon ولا لعامل المحاسبة (حارس 33 يرفضه أصلاً).

begin;

do $$ begin
  if current_setting('ozk.migration35_rollback_ran', true) = 'yes' then
    raise exception 'migration 35 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 35 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_prices_write_target()') is not null then
    raise exception 'migration 35 guard: function already exists';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261202130000') then
    raise exception 'migration 35 guard: version 20261202130000 already registered';
  end if;
end $$;

create function public.accounting_prices_write_target()
returns text language plpgsql stable security definer set search_path = '' as $$
declare v text;
begin
  if public.is_owner() is not true or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  select m.primary_provider into v from public.accounting_provider_modes m where m.domain = 'prices_write';
  -- غياب السطر حالة شاذة: لا نعيد «ameen» افتراضياً، بل off فيتوقف الطرفان.
  return coalesce(v, 'off');
end; $$;

revoke all on function public.accounting_prices_write_target() from public, anon, authenticated, service_role;
grant execute on function public.accounting_prices_write_target() to authenticated;

select set_config('ozk.migration35_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261202130000', 'accounting_prices_write_target', array['-- applied from supabase/proposed/35-prices-write-target.sql (atomic paste)']);

commit;

-- الدالة جديدة (أو حُذفت): أعد تحميل مخطط PostgREST كي تظهر في REST فوراً، لا ننتظر مراقب DDL.
notify pgrst, 'reload schema';
