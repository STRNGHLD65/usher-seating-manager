-- Seat marks: after one phone changes a seat, other phones cannot change that seat for one second.
-- Run once in the Supabase SQL Editor, after 20270101000000_usher_seating.sql. Safe to run again.
create or replace function public.mark_seats(p_church uuid, p_session text, p_marks jsonb) returns jsonb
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
      -- another phone changed this seat less than a second ago. A mark starts with its phone's id
      when ms - s.at < 1000 and left(s.mark::text, 13) is distinct from left(m.mark::text, 13) then 'fresh'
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
