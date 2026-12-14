-- Waitlist for the static (GitHub Pages) landing page.
-- Visitors, using the public publishable key, can add an email and the name of the form they used.
-- They can't read, change or delete anything: you read sign-ups in the Supabase dashboard.

create table if not exists public.kruux_waitlist (
  id bigint generated always as identity primary key,
  email text not null,
  source text not null,
  created_at timestamptz not null default now(),
  constraint kruux_waitlist_email_format check (
    char_length(email) <= 254
    and email = lower(btrim(email))
    and email ~ '^[^[:space:]@<>"]{1,64}@[^[:space:]@<>"]+\.[a-z]{2,}$'
  )
);

-- One row per address. A repeat sign-up gets a 409, which the page shows as success.
create unique index if not exists kruux_waitlist_email_key on public.kruux_waitlist (email);

alter table public.kruux_waitlist enable row level security;

-- Only the two columns a visitor fills in; id and created_at are always set by the database.
revoke all on public.kruux_waitlist from anon, authenticated;
grant insert (email, source) on public.kruux_waitlist to anon, authenticated;

drop policy if exists "Visitors can join the waitlist" on public.kruux_waitlist;
create policy "Visitors can join the waitlist"
  on public.kruux_waitlist for insert
  to anon, authenticated
  with check (source in ('hero', 'footer'));
