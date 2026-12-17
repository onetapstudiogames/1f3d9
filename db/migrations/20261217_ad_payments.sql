BEGIN;
-- Decision 225: paying for an ad with PayPal monthly billing on the ads' own PayPal app.
-- Additive: the old application never reads these tables, nothing references residents,
-- and no fee-credit table is named. Payment records reference ad versions with RESTRICT,
-- so deleting a version can never silently delete a payment record.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- One PayPal plan per price per PayPal environment, made once by founder #1's setup action
-- and never changed in place.
CREATE TABLE IF NOT EXISTS ad_paypal_plans (
  paypal_environment TEXT NOT NULL CONSTRAINT ad_paypal_plans_environment CHECK (paypal_environment IN ('sandbox', 'live')),
  price_cents INTEGER NOT NULL CONSTRAINT ad_paypal_plans_price CHECK (price_cents IN (500, 1500, 3000)),
  product_id TEXT NOT NULL CONSTRAINT ad_paypal_plans_product CHECK (product_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  plan_id TEXT NOT NULL UNIQUE CONSTRAINT ad_paypal_plans_plan CHECK (plan_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  -- True once the setup action read the plan back from PayPal exactly as an ad plan must be;
  -- Accept offers only a plan that read back right.
  checked_ok BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (paypal_environment, price_cents)
);

-- Each Accept: saved with its own PayPal request id before PayPal is called.
CREATE TABLE IF NOT EXISTS ad_checkout_attempts (
  id BIGSERIAL PRIMARY KEY,
  version_id BIGINT NOT NULL REFERENCES ad_versions(id) ON DELETE CASCADE,
  paypal_environment TEXT NOT NULL CONSTRAINT ad_checkout_attempts_environment CHECK (paypal_environment IN ('sandbox', 'live')),
  plan_id TEXT NOT NULL CONSTRAINT ad_checkout_attempts_plan CHECK (plan_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  paypal_request_id TEXT NOT NULL UNIQUE CONSTRAINT ad_checkout_attempts_request CHECK (paypal_request_id ~ '^ad-checkout-[0-9a-f]{32}$'),
  -- pending: saved, PayPal's answer not yet saved; created: its subscription is saved;
  -- abandoned: a definite PayPal refusal of its first send, no subscription found after 72
  -- hours, or billing PayPal cancelled or ended before any payment.
  state TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT ad_checkout_attempts_state CHECK (state IN ('pending', 'created', 'abandoned')),
  subscription_id TEXT UNIQUE CONSTRAINT ad_checkout_attempts_subscription CHECK (subscription_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  approval_url TEXT CONSTRAINT ad_checkout_attempts_approval CHECK (
    char_length(approval_url) <= 2048 AND approval_url ~ '^https://www\.(sandbox\.)?paypal\.com/' AND approval_url !~ '[[:space:][:cntrl:]]'
  ),
  -- When this checkout was first sent to PayPal: a refusal of a later send keeps its request id.
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ad_checkout_attempts_created CHECK (state = 'abandoned' OR (state = 'created') = (subscription_id IS NOT NULL))
);

-- The PayPal subscriptions this city made for an ad version.
CREATE TABLE IF NOT EXISTS ad_subscriptions (
  subscription_id TEXT PRIMARY KEY CONSTRAINT ad_subscriptions_id CHECK (subscription_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  version_id BIGINT NOT NULL REFERENCES ad_versions(id) ON DELETE RESTRICT,
  paypal_environment TEXT NOT NULL CONSTRAINT ad_subscriptions_environment CHECK (paypal_environment IN ('sandbox', 'live')),
  plan_id TEXT NOT NULL CONSTRAINT ad_subscriptions_plan CHECK (plan_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  state TEXT NOT NULL DEFAULT 'approval_pending'
    CONSTRAINT ad_subscriptions_state CHECK (state IN ('approval_pending', 'active', 'suspended', 'cancelled', 'expired')),
  -- wanted: the city must cancel this billing; done: PayPal confirmed it; failed: the call failed.
  cancel_state TEXT NOT NULL DEFAULT 'none'
    CONSTRAINT ad_subscriptions_cancel CHECK (cancel_state IN ('none', 'wanted', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- Each PayPal sale once. A counted sale covers one month; an uncounted one is Refund due.
CREATE TABLE IF NOT EXISTS ad_sales (
  sale_id TEXT PRIMARY KEY CONSTRAINT ad_sales_id CHECK (sale_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  subscription_id TEXT NOT NULL REFERENCES ad_subscriptions(subscription_id) ON DELETE RESTRICT,
  amount_cents INTEGER NOT NULL CONSTRAINT ad_sales_amount CHECK (amount_cents IN (500, 1500, 3000)),
  currency TEXT NOT NULL CONSTRAINT ad_sales_currency CHECK (currency = 'USD'),
  sale_at TIMESTAMPTZ NOT NULL,
  counted BOOLEAN NOT NULL,
  covered_from TIMESTAMPTZ,
  covered_to TIMESTAMPTZ,
  -- A full refund or a reversal ends the month it bought at this time.
  ended_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ad_sales_covered CHECK (
    counted = (covered_from IS NOT NULL AND covered_to IS NOT NULL)
    AND (covered_from IS NULL) = (covered_to IS NULL)
    AND (covered_to IS NULL OR covered_to > covered_from)
  )
);

-- Every verified PayPal notice the ad listener acted on, once per PayPal event id.
CREATE TABLE IF NOT EXISTS ad_money_events (
  event_id TEXT PRIMARY KEY CONSTRAINT ad_money_events_id CHECK (event_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  paypal_environment TEXT NOT NULL CONSTRAINT ad_money_events_environment CHECK (paypal_environment IN ('sandbox', 'live')),
  event_type TEXT NOT NULL CONSTRAINT ad_money_events_type CHECK (event_type ~ '^[A-Z][A-Z0-9._-]{2,127}$'),
  kind TEXT NOT NULL CONSTRAINT ad_money_events_kind CHECK (kind IN ('sale', 'refund', 'reversal', 'subscription', 'other')),
  sale_id TEXT CONSTRAINT ad_money_events_sale CHECK (sale_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  -- The refund's own PayPal id (one refund counts once), or the subscription's for its notices.
  resource_id TEXT CONSTRAINT ad_money_events_resource CHECK (resource_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  amount_cents INTEGER CONSTRAINT ad_money_events_amount CHECK (amount_cents >= 0),
  -- A refund or reversal that arrives before its sale waits here until the sale arrives.
  held BOOLEAN NOT NULL DEFAULT false,
  occurred_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ad_money_events_shape CHECK (
    (kind IN ('subscription', 'other')) = (sale_id IS NULL)
    AND (kind IN ('subscription', 'other') OR amount_cents IS NOT NULL)
    AND (NOT held OR kind IN ('refund', 'reversal'))
    AND (kind <> 'subscription' OR (resource_id IS NOT NULL AND occurred_at IS NOT NULL))
  )
);

-- One open checkout per version and environment, and one live subscription per version.
CREATE UNIQUE INDEX IF NOT EXISTS ad_checkout_attempts_one_open
  ON ad_checkout_attempts (version_id, paypal_environment) WHERE state IN ('pending', 'created');
CREATE UNIQUE INDEX IF NOT EXISTS ad_subscriptions_one_live
  ON ad_subscriptions (version_id) WHERE state IN ('approval_pending', 'active', 'suspended');
CREATE INDEX IF NOT EXISTS ad_sales_subscription_idx ON ad_sales (subscription_id, covered_to);
CREATE INDEX IF NOT EXISTS ad_money_events_held_idx ON ad_money_events (sale_id) WHERE held;

COMMIT;
