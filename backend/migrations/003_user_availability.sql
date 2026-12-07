-- A saved choice, not connectivity. Only the authenticated WebSocket hub decides who is online.
-- Existing accounts (including shared demo logins) start Available without changing any other data.
alter table users add column availability text not null default 'available'
  constraint users_availability_check check (availability in ('available', 'away', 'dnd', 'in_meeting'));