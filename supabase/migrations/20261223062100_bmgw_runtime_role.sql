-- Enable LOGIN and assign a password separately in the deployment environment.
create role bmgw_runtime nologin noinherit;
grant usage on schema bmgw to bmgw_runtime;
grant select, insert, update on bmgw.event to bmgw_runtime;
grant select, insert, delete on bmgw.ballots to bmgw_runtime;
grant usage on sequence bmgw.ballots_sequence_seq to bmgw_runtime;
grant execute on function bmgw.cast_ballot(uuid, uuid, text) to bmgw_runtime;

create policy stage_runtime_event on bmgw.event to bmgw_runtime
  using (true) with check (true);
create policy stage_runtime_ballots on bmgw.ballots to bmgw_runtime
  using (true) with check (true);
