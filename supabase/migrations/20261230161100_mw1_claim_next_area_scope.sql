-- System-selected next chat follows configured areas; explicit manual claims remain unchanged.
create or replace function public.mw1_claim_next_conversation(p_company uuid,p_user uuid,p_name text,p_mode text,p_expiry boolean)
returns table(session_id uuid,channel text) language plpgsql security invoker set search_path=public as $$
declare candidate record; ctx jsonb; area record; v_admin boolean; v_areas int;
begin
 select r.key in ('owner','admin') into v_admin from company_memberships m join app_roles r on r.id=m.role_id where m.company_id=p_company and m.user_id=p_user and m.active;
 if not found then return; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_company::text||':'||p_user::text,0));
 if not mw1_capacity(p_company,p_user) then return; end if;
 select count(*) into v_areas from advisor_service_areas a join service_areas sa on sa.id=a.area_id and sa.company_id=a.company_id and sa.is_active where a.company_id=p_company and a.user_id=p_user;
 for candidate in select q.*,coalesce(w.context,s.agent_context) context from mw1_inbox_queue_candidates(p_company,p_mode,p_expiry) q
 left join conversation_sessions w on q.channel='whatsapp' and w.id=q.session_id and w.company_id=p_company
 left join social_conversation_sessions s on s.channel=q.channel and s.id=q.session_id and s.company_id=p_company
 where q.attention_status='waiting'
 loop
   ctx:=coalesce(candidate.context,'{}'::jsonb);
   if ctx->>'mw1_requeue_by'=p_user::text and ctx->>'mw1_requeue_at' is not null and (ctx->>'mw1_requeue_at')::timestamptz>now()-interval '5 minutes' then continue; end if;
   if v_areas=0 and v_admin then
     -- Admin explicitly clicked Next; manual administrator access remains.
     if mw1_claim_specific(p_company,p_user,p_name,candidate.session_id,candidate.channel,'waiting',null) then return query select candidate.session_id,candidate.channel::text; return; end if;
     continue;
   end if;
   select sa.id,sa.name,sa.area_type into area from advisor_service_areas a join service_areas sa on sa.id=a.area_id and sa.company_id=a.company_id and sa.is_active
   where a.company_id=p_company and a.user_id=p_user and
     (case when nullif(ctx#>>'{service_area,id}','') is not null then sa.id::text=ctx#>>'{service_area,id}'
      when ctx->>'conversation_category' in ('sales','service') then sa.area_type=ctx->>'conversation_category'
      else v_areas=1 end)
   order by sa.is_default desc,sa.id limit 1;
   if not found then continue; end if;
   ctx:=ctx||jsonb_build_object('service_area',jsonb_build_object('id',area.id,'name',area.name,'areaType',area.area_type),'handoff',coalesce(nullif(ctx->'handoff','null'::jsonb),'{}'::jsonb)||jsonb_build_object('status','assigned','assigned_at',now(),'assigned_to_name',p_name));
   if mw1_claim_specific(p_company,p_user,p_name,candidate.session_id,candidate.channel,'waiting',null,ctx) then return query select candidate.session_id,candidate.channel::text; return; end if;
 end loop;
end $$;
revoke all on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.mw1_claim_next_conversation(uuid,uuid,text,text,boolean) to service_role;