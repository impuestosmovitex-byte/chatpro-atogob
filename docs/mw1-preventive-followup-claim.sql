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
