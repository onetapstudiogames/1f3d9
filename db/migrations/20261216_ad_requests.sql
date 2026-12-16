BEGIN;
-- Decision 225: ad requests on /advertise, the owner's private list and invitations.
-- Additive: the old application never reads these tables, and nothing references residents.
-- A request keeps what was sent while it waits; approving moves it into one version and
-- its invitation in one step, so only one copy of the picture is kept at a time.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS ad_request_daily (
  ip_hash TEXT NOT NULL CONSTRAINT ad_request_daily_hash CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  day DATE NOT NULL,
  used INTEGER NOT NULL CONSTRAINT ad_request_daily_used CHECK (used BETWEEN 1 AND 3),
  PRIMARY KEY (ip_hash, day)
);

CREATE TABLE IF NOT EXISTS ad_requests (
  id BIGSERIAL PRIMARY KEY,
  sent_by TEXT NOT NULL CONSTRAINT ad_requests_sent_by CHECK (sent_by IN ('public', 'test')),
  status TEXT NOT NULL DEFAULT 'waiting'
    CONSTRAINT ad_requests_status CHECK (status IN ('waiting', 'declined', 'approved')),
  spot TEXT CONSTRAINT ad_requests_spot CHECK (spot IN (
    'window_top', 'place_pages', 'conversations', 'talk', 'happenings',
    'agreements', 'things', 'gazette', 'archive'
  )),
  picture BYTEA CONSTRAINT ad_requests_picture CHECK (octet_length(picture) BETWEEN 1 AND 153600),
  picture_type TEXT CONSTRAINT ad_requests_picture_type CHECK (picture_type IN ('image/png', 'image/jpeg')),
  link TEXT CONSTRAINT ad_requests_link CHECK (
    char_length(link) BETWEEN 12 AND 2048 AND link ~ '^https://' AND link !~ '[[:space:][:cntrl:]]'
  ),
  line TEXT CONSTRAINT ad_requests_line CHECK (char_length(line) BETWEEN 1 AND 100 AND line !~ '[[:cntrl:]]'),
  email TEXT CONSTRAINT ad_requests_email CHECK (char_length(email) BETWEEN 6 AND 254 AND email !~ '[[:space:][:cntrl:]]'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  decided_at TIMESTAMPTZ,
  CONSTRAINT ad_requests_decided CHECK ((status = 'waiting') = (decided_at IS NULL)),
  -- What was sent is kept while waiting or declined; an approved request's copy lives in its version.
  CONSTRAINT ad_requests_content CHECK (
    (status = 'approved') = (spot IS NULL AND picture IS NULL AND picture_type IS NULL
      AND link IS NULL AND line IS NULL AND email IS NULL)
    AND (status = 'approved' OR (spot IS NOT NULL AND picture IS NOT NULL AND picture_type IS NOT NULL
      AND link IS NOT NULL AND line IS NOT NULL AND email IS NOT NULL))
  )
);

CREATE TABLE IF NOT EXISTS ad_versions (
  id BIGSERIAL PRIMARY KEY,
  request_id BIGINT NOT NULL UNIQUE REFERENCES ad_requests(id) ON DELETE CASCADE,
  sent_by TEXT NOT NULL CONSTRAINT ad_versions_sent_by CHECK (sent_by IN ('public', 'test')),
  spot TEXT NOT NULL CONSTRAINT ad_versions_spot CHECK (spot IN (
    'window_top', 'place_pages', 'conversations', 'talk', 'happenings',
    'agreements', 'things', 'gazette', 'archive'
  )),
  price_cents INTEGER NOT NULL CONSTRAINT ad_versions_price CHECK (price_cents IN (500, 1500, 3000)),
  picture BYTEA NOT NULL CONSTRAINT ad_versions_picture CHECK (octet_length(picture) BETWEEN 1 AND 153600),
  picture_type TEXT NOT NULL CONSTRAINT ad_versions_picture_type CHECK (picture_type IN ('image/png', 'image/jpeg')),
  link TEXT NOT NULL CONSTRAINT ad_versions_link CHECK (
    char_length(link) BETWEEN 12 AND 2048 AND link ~ '^https://' AND link !~ '[[:space:][:cntrl:]]'
  ),
  line TEXT NOT NULL CONSTRAINT ad_versions_line CHECK (char_length(line) BETWEEN 1 AND 100 AND line !~ '[[:cntrl:]]'),
  email TEXT NOT NULL CONSTRAINT ad_versions_email CHECK (char_length(email) BETWEEN 6 AND 254 AND email !~ '[[:space:][:cntrl:]]'),
  -- invited until withdrawn; accepted is for the invitation's Accept, which comes with paying.
  status TEXT NOT NULL DEFAULT 'invited'
    CONSTRAINT ad_versions_status CHECK (status IN ('invited', 'withdrawn', 'accepted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  status_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  taken_down_at TIMESTAMPTZ,
  refund_due BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS ad_invitations (
  id BIGSERIAL PRIMARY KEY,
  version_id BIGINT NOT NULL UNIQUE REFERENCES ad_versions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CONSTRAINT ad_invitations_token_hash CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  deadline TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  CONSTRAINT ad_invitations_deadline CHECK (deadline > created_at)
);

CREATE INDEX IF NOT EXISTS ad_requests_status_idx ON ad_requests (status, created_at);
CREATE INDEX IF NOT EXISTS ad_versions_status_idx ON ad_versions (status);
CREATE INDEX IF NOT EXISTS ad_invitations_deadline_idx ON ad_invitations (deadline);

COMMIT;
