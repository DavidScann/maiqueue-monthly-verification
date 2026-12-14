-- Run as the database owner. Treat browser reports as untrusted hints.
-- Only the native stage requires a signed compute report.
-- For a single game, set the filter below to 'chunithm' or 'maimai'.
with options(game_filter) as (values (null::text))
select game, tier, chart_type, stage, field, issue, shape,
       sum(count)::bigint as reports,
       coalesce(sum(count) filter (where hour > date_trunc('hour', now(), 'UTC') - interval '24 hours'), 0)::bigint as recent_24_buckets,
       min(hour) as first_hour, max(last_seen_at) as last_seen_at
from maiqueue_private.score_diagnostics cross join options
where hour > date_trunc('hour', now(), 'UTC') - interval '720 hours'
  and (game_filter is null or game = game_filter)
group by game, tier, chart_type, stage, field, issue, shape
order by game = 'chunithm' desc, last_seen_at desc, reports desc, stage, field, issue, shape;
