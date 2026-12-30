
-- Workload is derived from actual inbound and advisor messages, never read receipts.
create or replace function public.mw1_workload(p_company uuid,p_user uuid,p_limit int default 5,p_idle int default 5)
returns table(session_id uuid,channel text,work_state text,last_customer_at timestamptz,wait_since timestamptz,attention_tag text,reply_at timestamptz)
language sql stable security invoker set search_path=public as $$
with base as (
 select s.id,'whatsapp'::text ch,s.taken_at,s.pending_since,s.last_message_at,s.context ctx,
  (select max(m.created_at) from conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') inbound,
  a.created_at outbound,a.message like 'Plantilla enviada:%' or coalesce(a.message_source,'')='automation' template,
  coalesce(a.provider_error,'')<>'' or coalesce(a.status,'') in ('failed','undelivered','error') failed
 from conversation_sessions s left join lateral (select m.created_at,m.message,m.message_source,m.provider_error,m.status from conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='assistant' and m.author_type='advisor' order by m.created_at desc,m.id desc limit 1) a on true
 where s.company_id=p_company and s.assigned_to_user_id=p_user and s.attention_status='human' and s.customer_phone<>'000000000000000' and coalesce(s.context->>'internal_test','false')<>'true'
 union all
 select s.id,s.channel,s.taken_at,s.pending_since,s.last_message_at,s.agent_context,
  (select max(m.created_at) from social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer'),
  a.created_at,false,coalesce(a.provider_error,'')<>'' or coalesce(a.delivery_status,'') in ('failed','undelivered','error')
 from social_conversation_sessions s left join lateral (select m.created_at,m.provider_error,m.delivery_status from social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='assistant' and m.author_type='advisor' order by m.created_at desc,m.id desc limit 1) a on true
 where s.company_id=p_company and s.assigned_to_user_id=p_user and s.attention_status='human' and coalesce(s.agent_context->>'internal_test','false')<>'true'
), classified as (
 select *, case when failed then true when outbound is null or inbound>outbound then true when template then false
 when taken_at>outbound+interval '1 second' then true
 else outbound>now()-make_interval(mins=>greatest(1,least(60,p_idle))) end needs,
 (ch='whatsapp' and inbound>now()-interval '24 hours' and inbound<=now()-interval '21 hours') urgent
 from base
), ranked as (
 select *,row_number() over(order by needs desc,urgent desc nulls last, case when inbound>outbound then 0 when outbound is null then 1 else 2 end,coalesce(pending_since,inbound,taken_at,last_message_at),id) pos
 from classified
)
select id,ch,case when not needs then 'waiting_customer' when pos<=greatest(1,least(30,p_limit)) then 'active' else 'pending' end,inbound,coalesce(pending_since,inbound,taken_at,last_message_at),ctx->>'mw1_attention_tag',case when outbound is null or inbound>outbound then inbound end from ranked;
$$;
revoke all on function public.mw1_workload(uuid,uuid,int,int) from public,anon,authenticated;
grant execute on function public.mw1_workload(uuid,uuid,int,int) to service_role;

create or replace function public.mw1_capacity(p_company uuid,p_user uuid)
returns boolean language sql stable security invoker set search_path=public as $$
with cfg as (select coalesce((select settings->'inbox_queue' from company_settings where company_id=p_company),'{}'::jsonb) s),
limits as (select case when s->>'activeLimit' ~ '^[0-9]{1,2}$' then greatest(1,least(30,(s->>'activeLimit')::int)) else 5 end lim,case when s->>'idleMinutes' ~ '^[0-9]{1,2}$' then greatest(1,least(60,(s->>'idleMinutes')::int)) else 5 end idle from cfg)
select (select count(*) from mw1_workload(p_company,p_user,l.lim,l.idle) where work_state in ('active','pending'))<l.lim from limits l;
$$;
revoke all on function public.mw1_capacity(uuid,uuid) from public,anon,authenticated;
grant execute on function public.mw1_capacity(uuid,uuid) to service_role;

-- Serialize capacity checks for all new automatic/manual queue claims.
create or replace function public.mw1_claim_specific(p_company uuid,p_user uuid,p_name text,p_session uuid,p_channel text,p_expected text,p_owner uuid,p_context jsonb default null,p_override boolean default false)
returns boolean language plpgsql security invoker set search_path=public as $$
declare affected int;
begin
 if not exists(select 1 from company_memberships where company_id=p_company and user_id=p_user and active) then return false; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_company::text||':'||p_user::text,0));
 if not p_override and not mw1_capacity(p_company,p_user) then return false; end if;
 if p_channel='whatsapp' then
 update conversation_sessions set attention_status='human',assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),closed_at=null,updated_at=now(),context=coalesce(p_context,context)
 where id=p_session and company_id=p_company and attention_status=p_expected and assigned_to_user_id is not distinct from p_owner;
 elsif p_channel in ('instagram','messenger') then
 update social_conversation_sessions set attention_status='human',assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),closed_at=null,updated_at=now(),agent_context=coalesce(p_context,agent_context)
 where id=p_session and company_id=p_company and channel=p_channel and attention_status=p_expected and assigned_to_user_id is not distinct from p_owner;
 else return false; end if;
 get diagnostics affected=row_count; return affected=1;
end; $$;
revoke all on function public.mw1_claim_specific(uuid,uuid,text,uuid,text,text,uuid,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.mw1_claim_specific(uuid,uuid,text,uuid,text,text,uuid,jsonb,boolean) to service_role;

create or replace function public.mw1_claim_next_conversation(p_company uuid,p_user uuid,p_name text,p_mode text,p_expiry boolean)
returns table(session_id uuid,channel text) language plpgsql security invoker set search_path=public as $$
declare candidate record;
begin
 if not exists(select 1 from company_memberships where company_id=p_company and user_id=p_user and active) then return; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_company::text||':'||p_user::text,0));
 if not mw1_capacity(p_company,p_user) then return; end if;
 for candidate in select q.* from mw1_inbox_queue_candidates(p_company,p_mode,p_expiry) q where q.attention_status='waiting' loop
 if mw1_claim_specific(p_company,p_user,p_name,candidate.session_id,candidate.channel,'waiting',null) then
 return query select candidate.session_id,candidate.channel::text; return; end if;
 end loop;
end; $$;
revoke all on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) to service_role;

create or replace function public.mw1_save_attention_tag(p_company uuid,p_user uuid,p_session uuid,p_channel text,p_tag text,p_supervisor boolean default false)
returns boolean language plpgsql security invoker set search_path=public as $$
declare affected int;
begin
 if length(trim(p_tag)) not between 1 and 80 or not exists(select 1 from company_memberships where company_id=p_company and user_id=p_user and active) then return false; end if;
 if p_channel='whatsapp' then
 update conversation_sessions set context=coalesce(context,'{}'::jsonb)||jsonb_build_object('mw1_attention_tag',trim(p_tag),'mw1_attention_tag_at',now(),'mw1_attention_tag_by',p_user)
 where id=p_session and company_id=p_company and attention_status='human' and (assigned_to_user_id=p_user or p_supervisor);
 elsif p_channel in ('instagram','messenger') then
 update social_conversation_sessions set agent_context=coalesce(agent_context,'{}'::jsonb)||jsonb_build_object('mw1_attention_tag',trim(p_tag),'mw1_attention_tag_at',now(),'mw1_attention_tag_by',p_user)
 where id=p_session and company_id=p_company and channel=p_channel and attention_status='human' and (assigned_to_user_id=p_user or p_supervisor);
 else return false; end if;
 get diagnostics affected=row_count; return affected=1;
end; $$;
revoke all on function public.mw1_save_attention_tag(uuid,uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.mw1_save_attention_tag(uuid,uuid,uuid,text,text,boolean) to service_role;
