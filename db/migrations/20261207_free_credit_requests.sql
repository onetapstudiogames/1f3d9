BEGIN;
-- Decision 212: the private list behind the window's Free Credits! pop-up.
-- Additive: the old application never reads these tables. The retirement cleanup
-- keeps its exact body from 20261109_resident_retirement_private_data.sql plus one line.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS free_credit_request_limits (
  ip_hash TEXT NOT NULL CONSTRAINT free_credit_request_limits_hash CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  day DATE NOT NULL,
  used INTEGER NOT NULL CONSTRAINT free_credit_request_limits_used CHECK (used BETWEEN 1 AND 3),
  PRIMARY KEY (ip_hash, day)
);

CREATE TABLE IF NOT EXISTS free_credit_requests (
  id BIGSERIAL PRIMARY KEY,
  post_url TEXT NOT NULL CONSTRAINT free_credit_requests_post_url CHECK (
    char_length(post_url) BETWEEN 10 AND 2048
    AND post_url ~ '^https?://'
    AND post_url !~ '[[:space:][:cntrl:]]'
  ),
  resident_id INTEGER NOT NULL REFERENCES residents(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  handled_at TIMESTAMPTZ,
  handled_by INTEGER REFERENCES residents(id),
  outcome TEXT CONSTRAINT free_credit_requests_outcome CHECK (outcome IN ('credited', 'declined')),
  CONSTRAINT free_credit_requests_handled_by CHECK ((handled_at IS NULL) = (handled_by IS NULL)),
  CONSTRAINT free_credit_requests_handled_outcome CHECK ((handled_at IS NULL) = (outcome IS NULL))
);

CREATE INDEX IF NOT EXISTS free_credit_requests_waiting_idx
  ON free_credit_requests (id DESC) WHERE handled_at IS NULL;
CREATE INDEX IF NOT EXISTS free_credit_requests_handled_idx
  ON free_credit_requests (handled_at) WHERE handled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS free_credit_requests_resident_idx
  ON free_credit_requests (resident_id);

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
  -- Retain financial receipts: provider order/subscription/capture/transaction ids,
  -- ledger links, public-chain proof and exact request/response replay evidence.
  -- Gift claim hashes belong to the buyer, not the retiring recipient.
END
$$;

COMMIT;
