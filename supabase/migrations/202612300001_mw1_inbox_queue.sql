-- Read-only priority for the active human queue. All parameters are supplied by the authenticated API.
create or replace function public.mw1_inbox_queue_candidates(p_company uuid, p_mode text default 'mixed', p_expiry boolean default true)
returns table(session_id uuid, channel text, attention_status text, wait_since timestamptz, last_customer_at timestamptz, urgent boolean, assigned_user uuid)
language sql stable security invoker set search_path=public as $$
with wa as (
 select s.id, 'whatsapp'::text as channel, s.attention_status, s.assigned_to_user_id,
   s.pending_since,s.last_message_at,
   case when s.context#>>'{handoff,created_at}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' then (s.context#>>'{handoff,created_at}')::timestamptz end as handoff_at,
   (select max(m.created_at) from public.conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') as inbound
 from public.conversation_sessions s where s.company_id=p_company and s.customer_phone<>'000000000000000' and coalesce(s.context->>'internal_test','false')<>'true'
 and not (s.attention_status='waiting' and (s.context->'handoff' is null or s.context->'handoff'='null'::jsonb) and exists(
   select 1 from public.conversations m where m.company_id=p_company and m.session_id=s.id and m.id=(select z.id from public.conversations z where z.company_id=p_company and z.session_id=s.id order by z.created_at desc,z.id desc limit 1)
   and m.author_type in ('ai','assistant','advisor') and m.status in ('delivered','read') and coalesce(m.provider_error,'')='' and coalesce(m.message_source,'message')='message'
 ))
 and ((s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null) or (s.attention_status='human' and s.pending_count>0))
), social as (
 select s.id,s.channel,s.attention_status,s.assigned_to_user_id,s.pending_since,s.last_message_at,
   case when s.agent_context#>>'{handoff,created_at}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' then (s.agent_context#>>'{handoff,created_at}')::timestamptz end as handoff_at,
   (select max(m.created_at) from public.social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') as inbound
 from public.social_conversation_sessions s where s.company_id=p_company and coalesce(s.agent_context->>'internal_test','false')<>'true'
 and not (s.attention_status='waiting' and (s.agent_context->'handoff' is null or s.agent_context->'handoff'='null'::jsonb) and exists(
   select 1 from public.social_conversations m where m.company_id=p_company and m.session_id=s.id and m.id=(select z.id from public.social_conversations z where z.company_id=p_company and z.session_id=s.id order by z.created_at desc,z.id desc limit 1)
   and m.author_type in ('ai','assistant','advisor') and m.delivery_status in ('delivered','read') and coalesce(m.provider_error,'')=''
 ))
 and ((s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null) or (s.attention_status='human' and s.pending_count>0))
), candidates as (
 select w.id,w.channel,w.attention_status,w.assigned_to_user_id,w.inbound,w.last_message_at,
   coalesce(least(w.pending_since, case when w.attention_status='waiting' then w.handoff_at end,
     case when w.attention_status='waiting' and (w.pending_since is null or w.handoff_at is null or w.pending_since>=w.handoff_at) then (
       select min(m.created_at) from public.conversations m where m.company_id=p_company and m.session_id=w.id and m.sender='customer'
       and m.created_at>coalesce((select max(a.created_at) from public.conversations a where a.company_id=p_company and a.session_id=w.id and a.sender='assistant' and coalesce(a.message_source,'') not in ('temporary_auto_reply','preventive_followup') and a.created_at<coalesce(w.handoff_at,w.inbound)), '-infinity'::timestamptz)
     ) end),w.inbound,w.last_message_at) as wait_since
 from wa w
 union all
 select w.id,w.channel,w.attention_status,w.assigned_to_user_id,w.inbound,w.last_message_at,
   coalesce(least(w.pending_since, case when w.attention_status='waiting' then w.handoff_at end,
     case when w.attention_status='waiting' and (w.pending_since is null or w.handoff_at is null or w.pending_since>=w.handoff_at) then (
       select min(m.created_at) from public.social_conversations m where m.company_id=p_company and m.session_id=w.id and m.sender='customer'
       and m.created_at>coalesce((select max(a.created_at) from public.social_conversations a where a.company_id=p_company and a.session_id=w.id and a.sender='assistant' and a.created_at<coalesce(w.handoff_at,w.inbound)), '-infinity'::timestamptz)
     ) end),w.inbound,w.last_message_at) as wait_since
 from social w
), ranked as (
 select c.*, coalesce(p_expiry and c.channel='whatsapp' and c.inbound>now()-interval '24 hours' and c.inbound<=now()-interval '21 hours',false) as urgent
 from candidates c
)
select id,channel,attention_status,wait_since,inbound,urgent,assigned_to_user_id from ranked
order by urgent desc, case when p_mode='recent' then last_message_at end desc nulls last, wait_since asc nulls last,id;
$$;
revoke all on function public.mw1_inbox_queue_candidates(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.mw1_inbox_queue_candidates(uuid,text,boolean) to service_role;

-- Atomic compare-and-set, including an active tenant membership check. No other state is rewritten.
create or replace function public.mw1_claim_next_conversation(p_company uuid,p_user uuid,p_name text,p_mode text,p_expiry boolean)
returns table(session_id uuid,channel text)
language plpgsql security invoker set search_path=public as $$
declare candidate record; claimed uuid;
begin
 if not exists(select 1 from public.company_memberships where company_id=p_company and user_id=p_user and active) then return; end if;
 for candidate in select q.* from public.mw1_inbox_queue_candidates(p_company,p_mode,p_expiry) q where q.attention_status='waiting' loop
   claimed := null;
   if candidate.channel='whatsapp' then
     update public.conversation_sessions s set attention_status='human',assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),closed_at=null,updated_at=now()
     where s.id=candidate.session_id and s.company_id=p_company and s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null
     returning s.id into claimed;
   else
     update public.social_conversation_sessions s set attention_status='human',assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),closed_at=null,updated_at=now()
     where s.id=candidate.session_id and s.company_id=p_company and s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null
     returning s.id into claimed;
   end if;
   if claimed is not null then return query select claimed,candidate.channel::text; return; end if;
 end loop;
end;
$$;
revoke all on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) to service_role;
