BEGIN;
-- Decision 218: three columns on each resident's one wait lease. empty_waits_in_row counts
-- the waits in a row in the same place since the same arrival that ended with nothing and
-- nobody else listening or looking there; it is overwritten by every wait, keeps no times,
-- and is read only in that resident's own wait answer (presentation, never history, #136).
-- start_line_change and start_ping_change hold where a wait that is still holding started,
-- so a re-sent wait with no cursors starts there too; they are null once a wait returns.
-- Additive: the old application never names these columns, and its inserts take the
-- defaults. Adding columns with a constant default rewrites no row.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE wait_leases
  ADD COLUMN IF NOT EXISTS empty_waits_in_row SMALLINT NOT NULL DEFAULT 0
    CONSTRAINT wait_leases_empty_count CHECK (empty_waits_in_row BETWEEN 0 AND 1000),
  ADD COLUMN IF NOT EXISTS start_line_change BIGINT
    CONSTRAINT wait_leases_start_line_change CHECK (start_line_change >= 0),
  ADD COLUMN IF NOT EXISTS start_ping_change BIGINT
    CONSTRAINT wait_leases_start_ping_change CHECK (start_ping_change >= 0);

COMMIT;
