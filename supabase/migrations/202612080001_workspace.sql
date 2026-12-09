create table public.samantha_workspace (
  id smallint primary key check (id = 1),
  version integer not null default 0,
  state jsonb not null check (jsonb_typeof(state) = 'object')
);

alter table public.samantha_workspace enable row level security;
revoke all on public.samantha_workspace from anon, authenticated;
grant select, insert, update on public.samantha_workspace to service_role;

insert into public.samantha_workspace (id, state) values (
  1, '{"documents":[],"patients":[],"doctors":[]}'::jsonb
);

