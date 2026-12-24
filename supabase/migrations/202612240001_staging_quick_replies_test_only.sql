-- Staging only. Never apply to ATOGOB/MAOGO production.
-- Quick-reply schema required for testing the MW1 Prueba Contratacion tenant.
create table if not exists public.quick_replies (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  shortcut text not null check (shortcut ~ '^[a-z0-9_-]{1,40}$'),
  title text not null,
  body text not null,
  category text not null default 'General',
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists quick_replies_company_shortcut_unique
  on public.quick_replies (company_id,lower(shortcut));
create index if not exists quick_replies_company_active_order_idx
  on public.quick_replies (company_id,is_active,sort_order,title);
alter table public.quick_replies enable row level security;
revoke all on public.quick_replies from public,anon,authenticated;
grant select,insert,update,delete on public.quick_replies to service_role;
-- No data inserts or third-party messaging. API staging restricts mutations
-- to the fictitious company slug mw1-prueba-contratacion.
