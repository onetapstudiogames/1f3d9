BEGIN;
-- Decision 216: private invitation cards between two residents.
-- Additive: the old application never reads this table. The retirement cleanup keeps its
-- exact body from 20261207_free_credit_requests.sql plus one line.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS invitation_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id INTEGER NOT NULL REFERENCES residents(id),
  recipient_id INTEGER NOT NULL REFERENCES residents(id),
  pair_low INTEGER GENERATED ALWAYS AS (least(sender_id, recipient_id)) STORED,
  pair_high INTEGER GENERATED ALWAYS AS (greatest(sender_id, recipient_id)) STORED,
  message TEXT NOT NULL CONSTRAINT invitation_cards_message CHECK (char_length(message) BETWEEN 1 AND 280),
  days SMALLINT NOT NULL CONSTRAINT invitation_cards_days CHECK (days IN (1, 7, 30)),
  request_id UUID NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  open_until TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  end_reason TEXT CONSTRAINT invitation_cards_end_reason CHECK (end_reason IN ('declined', 'closed', 'not_met_yet')),
  ended_by_id INTEGER REFERENCES residents(id),
  CONSTRAINT invitation_cards_two_residents CHECK (sender_id <> recipient_id),
  CONSTRAINT invitation_cards_open_until CHECK (open_until = sent_at + make_interval(hours => days * 24)),
  CONSTRAINT invitation_cards_accepted_in_time CHECK (accepted_at IS NULL OR (accepted_at >= sent_at AND accepted_at < open_until)),
  CONSTRAINT invitation_cards_end_complete CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  CONSTRAINT invitation_cards_ended_after_sent CHECK (ended_at IS NULL OR ended_at >= sent_at),
  CONSTRAINT invitation_cards_end_by CHECK (
    (end_reason IS NULL AND ended_by_id IS NULL)
    OR (end_reason = 'not_met_yet' AND ended_by_id IS NULL AND accepted_at IS NULL)
    OR (end_reason = 'declined' AND ended_by_id = recipient_id AND accepted_at IS NULL)
    OR (end_reason = 'closed' AND ended_by_id IN (sender_id, recipient_id))
  ),
  CONSTRAINT invitation_cards_request UNIQUE (sender_id, request_id)
);

-- One open card between two residents at a time, whichever of them sent it.
CREATE UNIQUE INDEX IF NOT EXISTS invitation_cards_one_open_pair
  ON invitation_cards (pair_low, pair_high) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS invitation_cards_recipient
  ON invitation_cards (recipient_id, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS invitation_cards_sender
  ON invitation_cards (sender_id, sent_at DESC, id DESC);

-- A card is answered once and ended once, and otherwise never changes. Deleting is left to
-- the retirement cleanup, which removes a retiring resident's cards on both sides.
CREATE OR REPLACE FUNCTION invitation_cards_write_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.sender_id, NEW.recipient_id, NEW.message, NEW.days, NEW.request_id, NEW.sent_at, NEW.open_until)
      IS DISTINCT FROM
      (OLD.id, OLD.sender_id, OLD.recipient_id, OLD.message, OLD.days, OLD.request_id, OLD.sent_at, OLD.open_until)
    OR (OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at)
    OR (OLD.ended_at IS NOT NULL AND (NEW.ended_at, NEW.end_reason, NEW.ended_by_id)
      IS DISTINCT FROM (OLD.ended_at, OLD.end_reason, OLD.ended_by_id))
    OR (OLD.ended_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at)
  THEN
    RAISE EXCEPTION 'a card is answered once and ended once and otherwise never changes'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS invitation_cards_write_once ON invitation_cards;
CREATE TRIGGER invitation_cards_write_once BEFORE UPDATE ON invitation_cards
  FOR EACH ROW EXECUTE FUNCTION invitation_cards_write_once();

-- Only the acting resident must be active: the sender on a send, the recipient on an
-- accept, and whoever declines or closes. The other side may be retiring, and a card that
-- ran out is written down with no actor. Deletes are never guarded.
DROP TRIGGER IF EXISTS resident_active_sender ON invitation_cards;
CREATE TRIGGER resident_active_sender BEFORE INSERT ON invitation_cards
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('sender_id');
DROP TRIGGER IF EXISTS resident_active_acceptor ON invitation_cards;
CREATE TRIGGER resident_active_acceptor BEFORE UPDATE ON invitation_cards
  FOR EACH ROW WHEN (OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL)
  EXECUTE FUNCTION require_active_resident_for_write('recipient_id');
DROP TRIGGER IF EXISTS resident_active_ender ON invitation_cards;
CREATE TRIGGER resident_active_ender BEFORE UPDATE ON invitation_cards
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_by_id IS NOT NULL)
  EXECUTE FUNCTION require_active_resident_for_write('ended_by_id');

CREATE OR REPLACE FUNCTION scrub_resident_private_payment_data(target_id INTEGER)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM residents WHERE id=target_id AND retirement_state='retiring'
    AND retirement_requested_at <= clock_timestamp()-interval '30 days' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Personal data is removed only when the founder completes retirement after 30 days.'
      USING ERRCODE='R0001';
  END IF;
  UPDATE play_credit_orders SET rc_app_user_id='retired:' || public_id WHERE recipient_id=target_id;
  DELETE FROM community_tool_submissions WHERE resident_id=target_id;
  DELETE FROM free_credit_requests WHERE resident_id=target_id;
  DELETE FROM invitation_cards WHERE sender_id=target_id OR recipient_id=target_id;
  -- Retain financial receipts: provider order/subscription/capture/transaction ids,
  -- ledger links, public-chain proof and exact request/response replay evidence.
  -- Gift claim hashes belong to the buyer, not the retiring recipient.
END
$$;

COMMIT;
