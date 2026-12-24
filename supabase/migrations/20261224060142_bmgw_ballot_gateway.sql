create table bmgw.ballot_gateway_auth (
  id smallint primary key check (id = 1),
  token_digest bytea not null
);

alter table bmgw.ballot_gateway_auth enable row level security;
revoke all on bmgw.ballot_gateway_auth from public, anon, authenticated;

-- This entry point authenticates the Vercel server before it can cast any ballot.
create function bmgw.cast_through_gateway(expected_attempt uuid, voter_id uuid, candidate_id text)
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
  return query select b.status, b.selection
    from bmgw.cast_ballot(expected_attempt, voter_id, candidate_id) b;
end;
$$;

revoke all on function bmgw.cast_through_gateway(uuid, uuid, text) from public, anon, authenticated;
grant usage on schema bmgw to anon;
grant execute on function bmgw.cast_through_gateway(uuid, uuid, text) to anon;

create function public.bmgw_submit_ballot(expected_attempt uuid, voter_id uuid, candidate_id text)
returns table (status integer, selection text)
language sql
security invoker
set search_path = ''
as $$
  select * from bmgw.cast_through_gateway(expected_attempt, voter_id, candidate_id);
$$;

revoke all on function public.bmgw_submit_ballot(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.bmgw_submit_ballot(uuid, uuid, text) to anon;
