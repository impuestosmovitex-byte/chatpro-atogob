-- MW1: disposition of human closures and capacity-safe redistribution.
create or replace function public.mw1_finish_advisor_chat(p_company uuid,p_user uuid,p_name text,p_session uuid,p_channel text,p_owner uuid,p_taken timestamptz,p_last timestamptz,p_result text,p_tag text)
returns boolean language plpgsql security invoker set search_path=public as $$
declare v_state text; v_patch jsonb; v_phone text; v_tag text;
begin
 if p_result not in ('resolved','no_response','not_interested','not_resolved') or p_result is null then return false; end if;
 if not exists(select 1 from company_memberships where company_id=p_company and user_id=p_user and active) then return false; end if;
 if nullif(trim(p_tag),'') is not null then
   if not exists(select 1 from contact_tag_definitions where company_id=p_company and name=trim(p_tag) and is_active) then return false; end if;
 elsif exists(select 1 from contact_tag_definitions where company_id=p_company and is_active) then return false;
 end if;
 v_state:=case when p_result='not_resolved' then 'waiting' else 'closed' end;
 v_tag:=coalesce(nullif(trim(p_tag),''),case p_result when 'resolved' then 'Solucionado' when 'not_resolved' then 'No solucionado' when 'no_response' then 'Cliente no respondió' else 'No interesado' end);
 v_patch:=jsonb_build_object('mw1_close_result',p_result,'mw1_close_tag',v_tag,'mw1_close_at',now(),'mw1_close_by',p_user);
 if v_state='waiting' then v_patch:=v_patch||jsonb_build_object('mw1_requeue_by',p_user,'mw1_requeue_at',now()); end if;
 if p_channel='whatsapp' then
  update conversation_sessions s set attention_status=v_state,assigned_to_user_id=null,assigned_to_name=null,taken_at=null,
    closed_at=case when v_state='closed' then now() end,updated_at=now(),
    pending_count=case when v_state='closed' then 0 else s.pending_count end,pending_since=case when v_state='closed' then null else s.pending_since end,
    context=(s.context-'mw1_manual_claim')||v_patch||case when v_state='waiting' then jsonb_build_object('handoff',coalesce(nullif(s.context->'handoff','null'::jsonb),'{}'::jsonb)||jsonb_build_object('status','waiting_no_advisor','reason','Caso no resuelto por asesor','created_at',now())) else '{}'::jsonb end
  where s.company_id=p_company and s.id=p_session and s.attention_status='human' and s.assigned_to_user_id is not distinct from p_owner and s.taken_at is not distinct from p_taken and s.last_message_at=p_last
  returning customer_phone into v_phone;
 elsif p_channel in ('instagram','messenger') then
  update social_conversation_sessions s set attention_status=v_state,assigned_to_user_id=null,assigned_to_name=null,taken_at=null,
    closed_at=case when v_state='closed' then now() end,updated_at=now(),
    pending_count=case when v_state='closed' then 0 else s.pending_count end,pending_since=case when v_state='closed' then null else s.pending_since end,
    agent_context=(s.agent_context-'mw1_manual_claim')||v_patch||case when v_state='waiting' then jsonb_build_object('handoff',coalesce(nullif(s.agent_context->'handoff','null'::jsonb),'{}'::jsonb)||jsonb_build_object('status','waiting_no_advisor','reason','Caso no resuelto por asesor','created_at',now())) else '{}'::jsonb end
  where s.company_id=p_company and s.id=p_session and s.channel=p_channel and s.attention_status='human' and s.assigned_to_user_id is not distinct from p_owner and s.taken_at is not distinct from p_taken and s.last_message_at=p_last
  returning external_customer_id into v_phone;
 else return false;
 end if;
 if not found then return false; end if;
 insert into conversation_events(company_id,session_id,customer_phone,channel,event_type,event_source,advisor_user_id,advisor_name,metadata)
 values(p_company,p_session,v_phone,p_channel,case when v_state='closed' then 'conversation_closed' else 'human_handoff_requested' end,'advisor',p_user,p_name,jsonb_build_object('result',p_result,'closure_tag',v_tag,'status',v_state));
 return true;
end $$;
revoke all on function public.mw1_finish_advisor_chat(uuid,uuid,text,uuid,text,uuid,timestamptz,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.mw1_finish_advisor_chat(uuid,uuid,text,uuid,text,uuid,timestamptz,timestamptz,text,text) to service_role;

-- Only never-attended assignments of a disconnected advisor, same active area.
create or replace function public.mw1_rebalance_unanswered(p_company uuid,p_user uuid,p_name text,p_cutoff timestamptz,p_mode text,p_expiry boolean)
returns table(session_id uuid,channel text) language plpgsql security invoker set search_path=public as $$
declare candidate record; v_phone text; affected int;
begin
 perform pg_advisory_xact_lock(hashtextextended(p_company::text||':'||p_user::text,0));
 if not exists(select 1 from company_memberships m join app_roles r on r.id=m.role_id where m.company_id=p_company and m.user_id=p_user and m.active and (r.key in ('owner','admin') or exists(select 1 from app_role_permissions rp join app_permissions ap on ap.id=rp.permission_id where rp.role_id=m.role_id and ap.key='inbox.reply'))) then return; end if;
 if not exists(select 1 from advisor_availability a where a.company_id=p_company and a.user_id=p_user and a.status='available' and a.last_seen_at>=p_cutoff) or not mw1_capacity(p_company,p_user) then return; end if;
 for candidate in
   select q.*,coalesce(w.context,s.agent_context) ctx,coalesce(w.taken_at,s.taken_at) taken
   from mw1_inbox_queue_candidates(p_company,p_mode,p_expiry) q
   left join conversation_sessions w on q.channel='whatsapp' and w.company_id=p_company and w.id=q.session_id
   left join social_conversation_sessions s on q.channel=s.channel and s.company_id=p_company and s.id=q.session_id
   where q.attention_status='human' and q.assigned_user is not null and q.assigned_user<>p_user
   and coalesce(w.taken_at,s.taken_at)<now()-interval '5 minutes'
   and not exists(select 1 from advisor_availability av where av.company_id=p_company and av.user_id=q.assigned_user and av.status<>'offline' and av.last_seen_at>=p_cutoff)
   and exists(select 1 from advisor_service_areas a join service_areas sa on sa.company_id=a.company_id and sa.id=a.area_id and sa.is_active
     where a.company_id=p_company and a.user_id=p_user and sa.id::text=coalesce(w.context,s.agent_context)#>>'{service_area,id}')
   and coalesce(w.context,s.agent_context)->'mw1_manual_claim' is null
 loop
   v_phone:=null;
   if candidate.channel='whatsapp' then
     update conversation_sessions w set assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),updated_at=now(),
       context=w.context||jsonb_build_object('handoff',coalesce(nullif(w.context->'handoff','null'::jsonb),'{}'::jsonb)||jsonb_build_object('status','assigned','assigned_at',now(),'assigned_to_name',p_name),'mw1_rebalanced_from',candidate.assigned_user,'mw1_rebalanced_at',now())
     where w.company_id=p_company and w.id=candidate.session_id and w.attention_status='human' and w.assigned_to_user_id=candidate.assigned_user and w.taken_at=candidate.taken and w.pending_count>0
     and not exists(select 1 from conversations m where m.company_id=p_company and m.session_id=w.id and m.author_type='advisor' and m.created_at>=w.taken_at)
     and not exists(select 1 from advisor_availability av where av.company_id=p_company and av.user_id=w.assigned_to_user_id and av.status<>'offline' and av.last_seen_at>=p_cutoff)
     returning w.customer_phone into v_phone;
   else
     update social_conversation_sessions s set assigned_to_user_id=p_user,assigned_to_name=p_name,taken_at=now(),updated_at=now(),
       agent_context=s.agent_context||jsonb_build_object('handoff',coalesce(nullif(s.agent_context->'handoff','null'::jsonb),'{}'::jsonb)||jsonb_build_object('status','assigned','assigned_at',now(),'assigned_to_name',p_name),'mw1_rebalanced_from',candidate.assigned_user,'mw1_rebalanced_at',now())
     where s.company_id=p_company and s.id=candidate.session_id and s.channel=candidate.channel and s.attention_status='human' and s.assigned_to_user_id=candidate.assigned_user and s.taken_at=candidate.taken and s.pending_count>0
     and not exists(select 1 from social_conversations m where m.company_id=p_company and m.session_id=s.id and m.author_type='advisor' and m.created_at>=s.taken_at)
     and not exists(select 1 from advisor_availability av where av.company_id=p_company and av.user_id=s.assigned_to_user_id and av.status<>'offline' and av.last_seen_at>=p_cutoff)
     returning s.external_customer_id into v_phone;
   end if;
   get diagnostics affected=row_count;
   if affected=1 then
     insert into conversation_events(company_id,session_id,customer_phone,channel,event_type,event_source,advisor_user_id,advisor_name,metadata)
     values(p_company,candidate.session_id,v_phone,candidate.channel,'human_handoff_assigned','system',p_user,p_name,jsonb_build_object('assignment_source','idle_advisor_rebalance','previous_advisor',candidate.assigned_user));
     return query select candidate.session_id,candidate.channel::text; return;
   end if;
 end loop;
end $$;
revoke all on function public.mw1_rebalance_unanswered(uuid,uuid,text,timestamptz,text,boolean) from public,anon,authenticated;
grant execute on function public.mw1_rebalance_unanswered(uuid,uuid,text,timestamptz,text,boolean) to service_role;
