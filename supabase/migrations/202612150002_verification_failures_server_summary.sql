-- Pages that freeze or close cannot report their own failure. Before an
-- expired verification row is deleted, record where it stopped (seq 0).
-- Verification rows hold no game or tier, so those stay empty here.
alter table maiqueue_private.verification_failures
  drop constraint verification_failures_seq_check,
  drop constraint verification_failures_game_check,
  drop constraint verification_failures_tier_check,
  add constraint verification_failures_seq_check check (seq between 0 and 20),
  add constraint verification_failures_game_check check (game in ('','maimai','chunithm')),
  add constraint verification_failures_tier_check check (tier in ('','EXPERT','MASTER'));

create or replace function maiqueue_private.maintain_verifications()
 returns void
 language plpgsql
 set search_path to 'pg_catalog'
as $function$
declare
  token text;
begin
  delete from maiqueue_private.wakeups where expires_at <= now();
  insert into maiqueue_private.verification_failures
    (session_id, seq, game, tier, code, step, role, phase, elapsed_ms, relays, online, net, browser, build)
  select v.id, 0, '', '',
    case when coalesce(v.admissions, '{}'::jsonb) = '{}'::jsonb then 'SRV-NO-PROOF'
      else 'SRV-STOPPED-AT-' || upper(coalesce(r.role, 'RECORD')) end,
    case when coalesce(v.admissions, '{}'::jsonb) = '{}'::jsonb then 'scan' else 'proof' end,
    case when coalesce(v.admissions, '{}'::jsonb) = '{}'::jsonb then '' else coalesce(r.role, 'record') end,
    'server', 0, least(v.relays, 4096), true, '', '', ''
  from maiqueue_private.verifications v
  left join lateral (
    select x.role from unnest(array['account','rating','record']) with ordinality as x(role, n)
    where not (coalesce(v.parts, '{}'::jsonb) ? x.role) order by x.n limit 1
  ) r on true
  where v.expires_at <= now() and v.state = 'pending'
  on conflict (session_id, seq) do nothing;
  delete from maiqueue_private.verifications where expires_at <= now();
  if not exists (
    select 1 from maiqueue_private.verifications
    where state = 'queued' and retry_at <= now() and expires_at > now()
  ) then
    return;
  end if;

  -- Each wakeup has its own short-lived token. pg_net sends only after commit,
  -- so Edge can validate the digest before leasing any queued callbacks.
  token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into maiqueue_private.wakeups (digest, expires_at)
  values (encode(sha256(convert_to(token, 'UTF8')), 'hex'), now() + interval '60 seconds');
  perform net.http_post(
    url := 'https://lpymspuqsvevyvjvhpfb.supabase.co/functions/v1/monthly-challenge/drain',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-delivery-token', token),
    body := jsonb_build_object('minute', floor(extract(epoch from now()) / 60)::bigint),
    timeout_milliseconds := 50000
  );
end;
$function$;
