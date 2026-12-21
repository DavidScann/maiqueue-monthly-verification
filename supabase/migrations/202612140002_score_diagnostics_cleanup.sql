-- pg_cron was enabled by 202612130002. Purge complete UTC reporting buckets
-- independently of callback delivery and its short-lived verification rows.
select cron.schedule(
  'maiqueue-score-diagnostics-cleanup', '0 * * * *',
  $$delete from maiqueue_private.score_diagnostics where hour <= date_trunc('hour', now(), 'UTC') - interval '720 hours'$$
);
