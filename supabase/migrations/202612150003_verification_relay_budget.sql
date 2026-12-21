-- Edge v5+ allows 1024 relay connections per ticket. Every reload rescans
-- SEGA, and session-sharing bots force extra re-sign-ins.
alter table maiqueue_private.verifications
  drop constraint verifications_relays_check,
  add constraint verifications_relays_check check (relays >= 0 and relays <= 1024);
