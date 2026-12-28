-- Apply first to a test project. Dedicated claim log; no session or message deletion.
create table if not exists public.mw1_preventive_followup_attempts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  channel text not null check (channel in ('whatsapp','instagram','messenger')),
  session_id uuid not null,
  inbound_id text not null,
  status text not null check (status in ('claimed','sent','uncertain','cancelled')),
  provider_message_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(company_id,channel,session_id,inbound_id)
);
alter table public.mw1_preventive_followup_attempts enable row level security;
revoke all on public.mw1_preventive_followup_attempts from anon, authenticated;
grant select, insert, update on public.mw1_preventive_followup_attempts to service_role;

-- A preventive check-in, like a holiday notice, is not resolution of a request.
create or replace function public.chatpro_sync_conversation_pending_state()
returns trigger language plpgsql security definer set search_path to 'public' as $function$
declare message_author text; message_time timestamptz;
begin
  message_author := coalesce(nullif(trim(new.author_type), ''), case when new.sender = 'customer' then 'customer' else 'ai' end);
  message_time := coalesce(new.created_at, now());
  if message_author = 'customer' then
    update public.conversation_sessions set pending_count = coalesce(pending_count, 0) + 1,
      pending_since = coalesce(pending_since, message_time) where id = new.session_id;
  elsif message_author = 'ai' and new.message_source in ('temporary_auto_reply','preventive_followup') then
    null;
  else
    update public.conversation_sessions set pending_count = 0, pending_since = null where id = new.session_id;
  end if;
  return new;
end;
$function$;
