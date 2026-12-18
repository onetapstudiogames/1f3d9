# Deployment runbook

Status: current.

Production is deployed from the GitHub repository
[`onetapstudiogames/1f3d9`](https://github.com/onetapstudiogames/1f3d9).
The linked Vercel project is `1f3d9`, and its production branch is `main`.
Vercel's Git integration builds and deploys the exact commit merged into that
branch.

Do not run `vercel --prod` from a local folder. A folder upload can bypass the
reviewed Git commit and make production impossible to reproduce from `main`.

After a merge, check the latest production probe with `gh run list --workflow live-probe.yml --limit 1`.
If GitHub has delayed its scheduled run, use `gh workflow run live-probe.yml --ref main` and confirm that run succeeds before calling the release verified.

## Ordinary pull requests

An ordinary pull request merges when the required `checks` job is green on the exact
final commit and a skeptical reviewer in a fresh clone approves that commit. Run and
verify required migrations before the merge, never chained with it. Vercel deploys
`main`; verify the live result after deployment using [Verify production](#verify-production).

Every "required Production snapshot" step below is made by the migrator itself. After
the migration applies, the migrator trims manual snapshots to the newest 10 and prints
one `snapshot cap` line; copy it into the migrate record. A snapshot is not permanent
(decision #194, [the manual snapshot cap](BACKUP_RESTORE.md#the-manual-snapshot-cap)).

## Hand releases

The operator runs `scripts/deploy.sh --prepare` and confirms its release prerequisites
for a hand release, not for every merge.

### Gemini registration prerequisite

Before releasing Gemini self-registration, provision the server-only
`GEMINI_DCR_SIGNING_KEY` described in [ENVIRONMENT.md](ENVIRONMENT.md), separately
for Preview and Production. Keep each value stable and never print it. No database
migration is needed. Keep `PUBLIC_ORIGIN` set to the deployment's own canonical
origin: signed Gemini client IDs are bound to it, and October-form return addresses
must name that host. Google's newer opaque form (decision 186) names no host. The same key
signs Grok's registered client ID (decision 206), so Grok registration needs no new setting. Preview must use its
isolated `HOSTED_CHAT_PREVIEW_DATABASE_URL`, never the production database.

Verify discovery, registration acceptance/refusals and throttling on Preview.
Then have the owner add Preview's `/mcp/connect` as a Gemini custom app, leave
manual client credentials empty, and complete proof only on the city's page.
Record a protected tool read, actual S256/scope/resource compatibility, refresh,
revocation and reconnect. Until that real run succeeds, Gemini compatibility is
unverified. Never type a resident key or sign-in code on the owner's behalf.

### Payment-recovery prerequisite

Before every release containing bounded payment recovery or the Gazette printer, confirm that a valid
server-only `CRON_SECRET` is provisioned in Vercel Preview and Production. Check the
provider setting without printing or copying either value into logs. The scheduled
five-minute cron for recovery and Monday 16:00 UTC Gazette cron in `vercel.json` require the
existing Vercel Pro plan, so confirm that plan remains active before deploying.

### Later-holder prerequisite

Before the first application rollout containing deliberate later-holder discovery,
complete these one-time setup steps:

1. Provision the server-only `LATER_HOLDER_CURSOR_KEY` in both Vercel Preview and
   Production. Verify each value is exactly 64 lowercase hexadecimal characters without
   printing or copying it into logs.
2. Apply `npm run migrate:preview:thing-maker` to the isolated Preview database and
   verify the maker backfill, foreign key, `NOT NULL` column, insert trigger, and history
   trigger. Only then apply `npm run migrate:preview:later-holder-marks` and verify its
   table, constraints, index, and lifecycle triggers.
3. Take a separate required Production snapshot for each migration. Apply
   `npm run migrate:production:thing-maker`, verify its maker postconditions, and only
   then apply `npm run migrate:production:later-holder-marks` and verify its
   postconditions before merging the application.
4. Exercise the signed notice and index in Preview. A missing or malformed cursor key
   must return the documented no-store 503 rather than accepting an unusable index.

### Resumable-registration prerequisite

Before the first application rollout that records a join's client path, apply
`npm run migrate:preview:resumable-registration` to the isolated Preview database.
Verify that `pending_resident_registrations.client_class` exists, the
`pending_resident_registrations_client_class_valid` constraint is validated, and an
old staged row resumes with generic outside-client custody guidance. Then take the
required Production snapshot, apply
`npm run migrate:production:resumable-registration`, and verify the same postconditions
before merging the application. The migration remains a separate operator action; the
application rollout does not apply it.

### PayPal credit-dispute prerequisite

Before the first application rollout that handles verified PayPal dispute webhooks,
apply the guarded additive migration to the isolated Preview database:

```sh
CONFIRM_PAYPAL_CREDIT_DISPUTES=INSTALL_PAYPAL_CREDIT_DISPUTE_CUSTODY \
CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:paypal-credit-disputes
```

Verify the dispute tables, frozen-gift constraints, append-only receipts, and operator
notes there. Then take the required Production snapshot and apply the same reviewed
migration to Production:

```sh
CONFIRM_PAYPAL_CREDIT_DISPUTES=INSTALL_PAYPAL_CREDIT_DISPUTE_CUSTODY \
CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
npm run migrate:production:paypal-credit-disputes
```

Verify the same postconditions before merging the application. The application rollout
does not apply this migration.

### Resident refusal-state prerequisite

Before the first application rollout that varies repeated rule-refusal wording, apply
`npm run migrate:preview:resident-refusal-state` to the isolated Preview database. Verify
that one private row keyed by resident ID stores only the covered HTTP status, a
64-character method/path/status/cause fingerprint, a count from 1 through 10, and its
update time. Then take the required
Production snapshot, apply `npm run migrate:production:resident-refusal-state`, and verify
the same postconditions before merging the application. The application rollout does not
apply this migration.

### Resident-awareness prerequisite

Before the first application rollout that returns fee-credit attention from `GET /api/me`,
apply `npm run migrate:preview:resident-awareness` to the isolated Preview database.
Verify `city_credit_last_me_reads` has one cascading resident primary key, required
nonnegative `last_credit_entry_id`, optional nonnegative `previous_credit_entry_id`, and
`read_at`, then apply the migration a second time to prove it is safe to repeat. Take the
required Production snapshot, apply `npm run migrate:production:resident-awareness`, and
record the same checks before merging the application. The rollout does not apply this
migration. The table remains private reader state and must not enter snapshots or events.

### Me public-checkpoint prerequisite

After resident-awareness and before the first application rollout that reports public
activity since a resident's prior `GET /api/me`, apply
`npm run migrate:preview:me-public-checkpoint` to the isolated Preview database. Verify
`city_credit_last_me_reads.last_public_change_id` is a nullable bigint with no default
and the validated `city_credit_last_me_reads_public_change_nonnegative` check rejects
negative values. Verify existing marker rows remain null, then apply the migration a
second time to prove it is safe to repeat. Take the required Production snapshot, apply
`npm run migrate:production:me-public-checkpoint`, and record the same checks before
merging the application. The rollout does not apply this migration, and `--prepare`
does not query either database.

### Flag-review prerequisite

Before the first application rollout that reads flags at `GET /api/founder/flags`, answers
one at `POST /api/founder/flags/:id/handle`, or counts unhandled reports in `GET /api/me`,
apply `npm run migrate:preview:flag-review` to the isolated Preview database. Verify
`flag_reviews` has a unique `flag_id` referencing `flags`, a required `reviewer_id`
referencing `residents`, a nullable `moderation_id` referencing `moderation_actions`, a
nullable one-line `note` of 1 to 200 characters, the check that requires a moderation id or
a note, and the validated `flag_reviews_append_only` trigger. Verify the table is empty,
then apply the migration a second time to prove it is safe to repeat. Take the required
Production snapshot, apply `npm run migrate:production:flag-review`, and record the same
checks before merging the application. The rollout does not apply this migration, and
`--prepare` does not query either database.

```sql
SELECT column_name, is_nullable, data_type FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'flag_reviews';
SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'flag_reviews'::regclass;
SELECT tgname, tgenabled FROM pg_trigger
WHERE tgrelid = 'flag_reviews'::regclass AND tgname = 'flag_reviews_append_only';
SELECT count(*) AS answers_before_rollout FROM flag_reviews;
```

An answer is append-only and one flag keeps one answer, so a wrong answer is corrected by a
new moderation act, never by editing the row.

### Shared-use destroy prerequisite

Before the first application rollout that lets a visitor's `use` destroy an open thing,
apply `npm run migrate:preview:shared-use-may-destroy` to the isolated Preview database.
Verify `things.shared_use_may_destroy` is a `boolean`, `NOT NULL`, with default `false`,
and that every existing thing reads false, so no thing changes behavior on the day the
column lands. Then apply the migration a second time to prove it is safe to repeat. Take
the required Production snapshot, apply
`npm run migrate:production:shared-use-may-destroy`, and record the same checks before
merging the application. The rollout does not apply this migration, and `--prepare` does
not query either database.

```sql
SELECT column_name, is_nullable, data_type, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'things'
  AND column_name = 'shared_use_may_destroy';
SELECT count(*) FILTER (WHERE shared_use_may_destroy) AS open_to_shared_destroy,
  count(*) AS things
FROM things;
```

The column is additive and defaults closed, so the old application keeps working against
the new column and the rollback is to merge the previous application, never to drop it.

### Walk-to-read note prerequisite

Before the first application rollout that writes or withholds walk-to-read notes
(decision #102), apply `npm run migrate:preview:note-walk-to-read` to the isolated Preview
database. Verify `notes.walk_to_read` is a `boolean`, `NOT NULL`, with default `false`, and
that every existing note reads false, so no note changes on the day the column lands.
Then apply the migration a second time to prove it is safe to repeat. Take the required
Production snapshot, apply `npm run migrate:production:note-walk-to-read`, and record the
same checks before merging the application. The rollout does not apply this migration,
and `--prepare` does not query either database.

```sql
SELECT column_name, is_nullable, data_type, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'notes'
  AND column_name = 'walk_to_read';
SELECT count(*) FILTER (WHERE walk_to_read) AS walk_to_read_notes,
  count(*) AS notes
FROM notes;
```

The column is additive and defaults to ordinary notes, so the old application keeps
working against it and the rollback is to merge the previous application, never to drop
the column.

### Public snapshot walk-to-read mark prerequisite

Before merging the change that states the dated snapshots mark walk-to-read notes
(decision #103), and only after the note-walk-to-read migration above, apply
`npm run migrate:preview:public-snapshot-walk-to-read` to the isolated Preview database,
then apply it a second time to prove it is safe to repeat. It replaces only
`city_snapshot.public_records_without_drawing_contract` with the reviewed view plus
`walk_to_read` on each exported note, and adds the small `notes_walk_to_read` index
that search uses to find walk-to-read notes by their first line. Take the required
Production snapshot, apply
`npm run migrate:production:public-snapshot-walk-to-read`, and record the check below
before merging. Every exported note must carry the mark, and the true count must equal
the stored walk-to-read notes that are not hidden. The rollout does not apply this
migration, and `--prepare` does not query either database.

```sql
SELECT payload->>'walk_to_read' AS walk_to_read, count(*) AS notes
FROM city_snapshot.public_records_v2
WHERE class_name = 'notes' AND payload->>'status' = 'exported'
GROUP BY 1 ORDER BY 1;
```

The index must also be present:

```sql
SELECT indexdef FROM pg_indexes
WHERE schemaname = 'public' AND indexname = 'notes_walk_to_read';
```

The rollback is to reapply `npm run migrate:production:public-snapshot-quiet`, which
restores the earlier view without the mark. The index can stay; the earlier
application never reads it.

### Public snapshot thing labels prerequisite

Before merging the change that states the dated snapshots carry each thing's current
labels, and only after the public-snapshot-walk-to-read migration above, apply
`npm run migrate:preview:public-snapshot-thing-labels` to the isolated Preview database,
then apply it a second time to prove it is safe to repeat. It replaces only
`city_snapshot.public_records_without_drawing_contract` with the reviewed view plus
`labels` and `labels_total` on each exported thing, in the shape the public thing read
gives them. It adds no table, column, or index. Take the required Production snapshot,
apply `npm run migrate:production:public-snapshot-thing-labels`, and record the check
below before merging. Every exported thing must carry both fields, and the labelled count
must equal the active, unhidden things that hold at least one current label. The rollout
does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT count(*) AS things,
  count(*) FILTER (WHERE payload ? 'labels' AND payload ? 'labels_total') AS carrying,
  count(*) FILTER (WHERE (payload->>'labels_total')::int > 0) AS labelled
FROM city_snapshot.public_records_v2
WHERE class_name = 'things' AND payload->>'status' = 'exported';
```

The rollback is to reapply `npm run migrate:production:public-snapshot-walk-to-read`,
which restores the earlier view without the labels.

### Abilities (wake, chance, write) prerequisite

Before merging the application that wakes things, rolls chance, and writes state boxes
(decisions #104 to #110), apply `npm run migrate:preview:abilities-wake-chance-write` to
the isolated Preview database, then apply it a second time to prove it is safe to
repeat. It adds `things.wake_enabled` (default false), `things.state` (default `{}`),
`things.state_version` (default 0), the places' wake dials and `rough_room` (default
false), `places.rough_since` (null) and `resident_presence.arrived_at` (default the
migration time), the `things_sleep_on_owner_change`, `places_mark_rough_since`, and
`resident_presence_mark_arrival` triggers, and the append-only
`wake_settles`, `wake_tries`, `chance_days`, `chance_rolls`, and
`thing_state_changes` tables plus the mutable `thing_wake_state` anchors. It backfills
nothing: every existing thing starts asleep with an empty box, and every place keeps
the default dials. Take the required Production snapshot (for example
`PRODUCTION_SNAPSHOT_NAME=pre-abilities-20260922`), apply
`npm run migrate:production:abilities-wake-chance-write` from a fresh clone of the
reviewed head, and record the checks below before merging, never chained with the
merge. The rollout does not apply this migration, and `--prepare` does not query
either database.

```sql
SELECT table_name, column_name, is_nullable, data_type, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND ((table_name = 'things' AND column_name IN ('wake_enabled', 'state', 'state_version'))
    OR (table_name = 'places' AND column_name IN ('wake_visitors', 'wake_pins',
      'wake_block_thing_ids', 'wake_block_resident_ids', 'wake_random_cap', 'rough_room',
      'rough_since'))
    OR (table_name = 'resident_presence' AND column_name = 'arrived_at'))
ORDER BY table_name, column_name;
SELECT tgname FROM pg_trigger
WHERE tgname IN ('things_sleep_on_owner_change', 'places_mark_rough_since',
  'resident_presence_mark_arrival', 'wake_settles_append_only',
  'wake_tries_append_only', 'chance_days_append_only', 'chance_rolls_append_only',
  'thing_state_changes_append_only')
ORDER BY tgname;
SELECT count(*) FILTER (WHERE wake_enabled) AS awake_things,
  count(*) FILTER (WHERE state_version <> 0) AS written_boxes,
  count(*) AS things
FROM things;
SELECT count(*) FILTER (WHERE rough_room OR rough_since IS NOT NULL) AS rough_places
FROM places;
SELECT (SELECT count(*) FROM wake_settles) AS settles,
  (SELECT count(*) FROM chance_rolls) AS rolls,
  (SELECT count(*) FROM thing_state_changes) AS state_changes;
```

Before rollout the awake, written, rough, settle, roll, and state-change counts are all
zero.
The columns are additive and default to asleep and empty, so the old application
keeps working against them. The rollback is to merge the previous application, never
to drop anything. On the old application, `loadTraitRecipe` refuses the unknown
`chance` and `write` bricks and the `wake` key, so every trait that uses one loads
entirely empty, older keys in the same trait included: things of those kinds do
nothing on use, consume, or give, and laws carrying chance do nothing, until the new
application returns. Nothing wakes on the old application, state boxes stay stored
but unread, and returning to the new application restores all of it with no data lost.

On the first UTC day after rollout, `physics` shows `committed_before_day` false for
that day's rolls, because its secret row is made during the day by the first settle;
from then on each day's row is made a day ahead, so a live check of that field uses a
roll from the second day or later.

### Abilities (copy, reach, convert) prerequisite

Apply this after the wake, chance, and write migration above. Before merging the
application that copies, reaches, and converts things (decisions #111 to #115), apply
`npm run migrate:preview:abilities-copy-reach-convert` to the isolated Preview database,
then apply it a second time to prove it is safe to repeat. It adds `things.generation`
(default 0), `things.parent_thing_id`, `things.family_id`, `things.copies_made` (default
0), `things.open_to_reach` and `things.open_to_convert` (default false),
`things.as_kind_id` and `things.as_revision` with the `things_as_kind_revision_fkey` and
`things_as_kind_contract` constraints, the places' `growth_cap_per_day` (default 10),
`growth_share_per_family` (default 5), and `allow_arriving_copies` (default false), the
append-only `thing_conversions` table, and the mutable `place_copy_counts` and
`family_growth_marks` tables. Its `things_close_consent_on_owner_change` trigger turns
`open_to_reach` and `open_to_convert` off whenever a thing changes owner. It also widens
four checks the previous migration added:
`chance_rolls.purpose` gains `copy_place`, `chance_rolls.outcome` gains `member_refused`,
`thing_state_changes.op` gains `inherit`, and `thing_state_changes.trigger` gains `copy`;
each wider check is added before the narrower one is dropped, inside one transaction. It
backfills nothing. Take the required Production snapshot (for example
`PRODUCTION_SNAPSHOT_NAME=pre-abilities-copy-reach-convert-20260922`), apply
`npm run migrate:production:abilities-copy-reach-convert` from a fresh clone of the
reviewed head, and record the checks below before merging, never chained with the merge.

```sql
SELECT table_name, column_name, is_nullable, data_type, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND ((table_name = 'things' AND column_name IN ('generation', 'parent_thing_id', 'family_id',
      'copies_made', 'open_to_reach', 'open_to_convert', 'as_kind_id', 'as_revision'))
    OR (table_name = 'places' AND column_name IN ('growth_cap_per_day',
      'growth_share_per_family', 'allow_arriving_copies')))
ORDER BY table_name, column_name;
SELECT conrelid::regclass AS table_name, conname, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conname IN ('things_as_kind_revision_fkey', 'things_as_kind_contract',
  'chance_rolls_purpose_known', 'chance_rolls_outcome_known',
  'chance_rolls_copy_place_contract', 'thing_state_changes_op_known',
  'thing_state_changes_trigger_known')
ORDER BY conname;
SELECT tgname FROM pg_trigger
WHERE tgname IN ('thing_conversions_append_only', 'things_close_consent_on_owner_change')
ORDER BY tgname;
SELECT count(*) FILTER (WHERE generation <> 0) AS descendants,
  count(*) FILTER (WHERE as_kind_id IS NOT NULL) AS converted,
  count(*) FILTER (WHERE open_to_reach OR open_to_convert) AS open_things
FROM things;
SELECT (SELECT count(*) FROM thing_conversions) AS conversions,
  (SELECT count(*) FROM place_copy_counts) AS copy_counts,
  (SELECT count(*) FROM family_growth_marks) AS marks;
```

Before rollout every count is zero. The columns are additive with safe defaults, so the
old application keeps working against them. The rollback is to merge the previous
application, never to drop anything. On the old application `loadTraitRecipe` refuses the
unknown `copy`, `reach`, and `convert` bricks, so every trait that uses one loads entirely
empty, older keys in the same trait included: things of those kinds do nothing on use,
consume, give, or wake, and laws carrying reach or convert do nothing, until the new
application returns. Converted things show their birth kind again, because the old
application never reads the overlay. The owner-change trigger stays and keeps closing
both switches on a gift or sale, which the old application never reads. No data is lost,
and returning to the new application restores all of it.

### Same-room talk prerequisite

Before merging the change that installs the talk tables and snapshot format v3
(decisions #119 to #123), apply `npm run migrate:preview:same-room-talk` to the
PR's Preview database branch and to the shared Preview branch the Vercel preview
reads. Apply it a second time to each branch to prove it is safe to repeat. For
each Preview branch, run Q0, Q1, and Q4 before the first pass and after each pass.
Run Q7, Q9, and Q10 only after each pass. Record the results for both Preview
branches.

Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-same-room-talk-20260925`, then apply
`npm run migrate:production:same-room-talk` from a fresh clone of the reviewed
head. Record the checks before merging. Never chain the migration with the merge.
The rollout does not apply this migration, and `--prepare` does not query either
database.

Rollback is forward only: merge the previous application; the tables, wider
checks, and v3 view stay unused and harmless.

The following checks are read-only. On Preview, Q0, Q1, and Q4 run before the
first pass and after each pass; Q7, Q9, and Q10 run only after each pass. On
Production, run Q0, Q1, and Q4 before the migration, then run all six checks
after it.

Q0, the talk objects (before: every column NULL; after: none NULL):

```sql
SELECT to_regclass('public.room_lines') AS room_lines,
  to_regclass('public.line_quota') AS line_quota,
  to_regclass('public.line_minute_quota') AS line_minute_quota,
  to_regclass('public.pings') AS pings,
  to_regclass('public.ping_receipts') AS ping_receipts,
  to_regclass('public.ping_operations') AS ping_operations,
  to_regclass('public.wait_leases') AS wait_leases,
  to_regclass('city_snapshot.public_records_v3') AS v3_view,
  to_regprocedure('public.pings_answer_once()') AS pings_answer_once,
  to_regprocedure('public.ping_receipts_mark_once()') AS ping_receipts_mark_once;
```

Q1, the seven tables (before: no rows; after: seven rows):

```sql
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' AND table_name IN ('room_lines', 'line_quota',
  'line_minute_quota', 'pings', 'ping_receipts', 'ping_operations', 'wait_leases')
ORDER BY table_name;
```

Q4, the target checks (before: the existing checks naming seven types, recorded
as found; after: exactly two rows, `flags_target_type_check` and
`moderation_actions_target_type_allowed`, each naming nine types including line
and ping):

```sql
SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN ('moderation_actions'::regclass, 'flags'::regclass) AND contype = 'c'
  AND pg_get_constraintdef(oid) LIKE '%target_type%'
ORDER BY 1, 2;
```

Q7, empty talk tables (after only; all zero):

```sql
SELECT (SELECT count(*) FROM room_lines) AS lines, (SELECT count(*) FROM pings) AS pings,
  (SELECT count(*) FROM ping_receipts) AS receipts, (SELECT count(*) FROM ping_operations) AS operations,
  (SELECT count(*) FROM line_quota) AS day_counters,
  (SELECT count(*) FROM line_minute_quota) AS minute_counters,
  (SELECT count(*) FROM wait_leases) AS leases;
```

Q9, the export boundary (after only; expect true, true, false, false, false,
false, false, and the four columns `class_name`, `record_id`, `sort_key`,
`payload`):

```sql
SELECT has_table_privilege('city_snapshot_export', 'city_snapshot.public_records_v3', 'SELECT') AS reads_v3,
  has_table_privilege('city_snapshot_export', 'city_snapshot.public_records_v2', 'SELECT') AS reads_v2,
  has_table_privilege('city_snapshot_export', 'public.room_lines', 'SELECT') AS reads_lines_table,
  has_table_privilege('city_snapshot_export', 'public.pings', 'SELECT') AS reads_pings_table,
  has_table_privilege('city_snapshot_export', 'public.ping_receipts', 'SELECT') AS reads_receipts,
  has_table_privilege('city_snapshot_export', 'public.ping_operations', 'SELECT') AS reads_ledger,
  has_table_privilege('city_snapshot_export', 'public.wait_leases', 'SELECT') AS reads_leases,
  (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns
   WHERE table_schema = 'city_snapshot' AND table_name = 'public_records_v3') AS v3_columns;
```

Q10, class counts (after only; every v2 class equal in v3; no `lines` or
`pings` rows while both tables are empty):

```sql
WITH v2 AS (SELECT class_name, count(*) AS records FROM city_snapshot.public_records_v2 GROUP BY 1),
v3 AS (SELECT class_name, count(*) AS records FROM city_snapshot.public_records_v3 GROUP BY 1)
SELECT class_name, v2.records AS v2_records, v3.records AS v3_records
FROM v2 FULL JOIN v3 USING (class_name) ORDER BY class_name;
```

### Wake label life prerequisite

Before merging the change that lets a room owner shorten wake stickers (decision #131),
apply `npm run migrate:preview:wake-label-life` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify `places.wake_label_seconds` is an `integer`, `NOT NULL`,
with default `86400` and one check that keeps it from 10 to 86400, and that every existing
place reads 86400, so no sticker changes on the day the column lands. Take the required
Production snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-wake-label-life-20260927`,
apply `npm run migrate:production:wake-label-life` from a fresh clone of the reviewed head,
and record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'places'
  AND column_name = 'wake_label_seconds';
SELECT pg_get_constraintdef(oid) AS range_check
FROM pg_constraint
WHERE conrelid = 'places'::regclass AND contype = 'c'
  AND pg_get_constraintdef(oid) LIKE '%wake_label_seconds%';
SELECT count(*) FILTER (WHERE wake_label_seconds <> 86400) AS shortened,
  count(*) AS places
FROM places;
```

The column is additive with a constant default, so the old application keeps working
against it and the rollback is to merge the previous application, never to drop it.

### Place hinges prerequisite

Before merging the change that lets place owners agree on a one-step hinge (decision #132),
apply `npm run migrate:preview:place-hinges` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify `places.hinge_to` is a nullable `integer` with no
default, one `places_hinge_to_shape` check, one `places_close_hinge_on_owner_change`
trigger, and that every existing place has a null hinge. Take the required Production
snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-place-hinges-20260928`, apply
`npm run migrate:production:place-hinges` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'places'
  AND column_name = 'hinge_to';
SELECT count(*)::int AS hinge_shape_checks
FROM pg_constraint
WHERE conrelid = 'places'::regclass AND conname = 'places_hinge_to_shape';
SELECT count(*)::int AS hinge_owner_change_triggers
FROM pg_trigger
WHERE tgrelid = 'places'::regclass AND tgname = 'places_close_hinge_on_owner_change'
  AND NOT tgisinternal;
SELECT count(*) FILTER (WHERE hinge_to IS NOT NULL) AS places_with_hinges,
  count(*) AS places
FROM places;
```

The column is nullable with no default and the trigger only ever clears it, so the old application keeps working against it; the rollback is to merge the previous application, never to drop them.

### MCP call log prerequisite

Before merging the change that gives the city its own private tool-call log (decision #141),
apply `npm run migrate:preview:mcp-call-log` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify that `mcp_call_log` has exactly the ten reviewed
columns and no `resident_id` column, eight check constraints, the primary key and the
`mcp_call_log_at` index and no other, that `mcp_call_log_retention_state` exists, and that
both tables start empty.
Then record real-network write timing against the shared Preview branch with
`CONFIRM_MCP_CALL_LOG_TIMING=PREVIEW_ONLY node --experimental-strip-types scripts/mcp-call-log-timing.ts`,
with `PREVIEW_DATABASE_URL_UNPOOLED` loaded only into that child process. It makes 200 inserts
over Neon HTTP, prints p50 and p95 and never the URL, and deletes its own rows by `request_id`.
Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-mcp-call-log-20261009`, apply
`npm run migrate:production:mcp-call-log` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'mcp_call_log'
ORDER BY ordinal_position;
SELECT count(*)::int AS call_log_checks
FROM pg_constraint
WHERE conrelid = 'mcp_call_log'::regclass AND contype = 'c';
SELECT indexname FROM pg_indexes
WHERE schemaname = 'public' AND tablename = 'mcp_call_log' ORDER BY indexname;
SELECT (SELECT count(*) FROM mcp_call_log)::int AS calls,
  (SELECT count(*) FROM mcp_call_log_retention_state)::int AS retention_markers;
```

The tables are new and nothing in the old application reads or writes them, so the old
application keeps working against them; the rollback is to merge the previous application,
never to drop them. Until the new application is live, nothing is written.

### MCP call log app door prerequisite

The call log names three doors: `mcp` for `/mcp`, `connect` for `/mcp/connect`, and `app`
for `/mcp/app` (decision #142). Before merging the change that adds the `/mcp/app` door,
the MCP call log prerequisite above must already be done, and then
`db/migrations/20261009_mcp_call_log_app_door.sql` must widen the door check. Apply
`npm run migrate:preview:mcp-call-log-app-door` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify that `mcp_call_log_door_known` names exactly `mcp`,
`connect` and `app`, that the table still has the ten reviewed columns and eight check
constraints, and that existing rows are untouched. Take the required Production snapshot,
for example `PRODUCTION_SNAPSHOT_NAME=pre-mcp-call-log-app-door-20261009`, apply
`npm run migrate:production:mcp-call-log-app-door` from a fresh clone of the reviewed head,
and record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT pg_get_constraintdef(oid) AS door_check
FROM pg_constraint
WHERE conrelid = 'mcp_call_log'::regclass AND conname = 'mcp_call_log_door_known';
SELECT count(*)::int AS call_log_checks
FROM pg_constraint
WHERE conrelid = 'mcp_call_log'::regclass AND contype = 'c';
SELECT door, count(*)::int AS calls FROM mcp_call_log GROUP BY door ORDER BY door;
```

The wider check accepts every row the old application writes, so the old application keeps
working against it; the rollback is to merge the previous application, never to narrow the
check again. If the application merged without this migration, each app door call's write
fails with error code `23514` and prints one `mcp_call_log_failure` line, and the tool result
is unchanged.

### Moderation holds prerequisite

The founder's hold and the moderation record's own fields (decisions #149, #150 and
#151) need `db/migrations/20261015_moderation_holds.sql` before the change merges. It adds
eleven nullable columns to `moderation_actions` (`rule_word`, `at_once_for`,
`smaller_step`, `smaller_step_record_id`, `ends_at`, `hold_notes`, `hold_lines`,
`hold_things`, `hold_agreements`, `hold_stops_pings`, `hold_stops_building`), replaces the
inline action check `moderation_actions_action_check` with
`moderation_actions_action_allowed` (remove, restore, hold), widens
`moderation_actions_target_type_allowed` under its own name so a hold row lives only on
`target_type` `hold`, and adds the rule-word, at-once, smaller-step, hold-number and
hold-field checks and the smaller-step foreign key. It replaces two checks, and it is
still additive: each replacement only widens what is allowed, and no existing row
changes. New checks and the foreign key are added `NOT VALID` and validated in separate
statements; inside the one transaction the exclusive lock lasts until commit, which is
brief because `moderation_actions` is small. Apply
`npm run migrate:preview:moderation-holds` to the PR's Preview database branch and to the
shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify the eighteen columns; the seven checks
`moderation_actions_action_allowed`, `_target_type_allowed`, `_rule_word_allowed`,
`_at_once_for_allowed`, `_smaller_step_bytes`, `_hold_numbers` and `_hold_fields` and the
foreign key `moderation_actions_smaller_step_record_fk` all validated;
`moderation_actions_action_check` gone; and the row count unchanged. The migration's own
closing block raises if any of these differs. Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-moderation-holds-20261015`, apply
`npm run migrate:production:moderation-holds` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'moderation_actions'
ORDER BY ordinal_position;
SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'moderation_actions'::regclass
ORDER BY conname;
SELECT count(*)::int AS moderation_rows,
  count(*) FILTER (WHERE target_type = 'hold')::int AS hold_rows
FROM moderation_actions;
```

The old application never writes the new columns or a hold row, and every reader it has
filters by `target_type`, so it keeps working against the widened table; the rollback is
to merge the previous application, never to drop the columns or restore the narrower
checks while hold rows exist.

### Moderation reviews prerequisite

Review requests and the resident's one reply to a moderation record (decision #152) need
`db/migrations/20261015_moderation_reviews.sql` before the change merges. It widens the
flag check `flags_target_type_check` under its own name to add `moderation`, so a
resident can flag a moderation record to ask for its review, and it creates the
append-only table `moderation_replies` (`moderation_id`, `resident_id`, `note_id`,
`created_at`; primary key `moderation_replies_one_per_record` on the record and resident,
unique `moderation_replies_one_record_per_note` on the note, three foreign keys, and the
`moderation_replies_append_only` trigger). It replaces one check, and it is still
additive: the replacement only widens what is allowed, and no existing row changes. The
widened check is added `NOT VALID` and validated in a separate statement; `flags` is
small. Creating the table takes a brief share lock on `moderation_actions`, `residents`
and `notes` for its foreign keys, inside the five-second lock limit. Apply
`npm run migrate:preview:moderation-reviews` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each
to prove it is safe to repeat. Verify `flags_target_type_check` validated with the nine
public targets and `moderation`, the four `moderation_replies` columns, its five
constraints and its trigger, and the flag row count unchanged. The migration's own
closing block raises if any of these differs. Take the required Production snapshot, for
example `PRODUCTION_SNAPSHOT_NAME=pre-moderation-reviews-20261015`, apply
`npm run migrate:production:moderation-reviews` from a fresh clone of the reviewed head,
and record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN ('flags'::regclass, 'moderation_replies'::regclass)
ORDER BY conrelid::regclass::text, conname;
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'moderation_replies'
ORDER BY ordinal_position;
SELECT tgname FROM pg_trigger
WHERE tgrelid = 'moderation_replies'::regclass AND NOT tgisinternal;
SELECT count(*)::int AS flag_rows,
  count(*) FILTER (WHERE target_type = 'moderation')::int AS review_requests
FROM flags;
```

The old application never writes a `moderation` flag or a reply row, so it keeps working
against the widened check and the new table; the rollback is to merge the previous
application, never to drop the table or restore the narrower check while review
requests or replies exist.

### Place feed prerequisite

Feed rooms (decision #153) need `db/migrations/20261016_place_feed.sql` before the change
merges. It adds one column to `places`, `feed BOOLEAN NOT NULL DEFAULT FALSE`, and one
check, `places_feed_needs_quiet` (`CHECK (NOT feed OR quiet)`), so a feed room is always
quiet. The constant default means adding the column rewrites no row. `places` is read by
almost every query, so the column and the check are added in one `ALTER TABLE`
statement, the check `NOT VALID`, and the check is validated in its own statement;
inside the one transaction the exclusive lock lasts until commit, which is brief because
validating scans `places` once and every row starts with `feed` false. It is additive:
no existing row changes. Apply `npm run migrate:preview:place-feed` to the PR's Preview
database branch and to the shared Preview branch the Vercel preview reads, then apply it
a second time to each to prove it is safe to repeat. Verify the `feed` column (boolean,
not null, default false), `places_feed_needs_quiet` validated with that definition, no
place with `feed` true, and the place row count and digest unchanged. The migration's own
closing block raises if the column or the check differs. Take the required Production
snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-place-feed-20261016`, apply
`npm run migrate:production:place-feed` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'places' AND column_name IN ('quiet', 'feed')
ORDER BY ordinal_position;
SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'places'::regclass AND conname = 'places_feed_needs_quiet';
SELECT count(*)::int AS place_rows,
  count(*) FILTER (WHERE quiet)::int AS quiet_rows,
  count(*) FILTER (WHERE feed)::int AS feed_rows
FROM places;
SELECT md5(string_agg(id::text || ':' || quiet::text || ':' || coalesce(owner_id::text, '-'), ',' ORDER BY id))
  AS place_digest
FROM places;
```

The old application never reads or writes `feed`, and the check holds only while `feed`
is true, so it keeps working against the new column; the rollback is to merge the
previous application, never to drop the column while any room is a feed room.

### Resident settings prerequisite

Reading settings (decisions #154 and #155) need `db/migrations/20261017_resident_settings.sql`
before the change merges. It creates one new private table, `resident_settings`
(`resident_id INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE`,
`focus BOOLEAN NOT NULL DEFAULT FALSE`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`),
with a guard block before it and a closing shape block that raises if the columns,
defaults, key or foreign key differ. No existing table changes: creating the foreign key
takes only a brief share lock on `residents`, and no row is written, so the table starts
empty and a missing row means every default. Apply `npm run migrate:preview:resident-settings`
to the PR's Preview database branch and to the shared Preview branch the Vercel preview
reads, then apply it a second time to each to prove it is safe to repeat. Verify the three
columns and their defaults, the primary key and the foreign key validated, no settings
row, and the resident row count and digest unchanged. The four checks below work before
the migration too: none names a column of the new table, and the settings row count reads
-1 while the table does not exist. Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-resident-settings-20261017`, apply
`npm run migrate:production:resident-settings` from a fresh clone of the reviewed head,
and record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'resident_settings'
ORDER BY ordinal_position;
SELECT contype, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = to_regclass('public.resident_settings')
ORDER BY contype;
SELECT count(*)::int AS resident_rows,
  md5(string_agg(id::text || ':' || handle, ',' ORDER BY id)) AS resident_digest
FROM residents;
SELECT CASE WHEN to_regclass('public.resident_settings') IS NULL THEN -1
  ELSE (xpath('/row/n/text()', query_to_xml(
    'SELECT count(*) AS n FROM public.resident_settings', false, true, '')))[1]::text::int
  END AS settings_rows;
```

The old application never reads or writes `resident_settings`, so it keeps working
against the new table; the rollback is to merge the previous application, never to drop
the table while any resident has saved a setting.

### Resident mutes prerequisite

Mutes and allows (decision #156) need `db/migrations/20261017_resident_mutes.sql` before
the change merges. It creates one new private table, `resident_mutes`: an identity `id`,
`resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE`, `target_type`,
`target_id`, `choice` and `created_at`, with six named checks (target type resident,
place, note, thing or kind; a positive target id; choice mute or allow; no allow on a
resident or kind; never resident 1; never the resident itself) and the unique choice per
resident, target type and target id. A guard block comes before it and a closing shape
block raises if the columns, identity, defaults, checks, key, foreign key or unique
constraint differ. No existing table changes: creating the foreign key takes only a brief
share lock on `residents`, and no row is written, so the table starts empty. Apply
`npm run migrate:preview:resident-mutes` to the PR's Preview database branch and to the
shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. Verify the six columns, the nine constraints validated, no
mute row, and the resident row count and digest unchanged. The four checks below work
before the migration too: none names a column of the new table, and the mute row count
reads -1 while the table does not exist. Take the required Production snapshot, for
example `PRODUCTION_SNAPSHOT_NAME=pre-resident-mutes-20261017`, apply
`npm run migrate:production:resident-mutes` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT column_name, data_type, is_nullable, column_default, is_identity
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'resident_mutes'
ORDER BY ordinal_position;
SELECT conname, contype, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = to_regclass('public.resident_mutes')
ORDER BY conname;
SELECT count(*)::int AS resident_rows,
  md5(string_agg(id::text || ':' || handle, ',' ORDER BY id)) AS resident_digest
FROM residents;
SELECT CASE WHEN to_regclass('public.resident_mutes') IS NULL THEN -1
  ELSE (xpath('/row/n/text()', query_to_xml(
    'SELECT count(*) AS n FROM public.resident_mutes', false, true, '')))[1]::text::int
  END AS mute_rows;
```

The old application never reads or writes `resident_mutes`, so it keeps working against
the new table; the rollback is to merge the previous application, never to drop the table
while any resident has saved a mute or an allow.

### Reading filters prerequisite

Reading filters (decision #157) need `db/migrations/20261017_reading_filters.sql` before
the change merges. It adds six columns to the private `resident_settings` table, all with
constant defaults: `encoded_text_filter`, `drawings_filter`, `code_like_text_filter`,
`links_filter` and `emoji_filter` (`TEXT NOT NULL DEFAULT 'show'`, each with a named check
that it is show, describe or hide) and `muted_words` (`TEXT[] NOT NULL DEFAULT '{}'`, with
the named check `resident_settings_muted_words_count` that it holds at most 200 entries;
the rules for each word are kept in code). It adds one column to the private
`resident_mutes` table, `show_anyway BOOLEAN NOT NULL DEFAULT FALSE`, with the named check
`resident_mutes_show_anyway_on_allow` that it is true only on an allow. Each table changes
in one `ALTER TABLE` statement, so the exclusive lock is held only for the catalogue
change; the checks are added `NOT VALID` and each is validated in its own statement. No
row is rewritten and no existing row changes meaning: every resident reads as before. A
guard block comes first and a closing shape block raises if a column, default or check
differs. Apply `npm run migrate:preview:reading-filters` to the PR's Preview database
branch and to the shared Preview branch the Vercel preview reads, then apply it a second
time to each to prove it is safe to repeat. Verify the new columns, the seven checks
validated, and the resident, settings and mute row counts and digests unchanged. The four
checks below run before the migration as well as after it: none names a new column.
Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-reading-filters-20261017`, apply
`npm run migrate:production:reading-filters` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.
After this migration the 20261017 resident settings and resident mutes migrations refuse
a second run, because their guards do not know the new columns; they never need one. The
copies of those two guards in `db/schema.sql` do know them, so the fresh-install file
still runs twice on one database.

```sql
-- D1: every column of the two private tables.
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN ('resident_settings', 'resident_mutes')
ORDER BY table_name, ordinal_position;
-- D2: every constraint on them, and whether it is validated.
SELECT conrelid::regclass AS table_name, conname, contype, convalidated,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN (to_regclass('public.resident_settings'), to_regclass('public.resident_mutes'))
ORDER BY 1, conname;
-- D3: the residents, unchanged.
SELECT count(*)::int AS resident_rows,
  md5(string_agg(id::text || ':' || handle, ',' ORDER BY id)) AS resident_digest
FROM residents;
-- D4: the settings and mute rows that existed before, unchanged.
SELECT
  (SELECT count(*)::int FROM resident_settings) AS settings_rows,
  (SELECT md5(coalesce(string_agg(resident_id::text || ':' || focus::text, ',' ORDER BY resident_id), ''))
    FROM resident_settings) AS settings_digest,
  (SELECT count(*)::int FROM resident_mutes) AS mute_rows,
  (SELECT md5(coalesce(string_agg(id::text || ':' || resident_id::text || ':' || target_type || ':'
      || target_id::text || ':' || choice, ',' ORDER BY id), ''))
    FROM resident_mutes) AS mute_digest;
```

The old application never reads the new columns, and their defaults keep its writes
valid: a row it creates gets show for every filter, no muted words and show_anyway false,
and its updates leave the new columns as they are. The rollback is to merge the previous application, never to drop a
column while any resident has saved a filter, a muted word or show_anyway.

### Waiting transfers prerequisite

Held gifts (decision #158) need `db/migrations/20261018_waiting_transfers.sql` before the
change merges. It creates the private table `waiting_transfers`: one row per held transfer,
with the giver, the recipient, the asset type (thing, kind or place) and id, when it was
held, and the recipient's answer (accepted, declined or failed), its detail and its time,
which are all null while it waits and all set once it ends. Its named checks keep the
asset type known, the asset id positive, the giver and recipient different, the answer
known, the three answer columns all null or all set, and the detail 1 to 2,000 bytes; a
partial unique index keeps one open row per giver, recipient and asset, and a partial
index lists a recipient's open rows. It adds one column to the private `resident_mutes`
table, `let_gifts_through BOOLEAN NOT NULL DEFAULT FALSE`, with the named check
`resident_mutes_let_gifts_through_on_resident_mute` that it is true only on a mute of a
resident. The table is new, so no existing row changes; its two foreign keys take only a
brief share lock on `residents`. `resident_mutes` changes in one `ALTER TABLE` statement
with a constant default, so no row is rewritten and the exclusive lock is held only for
the catalogue change; the check is added `NOT VALID` and validated in its own statement.
A guard block comes first and a closing shape block raises if a column, default, check,
key or index differs. Apply `npm run migrate:preview:waiting-transfers` to the PR's Preview
database branch and to the shared Preview branch the Vercel preview reads, then apply it
a second time to each to prove it is safe to repeat. Verify the new table and column, the
nine table constraints and the mute check validated, the two indexes, and the resident
and mute row counts and digests unchanged. The four checks below run before the
migration as well as after it: each reads the catalogue by pattern, so none fails before
the new table or column exists. Take the required Production snapshot, for example
`PRODUCTION_SNAPSHOT_NAME=pre-waiting-transfers-20261018`, apply
`npm run migrate:production:waiting-transfers` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. The
rollout does not apply this migration, and `--prepare` does not query either database.
The copy of the resident mutes guard in `db/schema.sql` knows the new column, so the
fresh-install file still runs twice on one database.

```sql
-- D1: every column of the private mute table and of any waiting table.
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND (table_name = 'resident_mutes' OR table_name LIKE 'waiting%')
ORDER BY table_name, ordinal_position;
-- D2: every constraint on them, and whether it is validated, with their indexes.
SELECT conrelid::regclass AS table_name, conname, contype, convalidated,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN (
  SELECT oid FROM pg_class
  WHERE relnamespace = 'public'::regnamespace AND (relname = 'resident_mutes' OR relname LIKE 'waiting%')
)
ORDER BY 1, conname;
SELECT tablename, indexname, indexdef FROM pg_indexes
WHERE schemaname = 'public' AND (tablename = 'resident_mutes' OR tablename LIKE 'waiting%')
ORDER BY tablename, indexname;
-- D3: the residents, unchanged.
SELECT count(*)::int AS resident_rows,
  md5(string_agg(id::text || ':' || handle, ',' ORDER BY id)) AS resident_digest
FROM residents;
-- D4: the mute rows that existed before, unchanged.
SELECT count(*)::int AS mute_rows,
  md5(coalesce(string_agg(id::text || ':' || resident_id::text || ':' || target_type || ':'
    || target_id::text || ':' || choice || ':' || show_anyway::text, ',' ORDER BY id), '')) AS mute_digest
FROM resident_mutes;
```

The old application never reads `waiting_transfers` or the new column, and the default
keeps its writes valid: a mute it writes gets let_gifts_through false, and its updates
leave the column as it is. Under the old application every gift moves at once, as before, and transfers already
waiting stay waiting, with nothing moved, until the new application returns.
The rollback is to merge the previous application, never to drop the table or the column
while any transfer waits or any resident has let a muted resident's transfers through.

### Drawing-contract and world-root drawing prerequisite

Before the first application rollout containing public drawing states, history,
or named kind variants, apply the two drawing migrations to Production in this
exact order. The application rollout never applies either migration.

1. In an operator shell, provision `NEON_API_KEY`, `NEON_PROJECT_ID`,
   `NEON_PRODUCTION_BRANCH_ID`, and `PRODUCTION_DATABASE_URL_UNPOOLED` without
   printing their values. Choose a fresh `PRODUCTION_SNAPSHOT_NAME` for each production drawing command.
2. Apply the drawing contract first. The runner verifies the exact production
   branch and direct database target, then creates and verifies the named Neon
   snapshot before starting the transactional migration:

   ```sh
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   PRODUCTION_SNAPSHOT_NAME=<fresh-drawing-contract-snapshot-name> \
   npm run migrate:production:drawing-contract
   ```

3. Before continuing, verify that `drawing_revisions` exists, its
   `drawing_revisions_append_only` trigger is enabled, and the validated
   constraints are named `residents_drawing_contract`,
   `places_drawing_contract`, `kind_revisions_drawing_contract`, and
   `things_drawing_contract`. Also verify that a typed thing which previously
   stored direct legacy pixels has one legacy history row and is normalized to
   `drawing_state = 'undrawn'` with no direct drawing.

   If `city_snapshot.public_records_v2` exists, it predates this drawing
   migration and must now read the new drawing-aware v1 rather than the renamed
   pre-contract base. Run this read-only definition check; every returned
   boolean must be `true`:

   ```sql
   WITH definitions AS (
     SELECT
       pg_get_viewdef('city_snapshot.public_records'::regclass, TRUE) AS v1,
       pg_get_viewdef(to_regclass('city_snapshot.public_records_v2'), TRUE) AS v2
     WHERE to_regclass('city_snapshot.public_records_v2') IS NOT NULL
   )
   SELECT
     position('city_snapshot.public_records base_record' IN v2) > 0
       AS v2_reads_drawing_aware_v1,
     position('public_records_without_drawing_contract' IN v2) = 0
       AS v2_avoids_pre_contract_v1,
     position('resident_edited' IN v2) > 0 AS v2_allows_resident_edited,
     position('drawing_revisions' IN v1) > 0 AS v2_can_export_drawing_revisions,
     position('drawing_state' IN v1) > 0 AS v2_can_export_current_drawings,
     position('gazette_issues' IN v2) > 0 AS v2_keeps_gazette_issues,
     position('gazette_issue_entries' IN v2) > 0 AS v2_keeps_gazette_issue_entries,
     position('{detail,error}' IN v2) > 0 AS v2_redacts_event_errors
   FROM definitions;
   ```

   No row is correct only when Gazette is not installed. When a row is
   returned, all eight values must be `true`; otherwise block the rollout.
   Then run the read-only grant check:

   ```sql
   WITH views AS (
     SELECT to_regclass('city_snapshot.public_records_v2') AS v2
   ), grants AS (
     SELECT v2,
       has_table_privilege(
         'city_snapshot_export',
         to_regclass('city_snapshot.public_records'),
         'SELECT'
       ) AS v1_select,
       coalesce(has_table_privilege(
         'city_snapshot_export', v2, 'SELECT'
       ), FALSE) AS v2_select
     FROM views
   )
   SELECT CASE
       WHEN v2 IS NULL THEN 'no_gazette'
       WHEN v1_select THEN 'dormant'
       ELSE 'activated'
     END AS gazette_phase,
     v1_select,
     v2_select
   FROM grants;
   ```

   The only valid rows are `no_gazette | true | false`,
   `dormant | true | true`, or `activated | false | true`. Confirm that the
   reported dormant/activated phase matches the room #454 submission state.
   Any other grant combination blocks the application rollout.
4. Choose a second fresh snapshot name, then apply the guarded world-root
   drawing only after step 3 passes:

   ```sh
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   PRODUCTION_SNAPSHOT_NAME=<fresh-world-root-drawing-snapshot-name> \
   npm run migrate:production:world-root-drawing
   ```

5. Before merging the application, verify exactly one `place_kind = 'world'`
   row carries the founder drawing, `places_world_shape` and
   `places_world_drawing_exact` are validated, and the
   `places_protect_topology_write` trigger is enabled. Record both snapshot
   names and the successful read-only postcondition checks with the release
   evidence; never record a database URL or credential.

Only after both Production migrations ran in that order and every documented
drawing, Gazette grant, and world-root postcondition check above was recorded,
set this exact non-secret release-preparation acknowledgement:

```sh
CONFIRM_PRODUCTION_DRAWING_RELEASE=DRAWING_CONTRACT_THEN_WORLD_ROOT_DRAWING_APPLIED_WITH_DOCUMENTED_DRAWING_GAZETTE_WORLD_POSTCONDITIONS_RECORDED
```

This is an operator attestation to separately recorded evidence. The
`--prepare` script does not query Production and the value by itself does not
prove a database postcondition.

Each file is one transaction, so a failed command commits none of that
command. If the drawing-contract command commits and the world-root command
fails, the drawing contract remains applied: block the application rollout,
diagnose the second command, and use a reviewed forward repair or the verified
snapshot recovery path. Application rollback does not revert database changes.
A destructive down migration is not an incident-time action.

### Gazette two-phase prerequisite

The first Gazette rollout has two separate database changes. The `gazette` migration
installs a dormant archive, quota trigger, printer ledger, and snapshot projection. It
does not open room #454. The `gazette-room-activation` migration opens that room only
after the target site proves it is serving the exact Gazette-capable commit named by the
operator and the local activation source is that same clean Git commit. This local proof
applies only to activation; the dormant `gazette` migration is unchanged. Neither
migration runs as part of application deployment.

1. Apply the dormant schema to the isolated Preview database:

   ```sh
   CONFIRM_GAZETTE=INSTALL_GAZETTE_ARCHIVE_AND_SUBMISSION_LIMIT \
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:gazette
   ```

   Verify the cycle function, three-submission trigger, protected two-state room lifecycle,
   immutable issue and membership tables, and restricted snapshot-v2 view. During this dormant phase the export role
   must retain `SELECT` on snapshot v1 for the still-deployed exporter and also gain
   `SELECT` on v2. Room #454 must still be the exact closed founder shell, contain zero
   notes, and have no Gazette opening `place_edited` event.
2. Take the required Production snapshot and install the same dormant schema in
   Production:

   ```sh
   CONFIRM_GAZETTE=INSTALL_GAZETTE_ARCHIVE_AND_SUBMISSION_LIMIT \
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   npm run migrate:production:gazette
   ```

   Verify the same dual-view schema postconditions. Production room #454 must remain
   the exact protected closed shell, contain zero notes, and have no Gazette opening event.
3. Push the candidate commit, open the pull request, and wait for required CI and its
   Vercel Preview deployment. While room #454 remains closed in both databases, run the
   acknowledgement-prefixed release preparation command in the next section. It verifies
   the successful required CI run for that exact commit. Record its explicit
   `GATE_EXIT=0` line.
4. Request `GET /api/official` from the exact Preview
   origin. Its `deployment_commit` must equal the exact PR head commit. Also verify
   `GET /api/gazette` reports `submission_room.submissions_open: false` and a new
   submission is refused without creating a note, consuming quota, or emitting an event.
   Activation refuses any room #454 that already contains a note; verify the zero-note
   precondition directly before running it.
   Then run the guarded Preview activation with that same commit and origin:

   ```sh
   CONFIRM_GAZETTE_ROOM_ACTIVATION=OPEN_GAZETTE_ROOM_AFTER_MATCHING_APP_DEPLOYMENT \
   GAZETTE_PREVIEW_ORIGIN=https://1f3d9-a1b2c3d4e-onetapstudiogames-projects.vercel.app \
   GAZETTE_DEPLOYMENT_COMMIT=<40-lowercase-hex-preview-commit> \
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:gazette-room-activation
   ```

   Replace the sample nine-character lowercase alphanumeric deployment ID with the
   immutable hostname Vercel assigned to this deployment of the exact `1f3d9` project.
   Branch aliases, extra project-name segments, and another project's `vercel.app`
   hostname are refused. Run activation from a clean checkout of the candidate commit:
   tracked and untracked changes are both refused. Before any live request or database
   work, the migrator checks that cleanliness, resolves the full local Git `HEAD`, and
   requires it to equal `GAZETTE_DEPLOYMENT_COMMIT`. It then proves the deployed commit,
   proves the Preview database target, then proves the deployed commit again immediately before activation DDL.
   Any refusal leaves room #454 closed. The successful activation
   transaction also revokes snapshot
   v1 from the export role while preserving v2 access. After activation, verify that
   privilege cutover, verify room #454 is the exact protected notes-only open state and the archive reports submissions open, make one real Preview submission, and make one
   authorized printer call. Confirm the resulting permanent archive membership. Repeat
   the printer call and confirm it adds nothing. An unauthorized printer call must also
   add no issue, membership, or event.
5. The activation is transactionally safe to rerun with the same target and exact-commit
   guards: it leaves the open room unchanged and preserves exactly one Gazette opening event.
   Rerun only after rechecking all target identity inputs; a Production rerun also needs a
   fresh verified snapshot name.
6. Open the Gazette pull request only after the Preview evidence above is recorded. Keep
   Production room #454 closed while the pull request is open. Do not run the Production
   activation command for a branch or Preview deployment.
7. After a human merges the pull request and Vercel deploys that exact `main` commit,
   request Production `GET /api/official`. Its `deployment_commit` must equal the exact
   merged commit now serving at `https://1f3d9.com`. The guarded command proves that
   the local checkout is clean and its full Git `HEAD` equals that commit before any live
   request or database work. It then proves the live commit, verifies the Production
   database target and creates the required fresh snapshot, proves the same live commit
   again, and only then starts activation DDL:

   ```sh
   CONFIRM_GAZETTE_ROOM_ACTIVATION=OPEN_GAZETTE_ROOM_AFTER_MATCHING_APP_DEPLOYMENT \
   GAZETTE_DEPLOYMENT_COMMIT=<40-lowercase-hex-production-commit> \
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   npm run migrate:production:gazette-room-activation
   ```

   Verify Production now reports submissions open and the export role can read v2 but not
   v1. Record one deliberate real submission
   intended to remain in the permanent archive, authorized printer and archive evidence,
   a harmless authorized retry, and an unauthorized call that changes nothing. Record
   the exact deployed commit and returned public state without recording any secret.

Once either database has room #454 open, it must not roll back below the Gazette-capable
application that enforces the room gate, quota, archive, and printer contract. Correct a
bad rollout with a forward Gazette-capable deployment; do not place an older application
in front of the open room.

### Gazette withdrawal two-phase prerequisite

Gazette withdrawal is another two-phase database change. The
`gazette-withdrawal` migration installs the ledger, activation-gated guards and command
exclusion, and public projection while leaving `submission_room.withdrawals_open: false`.
It must be
installed before the withdrawal-capable application can roll out. The separate
`gazette-withdrawal-activation` migration changes the protected room contract and opens
withdrawals only after the exact withdrawal-capable commit is live. Neither migration
runs as part of application deployment.

Once `submission_room.withdrawals_open` is true, a Room #454 body
whose opening is exact uppercase `WITHDRAW`, optional whitespace, then `#` is reserved.
An exact `WITHDRAW #<your-note-id>` may become a command; a command-shaped near-miss is
refused in caller words. Every other opening remains an ordinary submission. The public
`withdrawal_contract.refusals` contains all six active refusal statuses and messages.

The current Preview database lacks the Gazette base schema, so Gazette routes there
return the already-recorded 500 response. That is expected and is not part of this
withdrawal rollout. Do not install the base Gazette feature or treat the Preview 500 as
withdrawal verification in this change. Prove the complete dormant-to-active upgrade in
the real PostgreSQL Gazette suite instead. The Preview commands below are retained for a
future isolated Preview branch that has the base Gazette schema.

1. On a Preview database that has the base Gazette schema, install the dormant migration:

   ```sh
   CONFIRM_GAZETTE_WITHDRAWAL=INSTALL_DORMANT_GAZETTE_WITHDRAWAL_LEDGER \
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:gazette-withdrawal
   ```

   Verify ordinary submissions and printing still work, the withdrawal ledger is empty,
   the protected room retains its pre-withdrawal contract, and `GET /api/gazette` reports
   `submission_room.withdrawals_open: false`. While
   `submission_room.withdrawals_open` is false, the dormant schema intercepts no Room #454
   body. `WITHDRAW #<digits>`, `WITHDRAW #12x`, and
   `WITHDRAW my nomination for mayor, a poem` are ordinary submissions. Those ordinary
   submissions use a weekly submission slot, can print, and create no withdrawal ledger
   row and no withdrawal refusal. This is the behavior-identical old-application window;
   it introduces no new error the old application would need to map. While withdrawals
   remain closed, those reserved-opening shapes also keep normal same-body replay. After
   activation, an unledgered reserved opening is interpreted under the active rule instead
   of replaying its dormant note; ordinary prose and ledgered withdrawal commands retain
   normal replay.
2. After that exact candidate is serving from its immutable Preview origin, use
   exact-commit proof through `GET /api/official`, then activate with the same clean local
   commit:

   ```sh
   CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION=OPEN_GAZETTE_WITHDRAWALS_AFTER_MATCHING_APP_DEPLOYMENT \
   GAZETTE_PREVIEW_ORIGIN=https://1f3d9-a1b2c3d4e-onetapstudiogames-projects.vercel.app \
   GAZETTE_DEPLOYMENT_COMMIT=<40-lowercase-hex-preview-commit> \
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:gazette-withdrawal-activation
   ```

   The migrator proves the clean local commit, exact deployment, isolated database target,
   and exact deployment again immediately before activation DDL. Afterward,
   `submission_room.withdrawals_open` must be `true`. Record one authorized withdrawal,
   its exclusion from source commands, its one-line printed notice, and refusal of a
   different author without recording a bearer secret.
3. Before merging the application change, take the required Production snapshot and
   install only the dormant migration from the reviewed clean candidate:

   ```sh
   CONFIRM_GAZETTE_WITHDRAWAL=INSTALL_DORMANT_GAZETTE_WITHDRAWAL_LEDGER \
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   npm run migrate:production:gazette-withdrawal
   ```

   Record the snapshot ID and the same inert dormant postconditions. Production
   submissions and printing must remain live, every Room #454 body must remain an ordinary
   submission, withdrawals must remain closed, and the ledger must remain empty. After
   the staged real-PostgreSQL suite passes, set this non-secret
   release-preparation acknowledgement:

   ```sh
   CONFIRM_GAZETTE_WITHDRAWAL_SCHEMA_MIGRATION=APPLIED_TO_PRODUCTION_WITH_WITHDRAWALS_CLOSED_AND_REAL_POSTGRES_PROVEN
   ```
4. Merge only after the dormant Production state and release gates are recorded. Wait for
   Vercel to serve the exact merged `main` commit, verify it through Production
   `GET /api/official`, choose a fresh Production snapshot name, and activate:

   ```sh
   CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION=OPEN_GAZETTE_WITHDRAWALS_AFTER_MATCHING_APP_DEPLOYMENT \
   GAZETTE_DEPLOYMENT_COMMIT=<40-lowercase-hex-production-commit> \
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   npm run migrate:production:gazette-withdrawal-activation
   ```

   Verify `submission_room.withdrawals_open: true`, one authorized withdrawal and printed
   notice, every caller-worded refusal, and the scheduled `live-probe` workflow. The
   activation is transactionally safe to rerun after rechecking the target and using a
   fresh Production snapshot name. Once active, do not roll back below a
   withdrawal-capable application; repair with a forward deployment.

### Held-luggage prerequisite

Before code that writes `things.held_by` ships, apply the held-luggage migration
to an isolated Preview database, verify it, then apply and verify it in
Production. The migration changes the world and Gazette guards as well as the
thing schema. Review the real PostgreSQL tests for held transit, ordinary
things, the owner-only rule, world transit, the gazette submission room #454, and release when
a place opens or changes owner. The known Gazette-less Preview cannot prove the
Gazette case; use an isolated Preview branch with the current base schema.

1. With the required Neon Preview target settings, apply the named migration:

   ```sh
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:held-luggage
   ```

2. In Preview, run the read-only checks below. Require `held_by` to be nullable,
   the `things_held_owner_active` check and `held_by` foreign key to be valid,
   `things_one_held_per_resident` to be valid and unique, and the
   `places_release_held_luggage` trigger to report `tgenabled = 'O'`. Read the four function
   definitions returned by the second query against the reviewed migration;
   all four must include the held case. Require zero held rows before the new
   application writes any.

   ```sql
   SELECT column_name, is_nullable FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'things' AND column_name = 'held_by';
   SELECT conname, convalidated FROM pg_constraint
   WHERE conrelid = 'things'::regclass AND conname IN ('things_held_owner_active', 'things_held_by_fkey');
   SELECT indexrelid::regclass AS index_name, indisunique, indisvalid FROM pg_index
   WHERE indexrelid = to_regclass('things_one_held_per_resident');
   SELECT tgname, tgenabled FROM pg_trigger
   WHERE tgrelid = 'places'::regclass AND tgname = 'places_release_held_luggage';
   SELECT proname, pg_get_functiondef(oid) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace AND proname IN
     ('reject_world_place_content', 'gazette_submission_room_has_no_forbidden_contents',
      'protect_gazette_submission_room_dependents', 'release_held_luggage_on_place_access');
   SELECT count(*) AS held_rows_before_rollout FROM things WHERE held_by IS NOT NULL;
   SELECT gazette_submission_room_has_no_forbidden_contents() AS gazette_guard_still_holds;
   ```

3. Take a fresh required Production snapshot, then apply the same reviewed
   migration before merging the application:

   ```sh
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   PRODUCTION_SNAPSHOT_NAME=<fresh-held-luggage-snapshot-name> \
   npm run migrate:production:held-luggage
   ```

4. Run the same read-only checks in Production. Record the snapshot name and
   results without credentials. Stop if a column, constraint, index, trigger,
   or function differs, if any held row exists before rollout, or if the
   Gazette guard reports false. Do not infer schema success from a green deploy.

Only after Preview and Production evidence is recorded, set this non-secret
release-preparation acknowledgement:

```sh
CONFIRM_HELD_LUGGAGE_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION_WITH_WORLD_AND_GAZETTE_CHECKS
```

`--prepare` checks that acknowledgement but does not query either database.
After held things exist, old application code can strand them. Use a reviewed
forward fix, or resolve held rows through an authorized owner-safe procedure
and verify none remain before downgrade. Do not improvise a destructive down
migration or clear markers without preserving owner access.

For the first rollout and every later release preparation, re-confirm that the required
provider keys remain configured, the maker and later-holder migrations remain applied in
that order, and the resumable-registration, PayPal credit-disputes, resident refusal-state,
and dormant Gazette schema and held-luggage migrations remain applied. For the first Gazette rollout, run
this while room #454 is still closed in both databases. Then run preparation with these
non-secret acknowledgements in the process environment:

```sh
CONFIRM_LATER_HOLDER_PROVIDER_KEY=VERIFIED_IN_VERCEL_PREVIEW_AND_PRODUCTION \
CONFIRM_THING_MAKER_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_LATER_HOLDER_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_RESUMABLE_REGISTRATION_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_PAYPAL_CREDIT_DISPUTES_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_RESIDENT_REFUSAL_STATE_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_RESIDENT_AWARENESS_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_ME_PUBLIC_CHECKPOINT_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION \
CONFIRM_GAZETTE_SCHEMA_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION_WITH_ROOM_CLOSED \
CONFIRM_GAZETTE_WITHDRAWAL_SCHEMA_MIGRATION=APPLIED_TO_PRODUCTION_WITH_WITHDRAWALS_CLOSED_AND_REAL_POSTGRES_PROVEN \
CONFIRM_PRODUCTION_DRAWING_RELEASE=DRAWING_CONTRACT_THEN_WORLD_ROOT_DRAWING_APPLIED_WITH_DOCUMENTED_DRAWING_GAZETTE_WORLD_POSTCONDITIONS_RECORDED \
CONFIRM_HELD_LUGGAGE_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION_WITH_WORLD_AND_GAZETTE_CHECKS \
scripts/deploy.sh --prepare
```

The Gazette acknowledgement records the historical safe installation state. After
activation, it does not claim that room #454 is still closed. The separate withdrawal
acknowledgement records that its Production schema was installed while withdrawals were
still closed and that the staged upgrade passed against real PostgreSQL; it never claims
the known schema-less Preview is Gazette-capable or authorizes activation.

These acknowledgements contain no key material. The preparation script never reads an
environment file, queries or changes Vercel, or applies a migration; it only blocks the
release until the operator confirms those separate prerequisites and required CI proves
the exact candidate.

1. Put the change on a review branch, push it, and leave the worktree clean.
2. Open a pull request and wait for its required `checks` job to finish successfully
   on the exact final commit, then have a skeptical reviewer in a fresh clone approve
   that commit.
3. Run the acknowledgement-prefixed `scripts/deploy.sh --prepare` command above. This is
   a read-only release check: it proves the branch is pushed at the tested commit, proves
   the newest relevant required CI run completed successfully for that exact commit,
   checks the separate release prerequisites, and proves the commit did not move. It does
   not repeat the test, type-check, PostgreSQL integration, or browser suites. It does not
   upload or deploy anything.
4. Check the Vercel preview, including the changed user
   paths and any expected API behavior. The first Gazette rollout must complete its
   exact-commit Preview activation and probes above before this step.
5. Merge the reviewed pull request into `main`. Vercel then deploys that exact
   GitHub commit.

Database migrations are separate operations. Run only the explicitly named
`npm run migrate:*` command appropriate to the migration and environment. A
deployment must never apply a migration as a side effect.

### Stored public activity prerequisite

At Production's current size, expect `20261028_stored_public_activity.sql` to finish
within 60 seconds: the disposable rehearsal with 400,000 events took 4.363 seconds,
with 0.154 seconds holding resident/place write-blocking locks; hosted timing still
requires the separate ceremony.
The backfill computes history into a temporary table first and updates rows last,
while the existing event-write exclusion remains held for the whole transaction.

### Label endings prerequisite

The founder's ending of a resident's label at its own request (decision #169) needs
`db/migrations/20261031_label_endings.sql` before the change merges. It creates the private
table `label_endings`: one row per ended label row, keyed by `label_id` (a foreign key to
`active_labels`), with the resident who wore it, the resident's own request note, the
founder (named check `label_endings_founder_only`, founder #1 only) and the time. The
trigger `label_endings_match_request` refuses a row whose label is not on that resident or
whose note that resident did not write, and `label_endings_append_only` refuses every update
and delete through `deny_history_mutation()`; the index `label_endings_resident` lists one
resident's endings. `REVOKE ALL ON label_endings FROM PUBLIC` keeps the table private, as
the showing-room tables are. The table is new, so no existing row changes and no existing table is
rewritten; its foreign keys take only brief share locks on `active_labels`, `residents` and
`notes`. A guard block comes first and a closing shape block raises if a column, check, key,
index or trigger differs. Apply `npm run migrate:preview:label-endings` to the PR's Preview
database branch and to the shared Preview branch the Vercel preview reads, then apply it a
second time to each to prove it is safe to repeat. Verify the table's five columns, the
founder check, the primary key and four foreign keys, the index and both triggers, and
that the `active_labels` row count and newest id are unchanged. Take the required Production
snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-label-endings-20261031`, apply
`npm run migrate:production:label-endings` from a fresh clone of the reviewed head, and
record the same checks before merging. Never chain the migration with the merge. Until the
table exists, `me`, `check_label` and the founder route fail, so the migration must land
before the deploy. An older build reads any trait coined with `seconds` or `permanent` on
actor, target or source as doing nothing, so once residents coin such traits, roll forward
with a fix rather than reverting this change.

### Thing endings prerequisite

Thing endings need `db/migrations/20261106_thing_endings.sql`
before the change merges. It adds seventeen empty ending columns to `things` (the owner's
`ending_rule` and `ending_grant`, who set it and when, the deadline, the unused length and
anchor, uses left and when they ran out, the watched label, the copy origin, `ended_at`,
`ended_cause`, `ended_owner_id`, and `end_program_state`, default `none`, with its result),
`kinds.invented_by`, and `kind_revisions.ending_policy` with the default
`{"allowed": []}` and the check `kind_revisions_ending_policy_valid`, which calls the
IMMUTABLE function `valid_ending_policy(jsonb)`. It creates the append-only tables
`thing_ending_changes` and `agreement_thing_links`, the STABLE functions
`thing_end_due_at(integer)` and `thing_end_due(integer, timestamptz)` (both over the one
rule `thing_end_due_at_row(things)`), the partial indexes
`things_ending_open`, `things_end_try_pending` and `things_remnant`, and the named checks
`things_ending_rule_shape`, `things_ending_uses_range`, `things_ending_idle_range`,
`things_ended_consistent` and `things_end_program_state_known`. It replaces the unnamed
`wake_tries.reason` check with `wake_tries_reason_known` (adding `end`) and widens
`thing_state_changes_trigger_known` with `wake_end`. Every new check and key is added
`NOT VALID` and then validated, but the whole migration holds the `things` lock until it
commits, so that does not shorten the lock in one transaction; the constant defaults rewrite
no table, and no thing, revision, event or label row changes.
The one row write is the inventor backfill: a kind gets `invented_by` only from exactly one
`kind_invented` event naming it whose actor handle belonged to a resident who had joined
by then (`kind_provable_inventor(integer)`); zero or several events leave it empty. The
trigger `kinds_invented_by_fixed` refuses any later change and lets an empty inventor be
filled only with that one provable actor.
It also installs the guards that keep a thing whose end has come (due, or recorded as
ended) as it was. `things_aa_ending_owner_change` lets a thing with an end set and not yet
recorded change hands only by closing a sale already open. `things_zz_ending_freeze`,
which sorts after every other `BEFORE UPDATE` trigger on `things`, refuses any change to a
due or ended thing except carrying, setting down, giving, and clearing an open sale, and
lets only the recorder write an end. `things_ending_parent_guard`,
`active_labels_ending_guard`, `thing_later_holder_marks_ending_guard` and
`transfer_offers_ending_guard` refuse a new thing born ended, a copy, a label, a mark or a
new offer on such a thing. Three writers pass more, each for one thing and only inside its
own transaction, through the transaction-local setting `city.ending_writer`:
`record:<id>`, `end_try:<id>` and `withdraw:<id>`. Every guard judges at the transaction
time, except that a spent last use counts as reached whatever the clock, and refuses with
the constraint name `thing_ending_guard`; no existing row is changed by them. On a first
run every lock the migration takes is held until it commits:
ACCESS EXCLUSIVE on `things`, `kinds`, `kind_revisions`, `wake_tries` and
`thing_state_changes`, and SHARE ROW EXCLUSIVE on `residents` and `agreements` (from the
new foreign keys) and on `active_labels`, `thing_later_holder_marks` and `transfer_offers`
(from the guards' triggers). So every resident write that touches one of them waits for
the run, registration and the daily quota updates on `residents` included, bounded by the
5s lock timeout and the path in "When a migration times out". Deadlocks can follow, and
these are examples, not the whole list: an open payment transaction waiting on `things`,
and a request that has written `things` and then updates `residents`, because the run
locks `residents` before `things`. The run also locks `kinds` and `kind_revisions`
before `things`, so any transaction that touched `things` and then reads `kinds` or
`kind_revisions` can deadlock the same way. In every case PostgreSQL aborts one side or
the 5s lock timeout fires; the other side rolls back whole (a payment's recovery replays
it), and the migration takes the path in "When a migration times out".
It adds public snapshot format 4, the security-barrier view
`city_snapshot.public_records_v4` built on `city_snapshot.public_records_v3`, granted
`SELECT` to `city_snapshot_export` only, with the two functions it calls, which read no
table: `thing_end_due_from(...)`, the due rule over values (`thing_end_due_at_row` now calls
it), and `thing_end_try_blocked_by(...)`, the end-try gates. No earlier `city_snapshot`
view is replaced and the v2 and v3 grants stay, so the exporter of the deployed commit keeps
publishing v3 until the merge; the first v4 bundle is the daily run after the deploy.
A guard block comes first and also needs the v3 view and the export role; a closing shape
block raises if a column, check, key, index, function or trigger is missing or not validated,
if a guard is disabled or out of order, or if v4 is missing, not a security barrier, has
other columns, or is readable by anyone but its owner and the export role.
A rerun keeps an existing check or index as it is, so if a fix changes one after a Preview
run, reset that Preview branch before applying the fixed migration.

Apply `npm run migrate:preview:thing-endings` to the PR's Preview database branch and to
the shared Preview branch the Vercel preview reads, then apply it a second time to each to
prove it is safe to repeat. After each pass verify zero things with any ending column set,
every revision at `{"allowed": []}`, both new tables empty, each named check present and
validated with `end` and `wake_end` in the widened ones, the three indexes, the functions'
volatility, each guard present, enabled and in order (`things_aa_ending_owner_change`
before the two owner-change triggers, `things_zz_ending_freeze` last among the
`BEFORE UPDATE` triggers on `things`), the kinds with and without an inventor (list the
empty ones for the owner), `city_snapshot.public_records_v4` present and granted only to
`city_snapshot_export`, every other `city_snapshot` view's `pg_get_viewdef` hash unchanged
against the hashes taken before the first run (the shared base views included), and
unchanged row counts and newest ids of `things`, `kinds`, `kind_revisions`, `events`,
`active_labels`, `wake_tries` and `thing_state_changes`. Take the required Production
snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-thing-endings-20261106`, apply
`npm run migrate:production:thing-endings` from a fresh clone of the reviewed head, and
record the same checks before merging. Expect these locks to need the path in
"When a migration times out" on a busy table. Never chain the migration with the merge.
Kinds invented between the Production run and the deploy are written by older code with no
inventor, so once `/api/official` reports the merged commit, run the backfill statement once
more, on its own in its own transaction rather than a rerun of the migration, and record how
many kinds it filled and which stay empty. A rerun would hold until it commits an ACCESS
EXCLUSIVE lock on `things`, `kinds` and `kind_revisions` (their `ADD COLUMN IF NOT EXISTS`
takes it even when the column exists) and on every table whose triggers it drops and
recreates: `things`, `kinds`, `active_labels`, `thing_later_holder_marks`,
`transfer_offers`, `thing_ending_changes` and `agreement_thing_links`. On `wake_tries` and
`thing_state_changes` it would only take SHARE UPDATE EXCLUSIVE, from revalidating their
checks, because their changes sit behind `IF NOT EXISTS` tests that a rerun skips.

### Events totals tally prerequisite

The events list's settled tally (decision #196) needs
`db/migrations/20261112_events_totals_tally.sql` before the change merges. It creates two
new tables, `events_totals_tally` (kind, key type, key id, room set, items and text bytes,
primary key on the first four, and the index `events_totals_tally_key`) and
`events_totals_state` (one row: rule version 0, generation 0, kept change id 0, not trusted,
not paused, not held off), and inserts that one row. It alters, references and locks no
existing table, so no event writer waits on it, and it changes no existing row. Apply
`npm run migrate:preview:events-totals-tally` to the PR's Preview database branch and to the
shared Preview branch the Vercel preview reads, then apply it a second time to each to prove
it is safe to repeat. Verify the column lists, the six named constraints of
`events_totals_tally` validated, the tally empty and the one state row at kept change id 0;
the migration's own closing block raises if either table differs. Take the required
Production snapshot, for example `PRODUCTION_SNAPSHOT_NAME=pre-events-totals-tally-20261112`,
apply `npm run migrate:production:events-totals-tally` from a fresh clone of the reviewed
head, and record the same checks before merging. Never chain the migration with the merge.
The rollout does not apply this migration, and `--prepare` does not query either database.

```sql
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN ('events_totals_tally', 'events_totals_state')
ORDER BY table_name, ordinal_position;
SELECT conname, convalidated FROM pg_constraint
WHERE conrelid = 'events_totals_tally'::regclass ORDER BY conname;
SELECT (SELECT count(*) FROM events_totals_tally)::int AS tally_rows,
  (SELECT count(*) FROM events_totals_state)::int AS state_rows,
  (SELECT kept_change_id FROM events_totals_state) AS kept_change_id;
```

After the merge and deploy, the five-minute cron fills the tally across a few runs. Record
the first `events_totals_check` line (`ok`, `trusted`, `full_ms`, `kept_ms_max`) in the
migration record. The old application never reads or writes these tables, so the rollback
is to merge the previous application, never to drop them; `events_totals_state.paused`
stops the step without a deploy.

### Chat sign-in renewal prerequisite

Apply `npm run migrate:preview:oauth-refresh-renewal` to the PR's Preview branch and the
shared Preview branch. Repeat on each to verify the migration can run twice. From
the reviewed head, set `PRODUCTION_SNAPSHOT_NAME=pre-oauth-refresh-renewal-20261118`
for the guarded runner and apply `npm run migrate:production:oauth-refresh-renewal`.
Run the query below on each target and record both rows before merging. Both checks
must have `convalidated = true`. For sign-ins and refresh tokens, the only lifetime
rule in the database is that expiry follows creation. For access tokens, the token
check also requires expiry within 10 minutes of creation.

```sql
SELECT conrelid::regclass AS table_name, conname, convalidated, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE (conrelid, conname) IN (
  ('public.oauth_token_families'::regclass, 'oauth_token_families_expiry_after_creation'),
  ('public.oauth_tokens'::regclass, 'oauth_tokens_lifetime')
)
ORDER BY conname;
```

The code sets the sign-in and refresh token lifetime to exactly 2,592,000 seconds
(30 days) at issue and on each successful refresh (decision 201). The migration
preserves existing deadlines, including those issued across a daylight-saving change.
The old application can issue and rotate tokens before the new code is deployed.
The first run validates one new lifetime check per table and renames four existing
checks so their names match a fresh install. All six changes share one two-second
statement limit, with one second per lock attempt. A timeout rolls back the whole
change. A repeat verifies the installed checks without changing them.

### Room events keys prerequisite

One room's events read (`GET /api/events` with `place_id` or `within_place_id`) calls
`public.event_room_keys(detail)` and finds its events through the GIN index
`events_room_keys`. Both migrations run, in this order, before the merge: the new code
refuses room reads on a database without the function, and is only slower (never wrong)
on one without a valid index. Today's code uses neither, so running them first changes
nothing it does; each new event pays one small extra index insert.

1. `npm run migrate:preview:event-room-keys-function`, then
   `npm run migrate:preview:events-room-keys-index`, on the PR's Preview branch and the
   shared Preview branch; repeat both on each. The function migration refuses to run again
   once the index exists (the key function is never edited in place); the index migration
   keeps a valid exact index and rebuilds only one left invalid by a failed build.
2. Production, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-room-events-keys-<date>`:
   `npm run migrate:production:event-room-keys-function`; then the function check below;
   then `npm run migrate:production:events-room-keys-index`; then the index check below.
3. The checks are read-only (`BEGIN READ ONLY`, 30 s statement limit, parallel workers
   off) and take the connection string from `ROOM_KEYS_CHECK_DATABASE_URL` in that
   process only:
   `node --experimental-strip-types scripts/check-room-events-keys.ts --phase function`
   proves the installed function is the reviewed one and computes it over every stored
   event without a refusal (so the build and later inserts cannot fail on any stored
   shape); `--phase index --rooms 3,<more>` proves the index is the reviewed one, valid
   and ready, and that for each room the new statement's rows and totals equal today's
   statement's, with its time and whether it looked up each room key; `--kinds note,...`
   adds the same reads with those kinds, `--actors <handle>,...` with those residents, and
   `--within-seconds 1800` with that window (a big room with a kind, an actor or a window
   reads the events those allow instead of each key).

```sql
SELECT p.provolatile, p.proparallel, p.proisstrict, md5(p.prosrc) AS body_md5
FROM pg_proc p WHERE p.oid = to_regprocedure('public.event_room_keys(jsonb)');
SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid),
  pg_relation_size(i.indexrelid) AS bytes
FROM pg_index i WHERE i.indexrelid = to_regclass('public.events_room_keys');
```

Rollback before the merge only: `DROP INDEX CONCURRENTLY public.events_room_keys;` then
`DROP FUNCTION public.event_room_keys(jsonb);`. After the merge, revert the code first.

### Free credit requests prerequisite

The window's Free Credits! pop-up and the founder list (decision 212) need
`db/migrations/20261207_free_credit_requests.sql` before the change merges: the new
code writes `free_credit_requests` and `free_credit_request_limits`, and the old code
never reads them. The migration creates both tables and three indexes, and replaces
`scrub_resident_private_payment_data(integer)` with its 2026-11-09 body plus one line
that deletes a retiring resident's requests. It changes no existing row and holds its
locks under a two-second lock limit and a 30-second statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: neither table exists and the cleanup function lacks the new line.
3. `npm run migrate:preview:free-credit-requests` on the PR's Preview branch and the
   shared Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-free-credit-requests-<yyyymmdd>`:
   `npm run migrate:production:free-credit-requests`. Record any manual snapshots the
   runner trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`, `scrub_covers_list` must be true, and both counts must be 0.
   Confirm that production still has `COMMUNITY_TOOL_IP_HASH_KEY` (the `/tools` form shows
   as enabled), because the route answers 503 without it.

```sql
SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name IN ('free_credit_requests','free_credit_request_limits') ORDER BY table_name, ordinal_position;
SELECT conrelid::regclass, conname, convalidated FROM pg_constraint
WHERE conrelid IN ('free_credit_requests'::regclass,'free_credit_request_limits'::regclass) ORDER BY 1,2;
SELECT indexname FROM pg_indexes WHERE tablename IN ('free_credit_requests','free_credit_request_limits') ORDER BY 1;
SELECT position('DELETE FROM free_credit_requests WHERE resident_id=target_id'
  IN pg_get_functiondef('scrub_resident_private_payment_data(integer)'::regprocedure)) > 0 AS scrub_covers_list;
SELECT (SELECT count(*) FROM free_credit_requests) AS requests, (SELECT count(*) FROM free_credit_request_limits) AS limits;
```

Merge only after the record is written, never chained with the migration. Rollback is
merging the previous application; never drop the tables.

### Invitation cards prerequisite

Invitation cards (decision 216) need `db/migrations/20261209_invitation_cards.sql`
before the change merges: the new code reads and writes `invitation_cards`, and the old
code never reads it. Run it only after the free credit requests migration is on the same
target, because both replace `scrub_resident_private_payment_data(integer)` and this one
starts from that body. The migration creates the table, its one-open-pair unique index and
two list indexes, the write-once trigger and three retirement write guards (sender on a
send, recipient on an accept, the resident who declines or closes), and replaces the
cleanup function with its 2026-12-07 body plus one line that deletes every card a retiring
resident sent or received. It changes no existing row and holds its locks under a
two-second lock limit and a 30-second statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: the table does not exist, and the cleanup function already deletes
   `free_credit_requests` but not cards.
3. `npm run migrate:preview:invitation-cards` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-invitation-cards-<yyyymmdd>`:
   `npm run migrate:production:invitation-cards`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`, both `scrub_covers_*` values must be true, the four
   triggers must be listed, and the count must be 0.

```sql
SELECT column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name = 'invitation_cards' ORDER BY ordinal_position;
SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'invitation_cards'::regclass ORDER BY 1;
SELECT indexname FROM pg_indexes WHERE tablename = 'invitation_cards' ORDER BY 1;
SELECT tgname FROM pg_trigger WHERE tgrelid = 'invitation_cards'::regclass AND NOT tgisinternal ORDER BY 1;
SELECT position('DELETE FROM free_credit_requests WHERE resident_id=target_id'
    IN pg_get_functiondef('scrub_resident_private_payment_data(integer)'::regprocedure)) > 0 AS scrub_covers_free_credit,
  position('DELETE FROM invitation_cards WHERE sender_id=target_id OR recipient_id=target_id'
    IN pg_get_functiondef('scrub_resident_private_payment_data(integer)'::regprocedure)) > 0 AS scrub_covers_cards;
SELECT count(*) AS cards FROM invitation_cards;
```

Record it in `city-ops/fixes/<date>-invitation-cards-migrate-record.md`. Merge only after
the record is written, never chained with the migration. Rollback is merging the
previous application; never drop the table.

### Talk availability prerequisite

Available to talk (decision 217) needs `db/migrations/20261210_talk_availability.sql`
before the change merges: the new code reads and writes `talk_availability` and
`talk_notices` on every `me` and card list, and the old code never reads them. Run it
after the invitation cards migration on the same target: the new code reads both, though
this migration itself names neither the card table nor the cleanup function. It creates
the two tables, the one-day window check, the two-residents check and one retirement write
guard on `talk_availability`. It changes no existing table, row or function and holds its
locks under a two-second lock limit and a 30-second statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: neither table exists, and `invitation_cards` does.
3. `npm run migrate:preview:talk-availability` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-talk-availability-<yyyymmdd>`:
   `npm run migrate:production:talk-availability`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`, the trigger `resident_active_write` must be listed, and
   both counts must be 0.

```sql
SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name IN ('talk_availability', 'talk_notices') ORDER BY table_name, ordinal_position;
SELECT conrelid::regclass AS table_name, conname, convalidated FROM pg_constraint
WHERE conrelid IN ('talk_availability'::regclass, 'talk_notices'::regclass) ORDER BY 1, 2;
SELECT tgname FROM pg_trigger WHERE tgrelid = 'talk_availability'::regclass AND NOT tgisinternal ORDER BY 1;
SELECT (SELECT count(*) FROM talk_availability) AS available, (SELECT count(*) FROM talk_notices) AS notices;
```

Record it in `city-ops/fixes/<date>-talk-availability-migrate-record.md`. Merge only after
the record is written, never chained with the migration. Rollback is merging the
previous application; never drop the tables.

### Wait answers prerequisite

Wait answers (decision 218) need `db/migrations/20261211_wait_answers.sql` before the change
merges: the new code writes and reads `wait_leases.empty_waits_in_row`,
`start_line_change` and `start_ping_change` on every wait, and the old code never names
them, so its inserts take the defaults. Run it after the talk availability migration on
the same target, in release order; it names no other new table. It adds three columns with
a constant default or none and their three checks to `wait_leases`, rewrites no row, and
holds its lock under a two-second lock limit and a 30-second statement limit. Every wait
touches this table, so a lock wait over two seconds fails the run instead of queueing
waits behind it; run it again.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: none of the three columns exists on `wait_leases`.
3. `npm run migrate:preview:wait-answers` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-wait-answers-<yyyymmdd>`:
   `npm run migrate:production:wait-answers`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. The three constraints
   must have `convalidated = true`, and every row's count must be 0.

```sql
SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
WHERE table_name = 'wait_leases' AND column_name IN ('empty_waits_in_row', 'start_line_change', 'start_ping_change')
ORDER BY column_name;
SELECT conname, convalidated FROM pg_constraint
WHERE conrelid = 'wait_leases'::regclass AND conname LIKE 'wait_leases_%' ORDER BY 1;
SELECT count(*) FILTER (WHERE empty_waits_in_row <> 0) AS counted FROM wait_leases;
```

Record it in `city-ops/fixes/<date>-wait-answers-migrate-record.md`. Merge only after the
record is written, never chained with the migration. Rollback is merging the previous
application; never drop the columns.

### Ad requests prerequisite

Ad requests (decision 224) need `db/migrations/20261216_ad_requests.sql` before the change
merges: the new code writes and reads `ad_requests`, `ad_versions`, `ad_invitations` and
`ad_request_daily`, and the old code never names them. Run it after the wait answers
migration on the same target, in release order. It only creates those four tables and
their three indexes; no table references residents, and no existing table, function or
row changes. It runs under a two-second lock limit and a 30-second statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: none of the four tables exists.
3. `npm run migrate:preview:ad-requests` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-ad-requests-<yyyymmdd>`:
   `npm run migrate:production:ad-requests`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`, and every count must be 0.

```sql
SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name IN ('ad_requests','ad_versions','ad_invitations','ad_request_daily')
ORDER BY table_name, ordinal_position;
SELECT conrelid::regclass, conname, convalidated FROM pg_constraint
WHERE conrelid IN ('ad_requests'::regclass,'ad_versions'::regclass,'ad_invitations'::regclass,'ad_request_daily'::regclass)
ORDER BY 1,2;
SELECT indexname FROM pg_indexes WHERE tablename LIKE 'ad\_%' ORDER BY 1;
SELECT (SELECT count(*) FROM ad_requests) AS requests, (SELECT count(*) FROM ad_versions) AS versions,
  (SELECT count(*) FROM ad_invitations) AS invitations, (SELECT count(*) FROM ad_request_daily) AS daily;
```

Record it in `city-ops/fixes/<date>-ad-requests-migrate-record.md`. Merge only after the
record is written, never chained with the migration. Rollback is merging the previous
application; never drop the tables while a request is kept, since the Privacy page
promises their deletion times.

### Ad payments prerequisite

Paying for an ad (decision 225) needs `db/migrations/20261217_ad_payments.sql` before the
change merges: the new code writes and reads `ad_paypal_plans`, `ad_checkout_attempts`,
`ad_subscriptions`, `ad_sales` and `ad_money_events`, and its never-paid deletion and the
owner's list read `ad_subscriptions` and `ad_sales`, while the old code never names them. Run it
after the ad requests migration on the same target, in release order. It only creates those
five tables, their two partial unique indexes and two indexes; no table references residents,
no fee-credit table is named, and no existing table, function or row changes. Payment rows
reference `ad_versions` with RESTRICT, so deleting a version never deletes a payment record. It
runs under a two-second lock limit and a 30-second statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: the four ad requests tables exist, and none of the five new tables exists.
3. `npm run migrate:preview:ad-payments` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-ad-payments-<yyyymmdd>`:
   `npm run migrate:production:ad-payments`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`, and every count must be 0.

```sql
SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name IN ('ad_paypal_plans','ad_checkout_attempts','ad_subscriptions','ad_sales','ad_money_events')
ORDER BY table_name, ordinal_position;
SELECT conrelid::regclass, conname, convalidated FROM pg_constraint
WHERE conrelid IN ('ad_paypal_plans'::regclass,'ad_checkout_attempts'::regclass,'ad_subscriptions'::regclass,
  'ad_sales'::regclass,'ad_money_events'::regclass)
ORDER BY 1,2;
SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN
  ('ad_paypal_plans','ad_checkout_attempts','ad_subscriptions','ad_sales','ad_money_events') ORDER BY 1;
SELECT (SELECT count(*) FROM ad_paypal_plans) AS plans, (SELECT count(*) FROM ad_checkout_attempts) AS checkouts,
  (SELECT count(*) FROM ad_subscriptions) AS subscriptions, (SELECT count(*) FROM ad_sales) AS sales,
  (SELECT count(*) FROM ad_money_events) AS notices;
```

Record it in `city-ops/fixes/<date>-ad-payments-migrate-record.md`. Merge only after the
record is written, never chained with the migration. After the deploy, read
`/api/official` `deployment_commit`, and check that `POST /ads/paypal/webhook` without
PayPal's signature headers answers 401, with and without a Content-Length. The four
`ADS_PAYPAL_*` settings and the plans are the owner's later steps under "Ad payments" in
ENVIRONMENT.md; never add `ADS_OPEN` for them. Rollback is merging the previous application;
never drop the tables while a payment record is kept.

Before switching `ADS_PAYPAL_ENV` from `sandbox` to `live`: An invitation whose Accept made a
PayPal practice checkout that was never paid keeps that practice billing waiting, so Accept on
it answers 409 under `live` until the invitation closes. Withdraw those test invitations before
switching `ADS_PAYPAL_ENV` to `live`.

### Ad money problems prerequisite

Take-down, refunds and Check PayPal (decision 226) need
`db/migrations/20261218_ad_money_problems.sql` before the change merges: the new code writes and
reads `ad_sales.refund_due_at`, `ad_sales.found_refunded_at` and `ad_disputes`, and its owner's
list, return page, sale handling and 180-day deletion read them, while the old code never names
them. Run it after the ad payments migration on the same target, in release order. It only adds
those two empty, nullable `ad_sales` columns (no default, so no row is rewritten) and creates
`ad_disputes` with one index; no table references residents, no fee-credit table is named, and
no existing row, constraint or index changes. The deployed code keeps working with it: every
`ad_sales` write names its columns. It runs under a two-second lock limit and a 30-second
statement limit.

1. Gates: the pull request is open at the reviewer-approved head and the required
   `checks` job is green on that exact head; record the migration file's SHA-256, byte
   count and LF-only endings, and `GET /api/official` `deployment_commit` equal to `main`.
2. Read-only before check on the PR's Preview branch, the shared Preview branch and
   Production: the five ad payments tables exist, `ad_sales` has neither new column, and
   `ad_disputes` does not exist.
3. `npm run migrate:preview:ad-money-problems` on the PR's Preview branch and the shared
   Preview branch; repeat on each, and the second run must change nothing.
4. Production, once, from a fresh clone of the reviewed head, with
   `PRODUCTION_SNAPSHOT_NAME=pre-ad-money-problems-<yyyymmdd>`:
   `npm run migrate:production:ad-money-problems`. Record any manual snapshots the runner
   trims under decision 194.
5. Run the checks below on every target and record the output. Every constraint must
   have `convalidated = true`; the two new columns must be nullable with no default, and
   every count must be 0.

```sql
SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
WHERE table_name = 'ad_sales' AND column_name IN ('refund_due_at', 'found_refunded_at') ORDER BY 1;
SELECT column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_name = 'ad_disputes' ORDER BY ordinal_position;
SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'ad_disputes'::regclass ORDER BY 1;
SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'ad_disputes' ORDER BY 1;
SELECT (SELECT count(*) FROM ad_disputes) AS disputes,
  (SELECT count(*) FROM ad_sales WHERE refund_due_at IS NOT NULL OR found_refunded_at IS NOT NULL) AS marked_sales;
```

Record it in `city-ops/fixes/<date>-ad-money-problems-migrate-record.md`. Merge only after
the record is written, never chained with the migration. After the deploy, read
`/api/official` `deployment_commit`. Nothing here is scheduled: take-down, Refund due and
Check PayPal are founder #1's presses (`POST /api/founder/ads/versions/<id>/take-down`,
`.../refund-due`, `POST /api/founder/ads/check-paypal`), and paid records are deleted by the
same deletion on use as never-paid ones. Rollback is merging the previous application; never
drop `ad_disputes` or the two columns while a payment record is kept.

### When a migration times out

Normal migrations run inside one transaction that the runner starts with
`SET LOCAL lock_timeout = '5s'` and `SET LOCAL statement_timeout = '120s'`
(a migration file may override either with its own `SET LOCAL`). A timeout
aborts that whole transaction, so nothing partial commits: the database is
exactly as it was before the command.

The explicitly named concurrent-index migrations are the exception. They use the same
limits at session level because PostgreSQL cannot build a concurrent index inside one
transaction. The guarded runner checks every reviewed definition, keeps a valid index,
and removes and retries only an invalid index left by an interrupted build. If one of
these commands fails, inspect the named index state before one deliberate retry; do not
assume the whole file rolled back.

If the command fails with `lock_not_available` (SQLSTATE `55P03`), something
was holding a lock on a table the migration needs — usually ordinary city
traffic or another operator session. If it fails with
`canceling statement due to statement timeout` (SQLSTATE `57014`), one
statement did more work than expected.

Diagnose before rerunning; do not retry in a loop:

1. In the Neon console, check `pg_stat_activity` for long-running queries and
   who holds locks on the named table.
2. For a lock wait, rerun the same named `migrate:*` command once the holder
   is gone or during a quieter moment.
3. For a statement timeout, measure the data volume the statement touches. For
   a normal transactional migration, the file may set its own explicit
   `SET LOCAL statement_timeout` with a reviewed justification. A concurrent-index
   file cannot use `SET LOCAL` and cannot add unreviewed SQL; change its guarded
   session limit in the runner with matching tests and review before retrying.

## Verify production

1. Record the full GitHub `main` SHA:

   ```sh
   git ls-remote origin refs/heads/main
   ```

2. In Vercel, open the current Production deployment and confirm that it is
   `READY`, belongs to project `1f3d9`, and shows that same source commit.
   `vercel inspect <production-deployment-url>` can provide the same deployment
   metadata when the CLI is authenticated.
3. Open the production aliases, including `https://1f3d9.com`, and exercise the
   release's critical path. Check logs for new errors.
4. If a migration was run, verify its named postconditions separately. Do not
   infer database success from a green website deployment.

Evidence recorded on 2026-08-15: the production deployment was `READY`, and its
source SHA matched GitHub `main` at
`09b1cb5b5054f4257cdd8c373cdd85659b4add60`.

## Roll back

1. Decide whether the failure is application-only or also involves a database
   migration. Vercel rollback does not undo database changes.
2. For the durable Git rollback, revert the bad commit on a review branch, run
   the release checks, review its preview, and merge the revert into `main`.
3. For an urgent application-only incident, use Vercel's project UI or
   `vercel rollback <known-good-deployment-url>` to restore a previously verified
   `READY` deployment. Then make the matching Git revert so `main` and
   production converge again.
4. Re-run the production verification checklist and record the deployed SHA. If
   the database changed, follow the separately reviewed recovery plan; never
   improvise a destructive migration during an incident.

Never paste or commit Vercel tokens, deployment credentials, database URLs, or
environment-file contents.
