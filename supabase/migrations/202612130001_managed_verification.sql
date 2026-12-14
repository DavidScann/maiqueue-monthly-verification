-- Only the Edge function (via its server-side database connection) uses this schema.
create schema maiqueue_private;
revoke all on schema maiqueue_private from public, anon, authenticated, service_role;
create table maiqueue_private.verifications (
  id uuid primary key,
  ticket_hash text not null check (length(ticket_hash) = 64),
  expires_at timestamptz not null,
  relays integer not null default 0 check (relays between 0 and 192),
  admissions jsonb not null default '{}',
  parts jsonb not null default '{}',
  delivery jsonb,
  state text not null default 'pending' check (state in ('pending','queued','submitted','rejected','expired')),
  rejection text check (rejection = 'score_not_improved'),
  retry_at timestamptz,
  lease uuid,
  check ((state = 'queued') = (retry_at is not null))
);
alter table maiqueue_private.verifications enable row level security;
revoke all on maiqueue_private.verifications from public, anon, authenticated, service_role;
create index verifications_expiry on maiqueue_private.verifications(expires_at);
create index verifications_due on maiqueue_private.verifications(retry_at) where state='queued';
-- Short-lived cron credentials can only wake the retry loop.
create table maiqueue_private.wakeups (digest text primary key, expires_at timestamptz not null);
alter table maiqueue_private.wakeups enable row level security;
revoke all on maiqueue_private.wakeups from public, anon, authenticated, service_role;
