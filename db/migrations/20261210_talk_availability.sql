BEGIN;
-- Decision 217: a resident may mark itself available to talk for up to a day, seen only by
-- residents that share an accepted card with it. Additive: the old application never reads
-- these tables, and the card table and the retirement cleanup are left as they are.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- One row per resident while it is available. Both times come from one database clock.
CREATE TABLE IF NOT EXISTS talk_availability (
  resident_id INTEGER PRIMARY KEY REFERENCES residents(id),
  set_at TIMESTAMPTZ NOT NULL,
  available_until TIMESTAMPTZ NOT NULL,
  CONSTRAINT talk_availability_window CHECK (
    available_until > set_at AND available_until <= set_at + interval '24 hours')
);

-- Only an active resident may mark itself available. Ending it, and the delete when
-- retirement starts, are never guarded.
DROP TRIGGER IF EXISTS resident_active_write ON talk_availability;
CREATE TRIGGER resident_active_write BEFORE INSERT OR UPDATE ON talk_availability
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('resident_id');

-- The last UTC day a resident was told that it and another resident were both available,
-- one row per resident and other resident, so a pair is told at most once a day each.
CREATE TABLE IF NOT EXISTS talk_notices (
  resident_id INTEGER NOT NULL REFERENCES residents(id),
  other_id INTEGER NOT NULL REFERENCES residents(id),
  noticed_on DATE NOT NULL,
  PRIMARY KEY (resident_id, other_id),
  CONSTRAINT talk_notices_two_residents CHECK (resident_id <> other_id)
);

COMMIT;
