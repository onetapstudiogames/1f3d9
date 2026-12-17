BEGIN;
-- Decision 226: take-down and refund rules as promised. Additive: two empty columns on
-- ad_sales and one new private table with one index. No existing row, constraint or index
-- changes, nothing references residents, and no fee-credit table is named.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- When the city marked a counted payment's month as owed back in full: a take-down, a
-- withdrawal after payment, or the owner's Refund due. A payment that buys no month is owed
-- back from the start and needs no time here.
ALTER TABLE ad_sales ADD COLUMN IF NOT EXISTS refund_due_at TIMESTAMPTZ;
-- When Check PayPal found PayPal saying this payment was refunded in full, for a refund whose
-- own notice never arrived. It ends the payment's month like that notice would have.
ALTER TABLE ad_sales ADD COLUMN IF NOT EXISTS found_refunded_at TIMESTAMPTZ;

-- Each PayPal dispute about a payment, with PayPal's latest word on it. A dispute can arrive
-- before its payment is known, so sale_id references nothing; it applies once that payment
-- arrives in the same PayPal environment.
CREATE TABLE IF NOT EXISTS ad_disputes (
  dispute_id TEXT NOT NULL CONSTRAINT ad_disputes_id CHECK (dispute_id ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,254}$'),
  sale_id TEXT NOT NULL CONSTRAINT ad_disputes_sale CHECK (sale_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  paypal_environment TEXT NOT NULL CONSTRAINT ad_disputes_environment CHECK (paypal_environment IN ('sandbox', 'live')),
  -- open: not decided; won: decided for the seller or closed by the buyer; lost: decided for the buyer.
  state TEXT NOT NULL CONSTRAINT ad_disputes_state CHECK (state IN ('open', 'won', 'lost')),
  outcome TEXT CONSTRAINT ad_disputes_outcome CHECK (outcome ~ '^[A-Z0-9_]{1,64}$'),
  -- PayPal's own update time: an older word on the dispute never undoes a newer one.
  paypal_updated_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (dispute_id, sale_id)
);

CREATE INDEX IF NOT EXISTS ad_disputes_sale_idx ON ad_disputes (sale_id);

COMMIT;
