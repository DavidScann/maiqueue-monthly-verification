-- Run under the migration owner's privileges. The browser and API roles have
-- no access to the queue, wakeup tokens or scheduler function.
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;

create function maiqueue_private.maintain_verifications()
returns void
language plpgsql
security invoker
set search_path = pg_catalog
as $function$
declare
  token text;
begin
  delete from maiqueue_private.wakeups where expires_at <= now();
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
revoke all on function maiqueue_private.maintain_verifications()
  from public, anon, authenticated, service_role;

select cron.schedule(
  'maiqueue-managed-delivery', '* * * * *',
  'select maiqueue_private.maintain_verifications()'
);
