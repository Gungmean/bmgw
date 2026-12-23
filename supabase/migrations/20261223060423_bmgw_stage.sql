create schema bmgw;
revoke all on schema bmgw from public, anon, authenticated;

create table bmgw.event (
  id smallint primary key check (id = 1),
  state jsonb not null
);

create table bmgw.ballots (
  sequence bigint generated always as identity primary key,
  attempt uuid not null,
  voter uuid not null,
  candidate text not null,
  unique (attempt, voter)
);

create index ballots_attempt_sequence on bmgw.ballots (attempt, sequence);
alter table bmgw.event enable row level security;
alter table bmgw.ballots enable row level security;
revoke all on all tables in schema bmgw from public, anon, authenticated;

create function bmgw.cast_ballot(expected_attempt uuid, voter_id uuid, candidate_id text)
returns table (status integer, selection text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  event_state jsonb;
  active_round jsonb;
  active_index integer;
  selected text;
  left_candidate text;
  right_candidate text;
begin
  -- Serialize accepted ballots and admin transitions so the lamp order survives concurrency.
  select state into event_state from bmgw.event where id = 1 for update;
  active_index := (event_state ->> 'active')::integer;
  active_round := event_state -> 'rounds' -> active_index;

  if (active_round ->> 'attempt')::uuid is distinct from expected_attempt then
    return query select 409, null::text;
    return;
  end if;

  select b.candidate into selected from bmgw.ballots b
    where b.attempt = expected_attempt and b.voter = voter_id;
  if found then
    return query select 200, selected;
    return;
  end if;

  if active_round ->> 'phase' <> 'open'
    or extract(epoch from clock_timestamp()) * 1000 >= (active_round ->> 'endsAt')::bigint then
    return query select 410, null::text;
    return;
  end if;

  left_candidate := active_round -> 'contestants' ->> 0;
  right_candidate := active_round -> 'contestants' ->> 1;
  if candidate_id is null or (candidate_id is distinct from left_candidate and candidate_id is distinct from right_candidate) then
    return query select 400, null::text;
    return;
  end if;

  insert into bmgw.ballots (attempt, voter, candidate)
    values (expected_attempt, voter_id, candidate_id);
  return query select 200, candidate_id;
end;
$$;

revoke all on function bmgw.cast_ballot(uuid, uuid, text) from public, anon, authenticated;
