create table if not exists public.user_states (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_states enable row level security;

revoke all on table public.user_states from anon;
grant select, insert, update, delete on table public.user_states to authenticated;

drop policy if exists "Users can read their own Kairo state" on public.user_states;
create policy "Users can read their own Kairo state"
on public.user_states for select
to authenticated
using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own Kairo state" on public.user_states;
create policy "Users can create their own Kairo state"
on public.user_states for insert
to authenticated
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own Kairo state" on public.user_states;
create policy "Users can update their own Kairo state"
on public.user_states for update
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own Kairo state" on public.user_states;
create policy "Users can delete their own Kairo state"
on public.user_states for delete
to authenticated
using ((select auth.uid()) = user_id);

-- Authenticated users may permanently delete only the exact Kairo account that
-- initiated the request. The explicit id also makes a tab/session switch fail
-- closed instead of deleting whichever account became current later.
drop function if exists public.delete_user();
create or replace function public.delete_user(expected_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  deleted_rows integer;
begin
  if caller_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  if expected_user_id is null or caller_id <> expected_user_id then
    raise exception 'Authenticated account changed before deletion' using errcode = '42501';
  end if;

  delete from auth.users
  where id = expected_user_id;

  get diagnostics deleted_rows = row_count;
  if deleted_rows <> 1 then
    raise exception 'Account not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.delete_user(uuid) from public, anon;
grant execute on function public.delete_user(uuid) to authenticated;
