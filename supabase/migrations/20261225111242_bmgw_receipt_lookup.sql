create or replace function bmgw.cast_through_gateway(expected_attempt uuid, voter_id uuid, candidate_id text)
returns table (status integer, selection text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  provided text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-bmgw-ballot-key';
  expected bytea;
begin
  select token_digest into expected from bmgw.ballot_gateway_auth where id = 1;
  if provided is null or length(provided) <> 64 or expected is null
    or sha256(convert_to(provided, 'UTF8')) is distinct from expected then
    return query select 401, null::text;
    return;
  end if;
  -- A null candidate is a server-only receipt lookup. Never lock the event for reads.
  if candidate_id is null then
    return query select 200, (select b.candidate from bmgw.ballots b
      where b.attempt = expected_attempt and b.voter = voter_id);
    return;
  end if;
  return query select b.status, b.selection
    from bmgw.cast_ballot(expected_attempt, voter_id, candidate_id) b;
end;
$$;
