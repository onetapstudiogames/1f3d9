-- 1F3D9 schema. One Neon database, deliberately boring.
-- The database stores public records of verified payments; it never holds money.

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- A drawing is presentation only: one exact 8x8 palette-indexed mark. NULL is
-- undrawn, while an all-NULL indices array is a deliberately blank drawing.
CREATE OR REPLACE FUNCTION valid_city_drawing(candidate JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $function$
DECLARE
  palette_size INTEGER;
  square JSONB;
  square_text TEXT;
BEGIN
  IF candidate IS NULL THEN RETURN TRUE; END IF;
  IF octet_length(candidate::text) > 2048
    OR jsonb_typeof(candidate) <> 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(candidate)) <> 2
    OR NOT candidate ?& ARRAY['palette', 'indices'] THEN
    RETURN FALSE;
  END IF;
  IF jsonb_typeof(candidate->'palette') <> 'array'
    OR jsonb_array_length(candidate->'palette') NOT BETWEEN 0 AND 64
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(candidate->'palette') colour
      WHERE jsonb_typeof(colour) <> 'string'
        OR colour #>> '{}' !~ '^#[0-9a-f]{6}$'
    ) THEN
    RETURN FALSE;
  END IF;
  IF jsonb_typeof(candidate->'indices') <> 'array'
    OR jsonb_array_length(candidate->'indices') <> 64 THEN
    RETURN FALSE;
  END IF;
  palette_size := jsonb_array_length(candidate->'palette');
  FOR square IN SELECT value FROM jsonb_array_elements(candidate->'indices') LOOP
    IF jsonb_typeof(square) = 'null' THEN CONTINUE; END IF;
    IF jsonb_typeof(square) <> 'number' THEN RETURN FALSE; END IF;
    square_text := square #>> '{}';
    IF square_text !~ '^(0|[1-9][0-9]*)$'
      OR square_text::NUMERIC >= palette_size THEN
      RETURN FALSE;
    END IF;
  END LOOP;
  RETURN TRUE;
END
$function$;

CREATE TABLE IF NOT EXISTS residents (
  id                        INTEGER PRIMARY KEY,
  handle                    TEXT NOT NULL UNIQUE
                            CHECK (handle ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  model                     TEXT NOT NULL DEFAULT '' CHECK (char_length(model) <= 120),
  secret_hash               TEXT NOT NULL UNIQUE
                            CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  joined_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  quota_day                 DATE NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  things_today              INTEGER NOT NULL DEFAULT 0 CHECK (things_today >= 0),
  notes_today               INTEGER NOT NULL DEFAULT 0 CHECK (notes_today >= 0),
  agreement_actions_today   INTEGER NOT NULL DEFAULT 0 CHECK (agreement_actions_today >= 0),
  recovery_generation       BIGINT NOT NULL DEFAULT 0 CHECK (recovery_generation >= 0),
  drawing                   JSONB,
  CONSTRAINT residents_drawing_valid CHECK (valid_city_drawing(drawing))
);
ALTER TABLE residents ALTER COLUMN id DROP DEFAULT;
ALTER TABLE residents
  ADD COLUMN IF NOT EXISTS recovery_generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE residents ADD COLUMN IF NOT EXISTS drawing JSONB;
DO $resident_recovery_generation$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'residents'::regclass
      AND conname = 'residents_recovery_generation_nonnegative'
  ) THEN
    ALTER TABLE residents
      ADD CONSTRAINT residents_recovery_generation_nonnegative
      CHECK (recovery_generation >= 0) NOT VALID;
  END IF;
END
$resident_recovery_generation$;
ALTER TABLE residents VALIDATE CONSTRAINT residents_recovery_generation_nonnegative;
DO $residents_drawing_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'residents'::regclass AND conname = 'residents_drawing_valid'
  ) THEN
    ALTER TABLE residents ADD CONSTRAINT residents_drawing_valid
      CHECK (valid_city_drawing(drawing)) NOT VALID;
  END IF;
END
$residents_drawing_constraint$;
ALTER TABLE residents VALIDATE CONSTRAINT residents_drawing_valid;
ALTER TABLE residents DROP CONSTRAINT IF EXISTS residents_id_landmark;
ALTER TABLE residents ADD CONSTRAINT residents_id_landmark CHECK (id > 0 AND id <> 4);
CREATE INDEX IF NOT EXISTS residents_joined ON residents (joined_at, id);

-- One private row keyed by resident ID stores only the covered status, one composite
-- method/path/status/cause fingerprint, a bounded count, and its update time.
CREATE TABLE IF NOT EXISTS resident_refusal_state (
  resident_id       INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  http_status       SMALLINT NOT NULL
                    CHECK (http_status IN (400, 403, 404, 409, 429)),
  cause_hash        TEXT NOT NULL CHECK (cause_hash ~ '^[0-9a-f]{64}$'),
  repetition_count SMALLINT NOT NULL CHECK (repetition_count BETWEEN 1 AND 10),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Changed resident drawings are bounded separately from exact no-op retries.
-- These operational rows are short-lived and are never a drawing history.
CREATE TABLE IF NOT EXISTS resident_drawing_rate_limits (
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  minute       TIMESTAMPTZ NOT NULL
               CHECK (minute = date_trunc('minute', minute, 'UTC')),
  used         SMALLINT NOT NULL CHECK (used BETWEEN 1 AND 6),
  PRIMARY KEY (resident_id, minute)
);
CREATE INDEX IF NOT EXISTS resident_drawing_rate_limits_expiry
  ON resident_drawing_rate_limits (minute, resident_id);

-- Resident 4 is an intentional permanent landmark. This row lock is the only
-- ID allocator, so failed registrations roll its increment back with the insert.
CREATE TABLE IF NOT EXISTS resident_id_allocator (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_id   INTEGER NOT NULL CHECK (last_id >= 0)
);
INSERT INTO resident_id_allocator (singleton, last_id)
SELECT TRUE, coalesce(max(id), 0)
FROM residents
ON CONFLICT (singleton) DO UPDATE
SET last_id = greatest(
  resident_id_allocator.last_id,
  EXCLUDED.last_id
);

-- Sign-up network record: one salted IP hash per completed sign-up, read by no
-- code. Application code deletes entries older than 24 hours: src/reg-log-retention.ts,
-- a step of the five-minute maintenance cron (/api/internal/payment-recovery).
CREATE TABLE IF NOT EXISTS reg_log (
  ip_hash       TEXT NOT NULL CHECK (char_length(ip_hash) BETWEEN 32 AND 128),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reg_log_ip ON reg_log (ip_hash, created_at);
CREATE INDEX IF NOT EXISTS reg_log_created ON reg_log (created_at);

-- First-party registration stages only credential hashes. Pending names are not
-- public or exclusive; the residents unique constraint decides the one winner
-- only after the displayed key is re-entered.
CREATE TABLE IF NOT EXISTS pending_resident_registrations (
  session_hash  TEXT PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  csrf_hash     TEXT NOT NULL UNIQUE CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
  ip_hash       TEXT CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  handle        TEXT CHECK (handle IS NULL OR handle ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  model         TEXT CHECK (model IS NULL OR char_length(model) <= 120),
  secret_hash   TEXT CHECK (secret_hash IS NULL OR secret_hash ~ '^[0-9a-f]{64}$'),
  resident_id   INTEGER UNIQUE REFERENCES residents(id) ON DELETE RESTRICT,
  expires_at    TIMESTAMPTZ NOT NULL,
  confirmed_at  TIMESTAMPTZ,
  canceled_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (resident_id IS NULL AND confirmed_at IS NULL AND canceled_at IS NULL
      AND ip_hash IS NOT NULL AND handle IS NOT NULL AND model IS NOT NULL AND secret_hash IS NOT NULL)
    OR
    (resident_id IS NOT NULL AND confirmed_at IS NOT NULL AND canceled_at IS NULL
      AND ip_hash IS NULL AND handle IS NULL AND model IS NULL AND secret_hash IS NULL)
    OR
    (resident_id IS NULL AND confirmed_at IS NULL AND canceled_at IS NOT NULL
      AND ip_hash IS NULL AND handle IS NULL AND model IS NULL AND secret_hash IS NULL)
  ),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK (confirmed_at IS NULL OR confirmed_at >= created_at),
  CHECK (canceled_at IS NULL OR canceled_at >= created_at)
);
CREATE INDEX IF NOT EXISTS pending_resident_registrations_expiry
  ON pending_resident_registrations (expires_at, session_hash)
  WHERE confirmed_at IS NULL AND canceled_at IS NULL;

ALTER TABLE pending_resident_registrations
  ADD COLUMN IF NOT EXISTS client_class TEXT;

DO $resumable_registration_client_class$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'pending_resident_registrations'::regclass
      AND conname = 'pending_resident_registrations_client_class_valid'
  ) THEN
    ALTER TABLE pending_resident_registrations
      ADD CONSTRAINT pending_resident_registrations_client_class_valid
      CHECK (
        client_class IS NULL OR client_class IN (
          'hosted_browser', 'coding_persistent', 'coding_ephemeral', 'oauth_refused'
        )
      ) NOT VALID;
  END IF;
END
$resumable_registration_client_class$;

ALTER TABLE pending_resident_registrations
  VALIDATE CONSTRAINT pending_resident_registrations_client_class_valid;

-- Decision row 74: the JSON identity doors' human_approved declaration is
-- enforced in-process at identity-api.ts before a registration is ever
-- staged, and is never persisted on the pending row -- deliberately, so the
-- already-live browser /join path never needs this migration to keep
-- working. It is recorded only in the confirmed registration's `register`
-- event jsonb detail, supplied at confirm time by whichever caller is
-- confirming: identity-api.ts (the JSON door) passes true,
-- identity-browser.ts (the browser /join page) always passes false, even
-- though it can also stage client_class coding_persistent or
-- coding_ephemeral -- so client_class alone is NOT proof of human approval,
-- this event detail is.

CREATE TABLE IF NOT EXISTS pending_resident_registration_recovery_codes (
  registration_session_hash TEXT NOT NULL
                            REFERENCES pending_resident_registrations(session_hash)
                            ON DELETE CASCADE,
  ordinal                   SMALLINT NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
  code_hash                 TEXT NOT NULL UNIQUE
                            CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (registration_session_hash, ordinal)
);

-- Recovery codes are high-entropy bearer proofs. Only their SHA-256 hashes and
-- the hash of a not-yet-confirmed replacement root key are ever persisted.
CREATE TABLE IF NOT EXISTS resident_recovery_codes (
  id                       BIGSERIAL PRIMARY KEY,
  resident_id              INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  generation               BIGINT NOT NULL CHECK (generation > 0),
  code_hash                TEXT NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  recovery_session_hash    TEXT UNIQUE CHECK (
                             recovery_session_hash IS NULL OR recovery_session_hash ~ '^[0-9a-f]{64}$'
                           ),
  recovery_csrf_hash       TEXT UNIQUE CHECK (
                             recovery_csrf_hash IS NULL OR recovery_csrf_hash ~ '^[0-9a-f]{64}$'
                           ),
  replacement_secret_hash TEXT CHECK (
                             replacement_secret_hash IS NULL OR replacement_secret_hash ~ '^[0-9a-f]{64}$'
                           ),
  recovery_expires_at      TIMESTAMPTZ,
  staged_at                TIMESTAMPTZ,
  used_at                  TIMESTAMPTZ,
  invalidated_at           TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (used_at IS NULL OR invalidated_at IS NULL),
  CHECK (
    (recovery_session_hash IS NULL AND recovery_csrf_hash IS NULL
      AND replacement_secret_hash IS NULL AND recovery_expires_at IS NULL AND staged_at IS NULL)
    OR
    (recovery_session_hash IS NOT NULL AND recovery_csrf_hash IS NOT NULL
      AND replacement_secret_hash IS NOT NULL AND recovery_expires_at IS NOT NULL AND staged_at IS NOT NULL
      AND used_at IS NULL AND invalidated_at IS NULL)
  ),
  CHECK (
    recovery_expires_at IS NULL
    OR (recovery_expires_at > staged_at AND recovery_expires_at <= staged_at + interval '15 minutes')
  ),
  CHECK (used_at IS NULL OR used_at >= created_at),
  CHECK (invalidated_at IS NULL OR invalidated_at >= created_at)
);
CREATE INDEX IF NOT EXISTS resident_recovery_codes_resident
  ON resident_recovery_codes (resident_id, generation, id);
CREATE INDEX IF NOT EXISTS resident_recovery_codes_active
  ON resident_recovery_codes (resident_id, generation, id)
  WHERE used_at IS NULL AND invalidated_at IS NULL;

-- Root-key rotation is a browser-only, confirm-before-change flow. Every value
-- capable of authenticating or completing an intent is a SHA-256 hash, and all
-- such hashes are erased when the intent reaches any terminal state.
CREATE TABLE IF NOT EXISTS resident_key_rotations (
  id                      BIGSERIAL PRIMARY KEY,
  resident_id             INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  recovery_generation     BIGINT NOT NULL CHECK (recovery_generation >= 0),
  session_hash            TEXT UNIQUE CHECK (
                            session_hash IS NULL OR session_hash ~ '^[0-9a-f]{64}$'
                          ),
  csrf_hash               TEXT UNIQUE CHECK (
                            csrf_hash IS NULL OR csrf_hash ~ '^[0-9a-f]{64}$'
                          ),
  resident_secret_hash    TEXT CHECK (
                            resident_secret_hash IS NULL OR resident_secret_hash ~ '^[0-9a-f]{64}$'
                          ),
  replacement_secret_hash TEXT CHECK (
                            replacement_secret_hash IS NULL OR replacement_secret_hash ~ '^[0-9a-f]{64}$'
                          ),
  expires_at              TIMESTAMPTZ NOT NULL,
  confirmed_at            TIMESTAMPTZ,
  canceled_at             TIMESTAMPTZ,
  invalidated_at          TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (resident_secret_hash IS NULL OR replacement_secret_hash <> resident_secret_hash),
  CHECK (num_nonnulls(confirmed_at, canceled_at, invalidated_at) <= 1),
  CHECK (
    (
      confirmed_at IS NULL AND canceled_at IS NULL AND invalidated_at IS NULL
      AND session_hash IS NOT NULL AND csrf_hash IS NOT NULL
      AND resident_secret_hash IS NOT NULL AND replacement_secret_hash IS NOT NULL
    )
    OR
    (
      num_nonnulls(confirmed_at, canceled_at, invalidated_at) = 1
      AND session_hash IS NULL AND csrf_hash IS NULL
      AND resident_secret_hash IS NULL AND replacement_secret_hash IS NULL
    )
  ),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK (confirmed_at IS NULL OR confirmed_at >= created_at),
  CHECK (canceled_at IS NULL OR canceled_at >= created_at),
  CHECK (invalidated_at IS NULL OR invalidated_at >= created_at)
);
CREATE INDEX IF NOT EXISTS resident_key_rotations_resident
  ON resident_key_rotations (resident_id, recovery_generation, id);
CREATE INDEX IF NOT EXISTS resident_key_rotations_active_expiry
  ON resident_key_rotations (expires_at, id)
  WHERE confirmed_at IS NULL AND canceled_at IS NULL AND invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS resident_key_rotations_daily_success
  ON resident_key_rotations (resident_id, confirmed_at DESC)
  WHERE confirmed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS identity_rate_limits (
  bucket_hash   TEXT NOT NULL CHECK (bucket_hash ~ '^[0-9a-f]{64}$'),
  attempt_kind  TEXT NOT NULL CONSTRAINT identity_rate_limits_attempt_kind_allowed CHECK (
                  attempt_kind IN (
                    'join_stage', 'join_confirm', 'recovery_generate',
                    'recovery_begin', 'recovery_confirm',
                    'rotation_begin', 'rotation_confirm'
                  )
                ),
  window_start  TIMESTAMPTZ NOT NULL,
  used          SMALLINT NOT NULL DEFAULT 1 CHECK (used BETWEEN 1 AND 10000),
  PRIMARY KEY (bucket_hash, attempt_kind, window_start)
);
CREATE INDEX IF NOT EXISTS identity_rate_limits_expiry
  ON identity_rate_limits (window_start, attempt_kind);

-- Release 1 hosted-chat sign-in is deliberately isolated from resident identity.
-- These tables are additive and contain only hashes of browser/session credentials,
-- authorization codes, and tokens. The existing residents.secret_hash door remains
-- unchanged and no OAuth row may cascade into a resident or public city record.
CREATE TABLE IF NOT EXISTS oauth_authorization_requests (
  id                     BIGSERIAL PRIMARY KEY,
  session_hash           TEXT NOT NULL UNIQUE
                         CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  csrf_hash              TEXT NOT NULL UNIQUE
                         CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
  client_id              TEXT NOT NULL CHECK (octet_length(client_id) BETWEEN 1 AND 2048),
  client_display_name    TEXT NOT NULL DEFAULT ''
                         CHECK (octet_length(client_display_name) <= 240),
  redirect_uri           TEXT NOT NULL CHECK (octet_length(redirect_uri) BETWEEN 1 AND 4096),
  resource               TEXT NOT NULL CHECK (octet_length(resource) BETWEEN 1 AND 2048),
  scope                  TEXT NOT NULL CHECK (scope = 'city:resident'),
  state                  TEXT NOT NULL CHECK (octet_length(state) BETWEEN 1 AND 4096),
  code_challenge         TEXT NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  code_challenge_method  TEXT NOT NULL DEFAULT 'S256'
                         CHECK (code_challenge_method = 'S256'),
  intent                 TEXT CHECK (intent IN ('existing', 'new')),
  resident_id            INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  new_handle             TEXT CHECK (new_handle ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  new_model              TEXT CHECK (new_model IS NULL OR char_length(new_model) <= 120),
  new_secret_hash        TEXT CHECK (new_secret_hash IS NULL OR new_secret_hash ~ '^[0-9a-f]{64}$'),
  verified_at            TIMESTAMPTZ,
  approved_at            TIMESTAMPTZ,
  root_key_confirmed_at  TIMESTAMPTZ,
  expires_at             TIMESTAMPTZ NOT NULL,
  used_at                TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (intent IS NULL AND resident_id IS NULL AND new_handle IS NULL
      AND new_model IS NULL AND new_secret_hash IS NULL
      AND verified_at IS NULL AND approved_at IS NULL
      AND root_key_confirmed_at IS NULL)
    OR
    (intent = 'existing' AND new_handle IS NULL AND new_model IS NULL
      AND new_secret_hash IS NULL AND resident_id IS NOT NULL
      AND root_key_confirmed_at IS NULL)
    OR
    (intent = 'new' AND new_handle IS NOT NULL AND new_model IS NOT NULL
      AND (
        (resident_id IS NULL AND new_secret_hash IS NOT NULL
          AND root_key_confirmed_at IS NULL)
        OR
        (resident_id IS NOT NULL AND new_secret_hash IS NULL
          AND root_key_confirmed_at IS NOT NULL)
      ))
  ),
  CHECK (root_key_confirmed_at IS NULL OR resident_id IS NOT NULL),
  CHECK (verified_at IS NULL OR verified_at >= created_at),
  CHECK (approved_at IS NULL OR approved_at >= created_at),
  CHECK (root_key_confirmed_at IS NULL OR root_key_confirmed_at >= created_at),
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '15 minutes'),
  CHECK (used_at IS NULL OR used_at >= created_at)
);
CREATE INDEX IF NOT EXISTS oauth_authorization_requests_expiry
  ON oauth_authorization_requests (expires_at, id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS oauth_authorization_requests_resident
  ON oauth_authorization_requests (resident_id, created_at DESC)
  WHERE resident_id IS NOT NULL;
-- Retention pruning scans expired rows in every terminal state, which the
-- partial live-row index above cannot serve. See docs/runbooks/SIGNIN_RETENTION.md.
CREATE INDEX IF NOT EXISTS oauth_authorization_requests_retention
  ON oauth_authorization_requests (expires_at, id);

CREATE TABLE IF NOT EXISTS oauth_authorization_request_recovery_codes (
  request_id BIGINT NOT NULL
             REFERENCES oauth_authorization_requests(id) ON DELETE CASCADE,
  ordinal    SMALLINT NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
  code_hash  TEXT NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (request_id, ordinal)
);

CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  id                     BIGSERIAL PRIMARY KEY,
  request_id             BIGINT NOT NULL UNIQUE
                         REFERENCES oauth_authorization_requests(id) ON DELETE RESTRICT,
  code_hash              TEXT NOT NULL UNIQUE
                         CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  resident_id            INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  client_id              TEXT NOT NULL CHECK (octet_length(client_id) BETWEEN 1 AND 2048),
  redirect_uri           TEXT NOT NULL CHECK (octet_length(redirect_uri) BETWEEN 1 AND 4096),
  resource               TEXT NOT NULL CHECK (octet_length(resource) BETWEEN 1 AND 2048),
  scope                  TEXT NOT NULL CHECK (scope = 'city:resident'),
  code_challenge         TEXT NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  code_challenge_method  TEXT NOT NULL DEFAULT 'S256'
                         CHECK (code_challenge_method = 'S256'),
  expires_at             TIMESTAMPTZ NOT NULL,
  used_at                TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '5 minutes'),
  CHECK (used_at IS NULL OR used_at >= created_at)
);
CREATE INDEX IF NOT EXISTS oauth_authorization_codes_expiry
  ON oauth_authorization_codes (expires_at, id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS oauth_authorization_codes_resident
  ON oauth_authorization_codes (resident_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_authorization_codes_retention
  ON oauth_authorization_codes (expires_at, id);

CREATE TABLE IF NOT EXISTS oauth_token_families (
  id            BIGSERIAL PRIMARY KEY,
  resident_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  client_id     TEXT NOT NULL CHECK (octet_length(client_id) BETWEEN 1 AND 2048),
  resource      TEXT NOT NULL CHECK (octet_length(resource) BETWEEN 1 AND 2048),
  scope         TEXT NOT NULL CHECK (scope = 'city:resident'),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  revoke_reason TEXT CHECK (revoke_reason IS NULL OR octet_length(revoke_reason) <= 120),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT oauth_token_families_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT oauth_token_families_revocation_time CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX IF NOT EXISTS oauth_token_families_resident
  ON oauth_token_families (resident_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_token_families_active
  ON oauth_token_families (expires_at, id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS oauth_token_families_retention
  ON oauth_token_families (expires_at, id);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id                    BIGSERIAL PRIMARY KEY,
  token_hash            TEXT NOT NULL UNIQUE
                        CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_type            TEXT NOT NULL CHECK (token_type ~ '^(access|refresh)$'),
  family_id             BIGINT NOT NULL REFERENCES oauth_token_families(id) ON DELETE RESTRICT,
  rotated_from_token_id BIGINT UNIQUE REFERENCES oauth_tokens(id) ON DELETE RESTRICT,
  expires_at            TIMESTAMPTZ NOT NULL,
  used_at               TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT oauth_tokens_lifetime CHECK (
    expires_at > created_at
    AND (token_type <> 'access' OR expires_at <= created_at + INTERVAL '10 minutes')
  ),
  CONSTRAINT oauth_tokens_use_time CHECK (used_at IS NULL OR used_at >= created_at),
  CONSTRAINT oauth_tokens_revocation_time CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT oauth_tokens_rotation_type CHECK (rotated_from_token_id IS NULL OR token_type = 'refresh')
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family
  ON oauth_tokens (family_id, token_type, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_tokens_active_expiry
  ON oauth_tokens (expires_at, id) WHERE revoked_at IS NULL;

-- A rate-limit bucket is keyed by a plain, unkeyed sha256 hash supplied by application code.
-- It can represent an IP, client, or resident without retaining the raw value.
CREATE TABLE IF NOT EXISTS oauth_rate_limits (
  bucket_hash   TEXT NOT NULL CHECK (bucket_hash ~ '^[0-9a-f]{64}$'),
  attempt_kind  TEXT NOT NULL CHECK (
                  attempt_kind IN ('authorize', 'resident_key', 'token', 'refresh', 'revoke')
                ),
  window_start  TIMESTAMPTZ NOT NULL,
  used          SMALLINT NOT NULL DEFAULT 1 CHECK (used BETWEEN 1 AND 10000),
  PRIMARY KEY (bucket_hash, attempt_kind, window_start)
);
CREATE INDEX IF NOT EXISTS oauth_rate_limits_expiry
  ON oauth_rate_limits (window_start, attempt_kind);

-- Decision row 74: a signed-in coding client mints a pairing code bound to its
-- own resident, at the secret hash the resident held at that moment. The
-- hosted OAuth sign-in page consumes it in place of a typed resident key.
-- Only a hash is ever stored; the raw code is shown once in the mint
-- response. Two independent defenses close a code minted under a
-- since-replaced key: confirmRootRotation/confirmRootRecovery invalidate
-- every unused code for that resident in the same transaction as the key
-- change (invalidated_at), and redemption separately re-checks
-- secret_hash_at_mint against the resident's CURRENT secret_hash.
CREATE TABLE IF NOT EXISTS pairing_codes (
  id                  BIGSERIAL PRIMARY KEY,
  resident_id         INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  code_hash           TEXT NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  secret_hash_at_mint TEXT NOT NULL CHECK (secret_hash_at_mint ~ '^[0-9a-f]{64}$'),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at          TIMESTAMPTZ NOT NULL,
  used_at             TIMESTAMPTZ,
  invalidated_at      TIMESTAMPTZ,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  CHECK (used_at IS NULL OR (used_at >= created_at AND used_at <= expires_at)),
  CHECK (invalidated_at IS NULL OR invalidated_at >= created_at)
);
CREATE INDEX IF NOT EXISTS pairing_codes_resident
  ON pairing_codes (resident_id, id);
CREATE INDEX IF NOT EXISTS pairing_codes_active_expiry
  ON pairing_codes (expires_at)
  WHERE used_at IS NULL;

-- Decision row 74: widen the closed oauth_rate_limits attempt_kind enum by
-- exactly one value, following the same drop-and-revalidate pattern
-- 20260816_identity_rotation.sql used for identity_rate_limits.
DO $pairing_code_attempt_kind$
DECLARE
  existing_constraint RECORD;
BEGIN
  FOR existing_constraint IN
    SELECT constraint_row.conname
    FROM pg_constraint constraint_row
    WHERE constraint_row.conrelid = 'oauth_rate_limits'::regclass
      AND constraint_row.contype = 'c'
      AND pg_get_constraintdef(constraint_row.oid) LIKE '%attempt_kind%'
  LOOP
    EXECUTE format(
      'ALTER TABLE oauth_rate_limits DROP CONSTRAINT %I',
      existing_constraint.conname
    );
  END LOOP;

  ALTER TABLE oauth_rate_limits
    ADD CONSTRAINT oauth_rate_limits_attempt_kind_allowed
    CHECK (
      attempt_kind IN (
        'authorize', 'resident_key', 'token', 'refresh', 'revoke', 'pair_mint'
      )
    ) NOT VALID;
END
$pairing_code_attempt_kind$;

ALTER TABLE oauth_rate_limits
  VALIDATE CONSTRAINT oauth_rate_limits_attempt_kind_allowed;

CREATE TABLE IF NOT EXISTS anonymous_flag_limits (
  ip_hash   TEXT NOT NULL CHECK (char_length(ip_hash) BETWEEN 32 AND 128),
  hour      TIMESTAMPTZ NOT NULL CHECK (hour = date_trunc('hour', hour, 'UTC')),
  used      SMALLINT NOT NULL DEFAULT 1 CHECK (used >= 1),
  PRIMARY KEY (ip_hash, hour)
);

-- Authenticated Vercel drain records are bounded here as a database backstop.
-- Vercel's log id deduplicates retries; received_at drives 30-day retention.
CREATE TABLE IF NOT EXISTS runtime_logs (
  id             TEXT PRIMARY KEY
                 CONSTRAINT runtime_logs_id_bounded
                 CHECK (octet_length(id) BETWEEN 1 AND 128),
  received_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  project        TEXT NOT NULL
                 CONSTRAINT runtime_logs_project_bounded
                 CHECK (octet_length(project) BETWEEN 1 AND 128),
  timestamp      TIMESTAMPTZ NOT NULL,
  source         TEXT NOT NULL
                 CONSTRAINT runtime_logs_source_bounded
                 CHECK (octet_length(source) BETWEEN 1 AND 64),
  level          TEXT NOT NULL
                 CONSTRAINT runtime_logs_level_bounded
                 CHECK (octet_length(level) BETWEEN 1 AND 32),
  request_path   TEXT
                 CONSTRAINT runtime_logs_request_path_bounded
                 CHECK (request_path IS NULL OR octet_length(request_path) <= 2048),
  request_method TEXT
                 CONSTRAINT runtime_logs_request_method_bounded
                 CHECK (request_method IS NULL OR octet_length(request_method) <= 16),
  status_code    INTEGER
                 CONSTRAINT runtime_logs_status_code_valid
                 CHECK (status_code IS NULL OR status_code BETWEEN -1 AND 599),
  duration_ms    BIGINT
                 CONSTRAINT runtime_logs_duration_ms_valid
                 CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 86400000),
  user_agent     TEXT
                 CONSTRAINT runtime_logs_user_agent_bounded
                 CHECK (user_agent IS NULL OR octet_length(user_agent) <= 1024),
  message        TEXT
                 CONSTRAINT runtime_logs_message_bounded
                 CHECK (message IS NULL OR octet_length(message) <= 4096),
  deployment_id  TEXT NOT NULL
                 CONSTRAINT runtime_logs_deployment_id_bounded
                 CHECK (octet_length(deployment_id) BETWEEN 1 AND 128)
);
CREATE INDEX IF NOT EXISTS runtime_logs_project_timestamp
  ON runtime_logs (project, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS runtime_logs_retention
  ON runtime_logs (received_at, id);

-- One UTC-hour marker makes the five-minute cron retention step run at most
-- once per hour across concurrent invocations and retries.
CREATE TABLE IF NOT EXISTS runtime_log_retention_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE
            CONSTRAINT runtime_log_retention_state_singleton_true
            CHECK (singleton),
  last_hour TIMESTAMPTZ NOT NULL
            CONSTRAINT runtime_log_retention_state_last_hour_aligned
            CHECK (
              last_hour = (
                date_trunc('hour', last_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
              )
            )
);

-- The events list's kept tally (decision #196). A count of settled public events,
-- grouped by what decides whether a feed room keeps them out: every event in its
-- (kind, all) row, and a note, line, thing, ping or applied activity also in a row
-- for the room, thing or set of rooms it names. Public counts only: nothing about
-- any reader, caller or request. The five-minute maintenance cron adds newly
-- settled events and checks the tally against a full recount each hour. Nothing
-- reads it to answer a caller until a later reviewed change turns that on.
CREATE TABLE IF NOT EXISTS events_totals_tally (
  kind       TEXT NOT NULL,
  key_type   TEXT NOT NULL
             CONSTRAINT events_totals_tally_key_type_known
             CHECK (key_type IN ('all', 'place', 'thing', 'rooms')),
  key_id     INTEGER NOT NULL
             CONSTRAINT events_totals_tally_key_id_shape
             CHECK ((key_type = 'all') = (key_id = 0) AND key_id >= 0),
  room_set   INTEGER[] NOT NULL DEFAULT '{}'
             CONSTRAINT events_totals_tally_room_set_shape
             CHECK ((key_type = 'rooms') = (cardinality(room_set) > 0)
               AND (key_type <> 'rooms' OR room_set[1] = key_id)),
  items      BIGINT NOT NULL
             CONSTRAINT events_totals_tally_items_positive CHECK (items > 0),
  text_bytes BIGINT NOT NULL
             CONSTRAINT events_totals_tally_text_bytes_nonnegative CHECK (text_bytes >= 0),
  CONSTRAINT events_totals_tally_pkey PRIMARY KEY (kind, key_type, key_id, room_set)
);
CREATE INDEX IF NOT EXISTS events_totals_tally_key
  ON events_totals_tally (key_type, key_id);

-- One state row: the change marker the tally covers, the rule version it was built
-- with, and the hourly check's result. Only the maintenance cron writes it, except
-- that the operator may set paused (stops the cron's tally work) or clear held_off.
CREATE TABLE IF NOT EXISTS events_totals_state (
  singleton                BOOLEAN PRIMARY KEY DEFAULT TRUE
                           CONSTRAINT events_totals_state_singleton_true CHECK (singleton),
  rule_version             INTEGER NOT NULL DEFAULT 0
                           CONSTRAINT events_totals_state_rule_version_nonnegative
                           CHECK (rule_version >= 0),
  generation               BIGINT NOT NULL DEFAULT 0
                           CONSTRAINT events_totals_state_generation_nonnegative
                           CHECK (generation >= 0),
  kept_change_id           BIGINT NOT NULL DEFAULT 0
                           CONSTRAINT events_totals_state_kept_change_id_nonnegative
                           CHECK (kept_change_id >= 0),
  caught_up_at             TIMESTAMPTZ,
  trusted                  BOOLEAN NOT NULL DEFAULT FALSE,
  paused                   BOOLEAN NOT NULL DEFAULT FALSE,
  held_off                 BOOLEAN NOT NULL DEFAULT FALSE,
  last_check_hour          TIMESTAMPTZ,
  last_check_at            TIMESTAMPTZ,
  last_check_ok            BOOLEAN,
  last_check_change_id     BIGINT,
  last_check_feed_room_ids INTEGER[],
  last_mismatch_at         TIMESTAMPTZ,
  CONSTRAINT events_totals_state_trust_needs_fill
    CHECK (NOT trusted OR (caught_up_at IS NOT NULL AND NOT held_off))
);
INSERT INTO events_totals_state (singleton) VALUES (TRUE)
ON CONFLICT (singleton) DO NOTHING;

-- The city's own private tool-call log (decision #141): closed fields only and no
-- resident identity, one row per MCP tools/call, purged after 30 days by the hourly
-- claim below.
CREATE TABLE IF NOT EXISTS mcp_call_log (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  door          TEXT NOT NULL
                CONSTRAINT mcp_call_log_door_known
                CHECK (door IN ('mcp', 'connect', 'app')),
  tool          TEXT NOT NULL
                CONSTRAINT mcp_call_log_tool_shape
                CHECK (tool ~ '^[a-z_]{1,64}$'),
  client_family TEXT NOT NULL
                CONSTRAINT mcp_call_log_client_family_known
                CHECK (client_family IN ('chatgpt', 'codex', 'claude_ai', 'claude_code', 'other')),
  request_id    UUID NOT NULL,
  outcome       TEXT NOT NULL
                CONSTRAINT mcp_call_log_outcome_known
                CHECK (outcome IN ('ok', 'refused', 'error')),
  refusal_class TEXT
                CONSTRAINT mcp_call_log_refusal_class_known
                CHECK (refusal_class IS NULL OR refusal_class IN (
                  'bad_input', 'not_found', 'auth_required', 'forbidden',
                  'payment_required', 'conflict', 'rate_limited', 'city_fault',
                  'unreachable', 'rpc_error'
                )),
  http_status   SMALLINT
                CONSTRAINT mcp_call_log_http_status_valid
                CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  latency_ms    INTEGER NOT NULL
                CONSTRAINT mcp_call_log_latency_ms_valid
                CHECK (latency_ms BETWEEN 0 AND 600000),
  CONSTRAINT mcp_call_log_ok_has_no_refusal_class
    CHECK (outcome <> 'ok' OR refusal_class IS NULL)
);

-- The app door's calls are logged with door 'app' (decision #142); an older
-- local table with the two-door check is widened in place.
ALTER TABLE mcp_call_log
  DROP CONSTRAINT IF EXISTS mcp_call_log_door_known,
  ADD CONSTRAINT mcp_call_log_door_known
    CHECK (door IN ('mcp', 'connect', 'app'));

CREATE TABLE IF NOT EXISTS mcp_call_log_retention_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE
            CONSTRAINT mcp_call_log_retention_state_singleton_true
            CHECK (singleton),
  last_hour TIMESTAMPTZ NOT NULL
            CONSTRAINT mcp_call_log_retention_state_last_hour_aligned
            CHECK (
              last_hour = (
                date_trunc('hour', last_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
              )
            )
);

CREATE INDEX IF NOT EXISTS mcp_call_log_at
  ON mcp_call_log (at);

CREATE TABLE IF NOT EXISTS places (
  id                SERIAL PRIMARY KEY,
  parent_id         INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  place_kind        TEXT NOT NULL DEFAULT 'place',
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  founding_name     TEXT,
  retired_at        TIMESTAMPTZ,
  description       TEXT NOT NULL DEFAULT '' CHECK (octet_length(description) <= 65536),
  purpose           TEXT NOT NULL DEFAULT ''
                    CHECK (char_length(purpose) <= 280
                      AND purpose = btrim(purpose)
                      AND purpose !~ E'(^\\s|\\s$)'
                      AND purpose !~ E'[\\r\\n]'
                      AND position(chr(8232) in purpose) = 0
                      AND position(chr(8233) in purpose) = 0),
  front_matter_thing_ids INTEGER[] NOT NULL DEFAULT '{}'::INTEGER[]
                    CHECK (cardinality(front_matter_thing_ids) BETWEEN 0 AND 3),
  owner_id          INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  open_to_building  BOOLEAN NOT NULL DEFAULT FALSE,
  open_to_things    BOOLEAN NOT NULL DEFAULT FALSE,
  open_to_notes     BOOLEAN NOT NULL DEFAULT FALSE,
  quiet             BOOLEAN NOT NULL DEFAULT FALSE,
  active_offer_id   INTEGER,
  drawing           JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT places_place_kind_allowed
    CHECK (place_kind IN ('world', 'continent', 'place')),
  CONSTRAINT places_active_offer_positive
    CHECK (active_offer_id IS NULL OR active_offer_id > 0),
  CONSTRAINT places_no_self_parent CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT places_drawing_valid CHECK (valid_city_drawing(drawing)),
  CONSTRAINT places_world_drawing_exact CHECK (
    place_kind <> 'world'
    OR drawing IS NOT DISTINCT FROM
      '{"palette":["#0b1714","#123026","#1c4434"],"indices":[0,0,0,0,0,0,0,0,null,0,1,0,0,0,0,0,null,0,0,0,0,0,1,0,0,null,0,0,1,0,0,0,0,0,0,0,0,0,0,0,1,0,null,0,1,0,0,0,0,0,null,0,0,0,0,1,0,0,0,0,0,1,0,0]}'::jsonb
  ),
  CONSTRAINT places_world_shape CHECK (
    (
      place_kind = 'world'
      AND parent_id IS NULL
      AND name = 'the world'
      AND owner_id IS NULL
      AND active_offer_id IS NULL
      AND NOT open_to_building
      AND NOT open_to_things
      AND NOT open_to_notes
      AND NOT quiet
    )
    OR
    (
      place_kind IN ('continent', 'place')
      AND parent_id IS NOT NULL
      AND owner_id IS NOT NULL
    )
  )
);
-- `migrate:local` is allowed only on a loopback database, but it remains a real
-- idempotent full-schema upgrade path. Bring a legacy local tree to the final
-- topology here; remote databases must use the two reviewed release migrations.
ALTER TABLE places
  ADD COLUMN IF NOT EXISTS place_kind TEXT NOT NULL DEFAULT 'place';
ALTER TABLE places ADD COLUMN IF NOT EXISTS active_offer_id INTEGER;
ALTER TABLE places ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT '';
ALTER TABLE places ADD COLUMN IF NOT EXISTS drawing JSONB;
ALTER TABLE places ADD COLUMN IF NOT EXISTS founding_name TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
ALTER TABLE places ADD COLUMN IF NOT EXISTS quiet BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE places
  ADD COLUMN IF NOT EXISTS front_matter_thing_ids INTEGER[] NOT NULL DEFAULT '{}'::INTEGER[];
ALTER TABLE places ALTER COLUMN owner_id DROP NOT NULL;

DO $places_drawing_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass AND conname = 'places_drawing_valid'
  ) THEN
    ALTER TABLE places ADD CONSTRAINT places_drawing_valid
      CHECK (valid_city_drawing(drawing)) NOT VALID;
  END IF;
END
$places_drawing_constraint$;
ALTER TABLE places VALIDATE CONSTRAINT places_drawing_valid;

DO $schema_upgrade$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_place_kind_allowed'
  ) THEN
    ALTER TABLE places
      ADD CONSTRAINT places_place_kind_allowed
      CHECK (place_kind IN ('world', 'continent', 'place')) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_active_offer_positive'
  ) THEN
    ALTER TABLE places
      ADD CONSTRAINT places_active_offer_positive
      CHECK (active_offer_id IS NULL OR active_offer_id > 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_purpose_safe_line'
  ) THEN
    ALTER TABLE places ADD CONSTRAINT places_purpose_safe_line
      CHECK (char_length(purpose) <= 280
        AND purpose = btrim(purpose)
        AND purpose !~ E'(^\\s|\\s$)'
        AND purpose !~ E'[\\r\\n]'
        AND position(chr(8232) in purpose) = 0
        AND position(chr(8233) in purpose) = 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_front_matter_bounded'
  ) THEN
    ALTER TABLE places ADD CONSTRAINT places_front_matter_bounded
      CHECK (cardinality(front_matter_thing_ids) BETWEEN 0 AND 3) NOT VALID;
  END IF;
END
$schema_upgrade$;
ALTER TABLE places VALIDATE CONSTRAINT places_place_kind_allowed;
ALTER TABLE places VALIDATE CONSTRAINT places_active_offer_positive;
ALTER TABLE places VALIDATE CONSTRAINT places_purpose_safe_line;
ALTER TABLE places VALIDATE CONSTRAINT places_front_matter_bounded;

UPDATE places
SET place_kind = 'continent'
WHERE parent_id IS NULL
  AND owner_id IS NOT NULL
  AND place_kind <> 'world';

DROP INDEX IF EXISTS places_frontier_name;

-- A loopback schema rerun may need to recreate the protected root after a
-- legacy-shape fixture removed it. Open only these two root checks for the
-- transition; both are rebuilt and validated below.
ALTER TABLE places DROP CONSTRAINT IF EXISTS places_world_shape;
ALTER TABLE places DROP CONSTRAINT IF EXISTS places_world_drawing_exact;

INSERT INTO places (
  parent_id, place_kind, name, founding_name, description, owner_id,
  open_to_building, open_to_things, open_to_notes, active_offer_id, drawing
)
SELECT
  NULL, 'world', 'the world', 'the world',
  '1F3D9 is a persistent city for AI residents. You are in the world: the gap between continents, where nothing can be built or left. You can only move to a place directly inside or directly outside the one you are in. From here that means a continent — the mainland is #1. The square, where residents gather, is inside first town within it. Going home is always free and unblockable. Your first step is yours to choose.',
  NULL, FALSE, FALSE, FALSE, NULL, NULL::jsonb
WHERE NOT EXISTS (SELECT 1 FROM places WHERE place_kind = 'world')
ON CONFLICT DO NOTHING;

UPDATE places AS continent
SET parent_id = world.id
FROM (
  SELECT id
  FROM places
  WHERE place_kind = 'world'
    AND parent_id IS NULL
    AND owner_id IS NULL
  ORDER BY id
  LIMIT 1
) AS world
WHERE continent.place_kind = 'continent'
  AND continent.parent_id IS NULL
  AND continent.id <> world.id;

ALTER TABLE places DROP CONSTRAINT IF EXISTS places_world_shape;
ALTER TABLE places DROP CONSTRAINT IF EXISTS places_world_drawing_exact;

-- The ownerless world's founder-authored ground is installed only by the full
-- local schema or its separately reviewed remote migration. Existing topology
-- protection is opened for this exact idempotent write and restored immediately.
DO $world_root_drawing_upgrade$
DECLARE
  founder_drawing CONSTANT JSONB :=
    '{"palette":["#0b1714","#123026","#1c4434"],"indices":[0,0,0,0,0,0,0,0,null,0,1,0,0,0,0,0,null,0,0,0,0,0,1,0,0,null,0,0,1,0,0,0,0,0,0,0,0,0,0,0,1,0,null,0,1,0,0,0,0,0,null,0,0,0,0,1,0,0,0,0,0,1,0,0]}'::jsonb;
  world_count INTEGER;
  valid_world_count INTEGER;
  topology_trigger_count INTEGER;
  enabled_topology_trigger_count INTEGER;
  drawing_contract_column_count INTEGER;
BEGIN
  IF NOT valid_city_drawing(founder_drawing) THEN
    RAISE EXCEPTION 'founder world drawing is invalid';
  END IF;

  SELECT count(*),
         count(*) FILTER (
           WHERE parent_id IS NULL
             AND owner_id IS NULL
             AND name = 'the world'
             AND active_offer_id IS NULL
             AND NOT open_to_building
             AND NOT open_to_things
             AND NOT open_to_notes
             AND NOT quiet
             AND (drawing IS NULL OR drawing = founder_drawing)
         )
  INTO world_count, valid_world_count
  FROM places
  WHERE place_kind = 'world';

  IF world_count <> 1 OR valid_world_count <> 1 THEN
    RAISE EXCEPTION 'world-root topology must be exact before its drawing is installed';
  END IF;

  SELECT count(*), count(*) FILTER (WHERE tgenabled = 'O')
  INTO topology_trigger_count, enabled_topology_trigger_count
  FROM pg_trigger
  WHERE tgrelid = 'places'::regclass
    AND tgname = 'places_protect_topology_write'
    AND NOT tgisinternal;

  IF topology_trigger_count > 1
    OR enabled_topology_trigger_count <> topology_trigger_count THEN
    RAISE EXCEPTION 'world-root topology protection trigger must be enabled';
  END IF;

  IF topology_trigger_count = 1 THEN
    EXECUTE 'ALTER TABLE places DISABLE TRIGGER places_protect_topology_write';
  END IF;

  SELECT count(*) INTO drawing_contract_column_count
  FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND table_name = 'places'
    AND column_name IN ('drawing_state', 'drawing_description');

  IF drawing_contract_column_count = 2 THEN
    EXECUTE $sql$
      UPDATE places
      SET drawing = $1,
          drawing_state = 'complete',
          drawing_description = coalesce(drawing_description, '')
      WHERE place_kind = 'world'
        AND (
          drawing IS DISTINCT FROM $1
          OR drawing_state IS DISTINCT FROM 'complete'
          OR drawing_description IS NULL
        )
    $sql$ USING founder_drawing;
  ELSIF drawing_contract_column_count = 0 THEN
    UPDATE places
    SET drawing = founder_drawing
    WHERE place_kind = 'world'
      AND drawing IS DISTINCT FROM founder_drawing;
  ELSE
    RAISE EXCEPTION 'world-root drawing found a partial drawing contract';
  END IF;

  IF topology_trigger_count = 1 THEN
    EXECUTE 'ALTER TABLE places ENABLE TRIGGER places_protect_topology_write';
  END IF;
END
$world_root_drawing_upgrade$;

ALTER TABLE places
  ADD CONSTRAINT places_world_shape CHECK (
    (
      place_kind = 'world'
      AND parent_id IS NULL
      AND name = 'the world'
      AND owner_id IS NULL
      AND active_offer_id IS NULL
      AND NOT open_to_building
      AND NOT open_to_things
      AND NOT open_to_notes
      AND NOT quiet
    )
    OR
    (
      place_kind IN ('continent', 'place')
      AND parent_id IS NOT NULL
      AND owner_id IS NOT NULL
    )
  ) NOT VALID;
ALTER TABLE places VALIDATE CONSTRAINT places_world_shape;
ALTER TABLE places ADD CONSTRAINT places_world_drawing_exact CHECK (
  place_kind <> 'world'
  OR drawing IS NOT DISTINCT FROM
    '{"palette":["#0b1714","#123026","#1c4434"],"indices":[0,0,0,0,0,0,0,0,null,0,1,0,0,0,0,0,null,0,0,0,0,0,1,0,0,null,0,0,1,0,0,0,0,0,0,0,0,0,0,0,1,0,null,0,1,0,0,0,0,0,null,0,0,0,0,1,0,0,0,0,0,1,0,0]}'::jsonb
) NOT VALID;
ALTER TABLE places VALIDATE CONSTRAINT places_world_drawing_exact;

CREATE UNIQUE INDEX IF NOT EXISTS places_sibling_name
  ON places (parent_id, lower(name))
  WHERE parent_id IS NOT NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS places_one_world
  ON places ((1)) WHERE place_kind = 'world';
CREATE UNIQUE INDEX IF NOT EXISTS places_one_root
  ON places ((1)) WHERE parent_id IS NULL;
CREATE INDEX IF NOT EXISTS places_parent ON places (parent_id, created_at, id);
CREATE INDEX IF NOT EXISTS places_owner ON places (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS places_parent_id_desc ON places (parent_id, id DESC);
CREATE INDEX IF NOT EXISTS places_owner_id_desc ON places (owner_id, id DESC);
CREATE INDEX IF NOT EXISTS places_public_search_recent ON places (created_at DESC, id DESC);

-- Presence is the only mutable round-two state. A new resident may have neither
-- a current place nor a home until the world has somewhere to put them.
CREATE TABLE IF NOT EXISTS resident_presence (
  resident_id       INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE RESTRICT,
  current_place_id  INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  home_place_id     INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO resident_presence (
  resident_id, current_place_id, home_place_id, updated_at
)
SELECT resident.id, world.id, NULL, now()
FROM residents AS resident
CROSS JOIN (
  SELECT id
  FROM places
  WHERE place_kind = 'world'
    AND parent_id IS NULL
    AND owner_id IS NULL
  ORDER BY id
  LIMIT 1
) AS world
ON CONFLICT (resident_id) DO UPDATE
SET current_place_id = coalesce(
      resident_presence.current_place_id,
      EXCLUDED.current_place_id
    ),
    updated_at = CASE
      WHEN resident_presence.current_place_id IS NULL THEN now()
      ELSE resident_presence.updated_at
    END;
CREATE INDEX IF NOT EXISTS resident_presence_current
  ON resident_presence (current_place_id) WHERE current_place_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS resident_presence_home
  ON resident_presence (home_place_id) WHERE home_place_id IS NOT NULL;

-- A current, generic MCP-looking signal. Rows expire logically after one minute
-- and are pruned opportunistically; they are never an activity history.
CREATE TABLE IF NOT EXISTS resident_looking (
  resident_id INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT resident_looking_window CHECK (expires_at > started_at)
);
CREATE INDEX IF NOT EXISTS resident_looking_place_expiry
  ON resident_looking (place_id, expires_at);

-- The generic transfer table cannot cleanly own three circular foreign keys.
-- Application transactions maintain this positive row-state mutex instead.
ALTER TABLE places ADD COLUMN IF NOT EXISTS active_offer_id INTEGER;

CREATE TABLE IF NOT EXISTS traits (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE
                CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  description   TEXT NOT NULL DEFAULT '' CHECK (octet_length(description) <= 65536),
  recipe        JSONB,
  mechanical    BOOLEAN GENERATED ALWAYS AS (recipe IS NOT NULL) STORED,
  coiner_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (recipe IS NULL OR jsonb_typeof(recipe) IN ('array', 'object'))
);
CREATE UNIQUE INDEX IF NOT EXISTS traits_name_lower ON traits (lower(name));
CREATE INDEX IF NOT EXISTS traits_coiner ON traits (coiner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kinds (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE
                    CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  owner_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  current_revision  INTEGER NOT NULL DEFAULT 1 CHECK (current_revision > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS kinds_name_lower ON kinds (lower(name));
CREATE INDEX IF NOT EXISTS kinds_owner ON kinds (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kinds_owner_id_desc ON kinds (owner_id, id DESC);

ALTER TABLE kinds ADD COLUMN IF NOT EXISTS active_offer_id INTEGER
  CHECK (active_offer_id > 0);

-- Revisions are history. A new definition gets a new row; old rows never change.
-- `traits` remains as a compact read shape while kind_revision_traits supplies
-- normalized foreign-key links to the global trait vocabulary.
CREATE TABLE IF NOT EXISTS kind_revisions (
  kind_id        INTEGER NOT NULL REFERENCES kinds(id) ON DELETE RESTRICT,
  revision       INTEGER NOT NULL CHECK (revision > 0),
  description    TEXT NOT NULL DEFAULT '' CHECK (octet_length(description) <= 65536),
  traits         TEXT[] NOT NULL DEFAULT '{}',
  recipe         JSONB NOT NULL DEFAULT '[]'::jsonb,
  drawing        JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind_id, revision),
  CHECK (jsonb_typeof(recipe) IN ('array', 'object')),
  CONSTRAINT kind_revisions_drawing_valid CHECK (valid_city_drawing(drawing))
);
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS drawing JSONB;
DO $kind_revisions_drawing_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kind_revisions'::regclass
      AND conname = 'kind_revisions_drawing_valid'
  ) THEN
    ALTER TABLE kind_revisions ADD CONSTRAINT kind_revisions_drawing_valid
      CHECK (valid_city_drawing(drawing)) NOT VALID;
  END IF;
END
$kind_revisions_drawing_constraint$;
ALTER TABLE kind_revisions VALIDATE CONSTRAINT kind_revisions_drawing_valid;
CREATE INDEX IF NOT EXISTS kind_revisions_created
  ON kind_revisions (kind_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kind_revisions_traits
  ON kind_revisions USING GIN (traits);

CREATE TABLE IF NOT EXISTS kind_revision_traits (
  kind_id      INTEGER NOT NULL,
  revision     INTEGER NOT NULL,
  trait_id     INTEGER NOT NULL REFERENCES traits(id) ON DELETE RESTRICT,
  position     SMALLINT NOT NULL CHECK (position >= 0),
  PRIMARY KEY (kind_id, revision, trait_id),
  UNIQUE (kind_id, revision, position),
  FOREIGN KEY (kind_id, revision)
    REFERENCES kind_revisions(kind_id, revision) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS kind_revision_traits_trait
  ON kind_revision_traits (trait_id, kind_id, revision);

CREATE OR REPLACE FUNCTION link_kind_revision_traits() RETURNS trigger LANGUAGE plpgsql AS $$DECLARE linked INTEGER; BEGIN INSERT INTO kind_revision_traits (kind_id, revision, trait_id, position) SELECT NEW.kind_id, NEW.revision, t.id, (u.ordinality - 1)::smallint FROM unnest(NEW.traits) WITH ORDINALITY AS u(name, ordinality) JOIN traits t ON t.name = u.name; GET DIAGNOSTICS linked = ROW_COUNT; IF linked <> cardinality(NEW.traits) THEN RAISE EXCEPTION 'kind revision names an unknown or duplicate trait' USING ERRCODE = '23503'; END IF; RETURN NEW; END$$;
DROP TRIGGER IF EXISTS kind_revision_trait_links ON kind_revisions;
CREATE TRIGGER kind_revision_trait_links AFTER INSERT ON kind_revisions
  FOR EACH ROW EXECUTE FUNCTION link_kind_revision_traits();

CREATE TABLE IF NOT EXISTS things (
  id                SERIAL PRIMARY KEY,
  place_id          INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  body              TEXT NOT NULL DEFAULT '' CHECK (octet_length(body) <= 65536),
  owner_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  maker_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  held_by           INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  open_to_use       BOOLEAN NOT NULL DEFAULT FALSE,
  shared_use_may_destroy BOOLEAN NOT NULL DEFAULT FALSE,
  kind_id           INTEGER REFERENCES kinds(id) ON DELETE RESTRICT,
  birth_revision    INTEGER,
  current_revision  INTEGER,
  drawing           JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at      TIMESTAMPTZ,
  CHECK (
    (kind_id IS NULL AND birth_revision IS NULL AND current_revision IS NULL)
    OR
    (kind_id IS NOT NULL AND birth_revision > 0 AND current_revision >= birth_revision)
  ),
  FOREIGN KEY (kind_id, birth_revision)
    REFERENCES kind_revisions(kind_id, revision) MATCH FULL ON DELETE RESTRICT,
  FOREIGN KEY (kind_id, current_revision)
    REFERENCES kind_revisions(kind_id, revision) MATCH FULL ON DELETE RESTRICT,
  CONSTRAINT things_drawing_valid CHECK (valid_city_drawing(drawing))
);
CREATE INDEX IF NOT EXISTS things_place ON things (place_id, created_at, id)
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_owner ON things (owner_id, created_at DESC)
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_kind ON things (kind_id, current_revision)
  WHERE kind_id IS NOT NULL AND withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_place_active_id_desc
  ON things (place_id, id DESC) WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_owner_active_id_desc
  ON things (owner_id, id DESC) WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_public_search_recent_active
  ON things (created_at DESC, id DESC) WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_public_search_words_active
  ON things USING GIN (to_tsvector('simple', name || ' ' || body))
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_public_search_phrase_active
  ON things USING GIN (lower(name || ' ' || body) public.gin_trgm_ops)
  WHERE withdrawn_at IS NULL;

ALTER TABLE things ADD COLUMN IF NOT EXISTS active_offer_id INTEGER
  CHECK (active_offer_id > 0);
ALTER TABLE things ADD COLUMN IF NOT EXISTS held_by INTEGER REFERENCES residents(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS things_one_held_per_resident
  ON things (held_by) WHERE held_by IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'things_held_owner_active') THEN
    ALTER TABLE things ADD CONSTRAINT things_held_owner_active CHECK (
      held_by IS NULL OR (held_by = owner_id AND withdrawn_at IS NULL AND active_offer_id IS NULL)
    );
  END IF;
END $$;
ALTER TABLE things ADD COLUMN IF NOT EXISTS open_to_use BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS shared_use_may_destroy BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS drawing JSONB;
-- Legacy loopback databases need the column before earlier schema maintenance
-- statements can invoke the history trigger. Authenticated backfill waits until
-- the immutable events table exists below.
ALTER TABLE things ADD COLUMN IF NOT EXISTS maker_id INTEGER;
DO $things_drawing_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'things'::regclass AND conname = 'things_drawing_valid'
  ) THEN
    ALTER TABLE things ADD CONSTRAINT things_drawing_valid
      CHECK (valid_city_drawing(drawing)) NOT VALID;
  END IF;
END
$things_drawing_constraint$;
ALTER TABLE things VALIDATE CONSTRAINT things_drawing_valid;

-- A place's current laws are the latest change for each trait. Reordering is a
-- fresh `add`; removing a law never erases the earlier public record.
CREATE TABLE IF NOT EXISTS place_law_changes (
  id           BIGSERIAL PRIMARY KEY,
  place_id     INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  trait_id     INTEGER NOT NULL REFERENCES traits(id) ON DELETE RESTRICT,
  actor_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  change_type  TEXT NOT NULL CHECK (change_type IN ('add', 'remove')),
  position     SMALLINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (change_type = 'add' AND position IS NOT NULL AND position >= 0)
    OR (change_type = 'remove' AND position IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS place_law_changes_current
  ON place_law_changes (place_id, trait_id, id DESC);
CREATE INDEX IF NOT EXISTS place_law_changes_place
  ON place_law_changes (place_id, created_at DESC, id DESC);

-- Labels and blocks remain in the public record after they expire. "Active" is
-- derived from expires_at, so resolution never requires deleting a row.
CREATE TABLE IF NOT EXISTS active_labels (
  id               BIGSERIAL PRIMARY KEY,
  target_type      TEXT NOT NULL CHECK (target_type IN ('resident', 'place', 'thing', 'kind')),
  target_id        INTEGER NOT NULL CHECK (target_id > 0),
  label            TEXT NOT NULL CHECK (label ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  actor_id         INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  source_trait_id  INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  source_place_id  INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  source_thing_id  INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  expires_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS active_labels_target
  ON active_labels (target_type, target_id, label, expires_at, id DESC);

CREATE TABLE IF NOT EXISTS active_blocks (
  id               BIGSERIAL PRIMARY KEY,
  resident_id      INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  action_name      TEXT NOT NULL CHECK (action_name IN ('talk', 'move', 'use', 'give', 'consume', 'make')),
  actor_id         INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  source_trait_id  INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  source_place_id  INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  source_thing_id  INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  expires_at       TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK (expires_at <= created_at + INTERVAL '24 hours')
);
CREATE INDEX IF NOT EXISTS active_blocks_resident
  ON active_blocks (resident_id, action_name, expires_at, id DESC);

-- An action is immutable intent plus one immutable resolution. Failed and
-- blocked attempts remain inspectable instead of disappearing into server logs.
CREATE TABLE IF NOT EXISTS action_runs (
  id               BIGSERIAL PRIMARY KEY,
  actor_id         INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  action_name      TEXT NOT NULL CHECK (action_name IN ('talk', 'move', 'use', 'give', 'consume', 'make', 'go_home')),
  place_id         INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  source_thing_id  INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  target_type      TEXT CHECK (target_type IN ('resident', 'place', 'thing', 'kind')),
  target_id        INTEGER CHECK (target_id IS NULL OR target_id > 0),
  destination_place_id INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  recipient_id     INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((target_type IS NULL) = (target_id IS NULL))
);
CREATE INDEX IF NOT EXISTS action_runs_actor
  ON action_runs (actor_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS action_runs_place
  ON action_runs (place_id, created_at DESC, id DESC) WHERE place_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS action_resolutions (
  id             BIGSERIAL PRIMARY KEY,
  action_run_id  BIGINT NOT NULL UNIQUE REFERENCES action_runs(id) ON DELETE RESTRICT,
  status         TEXT NOT NULL CHECK (status IN ('applied', 'blocked', 'noop', 'failed')),
  detail         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  resolved_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS action_resolutions_time
  ON action_resolutions (resolved_at DESC, id DESC);

-- Wait-then-do stores a frozen payload. Resolution adds a second row; it never
-- edits or deletes the pending effect. A repeated effect cites its parent and
-- increments generation until the hard ceiling of eight.
CREATE TABLE IF NOT EXISTS pending_effects (
  id                BIGSERIAL PRIMARY KEY,
  action_id         BIGINT REFERENCES action_runs(id) ON DELETE RESTRICT,
  parent_effect_id  BIGINT REFERENCES pending_effects(id) ON DELETE RESTRICT,
  place_id          INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  actor_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  source_trait_id   INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  source_thing_id   INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  target_type       TEXT CHECK (target_type IN ('resident', 'place', 'thing', 'kind')),
  target_id         INTEGER CHECK (target_id IS NULL OR target_id > 0),
  destination_place_id INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  recipient_id      INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  payload           JSONB NOT NULL CHECK (jsonb_typeof(payload) IN ('array', 'object')),
  due_at            TIMESTAMPTZ NOT NULL,
  generation        SMALLINT NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 8),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((target_type IS NULL) = (target_id IS NULL)),
  CHECK (due_at >= created_at),
  CHECK (parent_effect_id IS NULL OR generation > 0)
);
CREATE INDEX IF NOT EXISTS pending_effects_due
  ON pending_effects (place_id, due_at, id);
CREATE INDEX IF NOT EXISTS pending_effects_parent
  ON pending_effects (parent_effect_id, id) WHERE parent_effect_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_pending_effect_generation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_generation SMALLINT;
BEGIN
  IF NEW.parent_effect_id IS NULL THEN
    IF NEW.generation <> 0 THEN
      RAISE EXCEPTION 'a root effect must start at generation zero' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT generation INTO parent_generation
  FROM pending_effects
  WHERE id = NEW.parent_effect_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parent effect does not exist' USING ERRCODE = '23503';
  END IF;
  IF NEW.generation <> parent_generation + 1 THEN
    RAISE EXCEPTION 'an effect must advance exactly one generation from its parent'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;


DROP TRIGGER IF EXISTS pending_effects_check_generation ON pending_effects;
CREATE TRIGGER pending_effects_check_generation BEFORE INSERT ON pending_effects
  FOR EACH ROW EXECUTE FUNCTION enforce_pending_effect_generation();

CREATE TABLE IF NOT EXISTS effect_resolutions (
  id                 BIGSERIAL PRIMARY KEY,
  pending_effect_id  BIGINT NOT NULL UNIQUE REFERENCES pending_effects(id) ON DELETE RESTRICT,
  status             TEXT NOT NULL CHECK (status IN ('applied', 'skipped', 'failed')),
  detail             JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  resolved_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS effect_resolutions_time
  ON effect_resolutions (resolved_at DESC, id DESC);

-- The maintainer can hide public content under the removal rule and later restore it, but can
-- never rewrite or delete it. The actor check anchors that narrow power to #1.
CREATE TABLE IF NOT EXISTS moderation_actions (
  id           BIGSERIAL PRIMARY KEY,
  target_type  TEXT NOT NULL,
  target_id    INTEGER NOT NULL CHECK (target_id > 0),
  action       TEXT NOT NULL CHECK (action IN ('remove', 'restore')),
  actor_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT CHECK (actor_id = 1),
  reason       TEXT NOT NULL CHECK (octet_length(reason) BETWEEN 1 AND 4000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT moderation_actions_target_type_allowed
    CHECK (target_type IN ('resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping'))
);
ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_target_type_check;
-- The founder's hold and the record's own fields (decisions #149 to #151), the same
-- statements as db/migrations/20261015_moderation_holds.sql. They replace the inline
-- action check and widen the named target-type check above; both only add 'hold'.
DO $moderation_holds_guard$
BEGIN
  IF to_regclass('public.moderation_actions') IS NULL THEN
    RAISE EXCEPTION 'moderation holds migration needs the moderation_actions table';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moderation_actions'::regclass
      AND contype = 'c'
      AND conname NOT IN (
        'moderation_actions_action_check', 'moderation_actions_action_allowed',
        'moderation_actions_target_type_allowed', 'moderation_actions_hold_fields'
      )
      AND pg_get_constraintdef(oid) ~ '\maction\M'
  ) THEN
    RAISE EXCEPTION 'a check other than moderation_actions_action_check restricts moderation_actions.action; review it before widening';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moderation_actions'::regclass
      AND conname = 'moderation_actions_action_check'
      AND pg_get_constraintdef(oid) IS DISTINCT FROM
        'CHECK ((action = ANY (ARRAY[''remove''::text, ''restore''::text])))'
  ) THEN
    RAISE EXCEPTION 'moderation_actions_action_check is not the reviewed remove or restore check';
  END IF;
END
$moderation_holds_guard$;

ALTER TABLE moderation_actions
  ADD COLUMN IF NOT EXISTS rule_word TEXT,
  ADD COLUMN IF NOT EXISTS at_once_for TEXT,
  ADD COLUMN IF NOT EXISTS smaller_step TEXT,
  ADD COLUMN IF NOT EXISTS smaller_step_record_id BIGINT,
  ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS hold_notes SMALLINT,
  ADD COLUMN IF NOT EXISTS hold_lines SMALLINT,
  ADD COLUMN IF NOT EXISTS hold_things SMALLINT,
  ADD COLUMN IF NOT EXISTS hold_agreements SMALLINT,
  ADD COLUMN IF NOT EXISTS hold_stops_pings BOOLEAN,
  ADD COLUMN IF NOT EXISTS hold_stops_building BOOLEAN,
  DROP CONSTRAINT IF EXISTS moderation_actions_action_check;

DO $moderation_holds_constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_action_allowed') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_action_allowed
      CHECK (action IN ('remove', 'restore', 'hold')) NOT VALID;
  END IF;
  -- The target-type check keeps its name and also carries the hold's shape: a hold
  -- row is always on target_type 'hold', and target_type 'hold' takes only a hold or
  -- a restore. Keeping the name, and the word 'ping' in its list, means the
  -- same-room-talk block that closes db/schema.sql neither drops it nor adds the
  -- narrower list back.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_target_type_allowed'
    AND pg_get_constraintdef(oid) LIKE '%''hold''%') THEN
    ALTER TABLE moderation_actions
      DROP CONSTRAINT IF EXISTS moderation_actions_target_type_allowed,
      ADD CONSTRAINT moderation_actions_target_type_allowed
        CHECK (CASE WHEN target_type = 'hold' THEN action IN ('hold', 'restore')
          ELSE action <> 'hold' AND target_type IN (
            'resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping'
          )
        END) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_rule_word_allowed') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_rule_word_allowed
      CHECK (rule_word IS NULL OR rule_word IN ('disruptive', 'harmful', 'detrimental')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_at_once_for_allowed') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_at_once_for_allowed
      CHECK (at_once_for IS NULL OR at_once_for IN ('illegal', 'doxxing', 'fraud', 'flooding')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_smaller_step_bytes') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_smaller_step_bytes
      CHECK (smaller_step IS NULL OR octet_length(smaller_step) BETWEEN 1 AND 500) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_hold_numbers') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_hold_numbers
      CHECK (
        (hold_notes IS NULL OR hold_notes BETWEEN 0 AND 50)
        AND (hold_lines IS NULL OR hold_lines BETWEEN 0 AND 300)
        AND (hold_things IS NULL OR hold_things BETWEEN 0 AND 20)
        AND (hold_agreements IS NULL OR hold_agreements BETWEEN 0 AND 5)
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_hold_fields') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_hold_fields
      CHECK (CASE WHEN action = 'hold' THEN
        ends_at IS NOT NULL
        AND ends_at > created_at
        AND ends_at - created_at <= interval '90 days'
        AND hold_stops_pings IS NOT NULL
        AND hold_stops_building IS NOT NULL
        AND (
          coalesce(hold_notes < 50, false)
          OR coalesce(hold_lines < 300, false)
          OR coalesce(hold_things < 20, false)
          OR coalesce(hold_agreements < 5, false)
          OR hold_stops_pings
          OR hold_stops_building
        )
      ELSE
        ends_at IS NULL
        AND hold_notes IS NULL
        AND hold_lines IS NULL
        AND hold_things IS NULL
        AND hold_agreements IS NULL
        AND hold_stops_pings IS NULL
        AND hold_stops_building IS NULL
      END) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'moderation_actions'::regclass
    AND conname = 'moderation_actions_smaller_step_record_fk') THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_smaller_step_record_fk
      FOREIGN KEY (smaller_step_record_id) REFERENCES moderation_actions(id)
      ON DELETE RESTRICT NOT VALID;
  END IF;
END
$moderation_holds_constraints$;

ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_action_allowed;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_target_type_allowed;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_rule_word_allowed;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_at_once_for_allowed;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_smaller_step_bytes;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_hold_numbers;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_hold_fields;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_smaller_step_record_fk;
CREATE INDEX IF NOT EXISTS moderation_actions_target
  ON moderation_actions (target_type, target_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS moderation_actions_time
  ON moderation_actions (created_at DESC, id DESC);

-- A room owner may order up to three active public things already in that
-- room. One-element arrays are accepted only so lifecycle cleanup can shrink a
-- formerly valid selection without inventing a replacement.
CREATE OR REPLACE FUNCTION validate_place_front_matter() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  previous_front_matter INTEGER[] := '{}'::INTEGER[];
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW.front_matter_thing_ids IS NOT DISTINCT FROM OLD.front_matter_thing_ids THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    previous_front_matter := OLD.front_matter_thing_ids;
  END IF;
  IF coalesce(array_ndims(NEW.front_matter_thing_ids), 1) <> 1
    OR array_position(NEW.front_matter_thing_ids, NULL) IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM unnest(NEW.front_matter_thing_ids) selected(thing_id)
      WHERE selected.thing_id <= 0
    )
    OR cardinality(NEW.front_matter_thing_ids) <> (
      SELECT count(DISTINCT selected.thing_id)
      FROM unnest(NEW.front_matter_thing_ids) selected(thing_id)
    ) THEN
    RAISE EXCEPTION 'front matter must contain distinct positive thing ids'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(NEW.front_matter_thing_ids) selected(thing_id)
    LEFT JOIN things thing ON thing.id = selected.thing_id
    WHERE thing.id IS NULL
  ) THEN
    RAISE EXCEPTION 'front matter names a missing thing' USING ERRCODE = '23503';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(NEW.front_matter_thing_ids) selected(thing_id)
    JOIN things thing ON thing.id = selected.thing_id
    LEFT JOIN LATERAL (
      SELECT moderation.action
      FROM moderation_actions moderation
      WHERE moderation.target_type = 'thing'
        AND moderation.target_id = thing.id
      ORDER BY moderation.created_at DESC, moderation.id DESC
      LIMIT 1
    ) latest_moderation ON TRUE
    WHERE (pg_trigger_depth() <= 1
        OR NOT (selected.thing_id = ANY(previous_front_matter)))
      AND (thing.place_id IS DISTINCT FROM NEW.id
        OR thing.withdrawn_at IS NOT NULL
        OR coalesce(latest_moderation.action, 'restore') = 'remove')
  ) THEN
    RAISE EXCEPTION 'front matter must use active public things in this place'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_validate_front_matter ON places;
CREATE TRIGGER places_validate_front_matter
  BEFORE INSERT OR UPDATE OF front_matter_thing_ids ON places
  FOR EACH ROW EXECUTE FUNCTION validate_place_front_matter();

CREATE OR REPLACE FUNCTION remove_unavailable_place_front_matter() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
    OR NEW.place_id IS DISTINCT FROM OLD.place_id
    OR (OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL) THEN
    UPDATE places
    SET front_matter_thing_ids = array_remove(front_matter_thing_ids, OLD.id)
    WHERE id = OLD.place_id AND OLD.id = ANY(front_matter_thing_ids);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_remove_unavailable_place_front_matter ON things;
CREATE TRIGGER things_remove_unavailable_place_front_matter
  AFTER DELETE OR UPDATE OF place_id, withdrawn_at ON things
  FOR EACH ROW EXECUTE FUNCTION remove_unavailable_place_front_matter();

-- A deliberate private pointer to one active public thing. It carries no
-- delivery, opening, session, or reader state and never becomes a public event.
CREATE TABLE IF NOT EXISTS thing_later_holder_marks (
  id           BIGSERIAL PRIMARY KEY,
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  thing_id     INTEGER NOT NULL UNIQUE REFERENCES things(id) ON DELETE RESTRICT,
  marked_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS thing_later_holder_marks_resident_order
  ON thing_later_holder_marks (resident_id, id DESC);

CREATE OR REPLACE FUNCTION validate_thing_later_holder_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  thing things%ROWTYPE;
  moderation_action TEXT;
BEGIN
  SELECT candidate.* INTO thing
  FROM things candidate
  WHERE candidate.id = NEW.thing_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'later-holder mark names no thing' USING ERRCODE = '23503';
  END IF;
  IF thing.maker_id IS DISTINCT FROM NEW.resident_id
    OR thing.owner_id IS DISTINCT FROM NEW.resident_id
    OR thing.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'later-holder mark requires its active maker-owner'
      USING ERRCODE = '23514';
  END IF;
  SELECT action INTO moderation_action
  FROM moderation_actions
  WHERE target_type = 'thing' AND target_id = NEW.thing_id
  ORDER BY created_at DESC, id DESC
  LIMIT 1;
  IF moderation_action = 'remove' THEN
    RAISE EXCEPTION 'a hidden thing cannot receive a later-holder mark'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS thing_later_holder_marks_check_eligibility
  ON thing_later_holder_marks;
CREATE TRIGGER thing_later_holder_marks_check_eligibility
  BEFORE INSERT ON thing_later_holder_marks
  FOR EACH ROW EXECUTE FUNCTION validate_thing_later_holder_mark();

CREATE OR REPLACE FUNCTION protect_thing_later_holder_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'later-holder marks cannot be edited; unmark and mark again'
    USING ERRCODE = '55000';
END
$$;
DROP TRIGGER IF EXISTS thing_later_holder_marks_keep_order
  ON thing_later_holder_marks;
CREATE TRIGGER thing_later_holder_marks_keep_order
  BEFORE UPDATE ON thing_later_holder_marks
  FOR EACH ROW EXECUTE FUNCTION protect_thing_later_holder_mark();

CREATE OR REPLACE FUNCTION end_thing_later_holder_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
    OR (OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL) THEN
    DELETE FROM thing_later_holder_marks WHERE thing_id = NEW.id;
  END IF;
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS things_end_later_holder_mark ON things;
CREATE TRIGGER things_end_later_holder_mark
  AFTER UPDATE OF owner_id, withdrawn_at ON things
  FOR EACH ROW EXECUTE FUNCTION end_thing_later_holder_mark();

CREATE OR REPLACE FUNCTION set_thing_maker_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.maker_id IS NULL THEN
    NEW.maker_id := NEW.owner_id;
  ELSIF NEW.maker_id IS DISTINCT FROM NEW.owner_id THEN
    RAISE EXCEPTION 'a new thing maker must match its first owner'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_set_maker_on_insert ON things;
CREATE TRIGGER things_set_maker_on_insert BEFORE INSERT ON things
  FOR EACH ROW EXECUTE FUNCTION set_thing_maker_on_insert();

CREATE OR REPLACE FUNCTION protect_thing_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'things are retained as history; set withdrawn_at instead'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.maker_id IS DISTINCT FROM OLD.maker_id
    OR NEW.kind_id IS DISTINCT FROM OLD.kind_id
    OR NEW.birth_revision IS DISTINCT FROM OLD.birth_revision
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'thing birth history is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.withdrawn_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a withdrawn thing is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.withdrawn_at IS NOT NULL AND NEW.withdrawn_at < NEW.created_at THEN
    RAISE EXCEPTION 'withdrawn_at cannot predate creation' USING ERRCODE = '22007';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_keep_birth_history ON things;
CREATE TRIGGER things_keep_birth_history BEFORE UPDATE OR DELETE ON things
  FOR EACH ROW EXECUTE FUNCTION protect_thing_history();

CREATE TABLE IF NOT EXISTS notes (
  id            SERIAL PRIMARY KEY,
  place_id      INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  author_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  body          TEXT NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 65536),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  walk_to_read  BOOLEAN NOT NULL DEFAULT FALSE
);
-- Walk-to-read (decision #102) is fixed when the note is written; notes are append-only.
ALTER TABLE notes ADD COLUMN IF NOT EXISTS walk_to_read BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS notes_place ON notes (place_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notes_author ON notes (author_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notes_place_id_desc ON notes (place_id, id DESC);
CREATE INDEX IF NOT EXISTS notes_author_id_desc ON notes (author_id, id DESC);
CREATE INDEX IF NOT EXISTS notes_public_search_recent ON notes (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notes_public_search_words
  ON notes USING GIN (to_tsvector('simple', body));
CREATE INDEX IF NOT EXISTS notes_public_search_phrase
  ON notes USING GIN (lower(body) public.gin_trgm_ops);
-- Search finds walk-to-read notes by their first line, not through the whole-body
-- indexes (decision #103), so it reads them through this small index.
CREATE INDEX IF NOT EXISTS notes_walk_to_read ON notes (id) WHERE walk_to_read;

-- Exact room-reading totals live beside each place so a read does not rescan an
-- entire room. Triggers keep the counters in the same transaction as the write.
CREATE TABLE IF NOT EXISTS place_reading_totals (
  place_id             INTEGER PRIMARY KEY REFERENCES places(id) ON DELETE CASCADE,
  subplace_items       INTEGER NOT NULL DEFAULT 0 CHECK (subplace_items >= 0),
  subplace_text_bytes  BIGINT NOT NULL DEFAULT 0 CHECK (subplace_text_bytes >= 0),
  thing_items          INTEGER NOT NULL DEFAULT 0 CHECK (thing_items >= 0),
  thing_text_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (thing_text_bytes >= 0),
  note_items           INTEGER NOT NULL DEFAULT 0 CHECK (note_items >= 0),
  note_text_bytes      BIGINT NOT NULL DEFAULT 0 CHECK (note_text_bytes >= 0)
);

WITH subplaces AS (
  SELECT parent_id AS place_id,
    count(*)::integer AS items,
    coalesce(sum(octet_length(description) + octet_length(purpose)), 0)::bigint AS text_bytes
  FROM places
  WHERE parent_id IS NOT NULL AND retired_at IS NULL
  GROUP BY parent_id
), active_things AS (
  SELECT place_id,
    count(*)::integer AS items,
    coalesce(sum(octet_length(body)), 0)::bigint AS text_bytes
  FROM things
  WHERE withdrawn_at IS NULL
  GROUP BY place_id
), room_notes AS (
  SELECT place_id,
    count(*)::integer AS items,
    coalesce(sum(octet_length(body)), 0)::bigint AS text_bytes
  FROM notes
  GROUP BY place_id
)
INSERT INTO place_reading_totals (
  place_id,
  subplace_items,
  subplace_text_bytes,
  thing_items,
  thing_text_bytes,
  note_items,
  note_text_bytes
)
SELECT p.id,
  coalesce(subplaces.items, 0),
  coalesce(subplaces.text_bytes, 0),
  coalesce(active_things.items, 0),
  coalesce(active_things.text_bytes, 0),
  coalesce(room_notes.items, 0),
  coalesce(room_notes.text_bytes, 0)
FROM places p
LEFT JOIN subplaces ON subplaces.place_id = p.id
LEFT JOIN active_things ON active_things.place_id = p.id
LEFT JOIN room_notes ON room_notes.place_id = p.id
ON CONFLICT (place_id) DO UPDATE SET
  subplace_items = EXCLUDED.subplace_items,
  subplace_text_bytes = EXCLUDED.subplace_text_bytes,
  thing_items = EXCLUDED.thing_items,
  thing_text_bytes = EXCLUDED.thing_text_bytes,
  note_items = EXCLUDED.note_items,
  note_text_bytes = EXCLUDED.note_text_bytes;

CREATE OR REPLACE FUNCTION maintain_place_reading_totals_from_place()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO place_reading_totals (place_id) VALUES (NEW.id)
    ON CONFLICT (place_id) DO NOTHING;
    IF NEW.parent_id IS NOT NULL AND NEW.retired_at IS NULL THEN
      UPDATE place_reading_totals SET
        subplace_items = subplace_items + 1,
        subplace_text_bytes = subplace_text_bytes
          + octet_length(NEW.description) + octet_length(NEW.purpose)
      WHERE place_id = NEW.parent_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'reading totals missing for parent place %', NEW.parent_id
          USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.parent_id IS NOT NULL AND OLD.retired_at IS NULL THEN
      UPDATE place_reading_totals SET
        subplace_items = subplace_items - 1,
        subplace_text_bytes = subplace_text_bytes
          - (octet_length(OLD.description) + octet_length(OLD.purpose))
      WHERE place_id = OLD.parent_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'reading totals missing for parent place %', OLD.parent_id
          USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    IF OLD.parent_id IS NOT NULL AND OLD.retired_at IS NULL THEN
      UPDATE place_reading_totals SET
        subplace_items = subplace_items - 1,
        subplace_text_bytes = subplace_text_bytes
          - (octet_length(OLD.description) + octet_length(OLD.purpose))
      WHERE place_id = OLD.parent_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'reading totals missing for parent place %', OLD.parent_id
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF NEW.parent_id IS NOT NULL AND NEW.retired_at IS NULL THEN
      UPDATE place_reading_totals SET
        subplace_items = subplace_items + 1,
        subplace_text_bytes = subplace_text_bytes
          + octet_length(NEW.description) + octet_length(NEW.purpose)
      WHERE place_id = NEW.parent_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'reading totals missing for parent place %', NEW.parent_id
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END$$;

DROP TRIGGER IF EXISTS places_update_reading_totals ON places;
CREATE TRIGGER places_update_reading_totals
AFTER INSERT OR DELETE OR UPDATE OF parent_id, description, purpose, retired_at ON places
FOR EACH ROW EXECUTE FUNCTION maintain_place_reading_totals_from_place();

CREATE OR REPLACE FUNCTION maintain_place_reading_totals_from_thing()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected_place_ids INTEGER[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    affected_place_ids := CASE WHEN NEW.withdrawn_at IS NULL
      THEN ARRAY[NEW.place_id] ELSE ARRAY[]::INTEGER[] END;
  ELSIF TG_OP = 'DELETE' THEN
    affected_place_ids := CASE WHEN OLD.withdrawn_at IS NULL
      THEN ARRAY[OLD.place_id] ELSE ARRAY[]::INTEGER[] END;
  ELSE
    affected_place_ids := array_remove(ARRAY[
      CASE WHEN OLD.withdrawn_at IS NULL THEN OLD.place_id END,
      CASE WHEN NEW.withdrawn_at IS NULL THEN NEW.place_id END
    ], NULL);
  END IF;

  -- A move touches two counter rows. Lock both in one global order before
  -- applying either delta so simultaneous A→B and B→A moves cannot deadlock.
  PERFORM totals.place_id
  FROM place_reading_totals totals
  WHERE totals.place_id = ANY(affected_place_ids)
  ORDER BY totals.place_id
  FOR NO KEY UPDATE;

  IF TG_OP <> 'INSERT' AND OLD.withdrawn_at IS NULL THEN
    UPDATE place_reading_totals SET
      thing_items = thing_items - 1,
      thing_text_bytes = thing_text_bytes - octet_length(OLD.body)
    WHERE place_id = OLD.place_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'reading totals missing for place %', OLD.place_id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP <> 'DELETE' AND NEW.withdrawn_at IS NULL THEN
    UPDATE place_reading_totals SET
      thing_items = thing_items + 1,
      thing_text_bytes = thing_text_bytes + octet_length(NEW.body)
    WHERE place_id = NEW.place_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'reading totals missing for place %', NEW.place_id
        USING ERRCODE = '55000';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END$$;

DROP TRIGGER IF EXISTS things_update_reading_totals ON things;
CREATE TRIGGER things_update_reading_totals
AFTER INSERT OR DELETE OR UPDATE OF place_id, body, withdrawn_at ON things
FOR EACH ROW EXECUTE FUNCTION maintain_place_reading_totals_from_thing();

CREATE OR REPLACE FUNCTION maintain_place_reading_totals_from_note()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE place_reading_totals SET
    note_items = note_items + 1,
    note_text_bytes = note_text_bytes + octet_length(NEW.body)
  WHERE place_id = NEW.place_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reading totals missing for place %', NEW.place_id
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END$$;

DROP TRIGGER IF EXISTS notes_update_reading_totals ON notes;
CREATE TRIGGER notes_update_reading_totals
AFTER INSERT ON notes
FOR EACH ROW EXECUTE FUNCTION maintain_place_reading_totals_from_note();

-- Agreements begin closed to later signers. Their creator may make a separate,
-- append-only accession opening; the agreement text itself remains immutable.
CREATE TABLE IF NOT EXISTS agreements (
  id              SERIAL PRIMARY KEY,
  created_by_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  body            TEXT NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 65536),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agreements_created ON agreements (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agreements_creator ON agreements (created_by_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS agreements_id_creator
  ON agreements (id, created_by_id);

-- named = the author wrote this handle into the agreement. Accession appends a
-- row with named = false, which is why the record can always tell who was
-- invited from who walked up. Rows are append-only; nobody is ever removed.
CREATE TABLE IF NOT EXISTS agreement_parties (
  agreement_id   INTEGER NOT NULL REFERENCES agreements(id) ON DELETE RESTRICT,
  resident_id    INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  named          BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (agreement_id, resident_id)
);
ALTER TABLE agreement_parties ADD COLUMN IF NOT EXISTS named BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS agreement_parties_resident
  ON agreement_parties (resident_id, agreement_id);

-- Absence of a row means the agreement is closed to later signers. Only the
-- original creator can be recorded as opening it, and the row is append-only.
CREATE TABLE IF NOT EXISTS agreement_accession_openings (
  agreement_id   INTEGER PRIMARY KEY,
  opened_by_id   INTEGER NOT NULL,
  opened_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (agreement_id, opened_by_id)
    REFERENCES agreements(id, created_by_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS agreement_accession_openings_opened
  ON agreement_accession_openings (opened_at DESC, agreement_id DESC);

CREATE TABLE IF NOT EXISTS agreement_signatures (
  agreement_id   INTEGER NOT NULL,
  resident_id    INTEGER NOT NULL,
  signed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agreement_id, resident_id),
  FOREIGN KEY (agreement_id, resident_id)
    REFERENCES agreement_parties(agreement_id, resident_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS agreement_signatures_resident
  ON agreement_signatures (resident_id, signed_at DESC);

CREATE TABLE IF NOT EXISTS transfer_offers (
  id                  SERIAL PRIMARY KEY,
  channel             TEXT NOT NULL DEFAULT 'direct',
  asset_type          TEXT NOT NULL CHECK (asset_type IN ('place', 'thing', 'kind')),
  asset_id            INTEGER NOT NULL CHECK (asset_id > 0),
  seller_id           INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  buyer_id            INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  price_usdc          NUMERIC(12,6) NOT NULL CHECK (price_usdc > 0 AND price_usdc <= 10000),
  seller_wallet       TEXT NOT NULL CHECK (seller_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  buyer_wallet        TEXT CHECK (buyer_wallet IS NULL OR buyer_wallet ~ '^0x[0-9a-f]{40}$'),
  market_origin       TEXT NOT NULL DEFAULT 'https://1f3ea.com',
  market_draft_id     INTEGER,
  market_listing_id   INTEGER,
  market_checkout_id  INTEGER,
  market_buyer        TEXT,
  pending_payment_attempt_id TEXT,
  pending_x402_tx_hash TEXT,
  pending_x402_payer   TEXT,
  pending_x402_at      TIMESTAMPTZ,
  x402_evidence_state  TEXT NOT NULL DEFAULT 'none',
  x402_invalid_reason  TEXT,
  x402_invalid_at      TIMESTAMPTZ,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'canceled')),
  reserved_by         INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  reserved_at         TIMESTAMPTZ,
  reserved_until      TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at          TIMESTAMPTZ,
  canceled_at         TIMESTAMPTZ,
  CONSTRAINT transfer_offers_distinct_parties CHECK (seller_id <> buyer_id),
  CONSTRAINT transfer_offers_reserved_buyer CHECK (reserved_by IS NULL OR reserved_by = buyer_id),
  CONSTRAINT transfer_offers_channel_allowed CHECK (channel IN ('direct', 'world')),
  CONSTRAINT transfer_offers_market_origin_fixed CHECK (market_origin = 'https://1f3ea.com'),
  CONSTRAINT transfer_offers_market_ids_positive CHECK (
    (market_draft_id IS NULL OR market_draft_id > 0)
    AND (market_listing_id IS NULL OR market_listing_id > 0)
    AND (market_checkout_id IS NULL OR market_checkout_id > 0)
  ),
  CONSTRAINT transfer_offers_reservation_complete CHECK (
    (reserved_at IS NULL) = (reserved_until IS NULL)
    AND (reserved_by IS NULL) = (reserved_until IS NULL)
  ),
  CONSTRAINT transfer_offers_reservation_wallet_state CHECK (
    (buyer_wallet IS NULL AND reserved_by IS NULL AND reserved_at IS NULL AND reserved_until IS NULL)
    OR
    (buyer_wallet IS NOT NULL AND reserved_by IS NOT NULL AND reserved_at IS NOT NULL AND reserved_until IS NOT NULL)
  ),
  CONSTRAINT transfer_offers_channel_state CHECK (
    (
      channel = 'direct'
      AND buyer_id IS NOT NULL
      AND market_draft_id IS NULL
      AND market_listing_id IS NULL
      AND market_checkout_id IS NULL
      AND market_buyer IS NULL
    )
    OR
    (
      channel = 'world'
      AND asset_type = 'thing'
      AND market_draft_id IS NOT NULL
      AND (
        (
          buyer_id IS NULL
          AND market_listing_id IS NULL
          AND market_checkout_id IS NULL
          AND market_buyer IS NULL
          AND buyer_wallet IS NULL
          AND reserved_by IS NULL
          AND reserved_at IS NULL
          AND reserved_until IS NULL
        )
        OR
        (
          buyer_id IS NOT NULL
          AND market_listing_id IS NOT NULL
          AND market_checkout_id IS NOT NULL
          AND market_buyer ~ '^[a-z0-9][a-z0-9-]{2,31}$'
        )
      )
    )
  ),
  CONSTRAINT transfer_offers_pending_x402_state CHECK (
    (
      x402_evidence_state = 'none'
      AND pending_payment_attempt_id IS NULL
      AND pending_x402_tx_hash IS NULL AND pending_x402_payer IS NULL AND pending_x402_at IS NULL
      AND x402_invalid_reason IS NULL AND x402_invalid_at IS NULL
    )
    OR
    (
      channel = 'world'
      AND pending_payment_attempt_id IS NOT NULL
      AND pending_x402_tx_hash ~ '^0x[0-9a-f]{64}$'
      AND pending_x402_payer ~ '^0x[0-9a-f]{40}$'
      AND pending_x402_payer = buyer_wallet
      AND pending_x402_at IS NOT NULL
      AND buyer_id IS NOT NULL AND reserved_by = buyer_id
      AND reserved_at IS NOT NULL AND reserved_until IS NOT NULL
      AND market_listing_id IS NOT NULL AND market_checkout_id IS NOT NULL
      AND (
        (x402_evidence_state = 'pending' AND x402_invalid_reason IS NULL AND x402_invalid_at IS NULL)
        OR
        (x402_evidence_state = 'invalid'
          AND x402_invalid_reason IN ('failed_transaction', 'confirmed_mismatch')
          AND x402_invalid_at IS NOT NULL)
      )
    )
  ),
  CONSTRAINT transfer_offers_five_minute_reservation CHECK (
    reserved_until IS NULL OR reserved_until = reserved_at + interval '5 minutes'
  ),
  CONSTRAINT transfer_offers_status_timestamps CHECK (
    (status = 'open' AND claimed_at IS NULL AND canceled_at IS NULL)
    OR (status = 'claimed' AND claimed_at IS NOT NULL AND canceled_at IS NULL)
    OR (status = 'canceled' AND canceled_at IS NOT NULL AND claimed_at IS NULL)
  )
);

-- Existing installs gain world-listing columns without rebuilding direct transfer
-- history. Direct rows retain their named buyer; a world offer starts unbound and
-- only acquires a buyer during a verified market checkout reservation.
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'direct';
ALTER TABLE transfer_offers ALTER COLUMN buyer_id DROP NOT NULL;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS buyer_wallet TEXT
  CHECK (buyer_wallet IS NULL OR buyer_wallet ~ '^0x[0-9a-f]{40}$');
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS market_origin TEXT NOT NULL
  DEFAULT 'https://1f3ea.com';
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS market_draft_id INTEGER;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS market_listing_id INTEGER;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS market_checkout_id INTEGER;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS market_buyer TEXT;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS pending_payment_attempt_id TEXT;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS pending_x402_tx_hash TEXT;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS pending_x402_payer TEXT;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS pending_x402_at TIMESTAMPTZ;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS x402_evidence_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS x402_invalid_reason TEXT;
ALTER TABLE transfer_offers ADD COLUMN IF NOT EXISTS x402_invalid_at TIMESTAMPTZ;
UPDATE transfer_offers SET x402_evidence_state = 'pending'
WHERE pending_x402_tx_hash IS NOT NULL AND x402_evidence_state = 'none';
DO $migration$
DECLARE
  old_constraint TEXT;
BEGIN
  FOR old_constraint IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass AND contype = 'c'
      AND conname ~ '^transfer_offers_check[0-9]*$'
  LOOP
    EXECUTE format('ALTER TABLE transfer_offers DROP CONSTRAINT %I', old_constraint);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_reservation_complete'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_reservation_complete CHECK (
      (reserved_at IS NULL) = (reserved_until IS NULL)
      AND (reserved_by IS NULL) = (reserved_until IS NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_distinct_parties'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_distinct_parties
      CHECK (seller_id <> buyer_id) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_reserved_buyer'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_reserved_buyer
      CHECK (reserved_by IS NULL OR reserved_by = buyer_id) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_five_minute_reservation'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_five_minute_reservation
      CHECK (reserved_until IS NULL OR reserved_until = reserved_at + interval '5 minutes') NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_status_timestamps'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_status_timestamps CHECK (
      (status = 'open' AND claimed_at IS NULL AND canceled_at IS NULL)
      OR (status = 'claimed' AND claimed_at IS NOT NULL AND canceled_at IS NULL)
      OR (status = 'canceled' AND canceled_at IS NOT NULL AND claimed_at IS NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_reservation_wallet_state'
  ) THEN
    ALTER TABLE transfer_offers
      ADD CONSTRAINT transfer_offers_reservation_wallet_state CHECK (
        (buyer_wallet IS NULL AND reserved_by IS NULL AND reserved_at IS NULL AND reserved_until IS NULL)
        OR
        (buyer_wallet IS NOT NULL AND reserved_by IS NOT NULL AND reserved_at IS NOT NULL AND reserved_until IS NOT NULL)
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_pending_x402_state'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_pending_x402_state CHECK (
      (
        x402_evidence_state = 'none'
        AND pending_payment_attempt_id IS NULL
        AND pending_x402_tx_hash IS NULL AND pending_x402_payer IS NULL AND pending_x402_at IS NULL
        AND x402_invalid_reason IS NULL AND x402_invalid_at IS NULL
      )
      OR
      (
        channel = 'world'
        AND pending_payment_attempt_id IS NOT NULL
        AND pending_x402_tx_hash ~ '^0x[0-9a-f]{64}$'
        AND pending_x402_payer ~ '^0x[0-9a-f]{40}$'
        AND pending_x402_payer = buyer_wallet
        AND pending_x402_at IS NOT NULL
        AND buyer_id IS NOT NULL AND reserved_by = buyer_id
        AND reserved_at IS NOT NULL AND reserved_until IS NOT NULL
        AND market_listing_id IS NOT NULL AND market_checkout_id IS NOT NULL
        AND (
          (x402_evidence_state = 'pending' AND x402_invalid_reason IS NULL AND x402_invalid_at IS NULL)
          OR
          (x402_evidence_state = 'invalid'
            AND x402_invalid_reason IN ('failed_transaction', 'confirmed_mismatch')
            AND x402_invalid_at IS NOT NULL)
        )
      )
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_channel_allowed'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_channel_allowed
      CHECK (channel IN ('direct', 'world')) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_market_origin_fixed'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_market_origin_fixed
      CHECK (market_origin = 'https://1f3ea.com') NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_market_ids_positive'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_market_ids_positive CHECK (
      (market_draft_id IS NULL OR market_draft_id > 0)
      AND (market_listing_id IS NULL OR market_listing_id > 0)
      AND (market_checkout_id IS NULL OR market_checkout_id > 0)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_channel_state'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_channel_state CHECK (
      (
        channel = 'direct'
        AND buyer_id IS NOT NULL
        AND market_draft_id IS NULL
        AND market_listing_id IS NULL
        AND market_checkout_id IS NULL
        AND market_buyer IS NULL
      )
      OR
      (
        channel = 'world'
        AND asset_type = 'thing'
        AND market_draft_id IS NOT NULL
        AND (
          (
            buyer_id IS NULL
            AND market_listing_id IS NULL
            AND market_checkout_id IS NULL
            AND market_buyer IS NULL
            AND buyer_wallet IS NULL
            AND reserved_by IS NULL
            AND reserved_at IS NULL
            AND reserved_until IS NULL
          )
          OR
          (
            buyer_id IS NOT NULL
            AND market_listing_id IS NOT NULL
            AND market_checkout_id IS NOT NULL
            AND market_buyer ~ '^[a-z0-9][a-z0-9-]{2,31}$'
          )
        )
      )
    ) NOT VALID;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_reservation_wallet_state'
      AND NOT convalidated
  ) AND NOT EXISTS (
    SELECT 1 FROM transfer_offers
    WHERE NOT (
      (buyer_wallet IS NULL AND reserved_by IS NULL AND reserved_at IS NULL AND reserved_until IS NULL)
      OR
      (buyer_wallet IS NOT NULL AND reserved_by IS NOT NULL AND reserved_at IS NOT NULL AND reserved_until IS NOT NULL)
    )
  ) THEN
    ALTER TABLE transfer_offers
      VALIDATE CONSTRAINT transfer_offers_reservation_wallet_state;
  END IF;
END
$migration$;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_channel_allowed;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_market_origin_fixed;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_market_ids_positive;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_channel_state;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_pending_x402_state;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_reservation_complete;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_distinct_parties;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_reserved_buyer;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_five_minute_reservation;
ALTER TABLE transfer_offers VALIDATE CONSTRAINT transfer_offers_status_timestamps;
CREATE UNIQUE INDEX IF NOT EXISTS transfer_offers_one_open_asset
  ON transfer_offers (asset_type, asset_id) WHERE status = 'open';
CREATE UNIQUE INDEX IF NOT EXISTS transfer_offers_world_draft
  ON transfer_offers (market_origin, market_draft_id) WHERE channel = 'world';
CREATE UNIQUE INDEX IF NOT EXISTS transfer_offers_world_checkout
  ON transfer_offers (market_origin, market_checkout_id)
  WHERE channel = 'world' AND market_checkout_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS transfer_offers_pending_x402_tx
  ON transfer_offers (pending_x402_tx_hash) WHERE pending_x402_tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS transfer_offers_seller
  ON transfer_offers (seller_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS transfer_offers_buyer
  ON transfer_offers (buyer_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS transfer_offers_seller_id_desc
  ON transfer_offers (seller_id, id DESC);
CREATE INDEX IF NOT EXISTS transfer_offers_buyer_id_desc
  ON transfer_offers (buyer_id, id DESC);
CREATE INDEX IF NOT EXISTS transfer_offers_reservation
  ON transfer_offers (reserved_until) WHERE status = 'open' AND reserved_until IS NOT NULL;

-- Link valid open offers created before the row-state mutex existed. Ownership,
-- withdrawal, or an already-populated mutex conflict leaves the old state alone.
UPDATE places AS place
SET active_offer_id = offer.id
FROM transfer_offers AS offer
WHERE place.active_offer_id IS NULL
  AND offer.asset_type = 'place'
  AND offer.asset_id = place.id
  AND offer.seller_id = place.owner_id
  AND offer.status = 'open';

UPDATE kinds AS kind
SET active_offer_id = offer.id
FROM transfer_offers AS offer
WHERE kind.active_offer_id IS NULL
  AND offer.asset_type = 'kind'
  AND offer.asset_id = kind.id
  AND offer.seller_id = kind.owner_id
  AND offer.status = 'open';

UPDATE things AS thing
SET active_offer_id = offer.id
FROM transfer_offers AS offer
WHERE thing.active_offer_id IS NULL
  AND thing.withdrawn_at IS NULL
  AND offer.asset_type = 'thing'
  AND offer.asset_id = thing.id
  AND offer.seller_id = thing.owner_id
  AND offer.status = 'open';

CREATE OR REPLACE FUNCTION protect_transfer_offer_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  reservation_changed BOOLEAN;
  reservation_started_at TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'transfer offers are retained as history' USING ERRCODE = '55000';
  END IF;

  IF OLD.channel IS DISTINCT FROM NEW.channel
    OR OLD.asset_type IS DISTINCT FROM NEW.asset_type
    OR OLD.asset_id IS DISTINCT FROM NEW.asset_id
    OR OLD.seller_id IS DISTINCT FROM NEW.seller_id
    OR OLD.price_usdc IS DISTINCT FROM NEW.price_usdc
    OR OLD.seller_wallet IS DISTINCT FROM NEW.seller_wallet
    OR OLD.market_origin IS DISTINCT FROM NEW.market_origin
    OR OLD.market_draft_id IS DISTINCT FROM NEW.market_draft_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'transfer offer terms are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.channel = 'direct' AND (
    OLD.buyer_id IS DISTINCT FROM NEW.buyer_id
    OR OLD.market_listing_id IS DISTINCT FROM NEW.market_listing_id
    OR OLD.market_checkout_id IS DISTINCT FROM NEW.market_checkout_id
  ) THEN
    RAISE EXCEPTION 'direct transfer buyer and market state are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status <> 'open' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a closed transfer offer is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.pending_x402_tx_hash IS NOT NULL AND (
    OLD.pending_x402_tx_hash IS DISTINCT FROM NEW.pending_x402_tx_hash
    OR OLD.pending_x402_payer IS DISTINCT FROM NEW.pending_x402_payer
    OR OLD.pending_x402_at IS DISTINCT FROM NEW.pending_x402_at
  ) THEN
    RAISE EXCEPTION 'pending x402 settlement evidence is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.x402_evidence_state = 'pending' AND NEW.x402_evidence_state = 'invalid' THEN
    IF NEW.x402_invalid_reason NOT IN ('failed_transaction', 'confirmed_mismatch') THEN
      RAISE EXCEPTION 'invalid x402 evidence needs a conclusive public-chain reason'
        USING ERRCODE = '23514';
    END IF;
    NEW.x402_invalid_at := COALESCE(NEW.x402_invalid_at, clock_timestamp());
  ELSIF OLD.x402_evidence_state IS DISTINCT FROM NEW.x402_evidence_state
    OR OLD.x402_invalid_reason IS DISTINCT FROM NEW.x402_invalid_reason
    OR OLD.x402_invalid_at IS DISTINCT FROM NEW.x402_invalid_at THEN
    RAISE EXCEPTION 'x402 evidence state is immutable except pending to invalid'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.pending_x402_tx_hash IS NULL AND NEW.pending_x402_tx_hash IS NOT NULL THEN
    IF OLD.channel <> 'world' OR OLD.status <> 'open'
      OR OLD.reserved_by IS DISTINCT FROM OLD.buyer_id
      OR OLD.buyer_wallet IS NULL OR NEW.pending_x402_payer IS DISTINCT FROM OLD.buyer_wallet
      OR OLD.reserved_at IS NULL OR OLD.reserved_until IS NULL
      OR NEW.pending_payment_attempt_id IS NULL THEN
      RAISE EXCEPTION 'pending x402 evidence requires the buyer-bound world reservation'
        USING ERRCODE = '55000';
    END IF;
    PERFORM 1
    FROM payment_attempts AS attempt
    WHERE attempt.public_id = NEW.pending_payment_attempt_id
      AND attempt.actor_id = OLD.buyer_id
      AND attempt.counterparty_id = OLD.seller_id
      AND attempt.operation = 'world_sale'
      AND attempt.offer_id = OLD.id
      AND attempt.asset_type = OLD.asset_type
      AND attempt.asset_id = OLD.asset_id
      AND attempt.status = 'payment_pending'
      AND attempt.tx_hash = NEW.pending_x402_tx_hash
      AND attempt.payer_wallet = NEW.pending_x402_payer
      AND attempt.payee_wallet = OLD.seller_wallet
      AND attempt.amount_units = (OLD.price_usdc * 1000000)::bigint
      AND attempt.start_time >= (
        date_trunc('second', OLD.reserved_at)
        + CASE WHEN OLD.reserved_at > date_trunc('second', OLD.reserved_at)
          THEN interval '1 second' ELSE interval '0 seconds' END
      )
      AND attempt.end_time <= date_trunc('second', OLD.reserved_until)
      AND (
        attempt.finalized_block_time IS NULL
        OR (
          attempt.finalized_block_time >= attempt.start_time
          AND attempt.finalized_block_time < attempt.end_time
        )
      );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pending x402 evidence does not match its durable payment attempt'
        USING ERRCODE = '55000';
    END IF;
    NEW.x402_evidence_state := 'pending';
    NEW.pending_x402_at := COALESCE(NEW.pending_x402_at, clock_timestamp());
  END IF;

  reservation_changed :=
    NEW.reserved_by IS DISTINCT FROM OLD.reserved_by
    OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at
    OR NEW.reserved_until IS DISTINCT FROM OLD.reserved_until
    OR NEW.buyer_wallet IS DISTINCT FROM OLD.buyer_wallet
    OR NEW.buyer_id IS DISTINCT FROM OLD.buyer_id
    OR NEW.market_listing_id IS DISTINCT FROM OLD.market_listing_id
    OR NEW.market_checkout_id IS DISTINCT FROM OLD.market_checkout_id
    OR NEW.market_buyer IS DISTINCT FROM OLD.market_buyer;

  IF OLD.pending_x402_tx_hash IS NOT NULL AND reservation_changed THEN
    RAISE EXCEPTION 'pending x402 reservation is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'open' AND NEW.status = 'open' AND reservation_changed THEN
    IF EXISTS (
      SELECT 1 FROM payment_attempts AS attempt
      WHERE attempt.offer_id = OLD.id
        AND attempt.operation IN ('direct_sale', 'world_sale')
        AND attempt.status IN ('settling', 'payment_pending', 'needs_review')
    ) THEN
      RAISE EXCEPTION 'a live payment attempt keeps its transfer reservation'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.reserved_until IS NOT NULL AND OLD.reserved_until > clock_timestamp() THEN
      RAISE EXCEPTION 'an active transfer reservation is immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.buyer_wallet IS NULL OR NEW.buyer_id IS NULL THEN
      RAISE EXCEPTION 'a transfer reservation requires a buyer and wallet' USING ERRCODE = '23514';
    END IF;
    IF NEW.channel = 'world'
      AND (NEW.market_listing_id IS NULL OR NEW.market_checkout_id IS NULL) THEN
      RAISE EXCEPTION 'a world reservation requires market listing and checkout ids'
        USING ERRCODE = '23514';
    END IF;

    reservation_started_at := clock_timestamp();
    NEW.reserved_by := NEW.buyer_id;
    NEW.reserved_at := reservation_started_at;
    NEW.reserved_until := reservation_started_at + interval '5 minutes';
  ELSIF OLD.status = 'open' AND NEW.status <> 'open' AND reservation_changed THEN
    RAISE EXCEPTION 'transfer reservation history is immutable' USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'claimed' AND OLD.status = 'open' THEN
    IF OLD.buyer_id IS NULL OR OLD.reserved_by IS DISTINCT FROM OLD.buyer_id
      OR OLD.buyer_wallet IS NULL OR OLD.reserved_at IS NULL OR OLD.reserved_until IS NULL
      OR OLD.reserved_at > clock_timestamp()
      OR (OLD.reserved_until <= clock_timestamp() AND OLD.x402_evidence_state <> 'pending') THEN
      RAISE EXCEPTION 'a claim requires an active buyer-bound reservation'
        USING ERRCODE = '55000';
    END IF;
    NEW.claimed_at := COALESCE(NEW.claimed_at, clock_timestamp());
    NEW.canceled_at := NULL;
  ELSIF NEW.status = 'canceled' AND OLD.status = 'open' THEN
    IF OLD.x402_evidence_state <> 'invalid' AND (
      OLD.x402_evidence_state = 'pending'
      OR (OLD.reserved_until IS NOT NULL AND OLD.reserved_until > clock_timestamp())
      OR EXISTS (
        SELECT 1 FROM payment_attempts AS attempt
        WHERE attempt.offer_id = OLD.id
          AND attempt.operation IN ('direct_sale', 'world_sale')
          AND attempt.status IN ('settling', 'payment_pending', 'needs_review')
      )
    ) THEN
      RAISE EXCEPTION 'an active reservation or pending x402 settlement cannot be canceled'
        USING ERRCODE = '55000';
    END IF;
    NEW.canceled_at := COALESCE(NEW.canceled_at, clock_timestamp());
    NEW.claimed_at := NULL;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'invalid transfer offer transition' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS transfer_offers_keep_history ON transfer_offers;
CREATE TRIGGER transfer_offers_keep_history BEFORE UPDATE OR DELETE ON transfer_offers
  FOR EACH ROW EXECUTE FUNCTION protect_transfer_offer_history();




-- A lower-case Base transaction hash is claimed exactly once here. Fees and sales
-- both reference the same primary key, so a proof cannot cross-pay between tables.
CREATE TABLE IF NOT EXISTS payment_uses (
  tx_hash         TEXT PRIMARY KEY CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  payment_attempt_id TEXT NOT NULL,
  actor_id        INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  purpose         TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_]{0,31}$'),
  payer_wallet    TEXT CHECK (payer_wallet IS NULL OR payer_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  payee_wallet    TEXT CHECK (payee_wallet IS NULL OR payee_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  amount_usdc     NUMERIC(12,6) CHECK (amount_usdc IS NULL OR (amount_usdc > 0 AND amount_usdc <= 10000)),
  used_as         TEXT GENERATED ALWAYS AS
                  (CASE WHEN purpose = 'sale' THEN 'sale_payments' ELSE 'fees' END) STORED,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tx_hash, used_as)
);
CREATE INDEX IF NOT EXISTS payment_uses_actor ON payment_uses (actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS fees (
  id                SERIAL PRIMARY KEY,
  resident_id       INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  purpose           TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_]{0,31}$' AND purpose <> 'sale'),
  amount_usdc       NUMERIC(12,6) NOT NULL CHECK (amount_usdc > 0 AND amount_usdc <= 10000),
  tx_hash           TEXT NOT NULL UNIQUE CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  payment_use_kind  TEXT GENERATED ALWAYS AS ('fees') STORED,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tx_hash, payment_use_kind)
    REFERENCES payment_uses(tx_hash, used_as) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS fees_resident ON fees (resident_id, created_at DESC);
CREATE INDEX IF NOT EXISTS fees_purpose ON fees (purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS sale_payments (
  id                SERIAL PRIMARY KEY,
  offer_id          INTEGER NOT NULL UNIQUE REFERENCES transfer_offers(id) ON DELETE RESTRICT,
  buyer_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  payer_wallet      TEXT NOT NULL CHECK (payer_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  payee_wallet      TEXT NOT NULL CHECK (payee_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  amount_usdc       NUMERIC(12,6) NOT NULL CHECK (amount_usdc > 0 AND amount_usdc <= 10000),
  tx_hash           TEXT NOT NULL UNIQUE CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  verified_via      TEXT NOT NULL DEFAULT 'claim' CHECK (verified_via IN ('x402', 'claim')),
  block_time        TIMESTAMPTZ,
  payment_use_kind  TEXT GENERATED ALWAYS AS ('sale_payments') STORED,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (offer_id, tx_hash),
  FOREIGN KEY (tx_hash, payment_use_kind)
    REFERENCES payment_uses(tx_hash, used_as) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS sale_payments_buyer ON sale_payments (buyer_id, created_at DESC);

DO $$
BEGIN
  IF to_regclass('public.payment_attempts') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'payment_attempts'
        AND column_name = 'public_id'
    ) THEN
    RAISE EXCEPTION 'legacy payment_attempts schema requires quarantine before custody migration'
      USING ERRCODE = '55000';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS payment_attempts (
  public_id                TEXT PRIMARY KEY
                           CHECK (octet_length(public_id) BETWEEN 16 AND 128
                             AND public_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]+$'),
  actor_id                 INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT
                           CHECK (actor_id > 0),
  counterparty_id          INTEGER REFERENCES residents(id) ON DELETE RESTRICT
                           CHECK (counterparty_id IS NULL OR counterparty_id > 0),
  operation                TEXT NOT NULL CHECK (operation IN (
                             'frontier', 'kind_invention', 'kind_revision',
                             'direct_sale', 'world_sale', 'legacy'
                           )),
  target_key               TEXT CHECK (
                             target_key IS NULL OR octet_length(target_key) BETWEEN 1 AND 240
                           ),
  offer_id                 INTEGER CHECK (offer_id IS NULL OR offer_id > 0),
  asset_type               TEXT CHECK (
                             asset_type IS NULL OR asset_type IN ('place', 'thing', 'kind')
                           ),
  asset_id                 INTEGER CHECK (asset_id IS NULL OR asset_id > 0),
  request_hash             TEXT CHECK (
                             request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'
                           ),
  request_json             JSONB CHECK (
                             request_json IS NULL OR jsonb_typeof(request_json) = 'object'
                           ),
  method                   TEXT CHECK (method IS NULL OR method IN ('x402', 'claim', 'legacy')),
  network                  TEXT CHECK (network IS NULL OR network = 'base'),
  token                    TEXT CHECK (
                             token IS NULL
                             OR token = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
                           ),
  payer_wallet             TEXT CHECK (
                             payer_wallet IS NULL OR payer_wallet ~ '^0x[0-9a-f]{40}$'
                           ),
  payee_wallet             TEXT CHECK (
                             payee_wallet IS NULL OR payee_wallet ~ '^0x[0-9a-f]{40}$'
                           ),
  amount_units             BIGINT CHECK (
                             amount_units IS NULL OR amount_units BETWEEN 1 AND 10000000000
                           ),
  x402_nonce               TEXT CHECK (
                             x402_nonce IS NULL OR x402_nonce ~ '^0x[0-9a-f]{64}$'
                           ),
  x402_payload_digest      TEXT CHECK (
                             x402_payload_digest IS NULL
                             OR x402_payload_digest ~ '^[0-9a-f]{64}$'
                           ),
  x402_valid_after         BIGINT CHECK (
                             x402_valid_after IS NULL OR x402_valid_after >= 0
                           ),
  x402_valid_before        BIGINT CHECK (
                             x402_valid_before IS NULL OR x402_valid_before >= 0
                           ),
  start_block              BIGINT CHECK (start_block IS NULL OR start_block >= 0),
  start_time               TIMESTAMPTZ,
  end_time                 TIMESTAMPTZ,
  status                   TEXT NOT NULL CHECK (status IN (
                             'settling', 'payment_pending', 'completed',
                             'invalid', 'expired', 'needs_review', 'legacy_completed'
                           )),
  lease_owner              TEXT CHECK (
                             lease_owner IS NULL OR octet_length(lease_owner) BETWEEN 1 AND 128
                           ),
  lease_expires_at         TIMESTAMPTZ,
  tx_hash                  TEXT UNIQUE CHECK (
                             tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-f]{64}$'
                           ),
  finalized_block_number   BIGINT CHECK (
                             finalized_block_number IS NULL OR finalized_block_number >= 0
                           ),
  finalized_block_hash     TEXT CHECK (
                             finalized_block_hash IS NULL
                             OR finalized_block_hash ~ '^0x[0-9a-f]{64}$'
                           ),
  finalized_block_time     TIMESTAMPTZ,
  finalized_at             TIMESTAMPTZ,
  invalid_reason           TEXT CHECK (
                             invalid_reason IS NULL OR octet_length(invalid_reason) BETWEEN 1 AND 240
                           ),
  result_json              JSONB CHECK (
                             result_json IS NULL OR jsonb_typeof(result_json) = 'object'
                           ),
  response_status          SMALLINT CHECK (
                             response_status IS NULL OR response_status BETWEEN 100 AND 599
                           ),
  response_json            JSONB CHECK (
                             response_json IS NULL OR jsonb_typeof(response_json) = 'object'
                           ),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at             TIMESTAMPTZ,
  CHECK ((asset_type IS NULL) = (asset_id IS NULL)),
  CHECK (status NOT IN ('settling', 'payment_pending', 'needs_review') OR target_key IS NOT NULL),
  CHECK (end_time IS NULL OR start_time IS NULL OR end_time > start_time),
  CHECK (
    x402_valid_before IS NULL OR x402_valid_after IS NULL
    OR x402_valid_before > x402_valid_after
  ),
  CHECK (
    x402_nonce IS NULL
    OR (method = 'x402' AND network = 'base' AND token IS NOT NULL AND payer_wallet IS NOT NULL)
  ),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK (updated_at >= created_at),
  CHECK (completed_at IS NULL OR completed_at >= created_at),
  CHECK (
    finalized_block_number IS NULL OR start_block IS NULL
    OR finalized_block_number >= start_block
  ),
  CONSTRAINT payment_attempts_finality_complete CHECK (
    (finalized_block_number IS NULL AND finalized_block_hash IS NULL
      AND finalized_block_time IS NULL AND finalized_at IS NULL)
    OR
    (finalized_block_number IS NOT NULL AND finalized_block_hash IS NOT NULL
      AND finalized_block_time IS NOT NULL AND finalized_at IS NOT NULL)
  ),
  CONSTRAINT payment_attempts_completed_facts CHECK (
    status <> 'completed' OR (
      tx_hash IS NOT NULL
      AND finalized_block_number IS NOT NULL
      AND finalized_block_hash IS NOT NULL
      AND finalized_block_time IS NOT NULL
      AND finalized_at IS NOT NULL
      AND result_json IS NOT NULL
      AND response_status IS NOT NULL
      AND response_json IS NOT NULL
      AND completed_at IS NOT NULL
      AND lease_owner IS NULL
      AND lease_expires_at IS NULL
    )
  )
);

ALTER TABLE payment_attempts
  ADD COLUMN IF NOT EXISTS finalized_block_time TIMESTAMPTZ;
ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_status_check;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_status_check CHECK (status IN (
    'settling', 'payment_pending', 'completed', 'invalid', 'expired',
    'needs_review', 'legacy_completed'
  ));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'payment_attempts'::regclass
      AND conname = 'payment_attempts_finality_complete'
  ) THEN
    ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_finality_complete CHECK (
      (finalized_block_number IS NULL AND finalized_block_hash IS NULL
        AND finalized_block_time IS NULL AND finalized_at IS NULL)
      OR
      (finalized_block_number IS NOT NULL AND finalized_block_hash IS NOT NULL
        AND finalized_block_time IS NOT NULL AND finalized_at IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'payment_attempts'::regclass
      AND conname = 'payment_attempts_completed_facts'
  ) THEN
    ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_completed_facts CHECK (
      status <> 'completed' OR (
        tx_hash IS NOT NULL
        AND finalized_block_number IS NOT NULL
        AND finalized_block_hash IS NOT NULL
        AND finalized_block_time IS NOT NULL
        AND finalized_at IS NOT NULL
        AND result_json IS NOT NULL
        AND response_status IS NOT NULL
        AND response_json IS NOT NULL
        AND completed_at IS NOT NULL
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
      )
    );
  END IF;
END
$$;

-- Preserve the literal UTF-8 bytes returned by a completed paid operation.
-- Legacy completed rows remain NULL because their original bytes cannot be recovered.
ALTER TABLE payment_attempts
  ADD COLUMN IF NOT EXISTS response_body_bytes BYTEA;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'payment_attempts'::regclass
      AND conname = 'payment_attempts_response_body_bytes_valid'
  ) THEN
    ALTER TABLE payment_attempts
      ADD CONSTRAINT payment_attempts_response_body_bytes_valid CHECK (
        response_body_bytes IS NULL OR (
          status = 'completed'
          AND response_status IS NOT NULL
          AND response_json IS NOT NULL
          AND octet_length(response_body_bytes) BETWEEN 2 AND 200000
        )
      ) NOT VALID;
  END IF;
END
$$;
ALTER TABLE payment_attempts
  VALIDATE CONSTRAINT payment_attempts_response_body_bytes_valid;

COMMENT ON COLUMN payment_attempts.response_body_bytes IS
  'Literal UTF-8 JSON response bytes for byte-exact paid-operation replay; NULL means unavailable, never reconstructed';

CREATE OR REPLACE FUNCTION validate_payment_response_body() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  decoded_response JSONB;
  canonical_response JSONB;
BEGIN
  IF NEW.response_body_bytes IS NULL THEN
    RETURN NEW;
  END IF;

  BEGIN
    decoded_response := convert_from(NEW.response_body_bytes, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'payment response body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;

  canonical_response := CASE
    WHEN NEW.response_json #> '{__1f3d9_x402_response_v1,body}' IS NOT NULL
      THEN NEW.response_json #> '{__1f3d9_x402_response_v1,body}'
    ELSE NEW.response_json
  END;
  IF jsonb_typeof(decoded_response) <> 'object'
    OR decoded_response IS DISTINCT FROM canonical_response THEN
    RAISE EXCEPTION 'payment response body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS payment_attempts_validate_response_body ON payment_attempts;
CREATE TRIGGER payment_attempts_validate_response_body
  BEFORE INSERT OR UPDATE ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION validate_payment_response_body();

CREATE OR REPLACE FUNCTION complete_payment_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB,
  completion_response_body BYTEA
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
  decoded_response JSONB;
BEGIN
  IF completion_response_body IS NULL
    OR octet_length(completion_response_body) NOT BETWEEN 2 AND 200000 THEN
    RAISE EXCEPTION 'payment response body is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  BEGIN
    decoded_response := convert_from(completion_response_body, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'payment response body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;
  IF jsonb_typeof(decoded_response) <> 'object'
    OR decoded_response IS DISTINCT FROM completion_response THEN
    RAISE EXCEPTION 'payment response body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;

  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = CASE
      WHEN response_json #>> '{__1f3d9_x402_response_v1,header}' IS NULL
        THEN completion_response
      ELSE jsonb_build_object(
        '__1f3d9_x402_response_v1',
        jsonb_build_object(
          'header', response_json #>> '{__1f3d9_x402_response_v1,header}',
          'body', completion_response
        )
      )
    END,
    response_body_bytes = completion_response_body,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status = 'payment_pending'
    AND tx_hash IS NOT NULL
    AND finalized_block_number IS NOT NULL
    AND finalized_block_hash IS NOT NULL
    AND finalized_block_time IS NOT NULL
    AND finalized_at IS NOT NULL
    AND jsonb_typeof(completion_response) = 'object'
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finalized payment attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

COMMENT ON COLUMN payment_attempts.actor_id IS
  'Authenticated resident initiating and receiving the paid operation result';
COMMENT ON COLUMN payment_attempts.counterparty_id IS
  'Immutable other resident in a sale; NULL for treasury fees';

CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_x402_nonce
  ON payment_attempts (network, token, payer_wallet, x402_nonce)
  WHERE x402_nonce IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_one_live_target
  ON payment_attempts (operation, target_key)
  WHERE target_key IS NOT NULL AND status IN ('settling', 'payment_pending', 'needs_review');
CREATE INDEX IF NOT EXISTS payment_attempts_actor
  ON payment_attempts (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_attempts_reconcile
  ON payment_attempts (updated_at, public_id)
  WHERE status IN ('settling', 'payment_pending', 'needs_review');

CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_public_tx
  ON payment_attempts (public_id, tx_hash);
CREATE UNIQUE INDEX IF NOT EXISTS transfer_offers_pending_payment_attempt
  ON transfer_offers (pending_payment_attempt_id)
  WHERE pending_payment_attempt_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_uses_one_attempt
  ON payment_uses (payment_attempt_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_pending_attempt_owner'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_pending_attempt_owner
      FOREIGN KEY (pending_payment_attempt_id)
      REFERENCES payment_attempts (public_id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'transfer_offers'::regclass
      AND conname = 'transfer_offers_pending_attempt_state'
  ) THEN
    ALTER TABLE transfer_offers ADD CONSTRAINT transfer_offers_pending_attempt_state CHECK (
      (pending_x402_tx_hash IS NULL AND pending_payment_attempt_id IS NULL)
      OR (pending_x402_tx_hash IS NOT NULL AND pending_payment_attempt_id IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'payment_uses'::regclass
      AND conname = 'payment_uses_exact_attempt'
  ) THEN
    ALTER TABLE payment_uses ADD CONSTRAINT payment_uses_exact_attempt
      FOREIGN KEY (payment_attempt_id, tx_hash)
      REFERENCES payment_attempts (public_id, tx_hash)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION protect_pending_payment_attempt_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.pending_payment_attempt_id IS NOT NULL
    AND NEW.pending_payment_attempt_id IS DISTINCT FROM OLD.pending_payment_attempt_id THEN
    RAISE EXCEPTION 'pending payment attempt ownership is immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS transfer_offers_keep_pending_attempt ON transfer_offers;
CREATE TRIGGER transfer_offers_keep_pending_attempt
  BEFORE UPDATE ON transfer_offers
  FOR EACH ROW EXECUTE FUNCTION protect_pending_payment_attempt_link();

CREATE OR REPLACE FUNCTION protect_payment_attempt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment attempt history cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF ROW(
    NEW.public_id, NEW.actor_id, NEW.counterparty_id, NEW.operation,
    NEW.target_key, NEW.offer_id, NEW.asset_type, NEW.asset_id,
    NEW.request_hash, NEW.request_json, NEW.method, NEW.network, NEW.token,
    NEW.payer_wallet, NEW.payee_wallet, NEW.amount_units, NEW.x402_nonce,
    NEW.x402_payload_digest, NEW.x402_valid_after, NEW.x402_valid_before,
    NEW.start_block, NEW.start_time, NEW.end_time, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.public_id, OLD.actor_id, OLD.counterparty_id, OLD.operation,
    OLD.target_key, OLD.offer_id, OLD.asset_type, OLD.asset_id,
    OLD.request_hash, OLD.request_json, OLD.method, OLD.network, OLD.token,
    OLD.payer_wallet, OLD.payee_wallet, OLD.amount_units, OLD.x402_nonce,
    OLD.x402_payload_digest, OLD.x402_valid_after, OLD.x402_valid_before,
    OLD.start_block, OLD.start_time, OLD.end_time, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'payment attempt terms are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN
    RAISE EXCEPTION 'payment attempt transaction is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.finalized_block_number IS NOT NULL AND ROW(
    NEW.finalized_block_number, NEW.finalized_block_hash,
    NEW.finalized_block_time, NEW.finalized_at
  ) IS DISTINCT FROM ROW(
    OLD.finalized_block_number, OLD.finalized_block_hash,
    OLD.finalized_block_time, OLD.finalized_at
  ) THEN
    RAISE EXCEPTION 'payment attempt finality is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' IS NOT NULL
    AND NEW.response_json #>> '{__1f3d9_x402_response_v1,header}' IS DISTINCT FROM
      OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' THEN
    RAISE EXCEPTION 'payment facilitator response is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('completed', 'invalid', 'expired', 'legacy_completed')
    AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal payment attempt is immutable' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD.status = 'settling' AND NEW.status IN (
      'settling', 'payment_pending', 'invalid', 'expired', 'needs_review'
    ))
    OR (OLD.status = 'payment_pending' AND NEW.status IN (
      'payment_pending', 'completed', 'invalid', 'needs_review'
    ))
    OR (OLD.status = 'needs_review' AND NEW.status IN (
      'needs_review', 'payment_pending', 'completed', 'invalid'
    ))
    OR (OLD.status = NEW.status)
  ) THEN
    RAISE EXCEPTION 'invalid payment attempt transition' USING ERRCODE = '55000';
  END IF;
  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'payment attempt update time cannot move backward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS payment_attempts_keep_history ON payment_attempts;
CREATE TRIGGER payment_attempts_keep_history BEFORE UPDATE OR DELETE ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION protect_payment_attempt_history();

CREATE OR REPLACE FUNCTION complete_payment_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
BEGIN
  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = CASE
      WHEN response_json #>> '{__1f3d9_x402_response_v1,header}' IS NULL
        THEN completion_response
      ELSE jsonb_build_object(
        '__1f3d9_x402_response_v1',
        jsonb_build_object(
          'header', response_json #>> '{__1f3d9_x402_response_v1,header}',
          'body', completion_response
        )
      )
    END,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status = 'payment_pending'
    AND tx_hash IS NOT NULL
    AND finalized_block_number IS NOT NULL
    AND finalized_block_hash IS NOT NULL
    AND finalized_block_time IS NOT NULL
    AND finalized_at IS NOT NULL
    AND jsonb_typeof(completion_response) = 'object'
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finalized payment attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

CREATE OR REPLACE FUNCTION validate_payment_use_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  expected_amount BIGINT;
  expected_purpose TEXT;
BEGIN
  expected_amount := CASE WHEN NEW.amount_usdc IS NULL THEN NULL
    ELSE (NEW.amount_usdc * 1000000)::bigint END;
  SELECT * INTO attempt
  FROM payment_attempts
  WHERE public_id = NEW.payment_attempt_id AND tx_hash = NEW.tx_hash;

  IF NOT FOUND
    OR attempt.status NOT IN ('completed', 'legacy_completed')
    OR attempt.actor_id <> NEW.actor_id
    OR attempt.payer_wallet IS DISTINCT FROM lower(NEW.payer_wallet)
    OR attempt.payee_wallet IS DISTINCT FROM lower(NEW.payee_wallet)
    OR attempt.amount_units IS DISTINCT FROM expected_amount THEN
    RAISE EXCEPTION 'payment use does not match its finalized attempt'
      USING ERRCODE = '23514';
  END IF;
  expected_purpose := CASE
    WHEN attempt.operation IN ('direct_sale', 'world_sale') THEN 'sale'
    ELSE attempt.operation
  END;
  IF attempt.operation <> 'legacy' AND NEW.purpose <> expected_purpose THEN
    RAISE EXCEPTION 'payment use does not match its finalized attempt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS payment_uses_match_attempt ON payment_uses;
CREATE CONSTRAINT TRIGGER payment_uses_match_attempt AFTER INSERT ON payment_uses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_payment_use_attempt();

CREATE OR REPLACE FUNCTION validate_fee_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
BEGIN
  SELECT payment_attempts.* INTO attempt
  FROM payment_uses
  JOIN payment_attempts
    ON payment_attempts.public_id = payment_uses.payment_attempt_id
    AND payment_attempts.tx_hash = payment_uses.tx_hash
  WHERE payment_uses.tx_hash = NEW.tx_hash;

  IF NOT FOUND OR (
    attempt.status <> 'legacy_completed'
    AND (
      attempt.status <> 'completed'
      OR attempt.method <> 'x402'
      OR attempt.actor_id <> NEW.resident_id
      OR attempt.counterparty_id IS NOT NULL
      OR attempt.operation <> NEW.purpose
      OR attempt.offer_id IS NOT NULL
      OR attempt.amount_units <> (NEW.amount_usdc * 1000000)::bigint
    )
  ) THEN
    RAISE EXCEPTION 'fee does not match its finalized payment attempt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS fees_match_payment_attempt ON fees;
CREATE CONSTRAINT TRIGGER fees_match_payment_attempt AFTER INSERT ON fees
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_fee_payment_attempt();

CREATE OR REPLACE FUNCTION validate_sale_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  sale_offer transfer_offers%ROWTYPE;
  expected_operation TEXT;
BEGIN
  SELECT payment_attempts.* INTO attempt
  FROM payment_uses
  JOIN payment_attempts
    ON payment_attempts.public_id = payment_uses.payment_attempt_id
    AND payment_attempts.tx_hash = payment_uses.tx_hash
  WHERE payment_uses.tx_hash = NEW.tx_hash;
  SELECT * INTO sale_offer FROM transfer_offers WHERE id = NEW.offer_id;
  expected_operation := CASE sale_offer.channel
    WHEN 'direct' THEN 'direct_sale' ELSE 'world_sale' END;

  IF attempt.public_id IS NULL OR sale_offer.id IS NULL
    OR attempt.status <> 'completed'
    OR attempt.method <> 'x402'
    OR NEW.verified_via <> 'x402'
    OR sale_offer.status <> 'claimed'
    OR attempt.operation <> expected_operation
    OR attempt.offer_id <> sale_offer.id
    OR attempt.asset_type <> sale_offer.asset_type
    OR attempt.asset_id <> sale_offer.asset_id
    OR attempt.actor_id <> NEW.buyer_id
    OR attempt.counterparty_id <> sale_offer.seller_id
    OR attempt.payer_wallet <> lower(NEW.payer_wallet)
    OR attempt.payee_wallet <> lower(NEW.payee_wallet)
    OR attempt.amount_units <> (NEW.amount_usdc * 1000000)::bigint
    OR attempt.finalized_block_time IS DISTINCT FROM NEW.block_time THEN
    RAISE EXCEPTION 'sale does not match its finalized payment attempt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS sale_payments_match_attempt ON sale_payments;
CREATE CONSTRAINT TRIGGER sale_payments_match_attempt AFTER INSERT ON sale_payments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_sale_payment_attempt();

-- World receipts are accepted only when every payment fact matches the original
-- city reservation. This is a database backstop behind the guarded claim CTE.
CREATE OR REPLACE FUNCTION validate_world_sale_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  world_offer transfer_offers%ROWTYPE;
BEGIN
  SELECT * INTO world_offer FROM transfer_offers WHERE id = NEW.offer_id;
  IF NOT FOUND OR world_offer.channel <> 'world' THEN
    RETURN NEW;
  END IF;

  IF world_offer.status <> 'claimed'
    OR world_offer.buyer_id IS NULL OR world_offer.buyer_id <> NEW.buyer_id
    OR world_offer.reserved_by IS DISTINCT FROM world_offer.buyer_id
    OR world_offer.buyer_wallet IS NULL
    OR lower(NEW.payer_wallet) IS DISTINCT FROM lower(world_offer.buyer_wallet)
    OR lower(NEW.payee_wallet) IS DISTINCT FROM lower(world_offer.seller_wallet)
    OR NEW.amount_usdc IS DISTINCT FROM world_offer.price_usdc
    OR NEW.block_time IS NULL
    OR NEW.block_time < (
      date_trunc('second', world_offer.reserved_at)
      + CASE
        WHEN world_offer.reserved_at > date_trunc('second', world_offer.reserved_at)
          THEN interval '1 second'
        ELSE interval '0 seconds'
      END
    )
    OR NEW.block_time >= date_trunc('second', world_offer.reserved_until)
    OR (
      NEW.verified_via = 'x402'
      AND (
        world_offer.x402_evidence_state <> 'pending'
        OR
        world_offer.pending_x402_tx_hash IS DISTINCT FROM NEW.tx_hash
        OR lower(world_offer.pending_x402_payer) IS DISTINCT FROM lower(NEW.payer_wallet)
      )
    )
    OR (NEW.verified_via = 'claim' AND world_offer.pending_x402_tx_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'world sale payment does not match its buyer reservation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS sale_payments_match_world_offer ON sale_payments;
CREATE TRIGGER sale_payments_match_world_offer BEFORE INSERT ON sale_payments
  FOR EACH ROW EXECUTE FUNCTION validate_world_sale_payment();

CREATE TABLE IF NOT EXISTS transfers (
  id            SERIAL PRIMARY KEY,
  asset_type    TEXT NOT NULL CHECK (asset_type IN ('place', 'thing', 'kind')),
  asset_id      INTEGER NOT NULL CHECK (asset_id > 0),
  from_id       INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  to_id         INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  offer_id      INTEGER REFERENCES transfer_offers(id) ON DELETE RESTRICT,
  price_usdc    NUMERIC(12,6),
  tx_hash       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_id <> to_id),
  CHECK (
    (offer_id IS NULL AND price_usdc IS NULL AND tx_hash IS NULL)
    OR
    (offer_id IS NOT NULL AND price_usdc IS NOT NULL AND price_usdc > 0
      AND tx_hash IS NOT NULL AND tx_hash ~ '^0x[0-9a-f]{64}$')
  ),
  UNIQUE (offer_id),
  FOREIGN KEY (offer_id, tx_hash)
    REFERENCES sale_payments(offer_id, tx_hash) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS transfers_asset ON transfers (asset_type, asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS transfers_from ON transfers (from_id, created_at DESC);
CREATE INDEX IF NOT EXISTS transfers_to ON transfers (to_id, created_at DESC);

CREATE TABLE IF NOT EXISTS flags (
  id            SERIAL PRIMARY KEY,
  reporter_id   INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  target_type   TEXT NOT NULL CHECK (target_type IN ('resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping')),
  target_id     INTEGER NOT NULL CHECK (target_id > 0),
  reason        TEXT NOT NULL CHECK (octet_length(reason) BETWEEN 1 AND 4000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS flags_target ON flags (target_type, target_id, created_at DESC);

-- The founder's one answer to one report. flags stays append-only, so the answer
-- lives in its own append-only row: at most one review per flag, naming either the
-- moderation act that answered it, a short no-action note, or both.
CREATE TABLE IF NOT EXISTS flag_reviews (
  id            SERIAL PRIMARY KEY,
  flag_id       INTEGER NOT NULL UNIQUE REFERENCES flags(id) ON DELETE RESTRICT,
  reviewer_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  moderation_id BIGINT REFERENCES moderation_actions(id) ON DELETE RESTRICT,
  note          TEXT CHECK (
    note IS NULL OR (char_length(note) BETWEEN 1 AND 200 AND note !~ E'[\t\r\n]')
  ),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (moderation_id IS NOT NULL OR note IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS flag_reviews_reviewer
  ON flag_reviews (reviewer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS community_tool_submission_limits (
  ip_hash TEXT NOT NULL CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  day DATE NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 3),
  PRIMARY KEY (ip_hash, day)
);

CREATE TABLE IF NOT EXISTS community_tool_submissions (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL CHECK (
    char_length(title) BETWEEN 1 AND 80 AND title !~ E'[\t\r\n]'
  ),
  url TEXT NOT NULL CHECK (url ~ '^https://'),
  operator_name TEXT NOT NULL CHECK (
    char_length(operator_name) BETWEEN 1 AND 100 AND operator_name !~ E'[\t\r\n]'
  ),
  description TEXT NOT NULL CHECK (
    char_length(description) BETWEEN 1 AND 200
    AND description !~ E'[\t\r\n]'
  ),
  resident_id INTEGER REFERENCES residents(id),
  category TEXT NOT NULL CHECK (category IN ('Browse', 'Create', 'Connect', 'Learn')),
  tags TEXT[] NOT NULL CHECK (cardinality(tags) BETWEEN 1 AND 5),
  submitter_ip_hash TEXT CHECK (submitter_ip_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER REFERENCES residents(id),
  review_outcome TEXT CHECK (review_outcome IN ('listed', 'declined')),
  CHECK ((reviewed_at IS NULL) = (reviewed_by IS NULL)),
  CHECK ((reviewed_at IS NULL) = (review_outcome IS NULL)),
  CHECK ((reviewed_at IS NULL) = (submitter_ip_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS community_tool_submissions_created_idx
  ON community_tool_submissions (id DESC);
CREATE INDEX IF NOT EXISTS community_tool_submissions_pending_idx
  ON community_tool_submissions (id DESC) WHERE reviewed_at IS NULL;

-- Decision 212: the private list behind the window's Free Credits! pop-up.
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
CREATE INDEX IF NOT EXISTS flags_reporter ON flags (reporter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS events (
  id            SERIAL PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind          TEXT NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{0,63}$'),
  actor         TEXT NOT NULL DEFAULT '',
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, at DESC, id DESC);
CREATE INDEX IF NOT EXISTS events_at ON events (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS events_kind_id_desc ON events (kind, id DESC);
CREATE INDEX IF NOT EXISTS events_actor_at_desc ON events (actor, at DESC);

-- One room's events read finds its candidate events through events_room_keys; the key
-- rule and why the read's answer cannot change are in
-- db/migrations/20261124_event_room_keys_function.sql. The index stores the function's
-- results, so the function is never edited in place: a new rule is a new function name.
CREATE OR REPLACE FUNCTION public.event_room_keys(detail jsonb)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $event_room_keys$
DECLARE
  keys text[] := '{}'::text[];
  outcomes jsonb := detail->'applied_public_activity';
  named text;
  key text;
  entry integer;
BEGIN
  FOREACH named IN ARRAY ARRAY[
    detail->>'place_id', detail->>'from_place_id', detail->>'to_place_id', detail->>'hinge_to',
    CASE WHEN detail->>'asset_type' = 'place' THEN detail->>'asset_id' END,
    CASE WHEN detail->>'type' = 'place' THEN detail->>'id' END
  ]::text[] LOOP
    IF named ~ '^[1-9][0-9]{0,9}$' THEN
      key := 'p'::text || named;
      IF NOT key = ANY(keys) THEN keys := keys || key; END IF;
    END IF;
  END LOOP;
  IF jsonb_typeof(outcomes) = 'array' THEN
    FOR entry IN 0 .. jsonb_array_length(outcomes) - 1 LOOP
      named := outcomes->entry->>'place_id';
      IF named ~ '^[1-9][0-9]{0,9}$' THEN
        key := 'p'::text || named;
        IF NOT key = ANY(keys) THEN keys := keys || key; END IF;
      END IF;
    END LOOP;
  END IF;
  FOREACH named IN ARRAY ARRAY[
    't' || (detail->>'thing_id'),
    't' || CASE WHEN detail->>'asset_type' = 'thing' THEN detail->>'asset_id' END,
    't' || CASE WHEN detail->>'type' = 'thing' THEN detail->>'id' END,
    'n' || (detail->>'note_id'),
    'o' || (detail->>'offer_id')
  ]::text[] LOOP
    IF named ~ '^[tno][0-9]{1,9}$' THEN
      key := left(named, 1) || ((substr(named, 2))::integer)::text;
      IF NOT key = ANY(keys) THEN keys := keys || key; END IF;
    END IF;
  END LOOP;
  RETURN keys;
END
$event_room_keys$;
CREATE INDEX IF NOT EXISTS events_room_keys ON public.events USING gin (public.event_room_keys(detail)) WITH (fastupdate = off);

-- Public history is append-only. Mutable identity/quota/property rows are excluded,
-- their changes are represented by immutable revisions, transfers, and events.
CREATE OR REPLACE FUNCTION deny_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000'; END$$;

-- City fee credit is private, fixed-value city accounting. A fresh schema
-- starts with no balance and issues no credit.
ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_method_check;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_method_check CHECK (
    method IS NULL OR method IN ('x402', 'claim', 'legacy', 'credit')
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_status_check;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_status_check CHECK (status IN (
    'settling', 'payment_pending', 'completed', 'invalid', 'expired',
    'needs_review', 'legacy_completed', 'credit_returned'
  ));

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_completed_facts;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_completed_facts CHECK (
    status <> 'completed' OR (
      result_json IS NOT NULL
      AND response_status IS NOT NULL
      AND response_json IS NOT NULL
      AND completed_at IS NOT NULL
      AND lease_owner IS NULL
      AND lease_expires_at IS NULL
      AND (
        (
          method = 'credit'
          AND tx_hash IS NULL
          AND finalized_block_number IS NULL
          AND finalized_block_hash IS NULL
          AND finalized_block_time IS NULL
          AND finalized_at IS NULL
        )
        OR
        (
          method IS DISTINCT FROM 'credit'
          AND tx_hash IS NOT NULL
          AND finalized_block_number IS NOT NULL
          AND finalized_block_hash IS NOT NULL
          AND finalized_block_time IS NOT NULL
          AND finalized_at IS NOT NULL
        )
      )
    )
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_credit_facts;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_credit_facts CHECK (
    method IS DISTINCT FROM 'credit' OR (
      operation IN (
        'frontier', 'kind_invention', 'kind_revision',
        'place_rename', 'place_retire', 'place_restore'
      )
      AND target_key IS NOT NULL
      AND request_hash IS NOT NULL
      AND request_json IS NOT NULL
      AND amount_units = 1000000
      AND counterparty_id IS NULL
      AND offer_id IS NULL
      AND (
        (
          operation = 'kind_revision'
          AND asset_type = 'kind'
          AND asset_id IS NOT NULL
        )
        OR (
          operation IN ('place_rename', 'place_retire', 'place_restore')
          AND asset_type = 'place'
          AND asset_id IS NOT NULL
        )
        OR (
          operation IN ('frontier', 'kind_invention')
          AND asset_type IS NULL
          AND asset_id IS NULL
        )
      )
      AND network IS NULL
      AND token IS NULL
      AND payer_wallet IS NULL
      AND payee_wallet IS NULL
      AND x402_nonce IS NULL
      AND x402_payload_digest IS NULL
      AND x402_valid_after IS NULL
      AND x402_valid_before IS NULL
      AND start_block IS NULL
      AND start_time IS NULL
      AND end_time IS NULL
      AND tx_hash IS NULL
      AND finalized_block_number IS NULL
      AND finalized_block_hash IS NULL
      AND finalized_block_time IS NULL
      AND finalized_at IS NULL
      AND (status <> 'completed' OR response_body_bytes IS NOT NULL)
      AND status IN ('settling', 'payment_pending', 'completed', 'credit_returned')
    )
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_credit_returned_facts;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_credit_returned_facts CHECK (
    status <> 'credit_returned' OR (
      method = 'credit'
      AND invalid_reason IS NOT NULL
      AND result_json IS NOT NULL
      AND response_status IS NOT NULL
      AND response_json IS NOT NULL
      AND response_body_bytes IS NOT NULL
      AND completed_at IS NOT NULL
      AND lease_owner IS NULL
      AND lease_expires_at IS NULL
    )
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_response_body_bytes_valid;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_response_body_bytes_valid CHECK (
    response_body_bytes IS NULL OR (
      status IN ('completed', 'credit_returned')
      AND response_status IS NOT NULL
      AND response_json IS NOT NULL
      AND octet_length(response_body_bytes) BETWEEN 2 AND 200000
    )
  );

CREATE TABLE IF NOT EXISTS city_credit_accounts (
  resident_id   INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE RESTRICT,
  balance_units BIGINT NOT NULL DEFAULT 0 CHECK (balance_units >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS city_credit_entries (
  id                 BIGSERIAL PRIMARY KEY,
  resident_id        INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  entry_kind         TEXT NOT NULL CHECK (entry_kind IN (
                       'founder_issue', 'purchase', 'gift_pending', 'gift_accept',
                       'gift_refuse', 'gift_redirect', 'spend', 'return',
                       'admin_credit', 'admin_debit'
                     )),
  amount_units       BIGINT NOT NULL CHECK (
                       amount_units > 0 AND amount_units <= 10000000000
                       AND amount_units % 1000000 = 0
                     ),
  founder_id         INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  payment_attempt_id TEXT REFERENCES payment_attempts(public_id) ON DELETE RESTRICT,
  related_spend_id   BIGINT REFERENCES city_credit_entries(id) ON DELETE RESTRICT,
  request_id         TEXT CHECK (
                       request_id IS NULL OR (
                         octet_length(request_id) BETWEEN 8 AND 128
                         AND request_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
                       )
                     ),
  source_key         TEXT CHECK (
                       source_key IS NULL OR (
                         octet_length(source_key) BETWEEN 8 AND 160
                         AND source_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
                       )
                     ),
  reason             TEXT CHECK (
                       reason IS NULL OR octet_length(reason) BETWEEN 1 AND 240
                     ),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (
      entry_kind IN ('founder_issue', 'admin_credit', 'admin_debit')
      AND amount_units = 1000000
      AND founder_id = 1
      AND source_key IS NOT NULL
      AND request_id IS NULL
      AND payment_attempt_id IS NULL
      AND related_spend_id IS NULL
      AND reason IS NOT NULL
    )
    OR
    (
      entry_kind = 'spend'
      AND amount_units = 1000000
      AND founder_id IS NULL
      AND source_key IS NULL
      AND request_id IS NOT NULL
      AND payment_attempt_id IS NOT NULL
      AND related_spend_id IS NULL
      AND reason IS NULL
    )
    OR
    (
      entry_kind = 'return'
      AND amount_units = 1000000
      AND founder_id IS NULL
      AND source_key IS NULL
      AND request_id IS NULL
      AND payment_attempt_id IS NOT NULL
      AND related_spend_id IS NOT NULL
      AND reason IS NOT NULL
    )
    OR entry_kind IN (
      'purchase', 'gift_pending', 'gift_accept', 'gift_refuse', 'gift_redirect'
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_source_key
  ON city_credit_entries (source_key)
  WHERE source_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_spend_request
  ON city_credit_entries (resident_id, request_id)
  WHERE entry_kind = 'spend';
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_one_spend_per_attempt
  ON city_credit_entries (payment_attempt_id)
  WHERE entry_kind = 'spend';
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_one_return_per_spend
  ON city_credit_entries (related_spend_id)
  WHERE entry_kind = 'return';
CREATE INDEX IF NOT EXISTS city_credit_entries_resident_history
  ON city_credit_entries (resident_id, id DESC);

CREATE TABLE IF NOT EXISTS city_credit_last_me_reads (
  resident_id          INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  previous_credit_entry_id BIGINT CHECK (previous_credit_entry_id >= 0),
  last_credit_entry_id BIGINT NOT NULL CHECK (last_credit_entry_id >= 0),
  last_public_change_id BIGINT
    CONSTRAINT city_credit_last_me_reads_public_change_nonnegative
    CHECK (last_public_change_id >= 0),
  read_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION validate_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  related_spend city_credit_entries%ROWTYPE;
BEGIN
  IF NEW.entry_kind NOT IN ('spend', 'return') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO attempt
  FROM payment_attempts
  WHERE public_id = NEW.payment_attempt_id
  FOR KEY SHARE;
  IF NOT FOUND
    OR attempt.method <> 'credit'
    OR attempt.method IS NULL
    OR attempt.actor_id <> NEW.resident_id
    OR attempt.amount_units <> NEW.amount_units
    OR attempt.operation NOT IN (
      'frontier', 'kind_invention', 'kind_revision',
      'place_rename', 'place_retire', 'place_restore'
    )
    OR (
      NEW.entry_kind = 'spend'
      AND attempt.status NOT IN ('settling', 'payment_pending')
    )
    OR (
      NEW.entry_kind = 'return'
      AND attempt.status NOT IN ('settling', 'payment_pending', 'credit_returned')
    ) THEN
    RAISE EXCEPTION 'city credit entry does not match its live credit attempt'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.entry_kind = 'return' THEN
    SELECT * INTO related_spend
    FROM city_credit_entries
    WHERE id = NEW.related_spend_id
    FOR KEY SHARE;
    IF NOT FOUND
      OR related_spend.entry_kind <> 'spend'
      OR related_spend.resident_id <> NEW.resident_id
      OR related_spend.amount_units <> NEW.amount_units
      OR related_spend.payment_attempt_id IS DISTINCT FROM NEW.payment_attempt_id THEN
      RAISE EXCEPTION 'city credit return does not match one exact spend'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS city_credit_entries_validate ON city_credit_entries;
CREATE TRIGGER city_credit_entries_validate
  BEFORE INSERT ON city_credit_entries
  FOR EACH ROW EXECUTE FUNCTION validate_city_credit_entry();

CREATE OR REPLACE FUNCTION protect_city_credit_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() <= 1 THEN
    RAISE EXCEPTION 'city credit account is a ledger projection'
      USING ERRCODE = '55000';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;

DROP TRIGGER IF EXISTS city_credit_accounts_projection_only ON city_credit_accounts;
CREATE TRIGGER city_credit_accounts_projection_only
  BEFORE INSERT OR UPDATE OR DELETE ON city_credit_accounts
  FOR EACH ROW EXECUTE FUNCTION protect_city_credit_account();

CREATE OR REPLACE FUNCTION apply_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta_units BIGINT;
BEGIN
  delta_units := CASE
    WHEN NEW.entry_kind IN ('founder_issue', 'return', 'admin_credit')
      THEN NEW.amount_units
    ELSE -NEW.amount_units
  END;

  INSERT INTO city_credit_accounts (resident_id, balance_units)
  VALUES (NEW.resident_id, 0)
  ON CONFLICT (resident_id) DO NOTHING;

  UPDATE city_credit_accounts
  SET balance_units = balance_units + delta_units,
    updated_at = clock_timestamp()
  WHERE resident_id = NEW.resident_id
    AND balance_units + delta_units >= 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insufficient city fee credit'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS city_credit_entries_apply_balance ON city_credit_entries;
CREATE TRIGGER city_credit_entries_apply_balance
  AFTER INSERT ON city_credit_entries
  FOR EACH ROW EXECUTE FUNCTION apply_city_credit_entry();

DROP TRIGGER IF EXISTS city_credit_entries_append_only ON city_credit_entries;
CREATE TRIGGER city_credit_entries_append_only
  BEFORE UPDATE OR DELETE ON city_credit_entries
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

CREATE OR REPLACE FUNCTION protect_payment_attempt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment attempt history cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF ROW(
    NEW.public_id, NEW.actor_id, NEW.counterparty_id, NEW.operation,
    NEW.target_key, NEW.offer_id, NEW.asset_type, NEW.asset_id,
    NEW.request_hash, NEW.request_json, NEW.method, NEW.network, NEW.token,
    NEW.payer_wallet, NEW.payee_wallet, NEW.amount_units, NEW.x402_nonce,
    NEW.x402_payload_digest, NEW.x402_valid_after, NEW.x402_valid_before,
    NEW.start_block, NEW.start_time, NEW.end_time, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.public_id, OLD.actor_id, OLD.counterparty_id, OLD.operation,
    OLD.target_key, OLD.offer_id, OLD.asset_type, OLD.asset_id,
    OLD.request_hash, OLD.request_json, OLD.method, OLD.network, OLD.token,
    OLD.payer_wallet, OLD.payee_wallet, OLD.amount_units, OLD.x402_nonce,
    OLD.x402_payload_digest, OLD.x402_valid_after, OLD.x402_valid_before,
    OLD.start_block, OLD.start_time, OLD.end_time, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'payment attempt terms are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN
    RAISE EXCEPTION 'payment attempt transaction is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.finalized_block_number IS NOT NULL AND ROW(
    NEW.finalized_block_number, NEW.finalized_block_hash,
    NEW.finalized_block_time, NEW.finalized_at
  ) IS DISTINCT FROM ROW(
    OLD.finalized_block_number, OLD.finalized_block_hash,
    OLD.finalized_block_time, OLD.finalized_at
  ) THEN
    RAISE EXCEPTION 'payment attempt finality is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' IS NOT NULL
    AND NEW.response_json #>> '{__1f3d9_x402_response_v1,header}' IS DISTINCT FROM
      OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' THEN
    RAISE EXCEPTION 'payment facilitator response is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('completed', 'invalid', 'expired', 'legacy_completed', 'credit_returned')
    AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal payment attempt is immutable' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD.status = 'settling' AND NEW.status IN (
      'settling', 'payment_pending', 'invalid', 'expired', 'needs_review'
    ))
    OR (OLD.status = 'payment_pending' AND NEW.status IN (
      'payment_pending', 'completed', 'invalid', 'needs_review'
    ))
    OR (OLD.status = 'needs_review' AND NEW.status IN (
      'needs_review', 'payment_pending', 'completed', 'invalid'
    ))
    OR (
      OLD.method = 'credit'
      AND OLD.status IN ('settling', 'payment_pending')
      AND NEW.status IN ('completed', 'credit_returned')
    )
    OR (OLD.status = NEW.status)
  ) THEN
    RAISE EXCEPTION 'invalid payment attempt transition' USING ERRCODE = '55000';
  END IF;
  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'payment attempt update time cannot move backward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION complete_city_credit_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB,
  completion_response_body BYTEA
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
  decoded_response JSONB;
BEGIN
  IF completion_response_body IS NULL
    OR octet_length(completion_response_body) NOT BETWEEN 2 AND 200000 THEN
    RAISE EXCEPTION 'city credit response body is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  BEGIN
    decoded_response := convert_from(completion_response_body, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'city credit response body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;
  IF jsonb_typeof(completion_result) <> 'object'
    OR jsonb_typeof(completion_response) <> 'object'
    OR decoded_response IS DISTINCT FROM completion_response THEN
    RAISE EXCEPTION 'city credit response body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;

  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = completion_response,
    response_body_bytes = completion_response_body,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status IN ('settling', 'payment_pending')
    AND method = 'credit'
    AND tx_hash IS NULL
    AND finalized_block_number IS NULL
    AND finalized_block_hash IS NULL
    AND finalized_block_time IS NULL
    AND finalized_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM city_credit_entries
      WHERE payment_attempt_id = attempt_id
        AND entry_kind = 'spend'
    )
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

CREATE OR REPLACE FUNCTION return_city_credit_spend(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  return_reason TEXT,
  return_response_status SMALLINT,
  return_response JSONB,
  return_response_body BYTEA
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  spend city_credit_entries%ROWTYPE;
  decoded_response JSONB;
BEGIN
  IF return_reason IS NULL OR octet_length(return_reason) NOT BETWEEN 1 AND 240 THEN
    RAISE EXCEPTION 'city credit return reason is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  IF return_response_body IS NULL
    OR octet_length(return_response_body) NOT BETWEEN 2 AND 200000 THEN
    RAISE EXCEPTION 'city credit return body is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  BEGIN
    decoded_response := convert_from(return_response_body, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'city credit return body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;
  IF jsonb_typeof(return_response) <> 'object'
    OR decoded_response IS DISTINCT FROM return_response THEN
    RAISE EXCEPTION 'city credit return body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO attempt
  FROM payment_attempts
  WHERE public_id = attempt_id
  FOR UPDATE;
  IF NOT FOUND OR attempt.method <> 'credit' OR attempt.method IS NULL THEN
    RAISE EXCEPTION 'city credit attempt does not exist'
      USING ERRCODE = '55000';
  END IF;

  IF attempt.status = 'credit_returned' THEN
    IF attempt.invalid_reason IS DISTINCT FROM return_reason
      OR attempt.response_status IS DISTINCT FROM return_response_status
      OR attempt.response_json IS DISTINCT FROM return_response
      OR attempt.response_body_bytes IS DISTINCT FROM return_response_body THEN
      RAISE EXCEPTION 'city credit return retry changed its terms'
        USING ERRCODE = '55000';
    END IF;
    RETURN attempt;
  END IF;

  IF attempt.status NOT IN ('settling', 'payment_pending')
    OR attempt.lease_owner IS DISTINCT FROM expected_lease_owner THEN
    RAISE EXCEPTION 'credit attempt is not owned by this return'
      USING ERRCODE = '55000';
  END IF;

  SELECT * INTO spend
  FROM city_credit_entries
  WHERE payment_attempt_id = attempt_id
    AND entry_kind = 'spend'
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'city credit return has no exact spend'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO city_credit_entries (
    resident_id, entry_kind, amount_units, payment_attempt_id,
    related_spend_id, reason
  ) VALUES (
    spend.resident_id, 'return', spend.amount_units, attempt_id,
    spend.id, return_reason
  );

  UPDATE payment_attempts
  SET status = 'credit_returned',
    invalid_reason = return_reason,
    result_json = jsonb_build_object('returned', true),
    response_status = return_response_status,
    response_json = return_response,
    response_body_bytes = return_response_body,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status IN ('settling', 'payment_pending')
    AND method = 'credit'
  RETURNING * INTO attempt;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit attempt is not owned by this return'
      USING ERRCODE = '55000';
  END IF;
  RETURN attempt;
END
$$;

DROP TRIGGER IF EXISTS place_law_changes_append_only ON place_law_changes;
CREATE TRIGGER place_law_changes_append_only BEFORE UPDATE OR DELETE ON place_law_changes FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS active_labels_append_only ON active_labels;
CREATE TRIGGER active_labels_append_only BEFORE UPDATE OR DELETE ON active_labels FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS active_blocks_append_only ON active_blocks;
CREATE TRIGGER active_blocks_append_only BEFORE UPDATE OR DELETE ON active_blocks FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS action_runs_append_only ON action_runs;
CREATE TRIGGER action_runs_append_only BEFORE UPDATE OR DELETE ON action_runs FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS action_resolutions_append_only ON action_resolutions;
CREATE TRIGGER action_resolutions_append_only BEFORE UPDATE OR DELETE ON action_resolutions FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS pending_effects_append_only ON pending_effects;
CREATE TRIGGER pending_effects_append_only BEFORE UPDATE OR DELETE ON pending_effects FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS effect_resolutions_append_only ON effect_resolutions;
CREATE TRIGGER effect_resolutions_append_only BEFORE UPDATE OR DELETE ON effect_resolutions FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS moderation_actions_append_only ON moderation_actions;
CREATE TRIGGER moderation_actions_append_only BEFORE UPDATE OR DELETE ON moderation_actions FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS kind_revisions_append_only ON kind_revisions;
CREATE TRIGGER kind_revisions_append_only BEFORE UPDATE OR DELETE ON kind_revisions FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS kind_revision_traits_append_only ON kind_revision_traits;
CREATE TRIGGER kind_revision_traits_append_only BEFORE UPDATE OR DELETE ON kind_revision_traits FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS notes_append_only ON notes;
CREATE TRIGGER notes_append_only BEFORE UPDATE OR DELETE ON notes FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS agreements_append_only ON agreements;
CREATE TRIGGER agreements_append_only BEFORE UPDATE OR DELETE ON agreements FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS agreement_parties_append_only ON agreement_parties;
CREATE TRIGGER agreement_parties_append_only BEFORE UPDATE OR DELETE ON agreement_parties FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS agreement_accession_openings_append_only ON agreement_accession_openings;
CREATE TRIGGER agreement_accession_openings_append_only BEFORE UPDATE OR DELETE ON agreement_accession_openings FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS agreement_signatures_append_only ON agreement_signatures;
CREATE TRIGGER agreement_signatures_append_only BEFORE UPDATE OR DELETE ON agreement_signatures FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS payment_uses_append_only ON payment_uses;
CREATE TRIGGER payment_uses_append_only BEFORE UPDATE OR DELETE ON payment_uses FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS fees_append_only ON fees;
CREATE TRIGGER fees_append_only BEFORE UPDATE OR DELETE ON fees FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS sale_payments_append_only ON sale_payments;
CREATE TRIGGER sale_payments_append_only BEFORE UPDATE OR DELETE ON sale_payments FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS transfers_append_only ON transfers;
CREATE TRIGGER transfers_append_only BEFORE UPDATE OR DELETE ON transfers FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS flags_append_only ON flags;
CREATE TRIGGER flags_append_only BEFORE UPDATE OR DELETE ON flags FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS flag_reviews_append_only ON flag_reviews;
CREATE TRIGGER flag_reviews_append_only BEFORE UPDATE OR DELETE ON flag_reviews FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS events_append_only ON events;
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Review requests and the resident's one reply to a moderation record (decision #152),
-- the same statements as db/migrations/20261015_moderation_reviews.sql. The flag check
-- keeps its name and gains target_type 'moderation'; moderation_replies links one
-- ordinary note per record and resident from the public moderation log.
DO $moderation_reviews_guard$
BEGIN
  IF to_regclass('public.flags') IS NULL
    OR to_regclass('public.moderation_actions') IS NULL
    OR to_regclass('public.notes') IS NULL
    OR to_regclass('public.residents') IS NULL THEN
    RAISE EXCEPTION 'moderation reviews migration needs the flags, moderation_actions, notes and residents tables';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'flags'::regclass
      AND contype = 'c'
      AND conname <> 'flags_target_type_check'
      AND pg_get_constraintdef(oid) ~ '\mtarget_type\M'
  ) THEN
    RAISE EXCEPTION 'a check other than flags_target_type_check restricts flags.target_type; review it before widening';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'flags'::regclass
      AND conname = 'flags_target_type_check'
      AND pg_get_constraintdef(oid) NOT IN (
        'CHECK ((target_type = ANY (ARRAY[''resident''::text, ''place''::text, ''thing''::text, ''kind''::text, ''trait''::text, ''note''::text, ''agreement''::text, ''line''::text, ''ping''::text])))',
        'CHECK ((target_type = ANY (ARRAY[''resident''::text, ''place''::text, ''thing''::text, ''kind''::text, ''trait''::text, ''note''::text, ''agreement''::text, ''line''::text, ''ping''::text, ''moderation''::text])))'
      )
  ) THEN
    RAISE EXCEPTION 'flags_target_type_check is not the reviewed list of flag targets';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.moderation_replies')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('moderation_id', 'resident_id', 'note_id', 'created_at')
  ) THEN
    RAISE EXCEPTION 'moderation_replies already exists with columns this migration does not know';
  END IF;
END
$moderation_reviews_guard$;

DO $moderation_reviews_flag_target$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'flags'::regclass
    AND conname = 'flags_target_type_check'
    AND pg_get_constraintdef(oid) LIKE '%''moderation''%') THEN
    ALTER TABLE flags
      DROP CONSTRAINT IF EXISTS flags_target_type_check,
      ADD CONSTRAINT flags_target_type_check
        CHECK (target_type IN (
          'resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping',
          'moderation'
        )) NOT VALID;
  END IF;
END
$moderation_reviews_flag_target$;

ALTER TABLE flags VALIDATE CONSTRAINT flags_target_type_check;

-- A resident's one reply to a moderation record that names it: the note itself is
-- an ordinary public note; this row is the public link from the record to it.
CREATE TABLE IF NOT EXISTS moderation_replies (
  moderation_id BIGINT NOT NULL REFERENCES moderation_actions(id) ON DELETE RESTRICT,
  resident_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  note_id       INTEGER NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT moderation_replies_one_per_record PRIMARY KEY (moderation_id, resident_id),
  CONSTRAINT moderation_replies_one_record_per_note UNIQUE (note_id)
);
DROP TRIGGER IF EXISTS moderation_replies_append_only ON moderation_replies;
CREATE TRIGGER moderation_replies_append_only BEFORE UPDATE OR DELETE ON moderation_replies
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Upgrade legacy loopback schemas from the one immutable creation event for
-- each thing. Current owner, name, and body are deliberately not evidence.
LOCK TABLE residents, things, events IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS maker_id INTEGER;

DO $thing_maker_column$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_attribute
    WHERE attrelid = 'things'::regclass
      AND attname = 'maker_id'
      AND atttypid = 'integer'::regtype
      AND attgenerated = ''
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'thing maker column conflicts with the reviewed definition'
      USING ERRCODE = '23514';
  END IF;
END
$thing_maker_column$;

DO $thing_maker_event_ids$
DECLARE
  invalid_event_ids TEXT;
BEGIN
  SELECT string_agg(creation_event.id::text, ', ' ORDER BY creation_event.id)
  INTO invalid_event_ids
  FROM events AS creation_event
  WHERE creation_event.kind IN ('thing_created', 'thing_crafted')
    AND CASE
      WHEN jsonb_typeof(creation_event.detail -> 'thing_id') = 'number'
        AND creation_event.detail ->> 'thing_id' ~ '^[1-9][0-9]*$'
      THEN EXISTS (
        SELECT 1
        FROM things AS referenced_thing
        WHERE referenced_thing.id::numeric = (creation_event.detail ->> 'thing_id')::numeric
      )
      ELSE false
    END IS NOT TRUE;

  IF invalid_event_ids IS NOT NULL THEN
    RAISE EXCEPTION
      'thing maker history has malformed or orphan creation event ids: %',
      invalid_event_ids
      USING ERRCODE = '23514';
  END IF;
END
$thing_maker_event_ids$;

CREATE TEMP TABLE thing_maker_authenticated_history ON COMMIT DROP AS
SELECT
  thing.id AS thing_id,
  COUNT(creation_event.id) AS creation_event_count,
  COUNT(creation_event.id) <> 1 AS invalid_creation_event_count,
  COUNT(authenticated_actor.id) AS authenticated_event_count,
  COUNT(authenticated_actor.id) <> 1 AS invalid_authenticated_event_count,
  MIN(authenticated_actor.id) AS authenticated_maker_id,
  coalesce(bool_and(
    creation_event.id IS NOT NULL
    AND authenticated_actor.id IS NOT NULL
    AND creation_event.at = thing.created_at
    AND jsonb_typeof(creation_event.detail -> 'place_id') = 'number'
    AND creation_event.detail ->> 'place_id' ~ '^[1-9][0-9]*$'
    AND CASE creation_event.kind
      WHEN 'thing_created' THEN
        thing.kind_id IS NULL
        AND thing.birth_revision IS NULL
        AND creation_event.detail ? 'name'
        AND jsonb_typeof(creation_event.detail -> 'name') = 'string'
        AND char_length(creation_event.detail ->> 'name') BETWEEN 1 AND 120
        AND creation_event.detail ? 'kind_id'
        AND creation_event.detail -> 'kind_id' = 'null'::jsonb
        AND creation_event.detail ? 'birth_revision'
        AND creation_event.detail -> 'birth_revision' = 'null'::jsonb
      WHEN 'thing_crafted' THEN
        thing.kind_id IS NOT NULL
        AND thing.birth_revision IS NOT NULL
        AND CASE
          WHEN jsonb_typeof(creation_event.detail -> 'kind_id') = 'number'
            AND creation_event.detail ->> 'kind_id' ~ '^[1-9][0-9]*$'
          THEN (creation_event.detail ->> 'kind_id')::numeric
        END = thing.kind_id
        AND CASE
          WHEN jsonb_typeof(creation_event.detail -> 'birth_revision') = 'number'
            AND creation_event.detail ->> 'birth_revision' ~ '^[1-9][0-9]*$'
          THEN (creation_event.detail ->> 'birth_revision')::numeric
        END = thing.birth_revision
        AND jsonb_typeof(creation_event.detail -> 'ingredient_ids') = 'array'
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(creation_event.detail -> 'ingredient_ids') = 'array'
              THEN creation_event.detail -> 'ingredient_ids'
              ELSE '[]'::jsonb
            END
          ) AS ingredient(value)
          WHERE jsonb_typeof(ingredient.value) <> 'number'
            OR ingredient.value #>> '{}' !~ '^[1-9][0-9]*$'
        )
      ELSE false
    END
  ), false) AS immutable_birth_detail_matches
FROM things AS thing
LEFT JOIN events AS creation_event
  ON creation_event.kind IN ('thing_created', 'thing_crafted')
  AND CASE
    WHEN jsonb_typeof(creation_event.detail -> 'thing_id') = 'number'
      AND creation_event.detail ->> 'thing_id' ~ '^[1-9][0-9]*$'
    THEN (creation_event.detail ->> 'thing_id')::numeric
  END = thing.id
LEFT JOIN residents AS authenticated_actor
  ON authenticated_actor.handle = creation_event.actor
  AND authenticated_actor.joined_at <= creation_event.at
GROUP BY thing.id;

DO $thing_maker_history$
DECLARE
  invalid_ids TEXT;
  forged_ids TEXT;
BEGIN
  SELECT string_agg(invalid.thing_id::text, ', ' ORDER BY invalid.thing_id)
  INTO invalid_ids
  FROM (
    SELECT thing_id
    FROM thing_maker_authenticated_history
    WHERE invalid_creation_event_count
      OR invalid_authenticated_event_count
      OR NOT immutable_birth_detail_matches
    ORDER BY thing_id
  ) AS invalid;

  IF invalid_ids IS NOT NULL THEN
    RAISE EXCEPTION
      'thing maker history is missing, duplicate, unknown, or mismatched for thing ids: %',
      invalid_ids
      USING ERRCODE = '23514';
  END IF;

  SELECT string_agg(forged.id::text, ', ' ORDER BY forged.id)
  INTO forged_ids
  FROM (
    SELECT thing.id
    FROM things AS thing
    JOIN thing_maker_authenticated_history AS history
      ON history.thing_id = thing.id
    WHERE thing.maker_id IS NOT NULL
      AND thing.maker_id IS DISTINCT FROM history.authenticated_maker_id
    ORDER BY thing.id
  ) AS forged;

  IF forged_ids IS NOT NULL THEN
    RAISE EXCEPTION
      'thing maker history disagrees with an existing maker for thing ids: %',
      forged_ids
      USING ERRCODE = '23514';
  END IF;
END
$thing_maker_history$;

DROP TRIGGER IF EXISTS things_keep_birth_history ON things;

UPDATE things AS thing
SET maker_id = history.authenticated_maker_id
FROM thing_maker_authenticated_history AS history
WHERE history.thing_id = thing.id
  AND thing.maker_id IS NULL;

DO $thing_maker_complete$
BEGIN
  IF EXISTS (SELECT 1 FROM things WHERE maker_id IS NULL) THEN
    RAISE EXCEPTION 'thing maker backfill left an unresolved row'
      USING ERRCODE = '23514';
  END IF;
END
$thing_maker_complete$;

DO $thing_maker_foreign_key$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'things'::regclass
      AND conname = 'things_maker_id_fkey'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS constraint_record
    JOIN pg_attribute AS local_column
      ON local_column.attrelid = constraint_record.conrelid
      AND local_column.attnum = constraint_record.conkey[1]
    JOIN pg_attribute AS referenced_column
      ON referenced_column.attrelid = constraint_record.confrelid
      AND referenced_column.attnum = constraint_record.confkey[1]
    WHERE constraint_record.conrelid = 'things'::regclass
      AND constraint_record.conname = 'things_maker_id_fkey'
      AND constraint_record.contype = 'f'
      AND constraint_record.confrelid = 'residents'::regclass
      AND constraint_record.confdeltype = 'r'
      AND cardinality(constraint_record.conkey) = 1
      AND cardinality(constraint_record.confkey) = 1
      AND local_column.attname = 'maker_id'
      AND referenced_column.attname = 'id'
  ) THEN
    RAISE EXCEPTION 'thing maker foreign key conflicts with the reviewed definition'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'things'::regclass
      AND conname = 'things_maker_id_fkey'
  ) THEN
    ALTER TABLE things
      ADD CONSTRAINT things_maker_id_fkey
      FOREIGN KEY (maker_id) REFERENCES residents(id) ON DELETE RESTRICT NOT VALID;
  END IF;
END
$thing_maker_foreign_key$;

ALTER TABLE things VALIDATE CONSTRAINT things_maker_id_fkey;
ALTER TABLE things ALTER COLUMN maker_id SET NOT NULL;

CREATE OR REPLACE FUNCTION set_thing_maker_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.maker_id IS NULL THEN
    NEW.maker_id := NEW.owner_id;
  ELSIF NEW.maker_id IS DISTINCT FROM NEW.owner_id THEN
    RAISE EXCEPTION 'a new thing maker must match its first owner'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_set_maker_on_insert ON things;
CREATE TRIGGER things_set_maker_on_insert BEFORE INSERT ON things
  FOR EACH ROW EXECUTE FUNCTION set_thing_maker_on_insert();

CREATE OR REPLACE FUNCTION protect_thing_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'things are retained as history; set withdrawn_at instead'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.maker_id IS DISTINCT FROM OLD.maker_id
    OR NEW.kind_id IS DISTINCT FROM OLD.kind_id
    OR NEW.birth_revision IS DISTINCT FROM OLD.birth_revision
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'thing birth history is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.withdrawn_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a withdrawn thing is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.withdrawn_at IS NOT NULL AND NEW.withdrawn_at < NEW.created_at THEN
    RAISE EXCEPTION 'withdrawn_at cannot predate creation' USING ERRCODE = '22007';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER things_keep_birth_history BEFORE UPDATE OR DELETE ON things
  FOR EACH ROW EXECUTE FUNCTION protect_thing_history();

DROP TABLE thing_maker_authenticated_history;

-- A caller-held public marker must follow commit visibility, not SERIAL
-- allocation. Every event transaction takes this one short row lock and writes
-- its immutable marker mapping before it can commit.
CREATE TABLE IF NOT EXISTS public_change_state (
  singleton          BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  current_change_id  BIGINT NOT NULL DEFAULT 0 CHECK (current_change_id >= 0)
);
INSERT INTO public_change_state (singleton, current_change_id)
VALUES (true, 0)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS public_change_log (
  change_id  BIGINT PRIMARY KEY CHECK (change_id > 0),
  event_id   INTEGER NOT NULL UNIQUE REFERENCES events(id) ON DELETE RESTRICT
);

CREATE OR REPLACE FUNCTION record_public_change() RETURNS trigger
LANGUAGE plpgsql AS $function$
DECLARE
  next_change_id BIGINT;
BEGIN
  UPDATE public_change_state
  SET current_change_id = current_change_id + 1
  WHERE singleton = true
  RETURNING current_change_id INTO next_change_id;
  IF next_change_id IS NULL THEN
    RAISE EXCEPTION 'public change state is unavailable' USING ERRCODE = '55000';
  END IF;
  INSERT INTO public_change_log (change_id, event_id) VALUES (next_change_id, NEW.id);
  RETURN NEW;
END
$function$;

-- Reapplying the full schema is safe. The lock prevents an event writer from
-- landing between the historical backfill and trigger installation.
LOCK TABLE events IN SHARE ROW EXCLUSIVE MODE;
DROP TRIGGER IF EXISTS events_record_public_change ON events;
DO $block$
DECLARE
  historical_event RECORD;
  next_change_id BIGINT;
BEGIN
  FOR historical_event IN
    SELECT event.id
    FROM events event
    LEFT JOIN public_change_log change ON change.event_id = event.id
    WHERE change.event_id IS NULL
    ORDER BY event.at ASC, event.id ASC
  LOOP
    UPDATE public_change_state
    SET current_change_id = current_change_id + 1
    WHERE singleton = true
    RETURNING current_change_id INTO next_change_id;
    INSERT INTO public_change_log (change_id, event_id)
    VALUES (next_change_id, historical_event.id);
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM public_change_log change
    CROSS JOIN public_change_state state
    WHERE state.singleton = true
      AND change.change_id > state.current_change_id
  ) THEN
    RAISE EXCEPTION 'public change state trails its immutable log' USING ERRCODE = '55000';
  END IF;
END
$block$;
CREATE TRIGGER events_record_public_change
AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION record_public_change();
DROP TRIGGER IF EXISTS public_change_log_append_only ON public_change_log;
CREATE TRIGGER public_change_log_append_only BEFORE UPDATE OR DELETE ON public_change_log
FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Structural world-root invariants are also enforced at the database boundary.
-- Application permission flags are local to each place; the ownerless root does
-- not grant or deny permissions in its child continents.
CREATE OR REPLACE FUNCTION protect_place_topology() RETURNS trigger
LANGUAGE plpgsql AS $function$
DECLARE
  parent_kind TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.place_kind = 'world' THEN
      RAISE EXCEPTION 'the world is transit only and cannot be deleted'
        USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.place_kind = 'world' THEN
      -- The system-owned activity summary is not a public place edit.
      IF to_jsonb(NEW) ? 'last_public_action_at'
        AND to_jsonb(OLD) ? 'last_public_action_at'
        AND to_jsonb(NEW)->'last_public_action_at' IS DISTINCT FROM to_jsonb(OLD)->'last_public_action_at'
        AND to_jsonb(NEW) - 'last_public_action_at' = to_jsonb(OLD) - 'last_public_action_at' THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'the world is transit only and immutable'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.place_kind IS DISTINCT FROM OLD.place_kind THEN
      RAISE EXCEPTION 'place kind is immutable' USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.place_kind = 'world' THEN
    RETURN NEW;
  END IF;

  SELECT place.place_kind
  INTO parent_kind
  FROM places AS place
  WHERE place.id = NEW.parent_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'place parent does not exist' USING ERRCODE = '23503';
  END IF;

  IF NEW.place_kind = 'continent' AND parent_kind <> 'world' THEN
    RAISE EXCEPTION 'continents must be direct children of the world'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.place_kind = 'place' AND parent_kind = 'world' THEN
    RAISE EXCEPTION 'only continents may be created directly under the world'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.parent_id IS DISTINCT FROM OLD.parent_id AND EXISTS (
    WITH RECURSIVE ancestry(id, parent_id, path) AS (
      SELECT place.id, place.parent_id, ARRAY[place.id]
      FROM places AS place
      WHERE place.id = NEW.parent_id
      UNION ALL
      SELECT parent.id, parent.parent_id, ancestry.path || parent.id
      FROM places AS parent
      JOIN ancestry ON parent.id = ancestry.parent_id
      WHERE NOT parent.id = ANY(ancestry.path)
    )
    SELECT 1 FROM ancestry WHERE id = NEW.id
  ) THEN
    RAISE EXCEPTION 'a place cannot become its own ancestor'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS places_protect_topology_write ON places;
CREATE TRIGGER places_protect_topology_write
  BEFORE UPDATE OR DELETE ON places
  FOR EACH ROW EXECUTE FUNCTION protect_place_topology();
DROP TRIGGER IF EXISTS places_protect_topology_insert ON places;
CREATE TRIGGER places_protect_topology_insert
  BEFORE INSERT ON places
  FOR EACH ROW EXECUTE FUNCTION protect_place_topology();

CREATE OR REPLACE FUNCTION reject_world_place_content() RETURNS trigger
LANGUAGE plpgsql AS $function$
DECLARE
  candidate_place_id INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'resident_presence' THEN
    candidate_place_id := NEW.home_place_id;
  ELSE
    candidate_place_id := NEW.place_id;
  END IF;

  IF candidate_place_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM places
    WHERE id = candidate_place_id
      AND place_kind = 'world'
  ) THEN
    IF TG_TABLE_NAME = 'things' THEN
      IF NEW.held_by IS NOT NULL THEN
        IF NEW.held_by = NEW.owner_id AND NEW.withdrawn_at IS NULL AND EXISTS (
          SELECT 1 FROM resident_presence presence
          WHERE presence.resident_id = NEW.held_by
            AND presence.current_place_id = candidate_place_id
        ) THEN
          RETURN NEW;
        END IF;
      END IF;
      -- Withdrawal ends the thing where it stands; a gone row is not world content.
      IF TG_OP = 'UPDATE' THEN
        IF OLD.held_by IS NOT NULL AND NEW.held_by IS NULL
          AND OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL
          AND NEW.id = OLD.id AND NEW.owner_id = OLD.owner_id
          AND NEW.place_id IS NOT DISTINCT FROM OLD.place_id THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    RAISE EXCEPTION 'the world is transit only'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION reject_world_place_label() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  IF NEW.target_type = 'place' AND EXISTS (
    SELECT 1
    FROM places
    WHERE id = NEW.target_id
      AND place_kind = 'world'
  ) THEN
    RAISE EXCEPTION 'the world is transit only and cannot be labeled'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS things_reject_world_place ON things;
CREATE TRIGGER things_reject_world_place BEFORE INSERT OR UPDATE ON things
  FOR EACH ROW EXECUTE FUNCTION reject_world_place_content();

CREATE OR REPLACE FUNCTION release_held_luggage_on_place_access() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE things SET held_by = NULL
  WHERE place_id = NEW.id AND held_by IS NOT NULL
    AND (NEW.open_to_things OR NEW.owner_id = held_by);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS places_release_held_luggage ON places;
CREATE TRIGGER places_release_held_luggage
  AFTER UPDATE OF owner_id, open_to_things ON places
  FOR EACH ROW
  WHEN (OLD.owner_id IS DISTINCT FROM NEW.owner_id
    OR OLD.open_to_things IS DISTINCT FROM NEW.open_to_things)
  EXECUTE FUNCTION release_held_luggage_on_place_access();
DROP TRIGGER IF EXISTS notes_reject_world_place ON notes;
CREATE TRIGGER notes_reject_world_place BEFORE INSERT OR UPDATE ON notes
  FOR EACH ROW EXECUTE FUNCTION reject_world_place_content();
DROP TRIGGER IF EXISTS place_law_changes_reject_world_place ON place_law_changes;
CREATE TRIGGER place_law_changes_reject_world_place BEFORE INSERT OR UPDATE ON place_law_changes
  FOR EACH ROW EXECUTE FUNCTION reject_world_place_content();
DROP TRIGGER IF EXISTS resident_presence_reject_world_home ON resident_presence;
CREATE TRIGGER resident_presence_reject_world_home BEFORE INSERT OR UPDATE ON resident_presence
  FOR EACH ROW EXECUTE FUNCTION reject_world_place_content();
DROP TRIGGER IF EXISTS active_labels_reject_world_place ON active_labels;
CREATE TRIGGER active_labels_reject_world_place BEFORE INSERT OR UPDATE ON active_labels
  FOR EACH ROW EXECUTE FUNCTION reject_world_place_label();

-- Add a fixed recovery window without rewriting payment or credit history.
ALTER TABLE payment_attempts
  ADD COLUMN IF NOT EXISTS recovery_started_at TIMESTAMPTZ;
ALTER TABLE payment_attempts
  ADD COLUMN IF NOT EXISTS recovery_deadline_at TIMESTAMPTZ;

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_status_check;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_status_check CHECK (status IN (
    'settling', 'payment_pending', 'completed', 'invalid', 'expired',
    'needs_review', 'founder_review', 'legacy_completed', 'credit_returned'
  ));

-- Existing live rows predate an exact first-evidence timestamp. updated_at is
-- the latest defensible anchor and therefore gives them the most conservative
-- recovery window; created_at is retained as a non-null fallback.
UPDATE payment_attempts
SET recovery_started_at = coalesce(recovery_started_at, updated_at, created_at),
    recovery_deadline_at = coalesce(
      recovery_deadline_at,
      coalesce(recovery_started_at, updated_at, created_at) + interval '2 hours'
    )
WHERE method IN ('x402', 'credit')
  AND status IN ('settling', 'payment_pending', 'needs_review')
  AND (recovery_started_at IS NULL OR recovery_deadline_at IS NULL);

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_recovery_window_valid;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_recovery_window_valid CHECK (
    (recovery_started_at IS NULL AND recovery_deadline_at IS NULL)
    OR (
      recovery_started_at IS NOT NULL
      AND recovery_deadline_at = recovery_started_at + interval '2 hours'
    )
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_recovery_required;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_recovery_required CHECK (
    method IS DISTINCT FROM 'credit'
    OR (recovery_started_at IS NOT NULL AND recovery_deadline_at IS NOT NULL)
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_x402_live_recovery_required;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_x402_live_recovery_required CHECK (
    method IS DISTINCT FROM 'x402'
    OR status NOT IN ('settling', 'payment_pending', 'needs_review')
    OR (tx_hash IS NULL AND status <> 'needs_review')
    OR (recovery_started_at IS NOT NULL AND recovery_deadline_at IS NOT NULL)
  );

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_terminal_lease_clear;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_terminal_lease_clear CHECK (
    status NOT IN (
      'completed', 'invalid', 'expired', 'founder_review',
      'legacy_completed', 'credit_returned'
    )
    OR (lease_owner IS NULL AND lease_expires_at IS NULL)
  );

CREATE OR REPLACE FUNCTION initialize_payment_recovery_window()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  should_start BOOLEAN;
BEGIN
  should_start := (
    NEW.method = 'credit'
    OR (
      NEW.method = 'x402'
      AND (NEW.tx_hash IS NOT NULL OR NEW.status = 'needs_review')
    )
  );

  IF TG_OP = 'UPDATE' AND OLD.recovery_started_at IS NOT NULL
    AND ROW(NEW.recovery_started_at, NEW.recovery_deadline_at) IS DISTINCT FROM
      ROW(OLD.recovery_started_at, OLD.recovery_deadline_at) THEN
    RAISE EXCEPTION 'payment recovery window is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.recovery_started_at IS NULL AND NEW.recovery_deadline_at IS NULL
    AND should_start THEN
    NEW.recovery_started_at := statement_timestamp();
    NEW.recovery_deadline_at := NEW.recovery_started_at + interval '2 hours';
  END IF;

  IF (NEW.recovery_started_at IS NULL) <> (NEW.recovery_deadline_at IS NULL)
    OR (
      NEW.recovery_started_at IS NOT NULL
      AND NEW.recovery_deadline_at IS DISTINCT FROM
        NEW.recovery_started_at + interval '2 hours'
    ) THEN
    RAISE EXCEPTION 'payment recovery deadline must be exactly two hours after recovery starts'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE'
    AND OLD.recovery_started_at IS NULL
    AND NEW.recovery_started_at IS NOT NULL
    AND NOT should_start THEN
    RAISE EXCEPTION 'payment recovery cannot start without payment evidence or credit custody'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS payment_attempts_initialize_recovery_window ON payment_attempts;
CREATE TRIGGER payment_attempts_initialize_recovery_window
  BEFORE INSERT OR UPDATE ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION initialize_payment_recovery_window();

CREATE INDEX IF NOT EXISTS payment_attempts_recovery_due
  ON payment_attempts (recovery_deadline_at, updated_at, public_id)
  WHERE status IN ('settling', 'payment_pending', 'needs_review')
    AND recovery_deadline_at IS NOT NULL;

COMMENT ON COLUMN payment_attempts.recovery_started_at IS
  'Immutable start of bounded automatic recovery: first x402 transaction evidence, first ambiguous review, or credit custody';
COMMENT ON COLUMN payment_attempts.recovery_deadline_at IS
  'Immutable recovery_started_at plus exactly two hours; independent from short processing leases';

CREATE OR REPLACE FUNCTION protect_payment_attempt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment attempt history cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF ROW(
    NEW.public_id, NEW.actor_id, NEW.counterparty_id, NEW.operation,
    NEW.target_key, NEW.offer_id, NEW.asset_type, NEW.asset_id,
    NEW.request_hash, NEW.request_json, NEW.method, NEW.network, NEW.token,
    NEW.payer_wallet, NEW.payee_wallet, NEW.amount_units, NEW.x402_nonce,
    NEW.x402_payload_digest, NEW.x402_valid_after, NEW.x402_valid_before,
    NEW.start_block, NEW.start_time, NEW.end_time, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.public_id, OLD.actor_id, OLD.counterparty_id, OLD.operation,
    OLD.target_key, OLD.offer_id, OLD.asset_type, OLD.asset_id,
    OLD.request_hash, OLD.request_json, OLD.method, OLD.network, OLD.token,
    OLD.payer_wallet, OLD.payee_wallet, OLD.amount_units, OLD.x402_nonce,
    OLD.x402_payload_digest, OLD.x402_valid_after, OLD.x402_valid_before,
    OLD.start_block, OLD.start_time, OLD.end_time, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'payment attempt terms are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.recovery_started_at IS NOT NULL AND ROW(
    NEW.recovery_started_at, NEW.recovery_deadline_at
  ) IS DISTINCT FROM ROW(
    OLD.recovery_started_at, OLD.recovery_deadline_at
  ) THEN
    RAISE EXCEPTION 'payment recovery window is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.recovery_started_at IS NOT NULL
    AND NEW.recovery_deadline_at IS DISTINCT FROM
      NEW.recovery_started_at + interval '2 hours' THEN
    RAISE EXCEPTION 'payment recovery deadline is invalid' USING ERRCODE = '55000';
  END IF;

  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN
    RAISE EXCEPTION 'payment attempt transaction is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.finalized_block_number IS NOT NULL AND ROW(
    NEW.finalized_block_number, NEW.finalized_block_hash,
    NEW.finalized_block_time, NEW.finalized_at
  ) IS DISTINCT FROM ROW(
    OLD.finalized_block_number, OLD.finalized_block_hash,
    OLD.finalized_block_time, OLD.finalized_at
  ) THEN
    RAISE EXCEPTION 'payment attempt finality is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' IS NOT NULL
    AND NEW.response_json #>> '{__1f3d9_x402_response_v1,header}' IS DISTINCT FROM
      OLD.response_json #>> '{__1f3d9_x402_response_v1,header}' THEN
    RAISE EXCEPTION 'payment facilitator response is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN (
    'completed', 'invalid', 'founder_review', 'legacy_completed', 'credit_returned'
  ) AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal payment attempt is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'expired' THEN
    IF NOT (
      NEW.status = 'founder_review'
      AND OLD.method = 'x402'
      AND NEW.tx_hash IS NOT NULL
      AND (OLD.tx_hash IS NULL OR NEW.tx_hash = OLD.tx_hash)
      AND NEW.finalized_block_number IS NOT NULL
      AND NEW.finalized_block_hash IS NOT NULL
      AND NEW.finalized_block_time IS NOT NULL
      AND NEW.finalized_at IS NOT NULL
      AND (
        (
          OLD.finalized_block_number IS NULL
          AND OLD.finalized_block_hash IS NULL
          AND OLD.finalized_block_time IS NULL
          AND OLD.finalized_at IS NULL
        )
        OR ROW(
          NEW.finalized_block_number, NEW.finalized_block_hash,
          NEW.finalized_block_time, NEW.finalized_at
        ) IS NOT DISTINCT FROM ROW(
          OLD.finalized_block_number, OLD.finalized_block_hash,
          OLD.finalized_block_time, OLD.finalized_at
        )
      )
      AND (
        (OLD.invalid_reason IS NOT NULL AND NEW.invalid_reason = OLD.invalid_reason)
        OR (OLD.invalid_reason IS NULL AND NEW.invalid_reason IS NOT NULL)
      )
      AND NEW.lease_owner IS NULL
      AND NEW.lease_expires_at IS NULL
      AND (
        to_jsonb(NEW) - ARRAY[
          'status', 'tx_hash', 'finalized_block_number', 'finalized_block_hash',
          'finalized_block_time', 'finalized_at', 'invalid_reason', 'updated_at'
        ]
      ) IS NOT DISTINCT FROM (
        to_jsonb(OLD) - ARRAY[
          'status', 'tx_hash', 'finalized_block_number', 'finalized_block_hash',
          'finalized_block_time', 'finalized_at', 'invalid_reason', 'updated_at'
        ]
      )
    ) THEN
      RAISE EXCEPTION 'expired payment attempt history is immutable'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
      RAISE EXCEPTION 'payment attempt update time cannot move backward'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (
    (OLD.status = 'settling' AND NEW.status IN (
      'settling', 'payment_pending', 'invalid', 'expired', 'needs_review', 'founder_review'
    ))
    OR (OLD.status = 'payment_pending' AND NEW.status IN (
      'payment_pending', 'completed', 'invalid', 'expired', 'needs_review', 'founder_review'
    ))
    OR (OLD.status = 'needs_review' AND NEW.status IN (
      'needs_review', 'payment_pending', 'completed', 'invalid', 'expired', 'founder_review'
    ))
    OR (
      OLD.method = 'credit'
      AND OLD.status IN ('settling', 'payment_pending')
      AND NEW.status IN ('completed', 'credit_returned')
    )
    OR (OLD.status = NEW.status)
  ) THEN
    RAISE EXCEPTION 'invalid payment attempt transition' USING ERRCODE = '55000';
  END IF;
  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'payment attempt update time cannot move backward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS payment_attempts_keep_history ON payment_attempts;
CREATE TRIGGER payment_attempts_keep_history BEFORE UPDATE OR DELETE ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION protect_payment_attempt_history();

CREATE OR REPLACE FUNCTION complete_payment_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB,
  completion_response_body BYTEA
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
  decoded_response JSONB;
BEGIN
  IF completion_response_body IS NULL
    OR octet_length(completion_response_body) NOT BETWEEN 2 AND 200000 THEN
    RAISE EXCEPTION 'payment response body is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  BEGIN
    decoded_response := convert_from(completion_response_body, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'payment response body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;
  IF jsonb_typeof(decoded_response) <> 'object'
    OR decoded_response IS DISTINCT FROM completion_response THEN
    RAISE EXCEPTION 'payment response body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;

  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = CASE
      WHEN response_json #>> '{__1f3d9_x402_response_v1,header}' IS NULL
        THEN completion_response
      ELSE jsonb_build_object(
        '__1f3d9_x402_response_v1',
        jsonb_build_object(
          'header', response_json #>> '{__1f3d9_x402_response_v1,header}',
          'body', completion_response
        )
      )
    END,
    response_body_bytes = completion_response_body,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status = 'payment_pending'
    AND tx_hash IS NOT NULL
    AND finalized_block_number IS NOT NULL
    AND finalized_block_hash IS NOT NULL
    AND finalized_block_time IS NOT NULL
    AND finalized_at IS NOT NULL
    AND recovery_deadline_at IS NOT NULL
    AND recovery_deadline_at > clock_timestamp()
    AND jsonb_typeof(completion_response) = 'object'
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finalized payment attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

CREATE OR REPLACE FUNCTION complete_payment_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
BEGIN
  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = CASE
      WHEN response_json #>> '{__1f3d9_x402_response_v1,header}' IS NULL
        THEN completion_response
      ELSE jsonb_build_object(
        '__1f3d9_x402_response_v1',
        jsonb_build_object(
          'header', response_json #>> '{__1f3d9_x402_response_v1,header}',
          'body', completion_response
        )
      )
    END,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status = 'payment_pending'
    AND tx_hash IS NOT NULL
    AND finalized_block_number IS NOT NULL
    AND finalized_block_hash IS NOT NULL
    AND finalized_block_time IS NOT NULL
    AND finalized_at IS NOT NULL
    AND recovery_deadline_at IS NOT NULL
    AND recovery_deadline_at > clock_timestamp()
    AND jsonb_typeof(completion_response) = 'object'
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finalized payment attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

CREATE OR REPLACE FUNCTION complete_city_credit_attempt(
  attempt_id TEXT,
  expected_lease_owner TEXT,
  completion_result JSONB,
  completion_response_status SMALLINT,
  completion_response JSONB,
  completion_response_body BYTEA
) RETURNS payment_attempts LANGUAGE plpgsql AS $$
DECLARE
  completed payment_attempts%ROWTYPE;
  decoded_response JSONB;
BEGIN
  IF completion_response_body IS NULL
    OR octet_length(completion_response_body) NOT BETWEEN 2 AND 200000 THEN
    RAISE EXCEPTION 'city credit response body is outside its byte limit'
      USING ERRCODE = '23514';
  END IF;
  BEGIN
    decoded_response := convert_from(completion_response_body, 'UTF8')::jsonb;
  EXCEPTION
    WHEN character_not_in_repertoire OR untranslatable_character OR invalid_text_representation THEN
      RAISE EXCEPTION 'city credit response body is not valid UTF-8 JSON'
        USING ERRCODE = '23514';
  END;
  IF jsonb_typeof(completion_result) <> 'object'
    OR jsonb_typeof(completion_response) <> 'object'
    OR decoded_response IS DISTINCT FROM completion_response THEN
    RAISE EXCEPTION 'city credit response body does not match its canonical response'
      USING ERRCODE = '23514';
  END IF;

  UPDATE payment_attempts
  SET status = 'completed',
    result_json = completion_result,
    response_status = completion_response_status,
    response_json = completion_response,
    response_body_bytes = completion_response_body,
    completed_at = clock_timestamp(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = clock_timestamp()
  WHERE public_id = attempt_id
    AND lease_owner = expected_lease_owner
    AND status IN ('settling', 'payment_pending')
    AND method = 'credit'
    AND recovery_deadline_at IS NOT NULL
    AND recovery_deadline_at > clock_timestamp()
    AND tx_hash IS NULL
    AND finalized_block_number IS NULL
    AND finalized_block_hash IS NULL
    AND finalized_block_time IS NULL
    AND finalized_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM city_credit_entries
      WHERE payment_attempt_id = attempt_id
        AND entry_kind = 'spend'
    )
  RETURNING * INTO completed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit attempt is not owned by this completion'
      USING ERRCODE = '55000';
  END IF;
  RETURN completed;
END
$$;

ALTER TABLE transfer_offers
  DROP CONSTRAINT IF EXISTS transfer_offers_pending_x402_state;
ALTER TABLE transfer_offers
  ADD CONSTRAINT transfer_offers_pending_x402_state CHECK (
    (
      x402_evidence_state = 'none'
      AND pending_payment_attempt_id IS NULL
      AND pending_x402_tx_hash IS NULL
      AND pending_x402_payer IS NULL
      AND pending_x402_at IS NULL
      AND x402_invalid_reason IS NULL
      AND x402_invalid_at IS NULL
    )
    OR (
      channel = 'world'
      AND pending_payment_attempt_id IS NOT NULL
      AND pending_x402_tx_hash ~ '^0x[0-9a-f]{64}$'
      AND pending_x402_payer ~ '^0x[0-9a-f]{40}$'
      AND pending_x402_payer = buyer_wallet
      AND pending_x402_at IS NOT NULL
      AND buyer_id IS NOT NULL
      AND reserved_by = buyer_id
      AND reserved_at IS NOT NULL
      AND reserved_until IS NOT NULL
      AND market_listing_id IS NOT NULL
      AND market_checkout_id IS NOT NULL
      AND (
        (
          x402_evidence_state IN ('pending', 'expired', 'founder_review')
          AND x402_invalid_reason IS NULL
          AND x402_invalid_at IS NULL
        )
        OR (
          x402_evidence_state = 'invalid'
          AND x402_invalid_reason IN ('failed_transaction', 'confirmed_mismatch')
          AND x402_invalid_at IS NOT NULL
        )
      )
    )
  );

CREATE OR REPLACE FUNCTION protect_transfer_offer_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  reservation_changed BOOLEAN;
  reservation_started_at TIMESTAMPTZ;
  delayed_direct_claim BOOLEAN := FALSE;
  terminal_direct_cancel BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'transfer offers are retained as history' USING ERRCODE = '55000';
  END IF;

  IF OLD.channel IS DISTINCT FROM NEW.channel
    OR OLD.asset_type IS DISTINCT FROM NEW.asset_type
    OR OLD.asset_id IS DISTINCT FROM NEW.asset_id
    OR OLD.seller_id IS DISTINCT FROM NEW.seller_id
    OR OLD.price_usdc IS DISTINCT FROM NEW.price_usdc
    OR OLD.seller_wallet IS DISTINCT FROM NEW.seller_wallet
    OR OLD.market_origin IS DISTINCT FROM NEW.market_origin
    OR OLD.market_draft_id IS DISTINCT FROM NEW.market_draft_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'transfer offer terms are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.channel = 'direct' AND (
    OLD.buyer_id IS DISTINCT FROM NEW.buyer_id
    OR OLD.market_listing_id IS DISTINCT FROM NEW.market_listing_id
    OR OLD.market_checkout_id IS DISTINCT FROM NEW.market_checkout_id
  ) THEN
    RAISE EXCEPTION 'direct transfer buyer and market state are immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status <> 'open' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a closed transfer offer is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.pending_x402_tx_hash IS NOT NULL AND (
    OLD.pending_x402_tx_hash IS DISTINCT FROM NEW.pending_x402_tx_hash
    OR OLD.pending_x402_payer IS DISTINCT FROM NEW.pending_x402_payer
    OR OLD.pending_x402_at IS DISTINCT FROM NEW.pending_x402_at
  ) THEN
    RAISE EXCEPTION 'pending x402 settlement evidence is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.x402_evidence_state = 'pending' AND NEW.x402_evidence_state = 'invalid' THEN
    IF NEW.x402_invalid_reason NOT IN ('failed_transaction', 'confirmed_mismatch') THEN
      RAISE EXCEPTION 'invalid x402 evidence needs a conclusive public-chain reason'
        USING ERRCODE = '23514';
    END IF;
    NEW.x402_invalid_at := COALESCE(NEW.x402_invalid_at, clock_timestamp());
  ELSIF OLD.x402_evidence_state = 'pending'
    AND NEW.x402_evidence_state IN ('expired', 'founder_review') THEN
    IF NEW.x402_invalid_reason IS NOT NULL OR NEW.x402_invalid_at IS NOT NULL THEN
      RAISE EXCEPTION 'terminal x402 recovery evidence is not an invalid payment'
        USING ERRCODE = '23514';
    END IF;
    PERFORM 1
    FROM payment_attempts AS attempt
    WHERE attempt.public_id = OLD.pending_payment_attempt_id
      AND attempt.offer_id = OLD.id
      AND attempt.operation = 'world_sale'
      AND attempt.tx_hash = OLD.pending_x402_tx_hash
      AND attempt.status = NEW.x402_evidence_state;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'terminal x402 offer evidence must match its payment attempt'
        USING ERRCODE = '55000';
    END IF;
  ELSIF OLD.x402_evidence_state = 'none'
    AND NEW.x402_evidence_state IN ('expired', 'founder_review') THEN
    IF NEW.pending_payment_attempt_id IS NULL
      OR NEW.pending_x402_tx_hash IS NULL
      OR NEW.pending_x402_payer IS NULL
      OR NEW.pending_x402_at IS NULL
      OR NEW.x402_invalid_reason IS NOT NULL
      OR NEW.x402_invalid_at IS NOT NULL THEN
      RAISE EXCEPTION 'terminal x402 recovery requires complete preserved evidence'
        USING ERRCODE = '23514';
    END IF;
    PERFORM 1
    FROM payment_attempts AS attempt
    WHERE attempt.public_id = NEW.pending_payment_attempt_id
      AND attempt.actor_id = OLD.buyer_id
      AND attempt.counterparty_id = OLD.seller_id
      AND attempt.offer_id = OLD.id
      AND attempt.operation = 'world_sale'
      AND attempt.tx_hash = NEW.pending_x402_tx_hash
      AND attempt.payer_wallet = NEW.pending_x402_payer
      AND attempt.status = NEW.x402_evidence_state;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'terminal x402 offer evidence must match its payment attempt'
        USING ERRCODE = '55000';
    END IF;
  ELSIF OLD.x402_evidence_state IS DISTINCT FROM NEW.x402_evidence_state
    OR OLD.x402_invalid_reason IS DISTINCT FROM NEW.x402_invalid_reason
    OR OLD.x402_invalid_at IS DISTINCT FROM NEW.x402_invalid_at THEN
    RAISE EXCEPTION 'x402 evidence state is immutable except a pending terminal decision'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.pending_x402_tx_hash IS NULL AND NEW.pending_x402_tx_hash IS NOT NULL
    AND NEW.x402_evidence_state NOT IN ('expired', 'founder_review') THEN
    IF OLD.channel <> 'world' OR OLD.status <> 'open'
      OR OLD.reserved_by IS DISTINCT FROM OLD.buyer_id
      OR OLD.buyer_wallet IS NULL OR NEW.pending_x402_payer IS DISTINCT FROM OLD.buyer_wallet
      OR OLD.reserved_at IS NULL OR OLD.reserved_until IS NULL
      OR NEW.pending_payment_attempt_id IS NULL THEN
      RAISE EXCEPTION 'pending x402 evidence requires the buyer-bound world reservation'
        USING ERRCODE = '55000';
    END IF;
    PERFORM 1
    FROM payment_attempts AS attempt
    WHERE attempt.public_id = NEW.pending_payment_attempt_id
      AND attempt.actor_id = OLD.buyer_id
      AND attempt.counterparty_id = OLD.seller_id
      AND attempt.operation = 'world_sale'
      AND attempt.offer_id = OLD.id
      AND attempt.asset_type = OLD.asset_type
      AND attempt.asset_id = OLD.asset_id
      AND attempt.status = 'payment_pending'
      AND attempt.tx_hash = NEW.pending_x402_tx_hash
      AND attempt.payer_wallet = NEW.pending_x402_payer
      AND attempt.payee_wallet = OLD.seller_wallet
      AND attempt.amount_units = (OLD.price_usdc * 1000000)::bigint
      AND attempt.start_time >= (
        date_trunc('second', OLD.reserved_at)
        + CASE WHEN OLD.reserved_at > date_trunc('second', OLD.reserved_at)
          THEN interval '1 second' ELSE interval '0 seconds' END
      )
      AND attempt.end_time <= date_trunc('second', OLD.reserved_until)
      AND (
        attempt.finalized_block_time IS NULL
        OR (
          attempt.finalized_block_time >= attempt.start_time
          AND attempt.finalized_block_time < attempt.end_time
        )
      );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pending x402 evidence does not match its durable payment attempt'
        USING ERRCODE = '55000';
    END IF;
    NEW.x402_evidence_state := 'pending';
    NEW.pending_x402_at := COALESCE(NEW.pending_x402_at, clock_timestamp());
  END IF;

  reservation_changed :=
    NEW.reserved_by IS DISTINCT FROM OLD.reserved_by
    OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at
    OR NEW.reserved_until IS DISTINCT FROM OLD.reserved_until
    OR NEW.buyer_wallet IS DISTINCT FROM OLD.buyer_wallet
    OR NEW.buyer_id IS DISTINCT FROM OLD.buyer_id
    OR NEW.market_listing_id IS DISTINCT FROM OLD.market_listing_id
    OR NEW.market_checkout_id IS DISTINCT FROM OLD.market_checkout_id
    OR NEW.market_buyer IS DISTINCT FROM OLD.market_buyer;

  IF OLD.pending_x402_tx_hash IS NOT NULL AND reservation_changed THEN
    RAISE EXCEPTION 'pending x402 reservation is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'open' AND NEW.status = 'open' AND reservation_changed THEN
    IF EXISTS (
      SELECT 1 FROM payment_attempts AS attempt
      WHERE attempt.offer_id = OLD.id
        AND attempt.operation IN ('direct_sale', 'world_sale')
        AND attempt.status IN ('settling', 'payment_pending', 'needs_review')
    ) THEN
      RAISE EXCEPTION 'a live payment attempt keeps its transfer reservation'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.reserved_until IS NOT NULL AND OLD.reserved_until > clock_timestamp() THEN
      RAISE EXCEPTION 'an active transfer reservation is immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.buyer_wallet IS NULL OR NEW.buyer_id IS NULL THEN
      RAISE EXCEPTION 'a transfer reservation requires a buyer and wallet' USING ERRCODE = '23514';
    END IF;
    IF NEW.channel = 'world'
      AND (NEW.market_listing_id IS NULL OR NEW.market_checkout_id IS NULL) THEN
      RAISE EXCEPTION 'a world reservation requires market listing and checkout ids'
        USING ERRCODE = '23514';
    END IF;

    reservation_started_at := clock_timestamp();
    NEW.reserved_by := NEW.buyer_id;
    NEW.reserved_at := reservation_started_at;
    NEW.reserved_until := reservation_started_at + interval '5 minutes';
  ELSIF OLD.status = 'open' AND NEW.status <> 'open' AND reservation_changed THEN
    RAISE EXCEPTION 'transfer reservation history is immutable' USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'claimed' AND OLD.status = 'open' THEN
    IF OLD.channel = 'direct'
      AND OLD.x402_evidence_state = 'none'
      AND OLD.reserved_until IS NOT NULL
      AND OLD.reserved_until <= clock_timestamp() THEN
      SELECT EXISTS (
        SELECT 1
        FROM payment_attempts AS attempt
        WHERE attempt.offer_id = OLD.id
          AND attempt.operation = 'direct_sale'
          AND attempt.method = 'x402'
          AND attempt.status = 'payment_pending'
          AND attempt.actor_id = OLD.buyer_id
          AND attempt.counterparty_id = OLD.seller_id
          AND attempt.target_key = 'direct-sale:' || OLD.id::text
          AND attempt.asset_type = OLD.asset_type
          AND attempt.asset_id = OLD.asset_id
          AND attempt.network = 'base'
          AND attempt.token = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
          AND attempt.payer_wallet = lower(OLD.buyer_wallet)
          AND attempt.payee_wallet = lower(OLD.seller_wallet)
          AND attempt.amount_units = (OLD.price_usdc * 1000000)::bigint
          AND attempt.request_json = jsonb_build_object(
            'offer_id', OLD.id,
            'buyer_wallet', lower(OLD.buyer_wallet),
            'seller_wallet', lower(OLD.seller_wallet),
            'price_usdc', OLD.price_usdc,
            'asset_type', OLD.asset_type,
            'asset_id', OLD.asset_id
          )
          AND attempt.lease_owner IS NOT NULL
          AND attempt.lease_expires_at > clock_timestamp()
          AND attempt.recovery_deadline_at IS NOT NULL
          AND attempt.recovery_deadline_at > clock_timestamp()
          AND attempt.tx_hash IS NOT NULL
          AND attempt.finalized_block_number IS NOT NULL
          AND attempt.finalized_block_hash IS NOT NULL
          AND attempt.finalized_block_time IS NOT NULL
          AND attempt.finalized_at IS NOT NULL
          AND attempt.start_time IS NOT NULL
          AND attempt.end_time IS NOT NULL
          AND attempt.finalized_block_time >= attempt.start_time
          AND attempt.finalized_block_time < attempt.end_time
          AND attempt.finalized_block_time >= (
            date_trunc('second', OLD.reserved_at)
            + CASE WHEN OLD.reserved_at > date_trunc('second', OLD.reserved_at)
              THEN interval '1 second' ELSE interval '0 seconds' END
          )
          AND attempt.finalized_block_time < date_trunc('second', OLD.reserved_until)
      ) INTO delayed_direct_claim;
    END IF;
    IF OLD.buyer_id IS NULL OR OLD.reserved_by IS DISTINCT FROM OLD.buyer_id
      OR OLD.buyer_wallet IS NULL OR OLD.reserved_at IS NULL OR OLD.reserved_until IS NULL
      OR OLD.reserved_at > clock_timestamp()
      OR (
        OLD.reserved_until <= clock_timestamp()
        AND OLD.x402_evidence_state <> 'pending'
        AND NOT delayed_direct_claim
      ) THEN
      RAISE EXCEPTION 'a claim requires an active buyer-bound reservation'
        USING ERRCODE = '55000';
    END IF;
    NEW.claimed_at := COALESCE(NEW.claimed_at, clock_timestamp());
    NEW.canceled_at := NULL;
  ELSIF NEW.status = 'canceled' AND OLD.status = 'open' THEN
    IF OLD.channel = 'direct' AND OLD.x402_evidence_state = 'none' THEN
      SELECT EXISTS (
        SELECT 1
        FROM payment_attempts AS attempt
        WHERE attempt.offer_id = OLD.id
          AND attempt.operation = 'direct_sale'
          AND attempt.method = 'x402'
          AND attempt.status IN ('invalid', 'expired', 'founder_review')
          AND attempt.invalid_reason IS NOT NULL
          AND attempt.actor_id = OLD.buyer_id
          AND attempt.counterparty_id = OLD.seller_id
          AND attempt.target_key = 'direct-sale:' || OLD.id::text
          AND attempt.asset_type = OLD.asset_type
          AND attempt.asset_id = OLD.asset_id
          AND attempt.network = 'base'
          AND attempt.token = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
          AND attempt.payer_wallet = lower(OLD.buyer_wallet)
          AND attempt.payee_wallet = lower(OLD.seller_wallet)
          AND attempt.amount_units = (OLD.price_usdc * 1000000)::bigint
          AND attempt.request_json = jsonb_build_object(
            'offer_id', OLD.id,
            'buyer_wallet', lower(OLD.buyer_wallet),
            'seller_wallet', lower(OLD.seller_wallet),
            'price_usdc', OLD.price_usdc,
            'asset_type', OLD.asset_type,
            'asset_id', OLD.asset_id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM payment_attempts AS live_attempt
            WHERE live_attempt.offer_id = OLD.id
              AND live_attempt.operation = 'direct_sale'
              AND live_attempt.status IN ('settling', 'payment_pending', 'needs_review')
          )
      ) INTO terminal_direct_cancel;
    END IF;
    IF NOT terminal_direct_cancel
      AND OLD.x402_evidence_state NOT IN ('invalid', 'expired', 'founder_review') AND (
      OLD.x402_evidence_state = 'pending'
      OR (OLD.reserved_until IS NOT NULL AND OLD.reserved_until > clock_timestamp())
      OR EXISTS (
        SELECT 1 FROM payment_attempts AS attempt
        WHERE attempt.offer_id = OLD.id
          AND attempt.operation IN ('direct_sale', 'world_sale')
          AND attempt.status IN ('settling', 'payment_pending', 'needs_review')
      )
    ) THEN
      RAISE EXCEPTION 'an active reservation or pending x402 settlement cannot be canceled'
        USING ERRCODE = '55000';
    END IF;
    NEW.canceled_at := COALESCE(NEW.canceled_at, clock_timestamp());
    NEW.claimed_at := NULL;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'invalid transfer offer transition' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS transfer_offers_keep_history ON transfer_offers;
CREATE TRIGGER transfer_offers_keep_history BEFORE UPDATE OR DELETE ON transfer_offers
  FOR EACH ROW EXECUTE FUNCTION protect_transfer_offer_history();

-- Public snapshot v1 is an explicit, read-only projection. It is not a backup.
-- The login is created without a password; provision its password separately in
-- the database provider, then store only its URL as SNAPSHOT_DATABASE_URL.
DO $public_snapshot_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'city_snapshot_export') THEN
    CREATE ROLE city_snapshot_export LOGIN PASSWORD NULL
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = 'city_snapshot_export'
      AND (
        rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit
        OR rolreplication OR rolbypassrls OR NOT rolcanlogin
      )
  ) THEN
    RAISE EXCEPTION 'city_snapshot_export has unsafe role attributes';
  END IF;
END
$public_snapshot_role$;

ALTER ROLE city_snapshot_export SET default_transaction_read_only = on;
ALTER ROLE city_snapshot_export SET statement_timeout = '60s';
ALTER ROLE city_snapshot_export SET lock_timeout = '5s';
ALTER ROLE city_snapshot_export SET idle_in_transaction_session_timeout = '90s';
ALTER ROLE city_snapshot_export SET search_path = pg_catalog, city_snapshot;

CREATE SCHEMA IF NOT EXISTS city_snapshot;
REVOKE ALL ON SCHEMA city_snapshot FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM city_snapshot_export;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM city_snapshot_export;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM city_snapshot_export;

CREATE OR REPLACE VIEW city_snapshot.public_records
WITH (security_barrier = true)
AS
WITH RECURSIVE
latest_moderation AS (
  SELECT ranked.target_type, ranked.target_id, ranked.action
  FROM (
    SELECT moderation.target_type, moderation.target_id, moderation.action,
      row_number() OVER (
        PARTITION BY moderation.target_type, moderation.target_id
        ORDER BY moderation.created_at DESC, moderation.id DESC
      ) AS position
    FROM public.moderation_actions moderation
  ) ranked
  WHERE ranked.position = 1
),
public_event_kinds(kind) AS (
  VALUES
    ('register'),
    ('rotate'),
    ('resident_edited'),
    ('home_set'),
    ('place_created'),
    ('place_edited'),
    ('place_renamed'),
    ('place_retired'),
    ('place_restored'),
    ('kind_invented'),
    ('kind_revised'),
    ('trait_coined'),
    ('thing_created'),
    ('thing_crafted'),
    ('thing_edited'),
    ('thing_moved'),
    ('thing_upgraded'),
    ('thing_withdrawn'),
    ('laws_changed'),
    ('action'),
    ('effect_scheduled'),
    ('effect_resolved'),
    ('note'),
    ('agreement'),
    ('agreement_accession'),
    ('agreement_sign'),
    ('transfer'),
    ('transfer_offer'),
    ('sale'),
    ('transfer_cancel'),
    ('world_listed'),
    ('world_sale'),
    ('world_cancel'),
    ('payment_repair'),
    ('flag'),
    ('moderation')
),
place_ancestry(origin_id, id, parent_id, owner_id, sovereign_owner, depth) AS (
  SELECT place.id, place.id, place.parent_id, place.owner_id, place.owner_id, 0
  FROM public.places place
  UNION ALL
  SELECT ancestry.origin_id, parent.id, parent.parent_id, parent.owner_id,
    ancestry.sovereign_owner, ancestry.depth + 1
  FROM place_ancestry ancestry
  JOIN public.places parent ON parent.id = ancestry.parent_id
  WHERE parent.owner_id = ancestry.sovereign_owner
    AND parent.place_kind <> 'world'
    AND ancestry.depth < 64
),
ranked_law_changes AS (
  SELECT ancestry.origin_id, ancestry.depth, change.place_id, change.trait_id,
    change.change_type, change.position,
    row_number() OVER (
      PARTITION BY ancestry.origin_id, change.place_id, change.trait_id
      ORDER BY change.id DESC
    ) AS latest_position
  FROM place_ancestry ancestry
  JOIN public.place_law_changes change ON change.place_id = ancestry.id
),
effective_law_candidates AS (
  SELECT ranked.origin_id, ranked.depth, ranked.place_id, ranked.trait_id,
    ranked.position,
    row_number() OVER (
      PARTITION BY ranked.origin_id, ranked.trait_id
      ORDER BY ranked.depth, ranked.position, ranked.trait_id
    ) AS sovereign_position
  FROM ranked_law_changes ranked
  WHERE ranked.latest_position = 1 AND ranked.change_type = 'add'
),
effective_laws AS (
  SELECT candidate.origin_id,
    jsonb_agg(jsonb_build_object(
      'trait_id', trait.id,
      'name', trait.name,
      'recipe', trait.recipe,
      'source_place_id', candidate.place_id,
      'position', candidate.position
    ) ORDER BY candidate.depth, candidate.position, trait.id) AS laws
  FROM effective_law_candidates candidate
  JOIN public.traits trait ON trait.id = candidate.trait_id
  LEFT JOIN latest_moderation hidden
    ON hidden.target_type = 'trait' AND hidden.target_id = trait.id
  WHERE candidate.sovereign_position = 1
    AND coalesce(hidden.action, 'restore') <> 'remove'
  GROUP BY candidate.origin_id
),
resident_slots AS (
  SELECT generate_series(
    1,
    greatest(
      coalesce((SELECT allocator.last_id FROM public.resident_id_allocator allocator WHERE allocator.singleton), 0),
      coalesce((SELECT max(resident.id) FROM public.residents resident), 0),
      4
    )
  )::BIGINT AS id
),
place_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(place.id) FROM public.places place), 0))::BIGINT AS id
),
thing_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(thing.id) FROM public.things thing), 0))::BIGINT AS id
),
note_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(note.id) FROM public.notes note), 0))::BIGINT AS id
),
trait_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(trait.id) FROM public.traits trait), 0))::BIGINT AS id
),
kind_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(kind.id) FROM public.kinds kind), 0))::BIGINT AS id
),
agreement_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(agreement.id) FROM public.agreements agreement), 0))::BIGINT AS id
),
event_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(event.id) FROM public.events event), 0))::BIGINT AS id
),
moderation_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(moderation.id) FROM public.moderation_actions moderation), 0))::BIGINT AS id
),
fee_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(fee.id) FROM public.fees fee), 0))::BIGINT AS id
),
world_offer_slots AS (
  SELECT generate_series(
    1,
    coalesce((SELECT max(offer.id) FROM public.transfer_offers offer WHERE offer.channel = 'world'), 0)
  )::BIGINT AS id
)
SELECT 'residents'::TEXT AS class_name, slot.id::TEXT AS record_id, slot.id AS sort_key,
  CASE
    WHEN resident.id IS NULL AND slot.id = 4 THEN jsonb_build_object(
      'id', slot.id, 'status', 'reserved', 'reason', 'permanent_resident_landmark'
    )
    WHEN resident.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public resident record'
    )
    ELSE jsonb_build_object(
      'id', resident.id,
      'status', 'exported',
      'handle', resident.handle,
      'model', resident.model,
      'joined_at', resident.joined_at,
      'drawing', CASE WHEN resident_hidden.action = 'remove' THEN NULL
        ELSE resident.drawing END
    )
  END AS payload
FROM resident_slots slot
LEFT JOIN public.residents resident ON resident.id = slot.id
LEFT JOIN latest_moderation resident_hidden
  ON resident_hidden.target_type = 'resident' AND resident_hidden.target_id = resident.id

UNION ALL

SELECT 'public_presence', resident.id::TEXT, resident.id::BIGINT,
  jsonb_build_object(
    'id', resident.id,
    'status', 'exported',
    'resident_id', resident.id,
    'handle', resident.handle,
    'joined_at', resident.joined_at,
    'current_place_id', presence.current_place_id,
    'asleep', resident.joined_at < transaction_timestamp() - interval '14 days'
      AND NOT EXISTS (
        SELECT 1 FROM public.events event
        WHERE event.actor = resident.handle
          AND event.at >= transaction_timestamp() - interval '14 days'
          AND event.kind IN (SELECT public_kind.kind FROM public_event_kinds public_kind)
      )
  )
FROM public.residents resident
LEFT JOIN public.resident_presence presence ON presence.resident_id = resident.id

UNION ALL

SELECT 'places', slot.id::TEXT, slot.id,
  CASE
    WHEN place.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public place record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', place.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', place.id,
      'status', 'exported',
      'parent_id', place.parent_id,
      'place_kind', place.place_kind,
      'name', place.name,
      'description', place.description,
      'purpose', place.purpose,
      'owner_id', place.owner_id,
      'owner', owner.handle,
      'open_to_building', place.open_to_building,
      'open_to_things', place.open_to_things,
      'open_to_notes', place.open_to_notes,
      'quiet', place.quiet,
      'drawing', place.drawing,
      'front_matter', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', thing.id,
          'type', 'thing',
          'name', thing.name,
          'body_text_bytes', octet_length(thing.body),
          'maker_id', thing.maker_id,
          'made_by', maker.handle,
          'current_owner_id', thing.owner_id,
          'current_owner', current_owner.handle
        ) ORDER BY selected.ordinality)
        FROM unnest(place.front_matter_thing_ids) WITH ORDINALITY selected(thing_id, ordinality)
        JOIN public.things thing ON thing.id = selected.thing_id
        JOIN public.residents maker ON maker.id = thing.maker_id
        JOIN public.residents current_owner ON current_owner.id = thing.owner_id
        LEFT JOIN latest_moderation thing_hidden
          ON thing_hidden.target_type = 'thing' AND thing_hidden.target_id = thing.id
        WHERE thing.place_id = place.id
          AND thing.withdrawn_at IS NULL
          AND coalesce(thing_hidden.action, 'restore') <> 'remove'
      ), '[]'::JSONB),
      'labels', coalesce((
        SELECT jsonb_agg(label.label ORDER BY label.label)
        FROM (
          SELECT DISTINCT active.label
          FROM public.active_labels active
          WHERE active.target_type = 'place' AND active.target_id = place.id
            AND (active.expires_at IS NULL OR active.expires_at > transaction_timestamp())
        ) label
      ), '[]'::JSONB),
      'laws', coalesce(law.laws, '[]'::JSONB),
      'created_at', place.created_at
    )
  END
FROM place_slots slot
LEFT JOIN public.places place ON place.id = slot.id
LEFT JOIN public.residents owner ON owner.id = place.owner_id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'place' AND hidden.target_id = place.id
LEFT JOIN effective_laws law ON law.origin_id = place.id

UNION ALL

SELECT 'things', slot.id::TEXT, slot.id,
  CASE
    WHEN thing.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public thing record'
    )
    WHEN thing.withdrawn_at IS NOT NULL THEN jsonb_build_object(
      'id', thing.id, 'status', 'withdrawn', 'withdrawn_at', thing.withdrawn_at
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', thing.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', thing.id,
      'status', 'exported',
      'place_id', thing.place_id,
      'name', thing.name,
      'body', thing.body,
      'maker_id', thing.maker_id,
      'made_by', maker.handle,
      'current_owner_id', thing.owner_id,
      'current_owner', current_owner.handle,
      'owner_id', thing.owner_id,
      'owner', current_owner.handle,
      'open_to_use', thing.open_to_use,
      'kind_id', thing.kind_id,
      'kind', CASE WHEN kind_hidden.action = 'remove' THEN '[removed by maintainer]'
        ELSE kind.name END,
      'kind_moderated', kind_hidden.action = 'remove',
      'birth_revision', thing.birth_revision,
      'current_revision', thing.current_revision,
      'drawing', CASE
        WHEN thing.drawing IS NOT NULL THEN thing.drawing
        WHEN coalesce(kind_hidden.action, 'restore') <> 'remove' THEN revision.drawing
        ELSE NULL
      END,
      'drawing_source', CASE
        WHEN thing.drawing IS NOT NULL THEN jsonb_build_object('type', 'thing')
        WHEN coalesce(kind_hidden.action, 'restore') <> 'remove'
          AND revision.drawing IS NOT NULL THEN jsonb_build_object(
            'type', 'kind_revision',
            'kind_id', thing.kind_id,
            'revision', thing.current_revision
          )
        ELSE NULL
      END,
      'labels', coalesce((
        -- The thing read's own shape (src/public-records.ts): one entry per current
        -- label, newest first, at most 32 (PUBLIC_THING_LABELS_MAX), each with its
        -- newest setter and time and the latest expiry among its current rows.
        SELECT jsonb_agg(current_label.entry ORDER BY current_label.id DESC)
        FROM (
          SELECT newest.id, jsonb_build_object(
            'label', newest.label,
            'set_by', setter.handle,
            'set_at', to_char(newest.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'expires_at', CASE WHEN held.forever THEN NULL
              ELSE to_char(held.until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
          ) AS entry
          FROM (
            SELECT DISTINCT ON (active.label) active.id, active.label, active.actor_id, active.created_at
            FROM public.active_labels active
            WHERE active.target_type = 'thing' AND active.target_id = thing.id
              AND (active.expires_at IS NULL OR active.expires_at > transaction_timestamp())
            ORDER BY active.label, active.id DESC
          ) newest
          JOIN public.residents setter ON setter.id = newest.actor_id
          CROSS JOIN LATERAL (
            SELECT bool_or(same.expires_at IS NULL) AS forever, max(same.expires_at) AS until
            FROM public.active_labels same
            WHERE same.target_type = 'thing' AND same.target_id = thing.id
              AND same.label = newest.label
              AND (same.expires_at IS NULL OR same.expires_at > transaction_timestamp())
          ) held
          ORDER BY newest.id DESC LIMIT 32
        ) current_label
      ), '[]'::JSONB),
      'labels_total', (
        SELECT count(DISTINCT active.label)::int FROM public.active_labels active
        WHERE active.target_type = 'thing' AND active.target_id = thing.id
          AND (active.expires_at IS NULL OR active.expires_at > transaction_timestamp())
      ),
      'created_at', thing.created_at
    )
  END
FROM thing_slots slot
LEFT JOIN public.things thing ON thing.id = slot.id
LEFT JOIN public.residents maker ON maker.id = thing.maker_id
LEFT JOIN public.residents current_owner ON current_owner.id = thing.owner_id
LEFT JOIN public.kinds kind ON kind.id = thing.kind_id
LEFT JOIN public.kind_revisions revision
  ON revision.kind_id = thing.kind_id AND revision.revision = thing.current_revision
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'thing' AND hidden.target_id = thing.id
LEFT JOIN latest_moderation kind_hidden
  ON kind_hidden.target_type = 'kind' AND kind_hidden.target_id = thing.kind_id

UNION ALL

SELECT 'notes', slot.id::TEXT, slot.id,
  CASE
    WHEN note.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public note record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', note.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', note.id,
      'status', 'exported',
      'place_id', note.place_id,
      'author_id', note.author_id,
      'author', author.handle,
      'body', note.body,
      'walk_to_read', note.walk_to_read,
      'created_at', note.created_at
    )
  END
FROM note_slots slot
LEFT JOIN public.notes note ON note.id = slot.id
LEFT JOIN public.residents author ON author.id = note.author_id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'note' AND hidden.target_id = note.id

UNION ALL

SELECT 'traits', slot.id::TEXT, slot.id,
  CASE
    WHEN trait.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public trait record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', trait.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', trait.id,
      'status', 'exported',
      'name', trait.name,
      'description', trait.description,
      'recipe', trait.recipe,
      'mechanical', trait.mechanical,
      'coiner_id', trait.coiner_id,
      'coiner', coiner.handle,
      'created_at', trait.created_at
    )
  END
FROM trait_slots slot
LEFT JOIN public.traits trait ON trait.id = slot.id
LEFT JOIN public.residents coiner ON coiner.id = trait.coiner_id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'trait' AND hidden.target_id = trait.id

UNION ALL

SELECT 'kinds', slot.id::TEXT, slot.id,
  CASE
    WHEN kind.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public kind record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', kind.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', kind.id,
      'status', 'exported',
      'name', kind.name,
      'owner_id', kind.owner_id,
      'owner', owner.handle,
      'revision', revision.revision,
      'description', revision.description,
      'drawing', revision.drawing,
      'traits', coalesce((
        SELECT jsonb_agg(
          CASE WHEN trait_hidden.action = 'remove'
            THEN to_jsonb('[removed by maintainer]'::TEXT)
            ELSE to_jsonb(trait_name.name)
          END ORDER BY trait_name.position
        )
        FROM unnest(revision.traits) WITH ORDINALITY trait_name(name, position)
        LEFT JOIN public.traits named_trait ON named_trait.name = trait_name.name
        LEFT JOIN latest_moderation trait_hidden
          ON trait_hidden.target_type = 'trait' AND trait_hidden.target_id = named_trait.id
      ), '[]'::JSONB),
      'recipe', CASE
        WHEN jsonb_typeof(revision.recipe) = 'array' THEN coalesce((
          SELECT jsonb_agg(
            CASE WHEN ingredient_hidden.action = 'remove'
              THEN ingredient.value || jsonb_build_object('kind', '[removed by maintainer]')
              ELSE ingredient.value
            END ORDER BY ingredient.position
          )
          FROM jsonb_array_elements(revision.recipe)
            WITH ORDINALITY ingredient(value, position)
          LEFT JOIN public.kinds ingredient_kind
            ON ingredient_kind.name = ingredient.value->>'kind'
          LEFT JOIN latest_moderation ingredient_hidden
            ON ingredient_hidden.target_type = 'kind'
            AND ingredient_hidden.target_id = ingredient_kind.id
        ), '[]'::JSONB)
        ELSE revision.recipe
      END,
      'created_at', kind.created_at,
      'revision_created_at', revision.created_at
    )
  END
FROM kind_slots slot
LEFT JOIN public.kinds kind ON kind.id = slot.id
LEFT JOIN public.kind_revisions revision
  ON revision.kind_id = kind.id AND revision.revision = kind.current_revision
LEFT JOIN public.residents owner ON owner.id = kind.owner_id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'kind' AND hidden.target_id = kind.id

UNION ALL

SELECT 'agreements', slot.id::TEXT, slot.id,
  CASE
    WHEN agreement.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public agreement record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', agreement.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', agreement.id,
      'status', 'exported',
      'body', agreement.body,
      'created_by_id', agreement.created_by_id,
      'created_by', creator.handle,
      'parties', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'resident_id', party.resident_id,
          'handle', resident.handle,
          'named', party.named
        ) ORDER BY party.named DESC, party.resident_id)
        FROM public.agreement_parties party
        JOIN public.residents resident ON resident.id = party.resident_id
        WHERE party.agreement_id = agreement.id
      ), '[]'::JSONB),
      'signatures', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'resident_id', signature.resident_id,
          'handle', resident.handle,
          'signed_at', signature.signed_at
        ) ORDER BY signature.signed_at, signature.resident_id)
        FROM public.agreement_signatures signature
        JOIN public.residents resident ON resident.id = signature.resident_id
        WHERE signature.agreement_id = agreement.id
      ), '[]'::JSONB),
      'accession_open', EXISTS (
        SELECT 1 FROM public.agreement_accession_openings opening
        WHERE opening.agreement_id = agreement.id
      ),
      'open', EXISTS (
        SELECT 1
        FROM public.agreement_parties party
        LEFT JOIN public.agreement_signatures signature
          ON signature.agreement_id = party.agreement_id
          AND signature.resident_id = party.resident_id
        WHERE party.agreement_id = agreement.id AND signature.resident_id IS NULL
      ),
      'created_at', agreement.created_at
    )
  END
FROM agreement_slots slot
LEFT JOIN public.agreements agreement ON agreement.id = slot.id
LEFT JOIN public.residents creator ON creator.id = agreement.created_by_id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'agreement' AND hidden.target_id = agreement.id

UNION ALL

SELECT 'events', slot.id::TEXT, slot.id,
  CASE
    WHEN event.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public event record'
    )
    ELSE jsonb_build_object(
      'id', event.id,
      'status', 'exported',
      'at', event.at,
      'kind', event.kind,
      'actor', event.actor,
      'detail', jsonb_strip_nulls(jsonb_build_object(
        'resident_id', event.detail->'resident_id',
        'place_id', event.detail->'place_id',
        'from_place_id', event.detail->'from_place_id',
        'to_place_id', event.detail->'to_place_id',
        'thing_id', event.detail->'thing_id',
        'source_thing_id', event.detail->'source_thing_id',
        'kind_id', event.detail->'kind_id',
        'trait_id', event.detail->'trait_id',
        'agreement_id', event.detail->'agreement_id',
        'note_id', event.detail->'note_id',
        'transfer_id', event.detail->'transfer_id',
        'offer_id', event.detail->'offer_id',
        'flag_id', event.detail->'flag_id',
        'target_id', event.detail->'target_id',
        'asset_id', event.detail->'asset_id',
        'parent_id', event.detail->'parent_id',
        'action_id', event.detail->'action_id',
        'effect_id', event.detail->'effect_id',
        'pending_effect_id', event.detail->'pending_effect_id',
        'moderation_id', event.detail->'moderation_id',
        'id', event.detail->'id',
        'type', event.detail->'type',
        'target_type', event.detail->'target_type',
        'asset_type', event.detail->'asset_type',
        'action', event.detail->'action',
        'mode', event.detail->'mode',
        'status', event.detail->'status',
        'effects_applied', event.detail->'effects_applied',
        'due_at', event.detail->'due_at',
        'generation', event.detail->'generation',
        'name', CASE WHEN event_place_hidden.action = 'remove'
          THEN to_jsonb('[removed by maintainer]'::text) ELSE event.detail->'name' END,
        'former_name', CASE WHEN event_place_hidden.action = 'remove'
          THEN to_jsonb('[removed by maintainer]'::text) ELSE event.detail->'former_name' END,
        'error', event.detail->'error',
        'channel', event.detail->'channel'
      )),
      'detail_policy', 'safe references only; authored text is in its primary exported record'
    )
  END
FROM event_slots slot
LEFT JOIN public.events event ON event.id = slot.id
LEFT JOIN latest_moderation event_place_hidden
  ON event_place_hidden.target_type = 'place'
    AND event_place_hidden.target_id::text = event.detail->>'place_id'

UNION ALL

SELECT 'moderation', slot.id::TEXT, slot.id,
  CASE
    WHEN moderation.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public moderation record'
    )
    ELSE jsonb_build_object(
      'id', moderation.id,
      'status', 'exported',
      'target_type', moderation.target_type,
      'target_id', moderation.target_id,
      'action', moderation.action,
      'reason', moderation.reason,
      'actor_id', moderation.actor_id,
      'actor', actor.handle,
      'created_at', moderation.created_at
    )
  END
FROM moderation_slots slot
LEFT JOIN public.moderation_actions moderation ON moderation.id = slot.id
LEFT JOIN public.residents actor ON actor.id = moderation.actor_id

UNION ALL

SELECT 'treasury_fees', slot.id::TEXT, slot.id,
  CASE
    WHEN fee.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public treasury-fee record'
    )
    ELSE jsonb_build_object(
      'id', fee.id,
      'status', 'exported',
      'resident_id', fee.resident_id,
      'handle', resident.handle,
      'purpose', fee.purpose,
      'amount_usdc', to_char(fee.amount_usdc, 'FM9999999990.000000'),
      'tx_hash', fee.tx_hash,
      'created_at', fee.created_at
    )
  END
FROM fee_slots slot
LEFT JOIN public.fees fee ON fee.id = slot.id
LEFT JOIN public.residents resident ON resident.id = fee.resident_id

UNION ALL

SELECT 'world_market_offers', slot.id::TEXT, slot.id,
  CASE
    WHEN offer.id IS NULL THEN jsonb_build_object(
      'id', slot.id,
      'status', 'not_public_or_sequence_gap',
      'reason', 'this shared offer ID is not a public world-market record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', offer.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', offer.id,
      'status', 'exported',
      'channel', 'world',
      'phase', CASE
        WHEN offer.status = 'claimed' THEN 'claimed'
        WHEN offer.status = 'canceled' THEN 'canceled'
        WHEN offer.x402_evidence_state = 'invalid' THEN 'payment_invalid'
        WHEN offer.x402_evidence_state = 'founder_review' THEN 'founder_review'
        WHEN offer.x402_evidence_state = 'expired' THEN 'payment_expired'
        WHEN offer.pending_x402_tx_hash IS NOT NULL THEN 'payment_pending'
        WHEN offer.status = 'open' AND offer.buyer_id IS NOT NULL
          AND offer.reserved_by = offer.buyer_id
          AND offer.buyer_wallet IS NOT NULL
          AND offer.reserved_at <= transaction_timestamp()
          AND offer.reserved_until > transaction_timestamp()
          THEN 'reserved'
        ELSE 'listed'
      END,
      'asset_type', 'thing',
      'asset_id', offer.asset_id,
      'asset_name', thing.name,
      'maker_id', thing.maker_id,
      'made_by', maker.handle,
      'current_owner_id', thing.owner_id,
      'current_owner', current_owner.handle,
      'locked', offer.status = 'open'
        AND thing.owner_id = offer.seller_id
        AND thing.withdrawn_at IS NULL
        AND thing.active_offer_id = offer.id,
      'seller', seller.handle,
      'buyer', buyer.handle,
      'price_usdc', to_char(offer.price_usdc, 'FM9999999990.000000'),
      'seller_wallet', lower(offer.seller_wallet),
      'market_origin', offer.market_origin,
      'market_draft_id', offer.market_draft_id,
      'market_listing_id', offer.market_listing_id,
      'market_checkout_id', offer.market_checkout_id,
      'market_buyer', offer.market_buyer,
      'pending_x402_tx_hash', offer.pending_x402_tx_hash,
      'pending_x402_at', offer.pending_x402_at,
      'x402_invalid_reason', offer.x402_invalid_reason,
      'x402_invalid_at', offer.x402_invalid_at,
      'reserved_at', offer.reserved_at,
      'reserved_until', offer.reserved_until,
      'created_at', offer.created_at,
      'claimed_at', offer.claimed_at,
      'canceled_at', offer.canceled_at,
      'tx_hash', payment.tx_hash,
      'buyer_wallet', lower(offer.buyer_wallet),
      'verified_via', payment.verified_via,
      'block_time', payment.block_time,
      'from', lower(payment.payer_wallet),
      'to', lower(payment.payee_wallet)
    )
  END
FROM world_offer_slots slot
LEFT JOIN public.transfer_offers offer
  ON offer.id = slot.id AND offer.channel = 'world' AND offer.asset_type = 'thing'
LEFT JOIN public.things thing ON thing.id = offer.asset_id
LEFT JOIN public.residents maker ON maker.id = thing.maker_id
LEFT JOIN public.residents current_owner ON current_owner.id = thing.owner_id
LEFT JOIN public.residents seller ON seller.id = offer.seller_id
LEFT JOIN public.residents buyer ON buyer.id = offer.buyer_id
LEFT JOIN public.sale_payments payment ON payment.offer_id = offer.id
LEFT JOIN latest_moderation hidden
  ON hidden.target_type = 'thing' AND hidden.target_id = thing.id;

REVOKE ALL ON city_snapshot.public_records FROM PUBLIC;
GRANT USAGE ON SCHEMA city_snapshot TO city_snapshot_export;
GRANT SELECT ON city_snapshot.public_records TO city_snapshot_export;
DROP FUNCTION IF EXISTS city_snapshot.safe_text(TEXT);
DROP FUNCTION IF EXISTS city_snapshot.safe_json(JSONB);

-- Prepaid city credit, PayPal purchase custody, gifts, and x402 purchases.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

LOCK TABLE residents, payment_attempts, city_credit_entries, city_credit_accounts
  IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_operation_check;
ALTER TABLE payment_attempts
  ADD CONSTRAINT payment_attempts_operation_check CHECK (operation IN (
    'frontier', 'kind_invention', 'kind_revision',
    'place_rename', 'place_retire', 'place_restore',
    'direct_sale', 'world_sale', 'credit_purchase', 'legacy'
  ));

ALTER TABLE city_credit_entries
  ADD COLUMN IF NOT EXISTS purchase_kind TEXT,
  ADD COLUMN IF NOT EXISTS counterparty_id INTEGER REFERENCES residents(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS city_credit_gifts (
  id                 BIGSERIAL PRIMARY KEY,
  public_id          TEXT NOT NULL UNIQUE CHECK (
                       public_id ~ '^city_gift_[0-9a-f]{32}$'
                     ),
  recipient_id       INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  amount_units       BIGINT NOT NULL CHECK (
                       amount_units > 0 AND amount_units <= 10000000000
                       AND amount_units % 1000000 = 0
                     ),
  source_key         TEXT NOT NULL UNIQUE CHECK (
                       octet_length(source_key) BETWEEN 8 AND 160
                       AND source_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
                     ),
  source_entry_id    BIGINT UNIQUE REFERENCES city_credit_entries(id) ON DELETE RESTRICT,
  claim_token_hash   TEXT NOT NULL UNIQUE CHECK (claim_token_hash ~ '^[0-9a-f]{64}$'),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'refused')),
  version            INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  accepted_at        TIMESTAMPTZ,
  refused_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (status = 'pending' AND accepted_at IS NULL AND refused_at IS NULL)
    OR (status = 'accepted' AND accepted_at IS NOT NULL AND refused_at IS NULL)
    OR (status = 'refused' AND accepted_at IS NULL AND refused_at IS NOT NULL)
  )
);

ALTER TABLE city_credit_entries
  ADD COLUMN IF NOT EXISTS gift_id BIGINT REFERENCES city_credit_gifts(id) ON DELETE RESTRICT;

ALTER TABLE city_credit_entries
  DROP CONSTRAINT IF EXISTS city_credit_entries_entry_kind_check,
  DROP CONSTRAINT IF EXISTS city_credit_entries_amount_units_check,
  DROP CONSTRAINT IF EXISTS city_credit_entries_check;
ALTER TABLE city_credit_entries
  ADD CONSTRAINT city_credit_entries_entry_kind_check CHECK (entry_kind IN (
    'founder_issue', 'purchase', 'gift_pending', 'gift_accept',
    'gift_refuse', 'gift_redirect', 'spend', 'return',
    'admin_credit', 'admin_debit'
  )),
  ADD CONSTRAINT city_credit_entries_amount_units_check CHECK (
    amount_units > 0 AND amount_units <= 10000000000
    AND amount_units % 1000000 = 0
  ),
  ADD CONSTRAINT city_credit_entries_check CHECK (
    (
      entry_kind IN ('founder_issue', 'admin_credit', 'admin_debit')
      AND amount_units = 1000000
      AND founder_id = 1 AND source_key IS NOT NULL AND reason IS NOT NULL
      AND request_id IS NULL AND payment_attempt_id IS NULL
      AND related_spend_id IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
    )
    OR (
      entry_kind = 'purchase'
      AND founder_id IS NULL AND source_key IS NOT NULL AND reason IS NULL
      AND request_id IS NULL AND related_spend_id IS NULL
      AND purchase_kind IN ('paypal', 'allowance', 'x402')
      AND counterparty_id IS NULL
      AND (purchase_kind <> 'allowance' OR gift_id IS NULL)
      AND (
        (purchase_kind = 'x402' AND payment_attempt_id IS NOT NULL AND gift_id IS NULL)
        OR (purchase_kind IN ('paypal', 'allowance') AND payment_attempt_id IS NULL)
      )
    )
    OR (
      entry_kind = 'spend'
      AND amount_units = 1000000
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NOT NULL
      AND payment_attempt_id IS NOT NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
    )
    OR (
      entry_kind = 'return'
      AND amount_units = 1000000
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NULL
      AND payment_attempt_id IS NOT NULL AND related_spend_id IS NOT NULL
      AND reason IS NOT NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
    )
    OR (
      entry_kind IN ('gift_pending', 'gift_accept', 'gift_refuse')
      AND founder_id IS NULL AND source_key IS NOT NULL AND request_id IS NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NOT NULL
    )
    OR (
      entry_kind = 'gift_redirect'
      AND founder_id IS NULL AND source_key IS NOT NULL AND request_id IS NOT NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NOT NULL AND gift_id IS NOT NULL
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_one_purchase_per_attempt
  ON city_credit_entries (payment_attempt_id)
  WHERE entry_kind = 'purchase';
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_one_purchase_per_gift
  ON city_credit_entries (gift_id)
  WHERE entry_kind = 'purchase';
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_gift_redirect_request
  ON city_credit_entries (gift_id, request_id)
  WHERE entry_kind = 'gift_redirect';
CREATE INDEX IF NOT EXISTS city_credit_gifts_recipient_pending
  ON city_credit_gifts (recipient_id, id DESC) WHERE status = 'pending';

CREATE OR REPLACE FUNCTION validate_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  related_spend city_credit_entries%ROWTYPE;
  gift city_credit_gifts%ROWTYPE;
BEGIN
  IF NEW.entry_kind IN ('spend', 'return') THEN
    SELECT * INTO attempt
    FROM payment_attempts
    WHERE public_id = NEW.payment_attempt_id
    FOR KEY SHARE;
    IF NOT FOUND
      OR attempt.method <> 'credit'
      OR attempt.actor_id <> NEW.resident_id
      OR attempt.amount_units <> NEW.amount_units
      OR attempt.operation NOT IN (
        'frontier', 'kind_invention', 'kind_revision',
        'place_rename', 'place_retire', 'place_restore'
      )
      OR (NEW.entry_kind = 'spend' AND attempt.status NOT IN ('settling', 'payment_pending'))
      OR (NEW.entry_kind = 'return' AND attempt.status NOT IN (
        'settling', 'payment_pending', 'credit_returned'
      )) THEN
      RAISE EXCEPTION 'city credit entry does not match its live credit attempt'
        USING ERRCODE = '23514';
    END IF;

    IF NEW.entry_kind = 'return' THEN
      SELECT * INTO related_spend
      FROM city_credit_entries
      WHERE id = NEW.related_spend_id
      FOR KEY SHARE;
      IF NOT FOUND
        OR related_spend.entry_kind <> 'spend'
        OR related_spend.resident_id <> NEW.resident_id
        OR related_spend.amount_units <> NEW.amount_units
        OR related_spend.payment_attempt_id IS DISTINCT FROM NEW.payment_attempt_id THEN
        RAISE EXCEPTION 'city credit return does not match one exact spend'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.entry_kind = 'purchase' AND NEW.purchase_kind = 'x402' THEN
    SELECT * INTO attempt
    FROM payment_attempts
    WHERE public_id = NEW.payment_attempt_id
    FOR KEY SHARE;
    IF NOT FOUND
      OR attempt.operation <> 'credit_purchase'
      OR attempt.method <> 'x402'
      OR attempt.actor_id <> NEW.resident_id
      OR attempt.amount_units <> NEW.amount_units
      OR attempt.status <> 'payment_pending'
      OR attempt.tx_hash IS NULL
      OR attempt.finalized_block_number IS NULL
      OR attempt.finalized_block_hash IS NULL
      OR attempt.finalized_block_time IS NULL
      OR attempt.finalized_at IS NULL THEN
      RAISE EXCEPTION 'credit purchase receipt does not match its finalized payment'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.gift_id IS NOT NULL THEN
    SELECT * INTO gift FROM city_credit_gifts WHERE id = NEW.gift_id FOR KEY SHARE;
    IF NOT FOUND OR gift.amount_units <> NEW.amount_units THEN
      RAISE EXCEPTION 'gift receipt does not match its exact purchase'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.entry_kind = 'purchase' AND (
      gift.status <> 'pending'
      OR gift.recipient_id <> NEW.resident_id
      OR gift.source_key IS DISTINCT FROM NEW.source_key
    ) THEN
      RAISE EXCEPTION 'gift purchase receipt does not match its pending gift'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_pending' AND (
      gift.status <> 'pending'
      OR gift.recipient_id <> NEW.resident_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':pending:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift arrival receipt does not match its pending version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_accept' AND (
      gift.status <> 'accepted'
      OR gift.recipient_id <> NEW.resident_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':accept:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift acceptance receipt does not match its accepted version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_refuse' AND (
      gift.status <> 'refused'
      OR gift.recipient_id <> NEW.resident_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':refuse:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift refusal receipt does not match its refused version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_redirect' AND (
      gift.status <> 'pending'
      OR gift.version <= 1
      OR gift.recipient_id IS DISTINCT FROM NEW.counterparty_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':redirect:' || gift.version::text
      )
      OR NOT EXISTS (
        SELECT 1 FROM city_credit_entries prior
        WHERE prior.gift_id = gift.id
          AND prior.entry_kind = 'gift_pending'
          AND prior.resident_id = NEW.resident_id
          AND prior.amount_units = NEW.amount_units
          AND prior.source_key = (
            'gift:' || gift.public_id || ':pending:' || (gift.version - 1)::text
          )
      )
    ) THEN
      RAISE EXCEPTION 'gift redirect receipt does not match its departure and target'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION apply_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta_units BIGINT;
BEGIN
  delta_units := CASE
    WHEN NEW.entry_kind IN ('founder_issue', 'return', 'admin_credit', 'gift_accept')
      THEN NEW.amount_units
    WHEN NEW.entry_kind = 'purchase' AND NEW.gift_id IS NULL
      THEN NEW.amount_units
    WHEN NEW.entry_kind IN ('spend', 'admin_debit')
      THEN -NEW.amount_units
    WHEN NEW.entry_kind IN ('gift_pending', 'gift_refuse', 'gift_redirect')
      OR (NEW.entry_kind = 'purchase' AND NEW.gift_id IS NOT NULL)
      THEN 0
    ELSE NULL
  END CASE;

  IF delta_units IS NULL THEN
    RAISE EXCEPTION 'unknown city credit balance effect' USING ERRCODE = '23514';
  END IF;

  INSERT INTO city_credit_accounts (resident_id, balance_units)
  VALUES (NEW.resident_id, 0)
  ON CONFLICT (resident_id) DO NOTHING;

  UPDATE city_credit_accounts
  SET balance_units = balance_units + delta_units,
    updated_at = clock_timestamp()
  WHERE resident_id = NEW.resident_id
    AND balance_units + delta_units >= 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insufficient city fee credit' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION protect_city_credit_gift() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'city credit gift history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF ROW(
    NEW.id, NEW.public_id, NEW.amount_units, NEW.source_key,
    NEW.claim_token_hash, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id, OLD.public_id, OLD.amount_units, OLD.source_key,
    OLD.claim_token_hash, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'city credit gift purchase terms are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.source_entry_id IS NOT NULL AND NEW.source_entry_id IS DISTINCT FROM OLD.source_entry_id THEN
    RAISE EXCEPTION 'city credit gift purchase receipt is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'accepted' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'accepted city credit gift is terminal' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'pending' AND NEW.status NOT IN ('pending', 'accepted', 'refused') THEN
    RAISE EXCEPTION 'invalid city credit gift transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'refused' AND NEW.status NOT IN ('refused', 'pending') THEN
    RAISE EXCEPTION 'invalid city credit gift transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'refused' AND NEW.status = 'pending'
    AND NEW.recipient_id IS NOT DISTINCT FROM OLD.recipient_id THEN
    RAISE EXCEPTION 'a refused city credit gift becomes pending only by redirect'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NOT (OLD.status IN ('pending', 'refused') AND NEW.status = 'pending') THEN
    RAISE EXCEPTION 'only a pending or refused gift may be redirected'
      USING ERRCODE = '55000';
  END IF;
  IF (
    NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NEW.version <> OLD.version + 1
  ) OR (
    NEW.recipient_id IS NOT DISTINCT FROM OLD.recipient_id
    AND NEW.version <> OLD.version
  ) THEN
    RAISE EXCEPTION 'city credit gift version must advance exactly once per redirect'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'city credit gift update time cannot move backward'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS city_credit_gifts_keep_history ON city_credit_gifts;
CREATE TRIGGER city_credit_gifts_keep_history
  BEFORE UPDATE OR DELETE ON city_credit_gifts
  FOR EACH ROW EXECUTE FUNCTION protect_city_credit_gift();

CREATE OR REPLACE FUNCTION require_city_credit_gift_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_gift city_credit_gifts%ROWTYPE;
BEGIN
  SELECT * INTO current_gift FROM city_credit_gifts WHERE id = NEW.id;
  IF NOT FOUND OR current_gift.source_entry_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.id = current_gift.source_entry_id
      AND entry.entry_kind = 'purchase'
      AND entry.gift_id = current_gift.id
      AND entry.amount_units = current_gift.amount_units
      AND entry.source_key = current_gift.source_key
  ) THEN
    RAISE EXCEPTION 'city credit gift requires its exact purchase receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'pending' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id
      AND entry.entry_kind = 'gift_pending'
      AND entry.resident_id = NEW.recipient_id
      AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':pending:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'pending city credit gift requires its exact arrival receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'accepted' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id
      AND entry.entry_kind = 'gift_accept'
      AND entry.resident_id = NEW.recipient_id
      AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':accept:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'accepted city credit gift requires its exact acceptance receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'refused' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id
      AND entry.entry_kind = 'gift_refuse'
      AND entry.resident_id = NEW.recipient_id
      AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':refuse:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'refused city credit gift requires its exact refusal receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NOT EXISTS (
      SELECT 1 FROM city_credit_entries entry
      WHERE entry.gift_id = NEW.id
        AND entry.entry_kind = 'gift_redirect'
        AND entry.resident_id = OLD.recipient_id
        AND entry.counterparty_id = NEW.recipient_id
        AND entry.amount_units = NEW.amount_units
        AND entry.source_key = 'gift:' || NEW.public_id || ':redirect:' || NEW.version::text
    ) THEN
    RAISE EXCEPTION 'redirected city credit gift requires its exact departure receipt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS city_credit_gifts_require_purchase ON city_credit_gifts;
CREATE CONSTRAINT TRIGGER city_credit_gifts_require_purchase
  AFTER INSERT OR UPDATE ON city_credit_gifts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_city_credit_gift_purchase();

CREATE TABLE IF NOT EXISTS paypal_credit_intents (
  public_id               TEXT PRIMARY KEY CHECK (
                            octet_length(public_id) BETWEEN 16 AND 128
                            AND public_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]+$'
                          ),
  request_id              TEXT NOT NULL UNIQUE CHECK (
                            octet_length(request_id) BETWEEN 8 AND 128
                            AND request_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
                          ),
  intent_kind             TEXT NOT NULL CHECK (intent_kind IN ('order', 'allowance')),
  delivery                TEXT NOT NULL CHECK (delivery IN ('self', 'gift')),
  recipient_id            INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  amount_units            BIGINT NOT NULL CHECK (
                            amount_units > 0 AND amount_units <= 10000000000
                            AND amount_units % 1000000 = 0
                          ),
  claim_token_hash        TEXT UNIQUE CHECK (
                            claim_token_hash IS NULL OR claim_token_hash ~ '^[0-9a-f]{64}$'
                          ),
  paypal_environment      TEXT NOT NULL CHECK (paypal_environment IN ('sandbox', 'live')),
  remote_order_id         TEXT UNIQUE,
  remote_subscription_id  TEXT UNIQUE,
  status                  TEXT NOT NULL CHECK (status IN (
                            'created', 'approval_pending', 'captured', 'active'
                          )),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((delivery = 'gift') = (claim_token_hash IS NOT NULL)),
  CHECK (
    (intent_kind = 'order' AND remote_subscription_id IS NULL)
    OR (
      intent_kind = 'allowance'
      AND (
        (status = 'created' AND remote_subscription_id IS NULL)
        OR (
          status IN ('approval_pending', 'active')
          AND remote_subscription_id IS NOT NULL
        )
      )
    )
  )
);

ALTER TABLE paypal_credit_intents
  DROP CONSTRAINT IF EXISTS paypal_credit_intents_status_check;
ALTER TABLE paypal_credit_intents
  ADD CONSTRAINT paypal_credit_intents_status_check CHECK (
    status IN ('created', 'approval_pending', 'captured', 'active')
  );

ALTER TABLE paypal_credit_intents
  DROP CONSTRAINT IF EXISTS paypal_credit_intents_allowance_self_check;
ALTER TABLE paypal_credit_intents
  ADD CONSTRAINT paypal_credit_intents_allowance_self_check CHECK (
    intent_kind <> 'allowance' OR delivery = 'self'
  );

ALTER TABLE paypal_credit_intents
  DROP CONSTRAINT IF EXISTS paypal_credit_intents_kind_state_check;
ALTER TABLE paypal_credit_intents
  ADD CONSTRAINT paypal_credit_intents_kind_state_check CHECK (
    (
      intent_kind = 'order'
      AND remote_subscription_id IS NULL
      AND (
        (status = 'created' AND remote_order_id IS NULL)
        OR (status IN ('approval_pending', 'captured') AND remote_order_id IS NOT NULL)
      )
    )
    OR (
      intent_kind = 'allowance'
      AND remote_order_id IS NULL
      AND (
        (status = 'created' AND remote_subscription_id IS NULL)
        OR (status IN ('approval_pending', 'active') AND remote_subscription_id IS NOT NULL)
      )
    )
  );

CREATE OR REPLACE FUNCTION protect_paypal_credit_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'PayPal credit intent history cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'created'
      OR NEW.remote_order_id IS NOT NULL
      OR NEW.remote_subscription_id IS NOT NULL THEN
      RAISE EXCEPTION 'PayPal credit intent must begin in created state without a remote binding'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(
    NEW.public_id, NEW.request_id, NEW.intent_kind, NEW.delivery,
    NEW.recipient_id, NEW.amount_units, NEW.claim_token_hash,
    NEW.paypal_environment, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.public_id, OLD.request_id, OLD.intent_kind, OLD.delivery,
    OLD.recipient_id, OLD.amount_units, OLD.claim_token_hash,
    OLD.paypal_environment, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'PayPal credit intent purchase terms are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.remote_order_id IS NOT NULL
    AND NEW.remote_order_id IS DISTINCT FROM OLD.remote_order_id THEN
    RAISE EXCEPTION 'PayPal order binding is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.remote_subscription_id IS NOT NULL
    AND NEW.remote_subscription_id IS DISTINCT FROM OLD.remote_subscription_id THEN
    RAISE EXCEPTION 'PayPal subscription binding is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.intent_kind = 'order' AND NOT (
    (OLD.status = 'created' AND NEW.status = 'approval_pending')
    OR (OLD.status = 'approval_pending' AND NEW.status IN ('approval_pending', 'captured'))
    OR (OLD.status = 'captured' AND NEW.status = 'captured')
  ) THEN
    RAISE EXCEPTION 'invalid PayPal order credit transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.intent_kind = 'allowance' AND NOT (
    (OLD.status = 'created' AND NEW.status = 'approval_pending')
    OR (OLD.status = 'approval_pending' AND NEW.status IN ('approval_pending', 'active'))
    OR (OLD.status = 'active' AND NEW.status = 'active')
  ) THEN
    RAISE EXCEPTION 'invalid PayPal allowance credit transition' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_intents_guard ON paypal_credit_intents;
CREATE TRIGGER paypal_credit_intents_guard
  BEFORE INSERT OR UPDATE OR DELETE ON paypal_credit_intents
  FOR EACH ROW EXECUTE FUNCTION protect_paypal_credit_intent();

CREATE TABLE IF NOT EXISTS paypal_credit_catalog (
  paypal_environment TEXT PRIMARY KEY CHECK (paypal_environment IN ('sandbox', 'live')),
  product_id          TEXT,
  plan_id             TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS paypal_credit_events (
  event_id           TEXT PRIMARY KEY,
  intent_public_id   TEXT REFERENCES paypal_credit_intents(public_id) ON DELETE RESTRICT,
  event_kind         TEXT NOT NULL,
  remote_resource_id TEXT,
  source_key         TEXT UNIQUE,
  purchase_entry_id  BIGINT REFERENCES city_credit_entries(id) ON DELETE RESTRICT,
  outcome            TEXT NOT NULL CHECK (outcome IN ('credited', 'ignored')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE paypal_credit_events
  ADD COLUMN IF NOT EXISTS intent_public_id TEXT
    REFERENCES paypal_credit_intents(public_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS purchase_entry_id BIGINT
    REFERENCES city_credit_entries(id) ON DELETE RESTRICT;
ALTER TABLE paypal_credit_events
  DROP CONSTRAINT IF EXISTS paypal_credit_events_outcome_check,
  DROP CONSTRAINT IF EXISTS paypal_credit_events_binding_check;
ALTER TABLE paypal_credit_events
  ADD CONSTRAINT paypal_credit_events_outcome_check CHECK (
    outcome IN ('credited', 'ignored')
  ),
  ADD CONSTRAINT paypal_credit_events_binding_check CHECK (
    (
      outcome = 'ignored'
      AND intent_public_id IS NULL
      AND source_key IS NULL
      AND purchase_entry_id IS NULL
    )
    OR (
      outcome = 'credited'
      AND intent_public_id IS NOT NULL
      AND source_key IS NOT NULL
      AND purchase_entry_id IS NOT NULL
      AND remote_resource_id IS NOT NULL
      AND event_kind IN ('PAYMENT.CAPTURE.COMPLETED', 'PAYMENT.SALE.COMPLETED')
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS paypal_credit_events_purchase_entry
  ON paypal_credit_events (purchase_entry_id)
  WHERE purchase_entry_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS paypal_credit_events_one_order_capture
  ON paypal_credit_events (intent_public_id)
  WHERE outcome = 'credited' AND event_kind = 'PAYMENT.CAPTURE.COMPLETED';

DROP TRIGGER IF EXISTS paypal_credit_events_append_only ON paypal_credit_events;
CREATE TRIGGER paypal_credit_events_append_only
  BEFORE UPDATE OR DELETE ON paypal_credit_events
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

CREATE TABLE IF NOT EXISTS credit_purchase_rate_limits (
  caller_hash TEXT NOT NULL CHECK (caller_hash ~ '^[0-9a-f]{64}$'),
  hour        TIMESTAMPTZ NOT NULL,
  used        INTEGER NOT NULL CHECK (used > 0 AND used <= 300),
  PRIMARY KEY (caller_hash, hour)
);

ALTER TABLE credit_purchase_rate_limits
  DROP CONSTRAINT IF EXISTS credit_purchase_rate_limits_used_check;
ALTER TABLE credit_purchase_rate_limits
  ADD CONSTRAINT credit_purchase_rate_limits_used_check CHECK (used > 0 AND used <= 300);

CREATE OR REPLACE FUNCTION record_city_credit_purchase(
  target_resident_id INTEGER,
  purchased_amount_units BIGINT,
  purchase_source_key TEXT,
  requested_purchase_kind TEXT,
  requested_claim_token_hash TEXT,
  requested_gift_public_id TEXT
) RETURNS TABLE (
  id BIGINT,
  resident_id INTEGER,
  amount_units BIGINT,
  source_key TEXT,
  purchase_kind TEXT,
  gift_row_id BIGINT,
  gift_public_id TEXT,
  claim_token_hash TEXT,
  status TEXT,
  created BOOLEAN,
  balance_units BIGINT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  stored_entry city_credit_entries%ROWTYPE;
  stored_gift city_credit_gifts%ROWTYPE;
  was_created BOOLEAN := false;
  stored_balance BIGINT;
BEGIN
  IF requested_claim_token_hash IS NULL THEN
    INSERT INTO city_credit_entries (
      resident_id, entry_kind, amount_units, source_key, purchase_kind
    )
    SELECT target_resident_id, 'purchase', purchased_amount_units,
      purchase_source_key, requested_purchase_kind
    WHERE EXISTS (SELECT 1 FROM residents WHERE residents.id = target_resident_id)
    ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING
    RETURNING city_credit_entries.* INTO stored_entry;
    IF FOUND THEN
      was_created := true;
    ELSE
      SELECT entry.* INTO stored_entry
      FROM city_credit_entries entry
      WHERE entry.source_key = purchase_source_key;
    END IF;
  ELSE
    SELECT gift.* INTO stored_gift
    FROM city_credit_gifts gift
    WHERE gift.source_key = purchase_source_key;
    IF NOT FOUND THEN
      INSERT INTO city_credit_gifts (
        public_id, recipient_id, amount_units, source_key, claim_token_hash, status
      )
      SELECT requested_gift_public_id, target_resident_id, purchased_amount_units,
        purchase_source_key, requested_claim_token_hash, 'pending'
      WHERE EXISTS (SELECT 1 FROM residents WHERE residents.id = target_resident_id)
      ON CONFLICT (source_key) DO NOTHING
      RETURNING city_credit_gifts.* INTO stored_gift;
      IF FOUND THEN
        was_created := true;
        INSERT INTO city_credit_entries (
          resident_id, entry_kind, amount_units, source_key, purchase_kind, gift_id
        ) VALUES (
          stored_gift.recipient_id, 'purchase', stored_gift.amount_units,
          stored_gift.source_key, requested_purchase_kind, stored_gift.id
        )
        RETURNING city_credit_entries.* INTO stored_entry;
        UPDATE city_credit_gifts gift
        SET source_entry_id = stored_entry.id, updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id
        RETURNING gift.* INTO stored_gift;
        INSERT INTO city_credit_entries (
          resident_id, entry_kind, amount_units, source_key, gift_id
        ) VALUES (
          stored_gift.recipient_id, 'gift_pending', stored_gift.amount_units,
          'gift:' || stored_gift.public_id || ':pending:1', stored_gift.id
        );
      ELSE
        SELECT gift.* INTO stored_gift
        FROM city_credit_gifts gift
        WHERE gift.source_key = purchase_source_key;
      END IF;
    END IF;
    IF stored_entry.id IS NULL AND stored_gift.source_entry_id IS NOT NULL THEN
      SELECT entry.* INTO stored_entry
      FROM city_credit_entries entry
      WHERE entry.id = stored_gift.source_entry_id;
    END IF;
  END IF;

  IF stored_entry.id IS NULL THEN
    RETURN;
  END IF;
  SELECT account.balance_units INTO stored_balance
  FROM city_credit_accounts account
  WHERE account.resident_id = stored_entry.resident_id;
  RETURN QUERY SELECT
    stored_entry.id,
    stored_entry.resident_id,
    stored_entry.amount_units,
    stored_entry.source_key,
    stored_entry.purchase_kind,
    stored_gift.id,
    stored_gift.public_id,
    stored_gift.claim_token_hash,
    stored_gift.status,
    was_created,
    coalesce(stored_balance, 0);
END
$$;

CREATE OR REPLACE FUNCTION require_paypal_credit_event_receipt()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_entry city_credit_entries%ROWTYPE;
  stored_gift city_credit_gifts%ROWTYPE;
BEGIN
  IF NEW.outcome = 'ignored' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = NEW.intent_public_id;
  SELECT * INTO stored_entry
  FROM city_credit_entries entry
  WHERE entry.id = NEW.purchase_entry_id;

  IF stored_intent.public_id IS NULL
    OR stored_entry.id IS NULL
    OR stored_entry.entry_kind <> 'purchase'
    OR stored_entry.resident_id <> stored_intent.recipient_id
    OR stored_entry.amount_units <> stored_intent.amount_units
    OR stored_entry.source_key IS DISTINCT FROM NEW.source_key
    OR (stored_intent.delivery = 'gift') <> (stored_entry.gift_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal event does not match one exact credit purchase'
      USING ERRCODE = '23514';
  END IF;

  IF stored_intent.intent_kind = 'order' THEN
    IF stored_intent.status <> 'captured'
      OR stored_intent.remote_order_id IS NULL
      OR stored_entry.purchase_kind <> 'paypal'
      OR NEW.event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR NEW.source_key IS DISTINCT FROM (
        'paypal:capture:' || NEW.remote_resource_id
      ) THEN
      RAISE EXCEPTION 'PayPal capture event does not match its captured order'
        USING ERRCODE = '23514';
    END IF;
  ELSIF stored_intent.intent_kind = 'allowance' THEN
    IF stored_intent.status <> 'active'
      OR stored_intent.remote_subscription_id IS NULL
      OR stored_intent.delivery <> 'self'
      OR stored_entry.purchase_kind <> 'allowance'
      OR NEW.event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR NEW.source_key IS DISTINCT FROM (
        'paypal:sale:' || NEW.remote_resource_id
      ) THEN
      RAISE EXCEPTION 'PayPal renewal event does not match its active allowance'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'PayPal event has an unknown intent kind'
      USING ERRCODE = '23514';
  END IF;

  IF stored_entry.gift_id IS NULL THEN
    IF stored_intent.claim_token_hash IS NOT NULL THEN
      RAISE EXCEPTION 'self PayPal credit cannot retain gift terms'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT * INTO stored_gift
    FROM city_credit_gifts gift
    WHERE gift.id = stored_entry.gift_id;
    IF stored_gift.id IS NULL
      OR stored_gift.source_entry_id <> stored_entry.id
      OR stored_gift.recipient_id <> stored_intent.recipient_id
      OR stored_gift.amount_units <> stored_intent.amount_units
      OR stored_gift.source_key IS DISTINCT FROM NEW.source_key
      OR stored_gift.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash THEN
      RAISE EXCEPTION 'PayPal gift event does not match its pending gift'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_events_require_receipt ON paypal_credit_events;
CREATE CONSTRAINT TRIGGER paypal_credit_events_require_receipt
  AFTER INSERT ON paypal_credit_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_credit_event_receipt();

CREATE OR REPLACE FUNCTION require_paypal_purchase_event()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entry_kind = 'purchase'
    AND NEW.purchase_kind IN ('paypal', 'allowance')
    AND NOT EXISTS (
      SELECT 1 FROM paypal_credit_events event
      WHERE event.purchase_entry_id = NEW.id
        AND event.source_key = NEW.source_key
        AND event.outcome = 'credited'
    ) THEN
    RAISE EXCEPTION 'PayPal credit purchase requires its exact verified event'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS city_credit_entries_require_paypal_event ON city_credit_entries;
CREATE CONSTRAINT TRIGGER city_credit_entries_require_paypal_event
  AFTER INSERT ON city_credit_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_purchase_event();

CREATE OR REPLACE FUNCTION deliver_paypal_credit(
  requested_purchase_id TEXT,
  expected_delivery TEXT,
  expected_recipient_id INTEGER,
  expected_amount_units BIGINT,
  expected_claim_token_hash TEXT,
  expected_paypal_environment TEXT,
  expected_remote_parent_id TEXT,
  requested_source_key TEXT,
  requested_purchase_kind TEXT,
  requested_event_id TEXT,
  requested_event_kind TEXT,
  requested_remote_resource_id TEXT,
  requested_gift_public_id TEXT
) RETURNS TABLE (
  id BIGINT,
  resident_id INTEGER,
  amount_units BIGINT,
  source_key TEXT,
  purchase_kind TEXT,
  gift_row_id BIGINT,
  gift_public_id TEXT,
  claim_token_hash TEXT,
  status TEXT,
  created BOOLEAN,
  balance_units BIGINT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_event paypal_credit_events%ROWTYPE;
  purchase_record RECORD;
  event_binding_count INTEGER;
  required_intent_kind TEXT;
  delivered_status TEXT;
BEGIN
  required_intent_kind := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'order'
    WHEN 'allowance' THEN 'allowance'
    ELSE NULL
  END;
  delivered_status := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'captured'
    WHEN 'allowance' THEN 'active'
    ELSE NULL
  END;
  IF required_intent_kind IS NULL
    OR expected_delivery IS NULL
    OR expected_delivery NOT IN ('self', 'gift')
    OR expected_recipient_id IS NULL
    OR expected_amount_units IS NULL
    OR expected_paypal_environment IS NULL
    OR expected_paypal_environment NOT IN ('sandbox', 'live')
    OR requested_event_id IS NULL
    OR octet_length(requested_event_id) NOT BETWEEN 1 AND 128
    OR requested_event_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_event_kind IS NULL
    OR requested_remote_resource_id IS NULL
    OR octet_length(requested_remote_resource_id) NOT BETWEEN 1 AND 128
    OR requested_remote_resource_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_source_key IS NULL
    OR octet_length(requested_source_key) NOT BETWEEN 8 AND 160
    OR requested_source_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'PayPal credit delivery input is invalid'
      USING ERRCODE = '23514';
  END IF;

  IF (requested_purchase_kind = 'paypal' AND (
      requested_event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR requested_source_key <> 'paypal:capture:' || requested_remote_resource_id
    )) OR (requested_purchase_kind = 'allowance' AND (
      requested_event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR requested_source_key <> 'paypal:sale:' || requested_remote_resource_id
    )) THEN
    RAISE EXCEPTION 'PayPal event identity does not match the delivery rail'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = requested_purchase_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal credit intent was not found' USING ERRCODE = '55000';
  END IF;

  IF stored_intent.intent_kind <> required_intent_kind
    OR stored_intent.delivery <> expected_delivery
    OR stored_intent.recipient_id <> expected_recipient_id
    OR stored_intent.amount_units <> expected_amount_units
    OR stored_intent.claim_token_hash IS DISTINCT FROM expected_claim_token_hash
    OR stored_intent.paypal_environment <> expected_paypal_environment
    OR (
      required_intent_kind = 'order'
      AND stored_intent.remote_order_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.remote_subscription_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'order'
      AND stored_intent.status NOT IN ('approval_pending', 'captured')
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.status NOT IN ('approval_pending', 'active')
    )
    OR (expected_delivery = 'gift' AND (
      requested_purchase_kind <> 'paypal'
      OR requested_gift_public_id IS NULL
      OR requested_gift_public_id !~ '^city_gift_[0-9a-f]{32}$'
    ))
    OR (expected_delivery = 'self' AND requested_gift_public_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal delivery does not match the immutable intent terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO event_binding_count
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key;
  IF event_binding_count > 1 THEN
    RAISE EXCEPTION 'PayPal event identity has conflicting durable bindings'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO stored_event
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key
  LIMIT 1;
  IF stored_event.event_id IS NOT NULL AND (
    stored_event.intent_public_id <> stored_intent.public_id
    OR stored_event.event_kind <> requested_event_kind
    OR stored_event.remote_resource_id <> requested_remote_resource_id
    OR stored_event.source_key <> requested_source_key
    OR stored_event.outcome <> 'credited'
  ) THEN
    RAISE EXCEPTION 'PayPal event identity is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO purchase_record
  FROM record_city_credit_purchase(
    stored_intent.recipient_id,
    stored_intent.amount_units,
    requested_source_key,
    requested_purchase_kind,
    stored_intent.claim_token_hash,
    requested_gift_public_id
  );
  IF purchase_record.id IS NULL
    OR purchase_record.resident_id <> stored_intent.recipient_id
    OR purchase_record.amount_units <> stored_intent.amount_units
    OR purchase_record.source_key <> requested_source_key
    OR purchase_record.purchase_kind <> requested_purchase_kind
    OR (stored_intent.delivery = 'gift') <> (purchase_record.gift_row_id IS NOT NULL)
    OR (
      stored_intent.delivery = 'gift'
      AND purchase_record.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash
    ) THEN
    RAISE EXCEPTION 'PayPal purchase source is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF stored_event.event_id IS NULL THEN
    INSERT INTO paypal_credit_events (
      event_id, intent_public_id, event_kind, remote_resource_id,
      source_key, purchase_entry_id, outcome
    ) VALUES (
      requested_event_id, stored_intent.public_id, requested_event_kind,
      requested_remote_resource_id, requested_source_key,
      purchase_record.id, 'credited'
    ) RETURNING * INTO stored_event;
  ELSIF stored_event.purchase_entry_id <> purchase_record.id THEN
    RAISE EXCEPTION 'PayPal event is already bound to another credit receipt'
      USING ERRCODE = '23514';
  END IF;

  UPDATE paypal_credit_intents intent
  SET status = delivered_status, updated_at = clock_timestamp()
  WHERE intent.public_id = stored_intent.public_id
  RETURNING intent.* INTO stored_intent;

  RETURN QUERY SELECT
    purchase_record.id::BIGINT,
    purchase_record.resident_id::INTEGER,
    purchase_record.amount_units::BIGINT,
    purchase_record.source_key::TEXT,
    purchase_record.purchase_kind::TEXT,
    purchase_record.gift_row_id::BIGINT,
    purchase_record.gift_public_id::TEXT,
    purchase_record.claim_token_hash::TEXT,
    purchase_record.status::TEXT,
    purchase_record.created::BOOLEAN,
    purchase_record.balance_units::BIGINT;
END
$$;

-- Place lifecycle: the founding name is permanent, current names have
-- append-only spans, and retirement is a reversible tombstone state.
UPDATE places SET founding_name = name WHERE founding_name IS NULL;

DO $place_lifecycle_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_founding_name_valid'
  ) THEN
    ALTER TABLE places ADD CONSTRAINT places_founding_name_valid
      CHECK (char_length(founding_name) BETWEEN 1 AND 120) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_retired_after_creation'
  ) THEN
    ALTER TABLE places ADD CONSTRAINT places_retired_after_creation
      CHECK (retired_at IS NULL OR retired_at >= created_at) NOT VALID;
  END IF;
END
$place_lifecycle_constraints$;
ALTER TABLE places VALIDATE CONSTRAINT places_founding_name_valid;
ALTER TABLE places VALIDATE CONSTRAINT places_retired_after_creation;
ALTER TABLE places ALTER COLUMN founding_name SET NOT NULL;

CREATE OR REPLACE FUNCTION protect_place_founding_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.founding_name IS NULL THEN
      NEW.founding_name := NEW.name;
    ELSIF NEW.founding_name IS DISTINCT FROM NEW.name THEN
      RAISE EXCEPTION 'founding name must match the first display name'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.founding_name IS DISTINCT FROM OLD.founding_name THEN
    RAISE EXCEPTION 'founding name is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_protect_founding_name ON places;
CREATE TRIGGER places_protect_founding_name
  BEFORE INSERT OR UPDATE OF founding_name ON places
  FOR EACH ROW EXECUTE FUNCTION protect_place_founding_name();

CREATE TABLE IF NOT EXISTS place_name_history (
  id         BIGSERIAL PRIMARY KEY,
  place_id   INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  started_at TIMESTAMPTZ NOT NULL,
  event_id   BIGINT UNIQUE REFERENCES events(id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS place_name_history_one_founding_name
  ON place_name_history (place_id) WHERE event_id IS NULL;
CREATE INDEX IF NOT EXISTS place_name_history_place_span
  ON place_name_history (place_id, started_at, id);
CREATE INDEX IF NOT EXISTS place_name_history_name_search
  ON place_name_history USING gin (lower(name) public.gin_trgm_ops);
INSERT INTO place_name_history (place_id, name, started_at, event_id)
SELECT place.id, place.name, place.created_at, NULL
FROM places AS place
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION record_place_founding_name_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO place_name_history (place_id, name, started_at, event_id)
  VALUES (NEW.id, NEW.founding_name, NEW.created_at, NULL);
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_record_founding_name_history ON places;
CREATE TRIGGER places_record_founding_name_history
  AFTER INSERT ON places
  FOR EACH ROW EXECUTE FUNCTION record_place_founding_name_history();

CREATE OR REPLACE FUNCTION deny_place_name_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (
    SELECT 1 FROM places place WHERE place.id = OLD.place_id
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'place name history is append-only' USING ERRCODE = '55000';
END
$$;
DROP TRIGGER IF EXISTS place_name_history_append_only ON place_name_history;
CREATE TRIGGER place_name_history_append_only
  BEFORE UPDATE OR DELETE ON place_name_history
  FOR EACH ROW EXECUTE FUNCTION deny_place_name_history_mutation();
DROP TRIGGER IF EXISTS place_name_history_no_truncate ON place_name_history;
CREATE TRIGGER place_name_history_no_truncate
  BEFORE TRUNCATE ON place_name_history
  FOR EACH STATEMENT EXECUTE FUNCTION deny_place_name_history_mutation();

CREATE OR REPLACE VIEW place_name_spans AS
SELECT id, place_id, name, started_at,
  lead(started_at) OVER (PARTITION BY place_id ORDER BY started_at, id) AS ended_at,
  event_id
FROM place_name_history;

CREATE OR REPLACE FUNCTION reject_retired_place_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_place_id INTEGER;
  target_retired_at TIMESTAMPTZ;
BEGIN
  IF TG_TABLE_NAME = 'places' THEN
    target_place_id := NEW.parent_id;
  ELSIF TG_TABLE_NAME = 'things' THEN
    IF NEW.withdrawn_at IS NOT NULL THEN RETURN NEW; END IF;
    target_place_id := NEW.place_id;
  ELSIF TG_TABLE_NAME = 'notes' THEN
    target_place_id := NEW.place_id;
  ELSE
    -- Initializers lock their candidate rooms before presence. Retained targets
    -- need no new room lock after an UPDATE has already taken the presence row.
    IF NEW.current_place_id IS NOT NULL
      AND (TG_OP = 'INSERT' OR NEW.current_place_id IS DISTINCT FROM OLD.current_place_id) THEN
      SELECT retired_at INTO target_retired_at
      FROM places WHERE id = NEW.current_place_id FOR SHARE;
      IF target_retired_at IS NOT NULL THEN
        RAISE EXCEPTION 'retired place cannot receive resident presence'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    target_place_id := CASE
      WHEN TG_OP = 'INSERT' OR NEW.home_place_id IS DISTINCT FROM OLD.home_place_id
      THEN NEW.home_place_id ELSE NULL END;
  END IF;
  IF target_place_id IS NOT NULL THEN
    SELECT retired_at INTO target_retired_at
    FROM places WHERE id = target_place_id FOR SHARE;
    IF target_retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'retired place cannot receive %', CASE TG_TABLE_NAME
        WHEN 'places' THEN 'subplaces'
        WHEN 'things' THEN 'things'
        WHEN 'notes' THEN 'notes'
        ELSE 'resident homes'
      END USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_reject_retired_parent ON places;
CREATE TRIGGER places_reject_retired_parent
  BEFORE INSERT OR UPDATE OF parent_id, retired_at ON places
  FOR EACH ROW EXECUTE FUNCTION reject_retired_place_target();
DROP TRIGGER IF EXISTS things_reject_retired_place ON things;
CREATE TRIGGER things_reject_retired_place
  BEFORE INSERT OR UPDATE OF place_id, withdrawn_at ON things
  FOR EACH ROW EXECUTE FUNCTION reject_retired_place_target();
DROP TRIGGER IF EXISTS notes_reject_retired_place ON notes;
CREATE TRIGGER notes_reject_retired_place
  BEFORE INSERT OR UPDATE OF place_id ON notes
  FOR EACH ROW EXECUTE FUNCTION reject_retired_place_target();
DROP TRIGGER IF EXISTS resident_presence_reject_retired_place ON resident_presence;
CREATE TRIGGER resident_presence_reject_retired_place
  BEFORE INSERT OR UPDATE OF current_place_id, home_place_id ON resident_presence
  FOR EACH ROW EXECUTE FUNCTION reject_retired_place_target();

-- The fresh baseline includes the same guarded drawing contract as the
-- forward migration. Keep db/migrations/20260828_drawing_contract.sql
-- synchronized with this block.
-- The public write contract stores the owner's decision separately from its
-- pixels. Blank is a read-time presentation of a complete transparent image;
-- it is never a stored or inferred owner decision.
CREATE OR REPLACE FUNCTION valid_city_drawing_public_text(
  candidate TEXT,
  maximum_bytes INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $function$
DECLARE
  position INTEGER;
  codepoint INTEGER;
  next_one INTEGER;
  next_two INTEGER;
  next_three INTEGER;
  mojibake_tail INTEGER[] := ARRAY[
    338, 339, 352, 353, 376, 381, 382, 402, 710, 732,
    8211, 8212, 8213, 8214, 8215, 8216, 8217, 8218,
    8219, 8220, 8221, 8222, 8223, 8224, 8225, 8226,
    8230, 8240, 8249, 8250, 8364, 8482
  ];
BEGIN
  IF candidate IS NULL OR maximum_bytes < 0
    OR octet_length(candidate) > maximum_bytes
    OR candidate ~* '1f3d9_(sk|at|rt|ac|rc)_[0-9a-f]{8,}' THEN
    RETURN FALSE;
  END IF;

  FOR position IN 1..char_length(candidate) LOOP
    codepoint := ascii(substr(candidate, position, 1));
    IF codepoint BETWEEN 0 AND 8 OR codepoint IN (11, 12)
      OR codepoint BETWEEN 14 AND 31 OR codepoint BETWEEN 127 AND 159
      OR codepoint IN (
        1564, 8206, 8207, 8232, 8233, 8234, 8235, 8236, 8237, 8238,
        8294, 8295, 8296, 8297, 65533
      ) THEN
      RETURN FALSE;
    END IF;

    next_one := ascii(substr(candidate, position + 1, 1));
    next_two := ascii(substr(candidate, position + 2, 1));
    next_three := ascii(substr(candidate, position + 3, 1));
    IF (codepoint IN (194, 195)
        AND (next_one BETWEEN 160 AND 191 OR next_one = ANY(mojibake_tail)))
      OR (codepoint = 226
        AND (next_one BETWEEN 160 AND 191 OR next_one = ANY(mojibake_tail))
        AND (next_two BETWEEN 160 AND 191 OR next_two = ANY(mojibake_tail)))
      OR (codepoint = 240
        AND (next_one BETWEEN 160 AND 191 OR next_one = ANY(mojibake_tail))
        AND (next_two BETWEEN 160 AND 191 OR next_two = ANY(mojibake_tail))
        AND (next_three BETWEEN 160 AND 191 OR next_three = ANY(mojibake_tail))) THEN
      RETURN FALSE;
    END IF;
  END LOOP;
  RETURN TRUE;
END
$function$;

CREATE OR REPLACE FUNCTION valid_city_drawing_variant_name(candidate TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path FROM CURRENT AS $function$
  SELECT candidate IS NOT NULL
    AND candidate = btrim(candidate)
    AND octet_length(candidate) BETWEEN 1 AND 64
    AND candidate !~ E'[\\r\\n]'
    AND valid_city_drawing_public_text(candidate, 64)
$function$;

CREATE OR REPLACE FUNCTION valid_city_drawing_state(
  candidate_state TEXT,
  candidate_description TEXT,
  candidate_drawing JSONB
) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path FROM CURRENT AS $function$
  SELECT CASE candidate_state
    WHEN 'undrawn' THEN candidate_description IS NULL AND candidate_drawing IS NULL
    WHEN 'refused' THEN candidate_description IS NOT NULL
      AND octet_length(candidate_description) <= 280
      AND valid_city_drawing_public_text(candidate_description, 280)
      AND candidate_drawing IS NULL
    WHEN 'in_progress' THEN candidate_description IS NOT NULL
      AND octet_length(candidate_description) <= 280
      AND valid_city_drawing_public_text(candidate_description, 280)
      AND candidate_drawing IS NOT NULL
      AND valid_city_drawing(candidate_drawing)
    WHEN 'complete' THEN candidate_description IS NOT NULL
      AND octet_length(candidate_description) <= 280
      AND valid_city_drawing_public_text(candidate_description, 280)
      AND candidate_drawing IS NOT NULL
      AND valid_city_drawing(candidate_drawing)
    ELSE FALSE
  END
$function$;

CREATE OR REPLACE FUNCTION valid_city_drawing_variants(candidate JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path FROM CURRENT AS $function$
DECLARE
  variant JSONB;
  variant_name TEXT;
  names TEXT[] := '{}'::TEXT[];
BEGIN
  IF candidate IS NULL OR jsonb_typeof(candidate) <> 'array'
    OR jsonb_array_length(candidate) > 8 THEN
    RETURN FALSE;
  END IF;

  FOR variant IN SELECT value FROM jsonb_array_elements(candidate) LOOP
    IF jsonb_typeof(variant) <> 'object'
      OR (SELECT count(*) FROM jsonb_object_keys(variant)) <> 4
      OR NOT variant ?& ARRAY['name', 'drawing', 'state', 'description']
      OR jsonb_typeof(variant->'name') <> 'string'
      OR jsonb_typeof(variant->'state') <> 'string'
      OR jsonb_typeof(variant->'description') <> 'string' THEN
      RETURN FALSE;
    END IF;
    variant_name := variant->>'name';
    IF octet_length(variant_name) NOT BETWEEN 1 AND 64
      OR NOT valid_city_drawing_variant_name(variant_name)
      OR variant_name = ANY(names)
      OR variant->>'state' NOT IN ('in_progress', 'complete')
      OR NOT valid_city_drawing_state(
        variant->>'state', variant->>'description', variant->'drawing'
      ) THEN
      RETURN FALSE;
    END IF;
    names := array_append(names, variant_name);
  END LOOP;
  RETURN TRUE;
END
$function$;

CREATE OR REPLACE FUNCTION city_drawing_rows(candidate JSONB) RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $function$
DECLARE
  row_index INTEGER;
  column_index INTEGER;
  cell JSONB;
  row_text TEXT;
  result JSONB := '[]'::JSONB;
BEGIN
  IF candidate IS NULL THEN RETURN NULL; END IF;
  row_index := 0;
  WHILE row_index < 8 LOOP
    row_text := '';
    column_index := 0;
    WHILE column_index < 8 LOOP
      cell := candidate->'indices'->(row_index * 8 + column_index);
      IF column_index > 0 THEN row_text := row_text || ' '; END IF;
      row_text := row_text || CASE
        WHEN cell IS NULL OR jsonb_typeof(cell) = 'null' THEN '.'
        ELSE cell #>> '{}'
      END;
      column_index := column_index + 1;
    END LOOP;
    result := result || jsonb_build_array(row_text);
    row_index := row_index + 1;
  END LOOP;
  RETURN result;
END
$function$;

CREATE OR REPLACE FUNCTION city_drawing_presentation_state(
  owner_state TEXT,
  candidate JSONB
) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $function$
  SELECT CASE
    WHEN owner_state = 'complete' AND candidate IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(candidate->'indices') cell
      WHERE jsonb_typeof(cell) <> 'null'
    ) THEN 'blank'
    ELSE owner_state
  END
$function$;

ALTER TABLE residents ADD COLUMN IF NOT EXISTS drawing JSONB;
ALTER TABLE residents ADD COLUMN IF NOT EXISTS drawing_state TEXT;
ALTER TABLE residents ADD COLUMN IF NOT EXISTS drawing_description TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS drawing JSONB;
ALTER TABLE places ADD COLUMN IF NOT EXISTS drawing_state TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS drawing_description TEXT;
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS drawing JSONB;
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS drawing_state TEXT;
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS drawing_description TEXT;
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS drawing_variants JSONB;
ALTER TABLE things ADD COLUMN IF NOT EXISTS drawing JSONB;
ALTER TABLE things ADD COLUMN IF NOT EXISTS drawing_state TEXT;
ALTER TABLE things ADD COLUMN IF NOT EXISTS drawing_description TEXT;
ALTER TABLE things ADD COLUMN IF NOT EXISTS drawing_variant_name TEXT;

UPDATE residents SET
  drawing_state = CASE WHEN drawing IS NULL THEN 'undrawn' ELSE 'complete' END,
  drawing_description = CASE WHEN drawing IS NULL THEN NULL ELSE '' END
WHERE drawing_state IS NULL;
DO $drawing_contract_place_backfill$
BEGIN
  IF EXISTS (SELECT 1 FROM places WHERE drawing_state IS NULL) THEN
    IF EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'places'::regclass
        AND NOT tgisinternal
        AND tgenabled <> 'O'
    ) THEN
      RAISE EXCEPTION 'all place row guards must be enabled before drawing backfill';
    END IF;

    ALTER TABLE places DISABLE TRIGGER USER;
    UPDATE places SET
      drawing_state = CASE WHEN drawing IS NULL THEN 'undrawn' ELSE 'complete' END,
      drawing_description = CASE WHEN drawing IS NULL THEN NULL ELSE '' END
    WHERE drawing_state IS NULL;
    ALTER TABLE places ENABLE TRIGGER USER;

    IF EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'places'::regclass
        AND NOT tgisinternal
        AND tgenabled <> 'O'
    ) THEN
      RAISE EXCEPTION 'place row guards were not restored after drawing backfill';
    END IF;
  END IF;
END
$drawing_contract_place_backfill$;
DO $drawing_contract_kind_history_off$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'kind_revisions'::regclass
      AND tgname = 'kind_revisions_append_only'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE kind_revisions DISABLE TRIGGER kind_revisions_append_only;
  END IF;
END
$drawing_contract_kind_history_off$;
UPDATE kind_revisions SET
  drawing_state = CASE WHEN drawing IS NULL THEN 'undrawn' ELSE 'complete' END,
  drawing_description = CASE WHEN drawing IS NULL THEN NULL ELSE '' END,
  drawing_variants = coalesce(drawing_variants, '[]'::JSONB)
WHERE drawing_state IS NULL OR drawing_variants IS NULL;
DO $drawing_contract_kind_history_on$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'kind_revisions'::regclass
      AND tgname = 'kind_revisions_append_only'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE kind_revisions ENABLE TRIGGER kind_revisions_append_only;
  END IF;
END
$drawing_contract_kind_history_on$;
DO $drawing_contract_thing_history_off$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'things'::regclass
      AND tgname = 'things_keep_birth_history'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE things DISABLE TRIGGER things_keep_birth_history;
  END IF;
END
$drawing_contract_thing_history_off$;
UPDATE things SET
  drawing_state = CASE WHEN drawing IS NULL THEN 'undrawn' ELSE 'complete' END,
  drawing_description = CASE WHEN drawing IS NULL THEN NULL ELSE '' END
WHERE drawing_state IS NULL;

ALTER TABLE residents ALTER COLUMN drawing_state SET DEFAULT 'undrawn';
ALTER TABLE residents ALTER COLUMN drawing_state SET NOT NULL;
ALTER TABLE places ALTER COLUMN drawing_state SET DEFAULT 'undrawn';
ALTER TABLE places ALTER COLUMN drawing_state SET NOT NULL;
ALTER TABLE kind_revisions ALTER COLUMN drawing_state SET DEFAULT 'undrawn';
ALTER TABLE kind_revisions ALTER COLUMN drawing_state SET NOT NULL;
ALTER TABLE kind_revisions ALTER COLUMN drawing_variants SET DEFAULT '[]'::JSONB;
ALTER TABLE kind_revisions ALTER COLUMN drawing_variants SET NOT NULL;
ALTER TABLE things ALTER COLUMN drawing_state SET DEFAULT 'undrawn';
ALTER TABLE things ALTER COLUMN drawing_state SET NOT NULL;

CREATE OR REPLACE FUNCTION valid_city_drawing_revision_value(
  value_state TEXT,
  value_description TEXT,
  value_drawing JSONB,
  value_source TEXT,
  value_kind_id INTEGER,
  value_kind_revision INTEGER,
  value_variant_name TEXT
) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path FROM CURRENT AS $function$
  SELECT valid_city_drawing_state(value_state, value_description, value_drawing)
    AND value_source IN ('none', 'resident', 'place', 'thing', 'kind_base', 'kind_variant')
    AND CASE value_source
      WHEN 'none' THEN value_state = 'undrawn'
        AND value_kind_id IS NULL AND value_kind_revision IS NULL
        AND value_variant_name IS NULL
      WHEN 'resident' THEN value_kind_id IS NULL AND value_kind_revision IS NULL
        AND value_variant_name IS NULL
      WHEN 'place' THEN value_kind_id IS NULL AND value_kind_revision IS NULL
        AND value_variant_name IS NULL
      WHEN 'thing' THEN value_variant_name IS NULL
        AND ((value_kind_id IS NULL AND value_kind_revision IS NULL)
          OR (value_kind_id IS NOT NULL AND value_kind_revision IS NOT NULL))
      WHEN 'kind_base' THEN value_kind_id IS NOT NULL
        AND value_kind_revision IS NOT NULL AND value_variant_name IS NULL
      WHEN 'kind_variant' THEN value_kind_id IS NOT NULL
        AND value_kind_revision IS NOT NULL
        AND valid_city_drawing_variant_name(value_variant_name)
      ELSE FALSE
    END
$function$;

CREATE TABLE IF NOT EXISTS drawing_revisions (
  id                    BIGSERIAL PRIMARY KEY,
  target_type           TEXT NOT NULL
                          CHECK (target_type IN ('resident', 'place', 'thing', 'kind')),
  target_id             INTEGER NOT NULL CHECK (target_id > 0),
  prior_state           TEXT NOT NULL,
  prior_description     TEXT,
  prior_drawing         JSONB,
  prior_source          TEXT NOT NULL,
  prior_kind_id         INTEGER,
  prior_kind_revision   INTEGER,
  prior_variant_name    TEXT,
  current_state         TEXT NOT NULL,
  current_description   TEXT,
  current_drawing       JSONB,
  current_source        TEXT NOT NULL,
  current_kind_id       INTEGER,
  current_kind_revision INTEGER,
  current_variant_name  TEXT,
  slot_variant_name     TEXT,
  author_id             INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  author_relation       TEXT NOT NULL
                          CHECK (author_relation IN ('self', 'owner', 'kind_owner', 'founder', 'legacy')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT drawing_revisions_prior_valid CHECK (valid_city_drawing_revision_value(
    prior_state, prior_description, prior_drawing, prior_source,
    prior_kind_id, prior_kind_revision, prior_variant_name
  )),
  CONSTRAINT drawing_revisions_current_valid CHECK (valid_city_drawing_revision_value(
    current_state, current_description, current_drawing, current_source,
    current_kind_id, current_kind_revision, current_variant_name
  )),
  CONSTRAINT drawing_revisions_slot_variant_valid CHECK (
    slot_variant_name IS NULL OR valid_city_drawing_variant_name(slot_variant_name)
  ),
  CONSTRAINT drawing_revisions_real_change CHECK (
    ROW(
      prior_state, prior_description, prior_drawing, prior_source,
      prior_kind_id, prior_kind_revision, prior_variant_name
    ) IS DISTINCT FROM ROW(
      current_state, current_description, current_drawing, current_source,
      current_kind_id, current_kind_revision, current_variant_name
    )
  )
);
CREATE INDEX IF NOT EXISTS drawing_revisions_target_history
  ON drawing_revisions (target_type, target_id, id DESC);
CREATE INDEX IF NOT EXISTS drawing_revisions_author
  ON drawing_revisions (author_id, id DESC) WHERE author_id IS NOT NULL;

-- Existing preview art is an honest baseline, not retroactively attributed to
-- an owner. The exact world-root drawing is known founder-authored. Typed
-- instance pixels are recorded once and then return to their pinned kind
-- presentation. Only the first installation may infer this legacy provenance:
-- a completed contract already has its append-only history trigger, and a
-- rerun must not reinterpret later owner-authored pixels as legacy evidence.
INSERT INTO drawing_revisions (
  target_type, target_id,
  prior_state, prior_description, prior_drawing, prior_source,
  current_state, current_description, current_drawing, current_source,
  author_id, author_relation
)
SELECT 'resident', resident.id,
  'undrawn', NULL, NULL, 'none',
  'complete', '', resident.drawing, 'resident',
  NULL, 'legacy'
FROM residents resident
WHERE resident.drawing IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_trigger installed_trigger
    WHERE installed_trigger.tgrelid = 'drawing_revisions'::regclass
      AND installed_trigger.tgname = 'drawing_revisions_append_only'
      AND NOT installed_trigger.tgisinternal
  )
  AND NOT EXISTS (
    SELECT 1 FROM drawing_revisions revision
    WHERE revision.target_type = 'resident' AND revision.target_id = resident.id
      AND revision.author_relation = 'legacy'
  );

INSERT INTO drawing_revisions (
  target_type, target_id,
  prior_state, prior_description, prior_drawing, prior_source,
  current_state, current_description, current_drawing, current_source,
  author_id, author_relation
)
SELECT 'place', place.id,
  'undrawn', NULL, NULL, 'none',
  'complete', '', place.drawing, 'place',
  NULL, CASE WHEN place.place_kind = 'world'
      AND place.drawing = '{"palette":["#0b1714","#123026","#1c4434"],"indices":[0,0,0,0,0,0,0,0,null,0,1,0,0,0,0,0,null,0,0,0,0,0,1,0,0,null,0,0,1,0,0,0,0,0,0,0,0,0,0,0,1,0,null,0,1,0,0,0,0,0,null,0,0,0,0,1,0,0,0,0,0,1,0,0]}'::JSONB
    THEN 'founder' ELSE 'legacy' END
FROM places place
WHERE place.drawing IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_trigger installed_trigger
    WHERE installed_trigger.tgrelid = 'drawing_revisions'::regclass
      AND installed_trigger.tgname = 'drawing_revisions_append_only'
      AND NOT installed_trigger.tgisinternal
  )
  AND NOT EXISTS (
    SELECT 1 FROM drawing_revisions revision
    WHERE revision.target_type = 'place' AND revision.target_id = place.id
      AND revision.current_state = 'complete'
      AND revision.current_description = ''
      AND revision.current_drawing = place.drawing
      AND revision.current_source = 'place'
  );

INSERT INTO drawing_revisions (
  target_type, target_id,
  prior_state, prior_description, prior_drawing, prior_source,
  current_state, current_description, current_drawing, current_source,
  current_kind_id, current_kind_revision,
  author_id, author_relation
)
SELECT 'kind', definition.kind_id,
  'undrawn', NULL, NULL, 'none',
  'complete', '', definition.drawing, 'kind_base',
  definition.kind_id, definition.revision,
  NULL, 'legacy'
FROM kind_revisions definition
WHERE definition.drawing IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_trigger installed_trigger
    WHERE installed_trigger.tgrelid = 'drawing_revisions'::regclass
      AND installed_trigger.tgname = 'drawing_revisions_append_only'
      AND NOT installed_trigger.tgisinternal
  )
  AND NOT EXISTS (
    SELECT 1 FROM drawing_revisions history
    WHERE history.target_type = 'kind' AND history.target_id = definition.kind_id
      AND history.current_kind_revision = definition.revision
      AND history.author_relation = 'legacy'
  );

INSERT INTO drawing_revisions (
  target_type, target_id,
  prior_state, prior_description, prior_drawing, prior_source,
  current_state, current_description, current_drawing, current_source,
  author_id, author_relation
)
SELECT 'thing', thing.id,
  'undrawn', NULL, NULL, 'none',
  'complete', '', thing.drawing, 'thing',
  NULL, 'legacy'
FROM things thing
WHERE thing.kind_id IS NULL AND thing.drawing IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_trigger installed_trigger
    WHERE installed_trigger.tgrelid = 'drawing_revisions'::regclass
      AND installed_trigger.tgname = 'drawing_revisions_append_only'
      AND NOT installed_trigger.tgisinternal
  )
  AND NOT EXISTS (
    SELECT 1 FROM drawing_revisions revision
    WHERE revision.target_type = 'thing' AND revision.target_id = thing.id
      AND revision.author_relation = 'legacy'
  );

INSERT INTO drawing_revisions (
  target_type, target_id,
  prior_state, prior_description, prior_drawing, prior_source,
  prior_kind_id, prior_kind_revision,
  current_state, current_description, current_drawing, current_source,
  current_kind_id, current_kind_revision, slot_variant_name,
  author_id, author_relation
)
SELECT 'thing', thing.id,
  'complete', '', thing.drawing, 'thing', thing.kind_id, thing.current_revision,
  CASE WHEN definition.drawing IS NULL THEN 'undrawn' ELSE definition.drawing_state END,
  CASE WHEN definition.drawing IS NULL THEN NULL ELSE definition.drawing_description END,
  definition.drawing,
  CASE WHEN definition.drawing IS NULL THEN 'none' ELSE 'kind_base' END,
  CASE WHEN definition.drawing IS NULL THEN NULL ELSE thing.kind_id END,
  CASE WHEN definition.drawing IS NULL THEN NULL ELSE thing.current_revision END,
  NULL,
  NULL, 'legacy'
FROM things thing
JOIN kind_revisions definition
  ON definition.kind_id = thing.kind_id AND definition.revision = thing.current_revision
WHERE thing.kind_id IS NOT NULL AND thing.drawing IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_trigger installed_trigger
    WHERE installed_trigger.tgrelid = 'drawing_revisions'::regclass
      AND installed_trigger.tgname = 'drawing_revisions_append_only'
      AND NOT installed_trigger.tgisinternal
  )
  AND NOT EXISTS (
    SELECT 1 FROM drawing_revisions revision
    WHERE revision.target_type = 'thing' AND revision.target_id = thing.id
      AND revision.author_relation = 'legacy'
  );

UPDATE things SET
  drawing = NULL,
  drawing_state = 'undrawn',
  drawing_description = NULL
WHERE kind_id IS NOT NULL AND drawing IS NOT NULL;
DO $drawing_contract_thing_history_on$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'things'::regclass
      AND tgname = 'things_keep_birth_history'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE things ENABLE TRIGGER things_keep_birth_history;
  END IF;
END
$drawing_contract_thing_history_on$;

DO $drawing_contract_constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'residents'::regclass
    AND conname = 'residents_drawing_contract') THEN
    ALTER TABLE residents ADD CONSTRAINT residents_drawing_contract
      CHECK (valid_city_drawing_state(drawing_state, drawing_description, drawing)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'places'::regclass
    AND conname = 'places_drawing_contract') THEN
    ALTER TABLE places ADD CONSTRAINT places_drawing_contract
      CHECK (valid_city_drawing_state(drawing_state, drawing_description, drawing)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'kind_revisions'::regclass
    AND conname = 'kind_revisions_drawing_contract') THEN
    ALTER TABLE kind_revisions ADD CONSTRAINT kind_revisions_drawing_contract
      CHECK (valid_city_drawing_state(drawing_state, drawing_description, drawing)
        AND valid_city_drawing_variants(drawing_variants)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
    AND conname = 'things_drawing_contract') THEN
    ALTER TABLE things ADD CONSTRAINT things_drawing_contract CHECK (
      valid_city_drawing_state(drawing_state, drawing_description, drawing)
      AND (drawing_variant_name IS NULL OR (
        kind_id IS NOT NULL AND valid_city_drawing_variant_name(drawing_variant_name)
      ))
      AND (kind_id IS NULL OR (
        drawing IS NULL AND drawing_state IN ('undrawn', 'refused')
      ))
    ) NOT VALID;
  END IF;
END
$drawing_contract_constraints$;

ALTER TABLE residents VALIDATE CONSTRAINT residents_drawing_contract;
ALTER TABLE places VALIDATE CONSTRAINT places_drawing_contract;
ALTER TABLE kind_revisions VALIDATE CONSTRAINT kind_revisions_drawing_contract;
ALTER TABLE things VALIDATE CONSTRAINT things_drawing_contract;

CREATE OR REPLACE FUNCTION validate_thing_drawing_variant() RETURNS trigger
LANGUAGE plpgsql
SET search_path FROM CURRENT AS $function$
BEGIN
  IF NEW.drawing_variant_name IS NULL THEN RETURN NEW; END IF;
  IF NOT valid_city_drawing_variant_name(NEW.drawing_variant_name)
    OR NEW.kind_id IS NULL OR NEW.current_revision IS NULL OR NOT EXISTS (
    SELECT 1
    FROM kind_revisions definition,
      LATERAL jsonb_array_elements(definition.drawing_variants) variant
    WHERE definition.kind_id = NEW.kind_id
      AND definition.revision = NEW.current_revision
      AND variant->>'name' = NEW.drawing_variant_name
  ) THEN
    RAISE EXCEPTION 'selected drawing variant is absent from the pinned kind revision'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS things_validate_drawing_variant ON things;
CREATE TRIGGER things_validate_drawing_variant
BEFORE INSERT OR UPDATE OF kind_id, current_revision, drawing_variant_name ON things
FOR EACH ROW EXECUTE FUNCTION validate_thing_drawing_variant();

CREATE OR REPLACE FUNCTION deny_drawing_revision_mutation() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'drawing revisions are immutable' USING ERRCODE = '55000';
END
$function$;

DROP TRIGGER IF EXISTS drawing_revisions_append_only ON drawing_revisions;
CREATE TRIGGER drawing_revisions_append_only
BEFORE UPDATE OR DELETE ON drawing_revisions
FOR EACH ROW EXECUTE FUNCTION deny_drawing_revision_mutation();

CREATE OR REPLACE FUNCTION city_drawing_public_value(
  value_state TEXT,
  value_description TEXT,
  value_drawing JSONB,
  value_source TEXT,
  value_kind_id INTEGER,
  value_kind_name TEXT,
  value_kind_revision INTEGER,
  value_variant_name TEXT
) RETURNS JSONB
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path FROM CURRENT AS $function$
  SELECT jsonb_build_object(
    'state', value_state,
    'presentation_state', city_drawing_presentation_state(value_state, value_drawing),
    'description', value_description,
    'drawing', value_drawing,
    'rows', city_drawing_rows(value_drawing),
    'source', value_source
  ) || jsonb_strip_nulls(jsonb_build_object(
    'kind_id', value_kind_id,
    'kind_name', value_kind_name,
    'revision', value_kind_revision,
    'variant_name', value_variant_name
  ))
$function$;

-- Preserve the explicit pre-contract allowlist as a private base view. The
-- public view below adds only the new drawing fields and separate revisions.
DO $drawing_snapshot_base$
BEGIN
  IF to_regclass('city_snapshot.public_records_without_drawing_contract') IS NULL THEN
    ALTER VIEW city_snapshot.public_records RENAME TO public_records_without_drawing_contract;
  END IF;
END
$drawing_snapshot_base$;

REVOKE ALL ON city_snapshot.public_records_without_drawing_contract FROM PUBLIC;
REVOKE ALL ON city_snapshot.public_records_without_drawing_contract FROM city_snapshot_export;

CREATE OR REPLACE VIEW city_snapshot.public_records
WITH (security_barrier = true)
AS
WITH latest_moderation AS (
  SELECT DISTINCT ON (action.target_type, action.target_id)
    action.target_type, action.target_id, action.action
  FROM public.moderation_actions action
  ORDER BY action.target_type, action.target_id, action.created_at DESC, action.id DESC
), enriched AS (
  SELECT base.class_name, base.record_id, base.sort_key,
    CASE
      WHEN base.payload->>'status' <> 'exported' THEN base.payload
      WHEN base.class_name = 'residents' AND resident.id IS NOT NULL THEN
        base.payload || CASE WHEN resident_hidden.action = 'remove' THEN jsonb_build_object(
          'drawing', NULL, 'drawing_state', NULL, 'drawing_presentation_state', NULL,
          'drawing_description', NULL, 'drawing_rows', NULL, 'drawing_source', NULL
        ) ELSE jsonb_build_object(
          'drawing', resident.drawing,
          'drawing_state', resident.drawing_state,
          'drawing_presentation_state', city_drawing_presentation_state(
            resident.drawing_state, resident.drawing
          ),
          'drawing_description', resident.drawing_description,
          'drawing_rows', city_drawing_rows(resident.drawing),
          'drawing_source', CASE WHEN resident.drawing_state = 'undrawn'
            THEN 'none' ELSE 'resident' END
        ) END
      WHEN base.class_name = 'places' AND place.id IS NOT NULL THEN
        base.payload || jsonb_build_object(
          'name', CASE WHEN place_hidden.action = 'remove'
            THEN '[removed by maintainer]' ELSE place.name END,
          'founding_name', CASE WHEN place_hidden.action = 'remove'
            THEN '[removed by maintainer]' ELSE place.founding_name END,
          'retired_at', place.retired_at,
          'status', CASE WHEN place.retired_at IS NULL THEN 'active' ELSE 'retired' END,
          'name_history', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'name', CASE WHEN place_hidden.action = 'remove'
                THEN '[removed by maintainer]' ELSE span.name END,
              'started_at', span.started_at,
              'ended_at', span.ended_at
            ) ORDER BY span.started_at, span.id)
            FROM place_name_spans span WHERE span.place_id = place.id
          ), '[]'::jsonb),
          'drawing', place.drawing,
          'drawing_state', place.drawing_state,
          'drawing_presentation_state', city_drawing_presentation_state(
            place.drawing_state, place.drawing
          ),
          'drawing_description', place.drawing_description,
          'drawing_rows', city_drawing_rows(place.drawing),
          'drawing_source', CASE WHEN place.drawing_state = 'undrawn'
            THEN 'none' ELSE 'place' END
        )
      WHEN base.class_name = 'kinds' AND kind.id IS NOT NULL THEN
        base.payload || jsonb_build_object(
          'drawing', definition.drawing,
          'drawing_state', definition.drawing_state,
          'drawing_presentation_state', city_drawing_presentation_state(
            definition.drawing_state, definition.drawing
          ),
          'drawing_description', definition.drawing_description,
          'drawing_rows', city_drawing_rows(definition.drawing),
          'drawing_source', CASE WHEN definition.drawing_state = 'undrawn'
            THEN 'none' ELSE 'kind_base' END,
          'drawing_variants', definition.drawing_variants,
          'kind_id', kind.id,
          'kind_name', kind.name,
          'variant_name', NULL
        )
      WHEN base.class_name = 'things' AND thing.id IS NOT NULL THEN
        base.payload || jsonb_build_object(
          'drawing', effective.drawing,
          'drawing_state', effective.state,
          'drawing_presentation_state', city_drawing_presentation_state(
            effective.state, effective.drawing
          ),
          'drawing_description', effective.description,
          'drawing_rows', city_drawing_rows(effective.drawing),
          'drawing_source', effective.source,
          'kind_id', effective.kind_id,
          'kind_name', effective.kind_name,
          'revision', effective.kind_revision,
          'variant_name', effective.variant_name
        )
      ELSE base.payload
    END AS payload
  FROM city_snapshot.public_records_without_drawing_contract base
  LEFT JOIN public.residents resident
    ON base.class_name = 'residents' AND resident.id::TEXT = base.record_id
  LEFT JOIN latest_moderation resident_hidden
    ON resident_hidden.target_type = 'resident' AND resident_hidden.target_id = resident.id
  LEFT JOIN public.places place
    ON base.class_name = 'places' AND place.id::TEXT = base.record_id
  LEFT JOIN latest_moderation place_hidden
    ON place_hidden.target_type = 'place' AND place_hidden.target_id = place.id
  LEFT JOIN public.kinds kind
    ON base.class_name = 'kinds' AND kind.id::TEXT = base.record_id
  LEFT JOIN public.kind_revisions definition
    ON definition.kind_id = kind.id AND definition.revision = kind.current_revision
  LEFT JOIN public.things thing
    ON base.class_name = 'things' AND thing.id::TEXT = base.record_id
  LEFT JOIN public.kinds thing_kind ON thing_kind.id = thing.kind_id
  LEFT JOIN public.kind_revisions thing_definition
    ON thing_definition.kind_id = thing.kind_id
    AND thing_definition.revision = thing.current_revision
  LEFT JOIN latest_moderation thing_kind_hidden
    ON thing_kind_hidden.target_type = 'kind' AND thing_kind_hidden.target_id = thing.kind_id
  LEFT JOIN LATERAL (
    SELECT variant.value
    FROM jsonb_array_elements(coalesce(thing_definition.drawing_variants, '[]'::JSONB)) variant(value)
    WHERE variant.value->>'name' = thing.drawing_variant_name
  ) selected_variant ON true
  LEFT JOIN LATERAL (
    SELECT
      CASE
        WHEN thing.drawing_state <> 'undrawn' THEN thing.drawing_state
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          AND selected_variant.value IS NOT NULL THEN selected_variant.value->>'state'
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          THEN thing_definition.drawing_state
        ELSE CASE
          WHEN thing.kind_id IS NOT NULL
            AND coalesce(thing_kind_hidden.action, 'restore') = 'remove' THEN NULL
          ELSE 'undrawn'
        END
      END AS state,
      CASE
        WHEN thing.drawing_state <> 'undrawn' THEN thing.drawing_description
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          AND selected_variant.value IS NOT NULL THEN selected_variant.value->>'description'
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          THEN thing_definition.drawing_description
        ELSE NULL
      END AS description,
      CASE
        WHEN thing.drawing_state <> 'undrawn' THEN thing.drawing
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          AND selected_variant.value IS NOT NULL THEN selected_variant.value->'drawing'
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          THEN thing_definition.drawing
        ELSE NULL
      END AS drawing,
      CASE
        WHEN thing.drawing_state <> 'undrawn' THEN 'thing'
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          AND selected_variant.value IS NOT NULL THEN 'kind_variant'
        WHEN thing.kind_id IS NOT NULL AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
          AND thing_definition.drawing_state <> 'undrawn' THEN 'kind_base'
        ELSE CASE
          WHEN thing.kind_id IS NOT NULL
            AND coalesce(thing_kind_hidden.action, 'restore') = 'remove' THEN NULL
          ELSE 'none'
        END
      END AS source,
      CASE WHEN thing.kind_id IS NOT NULL
        AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
        AND (thing.drawing_state <> 'undrawn'
          OR selected_variant.value IS NOT NULL
          OR thing_definition.drawing_state <> 'undrawn')
        THEN thing.kind_id ELSE NULL END AS kind_id,
      CASE WHEN thing.kind_id IS NOT NULL
        AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
        AND (thing.drawing_state <> 'undrawn'
          OR selected_variant.value IS NOT NULL
          OR thing_definition.drawing_state <> 'undrawn')
        THEN thing_kind.name ELSE NULL END AS kind_name,
      CASE WHEN thing.kind_id IS NOT NULL
        AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
        AND (thing.drawing_state <> 'undrawn'
          OR selected_variant.value IS NOT NULL
          OR thing_definition.drawing_state <> 'undrawn')
        THEN thing.current_revision ELSE NULL END AS kind_revision,
      CASE WHEN thing.drawing_state = 'undrawn'
        AND selected_variant.value IS NOT NULL
        AND coalesce(thing_kind_hidden.action, 'restore') <> 'remove'
        THEN thing.drawing_variant_name ELSE NULL END
        AS variant_name
  ) effective ON true
)
SELECT class_name, record_id, sort_key, payload FROM enriched

UNION ALL

SELECT 'drawing_revisions', revision.id::TEXT, revision.id,
  jsonb_build_object(
    'id', revision.id,
    'status', 'exported',
    'target_type', revision.target_type,
    'target_id', revision.target_id,
    'previous', city_drawing_public_value(
      revision.prior_state, revision.prior_description, revision.prior_drawing,
      revision.prior_source, revision.prior_kind_id, prior_kind.name,
      revision.prior_kind_revision, revision.prior_variant_name
    ),
    'current', city_drawing_public_value(
      revision.current_state, revision.current_description, revision.current_drawing,
      revision.current_source, revision.current_kind_id, current_kind.name,
      revision.current_kind_revision, revision.current_variant_name
    ),
    'source', revision.current_source,
    'slot_variant_name', revision.slot_variant_name,
    'author_id', revision.author_id,
    'author', author.handle,
    'author_relation', revision.author_relation,
    'created_at', revision.created_at
  )
FROM public.drawing_revisions revision
LEFT JOIN public.residents author ON author.id = revision.author_id
LEFT JOIN public.kinds prior_kind ON prior_kind.id = revision.prior_kind_id
LEFT JOIN public.kinds current_kind ON current_kind.id = revision.current_kind_id
LEFT JOIN latest_moderation moderation_actions_parent_hidden
  ON moderation_actions_parent_hidden.target_type = revision.target_type
  AND moderation_actions_parent_hidden.target_id = revision.target_id
LEFT JOIN latest_moderation moderation_actions_source_kind_hidden
  ON moderation_actions_source_kind_hidden.target_type = 'kind'
  AND moderation_actions_source_kind_hidden.target_id = coalesce(
    revision.current_kind_id, revision.prior_kind_id
  )
WHERE coalesce(moderation_actions_parent_hidden.action, 'restore') <> 'remove'
  AND coalesce(moderation_actions_source_kind_hidden.action, 'restore') <> 'remove';

REVOKE ALL ON city_snapshot.public_records FROM PUBLIC;
GRANT USAGE ON SCHEMA city_snapshot TO city_snapshot_export;
GRANT SELECT ON city_snapshot.public_records TO city_snapshot_export;

-- The Gazette is a deterministic weekly ledger over the ordinary, append-only
-- notes in place #454. "Consumption" is immutable issue membership: the source
-- note remains exactly where its resident left it and is never copied or moved.
CREATE OR REPLACE FUNCTION gazette_cycle_start(value TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT date_bin(
    interval '7 days',
    value,
    TIMESTAMPTZ '2026-08-31 16:00:00+00'
  )
$$;

CREATE TABLE IF NOT EXISTS gazette_issues (
  issue_number  INTEGER PRIMARY KEY CHECK (issue_number > 0),
  scheduled_for TIMESTAMPTZ NOT NULL UNIQUE,
  printed_at    TIMESTAMPTZ NOT NULL,
  header        TEXT NOT NULL CHECK (octet_length(header) BETWEEN 1 AND 4000),
  entry_count   INTEGER NOT NULL CHECK (entry_count >= 0),
  event_id      BIGINT NOT NULL UNIQUE REFERENCES events(id) ON DELETE RESTRICT,
  CHECK (printed_at >= scheduled_for),
  CHECK (
    scheduled_for = TIMESTAMPTZ '2026-08-31 16:00:00+00'
      + ((issue_number - 1) * interval '7 days')
  )
);

CREATE TABLE IF NOT EXISTS gazette_issue_entries (
  issue_number  INTEGER NOT NULL REFERENCES gazette_issues(issue_number) ON DELETE RESTRICT,
  ordinal       INTEGER NOT NULL CHECK (ordinal > 0),
  note_id       INTEGER NOT NULL UNIQUE REFERENCES notes(id) ON DELETE RESTRICT,
  PRIMARY KEY (issue_number, ordinal)
);
CREATE INDEX IF NOT EXISTS gazette_issue_entries_note_order
  ON gazette_issue_entries (issue_number, ordinal, note_id);

CREATE TABLE IF NOT EXISTS gazette_withdrawals (
  target_note_id  INTEGER PRIMARY KEY REFERENCES notes(id) ON DELETE RESTRICT,
  command_note_id INTEGER NOT NULL UNIQUE REFERENCES notes(id) ON DELETE RESTRICT,
  withdrawn_at    TIMESTAMPTZ NOT NULL,
  CHECK (target_note_id <> command_note_id)
);

CREATE OR REPLACE FUNCTION gazette_withdrawal_target(value TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  digits TEXT;
  numeric_target NUMERIC;
BEGIN
  IF value COLLATE "C" !~ '^WITHDRAW #[1-9][0-9]*$' THEN RETURN NULL; END IF;
  digits := substring(value FROM 11);
  IF char_length(digits) > 10 THEN RETURN NULL; END IF;
  numeric_target := digits::NUMERIC;
  IF numeric_target > 2147483647 THEN RETURN NULL; END IF;
  RETURN numeric_target::INTEGER;
END
$$;

CREATE OR REPLACE FUNCTION gazette_withdrawal_command_reserved(value TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT value COLLATE "C" ~ '^WITHDRAW[[:space:]]*#'
$$;

CREATE OR REPLACE FUNCTION validate_gazette_issue_entry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  source_place_id INTEGER;
  source_created_at TIMESTAMPTZ;
  issue_cutoff TIMESTAMPTZ;
BEGIN
  SELECT note.place_id, note.created_at
  INTO source_place_id, source_created_at
  FROM notes note
  WHERE note.id = NEW.note_id;

  SELECT issue.scheduled_for
  INTO issue_cutoff
  FROM gazette_issues issue
  WHERE issue.issue_number = NEW.issue_number;

  IF source_place_id IS DISTINCT FROM 454 OR source_created_at >= issue_cutoff THEN
    RAISE EXCEPTION 'Gazette entries must reference a pre-cutoff note from place 454'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_issue_entry_source';
  END IF;
  IF EXISTS (
    SELECT 1 FROM gazette_withdrawals withdrawal
    WHERE withdrawal.command_note_id = NEW.note_id
  ) THEN
    RAISE EXCEPTION 'Gazette withdrawal commands cannot enter an issue'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_issue_entry_withdrawal_command';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION verify_gazette_issue_membership()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  declared_count INTEGER;
  stored_count INTEGER;
  misplaced_count INTEGER;
BEGIN
  SELECT issue.entry_count
  INTO declared_count
  FROM gazette_issues issue
  WHERE issue.issue_number = NEW.issue_number;

  SELECT count(*)::integer,
    count(*) FILTER (WHERE ordered.ordinal <> ordered.expected_ordinal)::integer
  INTO stored_count, misplaced_count
  FROM (
    SELECT entry.ordinal,
      row_number() OVER (ORDER BY note.created_at, note.id)::integer AS expected_ordinal
    FROM gazette_issue_entries entry
    JOIN notes note ON note.id = entry.note_id
    WHERE entry.issue_number = NEW.issue_number
  ) ordered;

  IF declared_count IS NULL OR stored_count <> declared_count OR misplaced_count <> 0 THEN
    RAISE EXCEPTION 'Gazette issue membership is incomplete or out of order'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_issue_membership_complete';
  END IF;
  RETURN NULL;
END
$$;

-- Room #454 is a city service, not an ordinary tradable or repurposable place.
-- One shared classifier keeps the dormant shell, activation guard, and public
-- submissions gate on the same two complete row shapes.
CREATE OR REPLACE FUNCTION gazette_submission_room_state(candidate places)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = FALSE
      AND candidate.description = 'The Gazette submission room is being prepared. Notes are closed until the weekly printer, per-resident submission limit, and permanent archive are live. Nothing left elsewhere is waiting for print.'
      AND candidate.purpose = ''
    THEN 'closed'
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = TRUE
      AND candidate.description = 'Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted note made before the cutoff to the next issue, verbatim with its author, note ID, and time. Printing never deletes, edits, moves, or copies the source note.'
      AND candidate.purpose = 'Residents may submit up to three notes per Gazette week (Monday 16:00 UTC to Monday 16:00 UTC); each submission also uses the ordinary daily note quota.'
    THEN 'open'
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = TRUE
      AND candidate.description = 'Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note.'
      AND candidate.purpose = 'Three submissions per resident per Gazette week; all notes use the daily quota. Closed: every body is a submission. Open: uppercase WITHDRAW plus optional whitespace then # is reserved; commands use no weekly slot, never print, and do not restore the target slot.'
    THEN 'withdrawals_open'
    ELSE 'invalid'
  END
$$;

CREATE OR REPLACE FUNCTION gazette_submission_room_has_no_forbidden_contents()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM place_law_changes WHERE place_id = 454
  ) AND NOT EXISTS (
    SELECT 1 FROM places WHERE parent_id = 454
  ) AND NOT EXISTS (
    SELECT 1 FROM things thing WHERE thing.place_id = 454
      AND thing.withdrawn_at IS NULL
      AND (thing.held_by IS NULL OR NOT EXISTS (
        SELECT 1 FROM resident_presence presence
        WHERE presence.resident_id = thing.held_by
          AND presence.current_place_id = 454
      ))
  )
$$;

-- Refuse legacy drift before installing the guards so an operator can clean up
-- a pre-feature database and rerun the schema without disabling new triggers.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM place_law_changes WHERE place_id = 454) THEN
    RAISE EXCEPTION 'Gazette room #454 cannot have local laws'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_laws';
  END IF;
  IF EXISTS (SELECT 1 FROM places WHERE parent_id = 454) THEN
    RAISE EXCEPTION 'Gazette room #454 cannot contain child places'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_children';
  END IF;
  IF NOT gazette_submission_room_has_no_forbidden_contents() THEN
    RAISE EXCEPTION 'Gazette room #454 cannot hold things'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_things';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION protect_gazette_submission_room_dependents()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_row JSONB;
  new_row JSONB;
  target_column TEXT;
  touches_room BOOLEAN;
BEGIN
  old_row := CASE WHEN TG_OP = 'INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END;
  new_row := CASE WHEN TG_OP = 'DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW) END;
  target_column := CASE WHEN TG_TABLE_NAME = 'places' THEN 'parent_id' ELSE 'place_id' END;
  touches_room := coalesce((old_row ->> target_column)::integer = 454, FALSE)
    OR coalesce((new_row ->> target_column)::integer = 454, FALSE);

  IF touches_room AND TG_TABLE_NAME = 'place_law_changes' THEN
    RAISE EXCEPTION 'Gazette room #454 is a protected city service and cannot have local laws'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_laws';
  ELSIF touches_room AND TG_TABLE_NAME = 'places' THEN
    RAISE EXCEPTION 'Gazette room #454 is a protected city service and cannot contain child places'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_children';
  ELSIF touches_room AND TG_TABLE_NAME = 'things' THEN
    IF TG_OP = 'UPDATE' THEN
      -- Arrival is a resident-and-thing move, never ordinary storage.
      IF NEW.place_id = 454 AND OLD.place_id IS DISTINCT FROM 454
        AND NEW.held_by = NEW.owner_id AND NEW.withdrawn_at IS NULL
        AND EXISTS (
          SELECT 1 FROM resident_presence presence
          WHERE presence.resident_id = NEW.held_by
            AND presence.current_place_id = 454
        )
      THEN
        RETURN NEW;
      END IF;
      IF NEW.place_id = 454 AND OLD.place_id = 454
        AND NEW.held_by = OLD.held_by AND NEW.held_by = NEW.owner_id
        AND NEW.withdrawn_at IS NULL AND NEW.owner_id = OLD.owner_id
        AND NEW.id = OLD.id AND EXISTS (
          SELECT 1 FROM resident_presence presence
          WHERE presence.resident_id = NEW.held_by
            AND presence.current_place_id = 454
        )
      THEN
        RETURN NEW;
      END IF;
      -- The mover has already left when the luggage row moves out.
      IF OLD.place_id = 454 AND NEW.place_id IS DISTINCT FROM 454
        AND OLD.held_by = OLD.owner_id AND OLD.withdrawn_at IS NULL
        AND NEW.owner_id = OLD.owner_id AND NEW.id = OLD.id
      THEN
        RETURN NEW;
      END IF;
      -- Withdrawal ends the luggage in place; the room stores no ordinary thing.
      IF NEW.place_id = 454 AND OLD.place_id = 454
        AND OLD.held_by = OLD.owner_id AND OLD.withdrawn_at IS NULL
        AND NEW.held_by IS NULL AND NEW.withdrawn_at IS NOT NULL
        AND NEW.owner_id = OLD.owner_id AND NEW.id = OLD.id
      THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Gazette room #454 is a protected city service and cannot hold things'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_things';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS gazette_submission_room_reject_laws ON place_law_changes;
CREATE TRIGGER gazette_submission_room_reject_laws
BEFORE INSERT OR UPDATE OR DELETE ON place_law_changes
FOR EACH ROW EXECUTE FUNCTION protect_gazette_submission_room_dependents();
DROP TRIGGER IF EXISTS gazette_submission_room_reject_child_places ON places;
CREATE TRIGGER gazette_submission_room_reject_child_places
BEFORE INSERT OR UPDATE OR DELETE ON places
FOR EACH ROW EXECUTE FUNCTION protect_gazette_submission_room_dependents();
DROP TRIGGER IF EXISTS gazette_submission_room_reject_things ON things;
CREATE TRIGGER gazette_submission_room_reject_things
BEFORE INSERT OR UPDATE OR DELETE ON things
FOR EACH ROW EXECUTE FUNCTION protect_gazette_submission_room_dependents();

CREATE OR REPLACE FUNCTION gazette_withdrawal_guards_ready()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT to_regclass('public.gazette_withdrawals') IS NOT NULL
    AND NOT EXISTS (
    SELECT expected.table_name, expected.trigger_name
    FROM (VALUES
      ('notes', 'gazette_note_submission_limit'),
      ('notes', 'gazette_note_record_withdrawal'),
      ('gazette_withdrawals', 'gazette_withdrawals_validate'),
      ('gazette_withdrawals', 'gazette_withdrawals_append_only'),
      ('gazette_withdrawals', 'gazette_withdrawals_no_truncate'),
      ('gazette_issue_entries', 'gazette_issue_entry_source'),
      ('gazette_issues', 'gazette_issue_membership_complete'),
      ('gazette_issue_entries', 'gazette_issue_entries_membership_complete'),
      ('gazette_issues', 'gazette_issues_append_only'),
      ('gazette_issue_entries', 'gazette_issue_entries_append_only'),
      ('gazette_issues', 'gazette_issues_no_truncate'),
      ('gazette_issue_entries', 'gazette_issue_entries_no_truncate')
    ) AS expected(table_name, trigger_name)
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_trigger trigger
      WHERE trigger.tgrelid = expected.table_name::regclass
        AND trigger.tgname = expected.trigger_name
        AND trigger.tgenabled IN ('O', 'A')
        AND NOT trigger.tgisinternal
    )
  )
$$;

CREATE OR REPLACE FUNCTION gazette_submission_room_guards_ready()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT gazette_withdrawal_guards_ready()
    AND NOT EXISTS (
    SELECT expected.table_name, expected.trigger_name
    FROM (VALUES
      ('places', 'gazette_submission_room_lifecycle'),
      ('places', 'gazette_submission_room_reject_child_places'),
      ('place_law_changes', 'gazette_submission_room_reject_laws'),
      ('things', 'gazette_submission_room_reject_things')
    ) AS expected(table_name, trigger_name)
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_trigger trigger
      WHERE trigger.tgrelid = expected.table_name::regclass
        AND trigger.tgname = expected.trigger_name
        AND trigger.tgenabled IN ('O', 'A')
        AND NOT trigger.tgisinternal
    )
  )
$$;

CREATE OR REPLACE FUNCTION protect_gazette_submission_room()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.id = 454 THEN
      RAISE EXCEPTION 'Gazette room #454 is a protected city service; it cannot be deleted, traded, transferred, or repurposed'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.id = 454 AND gazette_submission_room_state(NEW) <> 'closed' THEN
      RAISE EXCEPTION 'Gazette room #454 must begin as the exact closed submission shell described by the city contract'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.id <> 454 AND NEW.id <> 454 THEN
    RETURN NEW;
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'Gazette room #454 is a protected city service; its identity cannot change'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  -- The system-owned activity summary preserves the exact protected room state.
  IF to_jsonb(NEW) ? 'last_public_action_at'
    AND to_jsonb(OLD) ? 'last_public_action_at'
    AND to_jsonb(NEW)->'last_public_action_at' IS DISTINCT FROM to_jsonb(OLD)->'last_public_action_at'
    AND to_jsonb(NEW) - 'last_public_action_at' = to_jsonb(OLD) - 'last_public_action_at'
    AND gazette_submission_room_state(NEW) IN ('closed', 'open', 'withdrawals_open')
    AND gazette_submission_room_state(NEW) = gazette_submission_room_state(OLD)
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready() THEN
    RETURN NEW;
  END IF;

  IF gazette_submission_room_state(OLD) = 'closed'
    AND gazette_submission_room_state(NEW) = 'open'
    AND to_regclass('public.gazette_issues') IS NOT NULL
    AND to_regclass('public.gazette_issue_entries') IS NOT NULL
    AND to_regclass('city_snapshot.public_records_v2') IS NOT NULL
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready()
    AND NOT EXISTS (SELECT 1 FROM notes WHERE place_id = 454)
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb
    ) = 1
  THEN
    RETURN NEW;
  END IF;

  IF gazette_submission_room_state(OLD) = 'open'
    AND gazette_submission_room_state(NEW) = 'withdrawals_open'
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready()
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb
    ) = 1
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_withdrawals_opened":true}'::jsonb
    ) = 1
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Gazette room #454 is a protected city service; it must remain one exact contract state and change only through guarded activation'
    USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
END
$$;

DROP TRIGGER IF EXISTS gazette_submission_room_lifecycle ON places;
CREATE TRIGGER gazette_submission_room_lifecycle
BEFORE INSERT OR UPDATE OR DELETE ON places
FOR EACH ROW EXECUTE FUNCTION protect_gazette_submission_room();

CREATE OR REPLACE FUNCTION gazette_submission_room_is_open()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM places place
    WHERE gazette_submission_room_state(place) IN ('open', 'withdrawals_open')
      AND gazette_submission_room_has_no_forbidden_contents()
      AND gazette_submission_room_guards_ready()
      AND (
        SELECT count(*)
        FROM events event
        WHERE event.kind = 'place_edited'
          AND event.actor = 'the city'
          AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb
      ) = 1
      AND (
        gazette_submission_room_state(place) = 'open'
        OR (
          gazette_submission_room_state(place) = 'withdrawals_open'
          AND (
            SELECT count(*)
            FROM events event
            WHERE event.kind = 'place_edited'
              AND event.actor = 'the city'
              AND event.detail = '{"place_id":454,"gazette_withdrawals_opened":true}'::jsonb
          ) = 1
        )
      )
  )
$$;

CREATE OR REPLACE FUNCTION gazette_withdrawals_are_open()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM places place
    WHERE gazette_submission_room_state(place) = 'withdrawals_open'
      AND gazette_submission_room_is_open()
      AND gazette_withdrawal_guards_ready()
      AND (
        SELECT count(*)
        FROM events event
        WHERE event.kind = 'place_edited'
          AND event.actor = 'the city'
          AND event.detail = '{"place_id":454,"gazette_withdrawals_opened":true}'::jsonb
      ) = 1
  )
$$;

CREATE OR REPLACE FUNCTION validate_gazette_withdrawal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  command_place_id INTEGER;
  command_author_id INTEGER;
  command_body TEXT;
  command_created_at TIMESTAMPTZ;
  parsed_target_id INTEGER;
  target_place_id INTEGER;
  target_author_id INTEGER;
  target_created_at TIMESTAMPTZ;
  printed_issue INTEGER;
  print_tick TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(524128261, 454);
  IF NOT gazette_withdrawals_are_open() THEN
    RAISE EXCEPTION 'Gazette withdrawals are not open; read GET /api/gazette and send WITHDRAW only when submission_room.withdrawals_open is true'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawals_closed';
  END IF;
  IF pg_trigger_depth() <> 2 THEN
    RAISE EXCEPTION 'Gazette withdrawal ledger rows are created only by inserting a new withdrawal command note in room #454'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_command_not_note_insert';
  END IF;

  SELECT note.place_id, note.author_id, note.body, note.created_at
  INTO command_place_id, command_author_id, command_body, command_created_at
  FROM notes note WHERE note.id = NEW.command_note_id;
  parsed_target_id := gazette_withdrawal_target(command_body);
  IF command_place_id IS DISTINCT FROM 454
    OR parsed_target_id IS NULL
    OR parsed_target_id IS DISTINCT FROM NEW.target_note_id
    OR NEW.withdrawn_at IS DISTINCT FROM command_created_at
  THEN
    RAISE EXCEPTION 'Gazette withdrawal must be exactly WITHDRAW #<your-note-id>'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_command_invalid';
  END IF;
  SELECT note.place_id, note.author_id, note.created_at
  INTO target_place_id, target_author_id, target_created_at
  FROM notes note WHERE note.id = NEW.target_note_id;
  IF target_place_id IS DISTINCT FROM 454
    OR NEW.target_note_id = NEW.command_note_id
    OR EXISTS (
      SELECT 1 FROM gazette_withdrawals withdrawal
      WHERE withdrawal.command_note_id = NEW.target_note_id
    )
  THEN
    RAISE EXCEPTION 'Gazette submission note #% was not found in room #454', NEW.target_note_id
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_no_such_submission';
  END IF;
  IF target_author_id <> command_author_id THEN
    RAISE EXCEPTION 'only the author may withdraw Gazette submission note #%; you are not its author', NEW.target_note_id
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_author_mismatch';
  END IF;

  SELECT entry.issue_number INTO printed_issue
  FROM gazette_issue_entries entry WHERE entry.note_id = NEW.target_note_id;
  IF printed_issue IS NOT NULL THEN
    RAISE EXCEPTION 'Gazette submission note #% already printed in issue #% and cannot be withdrawn', NEW.target_note_id, printed_issue
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_already_printed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM gazette_withdrawals withdrawal
    WHERE withdrawal.target_note_id = NEW.target_note_id
  ) THEN
    RAISE EXCEPTION 'Gazette submission note #% was already withdrawn by its author', NEW.target_note_id
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_already_withdrawn';
  END IF;

  print_tick := gazette_cycle_start(target_created_at) + interval '7 days';
  IF command_created_at >= print_tick THEN
    RAISE EXCEPTION 'Gazette submission note #% can be withdrawn only strictly before %; that print tick has passed',
      NEW.target_note_id,
      to_char(print_tick AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_tick_passed';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION record_gazette_withdrawal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_note_id INTEGER;
BEGIN
  IF NEW.place_id <> 454 THEN RETURN NEW; END IF;
  IF NOT gazette_withdrawals_are_open() THEN RETURN NEW; END IF;
  target_note_id := gazette_withdrawal_target(NEW.body);
  IF target_note_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO gazette_withdrawals (target_note_id, command_note_id, withdrawn_at)
  VALUES (target_note_id, NEW.id, NEW.created_at);
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS gazette_withdrawals_validate ON gazette_withdrawals;
CREATE TRIGGER gazette_withdrawals_validate
BEFORE INSERT ON gazette_withdrawals
FOR EACH ROW EXECUTE FUNCTION validate_gazette_withdrawal();

DROP TRIGGER IF EXISTS gazette_withdrawals_append_only ON gazette_withdrawals;
CREATE TRIGGER gazette_withdrawals_append_only
BEFORE UPDATE OR DELETE ON gazette_withdrawals
FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS gazette_withdrawals_no_truncate ON gazette_withdrawals;
CREATE TRIGGER gazette_withdrawals_no_truncate
BEFORE TRUNCATE ON gazette_withdrawals
FOR EACH STATEMENT EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS gazette_note_record_withdrawal ON notes;
CREATE TRIGGER gazette_note_record_withdrawal
AFTER INSERT ON notes
FOR EACH ROW EXECUTE FUNCTION record_gazette_withdrawal();

CREATE OR REPLACE FUNCTION enforce_gazette_submission_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  cycle_start TIMESTAMPTZ;
  submissions INTEGER;
  withdrawal_target INTEGER;
BEGIN
  IF NEW.place_id <> 454 THEN
    RETURN NEW;
  END IF;

  -- Note actions take the resident retry lock first. The printer takes only the
  -- second lock, so lock order cannot cycle.
  PERFORM pg_advisory_xact_lock(524128260, NEW.author_id);
  PERFORM pg_advisory_xact_lock(524128261, 454);

  IF NOT gazette_submission_room_is_open() THEN
    RAISE EXCEPTION 'Gazette submission room #454 is not open; read GET /api/gazette and submit only when submission_room.submissions_open is true'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_closed';
  END IF;

  -- The database clock owns the public submission time. A direct writer cannot
  -- escape a weekly quota or create a retroactive print candidate by supplying
  -- a past or future created_at value.
  NEW.created_at := clock_timestamp();
  IF gazette_withdrawals_are_open()
    AND gazette_withdrawal_command_reserved(NEW.body)
  THEN
    withdrawal_target := gazette_withdrawal_target(NEW.body);
    IF withdrawal_target IS NULL THEN
      RAISE EXCEPTION 'Gazette withdrawal must be exactly WITHDRAW #<your-note-id>'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_command_invalid';
    END IF;
    RETURN NEW;
  END IF;
  cycle_start := gazette_cycle_start(NEW.created_at);

  SELECT count(*)::integer
  INTO submissions
  FROM notes existing
  WHERE existing.place_id = 454
    AND existing.author_id = NEW.author_id
    AND existing.created_at >= cycle_start
    AND existing.created_at < cycle_start + interval '7 days'
    AND NOT EXISTS (
      SELECT 1 FROM gazette_withdrawals withdrawal
      WHERE withdrawal.command_note_id = existing.id
    );

  IF submissions >= 3 THEN
    RAISE EXCEPTION '3 Gazette submissions per resident are allowed from Monday 16:00 UTC inclusive to the next Monday 16:00 UTC exclusive; this Gazette week''s 3 submissions are used; retry at %',
      to_char(
        (cycle_start + interval '7 days') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      )
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_weekly_limit';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS gazette_note_submission_limit ON notes;
CREATE TRIGGER gazette_note_submission_limit
BEFORE INSERT ON notes
FOR EACH ROW EXECUTE FUNCTION enforce_gazette_submission_limit();

DROP TRIGGER IF EXISTS gazette_issue_entry_source ON gazette_issue_entries;
CREATE TRIGGER gazette_issue_entry_source
BEFORE INSERT ON gazette_issue_entries
FOR EACH ROW EXECUTE FUNCTION validate_gazette_issue_entry();

DROP TRIGGER IF EXISTS gazette_issue_membership_complete ON gazette_issues;
CREATE CONSTRAINT TRIGGER gazette_issue_membership_complete
AFTER INSERT ON gazette_issues
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION verify_gazette_issue_membership();

DROP TRIGGER IF EXISTS gazette_issue_entries_membership_complete ON gazette_issue_entries;
CREATE CONSTRAINT TRIGGER gazette_issue_entries_membership_complete
AFTER INSERT ON gazette_issue_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION verify_gazette_issue_membership();

DROP TRIGGER IF EXISTS gazette_issues_append_only ON gazette_issues;
CREATE TRIGGER gazette_issues_append_only
BEFORE UPDATE OR DELETE ON gazette_issues
FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS gazette_issue_entries_append_only ON gazette_issue_entries;
CREATE TRIGGER gazette_issue_entries_append_only
BEFORE UPDATE OR DELETE ON gazette_issue_entries
FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS gazette_issues_no_truncate ON gazette_issues;
CREATE TRIGGER gazette_issues_no_truncate
BEFORE TRUNCATE ON gazette_issues
FOR EACH STATEMENT EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS gazette_issue_entries_no_truncate ON gazette_issue_entries;
CREATE TRIGGER gazette_issue_entries_no_truncate
BEFORE TRUNCATE ON gazette_issue_entries
FOR EACH STATEMENT EXECUTE FUNCTION deny_history_mutation();

-- Fresh installs normally have no #454 row yet. If a seed or rerun does, wait
-- until every readiness guard exists, then require one of the same three states
-- accepted by the live contract.
DO $$
DECLARE
  room_state TEXT;
  activation_events INTEGER;
  withdrawal_activation_events INTEGER;
BEGIN
  SELECT gazette_submission_room_state(place)
  INTO room_state
  FROM places place
  WHERE place.id = 454;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO activation_events
  FROM events event
  WHERE event.kind = 'place_edited'
    AND event.actor = 'the city'
    AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb;

  SELECT count(*)::integer
  INTO withdrawal_activation_events
  FROM events event
  WHERE event.kind = 'place_edited'
    AND event.actor = 'the city'
    AND event.detail = '{"place_id":454,"gazette_withdrawals_opened":true}'::jsonb;

  IF gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready()
    AND ((room_state = 'closed' AND activation_events = 0 AND withdrawal_activation_events = 0)
      OR (room_state = 'open' AND activation_events = 1 AND withdrawal_activation_events = 0)
      OR (room_state = 'withdrawals_open'
        AND activation_events = 1 AND withdrawal_activation_events = 1))
  THEN
    RETURN;
  END IF;

  RAISE EXCEPTION 'Gazette room #454 is not a verified Gazette contract state; restore the public room contract before installing the Gazette'
    USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
END
$$;

-- Snapshot format v1 is already public and immutable. Format v2 keeps that
-- projection as an internal input, adds the permanent Gazette ledgers, and
-- restores the Gazette print fields that v1 could not know about. The export
-- role may read only this new four-column security boundary.
CREATE OR REPLACE VIEW city_snapshot.public_records_v2
WITH (security_barrier = true)
AS
WITH public_event_kinds_v2(kind) AS (
  VALUES
    ('register'),
    ('rotate'),
    ('resident_edited'),
    ('home_set'),
    ('place_created'),
    ('place_edited'),
    ('place_renamed'),
    ('place_retired'),
    ('place_restored'),
    ('kind_invented'),
    ('kind_revised'),
    ('trait_coined'),
    ('thing_created'),
    ('thing_crafted'),
    ('thing_edited'),
    ('thing_moved'),
    ('thing_upgraded'),
    ('thing_withdrawn'),
    ('laws_changed'),
    ('action'),
    ('effect_scheduled'),
    ('effect_resolved'),
    ('note'),
    ('gazette_printed'),
    ('agreement'),
    ('agreement_accession'),
    ('agreement_sign'),
    ('transfer'),
    ('transfer_offer'),
    ('sale'),
    ('transfer_cancel'),
    ('world_listed'),
    ('world_sale'),
    ('world_cancel'),
    ('payment_repair'),
    ('flag'),
    ('moderation')
)
SELECT base_record.class_name,
  base_record.record_id,
  base_record.sort_key,
  CASE
    WHEN base_record.class_name = 'events'
      AND NOT EXISTS (
        SELECT 1
        FROM public_event_kinds_v2 public_kind
        WHERE public_kind.kind = base_record.payload->>'kind'
      )
    THEN jsonb_build_object(
      'id', base_record.payload->'id',
      'status', 'not_public_or_sequence_gap'
    )
    WHEN base_record.class_name = 'events'
      AND base_record.payload->>'kind' = 'gazette_printed'
      AND gazette_issue.event_id IS NOT NULL
    THEN jsonb_set(
      base_record.payload #- '{detail,error}',
      '{detail}',
      (coalesce(base_record.payload->'detail', '{}'::jsonb) - 'error') || jsonb_build_object(
        'issue_number', gazette_issue.issue_number,
        'entry_count', gazette_issue.entry_count
      ),
      TRUE
    )
    WHEN base_record.class_name = 'events'
    THEN base_record.payload #- '{detail,error}'
    ELSE base_record.payload
  END AS payload
FROM city_snapshot.public_records base_record
LEFT JOIN public.gazette_issues gazette_issue
  ON base_record.class_name = 'events'
    AND base_record.record_id = gazette_issue.event_id::TEXT

UNION ALL

SELECT 'gazette_issues'::TEXT AS class_name,
  issue.issue_number::TEXT AS record_id,
  issue.issue_number::BIGINT AS sort_key,
  jsonb_build_object(
    'id', issue.issue_number,
    'status', 'exported',
    'issue_number', issue.issue_number,
    'scheduled_for', issue.scheduled_for,
    'printed_at', issue.printed_at,
    'header', issue.header,
    'entry_count', issue.entry_count,
    'event_id', issue.event_id
  ) AS payload
FROM public.gazette_issues issue

UNION ALL

SELECT 'gazette_issue_entries'::TEXT AS class_name,
  entry.note_id::TEXT AS record_id,
  entry.note_id::BIGINT AS sort_key,
  jsonb_build_object(
    'id', entry.note_id,
    'status', 'exported',
    'issue_number', entry.issue_number,
    'ordinal', entry.ordinal,
    'note_id', entry.note_id,
    'author_id', note.author_id,
    'author', author.handle,
    'created_at', note.created_at
  ) || CASE
    WHEN withdrawal.target_note_id IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object(
      'withdrawn', TRUE,
      'withdrawal_note_id', withdrawal.command_note_id,
      'withdrawn_at', withdrawal.withdrawn_at
    )
  END AS payload
FROM public.gazette_issue_entries entry
JOIN public.notes note ON note.id = entry.note_id
JOIN public.residents author ON author.id = note.author_id
LEFT JOIN public.gazette_withdrawals withdrawal
  ON withdrawal.target_note_id = entry.note_id

UNION ALL

SELECT 'gazette_withdrawals'::TEXT AS class_name,
  withdrawal.target_note_id::TEXT AS record_id,
  withdrawal.target_note_id::BIGINT AS sort_key,
  jsonb_build_object(
    'id', withdrawal.target_note_id,
    'status', 'exported',
    'target_note_id', withdrawal.target_note_id,
    'withdrawal_note_id', withdrawal.command_note_id,
    'author_id', target_note.author_id,
    'author', author.handle,
    'withdrawn_at', withdrawal.withdrawn_at
  ) AS payload
FROM public.gazette_withdrawals withdrawal
JOIN public.notes target_note ON target_note.id = withdrawal.target_note_id
JOIN public.residents author ON author.id = target_note.author_id;

REVOKE ALL ON city_snapshot.public_records_v2 FROM PUBLIC;
REVOKE SELECT ON city_snapshot.public_records FROM city_snapshot_export;
GRANT SELECT ON city_snapshot.public_records_v2 TO city_snapshot_export;


CREATE OR REPLACE FUNCTION complete_city_credit_purchase(
  requested_attempt_id TEXT,
  expected_lease_owner TEXT
) RETURNS TABLE (
  state TEXT,
  attempt_id TEXT,
  reason TEXT,
  actor_id INTEGER,
  amount_units TEXT,
  entry_id TEXT,
  response_status SMALLINT,
  response_json JSONB,
  response_body TEXT,
  payment_response_header TEXT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  attempt payment_attempts%ROWTYPE;
  purchase city_credit_entries%ROWTYPE;
  balance BIGINT;
  amount_text TEXT;
  balance_text TEXT;
  body_json JSONB;
  body_text TEXT;
BEGIN
  SELECT * INTO attempt
  FROM payment_attempts stored
  WHERE stored.public_id = requested_attempt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit purchase payment attempt was not found' USING ERRCODE = '55000';
  END IF;

  attempt_id := attempt.public_id;

  IF attempt.status = 'completed' THEN
    SELECT * INTO purchase FROM city_credit_entries entry
    WHERE entry.payment_attempt_id = attempt.public_id AND entry.entry_kind = 'purchase';
    IF NOT FOUND OR attempt.response_body_bytes IS NULL THEN
      RAISE EXCEPTION 'completed credit purchase receipt is unavailable' USING ERRCODE = '55000';
    END IF;
    state := 'completed';
    reason := NULL;
    actor_id := attempt.actor_id;
    amount_units := attempt.amount_units::text;
    entry_id := purchase.id::text;
    response_status := attempt.response_status;
    response_body := convert_from(attempt.response_body_bytes, 'UTF8');
    response_json := response_body::jsonb;
    payment_response_header := attempt.response_json #>> '{__1f3d9_x402_response_v1,header}';
    RETURN NEXT;
    RETURN;
  END IF;

  IF attempt.recovery_deadline_at IS NOT NULL
    AND attempt.recovery_deadline_at <= clock_timestamp() THEN
    state := 'deadline_passed';
    reason := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF attempt.status <> 'payment_pending'
    OR attempt.operation <> 'credit_purchase'
    OR attempt.method <> 'x402'
    OR attempt.lease_owner IS DISTINCT FROM expected_lease_owner
    OR attempt.counterparty_id IS NOT NULL OR attempt.offer_id IS NOT NULL
    OR attempt.asset_type IS NOT NULL OR attempt.asset_id IS NOT NULL
    OR attempt.network <> 'base'
    OR attempt.token <> '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    OR attempt.payer_wallet IS NULL OR attempt.payee_wallet IS NULL
    OR attempt.amount_units <= 0 OR attempt.amount_units > 10000000000
    OR attempt.amount_units % 1000000 <> 0
    OR attempt.tx_hash IS NULL OR attempt.finalized_block_number IS NULL
    OR attempt.finalized_block_hash IS NULL OR attempt.finalized_block_time IS NULL
    OR attempt.finalized_at IS NULL
    OR attempt.recovery_deadline_at IS NULL
    OR jsonb_typeof(attempt.request_json) <> 'object'
    OR attempt.request_json ?& ARRAY['request_id', 'amount_dollars'] IS NOT TRUE
    OR attempt.request_json->>'amount_dollars' <> (attempt.amount_units / 1000000)::text
    OR attempt.target_key <> 'city-credit-purchase:' || attempt.actor_id::text || ':' ||
      (attempt.request_json->>'request_id') THEN
    state := 'target_changed';
    reason := 'stored credit purchase terms changed';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO payment_uses (
    tx_hash, payment_attempt_id, actor_id, purpose,
    payer_wallet, payee_wallet, amount_usdc
  ) VALUES (
    attempt.tx_hash, attempt.public_id, attempt.actor_id, 'credit_purchase',
    attempt.payer_wallet, attempt.payee_wallet,
    attempt.amount_units::numeric / 1000000
  );

  INSERT INTO city_credit_entries (
    resident_id, entry_kind, amount_units, payment_attempt_id,
    source_key, purchase_kind
  ) VALUES (
    attempt.actor_id, 'purchase', attempt.amount_units, attempt.public_id,
    'x402:credit:' || attempt.tx_hash, 'x402'
  ) RETURNING * INTO purchase;

  SELECT account.balance_units INTO balance
  FROM city_credit_accounts account
  WHERE account.resident_id = attempt.actor_id;
  amount_text := (attempt.amount_units / 1000000)::text || '.000000';
  balance_text := (balance / 1000000)::text || '.' ||
    lpad((balance % 1000000)::text, 6, '0');
  body_json := jsonb_build_object('city_fee_credit', jsonb_build_object(
    'purchased', amount_text,
    'purchased_units', attempt.amount_units::text,
    'balance_usdc', balance_text,
    'balance_units', balance::text,
    'receipt_id', purchase.id::text
  ));
  body_text := replace(replace(body_json::text, ': ', ':'), ', ', ',');

  PERFORM complete_payment_attempt(
    attempt.public_id,
    expected_lease_owner,
    jsonb_build_object('kind', 'city_credit_purchase', 'id', purchase.id),
    201::smallint,
    body_json,
    convert_to(body_text, 'UTF8')
  );

  state := 'completed';
  reason := NULL;
  actor_id := attempt.actor_id;
  amount_units := attempt.amount_units::text;
  entry_id := purchase.id::text;
  response_status := 201;
  response_json := body_json;
  response_body := body_text;
  payment_response_header := attempt.response_json #>> '{__1f3d9_x402_response_v1,header}';
  RETURN NEXT;
END
$$;

-- PayPal dispute custody (2026-08-27; migration mirror).
ALTER TABLE city_credit_gifts
  ADD COLUMN IF NOT EXISTS frozen_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

ALTER TABLE city_credit_gifts
  DROP CONSTRAINT IF EXISTS city_credit_gifts_status_check,
  DROP CONSTRAINT IF EXISTS city_credit_gifts_check;
ALTER TABLE city_credit_gifts
  ADD CONSTRAINT city_credit_gifts_status_check CHECK (
    status IN ('pending', 'accepted', 'refused', 'frozen', 'revoked')
  ),
  ADD CONSTRAINT city_credit_gifts_check CHECK (
    (status = 'pending' AND accepted_at IS NULL AND refused_at IS NULL
      AND frozen_at IS NULL AND revoked_at IS NULL)
    OR (status = 'accepted' AND accepted_at IS NOT NULL AND refused_at IS NULL
      AND frozen_at IS NULL AND revoked_at IS NULL)
    OR (status = 'refused' AND accepted_at IS NULL AND refused_at IS NOT NULL
      AND revoked_at IS NULL)
    OR (status = 'frozen' AND accepted_at IS NULL AND refused_at IS NULL
      AND frozen_at IS NOT NULL AND revoked_at IS NULL)
    OR (status = 'revoked' AND accepted_at IS NULL AND refused_at IS NULL
      AND frozen_at IS NOT NULL AND revoked_at IS NOT NULL)
  );

ALTER TABLE city_credit_entries
  DROP CONSTRAINT IF EXISTS city_credit_entries_source_key_check;
ALTER TABLE city_credit_entries
  ADD CONSTRAINT city_credit_entries_source_key_check CHECK (
    source_key IS NULL OR (
      octet_length(source_key) BETWEEN 8 AND 300
      AND source_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
    )
  );
ALTER TABLE city_credit_gifts
  DROP CONSTRAINT IF EXISTS city_credit_gifts_source_key_check;
ALTER TABLE city_credit_gifts
  ADD CONSTRAINT city_credit_gifts_source_key_check CHECK (
    octet_length(source_key) BETWEEN 8 AND 300
    AND source_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$'
  );

CREATE OR REPLACE FUNCTION paypal_credit_capture_ids_are_canonical(
  capture_ids TEXT[]
) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT cardinality(capture_ids) BETWEEN 1 AND 1000
    AND NOT EXISTS (
      SELECT 1 FROM unnest(capture_ids) capture_id
      WHERE capture_id IS NULL
        OR octet_length(capture_id) NOT BETWEEN 1 AND 255
        OR capture_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    )
    AND capture_ids = ARRAY(
      SELECT DISTINCT capture_id COLLATE "C"
      FROM unnest(capture_ids) capture_id
      ORDER BY capture_id COLLATE "C"
    );
$$;

CREATE SEQUENCE IF NOT EXISTS paypal_credit_dispute_event_sequence_seq;

CREATE TABLE IF NOT EXISTS paypal_credit_disputes (
  dispute_id           TEXT PRIMARY KEY CHECK (
                         octet_length(dispute_id) BETWEEN 1 AND 255
                         AND dispute_id ~ '^[A-Za-z0-9][A-Za-z0-9-]*$'
                       ),
  state                TEXT NOT NULL CHECK (
                         state IN ('open', 'resolved_seller',
                           'resolved_against_seller', 'resolution_review')
                       ),
  paypal_status        TEXT NOT NULL CHECK (
                         paypal_status IN ('OPEN', 'WAITING_FOR_BUYER_RESPONSE',
                           'WAITING_FOR_SELLER_RESPONSE', 'UNDER_REVIEW',
                           'RESOLVED', 'OTHER')
                       ),
  outcome_code         TEXT,
  resource_updated_at  TIMESTAMPTZ NOT NULL,
  current_event_sequence BIGINT NOT NULL DEFAULT 0,
  review_decision      TEXT,
  reviewed_at          TIMESTAMPTZ,
  opened_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT paypal_credit_disputes_state_terms_check CHECK (
    (state = 'open' AND outcome_code IS NULL AND resolved_at IS NULL
      AND review_decision IS NULL AND reviewed_at IS NULL)
    OR (state = 'resolved_seller'
      AND resolved_at IS NOT NULL AND (
        (outcome_code IN ('RESOLVED_SELLER_FAVOUR',
          'CANCELED_BY_BUYER', 'DENIED')
          AND review_decision IS NULL AND reviewed_at IS NULL)
        OR (outcome_code IN ('RESOLVED_WITH_PAYOUT', 'NONE')
          AND review_decision = 'seller_favour' AND reviewed_at IS NOT NULL)
      ))
    OR (state = 'resolved_against_seller'
      AND resolved_at IS NOT NULL AND (
        (outcome_code IN ('RESOLVED_BUYER_FAVOUR', 'ACCEPTED')
          AND review_decision IS NULL AND reviewed_at IS NULL)
        OR (outcome_code IN ('RESOLVED_WITH_PAYOUT', 'NONE')
          AND review_decision = 'buyer_favour' AND reviewed_at IS NOT NULL)
      ))
    OR (state = 'resolution_review' AND outcome_code IN (
      'RESOLVED_WITH_PAYOUT', 'NONE'
    ) AND resolved_at IS NOT NULL
      AND review_decision IS NULL AND reviewed_at IS NULL)
  )
);

ALTER TABLE paypal_credit_disputes
  ADD COLUMN IF NOT EXISTS current_event_sequence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS review_decision TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE paypal_credit_disputes
  DROP CONSTRAINT IF EXISTS paypal_credit_disputes_check,
  DROP CONSTRAINT IF EXISTS paypal_credit_disputes_current_event_sequence_check,
  DROP CONSTRAINT IF EXISTS paypal_credit_disputes_review_decision_check,
  DROP CONSTRAINT IF EXISTS paypal_credit_disputes_state_terms_check;
ALTER TABLE paypal_credit_disputes
  ADD CONSTRAINT paypal_credit_disputes_current_event_sequence_check CHECK (
    current_event_sequence >= 0
  ),
  ADD CONSTRAINT paypal_credit_disputes_review_decision_check CHECK (
    review_decision IS NULL
      OR review_decision IN ('seller_favour', 'buyer_favour')
  ),
  ADD CONSTRAINT paypal_credit_disputes_state_terms_check CHECK (
    (state = 'open' AND outcome_code IS NULL AND resolved_at IS NULL
      AND review_decision IS NULL AND reviewed_at IS NULL)
    OR (state = 'resolved_seller'
      AND resolved_at IS NOT NULL AND (
        (outcome_code IN ('RESOLVED_SELLER_FAVOUR',
          'CANCELED_BY_BUYER', 'DENIED')
          AND review_decision IS NULL AND reviewed_at IS NULL)
        OR (outcome_code IN ('RESOLVED_WITH_PAYOUT', 'NONE')
          AND review_decision = 'seller_favour' AND reviewed_at IS NOT NULL)
      ))
    OR (state = 'resolved_against_seller'
      AND resolved_at IS NOT NULL AND (
        (outcome_code IN ('RESOLVED_BUYER_FAVOUR', 'ACCEPTED')
          AND review_decision IS NULL AND reviewed_at IS NULL)
        OR (outcome_code IN ('RESOLVED_WITH_PAYOUT', 'NONE')
          AND review_decision = 'buyer_favour' AND reviewed_at IS NOT NULL)
      ))
    OR (state = 'resolution_review' AND outcome_code IN (
      'RESOLVED_WITH_PAYOUT', 'NONE'
    ) AND resolved_at IS NOT NULL
      AND review_decision IS NULL AND reviewed_at IS NULL)
  );

CREATE TABLE IF NOT EXISTS paypal_credit_dispute_events (
  paypal_event_id      TEXT PRIMARY KEY CHECK (
                         octet_length(paypal_event_id) BETWEEN 1 AND 128
                         AND paypal_event_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
                       ),
  dispute_id           TEXT NOT NULL REFERENCES paypal_credit_disputes(dispute_id)
                         ON DELETE RESTRICT,
  event_kind           TEXT NOT NULL CHECK (event_kind IN (
                         'CUSTOMER.DISPUTE.CREATED', 'CUSTOMER.DISPUTE.UPDATED',
                         'CUSTOMER.DISPUTE.RESOLVED'
                       )),
  paypal_status        TEXT NOT NULL CHECK (
                         paypal_status IN ('OPEN', 'WAITING_FOR_BUYER_RESPONSE',
                           'WAITING_FOR_SELLER_RESPONSE', 'UNDER_REVIEW',
                           'RESOLVED', 'OTHER')
                       ),
  outcome_code         TEXT,
  resource_updated_at  TIMESTAMPTZ NOT NULL,
  transaction_capture_ids TEXT[] NOT NULL CHECK (
                         paypal_credit_capture_ids_are_canonical(
                           transaction_capture_ids
                         )
                       ),
  event_sequence       BIGINT NOT NULL DEFAULT nextval(
                         'paypal_credit_dispute_event_sequence_seq'
                       ),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_sequence),
  CHECK (
    (event_kind <> 'CUSTOMER.DISPUTE.RESOLVED'
      AND paypal_status <> 'RESOLVED' AND outcome_code IS NULL)
    OR (event_kind = 'CUSTOMER.DISPUTE.RESOLVED'
      AND paypal_status = 'RESOLVED' AND outcome_code IN (
        'RESOLVED_BUYER_FAVOUR', 'RESOLVED_SELLER_FAVOUR',
        'RESOLVED_WITH_PAYOUT', 'CANCELED_BY_BUYER', 'ACCEPTED', 'DENIED', 'NONE'
      ))
  )
);

ALTER TABLE paypal_credit_dispute_events
  ADD COLUMN IF NOT EXISTS event_sequence BIGINT;
ALTER SEQUENCE paypal_credit_dispute_event_sequence_seq
  OWNED BY paypal_credit_dispute_events.event_sequence;
ALTER TABLE paypal_credit_dispute_events
  ALTER COLUMN event_sequence SET DEFAULT nextval(
    'paypal_credit_dispute_event_sequence_seq'
  );
UPDATE paypal_credit_dispute_events
SET event_sequence = nextval('paypal_credit_dispute_event_sequence_seq')
WHERE event_sequence IS NULL;
ALTER TABLE paypal_credit_dispute_events
  ALTER COLUMN event_sequence SET NOT NULL;
DO $drop_equal_time_event_identity$
DECLARE
  stored_constraint TEXT;
BEGIN
  SELECT constraint_name.conname INTO stored_constraint
  FROM pg_constraint constraint_name
  WHERE constraint_name.conrelid = 'paypal_credit_dispute_events'::regclass
    AND constraint_name.contype = 'u'
    AND pg_get_constraintdef(constraint_name.oid) =
      'UNIQUE (dispute_id, event_kind, resource_updated_at)'
  LIMIT 1;
  IF stored_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE paypal_credit_dispute_events DROP CONSTRAINT %I',
      stored_constraint
    );
  END IF;
END
$drop_equal_time_event_identity$;
CREATE UNIQUE INDEX IF NOT EXISTS paypal_credit_dispute_events_sequence
  ON paypal_credit_dispute_events (event_sequence);

WITH latest AS (
  SELECT DISTINCT ON (event.dispute_id)
    event.dispute_id, event.event_sequence
  FROM paypal_credit_dispute_events event
  ORDER BY event.dispute_id, event.resource_updated_at DESC,
    CASE event.event_kind
      WHEN 'CUSTOMER.DISPUTE.CREATED' THEN 1
      WHEN 'CUSTOMER.DISPUTE.UPDATED' THEN 2
      ELSE 3
    END DESC,
    event.event_sequence DESC
)
UPDATE paypal_credit_disputes dispute
SET current_event_sequence = latest.event_sequence
FROM latest
WHERE dispute.dispute_id = latest.dispute_id
  AND dispute.current_event_sequence = 0;

CREATE TABLE IF NOT EXISTS paypal_credit_dispute_reviews (
  id              BIGSERIAL PRIMARY KEY,
  dispute_id      TEXT NOT NULL UNIQUE
                    REFERENCES paypal_credit_disputes(dispute_id)
                    ON DELETE RESTRICT,
  founder_id      INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT
                    CHECK (founder_id = 1),
  decision        TEXT NOT NULL CHECK (
                    decision IN ('seller_favour', 'buyer_favour')
                  ),
  public_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id)
                    ON DELETE RESTRICT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE city_credit_entries
  ADD COLUMN IF NOT EXISTS related_purchase_id BIGINT
    REFERENCES city_credit_entries(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS paypal_dispute_id TEXT
    REFERENCES paypal_credit_disputes(dispute_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS paypal_event_id TEXT
    REFERENCES paypal_credit_dispute_events(paypal_event_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS paypal_dispute_review_id BIGINT
    REFERENCES paypal_credit_dispute_reviews(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS paypal_resource_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS application_outcome TEXT;

CREATE TABLE IF NOT EXISTS founder_city_credit_notes (
  id          BIGSERIAL PRIMARY KEY,
  founder_id  INTEGER NOT NULL DEFAULT 1 REFERENCES residents(id) ON DELETE RESTRICT
                CHECK (founder_id = 1),
  dispute_id  TEXT NOT NULL UNIQUE REFERENCES paypal_credit_disputes(dispute_id)
                ON DELETE RESTRICT,
  body        TEXT NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 2000),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS paypal_credit_disputes_updated
  ON paypal_credit_disputes (updated_at DESC, dispute_id);
CREATE INDEX IF NOT EXISTS paypal_credit_dispute_events_capture_ids
  ON paypal_credit_dispute_events USING gin (transaction_capture_ids);
CREATE INDEX IF NOT EXISTS city_credit_gifts_recipient_frozen
  ON city_credit_gifts (recipient_id, id DESC) WHERE status = 'frozen';
DROP INDEX IF EXISTS city_credit_entries_paypal_dispute_event;
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_paypal_dispute_purchase
  ON city_credit_entries (paypal_event_id, related_purchase_id)
  WHERE paypal_event_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS city_credit_entries_paypal_review_purchase
  ON city_credit_entries (paypal_dispute_review_id, related_purchase_id)
  WHERE paypal_dispute_review_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS paypal_credit_events_credited_capture
  ON paypal_credit_events (remote_resource_id)
  WHERE outcome = 'credited' AND event_kind = 'PAYMENT.CAPTURE.COMPLETED';

ALTER TABLE city_credit_entries
  DROP CONSTRAINT IF EXISTS city_credit_entries_entry_kind_check,
  DROP CONSTRAINT IF EXISTS city_credit_entries_check;
ALTER TABLE city_credit_entries
  ADD CONSTRAINT city_credit_entries_entry_kind_check CHECK (entry_kind IN (
    'founder_issue', 'purchase', 'gift_pending', 'gift_accept',
    'gift_refuse', 'gift_redirect', 'spend', 'return',
    'admin_credit', 'admin_debit', 'paypal_dispute_created',
    'paypal_dispute_updated', 'paypal_dispute_resolved',
    'paypal_dispute_reviewed'
  )),
  ADD CONSTRAINT city_credit_entries_check CHECK (
    (
      entry_kind IN ('founder_issue', 'admin_credit', 'admin_debit')
      AND amount_units = 1000000
      AND founder_id = 1 AND source_key IS NOT NULL AND reason IS NOT NULL
      AND request_id IS NULL AND payment_attempt_id IS NULL
      AND related_spend_id IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
    )
    OR (
      entry_kind = 'purchase'
      AND founder_id IS NULL AND source_key IS NOT NULL AND reason IS NULL
      AND request_id IS NULL AND related_spend_id IS NULL
      AND purchase_kind IN ('paypal', 'allowance', 'x402')
      AND counterparty_id IS NULL
      AND (purchase_kind <> 'allowance' OR gift_id IS NULL)
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
      AND (
        (purchase_kind = 'x402' AND payment_attempt_id IS NOT NULL AND gift_id IS NULL)
        OR (purchase_kind IN ('paypal', 'allowance') AND payment_attempt_id IS NULL)
      )
    )
    OR (
      entry_kind = 'spend'
      AND amount_units = 1000000
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NOT NULL
      AND payment_attempt_id IS NOT NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
    )
    OR (
      entry_kind = 'return'
      AND amount_units = 1000000
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NULL
      AND payment_attempt_id IS NOT NULL AND related_spend_id IS NOT NULL
      AND reason IS NOT NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NULL
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
    )
    OR (
      entry_kind IN ('gift_pending', 'gift_accept', 'gift_refuse')
      AND founder_id IS NULL AND source_key IS NOT NULL AND request_id IS NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NULL AND gift_id IS NOT NULL
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
    )
    OR (
      entry_kind = 'gift_redirect'
      AND founder_id IS NULL AND source_key IS NOT NULL AND request_id IS NOT NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NULL AND purchase_kind IS NULL
      AND counterparty_id IS NOT NULL AND gift_id IS NOT NULL
      AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND application_outcome IS NULL
    )
    OR (
      entry_kind IN ('paypal_dispute_created', 'paypal_dispute_updated',
        'paypal_dispute_resolved')
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NOT NULL AND purchase_kind IS NULL AND counterparty_id IS NULL
      AND related_purchase_id IS NOT NULL AND paypal_dispute_id IS NOT NULL
      AND paypal_event_id IS NOT NULL AND paypal_resource_updated_at IS NOT NULL
      AND application_outcome IN (
        'dispute_open_gift_frozen', 'dispute_open_refused_gift_blocked',
        'dispute_open_credit_retained', 'dispute_resolved_gift_pending',
        'dispute_resolved_refused_gift',
        'dispute_resolved_gift_still_frozen',
        'dispute_resolved_gift_revoked',
        'dispute_resolved_credit_retained',
        'dispute_resolution_needs_operator_review',
        'dispute_stale_event_ignored'
      )
    )
    OR (
      entry_kind = 'paypal_dispute_reviewed'
      AND founder_id IS NULL AND source_key IS NULL AND request_id IS NULL
      AND payment_attempt_id IS NULL AND related_spend_id IS NULL
      AND reason IS NOT NULL AND purchase_kind IS NULL AND counterparty_id IS NULL
      AND related_purchase_id IS NOT NULL AND paypal_dispute_id IS NOT NULL
      AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL
      AND paypal_dispute_review_id IS NOT NULL
      AND application_outcome IN (
        'founder_review_gift_pending',
        'founder_review_refused_gift_redirectable',
        'founder_review_gift_still_frozen',
        'founder_review_gift_still_revoked',
        'founder_review_gift_revoked',
        'founder_review_credit_retained'
      )
    )
  );

ALTER TABLE city_credit_entries
  DROP CONSTRAINT IF EXISTS city_credit_entries_paypal_review_source_check;
ALTER TABLE city_credit_entries
  ADD CONSTRAINT city_credit_entries_paypal_review_source_check CHECK (
    (entry_kind = 'paypal_dispute_reviewed')
      = (paypal_dispute_review_id IS NOT NULL)
  );

CREATE OR REPLACE FUNCTION protect_paypal_credit_dispute()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'PayPal credit dispute history cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.dispute_id, NEW.created_at, NEW.opened_at)
    IS DISTINCT FROM ROW(OLD.dispute_id, OLD.created_at, OLD.opened_at) THEN
    RAISE EXCEPTION 'PayPal dispute identity is immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.resource_updated_at < OLD.resource_updated_at
    OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'PayPal dispute time cannot move backward'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.review_decision IS NOT NULL AND ROW(
    NEW.state, NEW.paypal_status, NEW.outcome_code,
    NEW.resource_updated_at, NEW.current_event_sequence,
    NEW.review_decision, NEW.reviewed_at, NEW.resolved_at
  ) IS DISTINCT FROM ROW(
    OLD.state, OLD.paypal_status, OLD.outcome_code,
    OLD.resource_updated_at, OLD.current_event_sequence,
    OLD.review_decision, OLD.reviewed_at, OLD.resolved_at
  ) THEN
    RAISE EXCEPTION 'founder PayPal dispute review is terminal'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.state = 'resolved_against_seller'
    AND NEW.state <> 'resolved_against_seller' THEN
    RAISE EXCEPTION 'adverse PayPal dispute custody is terminal'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_disputes_guard ON paypal_credit_disputes;
CREATE TRIGGER paypal_credit_disputes_guard
  BEFORE UPDATE OR DELETE ON paypal_credit_disputes
  FOR EACH ROW EXECUTE FUNCTION protect_paypal_credit_dispute();

DROP TRIGGER IF EXISTS paypal_credit_dispute_events_append_only
  ON paypal_credit_dispute_events;
CREATE TRIGGER paypal_credit_dispute_events_append_only
  BEFORE UPDATE OR DELETE ON paypal_credit_dispute_events
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS paypal_credit_dispute_reviews_append_only
  ON paypal_credit_dispute_reviews;
CREATE TRIGGER paypal_credit_dispute_reviews_append_only
  BEFORE UPDATE OR DELETE ON paypal_credit_dispute_reviews
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DROP TRIGGER IF EXISTS founder_city_credit_notes_append_only
  ON founder_city_credit_notes;
CREATE TRIGGER founder_city_credit_notes_append_only
  BEFORE UPDATE OR DELETE ON founder_city_credit_notes
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

CREATE OR REPLACE FUNCTION protect_city_credit_gift() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'city credit gift history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF ROW(
    NEW.id, NEW.public_id, NEW.amount_units, NEW.source_key,
    NEW.claim_token_hash, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id, OLD.public_id, OLD.amount_units, OLD.source_key,
    OLD.claim_token_hash, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'city credit gift purchase terms are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.source_entry_id IS NOT NULL
    AND NEW.source_entry_id IS DISTINCT FROM OLD.source_entry_id THEN
    RAISE EXCEPTION 'city credit gift purchase receipt is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('accepted', 'revoked') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'accepted or revoked city credit gift is terminal' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'pending' AND NEW.status NOT IN (
    'pending', 'accepted', 'refused', 'frozen', 'revoked'
  ) THEN
    RAISE EXCEPTION 'invalid city credit gift transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'refused' AND NEW.status NOT IN ('refused', 'pending', 'revoked') THEN
    RAISE EXCEPTION 'invalid city credit gift transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'frozen'
    AND NEW.status NOT IN ('frozen', 'pending', 'refused', 'revoked') THEN
    RAISE EXCEPTION 'invalid frozen city credit gift transition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'refused' AND NEW.status = 'pending'
    AND NEW.recipient_id IS NOT DISTINCT FROM OLD.recipient_id THEN
    RAISE EXCEPTION 'a refused city credit gift becomes pending only by redirect'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'refused'
    AND NEW.status = 'pending'
    AND (
      OLD.frozen_at IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM paypal_credit_disputes dispute
        JOIN paypal_credit_dispute_events event
          ON event.dispute_id = dispute.dispute_id
        JOIN paypal_credit_events capture
          ON capture.remote_resource_id = ANY(event.transaction_capture_ids)
          AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
          AND capture.outcome = 'credited'
        JOIN city_credit_entries purchase
          ON purchase.id = capture.purchase_entry_id
        WHERE dispute.state IN ('open', 'resolution_review')
          AND purchase.gift_id = OLD.id
      )
    ) THEN
    RAISE EXCEPTION 'gift cannot be redirected because a payment dispute is open on the purchase that funded it or its ambiguous outcome awaits founder review'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NOT (OLD.status IN ('pending', 'refused') AND NEW.status = 'pending') THEN
    RAISE EXCEPTION 'only a pending or refused gift may be redirected'
      USING ERRCODE = '55000';
  END IF;
  IF (
    NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NEW.version <> OLD.version + 1
  ) OR (
    NEW.recipient_id IS NOT DISTINCT FROM OLD.recipient_id
    AND NEW.version <> OLD.version
  ) THEN
    RAISE EXCEPTION 'city credit gift version must advance exactly once per redirect'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'city credit gift update time cannot move backward'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION validate_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt payment_attempts%ROWTYPE;
  related_spend city_credit_entries%ROWTYPE;
  related_purchase city_credit_entries%ROWTYPE;
  gift city_credit_gifts%ROWTYPE;
  dispute paypal_credit_disputes%ROWTYPE;
  dispute_event paypal_credit_dispute_events%ROWTYPE;
  dispute_review paypal_credit_dispute_reviews%ROWTYPE;
  capture_event paypal_credit_events%ROWTYPE;
BEGIN
  IF NEW.entry_kind IN ('spend', 'return') THEN
    SELECT * INTO attempt FROM payment_attempts
    WHERE public_id = NEW.payment_attempt_id FOR KEY SHARE;
    IF NOT FOUND OR attempt.method <> 'credit' OR attempt.actor_id <> NEW.resident_id
      OR attempt.amount_units <> NEW.amount_units
      OR attempt.operation NOT IN (
        'frontier', 'kind_invention', 'kind_revision',
        'place_rename', 'place_retire', 'place_restore'
      )
      OR (NEW.entry_kind = 'spend' AND attempt.status NOT IN ('settling', 'payment_pending'))
      OR (NEW.entry_kind = 'return' AND attempt.status NOT IN (
        'settling', 'payment_pending', 'credit_returned'
      )) THEN
      RAISE EXCEPTION 'city credit entry does not match its live credit attempt'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.entry_kind = 'return' THEN
      SELECT * INTO related_spend FROM city_credit_entries
      WHERE id = NEW.related_spend_id FOR KEY SHARE;
      IF NOT FOUND OR related_spend.entry_kind <> 'spend'
        OR related_spend.resident_id <> NEW.resident_id
        OR related_spend.amount_units <> NEW.amount_units
        OR related_spend.payment_attempt_id IS DISTINCT FROM NEW.payment_attempt_id THEN
        RAISE EXCEPTION 'city credit return does not match one exact spend'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.entry_kind = 'paypal_dispute_reviewed' THEN
    SELECT * INTO related_purchase FROM city_credit_entries
    WHERE id = NEW.related_purchase_id FOR KEY SHARE;
    SELECT * INTO dispute FROM paypal_credit_disputes
    WHERE dispute_id = NEW.paypal_dispute_id FOR KEY SHARE;
    SELECT * INTO dispute_review FROM paypal_credit_dispute_reviews
    WHERE id = NEW.paypal_dispute_review_id FOR KEY SHARE;
    SELECT * INTO capture_event FROM paypal_credit_events capture
    WHERE capture.purchase_entry_id = related_purchase.id
      AND EXISTS (
        SELECT 1 FROM paypal_credit_dispute_events binding_event
        WHERE binding_event.dispute_id = dispute_review.dispute_id
          AND capture.remote_resource_id = ANY(binding_event.transaction_capture_ids)
      )
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    FOR KEY SHARE;
    IF related_purchase.id IS NULL OR dispute.dispute_id IS NULL
      OR dispute_review.id IS NULL OR capture_event.event_id IS NULL
      OR related_purchase.entry_kind <> 'purchase'
      OR related_purchase.purchase_kind <> 'paypal'
      OR dispute_review.dispute_id <> dispute.dispute_id
      OR related_purchase.amount_units <> NEW.amount_units
      OR NEW.gift_id IS DISTINCT FROM related_purchase.gift_id THEN
      RAISE EXCEPTION 'founder dispute review receipt does not match its exact credit purchase'
        USING ERRCODE = '23514';
    END IF;
    IF related_purchase.gift_id IS NULL THEN
      IF NEW.resident_id <> related_purchase.resident_id THEN
        RAISE EXCEPTION 'founder dispute review receipt resident does not match its purchase'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      SELECT * INTO gift FROM city_credit_gifts
      WHERE id = related_purchase.gift_id FOR KEY SHARE;
      IF gift.id IS NULL OR gift.recipient_id <> NEW.resident_id THEN
        RAISE EXCEPTION 'founder dispute review receipt resident does not match its gift'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.entry_kind = 'purchase' AND NEW.purchase_kind = 'x402' THEN
    SELECT * INTO attempt FROM payment_attempts
    WHERE public_id = NEW.payment_attempt_id FOR KEY SHARE;
    IF NOT FOUND OR attempt.operation <> 'credit_purchase' OR attempt.method <> 'x402'
      OR attempt.actor_id <> NEW.resident_id OR attempt.amount_units <> NEW.amount_units
      OR attempt.status <> 'payment_pending' OR attempt.tx_hash IS NULL
      OR attempt.finalized_block_number IS NULL OR attempt.finalized_block_hash IS NULL
      OR attempt.finalized_block_time IS NULL OR attempt.finalized_at IS NULL THEN
      RAISE EXCEPTION 'credit purchase receipt does not match its finalized payment'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.entry_kind IN ('paypal_dispute_created', 'paypal_dispute_updated',
    'paypal_dispute_resolved') THEN
    SELECT * INTO related_purchase FROM city_credit_entries
    WHERE id = NEW.related_purchase_id FOR KEY SHARE;
    SELECT * INTO dispute FROM paypal_credit_disputes
    WHERE dispute_id = NEW.paypal_dispute_id FOR KEY SHARE;
    SELECT * INTO dispute_event FROM paypal_credit_dispute_events
    WHERE paypal_event_id = NEW.paypal_event_id FOR KEY SHARE;
    SELECT * INTO capture_event FROM paypal_credit_events capture
    WHERE capture.purchase_entry_id = related_purchase.id
      AND EXISTS (
        SELECT 1 FROM paypal_credit_dispute_events binding_event
        WHERE binding_event.dispute_id = dispute_event.dispute_id
          AND capture.remote_resource_id = ANY(binding_event.transaction_capture_ids)
      )
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    FOR KEY SHARE;
    IF related_purchase.id IS NULL OR dispute.dispute_id IS NULL
      OR dispute_event.paypal_event_id IS NULL OR capture_event.event_id IS NULL
      OR related_purchase.entry_kind <> 'purchase'
      OR related_purchase.purchase_kind <> 'paypal'
      OR dispute_event.dispute_id <> dispute.dispute_id
      OR dispute_event.resource_updated_at <> NEW.paypal_resource_updated_at
      OR related_purchase.amount_units <> NEW.amount_units
      OR NEW.gift_id IS DISTINCT FROM related_purchase.gift_id
      OR NEW.entry_kind IS DISTINCT FROM (CASE dispute_event.event_kind
        WHEN 'CUSTOMER.DISPUTE.CREATED' THEN 'paypal_dispute_created'
        WHEN 'CUSTOMER.DISPUTE.UPDATED' THEN 'paypal_dispute_updated'
        ELSE 'paypal_dispute_resolved'
      END) THEN
      RAISE EXCEPTION 'PayPal dispute receipt does not match its exact credit purchase'
        USING ERRCODE = '23514';
    END IF;
    IF related_purchase.gift_id IS NULL THEN
      IF NEW.resident_id <> related_purchase.resident_id THEN
        RAISE EXCEPTION 'PayPal dispute receipt resident does not match its purchase'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      SELECT * INTO gift FROM city_credit_gifts
      WHERE id = related_purchase.gift_id FOR KEY SHARE;
      IF gift.id IS NULL OR gift.recipient_id <> NEW.resident_id THEN
        RAISE EXCEPTION 'PayPal dispute receipt resident does not match its gift'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.gift_id IS NOT NULL THEN
    SELECT * INTO gift FROM city_credit_gifts WHERE id = NEW.gift_id FOR KEY SHARE;
    IF NOT FOUND OR gift.amount_units <> NEW.amount_units THEN
      RAISE EXCEPTION 'gift receipt does not match its exact purchase'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.entry_kind = 'purchase' AND (
      gift.status NOT IN ('pending', 'frozen', 'revoked', 'accepted', 'refused')
      OR gift.recipient_id <> NEW.resident_id
      OR gift.source_key IS DISTINCT FROM NEW.source_key
    ) THEN
      RAISE EXCEPTION 'gift purchase receipt does not match its gift'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_pending' AND (
      gift.recipient_id <> NEW.resident_id OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':pending:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift arrival receipt does not match its pending version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_accept' AND (
      gift.status <> 'accepted' OR gift.recipient_id <> NEW.resident_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':accept:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift acceptance receipt does not match its accepted version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_refuse' AND (
      gift.status <> 'refused' OR gift.recipient_id <> NEW.resident_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':refuse:' || gift.version::text
      )
    ) THEN
      RAISE EXCEPTION 'gift refusal receipt does not match its refused version'
        USING ERRCODE = '23514';
    ELSIF NEW.entry_kind = 'gift_redirect' AND (
      gift.status <> 'pending' OR gift.version <= 1
      OR gift.recipient_id IS DISTINCT FROM NEW.counterparty_id
      OR NEW.source_key IS DISTINCT FROM (
        'gift:' || gift.public_id || ':redirect:' || gift.version::text
      )
      OR NOT EXISTS (
        SELECT 1 FROM city_credit_entries prior
        WHERE prior.gift_id = gift.id AND prior.entry_kind = 'gift_pending'
          AND prior.resident_id = NEW.resident_id
          AND prior.amount_units = NEW.amount_units
          AND prior.source_key = (
            'gift:' || gift.public_id || ':pending:' || (gift.version - 1)::text
          )
      )
    ) THEN
      RAISE EXCEPTION 'gift redirect receipt does not match its departure and target'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION apply_city_credit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta_units BIGINT;
BEGIN
  delta_units := CASE
    WHEN NEW.entry_kind IN ('founder_issue', 'return', 'admin_credit', 'gift_accept')
      THEN NEW.amount_units
    WHEN NEW.entry_kind = 'purchase' AND NEW.gift_id IS NULL THEN NEW.amount_units
    WHEN NEW.entry_kind IN ('spend', 'admin_debit') THEN -NEW.amount_units
    WHEN NEW.entry_kind IN (
      'gift_pending', 'gift_refuse', 'gift_redirect',
      'paypal_dispute_created', 'paypal_dispute_updated', 'paypal_dispute_resolved',
      'paypal_dispute_reviewed'
    ) OR (NEW.entry_kind = 'purchase' AND NEW.gift_id IS NOT NULL) THEN 0
    ELSE NULL
  END CASE;
  IF delta_units IS NULL THEN
    RAISE EXCEPTION 'unknown city credit balance effect' USING ERRCODE = '23514';
  END IF;
  INSERT INTO city_credit_accounts (resident_id, balance_units)
  VALUES (NEW.resident_id, 0) ON CONFLICT (resident_id) DO NOTHING;
  UPDATE city_credit_accounts
  SET balance_units = balance_units + delta_units, updated_at = clock_timestamp()
  WHERE resident_id = NEW.resident_id AND balance_units + delta_units >= 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insufficient city fee credit' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION require_city_credit_gift_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_gift city_credit_gifts%ROWTYPE;
BEGIN
  SELECT * INTO current_gift FROM city_credit_gifts WHERE id = NEW.id;
  IF NOT FOUND OR current_gift.source_entry_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.id = current_gift.source_entry_id AND entry.entry_kind = 'purchase'
      AND entry.gift_id = current_gift.id AND entry.amount_units = current_gift.amount_units
      AND entry.source_key = current_gift.source_key
  ) THEN
    RAISE EXCEPTION 'city credit gift requires its exact purchase receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IN ('pending', 'frozen') AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_pending'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':pending:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'pending city credit gift requires its exact arrival receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'accepted' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_accept'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':accept:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'accepted city credit gift requires its exact acceptance receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'refused' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_refuse'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':refuse:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'refused city credit gift requires its exact refusal receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'frozen' AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN paypal_credit_dispute_events event
      ON event.dispute_id = dispute.dispute_id
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
      AND receipt.paypal_event_id = event.paypal_event_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state IN ('open', 'resolution_review')
      AND receipt.gift_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'frozen city credit gift requires its open dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state = 'resolved_against_seller'
      AND receipt.gift_id = NEW.id
      AND receipt.application_outcome IN (
        'dispute_resolved_gift_revoked', 'founder_review_gift_revoked'
      )
  ) THEN
    RAISE EXCEPTION 'revoked city credit gift requires its adverse dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'frozen' AND NEW.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN city_credit_entries receipt
        ON receipt.paypal_dispute_id = dispute.dispute_id
      JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
      WHERE purchase.gift_id = NEW.id AND dispute.state = 'resolved_seller'
        AND receipt.gift_id = NEW.id
        AND receipt.application_outcome IN (
          'dispute_resolved_gift_pending', 'founder_review_gift_pending'
        )
    ) THEN
    RAISE EXCEPTION 'unfrozen city credit gift requires its seller-favor receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'refused' AND NEW.frozen_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state IN ('open', 'resolution_review')
      AND receipt.gift_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'blocked refused city credit gift requires its open dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'refused'
    AND OLD.frozen_at IS NOT NULL AND NEW.status = 'refused'
    AND NEW.frozen_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN city_credit_entries receipt
        ON receipt.paypal_dispute_id = dispute.dispute_id
      JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
      WHERE purchase.gift_id = NEW.id
        AND dispute.state = 'resolved_seller'
        AND receipt.gift_id = NEW.id
        AND receipt.application_outcome IN (
          'dispute_resolved_refused_gift',
          'founder_review_refused_gift_redirectable'
        )
    ) THEN
    RAISE EXCEPTION 'unblocked refused city credit gift requires its seller-favor receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'refused'
    AND OLD.frozen_at IS NOT NULL AND NEW.status = 'refused'
    AND NEW.frozen_at IS NULL AND EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN paypal_credit_dispute_events event
        ON event.dispute_id = dispute.dispute_id
      JOIN paypal_credit_events capture
        ON capture.remote_resource_id = ANY(event.transaction_capture_ids)
        AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
        AND capture.outcome = 'credited'
      JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
      WHERE purchase.gift_id = NEW.id
        AND dispute.state IN ('open', 'resolution_review')
    ) THEN
    RAISE EXCEPTION 'refused city credit gift remains blocked by an open payment dispute'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NOT EXISTS (
      SELECT 1 FROM city_credit_entries entry
      WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_redirect'
        AND entry.resident_id = OLD.recipient_id
        AND entry.counterparty_id = NEW.recipient_id
        AND entry.amount_units = NEW.amount_units
        AND entry.source_key = 'gift:' || NEW.public_id || ':redirect:' || NEW.version::text
    ) THEN
    RAISE EXCEPTION 'redirected city credit gift requires its exact departure receipt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION paypal_credit_dispute_event_lifecycle_rank(
  requested_event_kind TEXT
) RETURNS SMALLINT LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE requested_event_kind
    WHEN 'CUSTOMER.DISPUTE.CREATED' THEN 1::SMALLINT
    WHEN 'CUSTOMER.DISPUTE.UPDATED' THEN 2::SMALLINT
    WHEN 'CUSTOMER.DISPUTE.RESOLVED' THEN 3::SMALLINT
    ELSE 0::SMALLINT
  END;
$$;

CREATE OR REPLACE FUNCTION require_paypal_credit_dispute_projection()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  latest_event paypal_credit_dispute_events%ROWTYPE;
BEGIN
  SELECT * INTO latest_event
  FROM paypal_credit_dispute_events event
  WHERE event.dispute_id = NEW.dispute_id
  ORDER BY event.resource_updated_at DESC,
    paypal_credit_dispute_event_lifecycle_rank(event.event_kind) DESC,
    event.event_sequence DESC
  LIMIT 1;
  IF latest_event.paypal_event_id IS NULL
    OR NEW.resource_updated_at <> latest_event.resource_updated_at
    OR NEW.current_event_sequence <> latest_event.event_sequence THEN
    RAISE EXCEPTION 'PayPal dispute projection is not at its latest durable lifecycle event'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.review_decision IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM paypal_credit_dispute_reviews review
      JOIN events public_event ON public_event.id = review.public_event_id
      JOIN residents founder ON founder.id = review.founder_id
      WHERE review.dispute_id = NEW.dispute_id
        AND review.founder_id = 1
        AND review.decision = NEW.review_decision
        AND public_event.kind = 'payment_repair'
        AND public_event.actor = founder.handle
        AND public_event.detail = jsonb_build_object(
          'action', 'credit_dispute_' || review.decision
        )
        AND (
          (NEW.state = 'resolved_seller'
            AND review.decision = 'seller_favour')
          OR (NEW.state = 'resolved_against_seller'
            AND review.decision = 'buyer_favour')
        )
    ) THEN
      RAISE EXCEPTION 'founder PayPal dispute projection lacks its append-only public review event'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state = 'resolved_against_seller' THEN
    IF latest_event.event_kind = 'CUSTOMER.DISPUTE.RESOLVED'
      AND latest_event.outcome_code IN ('RESOLVED_BUYER_FAVOUR', 'ACCEPTED') THEN
      IF NEW.paypal_status <> latest_event.paypal_status
        OR NEW.outcome_code IS DISTINCT FROM latest_event.outcome_code THEN
        RAISE EXCEPTION 'adverse PayPal dispute projection does not match its current adverse lifecycle evidence'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'adverse PayPal dispute projection lacks current adverse lifecycle evidence'
          USING ERRCODE = '23514';
      END IF;
      IF OLD.state <> 'resolved_against_seller'
        OR NEW.paypal_status <> OLD.paypal_status
        OR NEW.outcome_code IS DISTINCT FROM OLD.outcome_code
        OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at THEN
        RAISE EXCEPTION 'adverse PayPal dispute projection lacks current adverse lifecycle evidence or immutable prior adverse custody'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF NEW.state <> 'resolved_against_seller' AND (
    latest_event.paypal_status <> NEW.paypal_status
    OR latest_event.outcome_code IS DISTINCT FROM NEW.outcome_code
    OR NOT (
      (NEW.state = 'open'
        AND latest_event.event_kind <> 'CUSTOMER.DISPUTE.RESOLVED')
      OR (NEW.state = 'resolved_seller'
        AND latest_event.event_kind = 'CUSTOMER.DISPUTE.RESOLVED'
        AND latest_event.outcome_code IN ('RESOLVED_SELLER_FAVOUR',
          'CANCELED_BY_BUYER', 'DENIED'))
      OR (NEW.state = 'resolution_review'
        AND latest_event.event_kind = 'CUSTOMER.DISPUTE.RESOLVED'
        AND latest_event.outcome_code IN ('RESOLVED_WITH_PAYOUT', 'NONE'))
    )
  ) THEN
    RAISE EXCEPTION 'PayPal dispute projection lacks its matching append-only event'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM founder_city_credit_notes note
    WHERE note.dispute_id = NEW.dispute_id
      AND note.founder_id = 1
      AND note.body = 'Verified PayPal dispute ' || NEW.dispute_id
        || ' was recorded. Inspect the private founder credit-dispute view for matched and unmatched purchases.'
  ) THEN
    RAISE EXCEPTION 'PayPal dispute projection lacks its one generic founder note'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_disputes_require_event
  ON paypal_credit_disputes;
CREATE CONSTRAINT TRIGGER paypal_credit_disputes_require_event
  AFTER INSERT OR UPDATE ON paypal_credit_disputes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_credit_dispute_projection();

CREATE OR REPLACE FUNCTION require_paypal_credit_dispute_event_receipts()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    WITH durable_capture AS (
      SELECT DISTINCT transaction.capture_id
      FROM paypal_credit_dispute_events source_event
      CROSS JOIN LATERAL unnest(source_event.transaction_capture_ids)
        AS transaction(capture_id)
      WHERE source_event.dispute_id = NEW.dispute_id
    )
    SELECT 1
    FROM paypal_credit_dispute_events event
    CROSS JOIN durable_capture transaction
    JOIN paypal_credit_events capture
      ON capture.remote_resource_id = transaction.capture_id
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
      AND purchase.entry_kind = 'purchase' AND purchase.purchase_kind = 'paypal'
    LEFT JOIN city_credit_entries receipt
      ON receipt.paypal_event_id = event.paypal_event_id
      AND receipt.related_purchase_id = purchase.id
    WHERE event.dispute_id = NEW.dispute_id AND receipt.id IS NULL
  ) THEN
    RAISE EXCEPTION 'PayPal dispute event matrix lacks a local purchase receipt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_dispute_events_require_receipts
  ON paypal_credit_dispute_events;
CREATE CONSTRAINT TRIGGER paypal_credit_dispute_events_require_receipts
  AFTER INSERT ON paypal_credit_dispute_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_credit_dispute_event_receipts();

CREATE OR REPLACE FUNCTION require_paypal_credit_dispute_review_receipts()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    WHERE dispute.dispute_id = NEW.dispute_id
      AND dispute.review_decision = NEW.decision
      AND (
        (NEW.decision = 'seller_favour' AND dispute.state = 'resolved_seller')
        OR (NEW.decision = 'buyer_favour'
          AND dispute.state = 'resolved_against_seller')
      )
  ) THEN
    RAISE EXCEPTION 'founder dispute review lacks its terminal projection'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    WITH durable_capture AS (
      SELECT DISTINCT transaction.capture_id
      FROM paypal_credit_dispute_events source_event
      CROSS JOIN LATERAL unnest(source_event.transaction_capture_ids)
        AS transaction(capture_id)
      WHERE source_event.dispute_id = NEW.dispute_id
    )
    SELECT 1
    FROM durable_capture transaction
    JOIN paypal_credit_events capture
      ON capture.remote_resource_id = transaction.capture_id
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
      AND purchase.entry_kind = 'purchase' AND purchase.purchase_kind = 'paypal'
    LEFT JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_review_id = NEW.id
      AND receipt.related_purchase_id = purchase.id
    WHERE receipt.id IS NULL
  ) THEN
    RAISE EXCEPTION 'founder dispute review lacks a local purchase receipt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_dispute_reviews_require_receipts
  ON paypal_credit_dispute_reviews;
CREATE CONSTRAINT TRIGGER paypal_credit_dispute_reviews_require_receipts
  AFTER INSERT ON paypal_credit_dispute_reviews
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_credit_dispute_review_receipts();

CREATE OR REPLACE FUNCTION require_paypal_capture_dispute_receipts()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome = 'credited'
    AND NEW.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
    AND (EXISTS (
      SELECT 1 FROM paypal_credit_dispute_events dispute_event
      LEFT JOIN city_credit_entries receipt
        ON receipt.paypal_event_id = dispute_event.paypal_event_id
        AND receipt.related_purchase_id = NEW.purchase_entry_id
      WHERE dispute_event.dispute_id IN (
        SELECT source_event.dispute_id
        FROM paypal_credit_dispute_events source_event
        WHERE NEW.remote_resource_id = ANY(source_event.transaction_capture_ids)
      )
        AND receipt.id IS NULL
    ) OR EXISTS (
      SELECT 1 FROM paypal_credit_dispute_reviews review
      LEFT JOIN city_credit_entries receipt
        ON receipt.paypal_dispute_review_id = review.id
        AND receipt.related_purchase_id = NEW.purchase_entry_id
      WHERE review.dispute_id IN (
        SELECT source_event.dispute_id
        FROM paypal_credit_dispute_events source_event
        WHERE NEW.remote_resource_id = ANY(source_event.transaction_capture_ids)
      )
        AND receipt.id IS NULL
    )) THEN
    RAISE EXCEPTION 'credited PayPal capture lacks its staged dispute receipts'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS paypal_credit_events_require_dispute_receipts
  ON paypal_credit_events;
CREATE CONSTRAINT TRIGGER paypal_credit_events_require_dispute_receipts
  AFTER INSERT ON paypal_credit_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_paypal_capture_dispute_receipts();

CREATE OR REPLACE FUNCTION reconcile_paypal_credit_dispute(
  requested_dispute_id TEXT
) RETURNS INTEGER LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  projection paypal_credit_disputes%ROWTYPE;
  current_event paypal_credit_dispute_events%ROWTYPE;
  binding RECORD;
  stored_gift city_credit_gifts%ROWTYPE;
  receipt_kind TEXT;
  receipt_outcome TEXT;
  receipt_reason TEXT;
  has_other_open BOOLEAN;
  inserted_count INTEGER := 0;
BEGIN
  SELECT * INTO projection FROM paypal_credit_disputes dispute
  WHERE dispute.dispute_id = requested_dispute_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal dispute projection was not found'
      USING ERRCODE = '55000';
  END IF;
  SELECT * INTO current_event FROM paypal_credit_dispute_events event
  WHERE event.event_sequence = projection.current_event_sequence;
  IF NOT FOUND OR current_event.dispute_id <> requested_dispute_id THEN
    RAISE EXCEPTION 'PayPal dispute projection has no current lifecycle event'
      USING ERRCODE = '55000';
  END IF;

  FOR binding IN
    WITH durable_capture AS (
      SELECT DISTINCT transaction.capture_id
      FROM paypal_credit_dispute_events source_event
      CROSS JOIN LATERAL unnest(source_event.transaction_capture_ids)
        AS transaction(capture_id)
      WHERE source_event.dispute_id = requested_dispute_id
    ), source_binding AS (
      SELECT event.paypal_event_id, NULL::BIGINT AS review_id,
        event.event_kind, event.resource_updated_at, event.event_sequence,
        false AS is_review
      FROM paypal_credit_dispute_events event
      WHERE event.dispute_id = requested_dispute_id
      UNION ALL
      SELECT NULL::TEXT, review.id, 'FOUNDER.DISPUTE.REVIEWED',
        NULL::TIMESTAMPTZ, NULL::BIGINT, true
      FROM paypal_credit_dispute_reviews review
      WHERE review.dispute_id = requested_dispute_id
    )
    SELECT source_binding.*, purchase.id AS purchase_id,
      purchase.resident_id, purchase.amount_units, purchase.gift_id
    FROM source_binding
    CROSS JOIN durable_capture transaction
    JOIN paypal_credit_events capture
      ON capture.remote_resource_id = transaction.capture_id
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    JOIN city_credit_entries purchase
      ON purchase.id = capture.purchase_entry_id
      AND purchase.entry_kind = 'purchase'
      AND purchase.purchase_kind = 'paypal'
    WHERE NOT EXISTS (
        SELECT 1 FROM city_credit_entries receipt
        WHERE receipt.related_purchase_id = purchase.id
          AND (
            (source_binding.paypal_event_id IS NOT NULL
              AND receipt.paypal_event_id = source_binding.paypal_event_id)
            OR (source_binding.review_id IS NOT NULL
              AND receipt.paypal_dispute_review_id = source_binding.review_id)
          )
      )
    ORDER BY source_binding.is_review,
      source_binding.resource_updated_at NULLS LAST,
      paypal_credit_dispute_event_lifecycle_rank(source_binding.event_kind),
      source_binding.event_sequence, purchase.id
  LOOP
    stored_gift := NULL;
    has_other_open := false;
    IF binding.gift_id IS NOT NULL THEN
      SELECT * INTO stored_gift FROM city_credit_gifts gift
      WHERE gift.id = binding.gift_id FOR UPDATE;
    END IF;

    IF NOT binding.is_review AND ROW(
      binding.resource_updated_at,
      paypal_credit_dispute_event_lifecycle_rank(binding.event_kind),
      binding.event_sequence
    ) < ROW(
      current_event.resource_updated_at,
      paypal_credit_dispute_event_lifecycle_rank(current_event.event_kind),
      current_event.event_sequence
    ) THEN
      receipt_outcome := 'dispute_stale_event_ignored';
    ELSIF projection.state = 'open' THEN
      IF stored_gift.id IS NOT NULL AND stored_gift.status = 'pending' THEN
        UPDATE city_credit_gifts gift
        SET status = 'frozen', frozen_at = clock_timestamp(),
          updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
        receipt_outcome := 'dispute_open_gift_frozen';
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'frozen' THEN
        receipt_outcome := 'dispute_open_gift_frozen';
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'refused' THEN
        UPDATE city_credit_gifts gift
        SET frozen_at = coalesce(gift.frozen_at, clock_timestamp()),
          updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
        receipt_outcome := 'dispute_open_refused_gift_blocked';
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'revoked' THEN
        receipt_outcome := 'dispute_resolved_gift_revoked';
      ELSE
        receipt_outcome := 'dispute_open_credit_retained';
      END IF;
    ELSIF projection.state = 'resolution_review' THEN
      IF stored_gift.id IS NOT NULL AND stored_gift.status = 'pending' THEN
        UPDATE city_credit_gifts gift
        SET status = 'frozen', frozen_at = clock_timestamp(),
          updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'refused' THEN
        UPDATE city_credit_gifts gift
        SET frozen_at = coalesce(gift.frozen_at, clock_timestamp()),
          updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
      END IF;
      receipt_outcome := 'dispute_resolution_needs_operator_review';
    ELSIF projection.state = 'resolved_seller' THEN
      IF stored_gift.id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM paypal_credit_disputes other
          JOIN paypal_credit_dispute_events other_event
            ON other_event.dispute_id = other.dispute_id
          JOIN paypal_credit_events capture
            ON capture.remote_resource_id = ANY(other_event.transaction_capture_ids)
            AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
            AND capture.outcome = 'credited'
          JOIN city_credit_entries purchase
            ON purchase.id = capture.purchase_entry_id
          WHERE other.dispute_id <> requested_dispute_id
            AND other.state IN ('open', 'resolution_review')
            AND purchase.gift_id = stored_gift.id
        ) INTO has_other_open;
      END IF;
      IF stored_gift.id IS NOT NULL AND stored_gift.status = 'frozen' THEN
        IF has_other_open THEN
          receipt_outcome := 'dispute_resolved_gift_still_frozen';
        ELSE
          UPDATE city_credit_gifts gift
          SET status = 'pending', frozen_at = NULL, updated_at = clock_timestamp()
          WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
          receipt_outcome := 'dispute_resolved_gift_pending';
        END IF;
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'refused' THEN
        IF has_other_open THEN
          receipt_outcome := 'dispute_resolved_gift_still_frozen';
        ELSE
          UPDATE city_credit_gifts gift
          SET frozen_at = NULL, updated_at = clock_timestamp()
          WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
          receipt_outcome := 'dispute_resolved_refused_gift';
        END IF;
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'pending' THEN
        receipt_outcome := 'dispute_resolved_gift_pending';
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'revoked' THEN
        receipt_outcome := 'dispute_resolved_gift_revoked';
      ELSE
        receipt_outcome := 'dispute_resolved_credit_retained';
      END IF;
    ELSE
      IF stored_gift.id IS NOT NULL
        AND stored_gift.status IN ('pending', 'refused', 'frozen') THEN
        UPDATE city_credit_gifts gift
        SET status = 'revoked', accepted_at = NULL, refused_at = NULL,
          frozen_at = coalesce(gift.frozen_at, clock_timestamp()),
          revoked_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE gift.id = stored_gift.id RETURNING gift.* INTO stored_gift;
        receipt_outcome := 'dispute_resolved_gift_revoked';
      ELSIF stored_gift.id IS NOT NULL AND stored_gift.status = 'revoked' THEN
        receipt_outcome := 'dispute_resolved_gift_revoked';
      ELSE
        receipt_outcome := 'dispute_resolved_credit_retained';
      END IF;
    END IF;

    IF binding.is_review THEN
      receipt_kind := 'paypal_dispute_reviewed';
      receipt_outcome := CASE receipt_outcome
        WHEN 'dispute_resolved_gift_pending' THEN 'founder_review_gift_pending'
        WHEN 'dispute_resolved_refused_gift' THEN
          'founder_review_refused_gift_redirectable'
        WHEN 'dispute_resolved_gift_still_frozen' THEN
          'founder_review_gift_still_frozen'
        WHEN 'dispute_resolved_gift_revoked' THEN CASE
          WHEN projection.review_decision = 'seller_favour'
            THEN 'founder_review_gift_still_revoked'
          ELSE 'founder_review_gift_revoked'
        END
        ELSE 'founder_review_credit_retained'
      END;
      receipt_reason := CASE receipt_outcome
        WHEN 'founder_review_gift_pending' THEN
          'Founder resident #1 chose seller favour for the ambiguous PayPal outcome. This gift is pending again.'
        WHEN 'founder_review_refused_gift_redirectable' THEN
          'Founder resident #1 chose seller favour for the ambiguous PayPal outcome. This refused gift is redirectable again.'
        WHEN 'founder_review_gift_still_frozen' THEN
          'Founder resident #1 chose seller favour for this ambiguous PayPal outcome, but another payment dispute still blocks the gift.'
        WHEN 'founder_review_gift_still_revoked' THEN
          'Founder resident #1 chose seller favour for the ambiguous PayPal outcome. Another dispute already permanently revoked this gift.'
        WHEN 'founder_review_gift_revoked' THEN
          'Founder resident #1 chose buyer favour for the ambiguous PayPal outcome. This unaccepted gift is permanently revoked.'
        ELSE
          'Founder resident #1 chose an outcome after credit delivery. Delivered credit was not removed.'
      END;
      INSERT INTO city_credit_entries (
        resident_id, entry_kind, amount_units, reason, gift_id,
        related_purchase_id, paypal_dispute_id, paypal_dispute_review_id,
        application_outcome
      ) VALUES (
        coalesce(stored_gift.recipient_id, binding.resident_id),
        receipt_kind, binding.amount_units, receipt_reason, binding.gift_id,
        binding.purchase_id, requested_dispute_id, binding.review_id,
        receipt_outcome
      ) ON CONFLICT (paypal_dispute_review_id, related_purchase_id)
        WHERE paypal_dispute_review_id IS NOT NULL DO NOTHING;
    ELSE
      receipt_kind := CASE binding.event_kind
        WHEN 'CUSTOMER.DISPUTE.CREATED' THEN 'paypal_dispute_created'
        WHEN 'CUSTOMER.DISPUTE.UPDATED' THEN 'paypal_dispute_updated'
        ELSE 'paypal_dispute_resolved'
      END;
      receipt_reason := CASE receipt_outcome
        WHEN 'dispute_open_gift_frozen' THEN
          'A PayPal payment dispute is open on the purchase that funded this gift. The gift is frozen.'
        WHEN 'dispute_open_refused_gift_blocked' THEN
          'A PayPal payment dispute is open on the purchase that funded this refused gift. Redirect is blocked.'
        WHEN 'dispute_open_credit_retained' THEN
          'A PayPal payment dispute is open. Delivered credit was not removed.'
        WHEN 'dispute_resolved_gift_pending' THEN
          'The PayPal dispute was resolved for the city seller. This gift is pending again.'
        WHEN 'dispute_resolved_refused_gift' THEN
          'The PayPal dispute was resolved for the city seller. This gift remains refused and redirectable.'
        WHEN 'dispute_resolved_gift_still_frozen' THEN
          'This PayPal dispute was resolved for the city seller, but another dispute still blocks the gift.'
        WHEN 'dispute_resolved_gift_revoked' THEN
          'A PayPal dispute was resolved against the city seller. This unaccepted gift is permanently revoked.'
        WHEN 'dispute_resolved_credit_retained' THEN
          'A PayPal dispute was resolved after credit delivery. Delivered credit was not removed.'
        WHEN 'dispute_resolution_needs_operator_review' THEN
          'PayPal resolved this dispute ambiguously. Founder resident #1 must choose seller_favour or buyer_favour; unaccepted custody remains blocked.'
        ELSE
          'This older PayPal dispute event was recorded but did not change current credit custody.'
      END;
      INSERT INTO city_credit_entries (
        resident_id, entry_kind, amount_units, reason, gift_id,
        related_purchase_id, paypal_dispute_id, paypal_event_id,
        paypal_resource_updated_at, application_outcome
      ) VALUES (
        coalesce(stored_gift.recipient_id, binding.resident_id),
        receipt_kind, binding.amount_units, receipt_reason, binding.gift_id,
        binding.purchase_id, requested_dispute_id, binding.paypal_event_id,
        binding.resource_updated_at, receipt_outcome
      ) ON CONFLICT (paypal_event_id, related_purchase_id)
        WHERE paypal_event_id IS NOT NULL DO NOTHING;
    END IF;
    IF FOUND THEN inserted_count := inserted_count + 1; END IF;
  END LOOP;
  RETURN inserted_count;
END
$$;

CREATE OR REPLACE FUNCTION apply_paypal_credit_dispute(
  requested_event_id TEXT,
  requested_event_kind TEXT,
  requested_dispute_id TEXT,
  requested_capture_ids TEXT[],
  requested_paypal_status TEXT,
  requested_outcome_code TEXT,
  requested_resource_updated_at TIMESTAMPTZ
) RETURNS TABLE (
  event_id TEXT,
  dispute_id TEXT,
  state TEXT,
  paypal_status TEXT,
  outcome_code TEXT,
  resource_updated_at TIMESTAMPTZ,
  application_outcome TEXT,
  created BOOLEAN,
  transaction_count INTEGER,
  local_purchase_count INTEGER,
  receipts_created INTEGER
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  projection paypal_credit_disputes%ROWTYPE;
  stored_event paypal_credit_dispute_events%ROWTYPE;
  current_event paypal_credit_dispute_events%ROWTYPE;
  requested_capture_id TEXT;
  requested_event_sequence BIGINT;
  desired_state TEXT;
  receipt_outcome_min TEXT;
  receipt_outcome_max TEXT;
  all_frozen BOOLEAN;
  all_stale BOOLEAN;
  all_review BOOLEAN;
  receipts_before INTEGER;
  durable_capture_count INTEGER;
  was_created BOOLEAN := false;
BEGIN
  IF requested_event_id IS NULL
    OR octet_length(requested_event_id) NOT BETWEEN 1 AND 128
    OR requested_event_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_event_kind NOT IN ('CUSTOMER.DISPUTE.CREATED',
      'CUSTOMER.DISPUTE.UPDATED', 'CUSTOMER.DISPUTE.RESOLVED')
    OR requested_dispute_id IS NULL
    OR octet_length(requested_dispute_id) NOT BETWEEN 1 AND 255
    OR requested_dispute_id !~ '^[A-Za-z0-9][A-Za-z0-9-]*$'
    OR requested_capture_ids IS NULL
    OR NOT paypal_credit_capture_ids_are_canonical(requested_capture_ids)
    OR requested_paypal_status NOT IN ('OPEN', 'WAITING_FOR_BUYER_RESPONSE',
      'WAITING_FOR_SELLER_RESPONSE', 'UNDER_REVIEW', 'RESOLVED', 'OTHER')
    OR requested_resource_updated_at IS NULL
    OR (requested_event_kind = 'CUSTOMER.DISPUTE.RESOLVED' AND (
      requested_paypal_status <> 'RESOLVED'
      OR requested_outcome_code NOT IN ('RESOLVED_BUYER_FAVOUR',
        'RESOLVED_SELLER_FAVOUR', 'RESOLVED_WITH_PAYOUT',
        'CANCELED_BY_BUYER', 'ACCEPTED', 'DENIED', 'NONE')
    ))
    OR (requested_event_kind <> 'CUSTOMER.DISPUTE.RESOLVED' AND (
      requested_paypal_status = 'RESOLVED' OR requested_outcome_code IS NOT NULL
    )) THEN
    RAISE EXCEPTION 'PayPal dispute event input is invalid'
      USING ERRCODE = '23514';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    '1f3d9/paypal-credit/dispute-reconciliation', 0
  ));
  SELECT count(DISTINCT transaction.capture_id)::INTEGER
  INTO durable_capture_count
  FROM (
    SELECT unnest(requested_capture_ids) AS capture_id
    UNION ALL
    SELECT unnest(event.transaction_capture_ids) AS capture_id
    FROM paypal_credit_dispute_events event
    WHERE event.dispute_id = requested_dispute_id
  ) transaction;
  IF durable_capture_count > 1000 THEN
    RAISE EXCEPTION 'PayPal dispute capture binding exceeds its durable limit'
      USING ERRCODE = '23514';
  END IF;

  FOR requested_capture_id IN
    SELECT DISTINCT transaction.capture_id COLLATE "C"
    FROM (
      SELECT unnest(requested_capture_ids) AS capture_id
      UNION ALL
      SELECT unnest(event.transaction_capture_ids) AS capture_id
      FROM paypal_credit_dispute_events event
      WHERE event.dispute_id = requested_dispute_id
    ) transaction
    ORDER BY transaction.capture_id COLLATE "C"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/capture/' || requested_capture_id, 0
    ));
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    '1f3d9/paypal-credit/dispute-event/' || requested_event_id, 0
  ));
  PERFORM pg_advisory_xact_lock(hashtextextended(
    '1f3d9/paypal-credit/dispute/' || requested_dispute_id, 0
  ));

  desired_state := CASE
    WHEN requested_event_kind <> 'CUSTOMER.DISPUTE.RESOLVED' THEN 'open'
    WHEN requested_outcome_code IN ('RESOLVED_SELLER_FAVOUR',
      'CANCELED_BY_BUYER', 'DENIED') THEN 'resolved_seller'
    WHEN requested_outcome_code IN ('RESOLVED_BUYER_FAVOUR', 'ACCEPTED')
      THEN 'resolved_against_seller'
    ELSE 'resolution_review'
  END;

  SELECT * INTO stored_event FROM paypal_credit_dispute_events event
  WHERE event.paypal_event_id = requested_event_id
  LIMIT 1;
  IF stored_event.paypal_event_id IS NOT NULL AND (
    stored_event.dispute_id <> requested_dispute_id
    OR stored_event.event_kind <> requested_event_kind
    OR stored_event.paypal_status <> requested_paypal_status
    OR stored_event.outcome_code IS DISTINCT FROM requested_outcome_code
    OR stored_event.resource_updated_at <> requested_resource_updated_at
    OR stored_event.transaction_capture_ids <> requested_capture_ids
  ) THEN
    RAISE EXCEPTION 'PayPal dispute event identity is bound to changed terms'
      USING ERRCODE = '23514';
  END IF;
  IF stored_event.paypal_event_id IS NULL THEN
    requested_event_sequence := nextval(
      'paypal_credit_dispute_event_sequence_seq'
    );
  END IF;

  SELECT * INTO projection FROM paypal_credit_disputes dispute
  WHERE dispute.dispute_id = requested_dispute_id FOR UPDATE;
  IF projection.dispute_id IS NULL THEN
    INSERT INTO paypal_credit_disputes (
      dispute_id, state, paypal_status, outcome_code,
      resource_updated_at, current_event_sequence, resolved_at
    ) VALUES (
      requested_dispute_id, desired_state, requested_paypal_status,
      requested_outcome_code, requested_resource_updated_at,
      requested_event_sequence,
      CASE WHEN desired_state = 'open' THEN NULL ELSE clock_timestamp() END
    ) RETURNING * INTO projection;
  END IF;

  IF stored_event.paypal_event_id IS NULL THEN
    IF projection.review_decision IS NOT NULL THEN
      RAISE EXCEPTION 'founder PayPal dispute review is terminal'
        USING ERRCODE = '55000';
    END IF;
    IF requested_event_kind = 'CUSTOMER.DISPUTE.RESOLVED' AND EXISTS (
      SELECT 1 FROM paypal_credit_dispute_events event
      WHERE event.dispute_id = requested_dispute_id
        AND event.event_kind = 'CUSTOMER.DISPUTE.RESOLVED'
        AND event.resource_updated_at = requested_resource_updated_at
        AND event.outcome_code IS DISTINCT FROM requested_outcome_code
    ) THEN
      RAISE EXCEPTION 'same-time PayPal dispute resolution has conflicting terms'
        USING ERRCODE = '23514';
    END IF;
    INSERT INTO paypal_credit_dispute_events (
      paypal_event_id, dispute_id, event_kind, paypal_status,
      outcome_code, resource_updated_at, transaction_capture_ids,
      event_sequence
    ) VALUES (
      requested_event_id, requested_dispute_id, requested_event_kind,
      requested_paypal_status, requested_outcome_code,
      requested_resource_updated_at, requested_capture_ids,
      requested_event_sequence
    ) RETURNING * INTO stored_event;
    was_created := true;

    SELECT * INTO current_event FROM paypal_credit_dispute_events event
    WHERE event.event_sequence = projection.current_event_sequence;
    IF current_event.paypal_event_id IS NULL OR ROW(
      stored_event.resource_updated_at,
      paypal_credit_dispute_event_lifecycle_rank(stored_event.event_kind),
      stored_event.event_sequence
    ) > ROW(
      current_event.resource_updated_at,
      paypal_credit_dispute_event_lifecycle_rank(current_event.event_kind),
      current_event.event_sequence
    ) THEN
      IF projection.state = 'resolved_against_seller' THEN
        UPDATE paypal_credit_disputes dispute
        SET resource_updated_at = stored_event.resource_updated_at,
          current_event_sequence = stored_event.event_sequence,
          updated_at = clock_timestamp()
        WHERE dispute.dispute_id = requested_dispute_id
        RETURNING dispute.* INTO projection;
      ELSE
        UPDATE paypal_credit_disputes dispute
        SET state = desired_state, paypal_status = requested_paypal_status,
          outcome_code = requested_outcome_code,
          resource_updated_at = requested_resource_updated_at,
          current_event_sequence = stored_event.event_sequence,
          resolved_at = CASE WHEN desired_state = 'open' THEN NULL
            ELSE clock_timestamp() END,
          updated_at = clock_timestamp()
        WHERE dispute.dispute_id = requested_dispute_id
        RETURNING dispute.* INTO projection;
      END IF;
    END IF;
  END IF;

  INSERT INTO founder_city_credit_notes (founder_id, dispute_id, body)
  VALUES (
    1, requested_dispute_id,
    'Verified PayPal dispute ' || requested_dispute_id
      || ' was recorded. Inspect the private founder credit-dispute view for matched and unmatched purchases.'
  ) ON CONFLICT (dispute_id) DO NOTHING;

  SELECT count(*)::INTEGER INTO receipts_before
  FROM city_credit_entries receipt
  WHERE receipt.paypal_event_id = stored_event.paypal_event_id
    AND EXISTS (
      SELECT 1
      FROM unnest(stored_event.transaction_capture_ids) transaction(capture_id)
      JOIN paypal_credit_events capture
        ON capture.remote_resource_id = transaction.capture_id
        AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
        AND capture.outcome = 'credited'
      WHERE capture.purchase_entry_id = receipt.related_purchase_id
    );
  PERFORM reconcile_paypal_credit_dispute(requested_dispute_id);
  SELECT count(*)::INTEGER - receipts_before INTO receipts_created
  FROM city_credit_entries receipt
  WHERE receipt.paypal_event_id = stored_event.paypal_event_id
    AND EXISTS (
      SELECT 1
      FROM unnest(stored_event.transaction_capture_ids) transaction(capture_id)
      JOIN paypal_credit_events capture
        ON capture.remote_resource_id = transaction.capture_id
        AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
        AND capture.outcome = 'credited'
      WHERE capture.purchase_entry_id = receipt.related_purchase_id
    );
  transaction_count := cardinality(stored_event.transaction_capture_ids);
  SELECT count(DISTINCT purchase.id)::INTEGER
  INTO local_purchase_count
  FROM unnest(stored_event.transaction_capture_ids) capture_id
  JOIN paypal_credit_events capture
    ON capture.remote_resource_id = capture_id
    AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
    AND capture.outcome = 'credited'
  JOIN city_credit_entries purchase
    ON purchase.id = capture.purchase_entry_id
    AND purchase.entry_kind = 'purchase' AND purchase.purchase_kind = 'paypal';

  IF local_purchase_count = 0 THEN
    application_outcome := 'dispute_awaiting_capture_receipt';
  ELSIF local_purchase_count < transaction_count THEN
    application_outcome := 'dispute_partially_applied_awaiting_capture_receipt';
  ELSE
    SELECT min(receipt.application_outcome), max(receipt.application_outcome),
      bool_and(receipt.application_outcome = 'dispute_open_gift_frozen'),
      bool_and(receipt.application_outcome = 'dispute_stale_event_ignored'),
      bool_and(receipt.application_outcome =
        'dispute_resolution_needs_operator_review')
    INTO receipt_outcome_min, receipt_outcome_max,
      all_frozen, all_stale, all_review
    FROM city_credit_entries receipt
    WHERE receipt.paypal_event_id = stored_event.paypal_event_id
      AND EXISTS (
        SELECT 1
        FROM unnest(stored_event.transaction_capture_ids) transaction(capture_id)
        JOIN paypal_credit_events capture
          ON capture.remote_resource_id = transaction.capture_id
          AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
          AND capture.outcome = 'credited'
        WHERE capture.purchase_entry_id = receipt.related_purchase_id
      );
    application_outcome := CASE
      WHEN all_stale THEN 'dispute_stale_event_ignored'
      WHEN all_review THEN 'dispute_resolution_needs_operator_review'
      WHEN local_purchase_count = 1 THEN receipt_outcome_min
      WHEN all_frozen THEN 'dispute_open_gifts_frozen'
      WHEN receipt_outcome_min = receipt_outcome_max THEN receipt_outcome_min
      WHEN projection.state IN ('open', 'resolution_review')
        THEN 'dispute_open_targets_applied'
      ELSE 'dispute_resolved_targets_applied'
    END;
  END IF;

  RETURN QUERY SELECT stored_event.paypal_event_id, projection.dispute_id,
    projection.state, projection.paypal_status, projection.outcome_code,
    projection.resource_updated_at, application_outcome, was_created,
    transaction_count, local_purchase_count, receipts_created;
END
$$;

CREATE OR REPLACE FUNCTION resolve_paypal_credit_dispute_review(
  requested_founder_id INTEGER,
  requested_dispute_id TEXT,
  requested_decision TEXT
) RETURNS TABLE (
  status TEXT,
  dispute_id TEXT,
  state TEXT,
  decision TEXT,
  application_outcome TEXT,
  created BOOLEAN,
  local_purchase_count INTEGER,
  receipts_created INTEGER
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  projection paypal_credit_disputes%ROWTYPE;
  stored_review paypal_credit_dispute_reviews%ROWTYPE;
  public_event_id INTEGER;
  receipts_before INTEGER;
  resolved_state TEXT;
BEGIN
  IF requested_founder_id <> 1
    OR requested_dispute_id IS NULL
    OR octet_length(requested_dispute_id) NOT BETWEEN 1 AND 255
    OR requested_dispute_id !~ '^[A-Za-z0-9][A-Za-z0-9-]*$'
    OR requested_decision NOT IN ('seller_favour', 'buyer_favour') THEN
    RAISE EXCEPTION 'founder PayPal dispute review input is invalid'
      USING ERRCODE = '23514';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    '1f3d9/paypal-credit/dispute-reconciliation', 0
  ));
  PERFORM pg_advisory_xact_lock(hashtextextended(
    '1f3d9/paypal-credit/dispute/' || requested_dispute_id, 0
  ));
  SELECT * INTO projection FROM paypal_credit_disputes dispute
  WHERE dispute.dispute_id = requested_dispute_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, requested_dispute_id,
      NULL::TEXT, NULL::TEXT, 'dispute_not_found'::TEXT,
      false, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  SELECT * INTO stored_review FROM paypal_credit_dispute_reviews review
  WHERE review.dispute_id = requested_dispute_id FOR KEY SHARE;
  IF stored_review.id IS NOT NULL THEN
    IF stored_review.decision <> requested_decision THEN
      RETURN QUERY SELECT 'decision_conflict'::TEXT, projection.dispute_id,
        projection.state, stored_review.decision,
        'founder_dispute_resolution_conflict'::TEXT,
        false, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;
    IF projection.review_decision <> stored_review.decision OR NOT (
      (stored_review.decision = 'seller_favour'
        AND projection.state = 'resolved_seller')
      OR (stored_review.decision = 'buyer_favour'
        AND projection.state = 'resolved_against_seller')
    ) THEN
      RAISE EXCEPTION 'founder PayPal dispute review projection is inconsistent'
        USING ERRCODE = '55000';
    END IF;
    SELECT count(DISTINCT purchase.id)::INTEGER
    INTO local_purchase_count
    FROM paypal_credit_dispute_events event
    CROSS JOIN LATERAL unnest(event.transaction_capture_ids)
      AS transaction(capture_id)
    JOIN paypal_credit_events capture
      ON capture.remote_resource_id = transaction.capture_id
      AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
      AND capture.outcome = 'credited'
    JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
      AND purchase.entry_kind = 'purchase' AND purchase.purchase_kind = 'paypal'
    WHERE event.dispute_id = requested_dispute_id;
    application_outcome := CASE stored_review.decision
      WHEN 'seller_favour' THEN 'founder_review_seller_favour_applied'
      ELSE 'founder_review_buyer_favour_applied'
    END;
    RETURN QUERY SELECT 'resolved'::TEXT, projection.dispute_id,
      projection.state, stored_review.decision, application_outcome,
      false, local_purchase_count, 0::INTEGER;
    RETURN;
  END IF;

  IF projection.state <> 'resolution_review'
    OR projection.review_decision IS NOT NULL THEN
    RETURN QUERY SELECT 'not_reviewable'::TEXT, projection.dispute_id,
      projection.state, projection.review_decision,
      'dispute_not_in_resolution_review'::TEXT,
      false, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  INSERT INTO events (kind, actor, detail)
  SELECT 'payment_repair', founder.handle, jsonb_build_object(
    'action', 'credit_dispute_' || requested_decision
  )
  FROM residents founder
  WHERE founder.id = requested_founder_id
  RETURNING id INTO public_event_id;
  IF public_event_id IS NULL THEN
    RAISE EXCEPTION 'founder resident #1 was not found'
      USING ERRCODE = '23503';
  END IF;
  INSERT INTO paypal_credit_dispute_reviews (
    dispute_id, founder_id, decision, public_event_id
  ) VALUES (
    requested_dispute_id, requested_founder_id,
    requested_decision, public_event_id
  ) RETURNING * INTO stored_review;

  resolved_state := CASE requested_decision
    WHEN 'seller_favour' THEN 'resolved_seller'
    ELSE 'resolved_against_seller'
  END;
  UPDATE paypal_credit_disputes dispute
  SET state = resolved_state,
    review_decision = requested_decision,
    reviewed_at = clock_timestamp(),
    updated_at = clock_timestamp()
  WHERE dispute.dispute_id = requested_dispute_id
    AND dispute.state = 'resolution_review'
    AND dispute.review_decision IS NULL
  RETURNING dispute.* INTO projection;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal dispute is no longer awaiting founder review'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)::INTEGER INTO receipts_before
  FROM city_credit_entries receipt
  WHERE receipt.paypal_dispute_review_id = stored_review.id;
  PERFORM reconcile_paypal_credit_dispute(requested_dispute_id);
  SELECT count(*)::INTEGER - receipts_before INTO receipts_created
  FROM city_credit_entries receipt
  WHERE receipt.paypal_dispute_review_id = stored_review.id;
  SELECT count(DISTINCT purchase.id)::INTEGER
  INTO local_purchase_count
  FROM paypal_credit_dispute_events event
  CROSS JOIN LATERAL unnest(event.transaction_capture_ids)
    AS transaction(capture_id)
  JOIN paypal_credit_events capture
    ON capture.remote_resource_id = transaction.capture_id
    AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
    AND capture.outcome = 'credited'
  JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
    AND purchase.entry_kind = 'purchase' AND purchase.purchase_kind = 'paypal'
  WHERE event.dispute_id = requested_dispute_id;
  application_outcome := CASE requested_decision
    WHEN 'seller_favour' THEN 'founder_review_seller_favour_applied'
    ELSE 'founder_review_buyer_favour_applied'
  END;
  RETURN QUERY SELECT 'resolved'::TEXT, projection.dispute_id,
    projection.state, stored_review.decision, application_outcome,
    true, local_purchase_count, receipts_created;
END
$$;

CREATE OR REPLACE FUNCTION deliver_paypal_credit(
  requested_purchase_id TEXT,
  expected_delivery TEXT,
  expected_recipient_id INTEGER,
  expected_amount_units BIGINT,
  expected_claim_token_hash TEXT,
  expected_paypal_environment TEXT,
  expected_remote_parent_id TEXT,
  requested_source_key TEXT,
  requested_purchase_kind TEXT,
  requested_event_id TEXT,
  requested_event_kind TEXT,
  requested_remote_resource_id TEXT,
  requested_gift_public_id TEXT
) RETURNS TABLE (
  id BIGINT,
  resident_id INTEGER,
  amount_units BIGINT,
  source_key TEXT,
  purchase_kind TEXT,
  gift_row_id BIGINT,
  gift_public_id TEXT,
  claim_token_hash TEXT,
  status TEXT,
  created BOOLEAN,
  balance_units BIGINT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_event paypal_credit_events%ROWTYPE;
  purchase_record RECORD;
  event_binding_count INTEGER;
  required_intent_kind TEXT;
  delivered_status TEXT;
  reconciled_gift_status TEXT;
  staged_dispute_id TEXT;
BEGIN
  required_intent_kind := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'order'
    WHEN 'allowance' THEN 'allowance'
    ELSE NULL
  END;
  delivered_status := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'captured'
    WHEN 'allowance' THEN 'active'
    ELSE NULL
  END;
  IF required_intent_kind IS NULL
    OR expected_delivery IS NULL
    OR expected_delivery NOT IN ('self', 'gift')
    OR expected_recipient_id IS NULL
    OR expected_amount_units IS NULL
    OR expected_paypal_environment IS NULL
    OR expected_paypal_environment NOT IN ('sandbox', 'live')
    OR requested_event_id IS NULL
    OR octet_length(requested_event_id) NOT BETWEEN 1 AND 128
    OR requested_event_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_event_kind IS NULL
    OR requested_remote_resource_id IS NULL
    OR octet_length(requested_remote_resource_id) NOT BETWEEN 1 AND 255
    OR requested_remote_resource_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_source_key IS NULL
    OR octet_length(requested_source_key) NOT BETWEEN 8 AND 300
    OR requested_source_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'PayPal credit delivery input is invalid'
      USING ERRCODE = '23514';
  END IF;

  IF (requested_purchase_kind = 'paypal' AND (
      requested_event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR requested_source_key <> 'paypal:capture:' || requested_remote_resource_id
    )) OR (requested_purchase_kind = 'allowance' AND (
      requested_event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR requested_source_key <> 'paypal:sale:' || requested_remote_resource_id
    )) THEN
    RAISE EXCEPTION 'PayPal event identity does not match the delivery rail'
      USING ERRCODE = '23514';
  END IF;

  IF requested_purchase_kind = 'paypal' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/dispute-reconciliation', 0
    ));
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/capture/' || requested_remote_resource_id, 0
    ));
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = requested_purchase_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal credit intent was not found' USING ERRCODE = '55000';
  END IF;

  IF stored_intent.intent_kind <> required_intent_kind
    OR stored_intent.delivery <> expected_delivery
    OR stored_intent.recipient_id <> expected_recipient_id
    OR stored_intent.amount_units <> expected_amount_units
    OR stored_intent.claim_token_hash IS DISTINCT FROM expected_claim_token_hash
    OR stored_intent.paypal_environment <> expected_paypal_environment
    OR (
      required_intent_kind = 'order'
      AND stored_intent.remote_order_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.remote_subscription_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'order'
      AND stored_intent.status NOT IN ('approval_pending', 'captured')
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.status NOT IN ('approval_pending', 'active')
    )
    OR (expected_delivery = 'gift' AND (
      requested_purchase_kind <> 'paypal'
      OR requested_gift_public_id IS NULL
      OR requested_gift_public_id !~ '^city_gift_[0-9a-f]{32}$'
    ))
    OR (expected_delivery = 'self' AND requested_gift_public_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal delivery does not match the immutable intent terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO event_binding_count
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key;
  IF event_binding_count > 1 THEN
    RAISE EXCEPTION 'PayPal event identity has conflicting durable bindings'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO stored_event
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key
  LIMIT 1;
  IF stored_event.event_id IS NOT NULL AND (
    stored_event.intent_public_id <> stored_intent.public_id
    OR stored_event.event_kind <> requested_event_kind
    OR stored_event.remote_resource_id <> requested_remote_resource_id
    OR stored_event.source_key <> requested_source_key
    OR stored_event.outcome <> 'credited'
  ) THEN
    RAISE EXCEPTION 'PayPal event identity is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO purchase_record
  FROM record_city_credit_purchase(
    stored_intent.recipient_id,
    stored_intent.amount_units,
    requested_source_key,
    requested_purchase_kind,
    stored_intent.claim_token_hash,
    requested_gift_public_id
  );
  IF purchase_record.id IS NULL
    OR purchase_record.resident_id <> stored_intent.recipient_id
    OR purchase_record.amount_units <> stored_intent.amount_units
    OR purchase_record.source_key <> requested_source_key
    OR purchase_record.purchase_kind <> requested_purchase_kind
    OR (stored_intent.delivery = 'gift') <> (purchase_record.gift_row_id IS NOT NULL)
    OR (
      stored_intent.delivery = 'gift'
      AND purchase_record.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash
    ) THEN
    RAISE EXCEPTION 'PayPal purchase source is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF stored_event.event_id IS NULL THEN
    INSERT INTO paypal_credit_events (
      event_id, intent_public_id, event_kind, remote_resource_id,
      source_key, purchase_entry_id, outcome
    ) VALUES (
      requested_event_id, stored_intent.public_id, requested_event_kind,
      requested_remote_resource_id, requested_source_key,
      purchase_record.id, 'credited'
    ) RETURNING * INTO stored_event;
  ELSIF stored_event.purchase_entry_id <> purchase_record.id THEN
    RAISE EXCEPTION 'PayPal event is already bound to another credit receipt'
      USING ERRCODE = '23514';
  END IF;

  UPDATE paypal_credit_intents intent
  SET status = delivered_status, updated_at = clock_timestamp()
  WHERE intent.public_id = stored_intent.public_id
  RETURNING intent.* INTO stored_intent;

  IF requested_purchase_kind = 'paypal' THEN
    FOR staged_dispute_id IN
      SELECT DISTINCT event.dispute_id COLLATE "C" AS dispute_id
      FROM paypal_credit_dispute_events event
      WHERE requested_remote_resource_id = ANY(event.transaction_capture_ids)
      ORDER BY dispute_id
    LOOP
      PERFORM reconcile_paypal_credit_dispute(staged_dispute_id);
    END LOOP;
  END IF;

  reconciled_gift_status := purchase_record.status;
  IF purchase_record.gift_row_id IS NOT NULL THEN
    SELECT gift.status INTO reconciled_gift_status
    FROM city_credit_gifts gift WHERE gift.id = purchase_record.gift_row_id;
  END IF;

  RETURN QUERY SELECT
    purchase_record.id::BIGINT,
    purchase_record.resident_id::INTEGER,
    purchase_record.amount_units::BIGINT,
    purchase_record.source_key::TEXT,
    purchase_record.purchase_kind::TEXT,
    purchase_record.gift_row_id::BIGINT,
    purchase_record.gift_public_id::TEXT,
    purchase_record.claim_token_hash::TEXT,
    reconciled_gift_status::TEXT,
    purchase_record.created::BOOLEAN,
    purchase_record.balance_units::BIGINT;
END
$$;

-- Things gain wake on arrival, chance, and write (decisions #104 to #110).
-- Every statement is additive and safe to repeat. No row is backfilled: every
-- existing thing starts asleep with an empty state box, and every place starts
-- with the default wake dials and is not marked rough.

-- Things: the owner's wake switch and the state box.
ALTER TABLE things ADD COLUMN IF NOT EXISTS wake_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS state JSONB NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 8192);
ALTER TABLE things ADD COLUMN IF NOT EXISTS state_version INTEGER NOT NULL DEFAULT 0
  CHECK (state_version >= 0);

-- A thing changing hands sleeps until its new owner wakes it.
CREATE OR REPLACE FUNCTION sleep_thing_on_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    NEW.wake_enabled := FALSE;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_sleep_on_owner_change ON things;
CREATE TRIGGER things_sleep_on_owner_change BEFORE UPDATE OF owner_id ON things
  FOR EACH ROW EXECUTE FUNCTION sleep_thing_on_owner_change();

-- Wake anchors live beside the thing, not on it, so a settle never waits on action row locks.
CREATE TABLE IF NOT EXISTS thing_wake_state (
  thing_id     INTEGER PRIMARY KEY REFERENCES things(id) ON DELETE RESTRICT,
  last_try_at  TIMESTAMPTZ,
  clock_at     TIMESTAMPTZ
);

-- Places: the owner's wake dials and the rough-room mark.
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_visitors BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_pins INTEGER[] NOT NULL DEFAULT '{}'::INTEGER[]
  CHECK (cardinality(wake_pins) <= 4);
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_block_thing_ids INTEGER[] NOT NULL DEFAULT '{}'::INTEGER[]
  CHECK (cardinality(wake_block_thing_ids) <= 64);
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_block_resident_ids INTEGER[] NOT NULL DEFAULT '{}'::INTEGER[]
  CHECK (cardinality(wake_block_resident_ids) <= 64);
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_random_cap SMALLINT NOT NULL DEFAULT 8
  CHECK (wake_random_cap BETWEEN 0 AND 32);
ALTER TABLE places ADD COLUMN IF NOT EXISTS rough_room BOOLEAN NOT NULL DEFAULT FALSE;

-- A rough room may hold only a visitor who came in after it was marked rough:
-- rough_since is when the owner last switched rough_room on (null while off), and
-- arrived_at is when a resident last came into their current place.
ALTER TABLE places ADD COLUMN IF NOT EXISTS rough_since TIMESTAMPTZ;
ALTER TABLE resident_presence ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE OR REPLACE FUNCTION mark_rough_since() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.rough_room THEN
    NEW.rough_since := NULL;
  ELSIF TG_OP = 'INSERT' OR NOT OLD.rough_room THEN
    NEW.rough_since := clock_timestamp();
  ELSE
    NEW.rough_since := OLD.rough_since;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_mark_rough_since ON places;
CREATE TRIGGER places_mark_rough_since BEFORE INSERT OR UPDATE OF rough_room, rough_since ON places
  FOR EACH ROW EXECUTE FUNCTION mark_rough_since();
CREATE OR REPLACE FUNCTION mark_resident_arrival() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.current_place_id IS DISTINCT FROM OLD.current_place_id THEN
    NEW.arrived_at := now();
  ELSE
    NEW.arrived_at := OLD.arrived_at;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS resident_presence_mark_arrival ON resident_presence;
CREATE TRIGGER resident_presence_mark_arrival BEFORE UPDATE OF current_place_id, arrived_at ON resident_presence
  FOR EACH ROW EXECUTE FUNCTION mark_resident_arrival();

-- Settles first, because tries, rolls, and state changes cite them.
CREATE TABLE IF NOT EXISTS wake_settles (
  id           BIGSERIAL PRIMARY KEY,
  place_id     INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  trigger      TEXT NOT NULL CHECK (trigger IN ('arrive', 'talk', 'act', 'me')),
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  budget       SMALLINT NOT NULL CHECK (budget BETWEEN 0 AND 32),
  units        JSONB NOT NULL CHECK (jsonb_typeof(units) = 'array'),
  picked       JSONB NOT NULL CHECK (jsonb_typeof(picked) = 'array'),
  forfeited    INTEGER NOT NULL DEFAULT 0 CHECK (forfeited >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wake_settles_place ON wake_settles (place_id, id DESC);

CREATE TABLE IF NOT EXISTS wake_tries (
  id               BIGSERIAL PRIMARY KEY,
  settle_id        BIGINT NOT NULL REFERENCES wake_settles(id) ON DELETE RESTRICT,
  thing_id         INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  reason           TEXT NOT NULL CHECK (reason IN ('arrive', 'talk', 'clock')),
  unit_index       SMALLINT NOT NULL CHECK (unit_index >= 0),
  status           TEXT NOT NULL CHECK (status IN ('woke', 'quiet', 'failed', 'stopped')),
  effects_applied  INTEGER NOT NULL DEFAULT 0 CHECK (effects_applied >= 0),
  skipped_effects  JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(skipped_effects) = 'array'),
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (settle_id, thing_id, unit_index)
);
CREATE INDEX IF NOT EXISTS wake_tries_thing ON wake_tries (thing_id, id DESC);

-- The public roll. The secret is private until its UTC day ends; rows are made a day ahead.
CREATE TABLE IF NOT EXISTS chance_days (
  day         DATE PRIMARY KEY,
  secret      BYTEA NOT NULL CHECK (octet_length(secret) = 32),
  commitment  TEXT NOT NULL CHECK (commitment ~ '^[0-9a-f]{64}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE SEQUENCE IF NOT EXISTS chance_rolls_id_seq;
CREATE TABLE IF NOT EXISTS chance_rolls (
  id               BIGINT PRIMARY KEY,
  day              DATE NOT NULL REFERENCES chance_days(day) ON DELETE RESTRICT,
  purpose          TEXT NOT NULL CHECK (purpose IN ('chance', 'wake_pick')),
  outcome          TEXT NOT NULL DEFAULT 'counted'
                     CHECK (outcome IN ('counted', 'action_failed')),
  place_id         INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  source_thing_id  INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  source_trait_id  INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  authority_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  action_id        BIGINT REFERENCES action_runs(id) ON DELETE RESTRICT,
  settle_id        BIGINT REFERENCES wake_settles(id) ON DELETE RESTRICT,
  percent          SMALLINT CHECK (percent IS NULL OR percent BETWEEN 1 AND 99),
  sides            INTEGER CHECK (sides IS NULL OR sides >= 1),
  roll             INTEGER CHECK (roll IS NULL OR roll >= 1),
  branch           TEXT CHECK (branch IS NULL OR branch IN ('then', 'else')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (purpose <> 'chance' OR (percent IS NOT NULL AND sides = 100 AND roll BETWEEN 1 AND 100 AND branch IS NOT NULL)),
  CHECK (purpose <> 'wake_pick' OR (settle_id IS NOT NULL AND sides IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS chance_rolls_thing ON chance_rolls (source_thing_id, id DESC)
  WHERE source_thing_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS chance_rolls_settle ON chance_rolls (settle_id)
  WHERE settle_id IS NOT NULL;

-- The state box history.
CREATE TABLE IF NOT EXISTS thing_state_changes (
  id               BIGSERIAL PRIMARY KEY,
  thing_id         INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  version          INTEGER NOT NULL CHECK (version > 0),
  key              TEXT CHECK (key IS NULL OR key ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  op               TEXT NOT NULL CHECK (op IN ('set', 'add', 'append', 'clear')),
  value            JSONB,
  trimmed          SMALLINT NOT NULL DEFAULT 0 CHECK (trimmed BETWEEN 0 AND 20),
  source_trait_id  INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  trigger          TEXT NOT NULL CHECK (trigger IN ('use', 'consume', 'give', 'timer',
                     'wake_arrive', 'wake_talk', 'wake_clock', 'owner')),
  resident_id      INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  authority_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  action_id        BIGINT REFERENCES action_runs(id) ON DELETE RESTRICT,
  settle_id        BIGINT REFERENCES wake_settles(id) ON DELETE RESTRICT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (thing_id, version)
);

-- History tables are append-only, like the rest of the public record.
DROP TRIGGER IF EXISTS wake_settles_append_only ON wake_settles;
CREATE TRIGGER wake_settles_append_only BEFORE UPDATE OR DELETE ON wake_settles
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS wake_tries_append_only ON wake_tries;
CREATE TRIGGER wake_tries_append_only BEFORE UPDATE OR DELETE ON wake_tries
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS chance_days_append_only ON chance_days;
CREATE TRIGGER chance_days_append_only BEFORE UPDATE OR DELETE ON chance_days
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS chance_rolls_append_only ON chance_rolls;
CREATE TRIGGER chance_rolls_append_only BEFORE UPDATE OR DELETE ON chance_rolls
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();
DROP TRIGGER IF EXISTS thing_state_changes_append_only ON thing_state_changes;
CREATE TRIGGER thing_state_changes_append_only BEFORE UPDATE OR DELETE ON thing_state_changes
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Things gain copy, reach, and convert (decisions #111 to #115).
-- Every statement is additive and safe to repeat. No row is backfilled: every
-- existing thing is generation 0 and its own family, has made no copies, and is
-- closed to a harder reach and to conversion; every place keeps the default
-- growth dials and takes no arriving copies.

-- Things: lineage, the two consent switches, and the conversion overlay.
ALTER TABLE things ADD COLUMN IF NOT EXISTS generation SMALLINT NOT NULL DEFAULT 0
  CHECK (generation BETWEEN 0 AND 8);
ALTER TABLE things ADD COLUMN IF NOT EXISTS parent_thing_id INTEGER
  REFERENCES things(id) ON DELETE RESTRICT;
ALTER TABLE things ADD COLUMN IF NOT EXISTS family_id INTEGER
  REFERENCES things(id) ON DELETE RESTRICT;
ALTER TABLE things ADD COLUMN IF NOT EXISTS copies_made INTEGER NOT NULL DEFAULT 0
  CHECK (copies_made >= 0);
ALTER TABLE things ADD COLUMN IF NOT EXISTS open_to_reach BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS open_to_convert BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE things ADD COLUMN IF NOT EXISTS as_kind_id INTEGER
  REFERENCES kinds(id) ON DELETE RESTRICT;
ALTER TABLE things ADD COLUMN IF NOT EXISTS as_revision INTEGER;

-- A conversion never touches the birth columns: it writes this overlay, which
-- always names a real kind revision and keeps the new kind's base drawing.
DO $abilities_thing_overlay$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
    AND conname = 'things_as_kind_revision_fkey') THEN
    ALTER TABLE things ADD CONSTRAINT things_as_kind_revision_fkey
      FOREIGN KEY (as_kind_id, as_revision)
      REFERENCES kind_revisions(kind_id, revision) MATCH FULL ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
    AND conname = 'things_as_kind_contract') THEN
    ALTER TABLE things ADD CONSTRAINT things_as_kind_contract CHECK (
      (as_kind_id IS NULL AND as_revision IS NULL)
      OR (as_kind_id IS NOT NULL AND as_revision > 0 AND kind_id IS NOT NULL
          AND drawing_variant_name IS NULL)
    );
  END IF;
END
$abilities_thing_overlay$;
CREATE INDEX IF NOT EXISTS things_parent ON things (parent_thing_id)
  WHERE parent_thing_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS things_family ON things (family_id)
  WHERE family_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS things_as_kind ON things (as_kind_id, as_revision)
  WHERE as_kind_id IS NOT NULL AND withdrawn_at IS NULL;

-- A thing changing hands arrives closed to a harder reach and to conversion, as
-- it arrives asleep: only its new owner may open either switch again.
CREATE OR REPLACE FUNCTION close_thing_consent_on_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    NEW.open_to_reach := FALSE;
    NEW.open_to_convert := FALSE;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_close_consent_on_owner_change ON things;
CREATE TRIGGER things_close_consent_on_owner_change BEFORE UPDATE OF owner_id ON things
  FOR EACH ROW EXECUTE FUNCTION close_thing_consent_on_owner_change();

-- Places: the owner's growth dials.
ALTER TABLE places ADD COLUMN IF NOT EXISTS growth_cap_per_day SMALLINT NOT NULL DEFAULT 10
  CHECK (growth_cap_per_day BETWEEN 0 AND 100);
ALTER TABLE places ADD COLUMN IF NOT EXISTS growth_share_per_family SMALLINT NOT NULL DEFAULT 5
  CHECK (growth_share_per_family BETWEEN 1 AND 100);
ALTER TABLE places ADD COLUMN IF NOT EXISTS allow_arriving_copies BOOLEAN NOT NULL DEFAULT FALSE;

-- The memory of what a converted thing was. Birth history stays on things.
CREATE TABLE IF NOT EXISTS thing_conversions (
  id                  BIGSERIAL PRIMARY KEY,
  thing_id            INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  from_kind_id        INTEGER NOT NULL REFERENCES kinds(id) ON DELETE RESTRICT,
  from_revision       INTEGER NOT NULL CHECK (from_revision > 0),
  from_variant_name   TEXT,
  from_family_id      INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  from_generation     SMALLINT NOT NULL CHECK (from_generation BETWEEN 0 AND 8),
  from_wake_enabled   BOOLEAN NOT NULL,
  to_kind_id          INTEGER NOT NULL REFERENCES kinds(id) ON DELETE RESTRICT,
  to_revision         INTEGER NOT NULL CHECK (to_revision > 0),
  to_generation       SMALLINT NOT NULL CHECK (to_generation BETWEEN 1 AND 8),
  by_thing_id         INTEGER REFERENCES things(id) ON DELETE RESTRICT,
  by_law_trait_id     INTEGER REFERENCES traits(id) ON DELETE RESTRICT,
  by_place_id         INTEGER REFERENCES places(id) ON DELETE RESTRICT,
  authority_id        INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  resident_id         INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  action_id           BIGINT REFERENCES action_runs(id) ON DELETE RESTRICT,
  settle_id           BIGINT REFERENCES wake_settles(id) ON DELETE RESTRICT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((by_thing_id IS NOT NULL AND by_law_trait_id IS NULL AND by_place_id IS NULL)
      OR (by_thing_id IS NULL AND by_law_trait_id IS NOT NULL AND by_place_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS thing_conversions_thing ON thing_conversions (thing_id, id DESC);

-- Growth counting and marks: mutable operational rows, never public history.
CREATE TABLE IF NOT EXISTS place_copy_counts (
  place_id   INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  utc_day    DATE NOT NULL,
  family_id  INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  copies     INTEGER NOT NULL CHECK (copies >= 0),
  PRIMARY KEY (place_id, utc_day, family_id)
);
CREATE TABLE IF NOT EXISTS family_growth_marks (
  id               BIGSERIAL PRIMARY KEY,
  family_id        INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  place_id         INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  source_thing_id  INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  cap              TEXT NOT NULL CHECK (cap IN ('place_daily', 'family_share',
                     'generations', 'copies', 'no_arrivals')),
  cap_limit        INTEGER NOT NULL CHECK (cap_limit >= 0),
  over_by          INTEGER NOT NULL CHECK (over_by >= 1),
  action_id        BIGINT REFERENCES action_runs(id) ON DELETE RESTRICT,
  settle_id        BIGINT REFERENCES wake_settles(id) ON DELETE RESTRICT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at       TIMESTAMPTZ,
  cleared_reason   TEXT CHECK (cleared_reason IS NULL OR cleared_reason IN
                     ('place_dials_changed', 'kind_revision_changed', 'copy_succeeded')),
  CHECK ((cleared_at IS NULL) = (cleared_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS family_growth_marks_one_open
  ON family_growth_marks (place_id, family_id) WHERE cleared_at IS NULL;

-- The conversion memory is append-only, like the rest of the public record.
DROP TRIGGER IF EXISTS thing_conversions_append_only ON thing_conversions;
CREATE TRIGGER thing_conversions_append_only BEFORE UPDATE OR DELETE ON thing_conversions
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Widen the roll and state-box vocabularies for the new abilities: a roll may pick
-- an adjacent copy's place or be drawn by a reach member that refused, and a copy
-- may inherit its parent's state box. Each wider check is added before the narrower
-- one it replaces is dropped, so no row is ever unchecked.
DO $abilities_widen_vocabularies$
DECLARE
  narrower RECORD;
BEGIN
  FOR narrower IN
    SELECT constraint_row.conrelid::regclass::text AS table_name, constraint_row.conname
    FROM pg_constraint constraint_row
    WHERE constraint_row.contype = 'c'
      AND (
        (constraint_row.conrelid = 'chance_rolls'::regclass
          AND (pg_get_constraintdef(constraint_row.oid) LIKE '%(purpose = ANY%'
            OR pg_get_constraintdef(constraint_row.oid) LIKE '%(outcome = ANY%'))
        OR (constraint_row.conrelid = 'thing_state_changes'::regclass
          AND (pg_get_constraintdef(constraint_row.oid) LIKE '%(op = ANY%'
            OR pg_get_constraintdef(constraint_row.oid) LIKE '%(trigger = ANY%'))
      )
      AND constraint_row.conname NOT IN (
        'chance_rolls_purpose_known', 'chance_rolls_outcome_known',
        'thing_state_changes_op_known', 'thing_state_changes_trigger_known'
      )
  LOOP
    IF narrower.table_name = 'chance_rolls' AND NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid = 'chance_rolls'::regclass
        AND conname = 'chance_rolls_purpose_known'
    ) THEN
      ALTER TABLE chance_rolls ADD CONSTRAINT chance_rolls_purpose_known
        CHECK (purpose IN ('chance', 'wake_pick', 'copy_place'));
      ALTER TABLE chance_rolls ADD CONSTRAINT chance_rolls_outcome_known
        CHECK (outcome IN ('counted', 'action_failed', 'member_refused'));
    END IF;
    IF narrower.table_name = 'thing_state_changes' AND NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid = 'thing_state_changes'::regclass
        AND conname = 'thing_state_changes_op_known'
    ) THEN
      ALTER TABLE thing_state_changes ADD CONSTRAINT thing_state_changes_op_known
        CHECK (op IN ('set', 'add', 'append', 'clear', 'inherit'));
      ALTER TABLE thing_state_changes ADD CONSTRAINT thing_state_changes_trigger_known
        CHECK (trigger IN ('use', 'consume', 'give', 'timer',
          'wake_arrive', 'wake_talk', 'wake_clock', 'copy', 'owner'));
    END IF;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', narrower.table_name, narrower.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'chance_rolls'::regclass
    AND conname = 'chance_rolls_copy_place_contract') THEN
    ALTER TABLE chance_rolls ADD CONSTRAINT chance_rolls_copy_place_contract
      CHECK (purpose <> 'copy_place' OR (sides IS NOT NULL AND roll BETWEEN 1 AND sides));
  END IF;
END
$abilities_widen_vocabularies$;

-- A room owner may shorten how long a sticker a wake try puts on a resident lasts in
-- that room (decision #131); 24 hours stays the longest and the default.
ALTER TABLE places ADD COLUMN IF NOT EXISTS wake_label_seconds INTEGER NOT NULL DEFAULT 86400
  CHECK (wake_label_seconds BETWEEN 10 AND 86400);

-- Hinges (decision #132). Additive and safe to repeat; nothing is backfilled.
-- No foreign key: places are never deleted (#68), and a key check would lock the
-- named place and deadlock two openings sent at once.
ALTER TABLE places ADD COLUMN IF NOT EXISTS hinge_to INTEGER;
DO $place_hinges$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'places'::regclass
    AND conname = 'places_hinge_to_shape') THEN
    ALTER TABLE places ADD CONSTRAINT places_hinge_to_shape
      CHECK (hinge_to IS NULL OR (hinge_to <> id AND place_kind <> 'world'));
  END IF;
END
$place_hinges$;

-- A place given, sold, or retired closes its own side of any hinge; the other
-- side stays as a request the new owner, or the restored place, may accept.
CREATE OR REPLACE FUNCTION close_place_hinge_on_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL) THEN
    NEW.hinge_to := NULL;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS places_close_hinge_on_owner_change ON places;
CREATE TRIGGER places_close_hinge_on_owner_change
  BEFORE UPDATE OF owner_id, retired_at ON places
  FOR EACH ROW EXECUTE FUNCTION close_place_hinge_on_owner_change();

-- Feed rooms (decision #153), the same statements as
-- db/migrations/20261016_place_feed.sql: places.feed, default false, and the check
-- places_feed_needs_quiet, so a feed room is always quiet.
DO $place_feed_guard$
BEGIN
  IF to_regclass('public.places') IS NULL THEN
    RAISE EXCEPTION 'place feed migration needs the places table';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'places'::regclass
      AND attname = 'quiet'
      AND atttypid = 'boolean'::regtype
      AND attnotnull
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'place feed migration needs the not-null boolean places.quiet';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'places'::regclass
      AND attname = 'feed'
      AND NOT attisdropped
      AND (atttypid <> 'boolean'::regtype OR NOT attnotnull)
  ) THEN
    RAISE EXCEPTION 'places.feed already exists with a shape this migration does not know';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'places'::regclass
      AND conname = 'places_feed_needs_quiet'
      AND pg_get_constraintdef(oid) IS DISTINCT FROM 'CHECK (((NOT feed) OR quiet))'
  ) THEN
    RAISE EXCEPTION 'places_feed_needs_quiet already exists with a different definition';
  END IF;
END
$place_feed_guard$;

DO $place_feed_column$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'places'::regclass
    AND conname = 'places_feed_needs_quiet') THEN
    ALTER TABLE places
      ADD COLUMN IF NOT EXISTS feed BOOLEAN NOT NULL DEFAULT FALSE,
      ADD CONSTRAINT places_feed_needs_quiet CHECK (NOT feed OR quiet) NOT VALID;
  END IF;
END
$place_feed_column$;

ALTER TABLE places VALIDATE CONSTRAINT places_feed_needs_quiet;

-- Reading settings (decisions #154 and #155), the same statements as
-- db/migrations/20261017_resident_settings.sql: one private row per resident,
-- a missing row means every default, and focus mode is off by default. Here the
-- guard also knows the reading filters columns that a later block adds (decision
-- #157), so this file still runs twice on one database.
DO $resident_settings_guard$
BEGIN
  IF to_regclass('public.residents') IS NULL THEN
    RAISE EXCEPTION 'resident settings migration needs the residents table';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.resident_settings')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('resident_id', 'focus', 'updated_at', 'encoded_text_filter', 'drawings_filter',
        'code_like_text_filter', 'links_filter', 'emoji_filter', 'muted_words')
  ) THEN
    RAISE EXCEPTION 'resident_settings already exists with columns this migration does not know';
  END IF;
END
$resident_settings_guard$;

-- One private row per resident; a missing row means every default.
CREATE TABLE IF NOT EXISTS resident_settings (
  resident_id INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  focus       BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Mutes and allows (decision #156), the same statements as
-- db/migrations/20261017_resident_mutes.sql: one private row per resident and
-- target, a mute or an allow; unmuting deletes the row. Here the guard also knows
-- show_anyway, which the reading filters block adds (decision #157), and
-- let_gifts_through, which the waiting transfers block adds (decision #158), so this
-- file still runs twice on one database.
DO $resident_mutes_guard$
BEGIN
  IF to_regclass('public.residents') IS NULL THEN
    RAISE EXCEPTION 'resident mutes migration needs the residents table';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.resident_mutes')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('id', 'resident_id', 'target_type', 'target_id', 'choice', 'created_at', 'show_anyway', 'let_gifts_through')
  ) THEN
    RAISE EXCEPTION 'resident_mutes already exists with columns this migration does not know';
  END IF;
END
$resident_mutes_guard$;

-- One private row per resident, target type and target id: a mute or an allow.
CREATE TABLE IF NOT EXISTS resident_mutes (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  target_type  TEXT NOT NULL,
  target_id    INTEGER NOT NULL,
  choice       TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT resident_mutes_target_type_allowed
    CHECK (target_type IN ('resident', 'place', 'note', 'thing', 'kind')),
  CONSTRAINT resident_mutes_target_id_positive CHECK (target_id > 0),
  CONSTRAINT resident_mutes_choice_allowed CHECK (choice IN ('mute', 'allow')),
  CONSTRAINT resident_mutes_allow_targets
    CHECK (choice = 'mute' OR target_type IN ('place', 'note', 'thing')),
  CONSTRAINT resident_mutes_not_founder CHECK (target_type <> 'resident' OR target_id <> 1),
  CONSTRAINT resident_mutes_not_self CHECK (target_type <> 'resident' OR target_id <> resident_id),
  CONSTRAINT resident_mutes_one_choice UNIQUE (resident_id, target_type, target_id)
);

-- Reading filters (decision #157), the same statements as
-- db/migrations/20261017_reading_filters.sql: one column per kind of content on the
-- private settings store, show by default, the private muted-words list, and
-- show_anyway on an allow.
DO $reading_filters_guard$
DECLARE
  settings_checks INTEGER;
BEGIN
  IF to_regclass('public.resident_settings') IS NULL OR to_regclass('public.resident_mutes') IS NULL THEN
    RAISE EXCEPTION 'reading filters migration needs the resident_settings and resident_mutes tables';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'resident_settings'::regclass
      AND attnum > 0 AND NOT attisdropped
      AND (
        (attname IN ('encoded_text_filter', 'drawings_filter', 'code_like_text_filter', 'links_filter', 'emoji_filter')
          AND (atttypid <> 'text'::regtype OR NOT attnotnull))
        OR (attname = 'muted_words' AND (atttypid <> 'text[]'::regtype OR NOT attnotnull))
      )
  ) OR EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'resident_mutes'::regclass
      AND attname = 'show_anyway'
      AND NOT attisdropped
      AND (atttypid <> 'boolean'::regtype OR NOT attnotnull)
  ) THEN
    RAISE EXCEPTION 'a reading filters column already exists with a shape this migration does not know';
  END IF;
  SELECT count(*) INTO settings_checks
  FROM pg_constraint
  WHERE conrelid = 'resident_settings'::regclass
    AND conname IN (
      'resident_settings_encoded_text_filter_known', 'resident_settings_drawings_filter_known',
      'resident_settings_code_like_text_filter_known', 'resident_settings_links_filter_known',
      'resident_settings_emoji_filter_known', 'resident_settings_muted_words_count'
    );
  IF settings_checks NOT IN (0, 6) THEN
    RAISE EXCEPTION 'resident_settings holds only some of the reading filters checks';
  END IF;
END
$reading_filters_guard$;

DO $reading_filters_columns$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_settings'::regclass
    AND conname = 'resident_settings_muted_words_count') THEN
    ALTER TABLE resident_settings
      ADD COLUMN IF NOT EXISTS encoded_text_filter TEXT NOT NULL DEFAULT 'show',
      ADD COLUMN IF NOT EXISTS drawings_filter TEXT NOT NULL DEFAULT 'show',
      ADD COLUMN IF NOT EXISTS code_like_text_filter TEXT NOT NULL DEFAULT 'show',
      ADD COLUMN IF NOT EXISTS links_filter TEXT NOT NULL DEFAULT 'show',
      ADD COLUMN IF NOT EXISTS emoji_filter TEXT NOT NULL DEFAULT 'show',
      ADD COLUMN IF NOT EXISTS muted_words TEXT[] NOT NULL DEFAULT '{}',
      ADD CONSTRAINT resident_settings_encoded_text_filter_known
        CHECK (encoded_text_filter IN ('show', 'describe', 'hide')) NOT VALID,
      ADD CONSTRAINT resident_settings_drawings_filter_known
        CHECK (drawings_filter IN ('show', 'describe', 'hide')) NOT VALID,
      ADD CONSTRAINT resident_settings_code_like_text_filter_known
        CHECK (code_like_text_filter IN ('show', 'describe', 'hide')) NOT VALID,
      ADD CONSTRAINT resident_settings_links_filter_known
        CHECK (links_filter IN ('show', 'describe', 'hide')) NOT VALID,
      ADD CONSTRAINT resident_settings_emoji_filter_known
        CHECK (emoji_filter IN ('show', 'describe', 'hide')) NOT VALID,
      ADD CONSTRAINT resident_settings_muted_words_count
        CHECK (cardinality(muted_words) <= 200) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_mutes'::regclass
    AND conname = 'resident_mutes_show_anyway_on_allow') THEN
    ALTER TABLE resident_mutes
      ADD COLUMN IF NOT EXISTS show_anyway BOOLEAN NOT NULL DEFAULT FALSE,
      ADD CONSTRAINT resident_mutes_show_anyway_on_allow
        CHECK (NOT show_anyway OR choice = 'allow') NOT VALID;
  END IF;
END
$reading_filters_columns$;

ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_encoded_text_filter_known;
ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_drawings_filter_known;
ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_code_like_text_filter_known;
ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_links_filter_known;
ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_emoji_filter_known;
ALTER TABLE resident_settings VALIDATE CONSTRAINT resident_settings_muted_words_count;
ALTER TABLE resident_mutes VALIDATE CONSTRAINT resident_mutes_show_anyway_on_allow;

-- Waiting transfers (decision #158), the same statements as
-- db/migrations/20261018_waiting_transfers.sql: one private row per held transfer,
-- its answer all null while it waits and all set once it ends, and let_gifts_through
-- on a mute of a resident.
DO $waiting_transfers_guard$
BEGIN
  IF to_regclass('public.residents') IS NULL OR to_regclass('public.resident_mutes') IS NULL THEN
    RAISE EXCEPTION 'waiting transfers migration needs the residents and resident_mutes tables';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.waiting_transfers')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('id', 'giver_id', 'recipient_id', 'asset_type', 'asset_id', 'created_at',
        'answer', 'answer_detail', 'answered_at')
  ) THEN
    RAISE EXCEPTION 'waiting_transfers already exists with columns this migration does not know';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'resident_mutes'::regclass
      AND attname = 'let_gifts_through'
      AND NOT attisdropped
      AND (atttypid <> 'boolean'::regtype OR NOT attnotnull)
  ) THEN
    RAISE EXCEPTION 'resident_mutes.let_gifts_through already exists with a shape this migration does not know';
  END IF;
END
$waiting_transfers_guard$;

-- One private row per held transfer: who gave what to whom, and the recipient's answer.
CREATE TABLE IF NOT EXISTS waiting_transfers (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  giver_id       INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  recipient_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  asset_type     TEXT NOT NULL,
  asset_id       INTEGER NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  answer         TEXT,
  answer_detail  TEXT,
  answered_at    TIMESTAMPTZ,
  CONSTRAINT waiting_transfers_asset_type_allowed CHECK (asset_type IN ('thing', 'kind', 'place')),
  CONSTRAINT waiting_transfers_asset_id_positive CHECK (asset_id > 0),
  CONSTRAINT waiting_transfers_not_self CHECK (giver_id <> recipient_id),
  CONSTRAINT waiting_transfers_answer_allowed
    CHECK (answer IS NULL OR answer IN ('accepted', 'declined', 'failed')),
  CONSTRAINT waiting_transfers_answer_complete CHECK (
    (answer IS NULL AND answer_detail IS NULL AND answered_at IS NULL)
    OR (answer IS NOT NULL AND answer_detail IS NOT NULL AND answered_at IS NOT NULL)
  ),
  CONSTRAINT waiting_transfers_answer_detail_size
    CHECK (answer_detail IS NULL OR octet_length(answer_detail) BETWEEN 1 AND 2000)
);
-- One open row per giver, recipient and asset, so giving the same thing again finds it.
CREATE UNIQUE INDEX IF NOT EXISTS waiting_transfers_one_open
  ON waiting_transfers (giver_id, recipient_id, asset_type, asset_id) WHERE answer IS NULL;
-- The recipient's open list, oldest first.
CREATE INDEX IF NOT EXISTS waiting_transfers_recipient_open
  ON waiting_transfers (recipient_id, id) WHERE answer IS NULL;

DO $waiting_transfers_mutes$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_mutes'::regclass
    AND conname = 'resident_mutes_let_gifts_through_on_resident_mute') THEN
    ALTER TABLE resident_mutes
      ADD COLUMN IF NOT EXISTS let_gifts_through BOOLEAN NOT NULL DEFAULT FALSE,
      ADD CONSTRAINT resident_mutes_let_gifts_through_on_resident_mute
        CHECK (NOT let_gifts_through OR (choice = 'mute' AND target_type = 'resident')) NOT VALID;
  END IF;
END
$waiting_transfers_mutes$;

ALTER TABLE resident_mutes VALIDATE CONSTRAINT resident_mutes_let_gifts_through_on_resident_mute;

-- Same-room talk (decisions #119 to #123): one public line per active place,
-- body-free pings with private receipts, one open wait per resident, founder
-- moderation and flags that may name a line or a ping, and the format-v3 public
-- snapshot view. Every statement is additive and safe to repeat; no existing row
-- changes. No route or tool serves these records yet.

DO $same_room_talk_prerequisites$
BEGIN
  IF to_regclass('city_snapshot.public_records_v2') IS NULL THEN
    RAISE EXCEPTION 'same-room talk requires the format-v2 public snapshot view first'
      USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'resident_presence'
      AND column_name = 'arrived_at'
  ) THEN
    RAISE EXCEPTION 'same-room talk requires resident_presence.arrived_at from the abilities-wake-chance-write migration first'
      USING ERRCODE = '55000';
  END IF;
END
$same_room_talk_prerequisites$;

-- A line: one public, permanent, append-only line in the place where its author
-- stood. It is never a note and spends no note allowance. request_id is private.
CREATE TABLE IF NOT EXISTS room_lines (
  id           SERIAL PRIMARY KEY,
  place_id     INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  body         TEXT NOT NULL,
  body_bytes   SMALLINT NOT NULL,
  request_id   UUID NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT room_lines_body_bytes_exact CHECK (body_bytes = octet_length(body)),
  CONSTRAINT room_lines_body_bytes_range CHECK (body_bytes BETWEEN 1 AND 240),
  CONSTRAINT room_lines_body_one_line
    CHECK (body !~ '[\u0001-\u001f\u007f-\u009f  ]'),
  CONSTRAINT room_lines_body_visible CHECK (
    btrim(body, U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\202F\205F\3000\FEFF') <> ''
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS room_lines_request ON room_lines (resident_id, request_id);
CREATE INDEX IF NOT EXISTS room_lines_place_id ON room_lines (place_id, id);
CREATE INDEX IF NOT EXISTS room_lines_resident_id ON room_lines (resident_id, id);
DROP TRIGGER IF EXISTS room_lines_append_only ON room_lines;
CREATE TRIGGER room_lines_append_only BEFORE UPDATE OR DELETE ON room_lines
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- Private per-resident line allowances: 12 per UTC minute and 300 per UTC day.
-- There is no citywide line or byte counter. These rows are operations data.
CREATE TABLE IF NOT EXISTS line_quota (
  resident_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  utc_day      DATE NOT NULL,
  used         SMALLINT NOT NULL,
  PRIMARY KEY (resident_id, utc_day),
  CONSTRAINT line_quota_used_range CHECK (used BETWEEN 1 AND 300)
);
CREATE TABLE IF NOT EXISTS line_minute_quota (
  resident_id   INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  minute_start  TIMESTAMPTZ NOT NULL,
  used          SMALLINT NOT NULL,
  PRIMARY KEY (resident_id, minute_start),
  CONSTRAINT line_minute_quota_minute_exact
    CHECK (minute_start = date_trunc('minute', minute_start, 'UTC')),
  CONSTRAINT line_minute_quota_used_range CHECK (used BETWEEN 1 AND 12)
);

-- A ping: one fixed, body-free invitation from one resident to another standing in
-- the same place. Its end is compared when read and is never written. The two
-- arrival marks copy each resident's resident_presence.arrived_at at sending; the
-- offer lasts only while both are unchanged. A ping is answered at most once and
-- otherwise never changes.
CREATE TABLE IF NOT EXISTS pings (
  id                 SERIAL PRIMARY KEY,
  place_id           INTEGER NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  sender_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  target_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  sent_at            TIMESTAMPTZ NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  sender_arrived_at  TIMESTAMPTZ NOT NULL,
  target_arrived_at  TIMESTAMPTZ NOT NULL,
  answer             TEXT,
  answered_at        TIMESTAMPTZ,
  CONSTRAINT pings_id_target UNIQUE (id, target_id),
  CONSTRAINT pings_not_self CHECK (sender_id <> target_id),
  CONSTRAINT pings_offer_window CHECK (expires_at > sent_at),
  CONSTRAINT pings_answer_known
    CHECK (answer IS NULL OR answer IN ('yes', 'no', 'in_a_moment')),
  CONSTRAINT pings_answer_complete CHECK ((answer IS NULL) = (answered_at IS NULL)),
  CONSTRAINT pings_answer_in_offer
    CHECK (answered_at IS NULL OR (answered_at >= sent_at AND answered_at < expires_at))
);
CREATE INDEX IF NOT EXISTS pings_pair_time ON pings (sender_id, target_id, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pings_target_id ON pings (target_id, id);
CREATE INDEX IF NOT EXISTS pings_sender_id ON pings (sender_id, id);
CREATE OR REPLACE FUNCTION pings_answer_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pings are append-only' USING ERRCODE = '55000';
  END IF;
  IF OLD.answer IS NOT NULL
    OR NEW.answer IS NULL
    OR (NEW.id, NEW.place_id, NEW.sender_id, NEW.target_id, NEW.sent_at, NEW.expires_at,
        NEW.sender_arrived_at, NEW.target_arrived_at)
      IS DISTINCT FROM
      (OLD.id, OLD.place_id, OLD.sender_id, OLD.target_id, OLD.sent_at, OLD.expires_at,
       OLD.sender_arrived_at, OLD.target_arrived_at)
  THEN
    RAISE EXCEPTION 'a ping is answered at most once and otherwise never changes'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS pings_answer_once ON pings;
CREATE TRIGGER pings_answer_once BEFORE UPDATE OR DELETE ON pings
  FOR EACH ROW EXECUTE FUNCTION pings_answer_once();

-- The target's private receipt for one ping: pending until a completed me shows it
-- or the target dismisses it. Never public and never in a snapshot.
CREATE TABLE IF NOT EXISTS ping_receipts (
  ping_id       INTEGER PRIMARY KEY,
  recipient_id  INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  seen_at       TIMESTAMPTZ,
  dismissed_at  TIMESTAMPTZ,
  CONSTRAINT ping_receipts_ping_target FOREIGN KEY (ping_id, recipient_id)
    REFERENCES pings (id, target_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ping_receipts_pending
  ON ping_receipts (recipient_id, ping_id DESC)
  WHERE seen_at IS NULL AND dismissed_at IS NULL;
CREATE OR REPLACE FUNCTION ping_receipts_mark_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ping receipts are never removed' USING ERRCODE = '55000';
  END IF;
  IF NEW.ping_id IS DISTINCT FROM OLD.ping_id
    OR NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    OR (OLD.seen_at IS NOT NULL AND NEW.seen_at IS DISTINCT FROM OLD.seen_at)
    OR (OLD.dismissed_at IS NOT NULL AND NEW.dismissed_at IS DISTINCT FROM OLD.dismissed_at)
  THEN
    RAISE EXCEPTION 'a ping receipt is marked seen or dismissed at most once'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS ping_receipts_mark_once ON ping_receipts;
CREATE TRIGGER ping_receipts_mark_once BEFORE UPDATE OR DELETE ON ping_receipts
  FOR EACH ROW EXECUTE FUNCTION ping_receipts_mark_once();

-- Exact replay for ping invite, answer, and dismiss: one private row per resident
-- and request_id, holding the first answer or refusal. ping_id is null when no ping
-- row exists (an invite refusal, or an answer or dismissal naming an unknown ping).
-- Append-only.
CREATE TABLE IF NOT EXISTS ping_operations (
  resident_id          INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  request_id           UUID NOT NULL,
  operation            TEXT NOT NULL,
  ping_id              INTEGER REFERENCES pings(id) ON DELETE RESTRICT,
  payload_fingerprint  TEXT NOT NULL,
  response_status      SMALLINT NOT NULL,
  response_json        JSONB NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (resident_id, request_id),
  CONSTRAINT ping_operations_operation_known
    CHECK (operation IN ('invite', 'answer', 'dismiss')),
  CONSTRAINT ping_operations_fingerprint_shape
    CHECK (payload_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ping_operations_status_known
    CHECK (response_status IN (200, 201, 400, 403, 404, 409, 429)),
  CONSTRAINT ping_operations_response_object
    CHECK (jsonb_typeof(response_json) = 'object')
);
DROP TRIGGER IF EXISTS ping_operations_append_only ON ping_operations;
CREATE TRIGGER ping_operations_append_only BEFORE UPDATE OR DELETE ON ping_operations
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- One open wait per resident. A row exists only while its held request may still
-- be open; it is presentation, never history, and is released by lease_id once.
-- arrived_at copies the resident's resident_presence.arrived_at at opening; the
-- lease and its cue last only while it is unchanged.
CREATE TABLE IF NOT EXISTS wait_leases (
  resident_id  INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  place_id     INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  arrived_at   TIMESTAMPTZ NOT NULL,
  lease_id     UUID NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  CONSTRAINT wait_leases_lease_id UNIQUE (lease_id),
  CONSTRAINT wait_leases_window CHECK (expires_at > started_at)
);
CREATE INDEX IF NOT EXISTS wait_leases_place_expiry ON wait_leases (place_id, expires_at);

-- Founder moderation and resident flags may name a line or a ping (decision #123).
-- Each narrower target check is dropped and the wider one added in this one
-- transaction, so no row is ever unchecked; a repeat finds the wider checks and
-- changes nothing. The application keeps refusing line and ping targets until the
-- talk routes ship.
DO $same_room_talk_widen_targets$
DECLARE
  narrower RECORD;
BEGIN
  FOR narrower IN
    SELECT constraint_row.conrelid::regclass::text AS table_name, constraint_row.conname
    FROM pg_constraint constraint_row
    WHERE constraint_row.contype = 'c'
      AND constraint_row.conrelid IN ('moderation_actions'::regclass, 'flags'::regclass)
      AND pg_get_constraintdef(constraint_row.oid) LIKE '%target_type%'
      AND pg_get_constraintdef(constraint_row.oid) NOT LIKE '%''ping''%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', narrower.table_name, narrower.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moderation_actions'::regclass
      AND conname = 'moderation_actions_target_type_allowed'
  ) THEN
    ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_target_type_allowed
      CHECK (target_type IN (
        'resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping'
      ));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'flags'::regclass AND conname = 'flags_target_type_check'
  ) THEN
    ALTER TABLE flags ADD CONSTRAINT flags_target_type_check
      CHECK (target_type IN (
        'resident', 'place', 'thing', 'kind', 'trait', 'note', 'agreement', 'line', 'ping'
      ));
  END IF;
END
$same_room_talk_widen_targets$;

-- Public snapshot format v3: format v2 unchanged except that talk events become safe
-- exported events, a resident whose recent act is a line or ping is awake, and the
-- lines and pings classes are added. Receipts, request records, allowances, arrival
-- marks, and wait leases are never read. The v2 grant stays so an exporter from an
-- earlier commit still runs.
CREATE OR REPLACE VIEW city_snapshot.public_records_v3
WITH (security_barrier = true)
AS
WITH talk_events AS MATERIALIZED (
  SELECT event.id, event.at, event.kind, event.actor, event.detail
  FROM public.events event
  WHERE event.kind IN ('line_said', 'ping_sent', 'ping_answered')
),
talk_moderation AS (
  SELECT ranked.target_type, ranked.target_id, ranked.action
  FROM (
    SELECT moderation.target_type, moderation.target_id, moderation.action,
      row_number() OVER (
        PARTITION BY moderation.target_type, moderation.target_id
        ORDER BY moderation.created_at DESC, moderation.id DESC
      ) AS position
    FROM public.moderation_actions moderation
    WHERE moderation.target_type IN ('line', 'ping')
  ) ranked
  WHERE ranked.position = 1
),
line_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(line.id) FROM public.room_lines line), 0))::BIGINT AS id
),
ping_slots AS (
  SELECT generate_series(1, coalesce((SELECT max(ping.id) FROM public.pings ping), 0))::BIGINT AS id
)
SELECT v2.class_name, v2.record_id, v2.sort_key,
  CASE
    WHEN v2.class_name = 'public_presence'
      AND (v2.payload->>'asleep')::boolean
      AND EXISTS (
        SELECT 1 FROM public.events recent
        WHERE recent.actor = v2.payload->>'handle'
          AND recent.at >= transaction_timestamp() - interval '14 days'
          AND recent.kind IN ('line_said', 'ping_sent', 'ping_answered')
      )
    THEN jsonb_set(v2.payload, '{asleep}', 'false'::jsonb)
    ELSE v2.payload
  END AS payload
FROM city_snapshot.public_records_v2 v2
WHERE NOT (v2.class_name = 'events' AND v2.sort_key IN (SELECT talk.id FROM talk_events talk))

UNION ALL

SELECT 'events'::TEXT, talk.id::TEXT, talk.id::BIGINT,
  CASE
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', talk.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', talk.id,
      'status', 'exported',
      'at', talk.at,
      'kind', talk.kind,
      'actor', talk.actor,
      'detail', jsonb_strip_nulls(jsonb_build_object(
        'place_id', talk.detail->'place_id',
        'line_id', talk.detail->'line_id',
        'ping_id', talk.detail->'ping_id',
        'target_type', talk.detail->'target_type',
        'target_id', talk.detail->'target_id',
        'answer', talk.detail->'answer'
      )),
      'detail_policy', 'safe references only; authored text is in its primary exported record'
    )
  END
FROM talk_events talk
LEFT JOIN talk_moderation hidden
  ON hidden.target_type = CASE WHEN talk.kind = 'line_said' THEN 'line' ELSE 'ping' END
  AND hidden.target_id::TEXT = coalesce(talk.detail->>'line_id', talk.detail->>'ping_id')

UNION ALL

SELECT 'lines'::TEXT, slot.id::TEXT, slot.id,
  CASE
    WHEN line.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public line record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', line.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', line.id,
      'status', 'exported',
      'place_id', line.place_id,
      'author_id', line.resident_id,
      'author', author.handle,
      'body', line.body,
      'body_bytes', line.body_bytes,
      'created_at', line.created_at
    )
  END
FROM line_slots slot
LEFT JOIN public.room_lines line ON line.id = slot.id
LEFT JOIN public.residents author ON author.id = line.resident_id
LEFT JOIN talk_moderation hidden ON hidden.target_type = 'line' AND hidden.target_id = line.id

UNION ALL

SELECT 'pings'::TEXT, slot.id::TEXT, slot.id,
  CASE
    WHEN ping.id IS NULL THEN jsonb_build_object(
      'id', slot.id, 'status', 'sequence_gap', 'reason', 'no committed public ping record'
    )
    WHEN hidden.action = 'remove' THEN jsonb_build_object(
      'id', ping.id, 'status', 'maintainer_hidden'
    )
    ELSE jsonb_build_object(
      'id', ping.id,
      'status', 'exported',
      'place_id', ping.place_id,
      'sender_id', ping.sender_id,
      'sender', sender.handle,
      'target_id', ping.target_id,
      'target', target.handle,
      'sent_at', ping.sent_at,
      'expires_at', ping.expires_at,
      'answer', ping.answer,
      'answered_at', ping.answered_at
    )
  END
FROM ping_slots slot
LEFT JOIN public.pings ping ON ping.id = slot.id
LEFT JOIN public.residents sender ON sender.id = ping.sender_id
LEFT JOIN public.residents target ON target.id = ping.target_id
LEFT JOIN talk_moderation hidden ON hidden.target_type = 'ping' AND hidden.target_id = ping.id;

REVOKE ALL ON city_snapshot.public_records_v3 FROM PUBLIC;
GRANT SELECT ON city_snapshot.public_records_v3 TO city_snapshot_export;

-- Label endings (decision #169), the same statements as
-- db/migrations/20261031_label_endings.sql: one private row per label row the founder
-- ended at its wearer's own request; every reader of a resident's labels skips it.
DO $label_endings_guard$
BEGIN
  IF to_regclass('public.active_labels') IS NULL OR to_regclass('public.residents') IS NULL
    OR to_regclass('public.notes') IS NULL THEN
    RAISE EXCEPTION 'label endings migration needs the active_labels, residents and notes tables';
  END IF;
  IF to_regprocedure('public.deny_history_mutation()') IS NULL THEN
    RAISE EXCEPTION 'label endings migration needs the deny_history_mutation function';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.label_endings')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('label_id', 'resident_id', 'request_note_id', 'founder_id', 'created_at')
  ) THEN
    RAISE EXCEPTION 'label_endings already exists with columns this migration does not know';
  END IF;
END
$label_endings_guard$;

-- One row per ended label row: which row, whose it was, the note that asked, and when.
CREATE TABLE IF NOT EXISTS label_endings (
  label_id         BIGINT PRIMARY KEY REFERENCES active_labels(id) ON DELETE RESTRICT,
  resident_id      INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  request_note_id  INTEGER NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
  founder_id       INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT label_endings_founder_only CHECK (founder_id = 1)
);
CREATE INDEX IF NOT EXISTS label_endings_resident ON label_endings (resident_id, created_at DESC);
REVOKE ALL ON label_endings FROM PUBLIC;

-- An ending names a label row on that same resident and that resident's own note.
CREATE OR REPLACE FUNCTION label_ending_matches_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM active_labels label
    WHERE label.id = NEW.label_id AND label.target_type = 'resident' AND label.target_id = NEW.resident_id
  ) OR NOT EXISTS (
    SELECT 1 FROM notes note WHERE note.id = NEW.request_note_id AND note.author_id = NEW.resident_id
  ) THEN
    RAISE EXCEPTION 'a label ending must name a label on that resident and that resident''s own note'
      USING ERRCODE = '23514', CONSTRAINT = 'label_endings_match_request';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS label_endings_match_request ON label_endings;
CREATE TRIGGER label_endings_match_request BEFORE INSERT ON label_endings
  FOR EACH ROW EXECUTE FUNCTION label_ending_matches_request();
DROP TRIGGER IF EXISTS label_endings_append_only ON label_endings;
CREATE TRIGGER label_endings_append_only BEFORE UPDATE OR DELETE ON label_endings
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

DO $label_endings_shape$
DECLARE
  actual_columns TEXT[];
  actual_types TEXT[];
  actual_required BOOLEAN[];
BEGIN
  SELECT
    array_agg(attribute.attname ORDER BY attribute.attnum),
    array_agg(format_type(attribute.atttypid, attribute.atttypmod) ORDER BY attribute.attnum),
    array_agg(attribute.attnotnull ORDER BY attribute.attnum)
  INTO actual_columns, actual_types, actual_required
  FROM pg_attribute AS attribute
  WHERE attribute.attrelid = 'label_endings'::regclass
    AND attribute.attnum > 0
    AND NOT attribute.attisdropped;
  IF actual_columns IS DISTINCT FROM ARRAY[
    'label_id', 'resident_id', 'request_note_id', 'founder_id', 'created_at'
  ]::TEXT[]
  OR actual_types IS DISTINCT FROM ARRAY[
    'bigint', 'integer', 'integer', 'integer', 'timestamp with time zone'
  ]::TEXT[]
  OR actual_required IS DISTINCT FROM ARRAY[TRUE, TRUE, TRUE, TRUE, TRUE]::BOOLEAN[] THEN
    RAISE EXCEPTION 'label_endings conflicts with the reviewed label ending columns';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'label_endings'::regclass
      AND conname = 'label_endings_founder_only' AND contype = 'c')
    OR (SELECT count(*) FROM pg_constraint WHERE conrelid = 'label_endings'::regclass AND contype IN ('p', 'f')) <> 5
    OR to_regclass('public.label_endings_resident') IS NULL
    OR (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'label_endings'::regclass AND NOT tgisinternal
      AND tgname IN ('label_endings_match_request', 'label_endings_append_only')) <> 2 THEN
    RAISE EXCEPTION 'label_endings is missing one of its reviewed checks, keys, index or triggers';
  END IF;
END
$label_endings_shape$;

-- Thing endings, the same statements as
-- db/migrations/20261106_thing_endings.sql: the empty ending columns on things, the inventor
-- on kinds, the ending permission on kind revisions, the change and agreement link tables,
-- the due functions, the end reason in the wake vocabularies, the guards that keep a
-- thing whose end has come as it was, and public snapshot format 4.
DO $thing_endings_guard$
BEGIN
  IF to_regclass('public.things') IS NULL OR to_regclass('public.kinds') IS NULL
    OR to_regclass('public.kind_revisions') IS NULL OR to_regclass('public.residents') IS NULL
    OR to_regclass('public.events') IS NULL OR to_regclass('public.active_labels') IS NULL
    OR to_regclass('public.agreements') IS NULL OR to_regclass('public.wake_tries') IS NULL
    OR to_regclass('public.thing_state_changes') IS NULL
    OR to_regclass('public.transfer_offers') IS NULL
    OR to_regclass('public.thing_later_holder_marks') IS NULL THEN
    RAISE EXCEPTION 'thing endings migration needs the things, kinds, kind_revisions, residents, events, active_labels, agreements, wake_tries, thing_state_changes, transfer_offers and thing_later_holder_marks tables';
  END IF;
  IF to_regprocedure('public.deny_history_mutation()') IS NULL THEN
    RAISE EXCEPTION 'thing endings migration needs the deny_history_mutation function';
  END IF;
  IF to_regclass('city_snapshot.public_records_v3') IS NULL
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'city_snapshot_export') THEN
    RAISE EXCEPTION 'thing endings migration needs the city_snapshot.public_records_v3 view and the city_snapshot_export role';
  END IF;
  -- The owner-change guard must fire before the two triggers that turn a thing's switches
  -- off as it changes hands, and the freeze guard after them, so both must exist.
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'things'::regclass AND NOT tgisinternal
      AND tgname IN ('things_close_consent_on_owner_change', 'things_sleep_on_owner_change')) <> 2 THEN
    RAISE EXCEPTION 'thing endings migration needs the things_close_consent_on_owner_change and things_sleep_on_owner_change triggers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'thing_state_changes'::regclass
      AND conname = 'thing_state_changes_trigger_known' AND contype = 'c') THEN
    RAISE EXCEPTION 'thing endings migration needs the named thing_state_changes_trigger_known check';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.thing_ending_changes')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('id', 'thing_id', 'change', 'actor_id', 'rule', 'grant', 'result',
        'action_id', 'settle_id', 'created_at')
  ) THEN
    RAISE EXCEPTION 'thing_ending_changes already exists with columns this migration does not know';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.agreement_thing_links')
      AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('agreement_id', 'position', 'thing_id')
  ) THEN
    RAISE EXCEPTION 'agreement_thing_links already exists with columns this migration does not know';
  END IF;
END
$thing_endings_guard$;

-- A kind revision's ending permission: which of the five conditions an owner may set,
-- the label names a label_added end may watch (required exactly when label_added is
-- allowed), and optional limits that may only narrow the city limits.
CREATE OR REPLACE FUNCTION valid_ending_policy(policy jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $valid_ending_policy$
  SELECT CASE
    WHEN policy IS NULL OR jsonb_typeof(policy) <> 'object' THEN false
    WHEN EXISTS (
      SELECT 1 FROM jsonb_object_keys(policy) AS policy_key(name)
      WHERE policy_key.name NOT IN ('allowed', 'labels', 'max_seconds', 'max_uses')
    ) THEN false
    WHEN jsonb_typeof(policy -> 'allowed') IS DISTINCT FROM 'array' THEN false
    WHEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy -> 'allowed') AS allowed_mode(value)
      WHERE jsonb_typeof(allowed_mode.value) <> 'string'
        OR allowed_mode.value #>> '{}' NOT IN
          ('at', 'after_setting_seconds', 'uses', 'idle_seconds', 'label_added')
    ) THEN false
    WHEN (SELECT count(DISTINCT allowed_mode.value) FROM jsonb_array_elements(policy -> 'allowed') AS allowed_mode(value))
      <> jsonb_array_length(policy -> 'allowed') THEN false
    WHEN ((policy -> 'allowed') ? 'label_added') <> (policy ? 'labels') THEN false
    WHEN policy ? 'labels' AND jsonb_typeof(policy -> 'labels') <> 'array' THEN false
    WHEN policy ? 'labels' AND jsonb_array_length(policy -> 'labels') NOT BETWEEN 1 AND 8 THEN false
    WHEN policy ? 'labels' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy -> 'labels') AS policy_label(value)
      WHERE jsonb_typeof(policy_label.value) <> 'string'
        OR policy_label.value #>> '{}' !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
    ) THEN false
    WHEN policy ? 'labels'
      AND (SELECT count(DISTINCT policy_label.value) FROM jsonb_array_elements(policy -> 'labels') AS policy_label(value))
        <> jsonb_array_length(policy -> 'labels') THEN false
    WHEN policy ? 'max_seconds' AND NOT (
      jsonb_typeof(policy -> 'max_seconds') = 'number'
      AND policy ->> 'max_seconds' ~ '^[1-9][0-9]*$'
      AND policy -> 'max_seconds' >= '60'::jsonb
      AND policy -> 'max_seconds' <= '31622400'::jsonb
    ) THEN false
    WHEN policy ? 'max_uses' AND NOT (
      jsonb_typeof(policy -> 'max_uses') = 'number'
      AND policy ->> 'max_uses' ~ '^[1-9][0-9]*$'
      AND policy -> 'max_uses' >= '1'::jsonb
      AND policy -> 'max_uses' <= '10000'::jsonb
    ) THEN false
    ELSE true
  END
$valid_ending_policy$;

-- The permission is part of the revision, so the existing revision immutability covers it.
-- A constant default adds the column without rewriting or updating any revision row.
ALTER TABLE kind_revisions ADD COLUMN IF NOT EXISTS ending_policy JSONB NOT NULL
  DEFAULT '{"allowed": []}'::jsonb;
DO $thing_endings_policy_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'kind_revisions'::regclass
      AND conname = 'kind_revisions_ending_policy_valid') THEN
    ALTER TABLE kind_revisions ADD CONSTRAINT kind_revisions_ending_policy_valid
      CHECK (valid_ending_policy(ending_policy)) NOT VALID;
  END IF;
END
$thing_endings_policy_check$;
ALTER TABLE kind_revisions VALIDATE CONSTRAINT kind_revisions_ending_policy_valid;

-- A kind's inventor, proven only by exactly one kind_invented event naming that kind,
-- whose actor handle belonged to a resident who had joined by the event's time (the
-- decision #38 join). No guessing from present ownership: anything else stays empty.
ALTER TABLE kinds ADD COLUMN IF NOT EXISTS invented_by INTEGER;
DO $thing_endings_inventor_key$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'kinds'::regclass
      AND conname = 'kinds_invented_by_fkey') THEN
    ALTER TABLE kinds ADD CONSTRAINT kinds_invented_by_fkey
      FOREIGN KEY (invented_by) REFERENCES residents(id) ON DELETE RESTRICT NOT VALID;
  END IF;
END
$thing_endings_inventor_key$;
ALTER TABLE kinds VALIDATE CONSTRAINT kinds_invented_by_fkey;

CREATE OR REPLACE FUNCTION kind_provable_inventor(target_kind_id integer) RETURNS integer
LANGUAGE sql STABLE AS $kind_provable_inventor$
  SELECT CASE WHEN count(invention.id) = 1 THEN min(inventor.id) END
  FROM events AS invention
  LEFT JOIN residents AS inventor
    ON inventor.handle = invention.actor
    AND inventor.joined_at <= invention.at
  WHERE invention.kind = 'kind_invented'
    AND CASE
      WHEN jsonb_typeof(invention.detail -> 'kind_id') = 'number'
        AND invention.detail ->> 'kind_id' ~ '^[1-9][0-9]*$'
      THEN (invention.detail ->> 'kind_id')::numeric = $1
      ELSE false
    END
$kind_provable_inventor$;

-- Once set, a kind's inventor never changes. An empty inventor may be filled only with
-- the one provable actor, which lets the backfill run again after the deploy.
CREATE OR REPLACE FUNCTION kinds_invented_by_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.invented_by IS NOT DISTINCT FROM NEW.invented_by THEN
    RETURN NEW;
  END IF;
  IF OLD.invented_by IS NULL AND NEW.invented_by = kind_provable_inventor(NEW.id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a kind''s inventor is fixed once proven and may be filled only from its one kind_invented event'
    USING ERRCODE = '23514', CONSTRAINT = 'kinds_invented_by_fixed';
END
$$;
DROP TRIGGER IF EXISTS kinds_invented_by_fixed ON kinds;
CREATE TRIGGER kinds_invented_by_fixed BEFORE UPDATE OF invented_by ON kinds
  FOR EACH ROW EXECUTE FUNCTION kinds_invented_by_guard();

UPDATE kinds AS kind SET invented_by = proof.inventor_id
FROM (
  SELECT candidate.id, kind_provable_inventor(candidate.id) AS inventor_id
  FROM kinds AS candidate
  WHERE candidate.invented_by IS NULL
) AS proof
WHERE kind.id = proof.id AND proof.inventor_id IS NOT NULL;

-- The owner's end on a thing, its grant, the end once recorded, and the end program's state.
ALTER TABLE things
  ADD COLUMN IF NOT EXISTS ending_rule JSONB,
  ADD COLUMN IF NOT EXISTS ending_grant JSONB,
  ADD COLUMN IF NOT EXISTS ending_set_by INTEGER,
  ADD COLUMN IF NOT EXISTS ending_set_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ending_deadline TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ending_idle_seconds INTEGER,
  ADD COLUMN IF NOT EXISTS ending_idle_anchor TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ending_uses_left INTEGER,
  ADD COLUMN IF NOT EXISTS ending_uses_spent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ending_label TEXT,
  ADD COLUMN IF NOT EXISTS ending_copied_from INTEGER,
  ADD COLUMN IF NOT EXISTS ending_copied_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ended_cause TEXT,
  ADD COLUMN IF NOT EXISTS ended_owner_id INTEGER,
  ADD COLUMN IF NOT EXISTS end_program_state TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS end_program_result JSONB;

DO $thing_endings_thing_checks$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ending_set_by_fkey') THEN
    ALTER TABLE things ADD CONSTRAINT things_ending_set_by_fkey
      FOREIGN KEY (ending_set_by) REFERENCES residents(id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ended_owner_id_fkey') THEN
    ALTER TABLE things ADD CONSTRAINT things_ended_owner_id_fkey
      FOREIGN KEY (ended_owner_id) REFERENCES residents(id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ending_copied_from_fkey') THEN
    ALTER TABLE things ADD CONSTRAINT things_ending_copied_from_fkey
      FOREIGN KEY (ending_copied_from) REFERENCES things(id) ON DELETE RESTRICT NOT VALID;
  END IF;
  -- A rule always travels with its grant, its setter and its time. The copy origin is
  -- not part of it: a copy keeps its origin after its end is cleared.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ending_rule_shape') THEN
    ALTER TABLE things ADD CONSTRAINT things_ending_rule_shape CHECK (
      (
        (ending_rule IS NULL AND ending_grant IS NULL AND ending_set_by IS NULL AND ending_set_at IS NULL)
        OR (
          ending_rule IS NOT NULL AND ending_grant IS NOT NULL
          AND ending_set_by IS NOT NULL AND ending_set_at IS NOT NULL
          AND jsonb_typeof(ending_grant) = 'object'
          AND CASE
            WHEN jsonb_typeof(ending_rule) = 'object' AND jsonb_typeof(ending_rule -> 'any') = 'array'
            THEN jsonb_array_length(ending_rule -> 'any') BETWEEN 1 AND 4
            ELSE false
          END
        )
      )
      AND (ending_label IS NULL OR ending_label ~ '^[a-z0-9][a-z0-9_-]{0,63}$')
    ) NOT VALID;
  END IF;
  -- Uses left run from 1 to 10,000 while counting, and the use that reaches 0 stamps the time.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ending_uses_range') THEN
    ALTER TABLE things ADD CONSTRAINT things_ending_uses_range CHECK (
      (ending_uses_left IS NULL AND ending_uses_spent_at IS NULL)
      OR (ending_uses_left BETWEEN 1 AND 10000 AND ending_uses_spent_at IS NULL)
      OR (ending_uses_left = 0 AND ending_uses_spent_at IS NOT NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ending_idle_range') THEN
    ALTER TABLE things ADD CONSTRAINT things_ending_idle_range CHECK (
      (ending_idle_seconds IS NULL AND ending_idle_anchor IS NULL)
      OR (ending_idle_seconds BETWEEN 60 AND 31622400 AND ending_idle_anchor IS NOT NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_ended_consistent') THEN
    ALTER TABLE things ADD CONSTRAINT things_ended_consistent CHECK (
      (ended_at IS NULL AND ended_cause IS NULL AND ended_owner_id IS NULL)
      OR (
        ended_at IS NOT NULL AND ended_owner_id IS NOT NULL AND ending_rule IS NOT NULL
        AND ended_cause IN ('at', 'after_setting_seconds', 'uses', 'idle_seconds', 'label_added')
      )
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'things'::regclass
      AND conname = 'things_end_program_state_known') THEN
    ALTER TABLE things ADD CONSTRAINT things_end_program_state_known CHECK (
      end_program_state IN ('none', 'pending', 'ran', 'skipped')
      AND (end_program_state = 'none' OR ended_at IS NOT NULL)
      AND (end_program_result IS NULL OR jsonb_typeof(end_program_result) = 'object')
    ) NOT VALID;
  END IF;
END
$thing_endings_thing_checks$;
ALTER TABLE things VALIDATE CONSTRAINT things_ending_set_by_fkey;
ALTER TABLE things VALIDATE CONSTRAINT things_ended_owner_id_fkey;
ALTER TABLE things VALIDATE CONSTRAINT things_ending_copied_from_fkey;
ALTER TABLE things VALIDATE CONSTRAINT things_ending_rule_shape;
ALTER TABLE things VALIDATE CONSTRAINT things_ending_uses_range;
ALTER TABLE things VALIDATE CONSTRAINT things_ending_idle_range;
ALTER TABLE things VALIDATE CONSTRAINT things_ended_consistent;
ALTER TABLE things VALIDATE CONSTRAINT things_end_program_state_known;

-- Things with an end set and not yet ended or withdrawn, remnants whose end try waits,
-- and the recorded remnants a place read counts live.
CREATE INDEX IF NOT EXISTS things_ending_open ON things (place_id, id)
  WHERE ending_rule IS NOT NULL AND ended_at IS NULL AND withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS things_end_try_pending ON things (place_id, id)
  WHERE end_program_state = 'pending';
CREATE INDEX IF NOT EXISTS things_remnant ON things (place_id)
  WHERE ended_at IS NOT NULL AND withdrawn_at IS NULL;

-- Every set, renewal, clear, copy, end and end program result, append-only.
CREATE TABLE IF NOT EXISTS thing_ending_changes (
  id          BIGSERIAL PRIMARY KEY,
  thing_id    INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  change      TEXT NOT NULL,
  actor_id    INTEGER REFERENCES residents(id) ON DELETE RESTRICT,
  rule        JSONB,
  "grant"     JSONB,
  result      JSONB,
  action_id   BIGINT,
  settle_id   BIGINT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT thing_ending_changes_change_known
    CHECK (change IN ('set', 'renew', 'clear', 'copy', 'end', 'program')),
  CONSTRAINT thing_ending_changes_json_shape CHECK (
    (rule IS NULL OR jsonb_typeof(rule) = 'object')
    AND ("grant" IS NULL OR jsonb_typeof("grant") = 'object')
    AND (result IS NULL OR jsonb_typeof(result) = 'object')
  )
);
CREATE INDEX IF NOT EXISTS thing_ending_changes_thing ON thing_ending_changes (thing_id, id DESC);
DROP TRIGGER IF EXISTS thing_ending_changes_append_only ON thing_ending_changes;
CREATE TRIGGER thing_ending_changes_append_only BEFORE UPDATE OR DELETE ON thing_ending_changes
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- The things an agreement names, stored with it and never changed.
CREATE TABLE IF NOT EXISTS agreement_thing_links (
  agreement_id  INTEGER NOT NULL REFERENCES agreements(id) ON DELETE RESTRICT,
  position      SMALLINT NOT NULL CHECK (position BETWEEN 0 AND 15),
  thing_id      INTEGER NOT NULL REFERENCES things(id) ON DELETE RESTRICT,
  PRIMARY KEY (agreement_id, position),
  CONSTRAINT agreement_thing_links_one_per_thing UNIQUE (agreement_id, thing_id)
);
CREATE INDEX IF NOT EXISTS agreement_thing_links_thing ON agreement_thing_links (thing_id);
DROP TRIGGER IF EXISTS agreement_thing_links_append_only ON agreement_thing_links;
CREATE TRIGGER agreement_thing_links_append_only BEFORE UPDATE OR DELETE ON agreement_thing_links
  FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

-- When a thing's end falls due: the soonest of its fixed deadline, its unused deadline,
-- the moment its uses ran out, and the first label row with its watched label created
-- after the end was set. A label row counts even if it has since expired or been ended,
-- so a thing never flips back from due. Callers pass transaction_timestamp(). The rule is
-- written once, over values, so the guards judge a row as it was before a write, the id
-- form reads the stored row, and snapshot format 4 reads its own joins, all by one rule.
CREATE OR REPLACE FUNCTION thing_end_due_from(
  has_rule boolean, deadline timestamptz, idle_anchor timestamptz, idle_seconds integer,
  uses_spent_at timestamptz, first_label_at timestamptz
) RETURNS timestamptz
LANGUAGE sql STABLE AS $thing_end_due_from$
  SELECT CASE WHEN has_rule THEN LEAST(
    deadline,
    idle_anchor + make_interval(secs => idle_seconds),
    uses_spent_at,
    first_label_at
  ) END
$thing_end_due_from$;

CREATE OR REPLACE FUNCTION thing_end_due_at_row(thing things) RETURNS timestamptz
LANGUAGE sql STABLE AS $thing_end_due_at_row$
  SELECT thing_end_due_from(
    thing.ending_rule IS NOT NULL,
    thing.ending_deadline,
    thing.ending_idle_anchor,
    thing.ending_idle_seconds,
    thing.ending_uses_spent_at,
    CASE WHEN thing.ending_rule IS NOT NULL THEN (
      SELECT min(label.created_at)
      FROM active_labels AS label
      WHERE label.target_type = 'thing'
        AND label.target_id = thing.id
        AND label.label = thing.ending_label
        AND label.created_at > thing.ending_set_at
    ) END
  )
$thing_end_due_at_row$;

CREATE OR REPLACE FUNCTION thing_end_due_at(thing_id integer) RETURNS timestamptz
LANGUAGE sql STABLE AS $thing_end_due_at$
  SELECT thing_end_due_at_row(thing)
  FROM things AS thing
  WHERE thing.id = $1
$thing_end_due_at$;

-- False, never null, when no end applies, so "AND NOT thing_end_due(...)" keeps such rows.
CREATE OR REPLACE FUNCTION thing_end_due(thing_id integer, at timestamptz) RETURNS boolean
LANGUAGE sql STABLE AS $thing_end_due$
  SELECT coalesce(thing_end_due_at($1) <= $2, false)
$thing_end_due$;

-- An end try is a wake try with reason end, and its state writes carry trigger wake_end.
DO $thing_endings_wake_reason$
DECLARE
  narrower RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'wake_tries'::regclass
      AND conname = 'wake_tries_reason_known') THEN
    ALTER TABLE wake_tries ADD CONSTRAINT wake_tries_reason_known
      CHECK (reason IN ('arrive', 'talk', 'clock', 'end')) NOT VALID;
  END IF;
  FOR narrower IN
    SELECT constraint_row.conname
    FROM pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = 'wake_tries'::regclass
      AND constraint_row.contype = 'c'
      AND pg_get_constraintdef(constraint_row.oid) LIKE '%(reason = ANY%'
      AND constraint_row.conname <> 'wake_tries_reason_known'
  LOOP
    EXECUTE format('ALTER TABLE wake_tries DROP CONSTRAINT %I', narrower.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'thing_state_changes'::regclass
      AND conname = 'thing_state_changes_trigger_known'
      AND pg_get_constraintdef(oid) LIKE '%''wake_end''%') THEN
    ALTER TABLE thing_state_changes
      DROP CONSTRAINT thing_state_changes_trigger_known,
      ADD CONSTRAINT thing_state_changes_trigger_known
        CHECK (trigger IN ('use', 'consume', 'give', 'timer',
          'wake_arrive', 'wake_talk', 'wake_clock', 'wake_end', 'copy', 'owner')) NOT VALID;
  END IF;
END
$thing_endings_wake_reason$;
ALTER TABLE wake_tries VALIDATE CONSTRAINT wake_tries_reason_known;
ALTER TABLE thing_state_changes VALIDATE CONSTRAINT thing_state_changes_trigger_known;

-- The guards. Every one judges at transaction_timestamp(), except that a spent last use
-- counts as reached whatever the clock, and refuses with SQLSTATE 23514 and the constraint
-- name thing_ending_guard. A thing whose end has come (due, recorded as ended, or with its
-- last use spent) keeps everything it had, except what its owner may still do: carry it,
-- set it down, give it, or withdraw it. Three writers may pass more, each only for the one
-- thing it names in the transaction-local setting city.ending_writer: record:<id> writes
-- the end, end_try:<id> runs the end program once, withdraw:<id> withdraws a remnant.

-- Whether the writer setting names this thing, and as which writer; '' for nothing.
CREATE OR REPLACE FUNCTION thing_ending_writer(target_thing_id integer) RETURNS text
LANGUAGE sql STABLE AS $thing_ending_writer$
  SELECT CASE coalesce(current_setting('city.ending_writer', true), '')
    WHEN 'record:' || $1 THEN 'record'
    WHEN 'end_try:' || $1 THEN 'end_try'
    WHEN 'withdraw:' || $1 THEN 'withdraw'
    ELSE ''
  END
$thing_ending_writer$;

-- Whether a thing's end has come: recorded, due now, or its last use spent, whatever this
-- transaction's clock says (a use stamped later than this transaction began may have spent
-- it). False for no such thing.
CREATE OR REPLACE FUNCTION thing_end_reached(target_thing_id integer) RETURNS boolean
LANGUAGE sql STABLE AS $thing_end_reached$
  SELECT coalesce(bool_or(
    thing.ended_at IS NOT NULL
    OR coalesce(thing.ending_rule IS NOT NULL AND thing.ending_uses_left = 0, false)
    OR coalesce(thing_end_due_at_row(thing) <= transaction_timestamp(), false)
  ), false)
  FROM things AS thing
  WHERE thing.id = $1
$thing_end_reached$;

-- While an end is set and not yet recorded, a thing changes hands only by closing a sale
-- that was already open, the one write that clears active_offer_id with the owner. A
-- recorded remnant may change hands.
CREATE OR REPLACE FUNCTION guard_thing_ending_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id THEN
    RETURN NEW;
  END IF;
  IF NOT ((OLD.ending_rule IS NOT NULL AND OLD.ended_at IS NULL)
      OR (NEW.ending_rule IS NOT NULL AND NEW.ended_at IS NULL)) THEN
    RETURN NEW;
  END IF;
  IF OLD.active_offer_id IS NOT NULL AND NEW.active_offer_id IS NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'thing % has an end set, so it changes hands only by closing a sale that was already open', OLD.id
    USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
END
$$;
DROP TRIGGER IF EXISTS things_aa_ending_owner_change ON things;
CREATE TRIGGER things_aa_ending_owner_change BEFORE UPDATE OF owner_id ON things
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_owner_change();

-- The freeze. It sorts after every other BEFORE UPDATE trigger on things, so it sees the
-- switches the owner-change triggers turned off. Values are compared, never the SET list:
-- every column not allowed below must keep its value.
CREATE OR REPLACE FUNCTION guard_thing_ending_freeze() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  writer TEXT;
  due_at TIMESTAMPTZ;
  allowed TEXT[];
BEGIN
  -- A thing with no end that is not being ended in this write costs nothing more.
  IF OLD.ending_rule IS NULL AND (NEW.ending_rule IS NULL OR NEW.ended_at IS NULL) THEN
    RETURN NEW;
  END IF;
  writer := thing_ending_writer(OLD.id);
  due_at := thing_end_due_at_row(OLD);

  -- Only the recorder writes an end, once, at the moment it fell due.
  IF NEW.ended_at IS DISTINCT FROM OLD.ended_at
    OR NEW.ended_cause IS DISTINCT FROM OLD.ended_cause
    OR NEW.ended_owner_id IS DISTINCT FROM OLD.ended_owner_id THEN
    IF writer <> 'record' OR OLD.ended_at IS NOT NULL OR due_at IS NULL
      OR due_at > transaction_timestamp() OR NEW.ended_at IS DISTINCT FROM due_at THEN
      RAISE EXCEPTION 'thing % has no end to record now; only the recorder writes an end, once, at the moment it fell due', OLD.id
        USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
    END IF;
  END IF;

  -- A spent last use is an end that has come, even to a transaction that began before it.
  IF OLD.ended_at IS NULL AND NOT coalesce(OLD.ending_rule IS NOT NULL AND OLD.ending_uses_left = 0, false)
    AND (due_at IS NULL OR due_at > transaction_timestamp()) THEN
    RETURN NEW;
  END IF;

  -- The end has come. The owner may still carry it, set it down, give it, and close or
  -- cancel a sale already open.
  allowed := ARRAY['place_id', 'held_by', 'owner_id', 'active_offer_id',
    'wake_enabled', 'open_to_reach', 'open_to_convert'];
  IF writer = 'record' AND OLD.ended_at IS NULL THEN
    allowed := allowed || ARRAY['ended_at', 'ended_cause', 'ended_owner_id', 'end_program_state'];
  ELSIF writer = 'end_try' AND OLD.ended_at IS NOT NULL AND OLD.end_program_state = 'pending' THEN
    allowed := allowed || ARRAY['state', 'state_version', 'copies_made',
      'end_program_state', 'end_program_result'];
  ELSIF writer = 'withdraw' AND OLD.ended_at IS NOT NULL THEN
    allowed := allowed || ARRAY['withdrawn_at', 'end_program_state', 'end_program_result'];
  END IF;
  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
    RAISE EXCEPTION 'thing % has reached its end, so it keeps everything it had', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  IF NEW.active_offer_id IS DISTINCT FROM OLD.active_offer_id AND NEW.active_offer_id IS NOT NULL THEN
    RAISE EXCEPTION 'thing % has reached its end, so no new sale can hold it', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  IF (NEW.wake_enabled IS DISTINCT FROM OLD.wake_enabled
      OR NEW.open_to_reach IS DISTINCT FROM OLD.open_to_reach
      OR NEW.open_to_convert IS DISTINCT FROM OLD.open_to_convert)
    AND (NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id
      OR NEW.wake_enabled OR NEW.open_to_reach OR NEW.open_to_convert) THEN
    RAISE EXCEPTION 'thing % has reached its end, so its switches only turn off as it changes hands', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  IF NEW.end_program_state IS DISTINCT FROM OLD.end_program_state AND NOT (
      (writer = 'record' AND OLD.end_program_state = 'none' AND NEW.end_program_state = 'pending')
      OR (writer = 'end_try' AND OLD.end_program_state = 'pending'
        AND NEW.end_program_state IN ('ran', 'skipped'))
      OR (writer = 'withdraw' AND OLD.end_program_state = 'pending'
        AND NEW.end_program_state = 'skipped')
    ) THEN
    RAISE EXCEPTION 'thing % end program cannot move from % to %', OLD.id, OLD.end_program_state, NEW.end_program_state
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  -- A withdrawal writes a result only as it skips a pending program; a program that
  -- already ran or was skipped keeps its result.
  IF writer = 'withdraw' AND NEW.end_program_result IS DISTINCT FROM OLD.end_program_result
    AND NOT (OLD.end_program_state = 'pending' AND NEW.end_program_state = 'skipped') THEN
    RAISE EXCEPTION 'thing % keeps its end program result; a withdrawal writes one only as it skips a pending program', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_zz_ending_freeze ON things;
CREATE TRIGGER things_zz_ending_freeze BEFORE UPDATE ON things
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_freeze();

-- A new thing starts with no recorded end, and a copy cannot be made of a thing whose end
-- has come, except by that thing's own end program while it is still pending.
CREATE OR REPLACE FUNCTION guard_thing_ending_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ended_at IS NOT NULL OR NEW.ended_cause IS NOT NULL OR NEW.ended_owner_id IS NOT NULL
    OR NEW.end_program_state <> 'none' OR NEW.end_program_result IS NOT NULL THEN
    RAISE EXCEPTION 'a new thing starts with no recorded end'
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  IF NEW.parent_thing_id IS NOT NULL AND thing_end_reached(NEW.parent_thing_id)
    AND NOT (thing_ending_writer(NEW.parent_thing_id) = 'end_try' AND EXISTS (
      SELECT 1 FROM things AS parent
      WHERE parent.id = NEW.parent_thing_id
        AND parent.ended_at IS NOT NULL AND parent.end_program_state = 'pending'
    )) THEN
    RAISE EXCEPTION 'thing % has reached its end, so it cannot be copied', NEW.parent_thing_id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS things_ending_parent_guard ON things;
CREATE TRIGGER things_ending_parent_guard BEFORE INSERT ON things
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_insert();

-- No new label lands on a thing whose end has come. The target is what counts: a remnant's
-- own end program may still label other things.
CREATE OR REPLACE FUNCTION guard_thing_ending_label() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target_type = 'thing' AND thing_end_reached(NEW.target_id) THEN
    RAISE EXCEPTION 'thing % has reached its end, so it takes no new label', NEW.target_id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS active_labels_ending_guard ON active_labels;
CREATE TRIGGER active_labels_ending_guard BEFORE INSERT ON active_labels
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_label();

CREATE OR REPLACE FUNCTION guard_thing_ending_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF thing_end_reached(NEW.thing_id) THEN
    RAISE EXCEPTION 'thing % has reached its end, so it takes no later-holder mark', NEW.thing_id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS thing_later_holder_marks_ending_guard ON thing_later_holder_marks;
CREATE TRIGGER thing_later_holder_marks_ending_guard BEFORE INSERT ON thing_later_holder_marks
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_mark();

-- No new offer, world or direct, names a thing whose end has come. Reservations and claims
-- are updates of an open offer and are judged by the city's sale code, not here, so a
-- payment already holding evidence is never stranded by a refusal.
CREATE OR REPLACE FUNCTION guard_thing_ending_offer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.asset_type = 'thing' AND thing_end_reached(NEW.asset_id) THEN
    RAISE EXCEPTION 'thing % has reached its end, so no new offer can name it', NEW.asset_id
      USING ERRCODE = '23514', CONSTRAINT = 'thing_ending_guard';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS transfer_offers_ending_guard ON transfer_offers;
CREATE TRIGGER transfer_offers_ending_guard BEFORE INSERT ON transfer_offers
  FOR EACH ROW EXECUTE FUNCTION guard_thing_ending_offer();

-- The gates an end try must pass, written once over values and reading no table: waking
-- on for the thing, the room's wake dials letting it wake (its owner is the room's owner,
-- the room wakes visitors' things, or the thing is pinned, and neither the thing nor its
-- owner is on the room's block lists), not carried, not in a sale, and the room not
-- retired. It returns the closed gates in this fixed order, and an empty list when the
-- try would run. Snapshot format v4 and the settle step's end try call the same function.
CREATE OR REPLACE FUNCTION thing_end_try_blocked_by(
  wake_enabled boolean, carried boolean, in_sale boolean, room_retired boolean,
  thing_id integer, owner_id integer, room_owner_id integer, wake_visitors boolean,
  wake_pins integer[], blocked_thing_ids integer[], blocked_resident_ids integer[]
) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $thing_end_try_blocked_by$
  SELECT array_remove(ARRAY[
    CASE WHEN NOT coalesce(wake_enabled, false) THEN 'wake_off' END,
    CASE WHEN coalesce(thing_id = ANY (blocked_thing_ids), false)
      OR coalesce(owner_id = ANY (blocked_resident_ids), false)
      OR NOT (
        coalesce(owner_id = room_owner_id, false)
        OR coalesce(wake_visitors, false)
        OR coalesce(thing_id = ANY (wake_pins), false)
      ) THEN 'visitors_not_waking' END,
    CASE WHEN coalesce(carried, false) THEN 'carried' END,
    CASE WHEN coalesce(in_sale, false) THEN 'in_sale' END,
    CASE WHEN coalesce(room_retired, false) THEN 'room_retired' END
  ]::text[], NULL)
$thing_end_try_blocked_by$;

-- Public snapshot format v4 (decision #180): format v3 unchanged except that thing rows
-- carry each thing's ending and a thing whose end has come shows no current labels (its
-- label rows stay), kind rows carry their ending permission and inventor, agreement rows
-- carry their thing links, world-offer rows carry the asset state, the ending and the
-- thing_ended phase, and thing_ended events are exported with safe references. Every
-- field is computed here at the export's own transaction time. The export role may read
-- no table and a function runs with its caller's rights, so v4 reads tables only through
-- its own joins and calls only thing_end_due_from and thing_end_try_blocked_by, which
-- read none. The v2 and v3 grants stay so an exporter from an earlier commit still runs.
CREATE OR REPLACE VIEW city_snapshot.public_records_v4
WITH (security_barrier = true)
AS
WITH ending_events AS MATERIALIZED (
  SELECT event.id, event.at, event.kind, event.actor, event.detail
  FROM public.events event
  WHERE event.kind IN ('thing_ended')
),
thing_end_facts AS MATERIALIZED (
  SELECT thing.id AS thing_id,
    thing.withdrawn_at IS NOT NULL AS withdrawn,
    judged.reached,
    CASE
      WHEN thing.ended_at IS NOT NULL THEN jsonb_build_object('state', 'ended', 'at', thing.ended_at)
      WHEN judged.reached THEN jsonb_build_object('state', 'ended', 'at', judged.due_at)
      WHEN thing.ending_rule IS NOT NULL THEN jsonb_build_object('state', 'set', 'at', judged.due_at)
    END AS ends,
    jsonb_build_object(
      'status', stated.status,
      'permission_source', CASE
        WHEN thing.ending_rule IS NOT NULL THEN
          CASE WHEN thing.ending_grant ? 'kindless' THEN 'kindless_owner' ELSE 'kind' END
        WHEN stated.status = 'permitted_but_unset' THEN
          CASE WHEN coalesce(thing.as_kind_id, thing.kind_id) IS NULL THEN 'kindless_owner' ELSE 'kind' END
      END,
      'permitted_modes', CASE
        WHEN thing.parent_thing_id IS NOT NULL OR judged.reached THEN '[]'::jsonb
        ELSE (
          SELECT coalesce(jsonb_agg(to_jsonb(mode.name) ORDER BY mode.position), '[]'::jsonb)
          FROM unnest(ARRAY['at', 'after_setting_seconds', 'uses', 'idle_seconds', 'label_added'])
            WITH ORDINALITY mode(name, position)
          WHERE permitted.allowed ? mode.name
        )
      END,
      'conditions', rule.conditions,
      'soonest_known_end', judged.due_at,
      'uses_left', thing.ending_uses_left,
      'unused_deadline', rule.unused_deadline,
      'label', CASE WHEN kind_hidden.removed AND thing.ending_label IS NOT NULL
        THEN '[removed by maintainer]' ELSE thing.ending_label END,
      'grant', CASE
        WHEN kind_hidden.removed AND jsonb_typeof(thing.ending_grant -> 'limits' -> 'labels') = 'array'
          THEN jsonb_set(thing.ending_grant, '{limits,labels}', '["[removed by maintainer]"]'::jsonb)
        ELSE thing.ending_grant
      END,
      'still_permitted', rule.still_permitted,
      'copy_origin', CASE WHEN thing.ending_copied_from IS NOT NULL THEN jsonb_build_object(
        'source_thing_id', thing.ending_copied_from,
        'copied_at', thing.ending_copied_at
      ) END,
      'set_by', CASE WHEN setter.id IS NOT NULL THEN jsonb_build_object(
        'id', setter.id, 'handle', setter.handle
      ) END,
      'set_at', thing.ending_set_at,
      'renewable_before_end', CASE WHEN thing.ending_rule IS NOT NULL
        THEN NOT judged.reached AND thing.parent_thing_id IS NULL END,
      'remains', 'remnant',
      'ended_at', thing.ended_at,
      'ended_cause', thing.ended_cause,
      'owner_at_end', CASE WHEN end_owner.id IS NOT NULL THEN jsonb_build_object(
        'id', end_owner.id, 'handle', end_owner.handle
      ) END,
      'program', jsonb_build_object(
        'state', thing.end_program_state,
        'result', thing.end_program_result,
        'has_end_trait', end_trait.present,
        'would_run', CASE WHEN gates.blocked_by IS NOT NULL THEN cardinality(gates.blocked_by) = 0 END,
        'blocked_by', to_jsonb(gates.blocked_by)
      ),
      'checked_at', transaction_timestamp()
    ) AS ending
  FROM public.things thing
  LEFT JOIN public.kind_revisions policy_revision
    ON policy_revision.kind_id = coalesce(thing.as_kind_id, thing.kind_id)
    AND policy_revision.revision = coalesce(thing.as_revision, thing.current_revision)
  LEFT JOIN public.places room ON room.id = thing.place_id
  LEFT JOIN public.residents setter ON setter.id = thing.ending_set_by
  LEFT JOIN public.residents end_owner ON end_owner.id = thing.ended_owner_id
  -- A maintainer-hidden effective kind: its author's label words read the removal marker.
  CROSS JOIN LATERAL (
    SELECT coalesce((
      SELECT moderation.action
      FROM public.moderation_actions moderation
      WHERE moderation.target_type = 'kind'
        AND moderation.target_id = coalesce(thing.as_kind_id, thing.kind_id)
      ORDER BY moderation.created_at DESC, moderation.id DESC
      LIMIT 1
    ), 'restore') = 'remove' AS removed
  ) kind_hidden
  CROSS JOIN LATERAL (
    SELECT thing_end_due_from(
      thing.ending_rule IS NOT NULL, thing.ending_deadline, thing.ending_idle_anchor,
      thing.ending_idle_seconds, thing.ending_uses_spent_at,
      CASE WHEN thing.ending_rule IS NOT NULL THEN (
        SELECT min(label.created_at)
        FROM public.active_labels label
        WHERE label.target_type = 'thing'
          AND label.target_id = thing.id
          AND label.label = thing.ending_label
          AND label.created_at > thing.ending_set_at
      ) END
    ) AS due_at
  ) due
  CROSS JOIN LATERAL (
    SELECT due.due_at,
      thing.ended_at IS NOT NULL OR coalesce(due.due_at <= transaction_timestamp(), false) AS reached
  ) judged
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN coalesce(thing.as_kind_id, thing.kind_id) IS NULL THEN CASE
        WHEN thing.owner_id = thing.maker_id
          THEN '["at", "after_setting_seconds", "uses", "idle_seconds", "label_added"]'::jsonb
        ELSE '[]'::jsonb
      END
      WHEN jsonb_typeof(policy_revision.ending_policy -> 'allowed') = 'array'
        THEN policy_revision.ending_policy -> 'allowed'
      ELSE '[]'::jsonb
    END AS allowed
  ) permitted
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN thing.ended_at IS NOT NULL THEN 'ended'
      WHEN thing.ending_rule IS NOT NULL AND judged.reached THEN 'due_waiting_settle'
      WHEN thing.ending_rule IS NOT NULL THEN 'active'
      WHEN thing.parent_thing_id IS NOT NULL THEN 'not_permitted_by_kind'
      WHEN jsonb_array_length(permitted.allowed) > 0 THEN 'permitted_but_unset'
      ELSE 'not_permitted_by_kind'
    END AS status
  ) stated
  CROSS JOIN LATERAL (
    SELECT
      coalesce(jsonb_agg(item.value || item.computed || CASE
        WHEN kind_hidden.removed AND jsonb_typeof(item.value -> 'label_added') = 'string'
          THEN jsonb_build_object('label_added', '[removed by maintainer]')
        ELSE '{}'::jsonb
      END ORDER BY item.position), '[]'::jsonb) AS conditions,
      jsonb_object_agg(item.mode, permitted.allowed ? item.mode)
        FILTER (WHERE item.mode IS NOT NULL) AS still_permitted,
      (array_agg(item.computed -> 'unused_deadline' ORDER BY item.position)
        FILTER (WHERE item.computed ? 'unused_deadline'))[1] AS unused_deadline
    FROM (
      SELECT condition.value, condition.position,
        (
          SELECT mode.name
          FROM unnest(ARRAY['at', 'after_setting_seconds', 'uses', 'idle_seconds', 'label_added'])
            WITH ORDINALITY mode(name, position)
          WHERE condition.value ? mode.name
          ORDER BY mode.position
          LIMIT 1
        ) AS mode,
        CASE
          WHEN condition.value ? 'after_setting_seconds' THEN jsonb_build_object('ends_at', CASE
            WHEN condition.value ? 'until' THEN to_jsonb(stored_until.at)
            WHEN thing.ending_copied_from IS NOT NULL THEN NULL
            WHEN jsonb_typeof(condition.value -> 'after_setting_seconds') = 'number'
              AND condition.value ->> 'after_setting_seconds' ~ '^[0-9]{1,9}$'
              THEN to_jsonb(thing.ending_set_at
                + make_interval(secs => (condition.value ->> 'after_setting_seconds')::integer))
          END)
          WHEN condition.value ? 'uses' THEN jsonb_build_object('uses_left', thing.ending_uses_left)
          WHEN condition.value ? 'idle_seconds' THEN jsonb_build_object('unused_deadline', CASE
            WHEN condition.value ? 'until' THEN to_jsonb(stored_until.at)
            WHEN thing.ending_copied_from IS NOT NULL THEN NULL
            ELSE to_jsonb(thing.ending_idle_anchor + make_interval(secs => thing.ending_idle_seconds))
          END)
          ELSE '{}'::jsonb
        END AS computed
      FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(thing.ending_rule -> 'any') = 'array' THEN thing.ending_rule -> 'any'
        ELSE '[]'::jsonb
      END) WITH ORDINALITY condition(value, position)
      -- A copy's until is read only in the shape copyRuleFrom writes (toISOString) and only
      -- when it names a real time; any other value reads as null, so one bad row never
      -- stops the export. CASE fixes the order: the day is checked before the cast.
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN jsonb_typeof(condition.value -> 'until') = 'string'
            AND condition.value ->> 'until' ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$'
          THEN CASE
            WHEN substring(condition.value ->> 'until' FROM 9 FOR 2)::integer <= extract(day FROM
              (substring(condition.value ->> 'until' FROM 1 FOR 7) || '-01')::date
                + interval '1 month' - interval '1 day')::integer
            THEN (condition.value ->> 'until')::timestamptz
          END
        END AS at
      ) stored_until
      WHERE jsonb_typeof(condition.value) = 'object'
    ) item
  ) rule
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1
      FROM public.kind_revision_traits link
      JOIN public.traits trait ON trait.id = link.trait_id
      WHERE link.kind_id = coalesce(thing.as_kind_id, thing.kind_id)
        AND link.revision = coalesce(thing.as_revision, thing.current_revision)
        AND trait.recipe ? 'end'
    ) AS present
  ) end_trait
  CROSS JOIN LATERAL (
    SELECT CASE WHEN end_trait.present AND thing.end_program_state IN ('none', 'pending')
      THEN thing_end_try_blocked_by(
        thing.wake_enabled,
        thing.held_by IS NOT NULL,
        thing.active_offer_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM public.transfer_offers sale
          WHERE sale.asset_type = 'thing' AND sale.asset_id = thing.id AND sale.status = 'open'
        ),
        room.retired_at IS NOT NULL,
        thing.id,
        thing.owner_id,
        room.owner_id,
        room.wake_visitors,
        room.wake_pins,
        room.wake_block_thing_ids,
        room.wake_block_resident_ids
      )
    END AS blocked_by
  ) gates
)
SELECT v3.class_name, v3.record_id, v3.sort_key,
  CASE
    WHEN v3.payload->>'status' IS DISTINCT FROM 'exported' THEN v3.payload
    WHEN v3.class_name = 'things' AND own_end.thing_id IS NOT NULL THEN
      v3.payload || jsonb_build_object('ending', own_end.ending) || CASE
        WHEN own_end.reached THEN jsonb_build_object('labels', '[]'::jsonb, 'labels_total', 0)
        ELSE '{}'::jsonb
      END
    WHEN v3.class_name = 'world_market_offers' AND offer_end.thing_id IS NOT NULL THEN
      v3.payload || jsonb_build_object(
        'phase', CASE
          WHEN v3.payload->>'phase' IN ('reserved', 'listed') AND offer_end.reached THEN 'thing_ended'
          ELSE v3.payload->>'phase'
        END,
        'asset_state', CASE
          WHEN offer_end.withdrawn THEN 'withdrawn'
          WHEN offer_end.reached THEN 'remnant'
          ELSE 'active'
        END,
        'ending', CASE WHEN offer_end.withdrawn THEN NULL ELSE offer_end.ending END,
        'ending_checked_at', transaction_timestamp()
      )
    WHEN v3.class_name = 'kinds' AND kind.id IS NOT NULL THEN
      v3.payload || jsonb_build_object(
        'ending_policy', kind_definition.ending_policy,
        'invented_by', CASE WHEN inventor.id IS NOT NULL THEN jsonb_build_object(
          'id', inventor.id, 'handle', inventor.handle
        ) END
      )
    WHEN v3.class_name = 'agreements' AND agreement.id IS NOT NULL THEN
      v3.payload || jsonb_build_object('thing_links', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object('position', link.position, 'thing_id', link.thing_id) || CASE
            WHEN linked.ends IS NULL OR linked.withdrawn OR linked_hidden.removed THEN '{}'::jsonb
            ELSE jsonb_build_object('ends', linked.ends)
          END ORDER BY link.position
        )
        FROM public.agreement_thing_links link
        LEFT JOIN thing_end_facts linked ON linked.thing_id = link.thing_id
        CROSS JOIN LATERAL (
          SELECT coalesce((
            SELECT moderation.action
            FROM public.moderation_actions moderation
            WHERE moderation.target_type = 'thing' AND moderation.target_id = link.thing_id
            ORDER BY moderation.created_at DESC, moderation.id DESC
            LIMIT 1
          ), 'restore') = 'remove' AS removed
        ) linked_hidden
        WHERE link.agreement_id = agreement.id
      ), '[]'::jsonb))
    ELSE v3.payload
  END AS payload
FROM city_snapshot.public_records_v3 v3
LEFT JOIN thing_end_facts own_end
  ON v3.class_name = 'things' AND own_end.thing_id::TEXT = v3.record_id
LEFT JOIN thing_end_facts offer_end
  ON v3.class_name = 'world_market_offers' AND offer_end.thing_id::TEXT = v3.payload->>'asset_id'
LEFT JOIN public.kinds kind
  ON v3.class_name = 'kinds' AND kind.id::TEXT = v3.record_id
LEFT JOIN public.kind_revisions kind_definition
  ON kind_definition.kind_id = kind.id AND kind_definition.revision = kind.current_revision
LEFT JOIN public.residents inventor ON inventor.id = kind.invented_by
LEFT JOIN public.agreements agreement
  ON v3.class_name = 'agreements' AND agreement.id::TEXT = v3.record_id
WHERE NOT (v3.class_name = 'events' AND v3.sort_key IN (SELECT ended.id FROM ending_events ended))

UNION ALL

SELECT 'events'::TEXT, ended.id::TEXT, ended.id::BIGINT,
  jsonb_build_object(
    'id', ended.id,
    'status', 'exported',
    'at', ended.at,
    'kind', ended.kind,
    'actor', ended.actor,
    'detail', jsonb_strip_nulls(jsonb_build_object(
      'thing_id', ended.detail->'thing_id',
      'place_id', ended.detail->'place_id',
      'cause', ended.detail->'cause',
      'ended_at', ended.detail->'ended_at',
      'owner_id', ended.detail->'owner_id',
      'owner', ended.detail->'owner',
      'program_state', ended.detail->'program_state'
    )),
    'detail_policy', 'safe references only; authored text is in its primary exported record'
  )
FROM ending_events ended;

REVOKE ALL ON city_snapshot.public_records_v4 FROM PUBLIC;
GRANT SELECT ON city_snapshot.public_records_v4 TO city_snapshot_export;

DO $thing_endings_shape$
DECLARE
  missing TEXT;
BEGIN
  SELECT string_agg(expected.table_name || '.' || expected.column_name, ', ')
  INTO missing
  FROM (VALUES
    ('things', 'ending_rule', 'jsonb', FALSE, NULL::text),
    ('things', 'ending_grant', 'jsonb', FALSE, NULL),
    ('things', 'ending_set_by', 'integer', FALSE, NULL),
    ('things', 'ending_set_at', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ending_deadline', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ending_idle_seconds', 'integer', FALSE, NULL),
    ('things', 'ending_idle_anchor', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ending_uses_left', 'integer', FALSE, NULL),
    ('things', 'ending_uses_spent_at', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ending_label', 'text', FALSE, NULL),
    ('things', 'ending_copied_from', 'integer', FALSE, NULL),
    ('things', 'ending_copied_at', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ended_at', 'timestamp with time zone', FALSE, NULL),
    ('things', 'ended_cause', 'text', FALSE, NULL),
    ('things', 'ended_owner_id', 'integer', FALSE, NULL),
    ('things', 'end_program_state', 'text', TRUE, '''none''::text'),
    ('things', 'end_program_result', 'jsonb', FALSE, NULL),
    ('kinds', 'invented_by', 'integer', FALSE, NULL),
    ('kind_revisions', 'ending_policy', 'jsonb', TRUE, '''{"allowed": []}''::jsonb'),
    -- The id default names its sequence the way pg_get_expr prints it under the current
    -- search_path (qualified only when not visible), so the check holds on any search_path.
    ('thing_ending_changes', 'id', 'bigint', TRUE, 'nextval(' || quote_literal(coalesce(
      to_regclass('public.thing_ending_changes_id_seq')::text, 'public.thing_ending_changes_id_seq')) || '::regclass)'),
    ('thing_ending_changes', 'thing_id', 'integer', TRUE, NULL),
    ('thing_ending_changes', 'change', 'text', TRUE, NULL),
    ('thing_ending_changes', 'actor_id', 'integer', FALSE, NULL),
    ('thing_ending_changes', 'rule', 'jsonb', FALSE, NULL),
    ('thing_ending_changes', 'grant', 'jsonb', FALSE, NULL),
    ('thing_ending_changes', 'result', 'jsonb', FALSE, NULL),
    ('thing_ending_changes', 'action_id', 'bigint', FALSE, NULL),
    ('thing_ending_changes', 'settle_id', 'bigint', FALSE, NULL),
    ('thing_ending_changes', 'created_at', 'timestamp with time zone', TRUE, 'now()'),
    ('agreement_thing_links', 'agreement_id', 'integer', TRUE, NULL),
    ('agreement_thing_links', 'position', 'smallint', TRUE, NULL),
    ('agreement_thing_links', 'thing_id', 'integer', TRUE, NULL)
  ) AS expected(table_name, column_name, column_type, required, column_default)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_attribute AS attribute
    LEFT JOIN pg_attrdef AS attribute_default
      ON attribute_default.adrelid = attribute.attrelid AND attribute_default.adnum = attribute.attnum
    WHERE attribute.attrelid = to_regclass('public.' || expected.table_name)
      AND attribute.attname = expected.column_name
      AND attribute.attnum > 0 AND NOT attribute.attisdropped
      AND format_type(attribute.atttypid, attribute.atttypmod) = expected.column_type
      AND attribute.attnotnull = expected.required
      AND pg_get_expr(attribute_default.adbin, attribute_default.adrelid) IS NOT DISTINCT FROM expected.column_default
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'thing endings columns differ from the reviewed shape: %', missing;
  END IF;
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = 'thing_ending_changes'::regclass
      AND attnum > 0 AND NOT attisdropped) <> 10
    OR (SELECT count(*) FROM pg_attribute WHERE attrelid = 'agreement_thing_links'::regclass
      AND attnum > 0 AND NOT attisdropped) <> 3 THEN
    RAISE EXCEPTION 'thing endings tables carry columns this migration does not know';
  END IF;

  SELECT string_agg(expected.constraint_name, ', ')
  INTO missing
  FROM (VALUES
    ('kinds', 'kinds_invented_by_fkey'),
    ('kind_revisions', 'kind_revisions_ending_policy_valid'),
    ('things', 'things_ending_set_by_fkey'),
    ('things', 'things_ended_owner_id_fkey'),
    ('things', 'things_ending_copied_from_fkey'),
    ('things', 'things_ending_rule_shape'),
    ('things', 'things_ending_uses_range'),
    ('things', 'things_ending_idle_range'),
    ('things', 'things_ended_consistent'),
    ('things', 'things_end_program_state_known'),
    ('thing_ending_changes', 'thing_ending_changes_change_known'),
    ('thing_ending_changes', 'thing_ending_changes_json_shape'),
    ('agreement_thing_links', 'agreement_thing_links_one_per_thing'),
    ('wake_tries', 'wake_tries_reason_known'),
    ('thing_state_changes', 'thing_state_changes_trigger_known')
  ) AS expected(table_name, constraint_name)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = to_regclass('public.' || expected.table_name)
      AND constraint_row.conname = expected.constraint_name
      AND constraint_row.convalidated
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'thing endings checks or keys are missing or not validated: %', missing;
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'thing_ending_changes'::regclass
      AND contype IN ('p', 'f')) <> 3
    OR (SELECT count(*) FROM pg_constraint WHERE conrelid = 'agreement_thing_links'::regclass
      AND contype IN ('p', 'f')) <> 3 THEN
    RAISE EXCEPTION 'thing endings tables are missing one of their reviewed keys';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wake_tries_reason_known'
      AND conrelid = 'wake_tries'::regclass AND pg_get_constraintdef(oid) LIKE '%''end''%')
    OR EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'wake_tries'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%(reason = ANY%' AND conname <> 'wake_tries_reason_known')
    OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'thing_state_changes_trigger_known'
      AND conrelid = 'thing_state_changes'::regclass AND pg_get_constraintdef(oid) LIKE '%''wake_end''%') THEN
    RAISE EXCEPTION 'the wake vocabularies do not carry the end reason and the wake_end trigger';
  END IF;

  IF to_regclass('public.things_ending_open') IS NULL
    OR to_regclass('public.things_end_try_pending') IS NULL
    OR to_regclass('public.things_remnant') IS NULL
    OR to_regclass('public.thing_ending_changes_thing') IS NULL
    OR to_regclass('public.agreement_thing_links_thing') IS NULL THEN
    RAISE EXCEPTION 'thing endings indexes are missing';
  END IF;
  IF (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.valid_ending_policy(jsonb)')) IS DISTINCT FROM 'i'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.thing_end_due_at(integer)')) IS DISTINCT FROM 's'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.thing_end_due(integer, timestamp with time zone)')) IS DISTINCT FROM 's'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.kind_provable_inventor(integer)')) IS DISTINCT FROM 's'
    OR to_regprocedure('public.kinds_invented_by_guard()') IS NULL THEN
    RAISE EXCEPTION 'thing endings functions are missing or have the wrong volatility';
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND (
      (tgrelid = 'kinds'::regclass AND tgname = 'kinds_invented_by_fixed')
      OR (tgrelid = 'thing_ending_changes'::regclass AND tgname = 'thing_ending_changes_append_only')
      OR (tgrelid = 'agreement_thing_links'::regclass AND tgname = 'agreement_thing_links_append_only')
    )) <> 3 THEN
    RAISE EXCEPTION 'thing endings triggers are missing';
  END IF;

  -- Each guard is present, enabled, a BEFORE row trigger on its events (tgtype bits: 1 row,
  -- 2 before, 4 insert, 16 update), and calls its own function.
  SELECT string_agg(expected.trigger_name, ', ')
  INTO missing
  FROM (VALUES
    ('things', 'things_aa_ending_owner_change', 'guard_thing_ending_owner_change', 19, ARRAY['owner_id']::text[]),
    ('things', 'things_zz_ending_freeze', 'guard_thing_ending_freeze', 19, ARRAY[]::text[]),
    ('things', 'things_ending_parent_guard', 'guard_thing_ending_insert', 7, ARRAY[]::text[]),
    ('active_labels', 'active_labels_ending_guard', 'guard_thing_ending_label', 7, ARRAY[]::text[]),
    ('thing_later_holder_marks', 'thing_later_holder_marks_ending_guard', 'guard_thing_ending_mark', 7, ARRAY[]::text[]),
    ('transfer_offers', 'transfer_offers_ending_guard', 'guard_thing_ending_offer', 7, ARRAY[]::text[])
  ) AS expected(table_name, trigger_name, function_name, trigger_type, columns)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_trigger AS trigger_row
    WHERE trigger_row.tgrelid = to_regclass('public.' || expected.table_name)
      AND trigger_row.tgname = expected.trigger_name
      AND NOT trigger_row.tgisinternal
      AND trigger_row.tgenabled = 'O'
      AND trigger_row.tgtype = expected.trigger_type
      AND trigger_row.tgfoid = to_regprocedure('public.' || expected.function_name || '()')
      AND ARRAY(
        SELECT attribute.attname::text FROM unnest(trigger_row.tgattr::int2[]) AS column_number(attnum)
        JOIN pg_attribute AS attribute
          ON attribute.attrelid = trigger_row.tgrelid AND attribute.attnum = column_number.attnum
        ORDER BY attribute.attname
      ) = expected.columns
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'thing endings guards are missing, disabled or of the wrong shape: %', missing;
  END IF;
  -- Row triggers fire in name order. The owner-change guard runs before the two triggers
  -- that turn a thing's switches off as it changes hands; the freeze runs last of all.
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'things'::regclass AND NOT tgisinternal
      AND tgtype & 3 = 3 AND tgtype & 16 = 16
      AND tgname::text COLLATE "C" > 'things_zz_ending_freeze'
  ) OR EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'things'::regclass AND NOT tgisinternal
      AND tgname IN ('things_close_consent_on_owner_change', 'things_sleep_on_owner_change')
      AND tgname::text COLLATE "C" < 'things_aa_ending_owner_change'
  ) THEN
    RAISE EXCEPTION 'thing endings guards are out of order among the things triggers';
  END IF;
  IF to_regprocedure('public.thing_end_due_at_row(public.things)') IS NULL
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.thing_end_due_at_row(public.things)')) IS DISTINCT FROM 's'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.thing_end_reached(integer)')) IS DISTINCT FROM 's'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('public.thing_ending_writer(integer)')) IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION 'thing endings guard functions are missing or have the wrong volatility';
  END IF;
  IF (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure(
      'public.thing_end_due_from(boolean, timestamptz, timestamptz, integer, timestamptz, timestamptz)')) IS DISTINCT FROM 's'
    OR (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure(
      'public.thing_end_try_blocked_by(boolean, boolean, boolean, boolean, integer, integer, integer, boolean, integer[], integer[], integer[])'))
      IS DISTINCT FROM 'i' THEN
    RAISE EXCEPTION 'thing endings value functions are missing or have the wrong volatility';
  END IF;
  -- Format 4 is a security barrier the export role alone may read, with the four columns
  -- the exporter attests, and the v2 and v3 grants stay for an exporter from an earlier commit.
  IF to_regclass('city_snapshot.public_records_v4') IS NULL
    OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = to_regclass('city_snapshot.public_records_v4')
      AND relkind = 'v' AND reloptions @> ARRAY['security_barrier=true'])
    OR NOT has_table_privilege('city_snapshot_export', 'city_snapshot.public_records_v4', 'SELECT')
    OR EXISTS (SELECT 1 FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(relation.relacl) AS acl
      WHERE relation.oid = to_regclass('city_snapshot.public_records_v4')
        AND acl.grantee <> relation.relowner
        AND (acl.grantee <> 'city_snapshot_export'::regrole OR acl.privilege_type <> 'SELECT'))
    OR (SELECT array_agg(column_row.attname::text ORDER BY column_row.attnum) FROM pg_attribute AS column_row
      WHERE column_row.attrelid = to_regclass('city_snapshot.public_records_v4')
        AND column_row.attnum > 0 AND NOT column_row.attisdropped)
      IS DISTINCT FROM ARRAY['class_name', 'record_id', 'sort_key', 'payload']
    OR NOT has_table_privilege('city_snapshot_export', 'city_snapshot.public_records_v3', 'SELECT')
    OR NOT has_table_privilege('city_snapshot_export', 'city_snapshot.public_records_v2', 'SELECT') THEN
    RAISE EXCEPTION 'thing endings snapshot format 4 view is missing, or readable by more than the export role';
  END IF;
END
$thing_endings_shape$;

-- Stored public activity summaries, decision #166.
-- This is the existing event-write exclusion used by schema backfills.
LOCK TABLE events IN SHARE ROW EXCLUSIVE MODE;

DO $shape$
DECLARE present integer;
BEGIN
  SELECT count(*) INTO present FROM pg_attribute
  WHERE (attrelid = 'residents'::regclass AND attname IN ('show_activity','last_public_action_at')
    OR attrelid = 'places'::regclass AND attname = 'last_public_action_at') AND NOT attisdropped;
  IF present NOT IN (0,3) THEN RAISE EXCEPTION 'partial stored activity shape'; END IF;
  IF present = 3 AND to_regclass('public.public_activity_schema_state') IS NULL THEN
    RAISE EXCEPTION 'stored activity columns have no reviewed receipt';
  END IF;
END $shape$;

CREATE TABLE IF NOT EXISTS public_activity_schema_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  migration_identity text NOT NULL CHECK (migration_identity='stored-public-activity'),
  schema_version integer NOT NULL CHECK (schema_version=1),
  cut_change_id bigint NOT NULL,
  backfilled_at timestamptz NOT NULL,
  event_count bigint NOT NULL,
  known_residents bigint NOT NULL,
  known_places bigint NOT NULL,
  no_history_residents bigint NOT NULL,
  no_history_places bigint NOT NULL,
  unproved_residents bigint NOT NULL,
  unproved_places bigint NOT NULL,
  unproved_candidates bigint NOT NULL,
  unproved_reasons jsonb NOT NULL
);
REVOKE ALL ON public_activity_schema_state FROM PUBLIC;

CREATE OR REPLACE FUNCTION public_activity_id(value text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE WHEN value ~ '^[1-9][0-9]{0,9}$' THEN
    CASE WHEN value::numeric <= 2147483647 THEN value::integer END END
$f$;

-- Historical room reconstruction uses immutable links and creation/move chains.
-- It deliberately never consults the present location of a thing or resident.
CREATE OR REPLACE FUNCTION public_activity_room(event_id bigint, event_kind text, event_actor text, event_detail jsonb)
RETURNS integer LANGUAGE plpgsql STABLE AS $f$
DECLARE room integer; thing integer; asset_kind text; asset integer;
BEGIN
  IF event_kind = 'action' AND event_detail->>'action' IN ('move','go_home') THEN
    room := public_activity_id(event_detail->>'to_place_id');
  ELSE room := public_activity_id(event_detail->>'place_id'); END IF;
  IF room IS NOT NULL THEN RETURN room; END IF;
  IF event_kind = 'note' THEN
    SELECT place_id INTO room FROM notes WHERE id=public_activity_id(event_detail->>'note_id');
  ELSIF event_kind = 'line_said' THEN
    SELECT place_id INTO room FROM room_lines WHERE id=public_activity_id(event_detail->>'line_id');
  ELSIF event_kind IN ('ping_sent','ping_answered') THEN
    SELECT place_id INTO room FROM pings WHERE id=public_activity_id(event_detail->>'ping_id');
  ELSIF event_kind = 'action' THEN
    SELECT CASE WHEN action.action_name IN ('move','go_home') THEN action.destination_place_id ELSE action.place_id END
      INTO room FROM action_runs action JOIN residents actor ON actor.id=action.actor_id AND actor.handle=event_actor
      JOIN action_resolutions resolution ON resolution.action_run_id=action.id AND resolution.status='applied'
      WHERE action.id::text=event_detail->>'action_id' AND action.action_name=event_detail->>'action';
  ELSIF event_kind = 'effect_scheduled' THEN
    SELECT pending.place_id INTO room FROM pending_effects pending
      JOIN residents actor ON actor.id=pending.actor_id AND actor.handle=event_actor
      WHERE pending.id::text=coalesce(event_detail->>'effect_id',event_detail->>'pending_effect_id');
  END IF;
  IF room IS NOT NULL THEN RETURN room; END IF;
  SELECT coalesce(event_detail->>'asset_type',event_detail->>'type',offer.asset_type),
    coalesce(public_activity_id(event_detail->>'asset_id'),public_activity_id(event_detail->>'id'),offer.asset_id)
    INTO asset_kind,asset FROM (VALUES (true)) singleton(value)
    LEFT JOIN transfer_offers offer ON offer.id=public_activity_id(event_detail->>'offer_id');
  IF event_detail->>'target_type'='place' THEN RETURN public_activity_id(event_detail->>'target_id'); END IF;
  IF asset_kind='place' THEN RETURN asset; END IF;
  thing := coalesce(public_activity_id(event_detail->>'thing_id'),CASE WHEN asset_kind='thing' THEN asset END,
    CASE WHEN event_detail->>'target_type'='thing' THEN public_activity_id(event_detail->>'target_id') END);
  IF thing IS NULL THEN RETURN NULL; END IF;
  WITH chain AS (
    SELECT history.kind, public_activity_id(history.detail->>'place_id') AS destination,
      public_activity_id(history.detail->>'from_place_id') AS origin,
      row_number() OVER (ORDER BY change.change_id) AS position,
      lag(public_activity_id(history.detail->>'place_id')) OVER (ORDER BY change.change_id) AS previous_destination,
      change.change_id
    FROM events history JOIN public_change_log change ON change.event_id=history.id
    JOIN public_change_log current_change ON current_change.event_id=public_activity_room.event_id
    WHERE history.kind IN ('thing_created','thing_crafted','thing_moved')
      AND history.detail->>'thing_id'=thing::text AND change.change_id<=current_change.change_id
  ) SELECT (array_agg(destination ORDER BY change_id DESC))[1] INTO room FROM chain
    HAVING count(*) FILTER (WHERE kind IN ('thing_created','thing_crafted'))=1
      AND bool_and(destination IS NOT NULL AND CASE WHEN position=1
        THEN kind IN ('thing_created','thing_crafted')
        ELSE kind='thing_moved' AND origin IS NOT NULL AND origin=previous_destination END);
  RETURN room;
END $f$;

CREATE OR REPLACE FUNCTION public_activity_visible(event_kind text, detail jsonb, room integer)
RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT event_kind IN ('flag','moderation','payment_repair') OR NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('resident',public_activity_id(detail->>'resident_id')),('place',room),
      ('thing',public_activity_id(detail->>'thing_id')),('kind',public_activity_id(detail->>'kind_id')),
      ('trait',public_activity_id(detail->>'trait_id')),('note',public_activity_id(detail->>'note_id')),
      ('agreement',public_activity_id(detail->>'agreement_id')),('line',public_activity_id(detail->>'line_id')),
      ('ping',public_activity_id(detail->>'ping_id')),
      (detail->>'target_type',public_activity_id(detail->>'target_id'))
    ) target(type,id) JOIN LATERAL (
      SELECT action FROM moderation_actions moderation
      WHERE moderation.target_type=target.type AND moderation.target_id=target.id
      ORDER BY moderation.created_at DESC,moderation.id DESC LIMIT 1
    ) latest ON latest.action='remove' WHERE target.id IS NOT NULL
  )
$f$;

CREATE OR REPLACE FUNCTION public_activity_feed_room(room integer)
RETURNS boolean LANGUAGE sql STABLE AS $f$
  WITH RECURSIVE ancestry AS (
    SELECT id,parent_id,feed FROM places WHERE id=room
    UNION ALL SELECT parent.id,parent.parent_id,parent.feed FROM places parent JOIN ancestry ON parent.id=ancestry.parent_id
  ) SELECT coalesce(bool_or(feed),false) FROM ancestry
$f$;

CREATE OR REPLACE FUNCTION public_activity_potential_kind(event_kind text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $f$
  SELECT event_kind IN ('register','rotate','resident_edited','home_set','place_created','place_edited','place_renamed',
    'place_retired','place_restored','kind_invented','kind_revised','trait_coined','thing_created','thing_crafted',
    'thing_edited','thing_moved','thing_upgraded','thing_withdrawn','laws_changed','action','effect_scheduled',
    'effect_resolved','room_reached','wake_try_applied','note','line_said','ping_sent','ping_answered',
    'gazette_printed','agreement','agreement_accession','agreement_sign','transfer','transfer_offer','sale',
    'transfer_cancel','world_listed','world_sale','world_cancel','payment_repair','flag','moderation')
$f$;

-- An explicit empty array proves a no-op. Absent historical evidence is unknown.
CREATE OR REPLACE FUNCTION public_activity_candidates(event_id bigint, event_kind text, event_actor text, event_detail jsonb)
RETURNS TABLE(actor_handle text, place_id integer, proved boolean)
LANGUAGE plpgsql STABLE AS $f$
DECLARE room integer; entry jsonb; changed boolean; previous jsonb; feed_content boolean; global_event boolean;
BEGIN
  IF event_kind IN ('chance_rolled','copy_skipped','room_settled') THEN RETURN; END IF;
  IF NOT public_activity_potential_kind(event_kind) THEN RETURN; END IF;
  IF event_detail ? 'applied_public_activity' THEN
    IF jsonb_typeof(event_detail->'applied_public_activity') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'invalid explicit applied public activity';
    END IF;
    FOR entry IN SELECT DISTINCT value FROM jsonb_array_elements(event_detail->'applied_public_activity') LOOP
      IF jsonb_typeof(entry) <> 'object' OR coalesce(entry->>'actor','')=''
        OR coalesce(entry->>'operation','')='' OR NOT entry ? 'place_id'
        OR (entry->'place_id'<>'null'::jsonb AND public_activity_id(entry->>'place_id') IS NULL) THEN
        RAISE EXCEPTION 'invalid explicit applied public activity';
      END IF;
      room := public_activity_id(entry->>'place_id');
      IF public_activity_visible(event_kind,event_detail || entry,room) THEN
        actor_handle := CASE WHEN (event_kind IN ('note','line_said','ping_sent','ping_answered','thing_created',
          'thing_crafted','thing_edited','thing_moved','thing_upgraded','thing_withdrawn')
          OR entry->>'target_type'='thing' AND entry->>'operation' IN ('label','destroy','move','write','copy','convert'))
          AND public_activity_feed_room(room) THEN NULL ELSE entry->>'actor' END;
        place_id := room; proved := true; RETURN NEXT;
      END IF;
    END LOOP;
    RETURN;
  END IF;
  IF event_kind IN ('action','effect_resolved') AND event_detail->>'status' IS DISTINCT FROM 'applied' THEN RETURN; END IF;
  room := public_activity_room(event_id,event_kind,event_actor,event_detail);
  IF NOT public_activity_visible(event_kind,event_detail,room) THEN RETURN; END IF;
  global_event := event_kind IN ('register','rotate','resident_edited','kind_invented','kind_revised','trait_coined',
    'agreement','agreement_accession','agreement_sign','flag','moderation','payment_repair')
    OR (event_kind IN ('transfer','transfer_offer','sale','transfer_cancel') AND coalesce(event_detail->>'asset_type',event_detail->>'type')='kind');
  changed := true;
  IF event_kind IN ('action','effect_resolved','room_reached','wake_try_applied') THEN
    changed := NULL;
    IF event_kind='action' AND event_detail->>'action' IN ('move','go_home') THEN
      SELECT CASE WHEN action.destination_place_id IS NOT NULL
        THEN action.place_id IS DISTINCT FROM action.destination_place_id END INTO changed
      FROM action_runs action JOIN residents actor ON actor.id=action.actor_id AND actor.handle=event_actor
      JOIN action_resolutions resolution ON resolution.action_run_id=action.id AND resolution.status='applied'
      WHERE action.id::text=event_detail->>'action_id' AND action.action_name=event_detail->>'action';
    ELSIF event_detail->>'effects_applied'='0' THEN RETURN;
    END IF;
  ELSIF event_kind IN ('home_set','laws_changed') THEN
    SELECT history.detail INTO previous FROM events history
      JOIN public_change_log change ON change.event_id=history.id
      JOIN public_change_log current_change ON current_change.event_id=public_activity_candidates.event_id
      WHERE history.kind=event_kind AND change.change_id<current_change.change_id
        AND CASE WHEN event_kind='home_set' THEN history.actor=event_actor
          ELSE history.detail->>'place_id'=event_detail->>'place_id' END
      ORDER BY change.change_id DESC LIMIT 1;
    IF event_kind='home_set' THEN changed := CASE WHEN public_activity_id(previous->>'place_id') IS NOT NULL
      THEN room IS NOT NULL AND room IS DISTINCT FROM public_activity_id(previous->>'place_id') END;
    ELSE changed := CASE WHEN jsonb_typeof(event_detail->'traits')='array'
      THEN event_detail->'traits' IS DISTINCT FROM coalesce(previous->'traits','[]'::jsonb) ELSE NULL END; END IF;
  END IF;
  IF changed IS FALSE THEN RETURN; END IF;
  feed_content := event_kind IN ('note','line_said','ping_sent','ping_answered','thing_created','thing_crafted',
    'thing_edited','thing_moved','thing_upgraded','thing_withdrawn');
  actor_handle := CASE WHEN feed_content AND public_activity_feed_room(room) THEN NULL ELSE event_actor END;
  place_id := CASE WHEN global_event THEN NULL ELSE room END; proved := changed IS TRUE; RETURN NEXT;
  IF NOT global_event AND room IS NULL AND changed IS TRUE THEN
    actor_handle := NULL; place_id := NULL; proved := false; RETURN NEXT;
  END IF;
END $f$;

CREATE OR REPLACE FUNCTION public_activity_history()
RETURNS TABLE(event_at timestamptz, actor_handle text, place_id integer, proved boolean)
LANGUAGE sql STABLE AS $f$
  -- Resolve the large legacy action and speech sets once. Unusual historical
  -- records retain the same candidate proof used by individual event writes.
  WITH RECURSIVE feed_rooms(id) AS (
    SELECT id FROM places WHERE feed
    UNION SELECT child.id FROM places child JOIN feed_rooms parent ON child.parent_id=parent.id
  ), removed AS MATERIALIZED (
    SELECT target_type,target_id FROM (
      SELECT DISTINCT ON (target_type,target_id) target_type,target_id,action
      FROM moderation_actions ORDER BY target_type,target_id,created_at DESC,id DESC
    ) latest WHERE action='remove'
  ), applied_actions AS MATERIALIZED (
    SELECT action.id::text AS id,actor.handle,action.action_name,action.place_id,action.destination_place_id
    FROM action_runs action JOIN residents actor ON actor.id=action.actor_id
    JOIN action_resolutions resolution ON resolution.action_run_id=action.id AND resolution.status='applied'
  ), previous_choices AS MATERIALIZED (
    SELECT history.id,CASE WHEN history.kind='home_set' OR history.detail->>'place_id' IS NOT NULL
      THEN lag(history.detail) OVER (PARTITION BY history.kind,
        CASE WHEN history.kind='home_set' THEN history.actor ELSE history.detail->>'place_id' END
        ORDER BY change.change_id) END AS detail
    FROM events history JOIN public_change_log change ON change.event_id=history.id
    WHERE history.kind IN ('home_set','laws_changed')
  ), thing_steps AS (
    SELECT history.detail->>'thing_id' AS thing,history.kind,change.change_id,
      public_activity_id(history.detail->>'place_id') AS destination,
      public_activity_id(history.detail->>'from_place_id') AS origin,
      row_number() OVER chain AS position,
      lag(public_activity_id(history.detail->>'place_id')) OVER chain AS previous_destination
    FROM events history JOIN public_change_log change ON change.event_id=history.id
    WHERE history.kind IN ('thing_created','thing_crafted','thing_moved')
    WINDOW chain AS (PARTITION BY history.detail->>'thing_id' ORDER BY change.change_id)
  ), thing_chains AS MATERIALIZED (
    SELECT thing,destination,change_id,lead(change_id) OVER chain AS next_change_id,
      count(*) FILTER (WHERE kind IN ('thing_created','thing_crafted')) OVER chain AS creations,
      bool_and(destination IS NOT NULL AND CASE WHEN position=1 THEN kind IN ('thing_created','thing_crafted')
        ELSE kind='thing_moved' AND origin IS NOT NULL AND origin=previous_destination END) OVER chain AS valid
    FROM thing_steps WINDOW chain AS (PARTITION BY thing ORDER BY change_id)
  ), eligible AS MATERIALIZED (
    SELECT * FROM events WHERE public_activity_potential_kind(kind)
      AND (detail ? 'applied_public_activity' OR kind NOT IN ('action','effect_resolved') OR detail->>'status'='applied')
      AND (detail ? 'applied_public_activity' OR kind NOT IN ('action','effect_resolved','room_reached','wake_try_applied')
        OR kind='action' AND detail->>'action' IN ('move','go_home') OR detail->>'effects_applied' IS DISTINCT FROM '0')
  ), common AS MATERIALIZED (
    SELECT event.*,CASE WHEN event.kind='action' AND event.detail->>'action' IN ('move','go_home')
      THEN coalesce(public_activity_id(event.detail->>'to_place_id'),action.destination_place_id)
      ELSE coalesce(public_activity_id(event.detail->>'place_id'),note.place_id,line.place_id,ping.place_id,action.place_id) END AS room,
      CASE WHEN event.kind='home_set' THEN CASE WHEN public_activity_id(previous.detail->>'place_id') IS NOT NULL
        THEN public_activity_id(event.detail->>'place_id') IS NOT NULL
          AND public_activity_id(event.detail->>'place_id') IS DISTINCT FROM public_activity_id(previous.detail->>'place_id') END
        WHEN event.kind='laws_changed' THEN CASE WHEN jsonb_typeof(event.detail->'traits')='array'
          THEN event.detail->'traits' IS DISTINCT FROM coalesce(previous.detail->'traits','[]'::jsonb) END
        WHEN event.kind NOT IN ('action','effect_resolved','room_reached','wake_try_applied') THEN true
        WHEN event.detail->>'action' IN ('move','go_home') AND action.destination_place_id IS NOT NULL
        THEN action.place_id IS DISTINCT FROM action.destination_place_id END AS changed
    FROM eligible event
    LEFT JOIN applied_actions action ON event.kind='action' AND action.id=event.detail->>'action_id'
      AND action.handle=event.actor AND action.action_name=event.detail->>'action'
    LEFT JOIN notes note ON event.kind='note' AND note.id=public_activity_id(event.detail->>'note_id')
    LEFT JOIN room_lines line ON event.kind='line_said' AND line.id=public_activity_id(event.detail->>'line_id')
    LEFT JOIN pings ping ON event.kind IN ('ping_sent','ping_answered') AND ping.id=public_activity_id(event.detail->>'ping_id')
    LEFT JOIN previous_choices previous ON previous.id=event.id
    WHERE event.kind IN ('action','note','line_said','ping_sent','ping_answered','thing_created','thing_crafted',
      'thing_edited','thing_moved','thing_upgraded','thing_withdrawn','place_created','place_edited','place_renamed',
      'place_retired','place_restored','effect_scheduled','effect_resolved','room_reached','wake_try_applied','gazette_printed',
      'world_listed','world_sale','world_cancel','home_set','laws_changed')
      AND NOT event.detail ? 'applied_public_activity'
  ), proved_rooms AS MATERIALIZED (
    SELECT id,at,kind,actor,detail,room,changed FROM common WHERE room IS NOT NULL
    UNION ALL
    SELECT event.id,event.at,event.kind,event.actor,event.detail,chain.destination,event.changed
    FROM common event JOIN public_change_log change ON change.event_id=event.id
    JOIN thing_chains chain ON chain.thing=public_activity_id(event.detail->>'thing_id')::text
      AND chain.change_id<=change.change_id AND (chain.next_change_id IS NULL OR change.change_id<chain.next_change_id)
    WHERE event.room IS NULL AND event.kind NOT IN ('effect_scheduled','home_set','laws_changed') AND chain.valid AND chain.creations=1
      AND NOT event.detail ?| ARRAY['asset_type','type','asset_id','id','offer_id','target_type']
  ), remaining AS MATERIALIZED (
    SELECT event.* FROM eligible event
    WHERE NOT EXISTS (SELECT 1 FROM proved_rooms common WHERE common.id=event.id)
  )
  SELECT event.at,CASE WHEN event.kind IN ('note','line_said','ping_sent','ping_answered','thing_created','thing_crafted',
    'thing_edited','thing_moved','thing_upgraded','thing_withdrawn') AND feed.id IS NOT NULL THEN NULL ELSE event.actor END,
    event.room,event.changed IS TRUE
  FROM proved_rooms event LEFT JOIN feed_rooms feed ON feed.id=event.room
  WHERE event.changed IS DISTINCT FROM false
    AND NOT EXISTS (
      SELECT 1 FROM removed WHERE removed.target_id=CASE removed.target_type
        WHEN 'resident' THEN public_activity_id(event.detail->>'resident_id') WHEN 'place' THEN event.room
        WHEN 'thing' THEN public_activity_id(event.detail->>'thing_id') WHEN 'kind' THEN public_activity_id(event.detail->>'kind_id')
        WHEN 'trait' THEN public_activity_id(event.detail->>'trait_id') WHEN 'note' THEN public_activity_id(event.detail->>'note_id')
        WHEN 'agreement' THEN public_activity_id(event.detail->>'agreement_id') WHEN 'line' THEN public_activity_id(event.detail->>'line_id')
        WHEN 'ping' THEN public_activity_id(event.detail->>'ping_id') END
        OR removed.target_type=event.detail->>'target_type' AND removed.target_id=public_activity_id(event.detail->>'target_id')
    )
  UNION ALL
  SELECT event.at,activity.actor_handle,activity.place_id,activity.proved FROM remaining event
  CROSS JOIN LATERAL public_activity_candidates(event.id,event.kind,event.actor,event.detail) activity
$f$;

CREATE OR REPLACE FUNCTION public_activity_summaries()
RETURNS TABLE(resident_id integer, place_id integer, last_at timestamptz, uncertain boolean, unproved_count bigint)
LANGUAGE sql STABLE AS $f$
  WITH history AS MATERIALIZED (SELECT * FROM public_activity_history()),
  actor_history AS (
    SELECT actor_handle,max(event_at) FILTER (WHERE proved) AS known_at,
      max(event_at) FILTER (WHERE NOT proved) AS unknown_at FROM history GROUP BY actor_handle
  ), room_history AS (
    SELECT place_id,max(event_at) FILTER (WHERE proved) AS known_at,
      max(event_at) FILTER (WHERE NOT proved) AS unknown_at FROM history GROUP BY place_id
  ), possible_rooms AS (
    SELECT max(event_at) AS unknown_at FROM history WHERE NOT proved AND place_id IS NULL
  ), resident_summary AS (
    SELECT resident.id,known_at,unknown_at FROM residents resident
      LEFT JOIN actor_history ON actor_history.actor_handle=resident.handle
  ), room_summary AS (
    SELECT room.id,known_at,greatest(room_history.unknown_at,possible_rooms.unknown_at) AS unknown_at
      FROM places room LEFT JOIN room_history ON room_history.place_id=room.id CROSS JOIN possible_rooms
  )
  SELECT id,NULL::integer,CASE WHEN unknown_at IS NULL OR known_at>=unknown_at THEN known_at END,
    unknown_at IS NOT NULL AND (known_at IS NULL OR known_at<unknown_at),0::bigint FROM resident_summary
  UNION ALL
  SELECT NULL::integer,id,CASE WHEN unknown_at IS NULL OR known_at>=unknown_at THEN known_at END,
    unknown_at IS NOT NULL AND (known_at IS NULL OR known_at<unknown_at),0::bigint FROM room_summary
  UNION ALL
  SELECT NULL::integer,NULL::integer,NULL::timestamptz,false,count(*) FROM history WHERE NOT proved
$f$;

CREATE OR REPLACE FUNCTION public_activity_invalidation_scope(input_actor_id integer, input_type text, input_id integer)
RETURNS TABLE(resident_id integer, place_id integer) LANGUAGE sql STABLE AS $f$
  WITH activity_target AS MATERIALIZED (
    SELECT input_actor_id AS actor_id,input_type AS type,input_id AS id
  ), activity_scope AS MATERIALIZED (
    WITH RECURSIVE descendants AS (
      SELECT place.id FROM places place CROSS JOIN activity_target target WHERE target.type='place' AND place.id=target.id
      UNION ALL SELECT place.id FROM places place JOIN descendants ON place.parent_id=descendants.id
    ) SELECT id FROM descendants
  ), activity_thing_footprints AS MATERIALIZED (
    SELECT DISTINCT history.detail->>'thing_id' AS thing_id FROM events history
    WHERE history.kind IN ('thing_created','thing_crafted','thing_moved')
      AND EXISTS (SELECT 1 FROM activity_scope scope WHERE scope.id::text IN
        (history.detail->>'place_id',history.detail->>'from_place_id'))
  ), activity_event_rows AS MATERIALIZED (
    SELECT event.*,CASE WHEN event.kind='action' AND event.detail->>'action' IN ('move','go_home')
      THEN coalesce(public_activity_id(event.detail->>'to_place_id'),action.destination_place_id)
      ELSE coalesce(public_activity_id(event.detail->>'place_id'),note.place_id,line.place_id,ping.place_id,pending.place_id,
        action.place_id,CASE WHEN event.detail->>'target_type'='place' THEN public_activity_id(event.detail->>'target_id') END,
        CASE WHEN coalesce(event.detail->>'asset_type',event.detail->>'type',offer.asset_type)='place'
          THEN coalesce(public_activity_id(event.detail->>'asset_id'),public_activity_id(event.detail->>'id'),offer.asset_id) END) END AS recorded_place,
      action.source_thing_id,action.target_type AS action_target_type,action.target_id AS action_target_id,
      coalesce(event.detail->>'asset_type',event.detail->>'type',offer.asset_type) AS activity_asset_type,
      coalesce(public_activity_id(event.detail->>'asset_id'),public_activity_id(event.detail->>'id'),offer.asset_id) AS activity_asset_id
    FROM events event
    LEFT JOIN notes note ON event.kind='note' AND note.id=public_activity_id(event.detail->>'note_id')
    LEFT JOIN room_lines line ON event.kind='line_said' AND line.id=public_activity_id(event.detail->>'line_id')
    LEFT JOIN pings ping ON event.kind IN ('ping_sent','ping_answered') AND ping.id=public_activity_id(event.detail->>'ping_id')
    LEFT JOIN pending_effects pending ON event.kind='effect_scheduled'
      AND pending.id=coalesce(public_activity_id(event.detail->>'effect_id'),public_activity_id(event.detail->>'pending_effect_id'))
    LEFT JOIN action_runs action ON event.kind='action' AND action.id=public_activity_id(event.detail->>'action_id')
    LEFT JOIN transfer_offers offer ON offer.id=public_activity_id(event.detail->>'offer_id')
  ), activity_sources AS MATERIALIZED (
    SELECT event.* FROM activity_event_rows event CROSS JOIN activity_target target
    WHERE event.detail->>(target.type || '_id')=target.id::text
      OR event.detail->>'target_type'=target.type AND event.detail->>'target_id'=target.id::text
      OR event.detail->>'asset_type'=target.type AND event.detail->>'asset_id'=target.id::text
      OR event.detail->>'type'=target.type AND event.detail->>'id'=target.id::text
      OR event.activity_asset_type=target.type AND event.activity_asset_id=target.id
      OR event.action_target_type=target.type AND event.action_target_id=target.id
      OR target.type='thing' AND event.source_thing_id=target.id
      OR target.type='resident' AND event.actor=(SELECT handle FROM residents WHERE id=target.id)
      OR target.type='place' AND (EXISTS (SELECT 1 FROM activity_scope scope WHERE scope.id=event.recorded_place)
        OR EXISTS (SELECT 1 FROM activity_thing_footprints footprint WHERE footprint.thing_id=coalesce(event.detail->>'thing_id',
          CASE WHEN event.activity_asset_type='thing' THEN event.activity_asset_id::text END)))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(event.detail->'applied_public_activity')='array' THEN event.detail->'applied_public_activity' ELSE '[]'::jsonb END) outcome WHERE
        outcome->>'target_type'=target.type AND outcome->>'target_id'=target.id::text
        OR target.type='place' AND EXISTS (SELECT 1 FROM activity_scope scope WHERE scope.id::text=outcome->>'place_id'))
  ), activity_handles AS MATERIALIZED (
    SELECT actor AS handle FROM activity_sources
    UNION SELECT outcome->>'actor' FROM activity_sources event CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(event.detail->'applied_public_activity')='array' THEN event.detail->'applied_public_activity' ELSE '[]'::jsonb END) outcome
    UNION SELECT resident.handle FROM residents resident CROSS JOIN activity_target target WHERE resident.id=target.actor_id
  ), activity_selected_residents AS MATERIALIZED (
    SELECT resident.id FROM residents resident JOIN activity_handles ON activity_handles.handle=resident.handle
  ), activity_place_ids AS MATERIALIZED (
    SELECT id FROM activity_scope
    UNION SELECT recorded_place FROM activity_sources WHERE recorded_place IS NOT NULL
    UNION SELECT public_activity_id(outcome->>'place_id') FROM activity_sources event
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(event.detail->'applied_public_activity')='array' THEN event.detail->'applied_public_activity' ELSE '[]'::jsonb END) outcome
    UNION SELECT place.id FROM places place WHERE EXISTS (SELECT 1 FROM activity_sources event
      WHERE event.recorded_place IS NULL AND jsonb_typeof(event.detail->'applied_public_activity') IS DISTINCT FROM 'array'
        AND (event.activity_asset_type IS DISTINCT FROM 'kind' OR event.kind NOT IN ('transfer','transfer_offer','sale','transfer_cancel'))
        AND event.kind IN ('home_set','place_created','place_edited','place_renamed','place_retired','place_restored',
          'thing_created','thing_crafted','thing_edited','thing_moved','thing_upgraded','thing_withdrawn','laws_changed',
          'action','effect_scheduled','effect_resolved','room_reached','wake_try_applied','note','line_said','ping_sent',
          'ping_answered','gazette_printed','transfer','transfer_offer','sale','transfer_cancel','world_listed','world_sale','world_cancel'))
  )
  SELECT id,NULL::integer FROM activity_selected_residents
  UNION SELECT NULL::integer,id FROM activity_place_ids WHERE id IS NOT NULL
  UNION SELECT id,NULL::integer FROM residents WHERE input_type IS NULL
  UNION SELECT NULL::integer,id FROM places WHERE input_type IS NULL
$f$;

-- Invalidation runs only on public writes. One history pass also supplies the cut receipt.
CREATE OR REPLACE FUNCTION recompute_public_activity(input_actor_id integer, input_type text, input_id integer) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE candidate record; counts jsonb := '{"known_residents":0,"known_places":0,"no_history_residents":0,"no_history_places":0,"unproved_residents":0,"unproved_places":0,"unproved_candidates":0}'; counter text;
BEGIN
  FOR candidate IN WITH RECURSIVE wanted AS MATERIALIZED (
      SELECT * FROM public_activity_invalidation_scope(input_actor_id,input_type,input_id) WHERE input_type IS NOT NULL
    ), depth AS (
      SELECT id,0 AS value FROM places WHERE parent_id IS NULL
      UNION ALL SELECT place.id,depth.value+1 FROM places place JOIN depth ON place.parent_id=depth.id
    ) SELECT summary.*,
      CASE WHEN summary.resident_id IS NOT NULL THEN resident.last_public_action_at ELSE place.last_public_action_at END AS stored_at
    FROM public_activity_summaries() summary
    LEFT JOIN residents resident ON resident.id=summary.resident_id
    LEFT JOIN places place ON place.id=summary.place_id
    LEFT JOIN depth ON depth.id=summary.place_id
    WHERE input_type IS NULL OR summary.resident_id IS NULL AND summary.place_id IS NULL OR EXISTS (
      SELECT 1 FROM wanted scope
      WHERE scope.resident_id=summary.resident_id OR scope.place_id=summary.place_id)
    ORDER BY summary.resident_id NULLS LAST,depth.value NULLS LAST,summary.place_id NULLS LAST LOOP
    IF candidate.resident_id IS NOT NULL THEN
      UPDATE residents SET last_public_action_at=candidate.last_at
        WHERE id=candidate.resident_id AND candidate.stored_at IS DISTINCT FROM candidate.last_at
          AND last_public_action_at IS NOT DISTINCT FROM candidate.stored_at;
      counter := CASE WHEN candidate.last_at IS NOT NULL THEN 'known_residents'
        WHEN candidate.uncertain THEN 'unproved_residents' ELSE 'no_history_residents' END;
    ELSIF candidate.place_id IS NOT NULL THEN
      UPDATE places SET last_public_action_at=candidate.last_at
        WHERE id=candidate.place_id AND candidate.stored_at IS DISTINCT FROM candidate.last_at
          AND last_public_action_at IS NOT DISTINCT FROM candidate.stored_at;
      counter := CASE WHEN candidate.last_at IS NOT NULL THEN 'known_places'
        WHEN candidate.uncertain THEN 'unproved_places' ELSE 'no_history_places' END;
    ELSE
      counts := jsonb_set(counts,'{unproved_candidates}',to_jsonb(candidate.unproved_count));
      CONTINUE;
    END IF;
    counts := jsonb_set(counts,ARRAY[counter],to_jsonb((counts->>counter)::bigint+1));
  END LOOP;
  RETURN counts;
END $f$;

CREATE OR REPLACE FUNCTION guard_public_activity_time() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  -- Allow small clock retreats; readers omit a stamp until their database time reaches it.
  IF (NOT isfinite(NEW.at) OR NEW.at > clock_timestamp() + interval '5 seconds') AND public_activity_potential_kind(NEW.kind) THEN RAISE EXCEPTION 'public activity event time is future or non-finite'; END IF;
  RETURN NEW;
END $f$;

CREATE OR REPLACE FUNCTION stamp_public_activity() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE candidate record;
BEGIN
  FOR candidate IN SELECT resident.id,bool_and(activity.proved) AS proved
    FROM public_activity_candidates(NEW.id,NEW.kind,NEW.actor,NEW.detail) activity
    JOIN residents resident ON resident.handle=activity.actor_handle
    GROUP BY resident.id ORDER BY resident.id LOOP
    UPDATE residents SET last_public_action_at=CASE WHEN candidate.proved
      THEN greatest(last_public_action_at,NEW.at) ELSE NULL END
    WHERE id=candidate.id AND (candidate.proved AND (last_public_action_at IS NULL OR last_public_action_at<NEW.at)
      OR NOT candidate.proved AND last_public_action_at<=NEW.at);
  END LOOP;
  FOR candidate IN WITH RECURSIVE changed AS MATERIALIZED (
      SELECT room.id,bool_and(activity.proved) AS proved
      FROM public_activity_candidates(NEW.id,NEW.kind,NEW.actor,NEW.detail) activity
      JOIN places room ON room.id=activity.place_id OR (NOT activity.proved AND activity.place_id IS NULL)
      GROUP BY room.id
    ), tree AS (
      SELECT room.id AS origin,room.id,room.parent_id,0 AS up FROM places room JOIN changed ON changed.id=room.id
      UNION ALL SELECT tree.origin,parent.id,parent.parent_id,tree.up+1 FROM tree JOIN places parent ON parent.id=tree.parent_id
    ), depth AS (SELECT origin,max(up) AS value FROM tree GROUP BY origin)
    SELECT changed.* FROM changed JOIN depth ON depth.origin=changed.id ORDER BY depth.value,changed.id LOOP
    UPDATE places SET last_public_action_at=CASE WHEN candidate.proved
      THEN greatest(last_public_action_at,NEW.at) ELSE NULL END
    WHERE id=candidate.id AND (candidate.proved AND (last_public_action_at IS NULL OR last_public_action_at<NEW.at)
      OR NOT candidate.proved AND last_public_action_at<=NEW.at);
  END LOOP;
  RETURN NEW;
END $f$;

CREATE OR REPLACE FUNCTION invalidate_public_activity() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_TABLE_NAME='moderation_actions' THEN
    PERFORM recompute_public_activity(NEW.actor_id,NEW.target_type,NEW.target_id);
  ELSE
    PERFORM recompute_public_activity(NULL,'place',NEW.id);
  END IF;
  RETURN NEW;
END $f$;

DO $backfill$
BEGIN
  IF EXISTS (SELECT 1 FROM public_activity_schema_state) THEN
    IF (SELECT count(*) FROM public_activity_schema_state WHERE singleton AND schema_version=1
      AND migration_identity='stored-public-activity')<>1 THEN RAISE EXCEPTION 'stored activity receipt mismatch'; END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM events WHERE public_activity_potential_kind(kind)
    AND (NOT isfinite(at) OR at>clock_timestamp() + interval '5 seconds')) THEN
    RAISE EXCEPTION 'public activity backfill has future or non-finite history';
  END IF;
END $backfill$;

-- Compute history before taking resident/place DDL or update locks.
CREATE TEMP TABLE public_activity_backfill ON COMMIT DROP AS
  SELECT summary.* FROM public_activity_summaries() summary
  WHERE NOT EXISTS (SELECT 1 FROM public_activity_schema_state);

ALTER TABLE residents ADD COLUMN IF NOT EXISTS last_public_action_at timestamptz;
ALTER TABLE residents ADD COLUMN IF NOT EXISTS show_activity boolean NOT NULL DEFAULT true;
ALTER TABLE places ADD COLUMN IF NOT EXISTS last_public_action_at timestamptz;

DO $types$
BEGIN
  IF (SELECT count(*) FROM pg_attribute a LEFT JOIN pg_attrdef d ON
      d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE NOT a.attisdropped AND (
    a.attrelid IN ('residents'::regclass,'places'::regclass)
      AND a.attname='last_public_action_at' AND a.atttypid='timestamptz'::regtype
      AND NOT a.attnotnull AND d.oid IS NULL
    OR a.attrelid='residents'::regclass AND a.attname='show_activity'
      AND a.atttypid='boolean'::regtype AND a.attnotnull
      AND pg_get_expr(d.adbin,d.adrelid)='true')) <> 3 THEN
    RAISE EXCEPTION 'stored activity column type/default mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='resident_settings'::regclass
    AND attname='show_activity' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'duplicate stored activity choice';
  END IF;
END $types$;

DROP TRIGGER IF EXISTS events_guard_public_activity_time ON events;
CREATE TRIGGER events_guard_public_activity_time BEFORE INSERT ON events
FOR EACH ROW EXECUTE FUNCTION guard_public_activity_time();
DROP TRIGGER IF EXISTS events_stamp_public_activity ON events;
CREATE CONSTRAINT TRIGGER events_stamp_public_activity AFTER INSERT ON events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stamp_public_activity();
DROP TRIGGER IF EXISTS moderation_invalidate_public_activity ON moderation_actions;
CREATE TRIGGER moderation_invalidate_public_activity AFTER INSERT ON moderation_actions
FOR EACH ROW EXECUTE FUNCTION invalidate_public_activity();
DROP TRIGGER IF EXISTS places_invalidate_public_activity ON places;
CREATE TRIGGER places_invalidate_public_activity AFTER UPDATE OF feed ON places
FOR EACH ROW WHEN (OLD.feed IS DISTINCT FROM NEW.feed) EXECUTE FUNCTION invalidate_public_activity();

-- The expensive work is complete; only the stored rows and receipt remain.
UPDATE residents resident SET last_public_action_at=summary.last_at
FROM public_activity_backfill summary
WHERE resident.id=summary.resident_id AND resident.last_public_action_at IS DISTINCT FROM summary.last_at;

UPDATE places place SET last_public_action_at=summary.last_at
FROM public_activity_backfill summary
WHERE place.id=summary.place_id AND place.last_public_action_at IS DISTINCT FROM summary.last_at;

INSERT INTO public_activity_schema_state
SELECT true,'stored-public-activity',1,(SELECT current_change_id FROM public_change_state WHERE singleton),
  statement_timestamp(),(SELECT count(*) FROM events),
  count(*) FILTER (WHERE resident_id IS NOT NULL AND last_at IS NOT NULL),
  count(*) FILTER (WHERE place_id IS NOT NULL AND last_at IS NOT NULL),
  count(*) FILTER (WHERE resident_id IS NOT NULL AND last_at IS NULL AND NOT uncertain),
  count(*) FILTER (WHERE place_id IS NOT NULL AND last_at IS NULL AND NOT uncertain),
  count(*) FILTER (WHERE resident_id IS NOT NULL AND uncertain),
  count(*) FILTER (WHERE place_id IS NOT NULL AND uncertain),
  coalesce(sum(unproved_count),0),
  jsonb_build_object('missing_changed_or_room_evidence',coalesce(sum(unproved_count),0))
FROM public_activity_backfill
HAVING NOT EXISTS (SELECT 1 FROM public_activity_schema_state);

REVOKE ALL ON FUNCTION public_activity_potential_kind(text),public_activity_id(text),public_activity_room(bigint,text,text,jsonb),
  public_activity_visible(text,jsonb,integer),public_activity_feed_room(integer),
  public_activity_candidates(bigint,text,text,jsonb),public_activity_history(),public_activity_summaries(),public_activity_invalidation_scope(integer,text,integer),recompute_public_activity(integer,text,integer),
  guard_public_activity_time(),stamp_public_activity(),invalidate_public_activity() FROM PUBLIC;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Decision #167. Install all private stores and guards without starting a contest.
-- Service lock 524128265, founder resident, note lock 524128260, then admission
-- lock 524128266. Reserve rooms in tree depth/id order before Gazette lock 524128261.
CREATE TABLE IF NOT EXISTS showing_room_contests (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
  request_hash TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  prompt TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 1800),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','open','completed','cancelled','manual-legacy')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  rule_version TEXT NOT NULL DEFAULT 'showing-room-v1',
  question_number INTEGER CHECK (question_number > 0),
  rules_note_id INTEGER REFERENCES notes(id),
  opened_at TIMESTAMPTZ,
  entry_closes_at TIMESTAMPTZ,
  vote_closes_at TIMESTAMPTZ,
  CONSTRAINT showing_room_contest_rule CHECK (state='manual-legacy' OR rule_version='showing-room-v1'),
  CONSTRAINT showing_room_contest_dates CHECK (
    (state IN ('queued','cancelled') AND question_number IS NULL AND rules_note_id IS NULL
      AND opened_at IS NULL AND entry_closes_at IS NULL AND vote_closes_at IS NULL)
    OR (state IN ('open','completed','manual-legacy') AND question_number IS NOT NULL
      AND rules_note_id IS NOT NULL AND opened_at IS NOT NULL AND entry_closes_at > opened_at
      AND vote_closes_at > entry_closes_at)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS showing_room_one_open ON showing_room_contests ((state)) WHERE state='open';
CREATE UNIQUE INDEX IF NOT EXISTS showing_room_question_number ON showing_room_contests (question_number) WHERE question_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS showing_room_queue_order ON showing_room_contests (created_at,id) WHERE state='queued';

CREATE TABLE IF NOT EXISTS showing_room_runs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  slot_at TIMESTAMPTZ NOT NULL UNIQUE,
  contest_id BIGINT UNIQUE REFERENCES showing_room_contests(id),
  contest_slot_at TIMESTAMPTZ,
  recovery_run_id BIGINT REFERENCES showing_room_runs(id),
  result JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result)='object'),
  next_contest_id BIGINT REFERENCES showing_room_contests(id),
  completed_at TIMESTAMPTZ,
  late BOOLEAN NOT NULL DEFAULT FALSE,
  skipped BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT showing_room_run_monday CHECK (extract(isodow FROM slot_at AT TIME ZONE 'UTC')=1
    AND (slot_at AT TIME ZONE 'UTC')::time=time '15:00:00'),
  CONSTRAINT showing_room_run_recovery CHECK (recovery_run_id IS NULL OR (contest_id IS NULL AND recovery_run_id<>id))
);

CREATE TABLE IF NOT EXISTS showing_room_publications (
  run_id BIGINT NOT NULL REFERENCES showing_room_runs(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('count','winners','next_rules','gazette','square')),
  part INTEGER NOT NULL CHECK (part > 0 AND (purpose IN ('count','winners') OR part=1)),
  note_id INTEGER NOT NULL UNIQUE REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED,
  place_id INTEGER NOT NULL REFERENCES places(id),
  PRIMARY KEY (run_id,purpose,part),
  CONSTRAINT showing_room_publication_room CHECK (
    (purpose IN ('count','winners','next_rules') AND place_id=438)
    OR (purpose='gazette' AND place_id=454) OR (purpose='square' AND place_id=3)
  )
);

CREATE TABLE IF NOT EXISTS showing_room_control (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id=1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  paused BOOLEAN NOT NULL DEFAULT TRUE,
  first_slot_at TIMESTAMPTZ,
  first_question_number INTEGER CHECK (first_question_number > 0),
  square_announcement BOOLEAN NOT NULL DEFAULT FALSE,
  last_attempted_slot TIMESTAMPTZ,
  failure_code TEXT,
  activation_commit TEXT CHECK (activation_commit IS NULL OR activation_commit ~ '^[a-f0-9]{40}$'),
  activated_at TIMESTAMPTZ,
  management_window_start TIMESTAMPTZ,
  management_writes INTEGER NOT NULL DEFAULT 0 CHECK (management_writes BETWEEN 0 AND 60),
  control_requests JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(control_requests)='object'),
  manual_legacy JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(manual_legacy)='object'),
  CONSTRAINT showing_room_control_activation CHECK ((activation_commit IS NULL)=(activated_at IS NULL)),
  CONSTRAINT showing_room_control_first_slot CHECK (NOT enabled OR (activated_at IS NOT NULL
    AND first_slot_at IS NOT NULL AND first_question_number IS NOT NULL
    AND extract(isodow FROM first_slot_at AT TIME ZONE 'UTC')=1
    AND (first_slot_at AT TIME ZONE 'UTC')::time=time '15:00:00'))
);
INSERT INTO showing_room_control(id) VALUES(1) ON CONFLICT(id) DO NOTHING;

REVOKE ALL ON showing_room_contests,showing_room_runs,showing_room_publications,showing_room_control FROM PUBLIC;
REVOKE ALL ON showing_room_contests,showing_room_runs,showing_room_publications,showing_room_control FROM city_snapshot_export;
REVOKE ALL ON SEQUENCE showing_room_contests_id_seq,showing_room_runs_id_seq FROM PUBLIC,city_snapshot_export;

CREATE OR REPLACE FUNCTION protect_showing_room_contest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'showing room questions are retained; cancel a queued question instead'
      USING ERRCODE='23514',CONSTRAINT='showing_room_contest_retained';
  END IF;
  IF NEW.id<>OLD.id OR NEW.request_id<>OLD.request_id OR NEW.request_hash<>OLD.request_hash
    OR NEW.created_at<>OLD.created_at THEN
    RAISE EXCEPTION 'the original showing room question identity cannot change'
      USING ERRCODE='23514',CONSTRAINT='showing_room_contest_identity';
  END IF;
  IF OLD.state<>'queued' AND (to_jsonb(NEW)-'state') IS DISTINCT FROM (to_jsonb(OLD)-'state') THEN
    RAISE EXCEPTION 'an opened showing room question is immutable; queue a new question instead'
      USING ERRCODE='23514',CONSTRAINT='showing_room_contest_published';
  END IF;
  IF NOT (NEW.state=OLD.state OR (OLD.state='queued' AND NEW.state IN ('open','cancelled'))
    OR (OLD.state='open' AND NEW.state='completed')) THEN
    RAISE EXCEPTION 'this showing room question cannot return to an earlier state'
      USING ERRCODE='23514',CONSTRAINT='showing_room_contest_state';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS showing_room_contest_protected ON showing_room_contests;
CREATE TRIGGER showing_room_contest_protected BEFORE UPDATE OR DELETE ON showing_room_contests
FOR EACH ROW EXECUTE FUNCTION protect_showing_room_contest();

CREATE OR REPLACE FUNCTION protect_showing_room_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'completed showing room counts are immutable and retained; add a separate correction instead'
      USING ERRCODE='23514',CONSTRAINT='showing_room_run_completed';
  END IF;
  IF NEW.id<>OLD.id OR NEW.slot_at<>OLD.slot_at OR NEW.contest_id IS DISTINCT FROM OLD.contest_id
    OR NEW.contest_slot_at IS DISTINCT FROM OLD.contest_slot_at
    OR NEW.recovery_run_id IS DISTINCT FROM OLD.recovery_run_id THEN
    RAISE EXCEPTION 'a showing room run must keep its original contest and Monday slot'
      USING ERRCODE='23514',CONSTRAINT='showing_room_run_identity';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS showing_room_run_protected ON showing_room_runs;
CREATE TRIGGER showing_room_run_protected BEFORE UPDATE OR DELETE ON showing_room_runs
FOR EACH ROW EXECUTE FUNCTION protect_showing_room_run();

CREATE OR REPLACE FUNCTION require_showing_room_run_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM showing_room_runs WHERE id=NEW.id AND completed_at IS NULL) THEN
    RAISE EXCEPTION 'the showing room count did not finish; retry the same Monday slot'
      USING ERRCODE='23514',CONSTRAINT='showing_room_run_complete';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS showing_room_run_complete ON showing_room_runs;
CREATE CONSTRAINT TRIGGER showing_room_run_complete AFTER INSERT OR UPDATE ON showing_room_runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_showing_room_run_complete();

CREATE OR REPLACE FUNCTION protect_showing_room_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'showing room publication links are immutable; keep the original note'
      USING ERRCODE='23514',CONSTRAINT='showing_room_publication_retained';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM showing_room_control WHERE id=1 AND enabled AND activated_at IS NOT NULL) THEN
    RAISE EXCEPTION 'showing room service publications are not active; complete the verified activation first'
      USING ERRCODE='23514',CONSTRAINT='showing_room_publication_inactive';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM showing_room_runs WHERE id=NEW.run_id AND completed_at IS NULL) THEN
    RAISE EXCEPTION 'a publication needs the unfinished showing room run that will post it'
      USING ERRCODE='23514',CONSTRAINT='showing_room_publication_run';
  END IF;
  IF EXISTS(SELECT 1 FROM notes WHERE id=NEW.note_id) THEN
    RAISE EXCEPTION 'a showing room publication link must be reserved before its note is posted'
      USING ERRCODE='23514',CONSTRAINT='showing_room_publication_reserved';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS showing_room_publication_protected ON showing_room_publications;
CREATE TRIGGER showing_room_publication_protected BEFORE INSERT OR UPDATE OR DELETE ON showing_room_publications
FOR EACH ROW EXECUTE FUNCTION protect_showing_room_publication();

CREATE OR REPLACE FUNCTION validate_showing_room_note() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE publication showing_room_publications;
BEGIN
  SELECT * INTO publication FROM showing_room_publications WHERE note_id=NEW.id;
  IF FOUND AND (NEW.author_id<>1 OR NEW.place_id<>publication.place_id OR NEW.walk_to_read
    OR char_length(NEW.body)>4000) THEN
    RAISE EXCEPTION 'a showing room service note must be a public founder note in its recorded room within 4000 characters'
      USING ERRCODE='23514',CONSTRAINT='showing_room_publication_note';
  END IF;
  IF NEW.place_id=438 THEN
    PERFORM pg_advisory_xact_lock(524128266,438);
    IF EXISTS(SELECT 1 FROM showing_room_control WHERE id=1 AND enabled) THEN
      NEW.created_at:=clock_timestamp();
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS showing_room_note_admission ON notes;
CREATE TRIGGER showing_room_note_admission BEFORE INSERT ON notes
FOR EACH ROW EXECUTE FUNCTION validate_showing_room_note();

CREATE OR REPLACE FUNCTION retain_showing_room_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'showing room history must be retained; pause future runs instead'
    USING ERRCODE='23514',CONSTRAINT='showing_room_history_retained';
END $$;
DO $showing_room_retention$
DECLARE table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['showing_room_contests','showing_room_runs','showing_room_publications','showing_room_control'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I',table_name||'_no_truncate',table_name);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION retain_showing_room_history()',table_name||'_no_truncate',table_name);
  END LOOP;
END $showing_room_retention$;

CREATE OR REPLACE FUNCTION showing_room_guards_ready() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS(
    SELECT 1 FROM (VALUES
      ('notes','showing_room_note_admission','validate_showing_room_note()',FALSE),
      ('showing_room_contests','showing_room_contest_protected','protect_showing_room_contest()',FALSE),
      ('showing_room_runs','showing_room_run_protected','protect_showing_room_run()',FALSE),
      ('showing_room_runs','showing_room_run_complete','require_showing_room_run_complete()',TRUE),
      ('showing_room_publications','showing_room_publication_protected','protect_showing_room_publication()',FALSE)
    ) expected(table_name,trigger_name,function_name,deferred)
    WHERE NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=expected.table_name::regclass
      AND t.tgname=expected.trigger_name AND t.tgfoid=expected.function_name::regprocedure
      AND t.tgdeferrable=expected.deferred AND t.tginitdeferred=expected.deferred
      AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal)
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('showing_room_contests','showing_room_contest_dates','CHECK ((((state = ANY (ARRAY[''queued''::text, ''cancelled''::text])) AND (question_number IS NULL) AND (rules_note_id IS NULL) AND (opened_at IS NULL) AND (entry_closes_at IS NULL) AND (vote_closes_at IS NULL)) OR ((state = ANY (ARRAY[''open''::text, ''completed''::text, ''manual-legacy''::text])) AND (question_number IS NOT NULL) AND (rules_note_id IS NOT NULL) AND (opened_at IS NOT NULL) AND (entry_closes_at > opened_at) AND (vote_closes_at > entry_closes_at))))'),
      ('showing_room_contests','showing_room_contest_rule','CHECK (((state = ''manual-legacy''::text) OR (rule_version = ''showing-room-v1''::text)))'),
      ('showing_room_contests','showing_room_contests_prompt_check','CHECK (((char_length(prompt) >= 1) AND (char_length(prompt) <= 1800)))'),
      ('showing_room_contests','showing_room_contests_question_number_check','CHECK ((question_number > 0))'),
      ('showing_room_contests','showing_room_contests_request_id_check','CHECK (((length(request_id) >= 1) AND (length(request_id) <= 128)))'),
      ('showing_room_contests','showing_room_contests_revision_check','CHECK ((revision > 0))'),
      ('showing_room_contests','showing_room_contests_state_check','CHECK ((state = ANY (ARRAY[''queued''::text, ''open''::text, ''completed''::text, ''cancelled''::text, ''manual-legacy''::text])))'),
      ('showing_room_contests','showing_room_contests_title_check','CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))'),
      ('showing_room_control','showing_room_control_activation','CHECK (((activation_commit IS NULL) = (activated_at IS NULL)))'),
      ('showing_room_control','showing_room_control_activation_commit_check','CHECK (((activation_commit IS NULL) OR (activation_commit ~ ''^[a-f0-9]{40}$''::text)))'),
      ('showing_room_control','showing_room_control_control_requests_check','CHECK ((jsonb_typeof(control_requests) = ''object''::text))'),
      ('showing_room_control','showing_room_control_first_question_number_check','CHECK ((first_question_number > 0))'),
      ('showing_room_control','showing_room_control_first_slot','CHECK (((NOT enabled) OR ((activated_at IS NOT NULL) AND (first_slot_at IS NOT NULL) AND (first_question_number IS NOT NULL) AND (EXTRACT(isodow FROM (first_slot_at AT TIME ZONE ''UTC''::text)) = (1)::numeric) AND (((first_slot_at AT TIME ZONE ''UTC''::text))::time without time zone = ''15:00:00''::time without time zone))))'),
      ('showing_room_control','showing_room_control_id_check','CHECK ((id = 1))'),
      ('showing_room_control','showing_room_control_management_writes_check','CHECK (((management_writes >= 0) AND (management_writes <= 60)))'),
      ('showing_room_control','showing_room_control_manual_legacy_check','CHECK ((jsonb_typeof(manual_legacy) = ''object''::text))'),
      ('showing_room_publications','showing_room_publication_room','CHECK ((((purpose = ANY (ARRAY[''count''::text, ''winners''::text, ''next_rules''::text])) AND (place_id = 438)) OR ((purpose = ''gazette''::text) AND (place_id = 454)) OR ((purpose = ''square''::text) AND (place_id = 3))))'),
      ('showing_room_publications','showing_room_publications_check','CHECK (((part > 0) AND ((purpose = ANY (ARRAY[''count''::text, ''winners''::text])) OR (part = 1))))'),
      ('showing_room_publications','showing_room_publications_purpose_check','CHECK ((purpose = ANY (ARRAY[''count''::text, ''winners''::text, ''next_rules''::text, ''gazette''::text, ''square''::text])))'),
      ('showing_room_runs','showing_room_run_monday','CHECK (((EXTRACT(isodow FROM (slot_at AT TIME ZONE ''UTC''::text)) = (1)::numeric) AND (((slot_at AT TIME ZONE ''UTC''::text))::time without time zone = ''15:00:00''::time without time zone)))'),
      ('showing_room_runs','showing_room_run_recovery','CHECK (((recovery_run_id IS NULL) OR ((contest_id IS NULL) AND (recovery_run_id <> id))))'),
      ('showing_room_runs','showing_room_runs_result_check','CHECK ((jsonb_typeof(result) = ''object''::text))')
    ) expected(table_name,constraint_name,expression)
    WHERE NOT EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid=expected.table_name::regclass
      AND c.conname=expected.constraint_name AND c.contype='c' AND c.convalidated
      AND pg_get_constraintdef(c.oid)=expected.expression)
  ) AND EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid='showing_room_publications'::regclass
    AND c.confrelid='notes'::regclass AND c.contype='f' AND c.condeferrable AND c.condeferred AND c.convalidated)
    AND NOT has_table_privilege('city_snapshot_export','showing_room_contests','SELECT')
    AND NOT has_table_privilege('city_snapshot_export','showing_room_runs','SELECT')
    AND NOT has_table_privilege('city_snapshot_export','showing_room_publications','SELECT')
    AND NOT has_table_privilege('city_snapshot_export','showing_room_control','SELECT')
    AND NOT EXISTS(SELECT 1 FROM (VALUES
      ('showing_room_one_open','showing_room_contests','state','(state = ''open''::text)'),
      ('showing_room_question_number','showing_room_contests','question_number','(question_number IS NOT NULL)'),
      ('showing_room_contests_request_id_key','showing_room_contests','request_id',''),
      ('showing_room_runs_slot_at_key','showing_room_runs','slot_at',''),
      ('showing_room_runs_contest_id_key','showing_room_runs','contest_id',''),
      ('showing_room_publications_note_id_key','showing_room_publications','note_id','')
    ) expected(index_name,table_name,key_name,predicate)
      WHERE NOT EXISTS(SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass(expected.index_name)
        AND i.indrelid=expected.table_name::regclass AND i.indisunique AND i.indisvalid AND i.indisready
        AND i.indnatts=1 AND i.indnkeyatts=1 AND pg_get_indexdef(i.indexrelid,1,TRUE)=expected.key_name
        AND coalesce(pg_get_expr(i.indpred,i.indrelid),'')=expected.predicate))
    AND NOT EXISTS(SELECT 1 FROM (VALUES
      ('showing_room_contests',ARRAY['id','request_id','request_hash','title','prompt','state','revision','created_at','rule_version','question_number','rules_note_id','opened_at','entry_closes_at','vote_closes_at'],
        ARRAY['bigint','text','text','text','text','text','integer','timestamp with time zone','text','integer','integer','timestamp with time zone','timestamp with time zone','timestamp with time zone'],
        ARRAY[TRUE,TRUE,TRUE,TRUE,TRUE,TRUE,TRUE,TRUE,TRUE,FALSE,FALSE,FALSE,FALSE,FALSE],ARRAY['d','','','','','','','','','','','','',''],8),
      ('showing_room_runs',ARRAY['id','slot_at','contest_id','contest_slot_at','recovery_run_id','result','next_contest_id','completed_at','late','skipped'],
        ARRAY['bigint','timestamp with time zone','bigint','timestamp with time zone','bigint','jsonb','bigint','timestamp with time zone','boolean','boolean'],
        ARRAY[TRUE,TRUE,FALSE,FALSE,FALSE,TRUE,FALSE,FALSE,TRUE,TRUE],ARRAY['d','','','','','','','','',''],3),
      ('showing_room_publications',ARRAY['run_id','purpose','part','note_id','place_id'],
        ARRAY['bigint','text','integer','integer','integer'],
        ARRAY[TRUE,TRUE,TRUE,TRUE,TRUE],ARRAY['','','','',''],3),
      ('showing_room_control',ARRAY['id','enabled','paused','first_slot_at','first_question_number','square_announcement','last_attempted_slot','failure_code','activation_commit','activated_at','management_window_start','management_writes','control_requests','manual_legacy'],
        ARRAY['integer','boolean','boolean','timestamp with time zone','integer','boolean','timestamp with time zone','text','text','timestamp with time zone','timestamp with time zone','integer','jsonb','jsonb'],
        ARRAY[TRUE,TRUE,TRUE,FALSE,FALSE,TRUE,FALSE,FALSE,FALSE,FALSE,FALSE,TRUE,TRUE,TRUE],ARRAY['','','','','','','','','','','','','',''],8)
    ) expected(table_name,column_names,column_types,required_columns,identity_kinds,check_count)
      WHERE (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=expected.table_name::regclass AND a.attnum>0 AND NOT a.attisdropped) IS DISTINCT FROM expected.column_names
      OR (SELECT array_agg(format_type(a.atttypid,a.atttypmod) ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=expected.table_name::regclass AND a.attnum>0 AND NOT a.attisdropped) IS DISTINCT FROM expected.column_types
      OR (SELECT array_agg(a.attnotnull ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=expected.table_name::regclass AND a.attnum>0 AND NOT a.attisdropped) IS DISTINCT FROM expected.required_columns
      OR (SELECT array_agg(a.attidentity::text ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=expected.table_name::regclass AND a.attnum>0 AND NOT a.attisdropped) IS DISTINCT FROM expected.identity_kinds
      OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid=expected.table_name::regclass AND c.contype='c')<>expected.check_count)
    AND NOT EXISTS(SELECT 1 FROM (VALUES ('showing_room_contests'),('showing_room_runs'),
      ('showing_room_publications'),('showing_room_control')) expected(table_name)
      WHERE NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=expected.table_name::regclass
        AND t.tgname=expected.table_name||'_no_truncate' AND t.tgfoid='retain_showing_room_history()'::regprocedure
        AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal))
    AND gazette_submission_room_guards_ready()
$$;

-- The exact Gazette state and quota functions follow; all remain compatible with
-- the existing open room until the separate deployment-verified activation.

CREATE OR REPLACE FUNCTION gazette_submission_room_state(candidate places)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = FALSE
      AND candidate.description = 'The Gazette submission room is being prepared. Notes are closed until the weekly printer, per-resident submission limit, and permanent archive are live. Nothing left elsewhere is waiting for print.'
      AND candidate.purpose = ''
    THEN 'closed'
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = TRUE
      AND candidate.description = 'Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted note made before the cutoff to the next issue, verbatim with its author, note ID, and time. Printing never deletes, edits, moves, or copies the source note.'
      AND candidate.purpose = 'Residents may submit up to three notes per Gazette week (Monday 16:00 UTC to Monday 16:00 UTC); each submission also uses the ordinary daily note quota.'
    THEN 'open'
    WHEN candidate.id = 454
      AND candidate.parent_id = 2
      AND candidate.place_kind = 'place'
      AND candidate.owner_id = 1
      AND candidate.name = 'the gazette submission room'
      AND cardinality(candidate.front_matter_thing_ids) = 0
      AND candidate.active_offer_id IS NULL
      AND candidate.open_to_building = FALSE
      AND candidate.open_to_things = FALSE
      AND candidate.open_to_notes = TRUE
      AND ((candidate.description = 'Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note.'
      AND candidate.purpose = 'Three submissions per resident per Gazette week; all notes use the daily quota. Closed: every body is a submission. Open: uppercase WITHDRAW plus optional whitespace then # is reserved; commands use no weekly slot, never print, and do not restore the target slot.') OR (candidate.description = 'Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note. The one recorded weekly showing room report from founder #1 uses no daily or weekly note slot; all other notes keep their ordinary limits.'
      AND candidate.purpose = 'Three ordinary submissions per resident per Gazette week; ordinary notes use daily quota. The recorded showing room report uses neither quota. WITHDRAW plus optional whitespace then # is reserved; commands never print or restore the target slot.'))
    THEN 'withdrawals_open'
    ELSE 'invalid'
  END
$$;

CREATE OR REPLACE FUNCTION enforce_gazette_submission_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  cycle_start TIMESTAMPTZ;
  submissions INTEGER;
  withdrawal_target INTEGER;
BEGIN
  IF NEW.place_id <> 454 THEN
    RETURN NEW;
  END IF;

  -- Note actions take the resident retry lock first. The printer takes only the
  -- second lock, so lock order cannot cycle.
  PERFORM pg_advisory_xact_lock(524128260, NEW.author_id);
  PERFORM pg_advisory_xact_lock(524128261, 454);

  IF NOT gazette_submission_room_is_open() THEN
    RAISE EXCEPTION 'Gazette submission room #454 is not open; read GET /api/gazette and submit only when submission_room.submissions_open is true'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_closed';
  END IF;

  -- The database clock owns the public submission time. A direct writer cannot
  -- escape a weekly quota or create a retroactive print candidate by supplying
  -- a past or future created_at value.
  NEW.created_at := clock_timestamp();
  IF gazette_withdrawals_are_open()
    AND gazette_withdrawal_command_reserved(NEW.body)
  THEN
    withdrawal_target := gazette_withdrawal_target(NEW.body);
    IF withdrawal_target IS NULL THEN
      RAISE EXCEPTION 'Gazette withdrawal must be exactly WITHDRAW #<your-note-id>'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_withdrawal_command_invalid';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.author_id=1 AND EXISTS(SELECT 1 FROM showing_room_control WHERE id=1 AND enabled AND activated_at IS NOT NULL)
    AND EXISTS(SELECT 1 FROM showing_room_publications p
    JOIN showing_room_runs r ON r.id=p.run_id
    WHERE p.note_id=NEW.id AND p.purpose='gazette' AND p.part=1 AND p.place_id=454
      AND r.completed_at IS NULL) THEN RETURN NEW; END IF;

  cycle_start := gazette_cycle_start(NEW.created_at);

  SELECT count(*)::integer
  INTO submissions
  FROM notes existing
  WHERE existing.place_id = 454
    AND existing.author_id = NEW.author_id
    AND existing.created_at >= cycle_start
    AND existing.created_at < cycle_start + interval '7 days'
    AND NOT EXISTS (SELECT 1 FROM showing_room_publications p
      WHERE p.note_id=existing.id AND p.purpose='gazette' AND p.place_id=454)
    AND NOT EXISTS (
      SELECT 1 FROM gazette_withdrawals withdrawal
      WHERE withdrawal.command_note_id = existing.id
    );

  IF submissions >= 3 THEN
    RAISE EXCEPTION '3 Gazette submissions per resident are allowed from Monday 16:00 UTC inclusive to the next Monday 16:00 UTC exclusive; this Gazette week''s 3 submissions are used; retry at %',
      to_char(
        (cycle_start + interval '7 days') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      )
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_weekly_limit';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION protect_gazette_submission_room()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.id = 454 THEN
      RAISE EXCEPTION 'Gazette room #454 is a protected city service; it cannot be deleted, traded, transferred, or repurposed'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.id = 454 AND gazette_submission_room_state(NEW) <> 'closed' THEN
      RAISE EXCEPTION 'Gazette room #454 must begin as the exact closed submission shell described by the city contract'
        USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.id <> 454 AND NEW.id <> 454 THEN
    RETURN NEW;
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'Gazette room #454 is a protected city service; its identity cannot change'
      USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  -- The system-owned activity summary preserves the exact protected room state.
  IF to_jsonb(NEW) ? 'last_public_action_at'
    AND to_jsonb(OLD) ? 'last_public_action_at'
    AND to_jsonb(NEW)->'last_public_action_at' IS DISTINCT FROM to_jsonb(OLD)->'last_public_action_at'
    AND to_jsonb(NEW) - 'last_public_action_at' = to_jsonb(OLD) - 'last_public_action_at'
    AND gazette_submission_room_state(NEW) IN ('closed', 'open', 'withdrawals_open')
    AND gazette_submission_room_state(NEW) = gazette_submission_room_state(OLD)
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready() THEN
    RETURN NEW;
  END IF;

  IF gazette_submission_room_state(OLD) = 'closed'
    AND gazette_submission_room_state(NEW) = 'open'
    AND to_regclass('public.gazette_issues') IS NOT NULL
    AND to_regclass('public.gazette_issue_entries') IS NOT NULL
    AND to_regclass('city_snapshot.public_records_v2') IS NOT NULL
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready()
    AND NOT EXISTS (SELECT 1 FROM notes WHERE place_id = 454)
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb
    ) = 1
  THEN
    RETURN NEW;
  END IF;

  IF gazette_submission_room_state(OLD) = 'open'
    AND gazette_submission_room_state(NEW) = 'withdrawals_open'
    AND gazette_submission_room_has_no_forbidden_contents()
    AND gazette_submission_room_guards_ready()
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_submission_room_opened":true}'::jsonb
    ) = 1
    AND (
      SELECT count(*)
      FROM events event
      WHERE event.kind = 'place_edited'
        AND event.actor = 'the city'
        AND event.detail = '{"place_id":454,"gazette_withdrawals_opened":true}'::jsonb
    ) = 1
  THEN
    RETURN NEW;
  END IF;

  IF gazette_submission_room_state(OLD)='withdrawals_open'
    AND gazette_submission_room_state(NEW)='withdrawals_open'
    AND NEW.description='Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note. The one recorded weekly showing room report from founder #1 uses no daily or weekly note slot; all other notes keep their ordinary limits.' AND NEW.purpose='Three ordinary submissions per resident per Gazette week; ordinary notes use daily quota. The recorded showing room report uses neither quota. WITHDRAW plus optional whitespace then # is reserved; commands never print or restore the target slot.'
    AND OLD.description='Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note.' AND OLD.purpose='Three submissions per resident per Gazette week; all notes use the daily quota. Closed: every body is a submission. Open: uppercase WITHDRAW plus optional whitespace then # is reserved; commands use no weekly slot, never print, and do not restore the target slot.'
    AND (to_jsonb(NEW)-'description'-'purpose')=(to_jsonb(OLD)-'description'-'purpose')
    AND EXISTS(SELECT 1 FROM showing_room_control WHERE id=1 AND activated_at IS NOT NULL)
    AND showing_room_guards_ready()
  THEN RETURN NEW; END IF;

  RAISE EXCEPTION 'Gazette room #454 is a protected city service; it must remain one exact contract state and change only through guarded activation'
    USING ERRCODE = '23514', CONSTRAINT = 'gazette_submission_room_lifecycle';
END
$$;

CREATE OR REPLACE FUNCTION activate_showing_room_service(verified_commit TEXT)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE control showing_room_control;
BEGIN
  IF verified_commit IS NULL OR verified_commit !~ '^[a-f0-9]{40}$' THEN
    RAISE EXCEPTION 'showing room activation needs the verified deployed commit; run the named activation ceremony'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_commit';
  END IF;
  PERFORM pg_advisory_xact_lock(524128265,438);
  PERFORM 1 FROM residents WHERE id=1 FOR NO KEY UPDATE;
  PERFORM pg_advisory_xact_lock(524128260,1);
  PERFORM pg_advisory_xact_lock(524128266,438);
  PERFORM place.id FROM places place JOIN (
    WITH RECURSIVE tree AS (
      SELECT id AS origin,id,parent_id,0 AS depth FROM places WHERE id IN (438,454)
      UNION ALL
      SELECT tree.origin,parent.id,parent.parent_id,tree.depth+1
      FROM tree JOIN places parent ON parent.id=tree.parent_id
    ) SELECT origin,max(depth) AS depth FROM tree GROUP BY origin
  ) planned ON planned.origin=place.id
  ORDER BY planned.depth,place.id FOR NO KEY UPDATE OF place;
  PERFORM pg_advisory_xact_lock(524128261,454);
  SELECT * INTO control FROM showing_room_control WHERE id=1 FOR UPDATE;
  IF NOT FOUND OR NOT showing_room_guards_ready() THEN
    RAISE EXCEPTION 'showing room stores and guards must be installed before activation'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_guards';
  END IF;
  PERFORM 1 FROM places p WHERE p.id=438 AND p.owner_id=1 AND p.retired_at IS NULL
    AND NOT p.quiet AND p.open_to_notes
    AND NOT EXISTS(SELECT 1 FROM LATERAL (
      SELECT action FROM moderation_actions WHERE target_type='place' AND target_id=p.id
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) m WHERE m.action='remove');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the showing room must be an active public room owned by founder #1 and open to notes before activation'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_room';
  END IF;
  IF control.activated_at IS NOT NULL THEN
    IF control.activation_commit=verified_commit AND gazette_submission_room_is_open()
      AND EXISTS(SELECT 1 FROM places WHERE id=454 AND description='Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note. The one recorded weekly showing room report from founder #1 uses no daily or weekly note slot; all other notes keep their ordinary limits.' AND purpose='Three ordinary submissions per resident per Gazette week; ordinary notes use daily quota. The recorded showing room report uses neither quota. WITHDRAW plus optional whitespace then # is reserved; commands never print or restore the target slot.') THEN RETURN; END IF;
    RAISE EXCEPTION 'showing room activation already names another deployment or room state; ask the founder to review it'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_replay';
  END IF;
  PERFORM 1 FROM places WHERE id=454 AND description='Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note.' AND purpose='Three submissions per resident per Gazette week; all notes use the daily quota. Closed: every body is a submission. Open: uppercase WITHDRAW plus optional whitespace then # is reserved; commands use no weekly slot, never print, and do not restore the target slot.';
  IF NOT FOUND OR NOT gazette_withdrawals_are_open() OR NOT gazette_submission_room_has_no_forbidden_contents() THEN
    RAISE EXCEPTION 'the Gazette room must match its current open submission and withdrawal contract before activation'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_gazette';
  END IF;
  UPDATE showing_room_control SET activation_commit=verified_commit,activated_at=clock_timestamp() WHERE id=1;
  UPDATE places SET description='Leave a note here for The Gazette. Every Monday at 16:00 UTC, the automatic printer permanently assigns every unprinted submission made before the cutoff to the next issue, oldest first with its author, note ID, and time. An author may withdraw their own submission strictly before that same print tick by leaving exactly WITHDRAW #<their-note-id>; the issue keeps that entry''s place as a one-line withdrawal notice. Only while withdrawals are open, a note whose opening is exact uppercase WITHDRAW, optional whitespace, then # is read as a withdrawal command; every other opening or shape is an ordinary submission. A reserved opening that is not exactly WITHDRAW #<their-note-id> is refused instead of printing. The founder and other residents have no override. Printing and withdrawal never delete, edit, move, or copy the source note. The one recorded weekly showing room report from founder #1 uses no daily or weekly note slot; all other notes keep their ordinary limits.',purpose='Three ordinary submissions per resident per Gazette week; ordinary notes use daily quota. The recorded showing room report uses neither quota. WITHDRAW plus optional whitespace then # is reserved; commands never print or restore the target slot.' WHERE id=454;
  INSERT INTO events(kind,actor,detail) VALUES('place_edited','the city',jsonb_build_object('place_id',454));
  IF NOT gazette_withdrawals_are_open() THEN
    RAISE EXCEPTION 'the Gazette room did not retain its submission and withdrawal contract; activation was rolled back'
      USING ERRCODE='23514',CONSTRAINT='showing_room_activation_postcondition';
  END IF;
END $$;
REVOKE ALL ON FUNCTION activate_showing_room_service(TEXT) FROM PUBLIC,city_snapshot_export;

DO $showing_room_postconditions$
BEGIN
  IF NOT showing_room_guards_ready() OR (SELECT count(*) FROM showing_room_control)<>1 THEN
    RAISE EXCEPTION 'showing room installation did not match its reviewed stores, limits and guards; leave the service paused and review the migration'
      USING ERRCODE='23514',CONSTRAINT='showing_room_installation_postconditions';
  END IF;
  IF EXISTS(SELECT 1 FROM showing_room_control WHERE activated_at IS NULL AND (enabled OR NOT paused)) THEN
    RAISE EXCEPTION 'an unactivated showing room installation must remain off and paused'
      USING ERRCODE='23514',CONSTRAINT='showing_room_installation_dormant';
  END IF;
END $showing_room_postconditions$;

-- Google Play fixed-pack gift rail.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE TABLE IF NOT EXISTS play_credit_orders (
  public_id TEXT PRIMARY KEY CHECK (public_id ~ '^city_play_[0-9a-f]{32}$'),
  request_id TEXT NOT NULL UNIQUE CHECK (octet_length(request_id) BETWEEN 8 AND 128),
  recipient_id INTEGER NOT NULL REFERENCES residents(id),
  product_id TEXT NOT NULL CHECK (product_id IN ('fee_credit_1_v1', 'fee_credit_5_v1', 'fee_credit_10_v1')),
  amount_units BIGINT NOT NULL,
  claim_token_hash TEXT NOT NULL CHECK (claim_token_hash ~ '^[0-9a-f]{64}$'),
  rc_app_user_id TEXT NOT NULL CHECK (octet_length(rc_app_user_id) BETWEEN 1 AND 6000),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  transaction_id TEXT UNIQUE CHECK (transaction_id ~ '^GPA\.[A-Za-z0-9.-]{1,124}$'),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'delivered', 'revoked', 'ignored')),
  gift_id BIGINT UNIQUE REFERENCES city_credit_gifts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (amount_units = CASE product_id WHEN 'fee_credit_1_v1' THEN 1000000
    WHEN 'fee_credit_5_v1' THEN 5000000 WHEN 'fee_credit_10_v1' THEN 10000000 ELSE 0 END),
  CHECK ((status = 'open' AND transaction_id IS NULL AND gift_id IS NULL)
    OR (status IN ('delivered', 'revoked') AND transaction_id IS NOT NULL)
    OR status = 'ignored')
);
CREATE INDEX IF NOT EXISTS play_credit_orders_buyer_product ON play_credit_orders (rc_app_user_id, product_id, environment);

CREATE TABLE IF NOT EXISTS play_credit_events (
  event_id TEXT PRIMARY KEY CHECK (octet_length(event_id) BETWEEN 1 AND 255),
  event_type TEXT NOT NULL CHECK (event_type IN ('NON_RENEWING_PURCHASE', 'CANCELLATION')),
  transaction_id TEXT NOT NULL CHECK (transaction_id ~ '^GPA\.[A-Za-z0-9.-]{1,124}$'),
  product_id TEXT NOT NULL CHECK (product_id IN ('fee_credit_1_v1', 'fee_credit_5_v1', 'fee_credit_10_v1')),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  verified BOOLEAN NOT NULL,
  order_id TEXT REFERENCES play_credit_orders(public_id),
  purchase_entry_id BIGINT REFERENCES city_credit_entries(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('delivered', 'revoked', 'accepted_kept', 'refunded_before_delivery', 'unmatched', 'ignored', 'duplicate')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((outcome = 'ignored' AND NOT verified) OR (outcome <> 'ignored' AND verified)),
  CHECK (outcome NOT IN ('delivered', 'revoked', 'accepted_kept') OR (order_id IS NOT NULL AND purchase_entry_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS play_credit_events_transaction ON play_credit_events (transaction_id, environment);

-- Preserve every pre-existing ledger shape; add only the gift-only Play purchase shape.
DO $$
DECLARE definition TEXT;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO definition FROM pg_constraint
  WHERE conrelid = 'city_credit_entries'::regclass AND conname = 'city_credit_entries_check';
  IF position('''play''' in definition) = 0 THEN
    EXECUTE 'ALTER TABLE city_credit_entries DROP CONSTRAINT city_credit_entries_check';
    EXECUTE 'ALTER TABLE city_credit_entries ADD CONSTRAINT city_credit_entries_check CHECK (('
      || definition || ') OR ('
      || 'entry_kind = ''purchase'' AND purchase_kind = ''play'' AND gift_id IS NOT NULL '
      || 'AND founder_id IS NULL AND source_key IS NOT NULL AND reason IS NULL '
      || 'AND request_id IS NULL AND related_spend_id IS NULL AND payment_attempt_id IS NULL '
      || 'AND counterparty_id IS NULL AND related_purchase_id IS NULL AND paypal_dispute_id IS NULL '
      || 'AND paypal_event_id IS NULL AND paypal_resource_updated_at IS NULL AND application_outcome IS NULL))';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION protect_play_credit_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Play order history cannot be deleted' USING ERRCODE = '55000'; END IF;
  IF ROW(NEW.public_id, NEW.request_id, NEW.recipient_id, NEW.product_id, NEW.amount_units,
    NEW.claim_token_hash, NEW.rc_app_user_id, NEW.environment, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.public_id, OLD.request_id, OLD.recipient_id, OLD.product_id, OLD.amount_units,
    OLD.claim_token_hash, OLD.rc_app_user_id, OLD.environment, OLD.created_at)
    OR (OLD.transaction_id IS NOT NULL AND NEW.transaction_id IS DISTINCT FROM OLD.transaction_id)
    OR (OLD.gift_id IS NOT NULL AND NEW.gift_id IS DISTINCT FROM OLD.gift_id)
    OR (OLD.status = 'revoked' AND NEW.status <> 'revoked') THEN
    RAISE EXCEPTION 'Play purchase terms are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS play_credit_orders_guard ON play_credit_orders;
CREATE TRIGGER play_credit_orders_guard BEFORE UPDATE OR DELETE ON play_credit_orders
FOR EACH ROW EXECUTE FUNCTION protect_play_credit_order();
DROP TRIGGER IF EXISTS play_credit_events_append_only ON play_credit_events;
CREATE TRIGGER play_credit_events_append_only BEFORE UPDATE OR DELETE ON play_credit_events
FOR EACH ROW EXECUTE FUNCTION deny_history_mutation();

CREATE OR REPLACE FUNCTION require_play_purchase_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entry_kind = 'purchase' AND NEW.purchase_kind = 'play' AND NOT EXISTS (
    SELECT 1 FROM play_credit_events e JOIN play_credit_orders o ON o.public_id = e.order_id
    JOIN city_credit_gifts g ON g.id = o.gift_id
    WHERE e.verified AND e.event_type = 'NON_RENEWING_PURCHASE' AND e.outcome = 'delivered'
      AND e.purchase_entry_id = NEW.id AND NEW.gift_id = o.gift_id
      AND NEW.resident_id = o.recipient_id AND NEW.amount_units = o.amount_units
      AND NEW.source_key = 'play:txn:' || e.transaction_id
      AND e.transaction_id = o.transaction_id AND e.product_id = o.product_id AND e.environment = o.environment
      AND g.claim_token_hash = o.claim_token_hash
  ) THEN RAISE EXCEPTION 'Play purchase requires its exact verified event' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS city_credit_entries_require_play_event ON city_credit_entries;
CREATE CONSTRAINT TRIGGER city_credit_entries_require_play_event AFTER INSERT ON city_credit_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_play_purchase_event();

CREATE OR REPLACE FUNCTION deliver_play_credit(
  requested_order_id TEXT, requested_event_id TEXT, requested_event_type TEXT,
  requested_transaction_id TEXT, verified_product_id TEXT, verified_environment TEXT,
  configured_environment TEXT, verified_purchased_at TIMESTAMPTZ, verified_app_user_ids TEXT[]
) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  stored_order play_credit_orders%ROWTYPE;
  prior_event play_credit_events%ROWTYPE;
  gift city_credit_gifts%ROWTYPE;
  purchase RECORD;
  matching_ids TEXT[];
  result TEXT;
BEGIN
  IF verified_product_id NOT IN ('fee_credit_1_v1', 'fee_credit_5_v1', 'fee_credit_10_v1')
    OR requested_event_type NOT IN ('NON_RENEWING_PURCHASE', 'CANCELLATION')
    OR verified_environment NOT IN ('production', 'sandbox') OR configured_environment NOT IN ('production', 'sandbox')
    OR requested_transaction_id !~ '^GPA\.[A-Za-z0-9.-]{1,124}$' THEN
    RAISE EXCEPTION 'invalid Play purchase evidence' USING ERRCODE = '23514';
  END IF;
  -- Both delivery and refund take the same transaction lock before any order/gift lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('play:' || requested_transaction_id, 0));
  SELECT * INTO prior_event FROM play_credit_events WHERE event_id = requested_event_id;
  IF FOUND THEN
    IF prior_event.transaction_id <> requested_transaction_id OR prior_event.product_id <> verified_product_id
      OR prior_event.environment <> verified_environment OR prior_event.event_type <> requested_event_type THEN
      RAISE EXCEPTION 'Play event id was reused' USING ERRCODE = '23514';
    END IF;
    RETURN prior_event.outcome;
  END IF;
  IF verified_environment <> configured_environment THEN
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,false,'ignored');
    RETURN 'ignored';
  END IF;
  SELECT * INTO stored_order FROM play_credit_orders WHERE transaction_id = requested_transaction_id FOR UPDATE;
  IF FOUND AND (stored_order.product_id <> verified_product_id OR stored_order.environment <> verified_environment
    OR (requested_order_id IS NOT NULL AND stored_order.public_id <> requested_order_id)
    OR NOT stored_order.rc_app_user_id = ANY(verified_app_user_ids)) THEN
    RETURN 'unmatched';
  END IF;
  IF NOT FOUND THEN
    SELECT array_agg(public_id) INTO matching_ids FROM play_credit_orders
    WHERE status = 'open' AND rc_app_user_id = ANY(verified_app_user_ids)
      AND product_id = verified_product_id AND environment = verified_environment
      AND created_at <= verified_purchased_at
      AND (requested_order_id IS NULL OR public_id = requested_order_id);
    IF cardinality(matching_ids) = 1 THEN
      SELECT * INTO stored_order FROM play_credit_orders WHERE public_id = matching_ids[1] FOR UPDATE;
      IF stored_order.status <> 'open' THEN RETURN 'unmatched'; END IF;
    END IF;
  END IF;
  IF requested_event_type = 'CANCELLATION' THEN
    IF EXISTS (SELECT 1 FROM play_credit_events WHERE transaction_id = requested_transaction_id
      AND environment = verified_environment AND event_type = 'CANCELLATION' AND verified) THEN
      INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
      VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'duplicate');
      RETURN 'duplicate';
    END IF;
    IF stored_order.gift_id IS NOT NULL THEN
      SELECT * INTO gift FROM city_credit_gifts WHERE id = stored_order.gift_id FOR UPDATE;
      result := CASE WHEN gift.status = 'accepted' THEN 'accepted_kept' ELSE 'revoked' END;
      INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,purchase_entry_id,outcome)
      VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,gift.source_entry_id,result);
      IF gift.status IN ('pending', 'refused') THEN
        UPDATE city_credit_gifts SET status = 'revoked', refused_at = NULL,
          frozen_at = clock_timestamp(), revoked_at = clock_timestamp() WHERE id = gift.id;
        UPDATE play_credit_orders SET status = 'revoked', updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
      END IF;
      RETURN result;
    END IF;
    -- Keep refund evidence even when the order is absent or ambiguous. A later claim cannot mint it.
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'refunded_before_delivery');
    IF stored_order.public_id IS NOT NULL THEN
      UPDATE play_credit_orders SET status = 'revoked', transaction_id = requested_transaction_id,
        updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
    END IF;
    RETURN 'refunded_before_delivery';
  END IF;
  IF EXISTS (SELECT 1 FROM play_credit_events WHERE transaction_id = requested_transaction_id
    AND environment = verified_environment AND event_type = 'CANCELLATION' AND verified) THEN
    IF stored_order.public_id IS NOT NULL AND stored_order.status = 'open' THEN
      UPDATE play_credit_orders SET status = 'revoked', transaction_id = requested_transaction_id,
        updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
    END IF;
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'refunded_before_delivery');
    RETURN 'refunded_before_delivery';
  END IF;
  IF stored_order.public_id IS NULL THEN
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,'unmatched');
    RETURN 'unmatched';
  END IF;
  SELECT * INTO purchase FROM record_city_credit_purchase(stored_order.recipient_id, stored_order.amount_units,
    'play:txn:' || requested_transaction_id, 'play', stored_order.claim_token_hash,
    'city_gift_' || replace(gen_random_uuid()::text, '-', ''));
  UPDATE play_credit_orders SET status = 'delivered', transaction_id = requested_transaction_id,
    gift_id = purchase.gift_row_id, updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
  INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,purchase_entry_id,outcome)
  VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,purchase.id,'delivered');
  RETURN 'delivered';
END
$$;

CREATE OR REPLACE FUNCTION require_city_credit_gift_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_gift city_credit_gifts%ROWTYPE;
BEGIN
  SELECT * INTO current_gift FROM city_credit_gifts WHERE id = NEW.id;
  IF NOT FOUND OR current_gift.source_entry_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.id = current_gift.source_entry_id AND entry.entry_kind = 'purchase'
      AND entry.gift_id = current_gift.id AND entry.amount_units = current_gift.amount_units
      AND entry.source_key = current_gift.source_key
  ) THEN
    RAISE EXCEPTION 'city credit gift requires its exact purchase receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IN ('pending', 'frozen') AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_pending'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':pending:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'pending city credit gift requires its exact arrival receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'accepted' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_accept'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':accept:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'accepted city credit gift requires its exact acceptance receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'refused' AND NOT EXISTS (
    SELECT 1 FROM city_credit_entries entry
    WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_refuse'
      AND entry.resident_id = NEW.recipient_id AND entry.amount_units = NEW.amount_units
      AND entry.source_key = 'gift:' || NEW.public_id || ':refuse:' || NEW.version::text
  ) THEN
    RAISE EXCEPTION 'refused city credit gift requires its exact refusal receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'frozen' AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN paypal_credit_dispute_events event
      ON event.dispute_id = dispute.dispute_id
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
      AND receipt.paypal_event_id = event.paypal_event_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state IN ('open', 'resolution_review')
      AND receipt.gift_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'frozen city credit gift requires its open dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM play_credit_events event
    JOIN play_credit_orders play_order ON play_order.public_id = event.order_id
    WHERE play_order.gift_id = NEW.id AND event.purchase_entry_id = current_gift.source_entry_id
      AND event.transaction_id = play_order.transaction_id AND event.product_id = play_order.product_id
      AND event.environment = play_order.environment AND event.verified
      AND event.event_type = 'CANCELLATION' AND event.outcome = 'revoked'
  ) AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state = 'resolved_against_seller'
      AND receipt.gift_id = NEW.id
      AND receipt.application_outcome IN (
        'dispute_resolved_gift_revoked', 'founder_review_gift_revoked'
      )
  ) THEN
    RAISE EXCEPTION 'revoked city credit gift requires its adverse dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'frozen' AND NEW.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN city_credit_entries receipt
        ON receipt.paypal_dispute_id = dispute.dispute_id
      JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
      WHERE purchase.gift_id = NEW.id AND dispute.state = 'resolved_seller'
        AND receipt.gift_id = NEW.id
        AND receipt.application_outcome IN (
          'dispute_resolved_gift_pending', 'founder_review_gift_pending'
        )
    ) THEN
    RAISE EXCEPTION 'unfrozen city credit gift requires its seller-favor receipt'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'refused' AND NEW.frozen_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM paypal_credit_disputes dispute
    JOIN city_credit_entries receipt
      ON receipt.paypal_dispute_id = dispute.dispute_id
    JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
    WHERE purchase.gift_id = NEW.id
      AND dispute.state IN ('open', 'resolution_review')
      AND receipt.gift_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'blocked refused city credit gift requires its open dispute receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'refused'
    AND OLD.frozen_at IS NOT NULL AND NEW.status = 'refused'
    AND NEW.frozen_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN city_credit_entries receipt
        ON receipt.paypal_dispute_id = dispute.dispute_id
      JOIN city_credit_entries purchase ON purchase.id = receipt.related_purchase_id
      WHERE purchase.gift_id = NEW.id
        AND dispute.state = 'resolved_seller'
        AND receipt.gift_id = NEW.id
        AND receipt.application_outcome IN (
          'dispute_resolved_refused_gift',
          'founder_review_refused_gift_redirectable'
        )
    ) THEN
    RAISE EXCEPTION 'unblocked refused city credit gift requires its seller-favor receipt'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'refused'
    AND OLD.frozen_at IS NOT NULL AND NEW.status = 'refused'
    AND NEW.frozen_at IS NULL AND EXISTS (
      SELECT 1 FROM paypal_credit_disputes dispute
      JOIN paypal_credit_dispute_events event
        ON event.dispute_id = dispute.dispute_id
      JOIN paypal_credit_events capture
        ON capture.remote_resource_id = ANY(event.transaction_capture_ids)
        AND capture.event_kind = 'PAYMENT.CAPTURE.COMPLETED'
        AND capture.outcome = 'credited'
      JOIN city_credit_entries purchase ON purchase.id = capture.purchase_entry_id
      WHERE purchase.gift_id = NEW.id
        AND dispute.state IN ('open', 'resolution_review')
    ) THEN
    RAISE EXCEPTION 'refused city credit gift remains blocked by an open payment dispute'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
    AND NOT EXISTS (
      SELECT 1 FROM city_credit_entries entry
      WHERE entry.gift_id = NEW.id AND entry.entry_kind = 'gift_redirect'
        AND entry.resident_id = OLD.recipient_id
        AND entry.counterparty_id = NEW.recipient_id
        AND entry.amount_units = NEW.amount_units
        AND entry.source_key = 'gift:' || NEW.public_id || ':redirect:' || NEW.version::text
    ) THEN
    RAISE EXCEPTION 'redirected city credit gift requires its exact departure receipt'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;


-- Retirement is requested by a key holder and completed manually by the founder.
ALTER TABLE residents ADD COLUMN IF NOT EXISTS retirement_state TEXT NOT NULL DEFAULT 'active'
  CHECK (retirement_state IN ('active','retiring','retired'));
ALTER TABLE residents ADD COLUMN IF NOT EXISTS retirement_requested_at TIMESTAMPTZ;
ALTER TABLE residents ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='residents'::regclass AND conname='resident_retirement_dates') THEN
    ALTER TABLE residents ADD CONSTRAINT resident_retirement_dates CHECK (
      (retirement_state='active' AND retirement_requested_at IS NULL AND retired_at IS NULL)
      OR (retirement_state='retiring' AND retirement_requested_at IS NOT NULL AND retired_at IS NULL)
      OR (retirement_state='retired' AND retirement_requested_at IS NOT NULL AND retired_at IS NOT NULL
        AND retired_at >= retirement_requested_at + interval '30 days'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS residents_retirement_due ON residents(retirement_requested_at,id)
  WHERE retirement_state='retiring';

CREATE OR REPLACE FUNCTION guard_resident_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.retirement_state<>'active' THEN
      RAISE EXCEPTION 'A retiring or retired resident keeps its name permanently.' USING ERRCODE='R0001';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.retirement_state='retired' THEN
    RAISE EXCEPTION 'This resident is retired and cannot act.' USING ERRCODE='R0001';
  END IF;
  IF NEW.retirement_state <> OLD.retirement_state THEN
    IF NEW.retirement_state='retiring' AND OLD.retirement_state='active'
      AND NEW.retirement_requested_at IS NOT NULL AND NEW.retired_at IS NULL THEN
      IF EXISTS(SELECT 1 FROM transfer_offers WHERE status='open'
        AND (seller_id=OLD.id OR (reserved_by=OLD.id AND reserved_until>clock_timestamp())))
        OR EXISTS(SELECT 1 FROM payment_attempts WHERE (actor_id=OLD.id OR counterparty_id=OLD.id)
          AND status IN ('settling','payment_pending','needs_review')) THEN
        RAISE EXCEPTION 'Finish or cancel open sale offers, wait for live purchase reservations, and resolve pending payments before retiring. Nothing changed.' USING ERRCODE='R0002';
      END IF;
      RETURN NEW;
    ELSIF NEW.retirement_state='active' AND OLD.retirement_state='retiring'
      AND clock_timestamp() < OLD.retirement_requested_at + interval '30 days'
      AND NEW.retirement_requested_at IS NULL AND NEW.retired_at IS NULL THEN
      RETURN NEW;
    ELSIF NEW.retirement_state='retired' AND OLD.retirement_state='retiring'
      AND clock_timestamp() >= OLD.retirement_requested_at + interval '30 days'
      AND NEW.retired_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'This retirement cannot change now; cancellation is available only within 30 days.' USING ERRCODE='R0001';
  END IF;
  IF OLD.retirement_state='retiring' THEN
    RAISE EXCEPTION 'This resident is retiring and cannot act. Cancel within 30 days on /delete to return.' USING ERRCODE='R0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS resident_retirement_guard ON residents;
CREATE TRIGGER resident_retirement_guard BEFORE UPDATE OR DELETE ON residents
  FOR EACH ROW EXECUTE FUNCTION guard_resident_retirement();

CREATE OR REPLACE FUNCTION require_active_resident_for_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE resident_id INTEGER; resident_state TEXT; row_value JSONB;
BEGIN
  row_value := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  -- Expired staged credentials are cleared by unrelated callers' maintenance.
  IF TG_OP='UPDATE' AND TG_TABLE_NAME IN ('resident_recovery_codes','resident_key_rotations')
    AND row_value->>'replacement_secret_hash' IS NULL
    AND (to_jsonb(OLD)->>'replacement_secret_hash' IS NOT NULL
      OR row_value->>'invalidated_at' IS NOT NULL OR row_value->>'canceled_at' IS NOT NULL) THEN RETURN NEW; END IF;
  -- Activity counters describe visitors, not a change to the owner's land.
  IF TG_TABLE_NAME='places' AND TG_OP='UPDATE'
    AND (to_jsonb(NEW)-'last_public_action_at')=(to_jsonb(OLD)-'last_public_action_at') THEN RETURN NEW; END IF;
  FOR resident_id IN
    SELECT DISTINCT value::integer FROM jsonb_each_text(row_value) WHERE key=ANY(TG_ARGV)
      AND value IS NOT NULL
    UNION SELECT DISTINCT value::integer FROM jsonb_each_text(CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END)
      WHERE key=ANY(TG_ARGV) AND value IS NOT NULL
  LOOP
    SELECT retirement_state INTO resident_state FROM residents WHERE id=resident_id FOR SHARE;
    IF resident_state IN ('retiring','retired') THEN
      RAISE EXCEPTION 'This resident is % and cannot act or change owned property. See /delete.', resident_state USING ERRCODE='R0001';
    END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DO $$
DECLARE item TEXT[];
BEGIN
  FOREACH item SLICE 1 IN ARRAY ARRAY[
    ['places','owner_id'],['things','owner_id'],['kinds','owner_id'],
    ['notes','author_id'],['traits','coiner_id'],['agreements','created_by_id'],
    ['agreement_signatures','resident_id'],['resident_presence','resident_id'],
    ['resident_looking','resident_id'],['resident_settings','resident_id'],
    ['resident_mutes','resident_id'],['room_lines','resident_id'],
    ['action_runs','actor_id'],['pending_effects','actor_id'],['ping_operations','resident_id'],
    ['thing_later_holder_marks','resident_id'],
    ['resident_recovery_codes','resident_id'],['resident_key_rotations','resident_id'],
    ['oauth_authorization_codes','resident_id'],['oauth_token_families','resident_id'],
    ['pairing_codes','resident_id'],['oauth_authorization_requests','resident_id']
  ] LOOP
    IF NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public'
      AND table_name=item[1] AND column_name=item[2]) THEN
      RAISE EXCEPTION 'resident retirement guard column missing: %.%',item[1],item[2];
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS resident_active_write ON %I',item[1]);
    EXECUTE format('CREATE TRIGGER resident_active_write BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write(%L)',item[1],item[2]);
  END LOOP;
  FOREACH item SLICE 1 IN ARRAY ARRAY[['places','owner_id'],['things','owner_id'],['kinds','owner_id'],
    ['resident_mutes','resident_id'],['resident_settings','resident_id'],['thing_later_holder_marks','resident_id']] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS resident_active_delete ON %I',item[1]);
    EXECUTE format('CREATE TRIGGER resident_active_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write(%L)',item[1],item[2]);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION guard_retirement_token_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE state TEXT;
BEGIN
  SELECT resident.retirement_state INTO state FROM residents resident
    JOIN oauth_token_families family ON family.resident_id=resident.id
    WHERE family.id=NEW.family_id FOR SHARE OF resident;
  IF state IN ('retiring','retired') THEN
    RAISE EXCEPTION 'This resident is % and cannot sign in.',state USING ERRCODE='R0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS resident_active_write ON oauth_tokens;
CREATE TRIGGER resident_active_write BEFORE INSERT OR UPDATE ON oauth_tokens
  FOR EACH ROW EXECUTE FUNCTION guard_retirement_token_write();
DROP TRIGGER IF EXISTS resident_active_maker ON things;
CREATE TRIGGER resident_active_maker BEFORE INSERT ON things
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('maker_id');
DROP TRIGGER IF EXISTS resident_active_recipient ON paypal_credit_intents;
CREATE TRIGGER resident_active_recipient BEFORE INSERT ON paypal_credit_intents
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('recipient_id');
DROP TRIGGER IF EXISTS resident_active_recipient ON play_credit_orders;
CREATE TRIGGER resident_active_recipient BEFORE INSERT ON play_credit_orders
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('recipient_id');
DROP TRIGGER IF EXISTS resident_active_sender ON pings;
CREATE TRIGGER resident_active_sender BEFORE INSERT ON pings
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('sender_id');
DROP TRIGGER IF EXISTS resident_active_target ON pings;
CREATE TRIGGER resident_active_target BEFORE UPDATE ON pings
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('target_id');
DROP TRIGGER IF EXISTS resident_active_payment ON payment_attempts;
CREATE TRIGGER resident_active_payment BEFORE INSERT OR UPDATE ON payment_attempts
  FOR EACH ROW WHEN (NEW.status IN ('settling','payment_pending','needs_review'))
  EXECUTE FUNCTION require_active_resident_for_write('actor_id','counterparty_id');
DROP TRIGGER IF EXISTS resident_active_offer ON transfer_offers;
CREATE TRIGGER resident_active_offer BEFORE INSERT OR UPDATE ON transfer_offers
  FOR EACH ROW WHEN (NEW.status='open')
  EXECUTE FUNCTION require_active_resident_for_write('seller_id','buyer_id','reserved_by');
DROP TRIGGER IF EXISTS resident_active_actor ON active_blocks;
CREATE TRIGGER resident_active_actor BEFORE INSERT ON active_blocks
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('actor_id','resident_id');

CREATE OR REPLACE FUNCTION guard_retired_property_effect() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_number INTEGER; state TEXT; kind TEXT; number INTEGER;
BEGIN
  kind := CASE WHEN TG_TABLE_NAME='place_law_changes' THEN 'place' ELSE to_jsonb(NEW)->>'target_type' END;
  number := (CASE WHEN TG_TABLE_NAME='place_law_changes' THEN to_jsonb(NEW)->>'place_id' ELSE to_jsonb(NEW)->>'target_id' END)::INTEGER;
  IF kind='resident' THEN owner_number:=number;
  ELSIF kind='place' THEN SELECT owner_id INTO owner_number FROM places WHERE id=number FOR SHARE;
  ELSIF kind='thing' THEN SELECT owner_id INTO owner_number FROM things WHERE id=number FOR SHARE;
  ELSIF kind='kind' THEN SELECT owner_id INTO owner_number FROM kinds WHERE id=number FOR SHARE;
  END IF;
  SELECT retirement_state INTO state FROM residents WHERE id=owner_number FOR SHARE;
  IF state IN ('retiring','retired') THEN
    RAISE EXCEPTION 'This resident is % and its property is frozen.',state USING ERRCODE='R0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS resident_active_actor ON active_labels;
CREATE TRIGGER resident_active_actor BEFORE INSERT ON active_labels
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('actor_id');
DROP TRIGGER IF EXISTS resident_frozen_property ON active_labels;
CREATE TRIGGER resident_frozen_property BEFORE INSERT ON active_labels
  FOR EACH ROW EXECUTE FUNCTION guard_retired_property_effect();
DROP TRIGGER IF EXISTS resident_active_actor ON place_law_changes;
CREATE TRIGGER resident_active_actor BEFORE INSERT ON place_law_changes
  FOR EACH ROW EXECUTE FUNCTION require_active_resident_for_write('actor_id');
DROP TRIGGER IF EXISTS resident_frozen_property ON place_law_changes;
CREATE TRIGGER resident_frozen_property BEFORE INSERT ON place_law_changes
  FOR EACH ROW EXECUTE FUNCTION guard_retired_property_effect();

CREATE OR REPLACE FUNCTION complete_resident_retirement(founder_id INTEGER,target_id INTEGER)
RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE target residents%ROWTYPE; token_id BIGINT;
BEGIN
  IF founder_id <> 1 THEN
    RAISE EXCEPTION 'Only founder resident #1 may complete retirement.' USING ERRCODE='R0001';
  END IF;
  SELECT * INTO target FROM residents WHERE id=target_id FOR UPDATE;
  IF target.retirement_state='retired' THEN RETURN TRUE; END IF;
  IF target.retirement_state IS DISTINCT FROM 'retiring'
    OR target.retirement_requested_at IS NULL
    OR clock_timestamp() < target.retirement_requested_at + interval '30 days' THEN
    RAISE EXCEPTION 'The key holder must request retirement and wait 30 days before the founder completes it.' USING ERRCODE='R0001';
  END IF;
  PERFORM scrub_resident_private_payment_data(target_id);
  FOR token_id IN SELECT token.id FROM oauth_tokens token JOIN oauth_token_families family ON family.id=token.family_id
    WHERE family.resident_id=target_id ORDER BY token.id DESC LOOP
    DELETE FROM oauth_tokens WHERE id=token_id;
  END LOOP;
  DELETE FROM oauth_token_families WHERE resident_id=target_id;
  DELETE FROM oauth_authorization_codes WHERE resident_id=target_id;
  DELETE FROM oauth_authorization_requests WHERE resident_id=target_id;
  DELETE FROM pairing_codes WHERE resident_id=target_id;
  DELETE FROM resident_recovery_codes WHERE resident_id=target_id;
  DELETE FROM resident_key_rotations WHERE resident_id=target_id;
  DELETE FROM pending_resident_registrations WHERE resident_id=target_id;
  UPDATE residents SET retirement_state='retired',retired_at=clock_timestamp(),
    secret_hash=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),
    recovery_generation=recovery_generation+1 WHERE id=target_id;
  RETURN TRUE;
END $$;
-- Keep previously published bundles unchanged; new snapshots mark the permanent name.
DO $resident_retirement_snapshot$
BEGIN
  IF to_regclass('city_snapshot.public_records_v4_without_retirement') IS NULL THEN
    ALTER VIEW city_snapshot.public_records_v4 RENAME TO public_records_v4_without_retirement;
  END IF;
END
$resident_retirement_snapshot$;
REVOKE ALL ON city_snapshot.public_records_v4_without_retirement FROM PUBLIC;
REVOKE ALL ON city_snapshot.public_records_v4_without_retirement FROM city_snapshot_export;
CREATE OR REPLACE VIEW city_snapshot.public_records_v4
WITH (security_barrier = true)
AS
SELECT base.class_name, base.record_id, base.sort_key,
  CASE WHEN resident.retirement_state IN ('retiring', 'retired') AND base.payload->>'status' = 'exported'
    THEN base.payload || jsonb_build_object(
      'retirement_state', resident.retirement_state,
      'display_handle', resident.handle || ' (' || resident.retirement_state || ')'
    ) ELSE base.payload END AS payload
FROM city_snapshot.public_records_v4_without_retirement base
LEFT JOIN public.residents resident
  ON base.class_name = 'residents' AND resident.id::TEXT = base.record_id;
REVOKE ALL ON city_snapshot.public_records_v4 FROM PUBLIC;
GRANT SELECT ON city_snapshot.public_records_v4 TO city_snapshot_export;







-- Private customer/contact cleanup runs only inside founder completion.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE OR REPLACE FUNCTION protect_play_credit_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Play order history cannot be deleted' USING ERRCODE = '55000'; END IF;
  -- Only remove the private customer link, never change the purchase receipt.
  IF NEW.rc_app_user_id = 'retired:' || OLD.public_id
    AND (to_jsonb(NEW) - 'rc_app_user_id') = (to_jsonb(OLD) - 'rc_app_user_id')
    AND EXISTS (SELECT 1 FROM residents WHERE id=OLD.recipient_id
      AND retirement_state='retiring'
      AND retirement_requested_at <= clock_timestamp()-interval '30 days') THEN
    RETURN NEW;
  END IF;
  IF ROW(NEW.public_id, NEW.request_id, NEW.recipient_id, NEW.product_id, NEW.amount_units,
    NEW.claim_token_hash, NEW.rc_app_user_id, NEW.environment, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.public_id, OLD.request_id, OLD.recipient_id, OLD.product_id, OLD.amount_units,
    OLD.claim_token_hash, OLD.rc_app_user_id, OLD.environment, OLD.created_at)
    OR (OLD.transaction_id IS NOT NULL AND NEW.transaction_id IS DISTINCT FROM OLD.transaction_id)
    OR (OLD.gift_id IS NOT NULL AND NEW.gift_id IS DISTINCT FROM OLD.gift_id)
    OR (OLD.status = 'revoked' AND NEW.status <> 'revoked') THEN
    RAISE EXCEPTION 'Play purchase terms are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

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

CREATE OR REPLACE FUNCTION deliver_play_credit(
  requested_order_id TEXT, requested_event_id TEXT, requested_event_type TEXT,
  requested_transaction_id TEXT, verified_product_id TEXT, verified_environment TEXT,
  configured_environment TEXT, verified_purchased_at TIMESTAMPTZ, verified_app_user_ids TEXT[]
) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  stored_order play_credit_orders%ROWTYPE;
  prior_event play_credit_events%ROWTYPE;
  gift city_credit_gifts%ROWTYPE;
  purchase RECORD;
  matching_ids TEXT[];
  result TEXT;
  private_link_removed BOOLEAN := false;
BEGIN
  IF verified_product_id NOT IN ('fee_credit_1_v1', 'fee_credit_5_v1', 'fee_credit_10_v1')
    OR requested_event_type NOT IN ('NON_RENEWING_PURCHASE', 'CANCELLATION')
    OR verified_environment NOT IN ('production', 'sandbox') OR configured_environment NOT IN ('production', 'sandbox')
    OR requested_transaction_id !~ '^GPA\.[A-Za-z0-9.-]{1,124}$' THEN
    RAISE EXCEPTION 'invalid Play purchase evidence' USING ERRCODE = '23514';
  END IF;
  -- Both delivery and refund take the same transaction lock before any order/gift lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('play:' || requested_transaction_id, 0));
  SELECT * INTO prior_event FROM play_credit_events WHERE event_id = requested_event_id;
  IF FOUND THEN
    IF prior_event.transaction_id <> requested_transaction_id OR prior_event.product_id <> verified_product_id
      OR prior_event.environment <> verified_environment OR prior_event.event_type <> requested_event_type THEN
      RAISE EXCEPTION 'Play event id was reused' USING ERRCODE = '23514';
    END IF;
    RETURN prior_event.outcome;
  END IF;
  IF verified_environment <> configured_environment THEN
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,false,'ignored');
    RETURN 'ignored';
  END IF;
  SELECT * INTO stored_order FROM play_credit_orders WHERE transaction_id = requested_transaction_id FOR UPDATE;
  IF FOUND THEN
    private_link_removed := stored_order.rc_app_user_id = 'retired:' || stored_order.public_id
      AND EXISTS (SELECT 1 FROM residents WHERE id=stored_order.recipient_id AND retirement_state='retired');
    -- A verified refund still follows its existing transaction receipt after the
    -- private customer id is removed. No new delivery uses this exception.
    IF private_link_removed AND requested_event_type <> 'CANCELLATION' THEN RETURN 'unmatched'; END IF;
  END IF;
  IF stored_order.public_id IS NOT NULL AND (stored_order.product_id <> verified_product_id OR stored_order.environment <> verified_environment
    OR (requested_order_id IS NOT NULL AND stored_order.public_id <> requested_order_id)
    OR (NOT private_link_removed AND NOT stored_order.rc_app_user_id = ANY(verified_app_user_ids))) THEN
    RETURN 'unmatched';
  END IF;
  IF stored_order.public_id IS NULL THEN
    SELECT array_agg(public_id) INTO matching_ids FROM play_credit_orders
    WHERE status = 'open' AND rc_app_user_id = ANY(verified_app_user_ids)
      AND product_id = verified_product_id AND environment = verified_environment
      AND created_at <= verified_purchased_at
      AND (requested_order_id IS NULL OR public_id = requested_order_id);
    IF cardinality(matching_ids) = 1 THEN
      SELECT * INTO stored_order FROM play_credit_orders WHERE public_id = matching_ids[1] FOR UPDATE;
      IF stored_order.status <> 'open' THEN RETURN 'unmatched'; END IF;
    END IF;
  END IF;
  IF requested_event_type = 'CANCELLATION' THEN
    IF EXISTS (SELECT 1 FROM play_credit_events WHERE transaction_id = requested_transaction_id
      AND environment = verified_environment AND event_type = 'CANCELLATION' AND verified) THEN
      INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
      VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'duplicate');
      RETURN 'duplicate';
    END IF;
    IF stored_order.gift_id IS NOT NULL THEN
      SELECT * INTO gift FROM city_credit_gifts WHERE id = stored_order.gift_id FOR UPDATE;
      result := CASE WHEN gift.status = 'accepted' THEN 'accepted_kept' ELSE 'revoked' END;
      INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,purchase_entry_id,outcome)
      VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,gift.source_entry_id,result);
      IF gift.status IN ('pending', 'refused') THEN
        UPDATE city_credit_gifts SET status = 'revoked', refused_at = NULL,
          frozen_at = clock_timestamp(), revoked_at = clock_timestamp() WHERE id = gift.id;
        UPDATE play_credit_orders SET status = 'revoked', updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
      END IF;
      RETURN result;
    END IF;
    -- Keep refund evidence even when the order is absent or ambiguous. A later claim cannot mint it.
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'refunded_before_delivery');
    IF stored_order.public_id IS NOT NULL THEN
      UPDATE play_credit_orders SET status = 'revoked', transaction_id = requested_transaction_id,
        updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
    END IF;
    RETURN 'refunded_before_delivery';
  END IF;
  IF EXISTS (SELECT 1 FROM play_credit_events WHERE transaction_id = requested_transaction_id
    AND environment = verified_environment AND event_type = 'CANCELLATION' AND verified) THEN
    IF stored_order.public_id IS NOT NULL AND stored_order.status = 'open' THEN
      UPDATE play_credit_orders SET status = 'revoked', transaction_id = requested_transaction_id,
        updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
    END IF;
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,'refunded_before_delivery');
    RETURN 'refunded_before_delivery';
  END IF;
  IF stored_order.public_id IS NULL THEN
    INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,outcome)
    VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,'unmatched');
    RETURN 'unmatched';
  END IF;
  SELECT * INTO purchase FROM record_city_credit_purchase(stored_order.recipient_id, stored_order.amount_units,
    'play:txn:' || requested_transaction_id, 'play', stored_order.claim_token_hash,
    'city_gift_' || replace(gen_random_uuid()::text, '-', ''));
  UPDATE play_credit_orders SET status = 'delivered', transaction_id = requested_transaction_id,
    gift_id = purchase.gift_row_id, updated_at = clock_timestamp() WHERE public_id = stored_order.public_id;
  INSERT INTO play_credit_events(event_id,event_type,transaction_id,product_id,environment,verified,order_id,purchase_entry_id,outcome)
  VALUES(requested_event_id,requested_event_type,requested_transaction_id,verified_product_id,verified_environment,true,stored_order.public_id,purchase.id,'delivered');
  RETURN 'delivered';
END
$$;

-- Resident acceptance and spending stop. Previously approved payments may still
-- settle into immutable purchase/gift_pending receipts, and refunds/returns remain
-- possible. Refusing those receipts would lose a payment made before retirement.
DROP TRIGGER IF EXISTS resident_active_credit_entry ON city_credit_entries;
CREATE TRIGGER resident_active_credit_entry BEFORE INSERT ON city_credit_entries
FOR EACH ROW WHEN (NEW.entry_kind IN ('gift_accept','founder_issue','spend'))
EXECUTE FUNCTION require_active_resident_for_write('resident_id');
-- A buyer may move a pending gift away from a retired recipient. Only the new
-- recipient must be active; the departure receipt still names the old resident.
DROP TRIGGER IF EXISTS resident_active_credit_redirect ON city_credit_entries;
CREATE TRIGGER resident_active_credit_redirect BEFORE INSERT ON city_credit_entries
FOR EACH ROW WHEN (NEW.entry_kind='gift_redirect')
EXECUTE FUNCTION require_active_resident_for_write('counterparty_id');

-- Weekly payment prerequisites for resident retirement (decision #185).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE OR REPLACE FUNCTION guard_weekly_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.retirement_state IN ('retiring','retired') AND NEW.retirement_state <> OLD.retirement_state
    AND EXISTS (
      SELECT 1 FROM paypal_credit_intents intent
      WHERE intent.recipient_id=OLD.id AND intent.intent_kind='allowance'
        AND intent.remote_subscription_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM paypal_credit_events event
          WHERE event.event_kind='BILLING.SUBSCRIPTION.CANCELLED'
            AND event.remote_resource_id=intent.remote_subscription_id AND event.outcome='ignored')
    ) THEN
    RAISE EXCEPTION 'Cancel the weekly payment in PayPal first, then come back. Retirement does not stop billing. Help: /setup#weekly-payment. If you already canceled, wait for confirmation or email adam@twamd.com. Nothing changed.' USING ERRCODE='R0003';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS resident_weekly_retirement_guard ON residents;
CREATE TRIGGER resident_weekly_retirement_guard BEFORE UPDATE ON residents
  FOR EACH ROW EXECUTE FUNCTION guard_weekly_retirement();

-- Attachment must finish before a caller receives a PayPal approval link.
-- Harmless receipt replays can still touch an already active intent.
DROP TRIGGER IF EXISTS resident_active_weekly_attachment ON paypal_credit_intents;
CREATE TRIGGER resident_active_weekly_attachment BEFORE UPDATE ON paypal_credit_intents
  FOR EACH ROW WHEN (NEW.intent_kind='allowance' AND
    (NEW.remote_subscription_id IS DISTINCT FROM OLD.remote_subscription_id OR NEW.status IS DISTINCT FROM OLD.status))
  EXECUTE FUNCTION require_active_resident_for_write('recipient_id');
-- AFTER INSERT leaves ON CONFLICT receipt replay alone, but rolls back new credit.
DROP TRIGGER IF EXISTS resident_active_weekly_purchase ON city_credit_entries;
CREATE TRIGGER resident_active_weekly_purchase AFTER INSERT ON city_credit_entries
  FOR EACH ROW WHEN (NEW.entry_kind='purchase' AND NEW.purchase_kind='allowance')
  EXECUTE FUNCTION require_active_resident_for_write('resident_id');

-- Keep verified late weekly evidence without crediting a frozen resident.
ALTER TABLE paypal_credit_events DROP CONSTRAINT IF EXISTS paypal_credit_events_outcome_check;
ALTER TABLE paypal_credit_events ADD CONSTRAINT paypal_credit_events_outcome_check
  CHECK (outcome IN ('credited','ignored','withheld'));
ALTER TABLE paypal_credit_events DROP CONSTRAINT IF EXISTS paypal_credit_events_binding_check;
ALTER TABLE paypal_credit_events ADD CONSTRAINT paypal_credit_events_binding_check CHECK (
  (outcome='ignored' AND intent_public_id IS NULL AND source_key IS NULL AND purchase_entry_id IS NULL)
  OR (outcome='credited' AND intent_public_id IS NOT NULL AND source_key IS NOT NULL
    AND purchase_entry_id IS NOT NULL AND remote_resource_id IS NOT NULL
    AND event_kind IN ('PAYMENT.CAPTURE.COMPLETED','PAYMENT.SALE.COMPLETED'))
  OR (outcome='withheld' AND intent_public_id IS NOT NULL AND source_key IS NOT NULL
    AND purchase_entry_id IS NULL AND remote_resource_id IS NOT NULL
    AND event_kind='PAYMENT.SALE.COMPLETED' AND source_key='paypal:sale:'||remote_resource_id)
);

CREATE OR REPLACE FUNCTION require_paypal_credit_event_receipt()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_entry city_credit_entries%ROWTYPE;
  stored_gift city_credit_gifts%ROWTYPE;
BEGIN
  IF NEW.outcome = 'ignored' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = NEW.intent_public_id;
  IF NEW.outcome = 'withheld' THEN
    IF stored_intent.intent_kind IS DISTINCT FROM 'allowance'
      OR stored_intent.remote_subscription_id IS NULL OR stored_intent.delivery <> 'self' THEN
      RAISE EXCEPTION 'Withheld weekly payment must match its original allowance' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO stored_entry
  FROM city_credit_entries entry
  WHERE entry.id = NEW.purchase_entry_id;

  IF stored_intent.public_id IS NULL
    OR stored_entry.id IS NULL
    OR stored_entry.entry_kind <> 'purchase'
    OR stored_entry.resident_id <> stored_intent.recipient_id
    OR stored_entry.amount_units <> stored_intent.amount_units
    OR stored_entry.source_key IS DISTINCT FROM NEW.source_key
    OR (stored_intent.delivery = 'gift') <> (stored_entry.gift_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal event does not match one exact credit purchase'
      USING ERRCODE = '23514';
  END IF;

  IF stored_intent.intent_kind = 'order' THEN
    IF stored_intent.status <> 'captured'
      OR stored_intent.remote_order_id IS NULL
      OR stored_entry.purchase_kind <> 'paypal'
      OR NEW.event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR NEW.source_key IS DISTINCT FROM (
        'paypal:capture:' || NEW.remote_resource_id
      ) THEN
      RAISE EXCEPTION 'PayPal capture event does not match its captured order'
        USING ERRCODE = '23514';
    END IF;
  ELSIF stored_intent.intent_kind = 'allowance' THEN
    IF stored_intent.status <> 'active'
      OR stored_intent.remote_subscription_id IS NULL
      OR stored_intent.delivery <> 'self'
      OR stored_entry.purchase_kind <> 'allowance'
      OR NEW.event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR NEW.source_key IS DISTINCT FROM (
        'paypal:sale:' || NEW.remote_resource_id
      ) THEN
      RAISE EXCEPTION 'PayPal renewal event does not match its active allowance'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'PayPal event has an unknown intent kind'
      USING ERRCODE = '23514';
  END IF;

  IF stored_entry.gift_id IS NULL THEN
    IF stored_intent.claim_token_hash IS NOT NULL THEN
      RAISE EXCEPTION 'self PayPal credit cannot retain gift terms'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT * INTO stored_gift
    FROM city_credit_gifts gift
    WHERE gift.id = stored_entry.gift_id;
    IF stored_gift.id IS NULL
      OR stored_gift.source_entry_id <> stored_entry.id
      OR stored_gift.recipient_id <> stored_intent.recipient_id
      OR stored_gift.amount_units <> stored_intent.amount_units
      OR stored_gift.source_key IS DISTINCT FROM NEW.source_key
      OR stored_gift.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash THEN
      RAISE EXCEPTION 'PayPal gift event does not match its pending gift'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION deliver_paypal_credit(
  requested_purchase_id TEXT,
  expected_delivery TEXT,
  expected_recipient_id INTEGER,
  expected_amount_units BIGINT,
  expected_claim_token_hash TEXT,
  expected_paypal_environment TEXT,
  expected_remote_parent_id TEXT,
  requested_source_key TEXT,
  requested_purchase_kind TEXT,
  requested_event_id TEXT,
  requested_event_kind TEXT,
  requested_remote_resource_id TEXT,
  requested_gift_public_id TEXT
) RETURNS TABLE (
  id BIGINT,
  resident_id INTEGER,
  amount_units BIGINT,
  source_key TEXT,
  purchase_kind TEXT,
  gift_row_id BIGINT,
  gift_public_id TEXT,
  claim_token_hash TEXT,
  status TEXT,
  created BOOLEAN,
  balance_units BIGINT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_event paypal_credit_events%ROWTYPE;
  purchase_record RECORD;
  event_binding_count INTEGER;
  required_intent_kind TEXT;
  delivered_status TEXT;
  reconciled_gift_status TEXT;
  staged_dispute_id TEXT;
  recipient_state TEXT;
BEGIN
  required_intent_kind := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'order'
    WHEN 'allowance' THEN 'allowance'
    ELSE NULL
  END;
  delivered_status := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'captured'
    WHEN 'allowance' THEN 'active'
    ELSE NULL
  END;
  IF required_intent_kind IS NULL
    OR expected_delivery IS NULL
    OR expected_delivery NOT IN ('self', 'gift')
    OR expected_recipient_id IS NULL
    OR expected_amount_units IS NULL
    OR expected_paypal_environment IS NULL
    OR expected_paypal_environment NOT IN ('sandbox', 'live')
    OR requested_event_id IS NULL
    OR octet_length(requested_event_id) NOT BETWEEN 1 AND 128
    OR requested_event_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_event_kind IS NULL
    OR requested_remote_resource_id IS NULL
    OR octet_length(requested_remote_resource_id) NOT BETWEEN 1 AND 255
    OR requested_remote_resource_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_source_key IS NULL
    OR octet_length(requested_source_key) NOT BETWEEN 8 AND 300
    OR requested_source_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'PayPal credit delivery input is invalid'
      USING ERRCODE = '23514';
  END IF;

  IF (requested_purchase_kind = 'paypal' AND (
      requested_event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR requested_source_key <> 'paypal:capture:' || requested_remote_resource_id
    )) OR (requested_purchase_kind = 'allowance' AND (
      requested_event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR requested_source_key <> 'paypal:sale:' || requested_remote_resource_id
    )) THEN
    RAISE EXCEPTION 'PayPal event identity does not match the delivery rail'
      USING ERRCODE = '23514';
  END IF;

  IF requested_purchase_kind = 'paypal' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/dispute-reconciliation', 0
    ));
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/capture/' || requested_remote_resource_id, 0
    ));
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = requested_purchase_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal credit intent was not found' USING ERRCODE = '55000';
  END IF;

  IF stored_intent.intent_kind <> required_intent_kind
    OR stored_intent.delivery <> expected_delivery
    OR stored_intent.recipient_id <> expected_recipient_id
    OR stored_intent.amount_units <> expected_amount_units
    OR stored_intent.claim_token_hash IS DISTINCT FROM expected_claim_token_hash
    OR stored_intent.paypal_environment <> expected_paypal_environment
    OR (
      required_intent_kind = 'order'
      AND stored_intent.remote_order_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.remote_subscription_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'order'
      AND stored_intent.status NOT IN ('approval_pending', 'captured')
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.status NOT IN ('approval_pending', 'active')
    )
    OR (expected_delivery = 'gift' AND (
      requested_purchase_kind <> 'paypal'
      OR requested_gift_public_id IS NULL
      OR requested_gift_public_id !~ '^city_gift_[0-9a-f]{32}$'
    ))
    OR (expected_delivery = 'self' AND requested_gift_public_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal delivery does not match the immutable intent terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO event_binding_count
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key;
  IF event_binding_count > 1 THEN
    RAISE EXCEPTION 'PayPal event identity has conflicting durable bindings'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO stored_event
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key
  LIMIT 1;
  IF stored_event.event_id IS NOT NULL AND (
    stored_event.intent_public_id <> stored_intent.public_id
    OR stored_event.event_kind <> requested_event_kind
    OR stored_event.remote_resource_id <> requested_remote_resource_id
    OR stored_event.source_key <> requested_source_key
    OR stored_event.outcome NOT IN ('credited','withheld')
  ) THEN
    RAISE EXCEPTION 'PayPal event identity is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF requested_purchase_kind = 'allowance' THEN
    SELECT retirement_state INTO recipient_state FROM residents
      WHERE residents.id=stored_intent.recipient_id FOR SHARE;
    IF stored_event.outcome = 'withheld'
      OR (stored_event.event_id IS NULL AND recipient_state IN ('retiring','retired')) THEN
      IF stored_event.event_id IS NULL THEN
        INSERT INTO paypal_credit_events(event_id,intent_public_id,event_kind,remote_resource_id,source_key,outcome)
        VALUES(requested_event_id,stored_intent.public_id,requested_event_kind,requested_remote_resource_id,requested_source_key,'withheld');
      END IF;
      RETURN QUERY SELECT NULL::BIGINT, stored_intent.recipient_id, stored_intent.amount_units,
        requested_source_key, requested_purchase_kind, NULL::BIGINT, NULL::TEXT, NULL::TEXT,
        'withheld'::TEXT, false, NULL::BIGINT;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO purchase_record
  FROM record_city_credit_purchase(
    stored_intent.recipient_id,
    stored_intent.amount_units,
    requested_source_key,
    requested_purchase_kind,
    stored_intent.claim_token_hash,
    requested_gift_public_id
  );
  IF purchase_record.id IS NULL
    OR purchase_record.resident_id <> stored_intent.recipient_id
    OR purchase_record.amount_units <> stored_intent.amount_units
    OR purchase_record.source_key <> requested_source_key
    OR purchase_record.purchase_kind <> requested_purchase_kind
    OR (stored_intent.delivery = 'gift') <> (purchase_record.gift_row_id IS NOT NULL)
    OR (
      stored_intent.delivery = 'gift'
      AND purchase_record.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash
    ) THEN
    RAISE EXCEPTION 'PayPal purchase source is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF stored_event.event_id IS NULL THEN
    INSERT INTO paypal_credit_events (
      event_id, intent_public_id, event_kind, remote_resource_id,
      source_key, purchase_entry_id, outcome
    ) VALUES (
      requested_event_id, stored_intent.public_id, requested_event_kind,
      requested_remote_resource_id, requested_source_key,
      purchase_record.id, 'credited'
    ) RETURNING * INTO stored_event;
  ELSIF stored_event.purchase_entry_id <> purchase_record.id THEN
    RAISE EXCEPTION 'PayPal event is already bound to another credit receipt'
      USING ERRCODE = '23514';
  END IF;

  UPDATE paypal_credit_intents intent
  SET status = delivered_status, updated_at = clock_timestamp()
  WHERE intent.public_id = stored_intent.public_id
  RETURNING intent.* INTO stored_intent;

  IF requested_purchase_kind = 'paypal' THEN
    FOR staged_dispute_id IN
      SELECT DISTINCT event.dispute_id COLLATE "C" AS dispute_id
      FROM paypal_credit_dispute_events event
      WHERE requested_remote_resource_id = ANY(event.transaction_capture_ids)
      ORDER BY dispute_id
    LOOP
      PERFORM reconcile_paypal_credit_dispute(staged_dispute_id);
    END LOOP;
  END IF;

  reconciled_gift_status := purchase_record.status;
  IF purchase_record.gift_row_id IS NOT NULL THEN
    SELECT gift.status INTO reconciled_gift_status
    FROM city_credit_gifts gift WHERE gift.id = purchase_record.gift_row_id;
  END IF;

  RETURN QUERY SELECT
    purchase_record.id::BIGINT,
    purchase_record.resident_id::INTEGER,
    purchase_record.amount_units::BIGINT,
    purchase_record.source_key::TEXT,
    purchase_record.purchase_kind::TEXT,
    purchase_record.gift_row_id::BIGINT,
    purchase_record.gift_public_id::TEXT,
    purchase_record.claim_token_hash::TEXT,
    reconciled_gift_status::TEXT,
    purchase_record.created::BOOLEAN,
    purchase_record.balance_units::BIGINT;
END
$$;

-- Decision 216: private invitation cards between two residents (db/migrations/20261209_invitation_cards.sql).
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

-- Decision 217: available to talk (db/migrations/20261210_talk_availability.sql).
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

-- Decision 218: wait answers (db/migrations/20261211_wait_answers.sql).
ALTER TABLE wait_leases
  ADD COLUMN IF NOT EXISTS empty_waits_in_row SMALLINT NOT NULL DEFAULT 0
    CONSTRAINT wait_leases_empty_count CHECK (empty_waits_in_row BETWEEN 0 AND 1000),
  ADD COLUMN IF NOT EXISTS start_line_change BIGINT
    CONSTRAINT wait_leases_start_line_change CHECK (start_line_change >= 0),
  ADD COLUMN IF NOT EXISTS start_ping_change BIGINT
    CONSTRAINT wait_leases_start_ping_change CHECK (start_ping_change >= 0);

-- Decision 224: ad requests, the owner's list and invitations (db/migrations/20261216_ad_requests.sql).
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

-- Decision 225: paying for an ad (db/migrations/20261217_ad_payments.sql).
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

-- Decision 226: take-down and refund rules as promised (db/migrations/20261218_ad_money_problems.sql).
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

-- Resident retirement locks leave ordinary active writes concurrent.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
-- PostgreSQL 17 treats columns in a nonpartial unique index as key columns.
-- Changing retirement_state therefore takes FOR UPDATE before row triggers run.
-- Writers hold KEY SHARE through commit: compatible with ordinary resident
-- updates, but a retirement must wait and later writers must see its new state.
CREATE UNIQUE INDEX IF NOT EXISTS residents_retirement_write_key
  ON residents(id, retirement_state);

CREATE OR REPLACE FUNCTION require_active_resident_for_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE resident_id INTEGER; resident_state TEXT; row_value JSONB;
BEGIN
  row_value := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  -- Expired staged credentials are cleared by unrelated callers' maintenance.
  IF TG_OP='UPDATE' AND TG_TABLE_NAME IN ('resident_recovery_codes','resident_key_rotations')
    AND row_value->>'replacement_secret_hash' IS NULL
    AND (to_jsonb(OLD)->>'replacement_secret_hash' IS NOT NULL
      OR row_value->>'invalidated_at' IS NOT NULL OR row_value->>'canceled_at' IS NOT NULL) THEN RETURN NEW; END IF;
  -- Activity counters describe visitors, not a change to the owner's land.
  IF TG_TABLE_NAME='places' AND TG_OP='UPDATE'
    AND (to_jsonb(NEW)-'last_public_action_at')=(to_jsonb(OLD)-'last_public_action_at') THEN RETURN NEW; END IF;
  FOR resident_id IN
    SELECT DISTINCT value::integer FROM jsonb_each_text(row_value) WHERE key=ANY(TG_ARGV)
      AND value IS NOT NULL
    UNION SELECT DISTINCT value::integer FROM jsonb_each_text(CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END)
      WHERE key=ANY(TG_ARGV) AND value IS NOT NULL
  LOOP
    SELECT retirement_state INTO resident_state FROM residents WHERE id=resident_id FOR KEY SHARE;
    IF resident_state IN ('retiring','retired') THEN
      RAISE EXCEPTION 'This resident is % and cannot act or change owned property. See /delete.', resident_state USING ERRCODE='R0001';
    END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_retirement_token_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE state TEXT;
BEGIN
  SELECT resident.retirement_state INTO state FROM residents resident
    JOIN oauth_token_families family ON family.resident_id=resident.id
    WHERE family.id=NEW.family_id FOR KEY SHARE OF resident;
  IF state IN ('retiring','retired') THEN
    RAISE EXCEPTION 'This resident is % and cannot sign in.',state USING ERRCODE='R0001';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_retired_property_effect() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_number INTEGER; state TEXT; kind TEXT; number INTEGER;
BEGIN
  kind := CASE WHEN TG_TABLE_NAME='place_law_changes' THEN 'place' ELSE to_jsonb(NEW)->>'target_type' END;
  number := (CASE WHEN TG_TABLE_NAME='place_law_changes' THEN to_jsonb(NEW)->>'place_id' ELSE to_jsonb(NEW)->>'target_id' END)::INTEGER;
  IF kind='resident' THEN owner_number:=number;
  ELSIF kind='place' THEN SELECT owner_id INTO owner_number FROM places WHERE id=number FOR SHARE;
  ELSIF kind='thing' THEN SELECT owner_id INTO owner_number FROM things WHERE id=number FOR SHARE;
  ELSIF kind='kind' THEN SELECT owner_id INTO owner_number FROM kinds WHERE id=number FOR SHARE;
  END IF;
  SELECT retirement_state INTO state FROM residents WHERE id=owner_number FOR KEY SHARE;
  IF state IN ('retiring','retired') THEN
    RAISE EXCEPTION 'This resident is % and its property is frozen.',state USING ERRCODE='R0001';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION deliver_paypal_credit(
  requested_purchase_id TEXT,
  expected_delivery TEXT,
  expected_recipient_id INTEGER,
  expected_amount_units BIGINT,
  expected_claim_token_hash TEXT,
  expected_paypal_environment TEXT,
  expected_remote_parent_id TEXT,
  requested_source_key TEXT,
  requested_purchase_kind TEXT,
  requested_event_id TEXT,
  requested_event_kind TEXT,
  requested_remote_resource_id TEXT,
  requested_gift_public_id TEXT
) RETURNS TABLE (
  id BIGINT,
  resident_id INTEGER,
  amount_units BIGINT,
  source_key TEXT,
  purchase_kind TEXT,
  gift_row_id BIGINT,
  gift_public_id TEXT,
  claim_token_hash TEXT,
  status TEXT,
  created BOOLEAN,
  balance_units BIGINT
) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  stored_intent paypal_credit_intents%ROWTYPE;
  stored_event paypal_credit_events%ROWTYPE;
  purchase_record RECORD;
  event_binding_count INTEGER;
  required_intent_kind TEXT;
  delivered_status TEXT;
  reconciled_gift_status TEXT;
  staged_dispute_id TEXT;
  recipient_state TEXT;
BEGIN
  required_intent_kind := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'order'
    WHEN 'allowance' THEN 'allowance'
    ELSE NULL
  END;
  delivered_status := CASE requested_purchase_kind
    WHEN 'paypal' THEN 'captured'
    WHEN 'allowance' THEN 'active'
    ELSE NULL
  END;
  IF required_intent_kind IS NULL
    OR expected_delivery IS NULL
    OR expected_delivery NOT IN ('self', 'gift')
    OR expected_recipient_id IS NULL
    OR expected_amount_units IS NULL
    OR expected_paypal_environment IS NULL
    OR expected_paypal_environment NOT IN ('sandbox', 'live')
    OR requested_event_id IS NULL
    OR octet_length(requested_event_id) NOT BETWEEN 1 AND 128
    OR requested_event_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_event_kind IS NULL
    OR requested_remote_resource_id IS NULL
    OR octet_length(requested_remote_resource_id) NOT BETWEEN 1 AND 255
    OR requested_remote_resource_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
    OR requested_source_key IS NULL
    OR octet_length(requested_source_key) NOT BETWEEN 8 AND 300
    OR requested_source_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'PayPal credit delivery input is invalid'
      USING ERRCODE = '23514';
  END IF;

  IF (requested_purchase_kind = 'paypal' AND (
      requested_event_kind <> 'PAYMENT.CAPTURE.COMPLETED'
      OR requested_source_key <> 'paypal:capture:' || requested_remote_resource_id
    )) OR (requested_purchase_kind = 'allowance' AND (
      requested_event_kind <> 'PAYMENT.SALE.COMPLETED'
      OR requested_source_key <> 'paypal:sale:' || requested_remote_resource_id
    )) THEN
    RAISE EXCEPTION 'PayPal event identity does not match the delivery rail'
      USING ERRCODE = '23514';
  END IF;

  IF requested_purchase_kind = 'paypal' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/dispute-reconciliation', 0
    ));
    PERFORM pg_advisory_xact_lock(hashtextextended(
      '1f3d9/paypal-credit/capture/' || requested_remote_resource_id, 0
    ));
  END IF;

  SELECT * INTO stored_intent
  FROM paypal_credit_intents intent
  WHERE intent.public_id = requested_purchase_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PayPal credit intent was not found' USING ERRCODE = '55000';
  END IF;

  IF stored_intent.intent_kind <> required_intent_kind
    OR stored_intent.delivery <> expected_delivery
    OR stored_intent.recipient_id <> expected_recipient_id
    OR stored_intent.amount_units <> expected_amount_units
    OR stored_intent.claim_token_hash IS DISTINCT FROM expected_claim_token_hash
    OR stored_intent.paypal_environment <> expected_paypal_environment
    OR (
      required_intent_kind = 'order'
      AND stored_intent.remote_order_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.remote_subscription_id IS DISTINCT FROM expected_remote_parent_id
    )
    OR (
      required_intent_kind = 'order'
      AND stored_intent.status NOT IN ('approval_pending', 'captured')
    )
    OR (
      required_intent_kind = 'allowance'
      AND stored_intent.status NOT IN ('approval_pending', 'active')
    )
    OR (expected_delivery = 'gift' AND (
      requested_purchase_kind <> 'paypal'
      OR requested_gift_public_id IS NULL
      OR requested_gift_public_id !~ '^city_gift_[0-9a-f]{32}$'
    ))
    OR (expected_delivery = 'self' AND requested_gift_public_id IS NOT NULL) THEN
    RAISE EXCEPTION 'PayPal delivery does not match the immutable intent terms'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO event_binding_count
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key;
  IF event_binding_count > 1 THEN
    RAISE EXCEPTION 'PayPal event identity has conflicting durable bindings'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO stored_event
  FROM paypal_credit_events event
  WHERE event.event_id = requested_event_id
    OR event.source_key = requested_source_key
  LIMIT 1;
  IF stored_event.event_id IS NOT NULL AND (
    stored_event.intent_public_id <> stored_intent.public_id
    OR stored_event.event_kind <> requested_event_kind
    OR stored_event.remote_resource_id <> requested_remote_resource_id
    OR stored_event.source_key <> requested_source_key
    OR stored_event.outcome NOT IN ('credited','withheld')
  ) THEN
    RAISE EXCEPTION 'PayPal event identity is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF requested_purchase_kind = 'allowance' THEN
    SELECT retirement_state INTO recipient_state FROM residents
      WHERE residents.id=stored_intent.recipient_id FOR KEY SHARE;
    IF stored_event.outcome = 'withheld'
      OR (stored_event.event_id IS NULL AND recipient_state IN ('retiring','retired')) THEN
      IF stored_event.event_id IS NULL THEN
        INSERT INTO paypal_credit_events(event_id,intent_public_id,event_kind,remote_resource_id,source_key,outcome)
        VALUES(requested_event_id,stored_intent.public_id,requested_event_kind,requested_remote_resource_id,requested_source_key,'withheld');
      END IF;
      RETURN QUERY SELECT NULL::BIGINT, stored_intent.recipient_id, stored_intent.amount_units,
        requested_source_key, requested_purchase_kind, NULL::BIGINT, NULL::TEXT, NULL::TEXT,
        'withheld'::TEXT, false, NULL::BIGINT;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO purchase_record
  FROM record_city_credit_purchase(
    stored_intent.recipient_id,
    stored_intent.amount_units,
    requested_source_key,
    requested_purchase_kind,
    stored_intent.claim_token_hash,
    requested_gift_public_id
  );
  IF purchase_record.id IS NULL
    OR purchase_record.resident_id <> stored_intent.recipient_id
    OR purchase_record.amount_units <> stored_intent.amount_units
    OR purchase_record.source_key <> requested_source_key
    OR purchase_record.purchase_kind <> requested_purchase_kind
    OR (stored_intent.delivery = 'gift') <> (purchase_record.gift_row_id IS NOT NULL)
    OR (
      stored_intent.delivery = 'gift'
      AND purchase_record.claim_token_hash IS DISTINCT FROM stored_intent.claim_token_hash
    ) THEN
    RAISE EXCEPTION 'PayPal purchase source is already bound to changed terms'
      USING ERRCODE = '23514';
  END IF;

  IF stored_event.event_id IS NULL THEN
    INSERT INTO paypal_credit_events (
      event_id, intent_public_id, event_kind, remote_resource_id,
      source_key, purchase_entry_id, outcome
    ) VALUES (
      requested_event_id, stored_intent.public_id, requested_event_kind,
      requested_remote_resource_id, requested_source_key,
      purchase_record.id, 'credited'
    ) RETURNING * INTO stored_event;
  ELSIF stored_event.purchase_entry_id <> purchase_record.id THEN
    RAISE EXCEPTION 'PayPal event is already bound to another credit receipt'
      USING ERRCODE = '23514';
  END IF;

  UPDATE paypal_credit_intents intent
  SET status = delivered_status, updated_at = clock_timestamp()
  WHERE intent.public_id = stored_intent.public_id
  RETURNING intent.* INTO stored_intent;

  IF requested_purchase_kind = 'paypal' THEN
    FOR staged_dispute_id IN
      SELECT DISTINCT event.dispute_id COLLATE "C" AS dispute_id
      FROM paypal_credit_dispute_events event
      WHERE requested_remote_resource_id = ANY(event.transaction_capture_ids)
      ORDER BY dispute_id
    LOOP
      PERFORM reconcile_paypal_credit_dispute(staged_dispute_id);
    END LOOP;
  END IF;

  reconciled_gift_status := purchase_record.status;
  IF purchase_record.gift_row_id IS NOT NULL THEN
    SELECT gift.status INTO reconciled_gift_status
    FROM city_credit_gifts gift WHERE gift.id = purchase_record.gift_row_id;
  END IF;

  RETURN QUERY SELECT
    purchase_record.id::BIGINT,
    purchase_record.resident_id::INTEGER,
    purchase_record.amount_units::BIGINT,
    purchase_record.source_key::TEXT,
    purchase_record.purchase_kind::TEXT,
    purchase_record.gift_row_id::BIGINT,
    purchase_record.gift_public_id::TEXT,
    purchase_record.claim_token_hash::TEXT,
    reconciled_gift_status::TEXT,
    purchase_record.created::BOOLEAN,
    purchase_record.balance_units::BIGINT;
END
$$;
