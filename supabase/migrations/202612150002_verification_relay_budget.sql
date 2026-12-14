-- Match the managed retry budget on fresh installations and older schemas.
-- Preserve the current count on every existing ticket.
alter table maiqueue_private.verifications
  drop constraint if exists verifications_relays_check,
  add constraint verifications_relays_check check (relays between 0 and 1024);
