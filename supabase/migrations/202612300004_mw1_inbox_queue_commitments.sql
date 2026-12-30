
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
 select *, case when failed then true when outbound is null or inbound>outbound then true when template then false
 when outbound_text !~ '[?¿]' and outbound_text ~* '(voy a (revisar|verificar|consultar|validar|confirmar|averiguar)|te (confirmo|aviso|informo|respondo) (en|cuando|tan pronto|más tarde|mas tarde)|perm[ií]teme (revisar|consultar|verificar|validar|confirmar)|dame (un momento|unos minutos)|estoy (revisando|consultando|verificando|validando)|I will (check|verify|look into)|let me (check|verify))' then true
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

