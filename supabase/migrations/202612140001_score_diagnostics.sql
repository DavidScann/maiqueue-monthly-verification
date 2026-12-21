-- Replay protection expires with the existing 30-minute ticket. These markers
-- never include a diagnostic field or reference an aggregate row.
alter table maiqueue_private.verifications
  add column diagnostic_seen bit(192) not null default B'0'::bit(192),
  add column diagnostic_native uuid[] not null default '{}'
    check (cardinality(diagnostic_native) <= 5);

-- Only the database owner needs access. No verification identifiers, hashes,
-- challenge IDs, game values or free-form details belong in the aggregates.
create table maiqueue_private.score_diagnostics (
  hour timestamptz not null default date_trunc('hour', now(), 'UTC'),
  last_seen_at timestamptz not null default date_trunc('minute', now(), 'UTC'),
  game text not null check (game in ('maimai','chunithm')),
  tier text not null check (tier in ('EXPERT','MASTER')),
  chart_type text not null check (chart_type in ('DX','STD')),
  stage text not null check (stage in ('scan','preflight','proof','native')),
  field text not null check (field in ('song_title','difficulty','chart_type','chart_metadata',
    'achievement','play_time','dx_score','score','record','rating','friend_code')),
  issue text not null check (issue in ('missing','multiple','invalid')),
  shape text not null check (shape in ('none','plain','nested','badge','extra_image','multiple_blocks','other')),
  count bigint not null default 1 check (count > 0),
  primary key (hour, game, tier, chart_type, stage, field, issue, shape),
  check (hour = date_trunc('hour', last_seen_at, 'UTC') and last_seen_at = date_trunc('minute', last_seen_at, 'UTC')),
  check ((game = 'maimai' and field <> 'score') or
    (game = 'chunithm' and chart_type = 'STD' and field not in ('chart_type','chart_metadata','achievement','dx_score'))),
  check (stage <> 'native' or shape = 'none'),
  check (field not in ('rating','friend_code') or (stage in ('preflight','proof') and shape = 'none'))
);
alter table maiqueue_private.score_diagnostics enable row level security;
revoke all on maiqueue_private.score_diagnostics from public, anon, authenticated, service_role;
