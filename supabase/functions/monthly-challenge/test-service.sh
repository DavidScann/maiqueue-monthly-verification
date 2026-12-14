#!/usr/bin/env bash
# Only the Saltqueue local test container. No project credentials or hosted calls.
set -euo pipefail
cd "$(dirname "$0")"
container=saltqueue_dev_db
control_id=$(docker --host unix:///var/run/docker.sock exec "$container" psql -Xw -U postgres -p 6543 -d postgres -Atqc 'select system_identifier from pg_control_system()')
[[ "$control_id" =~ ^[0-9]+$ ]]
db="maiqueue_edge_test_$(openssl rand -hex 10)"
docker --host unix:///var/run/docker.sock exec "$container" createdb -w -U postgres -p 6543 -T template0 "$db"
cleanup() {
  docker --host unix:///var/run/docker.sock exec "$container" dropdb -w -U postgres -p 6543 --force "$db"
}
trap cleanup EXIT
run_local_sql() {
  docker --host unix:///var/run/docker.sock exec -i "$container" psql -Xw -U postgres -p 6543 -d "$db" -v ON_ERROR_STOP=1 -q
}
run_local_sql < ../../migrations/202612130001_managed_verification.sql
run_local_sql < ../../migrations/202612140001_score_diagnostics.sql
# The local image lacks pg_cron. Capture its arguments and execute the actual
# scheduled SQL against synthetic boundary cases in this disposable database.
run_local_sql <<'SQL'
create schema cron;
create table cron.jobs (name text, schedule text, command text);
create function cron.schedule(text,text,text) returns void language sql as
  $$insert into cron.jobs values ($1,$2,$3)$$;
SQL
run_local_sql < ../../migrations/202612140002_score_diagnostics_cleanup.sql
run_local_sql < ../../migrations/202612150001_verification_failures.sql
run_local_sql < ../../migrations/202612150002_verification_relay_budget.sql
run_local_sql <<'SQL'
do $$
declare
  cleanup text;
begin
  select command into strict cleanup from cron.jobs
    where name = 'maiqueue-score-diagnostics-cleanup' and schedule = '0 * * * *';
  insert into maiqueue_private.score_diagnostics(hour,last_seen_at,game,tier,chart_type,stage,field,issue,shape)
    select stamp, stamp, 'chunithm','EXPERT','STD','scan','difficulty','multiple','badge'
    from generate_series(date_trunc('hour', now(), 'UTC') - interval '721 hours',
      date_trunc('hour', now(), 'UTC') - interval '719 hours', interval '1 hour') as stamp;
  execute cleanup;
  if (select count(*) from maiqueue_private.score_diagnostics) <> 1 or
    (select hour from maiqueue_private.score_diagnostics) <> date_trunc('hour', now(), 'UTC') - interval '719 hours' then
    raise exception 'Unexpected diagnostics retention';
  end if;
  truncate table maiqueue_private.score_diagnostics;
end
$$;
SQL
# postgres.js reads connection defaults from the environment. Isolate it from
# the calling shell and allow only local traffic to the test database.
env -i HOME="$HOME" PATH="$PATH" deno test --cached-only --no-config --allow-env \
  --allow-net=127.0.0.1:6543 service_test.ts -- "$db" "$control_id"
run_local_sql < ../../score-diagnostics.sql
