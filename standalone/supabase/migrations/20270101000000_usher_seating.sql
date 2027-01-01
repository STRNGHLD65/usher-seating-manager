-- Usher Seating Manager: tables, access rules, live updates and seat conflict protection.
-- Run once, on an empty project. Needs "Confirm email" switched ON: membership is given by confirmed email address.

create schema private;                       -- not reachable through the web API
revoke all on schema private from public;
grant usage on schema private to authenticated;
create sequence private.row_version;         -- every save gets a higher number, so a late message never overwrites a newer row

/* ---------- who belongs to which church ---------- */
create table public.churches (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

-- the list of email addresses allowed in. user_id is filled in when that person first signs in
create table public.team_emails (
  church_id uuid not null references public.churches on delete cascade,
  id text not null check (id = lower(btrim(id)) and id ~ '^[^@/[:space:]]+@[^@/[:space:]]+$' and length(id) <= 254),
  role text not null check (role in ('leader', 'usher', 'viewer')),
  user_id uuid references auth.users on delete set null,
  version bigint not null default 0,
  primary key (church_id, id)
);

create table public.users (
  church_id uuid not null references public.churches on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  role text not null check (role in ('leader', 'usher', 'viewer')),
  name text not null default '' check (length(name) <= 60),
  primary key (church_id, user_id)
);
create index on public.users (user_id);

-- the churches where the signed-in person has at least this role. Every rule below uses it
create function private.churches_for(least_role text) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select church_id from public.users
  where user_id = (select auth.uid())
    and (role = 'leader' or role = least_role or least_role = 'viewer')
$$;

/* ---------- app data. Times are milliseconds, as the app uses them ---------- */
create table public.layouts (
  church_id uuid not null references public.churches on delete cascade,
  id text not null check (id ~ '^[\w-]{1,60}$'),
  name text not null check (length(name) <= 60),
  sec_l text not null, sec_c text not null, sec_r text not null,        -- chairs per row: "8,9,5+4"
  sec_l2 text, sec_c2 text, sec_r2 text, floor1 text, floor2 text,
  by uuid default auth.uid(), created_at bigint, version bigint not null default 0,
  primary key (church_id, id)
);

create table public.sessions (
  church_id uuid not null references public.churches on delete cascade,
  id text not null check (id ~ '^[\w-]{1,60}$'),
  name text not null check (length(name) <= 60),
  date date not null,
  sec_l text not null, sec_c text not null, sec_r text not null,
  sec_l2 text, sec_c2 text, sec_r2 text, floor1 text, floor2 text,
  released text check (length(released) <= 20000),                      -- reserved seats let go: "C_0_4,L_1_2"
  spec text check (length(spec) <= 20000),                              -- special seats: "C_0_4:w,L_1_2:b"
  released_at bigint, released_by uuid, released_count int,
  cleared boolean, taken int,
  by uuid default auth.uid(), created_at bigint, version bigint not null default 0,
  primary key (church_id, id)
);

create table public.seats (
  church_id uuid not null, session_id text not null,
  sec text not null check (sec in ('L', 'C', 'R', 'L2', 'C2', 'R2')),
  r int not null check (r between 0 and 39), i int not null check (i between 0 and 79),
  id text generated always as (sec || '_' || r::text || '_' || i::text) stored,
  st smallint not null check (st in (0, 1)),                            -- 1 = taken
  by uuid, at bigint not null, mark uuid, version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

create table public.reservations (
  church_id uuid not null, session_id text not null,
  sec text not null check (sec in ('L', 'C', 'R', 'L2', 'C2', 'R2')),
  r int not null check (r between 0 and 39), i int not null check (i between 0 and 79),
  id text generated always as (sec || '_' || r::text || '_' || i::text) stored,
  by uuid, at bigint not null, version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

-- kept apart from reservations so that viewers can see a seat is reserved, never for whom
create table public.reservation_names (
  church_id uuid not null, session_id text not null, id text not null,
  name text not null check (length(name) between 1 and 60),
  version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id, id) references public.reservations on delete cascade
);

create table public.seat_holds (                                        -- Find seats: one-minute holds
  church_id uuid not null, session_id text not null, id text not null check (id ~ '^[\w-]{1,60}$'),
  sec text not null, r int not null, i int not null, n int not null check (n between 1 and 8),
  at bigint, up bigint, go boolean, by uuid default auth.uid(), version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

create table public.help_calls (
  church_id uuid not null, session_id text not null, id text not null check (id ~ '^(run|full)_([LCR]2?|F)$'),
  by uuid default auth.uid(), at bigint, go text check (length(go) <= 80), version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

create table public.help_call_names (
  church_id uuid not null, session_id text not null, id text not null check (id ~ '^(run|full)_([LCR]2?|F)$'),
  name text not null check (length(name) <= 60), by uuid default auth.uid(), pos text check (length(pos) <= 10),
  version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

create table public.rosters (
  church_id uuid not null, session_id text not null, id text not null check (id ~ '^\w{1,10}$'),   -- position, such as A1
  names text[] not null default '{}' check (cardinality(names) <= 200), version bigint not null default 0,
  primary key (church_id, session_id, id),
  foreign key (church_id, session_id) references public.sessions on delete cascade
);

create table public.name_lists (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id ~ '^\w{1,20}$'),
  names text[] not null default '{}' check (cardinality(names) <= 5000), version bigint not null default 0,
  primary key (church_id, id)
);

create table public.wallpapers (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id ~ '^[\w-]{1,60}$'),
  asset text not null check (asset ~ '^[\w-]{1,200}$'), by uuid default auth.uid(), at bigint, version bigint not null default 0,
  primary key (church_id, id)
);

create table public.floor_plans (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id ~ '^[\w-]{1,60}$'),
  asset text not null check (asset ~ '^[\w-]{1,200}$'), name text check (length(name) <= 60), w real, h real,
  start text, sname text check (length(sname) <= 60), light boolean, gw int, gh int, grid text check (length(grid) <= 60000),
  by uuid default auth.uid(), created_at bigint, version bigint not null default 0,
  primary key (church_id, id)
);

create table public.electives (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id ~ '^[\w-]{1,60}$'),
  name text not null check (length(name) <= 60), room text check (length(room) <= 60), max int not null check (max between 1 and 9999),
  gen bigint not null default 0, plan text, route text check (length(route) <= 4000),
  by uuid default auth.uid(), created_at bigint, version bigint not null default 0,
  primary key (church_id, id)
);

create table public.elective_counts (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id ~ '^[\w-]{1,120}$'),
  e text not null, g bigint not null default 0, n int not null check (n between -9999 and 9999), at bigint,
  version bigint not null default 0,
  primary key (church_id, id)
);

create table public.notices (
  church_id uuid not null references public.churches on delete cascade, id text not null check (id in ('now', 'doors')),
  at bigint, min int, sid text, now boolean, by uuid default auth.uid(), version bigint not null default 0,
  primary key (church_id, id)
);

create table public.settings (                                          -- salted hashes of the Usher Core and People Work passwords
  church_id uuid not null references public.churches on delete cascade, id text not null check (id in ('auth', 'pwauth')),
  salt text not null, hash text not null, version bigint not null default 0,
  primary key (church_id, id)
);

/* ---------- stamps and live updates ---------- */
-- nobody can save something under another person's name
create function private.stamp() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.version := nextval('private.row_version');
  return new;
end $$;

create function private.stamp_by() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.version := nextval('private.row_version');
  if auth.uid() is not null and new."by" is distinct from auth.uid() then
    new."by" := case when tg_op = 'UPDATE' then old."by" else auth.uid() end;
  end if;
  return new;
end $$;

-- one message per save, however many seats it changed. The channel name carries the role needed to hear it
create function private.announce() returns trigger language plpgsql security definer set search_path = '' as $$
declare c record;
begin
  if tg_op = 'DELETE' then
    for c in select x.church_id, jsonb_agg(jsonb_build_object('id', x.id, 'session_id', to_jsonb(x) ->> 'session_id')) as list
             from changed x group by x.church_id loop
      perform realtime.send(jsonb_build_object('t', tg_table_name, 'gone', c.list), 'change', c.church_id || ':' || tg_argv[0], true);
    end loop;
  else
    for c in select x.church_id, jsonb_agg(to_jsonb(x) - 'church_id' - 'mark') as list from changed x group by x.church_id loop
      perform realtime.send(jsonb_build_object('t', tg_table_name, 'rows', c.list), 'change', c.church_id || ':' || tg_argv[0], true);
    end loop;
  end if;
  return null;
end $$;

/* ---------- access rules: who can read, who can write ---------- */
do $$
declare t record;
begin
  for t in select * from (values
    ('sessions',          'viewer', 'leader'),
    ('layouts',           'viewer', 'leader'),
    ('seats',             'viewer', 'leader'),   -- marking a seat goes through mark_seats(); leaders may only clear
    ('reservations',      'viewer', 'leader'),   -- reserving goes through reserve_seats()
    ('reservation_names', 'usher',  'leader'),   -- same
    ('seat_holds',        'viewer', 'usher'),
    ('help_calls',        'viewer', 'usher'),
    ('help_call_names',   'usher',  'usher'),
    ('rosters',           'usher',  'leader'),
    ('name_lists',        'usher',  'leader'),
    ('wallpapers',        'viewer', 'usher'),
    ('floor_plans',       'viewer', 'leader'),
    ('electives',         'viewer', 'leader'),
    ('elective_counts',   'viewer', 'usher'),
    ('notices',           'viewer', 'leader'),
    ('settings',          'leader', 'leader'),
    ('team_emails',       'leader', 'leader')
  ) as v (tbl, reads, writes) loop
    execute format('alter table public.%I enable row level security', t.tbl);
    execute format('revoke all on public.%I from anon, authenticated', t.tbl);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t.tbl);
    execute format('create policy "read" on public.%I for select to authenticated using (church_id in (select private.churches_for(%L)))', t.tbl, t.reads);
    execute format('create policy "add" on public.%I for insert to authenticated with check (church_id in (select private.churches_for(%L)))', t.tbl, t.writes);
    execute format('create policy "change" on public.%I for update to authenticated using (church_id in (select private.churches_for(%2$L))) with check (church_id in (select private.churches_for(%2$L)))', t.tbl, t.writes);
    execute format('create policy "remove" on public.%I for delete to authenticated using (church_id in (select private.churches_for(%L)))', t.tbl, t.writes);
    execute format('create trigger stamp before insert or update on public.%I for each row execute function private.%I()', t.tbl,
      case when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = t.tbl and column_name = 'by') then 'stamp_by' else 'stamp' end);
    execute format('create trigger announce_add after insert on public.%I referencing new table as changed for each statement execute function private.announce(%L)', t.tbl, t.reads);
    execute format('create trigger announce_change after update on public.%I referencing new table as changed for each statement execute function private.announce(%L)', t.tbl, t.reads);
    execute format('create trigger announce_remove after delete on public.%I referencing old table as changed for each statement execute function private.announce(%L)', t.tbl, t.reads);
  end loop;
end $$;

-- seats, reservations and their names can only be written by the two functions below
revoke insert, update on public.seats, public.reservations, public.reservation_names from authenticated;
-- who an email belongs to is set by join_church(), never by the page
revoke insert, update on public.team_emails from authenticated;
grant insert (church_id, id, role), update (church_id, id, role) on public.team_emails to authenticated;
-- an usher can take down only their own wallpaper
drop policy "remove" on public.wallpapers;
create policy "remove" on public.wallpapers for delete to authenticated
  using (church_id in (select private.churches_for('leader')) or by = (select auth.uid()) and church_id in (select private.churches_for('usher')));

alter table public.churches enable row level security;
revoke all on public.churches from anon, authenticated;
grant select on public.churches to authenticated;
create policy "read" on public.churches for select to authenticated using (id in (select private.churches_for('viewer')));

-- a person may change their own display name, and nothing else: roles come from team_emails
alter table public.users enable row level security;
revoke all on public.users from anon, authenticated;
grant select, update (name) on public.users to authenticated;
create policy "read" on public.users for select to authenticated
  using (user_id = (select auth.uid()) or church_id in (select private.churches_for('usher')));
create policy "own name" on public.users for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

/* ---------- joining, changing and losing a role ---------- */
-- called at every sign-in. Only a confirmed email address counts
create function public.join_church() returns table (church_id uuid, church_name text, role text, name text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare me uuid := auth.uid(); mail text;
begin
  if me is null then raise exception 'sign in first' using errcode = '42501'; end if;
  select lower(u.email) into mail from auth.users u where u.id = me and u.email_confirmed_at is not null;
  update public.team_emails t set user_id = me where t.id = mail and t.user_id is null;
  insert into public.users (church_id, user_id, role)
    select t.church_id, me, t.role from public.team_emails t where t.user_id = me
    on conflict (church_id, user_id) do nothing;
  return query select u.church_id, c.name, u.role, u.name from public.users u join public.churches c on c.id = u.church_id
    where u.user_id = me order by c.created_at;
end $$;

-- a changed role or a removed email takes effect at once; that person's page reloads itself
create function private.sync_role() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.churches where id = old.church_id for update;   -- two leaders removing each other take turns
  if not found then return null; end if;                                -- the whole church is being deleted
  if old.role = 'leader' and not exists (select 1 from public.team_emails where church_id = old.church_id and role = 'leader') then
    raise exception 'keep at least one leader' using errcode = '23514';
  end if;
  if old.user_id is null then return null; end if;
  if tg_op = 'DELETE' then
    delete from public.users where church_id = old.church_id and user_id = old.user_id;
  elsif new.role <> old.role then
    update public.users set role = new.role where church_id = old.church_id and user_id = old.user_id;
  else
    return null;
  end if;
  perform realtime.send(jsonb_build_object('t', 'users', 'who', old.user_id), 'change', old.church_id || ':viewer', true);
  return null;
end $$;
create trigger sync_role after update of role or delete on public.team_emails for each row execute function private.sync_role();

/* ---------- seats: two ushers can never be given the same seat ---------- */
-- chairs in row r of a layout string such as "8,9,5+4"; 0 when there is no such row
create function private.seats_in_row(layout text, r int) returns int language sql immutable set search_path = '' as $$
  select coalesce(sum(n::int), 0)::int from unnest(string_to_array(split_part(coalesce(layout, ''), ',', r + 1), '+')) n where n ~ '^\d{1,3}$'
$$;

/* Each mark says which version of the seat the usher was looking at. Saves of one session take turns on its row,
   so the second of two simultaneous taps always sees the first and is refused.
   why: 'seat' someone else marked it first, 'reserved' it was reserved a moment ago, 'blocked', 'gone' no such seat */
create function public.mark_seats(p_church uuid, p_session text, p_marks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare ses public.sessions; judged jsonb; ms bigint;
begin
  if p_church is null or not exists (select 1 from private.churches_for('usher') c where c = p_church) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_marks) is distinct from 'array' or jsonb_array_length(p_marks) > 200 then
    raise exception 'up to 200 seats at a time' using errcode = '22023';
  end if;
  select * into ses from public.sessions where church_id = p_church and id = p_session for no key update;
  if not found or ses.cleared then raise exception 'this session is closed' using errcode = 'P0002'; end if;
  ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;

  select coalesce(jsonb_agg(to_jsonb(q)), '[]') into judged from (
    select m.*, case
      when m.i < 0 or m.r < 0 or m.i >= private.seats_in_row(to_jsonb(ses) ->> ('sec_' || lower(m.sec)), m.r) then 'gone'
      when s.st = 1 and s.version is distinct from m.base and s.mark is distinct from m.mark then 'seat'
      when m.st = 1 and coalesce(s.st, 0) = 0 and m.id || ':b' = any (string_to_array(ses.spec, ',')) then 'blocked'
      when m.st = 1 and coalesce(s.st, 0) = 0 and m.saw_reserved is false
        and not m.id = any (string_to_array(coalesce(ses.released, ''), ','))
        and exists (select 1 from public.reservations v where v.church_id = p_church and v.session_id = p_session and v.id = m.id) then 'reserved'
      end as why
    from (select distinct on (x.sec, x.r, x.i) x.*, x.sec || '_' || x.r || '_' || x.i as id
          from jsonb_to_recordset(p_marks) as x (sec text, r int, i int, st int, base bigint, mark uuid, saw_reserved boolean)
          where x.sec in ('L', 'C', 'R', 'L2', 'C2', 'R2') and x.st in (0, 1)) m
    left join public.seats s on s.church_id = p_church and s.session_id = p_session and s.id = m.id
  ) q;

  insert into public.seats as s (church_id, session_id, sec, r, i, st, by, at, mark)
    select p_church, p_session, j.sec, j.r, j.i, j.st, auth.uid(), ms, j.mark
    from jsonb_to_recordset(judged) as j (sec text, r int, i int, st int, mark uuid, why text) where j.why is null
    on conflict (church_id, session_id, id) do update
      set st = excluded.st, by = excluded.by, mark = excluded.mark, at = greatest(excluded.at, s.at + 1);

  return (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'why', j.why, 'row', to_jsonb(s) - 'church_id' - 'mark')), '[]')
    from jsonb_to_recordset(judged) as j (id text, why text)
    left join public.seats s on s.church_id = p_church and s.session_id = p_session and s.id = j.id);
end $$;

/* Reserves or frees seats, with the name in the same step. why: 'taken', 'blocked', 'gone',
   or 'name' when someone else just gave the seat to another person */
create function public.reserve_seats(p_church uuid, p_session text, p_seats jsonb, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare ses public.sessions; judged jsonb; ms bigint;
begin
  if p_church is null or not exists (select 1 from private.churches_for('leader') c where c = p_church) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_seats) is distinct from 'array' or jsonb_array_length(p_seats) > 200 then
    raise exception 'up to 200 seats at a time' using errcode = '22023';
  end if;
  select * into ses from public.sessions where church_id = p_church and id = p_session for no key update;
  if not found or ses.cleared then raise exception 'this session is closed' using errcode = 'P0002'; end if;
  ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;

  select coalesce(jsonb_agg(to_jsonb(q)), '[]') into judged from (
    select m.*, case
      when not p_on then null
      when m.i < 0 or m.r < 0 or m.i >= private.seats_in_row(to_jsonb(ses) ->> ('sec_' || lower(m.sec)), m.r) then 'gone'
      when m.name is not null and n.id is not null and n.version is distinct from m.base and n.name <> m.name then 'name'
      when v.id is not null and not m.id = any (string_to_array(coalesce(ses.released, ''), ',')) then null
      when s.st = 1 then 'taken'
      when m.id || ':b' = any (string_to_array(ses.spec, ',')) then 'blocked'
      end as why
    from (select distinct on (x.sec, x.r, x.i) x.sec, x.r, x.i, x.base, nullif(btrim(x.name), '') as name, x.sec || '_' || x.r || '_' || x.i as id
          from jsonb_to_recordset(p_seats) as x (sec text, r int, i int, name text, base bigint)
          where x.sec in ('L', 'C', 'R', 'L2', 'C2', 'R2')) m
    left join public.seats s on s.church_id = p_church and s.session_id = p_session and s.id = m.id
    left join public.reservations v on v.church_id = p_church and v.session_id = p_session and v.id = m.id
    left join public.reservation_names n on n.church_id = p_church and n.session_id = p_session and n.id = m.id
  ) q;

  if p_on then
    insert into public.reservations (church_id, session_id, sec, r, i, by, at)
      select p_church, p_session, j.sec, j.r, j.i, auth.uid(), ms
      from jsonb_to_recordset(judged) as j (sec text, r int, i int, why text) where j.why is null
      on conflict (church_id, session_id, id) do update set by = excluded.by, at = excluded.at;
    insert into public.reservation_names (church_id, session_id, id, name)
      select p_church, p_session, j.id, j.name
      from jsonb_to_recordset(judged) as j (id text, name text, why text) where j.why is null and j.name is not null
      on conflict (church_id, session_id, id) do update set name = excluded.name;
  else
    delete from public.reservations v using jsonb_to_recordset(judged) as j (id text)   -- the name goes with it
      where v.church_id = p_church and v.session_id = p_session and v.id = j.id;
  end if;

  return (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'why', j.why,
      'row', to_jsonb(v) - 'church_id', 'named', to_jsonb(n) - 'church_id')), '[]')
    from jsonb_to_recordset(judged) as j (id text, why text)
    left join public.reservations v on v.church_id = p_church and v.session_id = p_session and v.id = j.id
    left join public.reservation_names n on n.church_id = p_church and n.session_id = p_session and n.id = j.id);
end $$;

-- new functions are open to everyone unless this is taken away
revoke execute on all functions in schema private from public, anon;
grant execute on function private.churches_for(text) to authenticated;
revoke execute on function public.join_church(), public.mark_seats(uuid, text, jsonb), public.reserve_seats(uuid, text, jsonb, boolean) from public, anon;
grant execute on function public.join_church(), public.mark_seats(uuid, text, jsonb), public.reserve_seats(uuid, text, jsonb, boolean) to authenticated;

/* ---------- live channels: "<church>:<role>". Members listen to their own level and below; pages can never send ---------- */
create policy "members hear their church" on realtime.messages for select to authenticated using (
  extension = 'broadcast' and (select realtime.topic()) in (
    select c || ':' || r from unnest(array['viewer', 'usher', 'leader']) r, private.churches_for(r) c)
);

/* ---------- pictures. Path: <church>/<picture> ---------- */
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('wallpapers',  'wallpapers',  true,  5242880, '{image/jpeg,image/png,image/webp}'),
  ('floor-plans', 'floor-plans', false, 5242880, '{image/jpeg,image/png,image/webp}')
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

create policy "usher pictures: read" on storage.objects for select to authenticated using (
  bucket_id in ('wallpapers', 'floor-plans') and (storage.foldername(name))[1] in (select c::text from private.churches_for('viewer') c));
create policy "usher pictures: add" on storage.objects for insert to authenticated with check (
  bucket_id = 'wallpapers' and (storage.foldername(name))[1] in (select c::text from private.churches_for('usher') c)
  or bucket_id = 'floor-plans' and (storage.foldername(name))[1] in (select c::text from private.churches_for('leader') c));
create policy "usher pictures: remove" on storage.objects for delete to authenticated using (
  bucket_id in ('wallpapers', 'floor-plans') and (storage.foldername(name))[1] in (select c::text from private.churches_for('leader') c)
  or bucket_id = 'wallpapers' and owner_id = (select auth.uid()::text) and (storage.foldername(name))[1] in (select c::text from private.churches_for('usher') c));
