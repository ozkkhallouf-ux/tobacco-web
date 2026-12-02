-- Migration 35: قراءة «من يكتب الأسعار الآن» لمزامنة الأمين — منع الكتابة المتزامنة على الأمين والإداري.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد 32.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة ← منح ← تسجيل الإصدار ← commit.
--
-- لماذا: كاتب الإداري لا يكتب إلا بقفل prices_write الذي لا يُمنح إلا للمزوّد الأساسي (32).
-- لكن كاتب الأمين (tools/sync-approved-prices-to-ameen.ps1، كل 5 دقائق) لا يقرأ الأوضاع، وجدول
-- الأوضاع محجوب عن غير المالك. هذه الدالة تعيد كلمة واحدة فقط (ameen | edari | off) للمالك وحساب
-- المزامنة (كلاهما is_owner)، فيتخطّى كاتب الأمين التطبيق حين لا يكون الأمين هو الهدف.
--
-- ودالتا قفل لكاتب الأمين (مراجعة Codex P1): قراءة الهدف مرة واحدة لا تكفي، فقد يُحسم التبديل
-- أثناء دورة تطبيق جارية. كاتب الأمين يحجز قفل prices_write نفسه (جدول 32، holder='ameen') قبل
-- التطبيق ويحرّره بعده. accounting_provider_resolve_switch يرفض أصلاً أي تبديل وقفل المجال قائم
-- (write_lease_active)، وبعد التبديل يرفض الحجز لأن الأمين لم يعد الهدف. فلا تتداخل الكتابتان.
-- قفل أمين منتهٍ (دورة تعطلت) يحلّ محله الحجز التالي للأمين وحده؛ قفل الإداري لا يُمسّ أبداً.
--
-- ما يتغيّر: ثلاث دوال للمالك وحساب المزامنة. لا يغيّر الأوضاع (كلها على الأمين)، ولا يمنح صلاحية
-- جدول، ولا يُعطى لـanon ولا لعامل المحاسبة (حارس 33 يرفضها أصلاً).

begin;

do $$ begin
  if current_setting('ozk.migration35_rollback_ran', true) = 'yes' then
    raise exception 'migration 35 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regclass('public.accounting_provider_modes') is null or to_regclass('public.accounting_write_leases') is null
     or to_regclass('public.accounting_write_lease_grants') is null then
    raise exception 'migration 35 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_prices_write_target()') is not null
     or to_regprocedure('public.accounting_prices_ameen_lease_acquire(text,integer)') is not null
     or to_regprocedure('public.accounting_prices_ameen_lease_release(text)') is not null then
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

-- حجز قفل كتابة الأسعار لدورة أمين واحدة. يعيد {granted, fence, expires_at} أو {granted:false, reason, target}.
create function public.accounting_prices_ameen_lease_acquire(p_token text, p_ttl_seconds integer default 900)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  m public.accounting_provider_modes;
  l public.accounting_write_leases;
begin
  if public.is_owner() is not true or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  if p_ttl_seconds is null or p_ttl_seconds < 60 or p_ttl_seconds > 1800 then raise exception 'invalid_ttl' using errcode = '22023'; end if;
  -- الترتيب نفسه في 32: سطر الأوضاع (مشاركة) ثم سطر القفل (تحديث)، فلا تتقاطع مع حسم التبديل.
  select * into m from public.accounting_provider_modes where domain = 'prices_write' for share;
  if not found then return jsonb_build_object('granted', false, 'reason', 'no_prices_write_row', 'target', 'off'); end if;
  if m.primary_provider is distinct from 'ameen' then
    return jsonb_build_object('granted', false, 'reason', 'not_active_target', 'target', m.primary_provider);
  end if;
  if exists (select 1 from public.accounting_write_lease_grants g where g.token = p_token) then
    return jsonb_build_object('granted', false, 'reason', 'token_reused', 'target', 'ameen');
  end if;
  select * into l from public.accounting_write_leases where domain = 'prices_write' for update;
  if found then
    if l.holder = 'ameen' and l.expires_at <= now() then
      delete from public.accounting_write_leases where domain = 'prices_write' and token = l.token;
      update public.accounting_write_lease_grants set ended_at = now(), end_reason = 'broken' where fence = l.fence and ended_at is null;
    else
      return jsonb_build_object('granted', false, 'reason', case when l.holder = 'ameen' then 'held_by_other_run' else 'held_by_other' end,
                                'until', l.expires_at, 'target', 'ameen');
    end if;
  end if;
  insert into public.accounting_write_leases (domain, holder, token, fence, acquired_at, renewed_at, expires_at)
  values ('prices_write', 'ameen', p_token, nextval('public.accounting_write_fence_seq'), now(), now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (domain) do nothing
  returning * into l;
  if not found then return jsonb_build_object('granted', false, 'reason', 'held_by_other', 'target', 'ameen'); end if;
  insert into public.accounting_write_lease_grants (fence, domain, holder, token) values (l.fence, l.domain, l.holder, l.token);
  return jsonb_build_object('granted', true, 'fence', l.fence, 'expires_at', l.expires_at, 'target', 'ameen');
end; $$;

-- تحرير قفل دورة الأمين بعد انتهاء التطبيق (نجح أو فشل). لا يحرر إلا قفلاً للأمين بالرمز نفسه.
create function public.accounting_prices_ameen_lease_release(p_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare l public.accounting_write_leases;
begin
  if public.is_owner() is not true or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  if p_token is null or length(p_token) not between 8 and 100 then raise exception 'token_required' using errcode = '22023'; end if;
  select * into l from public.accounting_write_leases where domain = 'prices_write' for update;
  if not found or l.holder <> 'ameen' or l.token is distinct from p_token then return false; end if;
  delete from public.accounting_write_leases where domain = 'prices_write' and token = p_token;
  update public.accounting_write_lease_grants set ended_at = now(), end_reason = 'released' where fence = l.fence and ended_at is null;
  return true;
end; $$;

revoke all on function public.accounting_prices_ameen_lease_acquire(text, integer) from public, anon, authenticated, service_role;
revoke all on function public.accounting_prices_ameen_lease_release(text) from public, anon, authenticated, service_role;
grant execute on function public.accounting_prices_ameen_lease_acquire(text, integer) to authenticated;
grant execute on function public.accounting_prices_ameen_lease_release(text) to authenticated;

select set_config('ozk.migration35_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261202130000', 'accounting_prices_write_target', array['-- applied from supabase/proposed/35-prices-write-target.sql (atomic paste)']);

commit;

-- الدالة جديدة (أو حُذفت): أعد تحميل مخطط PostgREST كي تظهر في REST فوراً، لا ننتظر مراقب DDL.
notify pgrst, 'reload schema';
