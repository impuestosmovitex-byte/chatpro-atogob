create or replace function public.chatpro_sync_conversation_pending_state()
returns trigger language plpgsql security definer set search_path to 'public'
as $function$
declare
  message_author text;
  message_time timestamptz;
begin
  message_author := coalesce(nullif(trim(new.author_type), ''),
    case when new.sender = 'customer' then 'customer' else 'ai' end);
  message_time := coalesce(new.created_at, now());
  if message_author = 'customer' then
    update public.conversation_sessions
    set pending_count = coalesce(pending_count, 0) + 1,
        pending_since = coalesce(pending_since, message_time)
    where id = new.session_id;
  elsif message_author = 'ai' and new.message_source = 'temporary_auto_reply' then
    -- A holiday notice is not substantive attention to the customer's request.
    null;
  else
    update public.conversation_sessions
    set pending_count = 0, pending_since = null
    where id = new.session_id;
  end if;
  return new;
end;
$function$;
