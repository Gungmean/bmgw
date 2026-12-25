create or replace function bmgw.cast_ballot(expected_attempt uuid, voter_id uuid, candidate_id text)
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
  received_ms bigint;
  now_ms numeric;
  left_candidate text;
  right_candidate text;
begin
  -- Ballots can proceed together. Admin transitions still take an exclusive lock.
  select state into event_state from bmgw.event where id = 1 for share;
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

  -- The authenticated server sets this header after reading the whole request.
  -- Older deployments and direct database calls retain the strict DB cutoff.
  now_ms := extract(epoch from clock_timestamp()) * 1000;
  received_ms := (nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-bmgw-received-ms')::bigint;
  if active_round ->> 'phase' <> 'open'
    or coalesce(received_ms, now_ms) >= (active_round ->> 'endsAt')::bigint
    or coalesce(received_ms, now_ms) < coalesce((active_round ->> 'startedAt')::bigint, 0)
    or now_ms >= coalesce((active_round ->> 'settleUntil')::bigint, (active_round ->> 'endsAt')::bigint) then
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
    values (expected_attempt, voter_id, candidate_id)
    on conflict (attempt, voter) do nothing;
  if found then
    return query select 200, candidate_id;
  else
    return query select 200, b.candidate from bmgw.ballots b
      where b.attempt = expected_attempt and b.voter = voter_id;
  end if;
end;
$$;
