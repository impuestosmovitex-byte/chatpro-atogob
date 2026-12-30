-- Read-only priority for the active human queue. All parameters are supplied by the authenticated API.
create or replace function public.mw1_inbox_queue_candidates(p_company uuid, p_mode text default 'mixed', p_expiry boolean default true)
returns table(session_id uuid, channel text, attention_status text, wait_since timestamptz, last_customer_at timestamptz, urgent boolean, assigned_user uuid)
language sql stable security invoker set search_path=public as $$
with wa as (
 select s.id, 'whatsapp'::text as channel, s.attention_status, s.assigned_to_user_id,
   s.pending_since,s.last_message_at,s.context as ctx,
   case when s.context#>>'{handoff,created_at}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' then (s.context#>>'{handoff,created_at}')::timestamptz end as handoff_at,
   (select max(m.created_at) from public.conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') as inbound
 from public.conversation_sessions s where s.company_id=p_company and s.customer_phone<>'000000000000000' and coalesce(s.context->>'internal_test','false')<>'true'
 and not (s.attention_status='waiting' and (s.context->'handoff' is null or s.context->'handoff'='null'::jsonb) and exists(
   select 1 from public.conversations m where m.company_id=p_company and m.session_id=s.id and m.id=(select z.id from public.conversations z where z.company_id=p_company and z.session_id=s.id order by z.created_at desc,z.id desc limit 1)
   and m.author_type in ('ai','assistant','advisor') and m.status in ('delivered','read') and coalesce(m.provider_error,'')='' and coalesce(m.message_source,'message')='message'
 ))
 and ((s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null) or (s.attention_status='human' and s.pending_count>0))
), social as (
 select s.id,s.channel,s.attention_status,s.assigned_to_user_id,s.pending_since,s.last_message_at,s.agent_context as ctx,
   case when s.agent_context#>>'{handoff,created_at}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' then (s.agent_context#>>'{handoff,created_at}')::timestamptz end as handoff_at,
   (select max(m.created_at) from public.social_conversations m where m.company_id=p_company and m.session_id=s.id and m.sender='customer') as inbound
 from public.social_conversation_sessions s where s.company_id=p_company and coalesce(s.agent_context->>'internal_test','false')<>'true'
 and not (s.attention_status='waiting' and (s.agent_context->'handoff' is null or s.agent_context->'handoff'='null'::jsonb) and exists(
   select 1 from public.social_conversations m where m.company_id=p_company and m.session_id=s.id and m.id=(select z.id from public.social_conversations z where z.company_id=p_company and z.session_id=s.id order by z.created_at desc,z.id desc limit 1)
   and m.author_type in ('ai','assistant','advisor') and m.delivery_status in ('delivered','read') and coalesce(m.provider_error,'')=''
 ))
 and ((s.attention_status='waiting' and s.assigned_to_user_id is null and nullif(trim(s.assigned_to_name),'') is null) or (s.attention_status='human' and s.pending_count>0))
), candidates as (
 select w.id,w.channel,w.attention_status,w.assigned_to_user_id,w.inbound,w.last_message_at,w.ctx,
   coalesce(least(w.pending_since, case when w.attention_status='waiting' then w.handoff_at end,
     case when w.attention_status='waiting' and (w.pending_since is null or w.handoff_at is null or w.pending_since>=w.handoff_at) then (
       select min(m.created_at) from public.conversations m where m.company_id=p_company and m.session_id=w.id and m.sender='customer'
       and m.created_at>coalesce((select max(a.created_at) from public.conversations a where a.company_id=p_company and a.session_id=w.id and a.sender='assistant' and coalesce(a.message_source,'') not in ('temporary_auto_reply','preventive_followup') and a.created_at<coalesce(w.handoff_at,w.inbound)), '-infinity'::timestamptz)
     ) end),w.inbound,w.last_message_at) as wait_since
 from wa w
 union all
 select w.id,w.channel,w.attention_status,w.assigned_to_user_id,w.inbound,w.last_message_at,w.ctx,
   coalesce(least(w.pending_since, case when w.attention_status='waiting' then w.handoff_at end,
     case when w.attention_status='waiting' and (w.pending_since is null or w.handoff_at is null or w.pending_since>=w.handoff_at) then (
       select min(m.created_at) from public.social_conversations m where m.company_id=p_company and m.session_id=w.id and m.sender='customer'
       and m.created_at>coalesce((select max(a.created_at) from public.social_conversations a where a.company_id=p_company and a.session_id=w.id and a.sender='assistant' and a.created_at<coalesce(w.handoff_at,w.inbound)), '-infinity'::timestamptz)
     ) end),w.inbound,w.last_message_at) as wait_since
 from social w
), ranked as (
 select c.*, coalesce(p_expiry and c.channel='whatsapp' and c.inbound>now()-interval '24 hours' and c.inbound<=now()-interval '21 hours',false) as urgent
 from candidates c where c.inbound is not null or c.ctx->'handoff' is not null and c.ctx->'handoff'<>'null'::jsonb
)
select id,channel,attention_status,wait_since,inbound,urgent,assigned_to_user_id from ranked
order by urgent desc,
case when p_mode='mixed' and not urgent then case
 when wait_since <= now()-interval '3 hours' then 0
 when coalesce(nullif(ctx->>'conversation_category',''),ctx#>>'{service_area,areaType}',case when lower(ctx#>>'{service_area,name}') in ('ventas','comercial','sales','compras') then 'sales' end)='sales' then 1
 else 2 end end, case when p_mode='recent' then last_message_at end desc nulls last, wait_since asc nulls last,id;
$$;
revoke all on function public.mw1_inbox_queue_candidates(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.mw1_inbox_queue_candidates(uuid,text,boolean) to service_role;

