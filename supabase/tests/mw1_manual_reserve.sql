begin;

do $test$
declare c uuid:=gen_random_uuid(); u uuid; r uuid; ids uuid[]:=array[]::uuid[]; x uuid; i int; slots record; result text; n int;
begin
 select user_id,role_id into u,r from company_memberships where active limit 1;
 if u is null then raise exception 'No fixture membership'; end if;
 insert into companies(id,slug,name) values(c,'mw1-reserve-test-'||c,'MW1 rollback test');
 insert into company_memberships(company_id,user_id,role_id) values(c,u,r);
 for i in 1..12 loop
  x:=gen_random_uuid(); ids:=array_append(ids,x);
  insert into conversation_sessions(id,company_id,customer_phone,attention_status,context,pending_since) values(x,c,'900000000'||lpad(i::text,2,'0'),'waiting','{}',now()-make_interval(mins=>30-i));
 end loop;
 for i in 1..5 loop
  if not mw1_claim_specific(c,u,'Test',ids[i],'whatsapp','waiting',null) then raise exception 'normal claim % failed',i; end if;
 end loop;
 if mw1_capacity(c,u) or mw1_claim_specific(c,u,'Test',ids[6],'whatsapp','waiting',null) then raise exception 'auto exceeded 5'; end if;
 -- Old assigned backlog must not prevent the new manual reserve.
 update conversation_sessions set attention_status='human',assigned_to_user_id=u,taken_at=now() where id=ids[12];
 for i in 6..8 loop
  result:=mw1_claim_manual(c,u,'Test',ids[i],'whatsapp','waiting',null);
  if result<>'reserve' then raise exception 'reserve claim % was %',i,result; end if;
 end loop;
 select * into slots from mw1_slot_counts(c,u);
 if slots.normal_count<>6 or slots.manual_count<>3 then raise exception 'unexpected counts %',slots; end if;
 select count(*) into n from mw1_workload(c,u,5,5) where work_state='active';
 if n<>8 then raise exception 'expected 8 active, got %',n; end if;
 if mw1_claim_manual(c,u,'Test',ids[9],'whatsapp','waiting',null)<>'full' then raise exception 'ninth claim not blocked'; end if;
 update conversation_sessions set attention_status='closed' where id=ids[6];
 if mw1_claim_manual(c,u,'Test',ids[9],'whatsapp','waiting',null)<>'reserve' then raise exception 'reserve not released'; end if;
 if mw1_claim_manual(c,u,'Test',ids[10],'whatsapp','human',null)<>'full' then raise exception 'limit changed'; end if;
 update conversation_sessions set attention_status='closed' where id=ids[7];
 if mw1_claim_manual(c,u,'Test',ids[10],'whatsapp','human',null)<>'changed' then raise exception 'compare-and-swap failed'; end if;
 if mw1_claim_manual(c,gen_random_uuid(),'Test',ids[10],'whatsapp','waiting',null)<>'forbidden' then raise exception 'membership failed'; end if;
 select count(*) into n from mw1_workload(c,u,5,5) where work_state='active';
 if n<>7 then raise exception 'close release expected 7 got %',n; end if;
 if has_function_privilege('authenticated','public.mw1_claim_manual(uuid,uuid,text,uuid,text,text,uuid)','EXECUTE') then raise exception 'unexpected execute grant'; end if;
end $test$;

rollback;
