-- One row per failed verification attempt, so failures are visible without
-- player screenshots. Rows hold short codes only: never page text, cookies,
-- tickets, SEGA logins or scores. The session ID matches the reference a
-- player can copy from the failure report. Only the database owner reads it.
create table maiqueue_private.verification_failures (
  session_id uuid not null,
  seq smallint not null check (seq between 1 and 20),
  at timestamptz not null default now(),
  game text not null check (game in ('maimai','chunithm')),
  tier text not null check (tier in ('EXPERT','MASTER')),
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9-]{1,47}$'),
  step text not null check (step in ('load','signin','scan','select','proof','save','other')),
  role text not null check (role in ('','account','rating','record')),
  phase text not null check (phase ~ '^[a-z]{0,16}$'),
  elapsed_ms integer not null check (elapsed_ms between 0 and 7200000),
  relays smallint not null check (relays between 0 and 4096),
  online boolean not null,
  net text not null check (net in ('','slow-2g','2g','3g','4g')),
  browser text not null check (browser ~ '^[A-Za-z0-9_ .()/:;,+-]{0,96}$'),
  build text not null check (build ~ '^[A-Za-z0-9_-]{0,32}$'),
  primary key (session_id, seq)
);
create index verification_failures_at on maiqueue_private.verification_failures (at);
alter table maiqueue_private.verification_failures enable row level security;
revoke all on maiqueue_private.verification_failures from public, anon, authenticated, service_role;
select cron.schedule(
  'maiqueue-verification-failures-cleanup', '15 * * * *',
  $$delete from maiqueue_private.verification_failures where at < now() - interval '30 days'$$
);
