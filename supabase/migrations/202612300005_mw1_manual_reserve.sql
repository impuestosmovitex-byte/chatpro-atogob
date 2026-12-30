
-- Workload is derived from actual inbound and advisor messages, never read receipts.
create or replace function public.mw1_workload(p_company uuid,p_user uuid,p_limit int default 5,p_idle int default 5)
returns table(session_id uuid,channel text,work_state text,last_customer_at timestamptz,wait_since timestamptz,attention_tag text,reply_at timestamptz)
language sql stable security invoker set search_path=public as $$
with base as (
 select s.id,'whatsapp'::text ch,s.taken_at,s.pending_since,s.last_message_at,s.context ctx,
  (select max(m.created_at) from conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') inbound,
  a.created_at outbound,a.message like 'Plantilla enviada:%' or coalesce(a.message_source,'')='automation' template,
  coalesce(a.provider_error,'')<>'' or coalesce(a.status,'') in ('failed','undelivered','error') failed,
  coalesce(a.message,'') as outbound_text
 from conversation_sessions s left join lateral (select m.created_at,m.message,m.message_source,m.provider_error,m.status from conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='assistant' and m.author_type='advisor' order by m.created_at desc,m.id desc limit 1) a on true
 where s.company_id=p_company and s.assigned_to_user_id=p_user and s.attention_status='human' and s.customer_phone<>'000000000000000' and coalesce(s.context->>'internal_test','false')<>'true'
 union all
 select s.id,s.channel,s.taken_at,s.pending_since,s.last_message_at,s.agent_context,
  (select max(m.created_at) from social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer'),
  a.created_at,false,coalesce(a.provider_error,'')<>'' or coalesce(a.delivery_status,'') in ('failed','undelivered','error'),coalesce(a.message,'')
 from social_conversation_sessions s left join lateral (select m.created_at,m.provider_error,m.delivery_status,m.message from social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='assistant' and m.author_type='advisor' order by m.created_at desc,m.id desc limit 1) a on true
 where s.company_id=p_company and s.assigned_to_user_id=p_user and s.attention_status='human' and coalesce(s.agent_context->>'internal_test','false')<>'true'
), classified as (
 select *, coalesce(ctx->'mw1_manual_claim'=jsonb_build_object('user',p_user,'at',extract(epoch from taken_at)),false) as manual, case when failed then true when outbound is null or inbound>outbound then true when template then false
 when outbound_text !~ '[?¿]' and outbound_text ~* '(voy a (revisar|verificar|consultar|validar|confirmar|averiguar)|te (confirmo|aviso|informo|respondo) (en|cuando|tan pronto|más tarde|mas tarde)|perm[ií]teme (revisar|consultar|verificar|validar|confirmar)|dame (un momento|unos minutos)|estoy (revisando|consultando|verificando|validando)|I will (check|verify|look into)|let me (check|verify))' then true
 when taken_at>outbound+interval '1 second' then true
 else outbound>now()-make_interval(mins=>greatest(1,least(60,p_idle))) end needs,
 (ch='whatsapp' and inbound>now()-interval '24 hours' and inbound<=now()-interval '21 hours') urgent
 from base
), ranked as (
 select *,row_number() over(partition by manual order by needs desc,urgent desc nulls last, case when inbound>outbound then 0 when outbound is null then 1 else 2 end,coalesce(pending_since,inbound,taken_at,last_message_at),id) pos
 from classified
)
select id,ch,case when not needs then 'waiting_customer' when pos<=case when manual then 3 else greatest(1,least(30,p_limit)) end then 'active' else 'pending' end,inbound,coalesce(pending_since,inbound,taken_at,last_message_at),ctx->>'mw1_attention_tag',case when outbound is null or inbound>outbound then inbound end from ranked;
$$;
revoke all on function public.mw1_workload(uuid,uuid,int,int) from public,anon,authenticated;
grant execute on function public.mw1_workload(uuid,uuid,int,int) to service_role;


-- Count ordinary and manual work separately. Waiting customers consume neither pool.
create or replace function public.mw1_slot_counts(p_company uuid,p_user uuid)
returns table(normal_count bigint,manual_count bigint,normal_limit integer)
language sql stable security invoker set search_path=public as $$
with cfg as (select coalesce((select settings->'inbox_queue' from company_settings where company_id=p_company),'{}'::jsonb) s),
limits as (select case when s->>'activeLimit' ~ '^[0-9]{1,2}$' then greatest(1,least(30,(s->>'activeLimit')::int)) else 5 end lim,case when s->>'idleMinutes' ~ '^[0-9]{1,2}$' then greatest(1,least(60,(s->>'idleMinutes')::int)) else 5 end idle from cfg),
work as (select w.*,coalesce(case when w.channel='whatsapp' then a.context->'mw1_manual_claim'=jsonb_build_object('user',p_user,'at',extract(epoch from a.taken_at)) else b.agent_context->'mw1_manual_claim'=jsonb_build_object('user',p_user,'at',extract(epoch from b.taken_at)) end,false) as manual
from limits l cross join lateral mw1_workload(p_company,p_user,l.lim,l.idle) w
left join conversation_sessions a on w.channel='whatsapp' and a.id=w.session_id and a.company_id=p_company
left join social_conversation_sessions b on w.channel=b.channel and b.id=w.session_id and b.company_id=p_company
where w.work_state in ('active','pending'))
select count(*) filter(where not manual),count(*) filter(where manual),(select lim from limits) from work;
$$;
revoke all on function public.mw1_slot_counts(uuid,uuid) from public,anon,authenticated;
grant execute on function public.mw1_slot_counts(uuid,uuid) to service_role;

create or replace function public.mw1_capacity(p_company uuid,p_user uuid)
returns boolean language sql stable security invoker set search_path=public as $$
select normal_count<normal_limit from mw1_slot_counts(p_company,p_user);
$$;
revoke all on function public.mw1_capacity(uuid,uuid) from public,anon,authenticated;
grant execute on function public.mw1_capacity(uuid,uuid) to service_role;

-- The explicit Take button, not the automatic queue, can use the three reserve slots.
-- Existing authorization is performed by the API; membership and compare-and-swap are repeated here.
create or replace function public.mw1_claim_manual(p_company uuid,p_user uuid,p_name text,p_session uuid,p_channel text,p_expected text,p_owner uuid)
returns text language plpgsql security invoker set search_path=public as $$
declare slots record; reserve boolean; claimed boolean;
begin
 if not exists(select 1 from company_memberships where company_id=p_company and user_id=p_user and active) then return 'forbidden'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_company::text||':'||p_user::text,0));
 select * into slots from mw1_slot_counts(p_company,p_user);
 reserve:=slots.normal_count>=slots.normal_limit;
 if reserve and slots.manual_count>=3 then return 'full'; end if;
 claimed:=mw1_claim_specific(p_company,p_user,p_name,p_session,p_channel,p_expected,p_owner,null,true);
 if not claimed then return 'changed'; end if;
 if p_channel='whatsapp' then
 update conversation_sessions set context=(context-'mw1_manual_claim') || case when reserve then jsonb_build_object('mw1_manual_claim',jsonb_build_object('user',p_user,'at',extract(epoch from taken_at))) else '{}'::jsonb end
 where id=p_session and company_id=p_company and assigned_to_user_id=p_user;
 else
 update social_conversation_sessions set agent_context=(coalesce(agent_context,'{}'::jsonb)-'mw1_manual_claim') || case when reserve then jsonb_build_object('mw1_manual_claim',jsonb_build_object('user',p_user,'at',extract(epoch from taken_at))) else '{}'::jsonb end
 where id=p_session and company_id=p_company and channel=p_channel and assigned_to_user_id=p_user;
 end if;
 return case when reserve then 'reserve' else 'normal' end;
end; $$;
revoke all on function public.mw1_claim_manual(uuid,uuid,text,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.mw1_claim_manual(uuid,uuid,text,uuid,text,text,uuid) to service_role;
