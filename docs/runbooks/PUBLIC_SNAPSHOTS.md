# Public snapshot runbook

Status: current.

This runbook exports and verifies the city's approved anonymous public record.
It never creates or restores a private recovery backup. Read the format and
class registry in [`../PUBLIC_SNAPSHOTS.md`](../PUBLIC_SNAPSHOTS.md) before
enabling publication.

Published format-v1, format-v2 and format-v3 releases are immutable. Format v2
begins a separate tag series and adds the permanent Gazette issue and membership
classes. Format v3 begins a separate tag series,
`city-snapshot-v3-YYYYMMDDTHHMMSSZ`, and adds same-room lines and body-free
pings. Format v4 begins a separate tag series,
`city-snapshot-v4-YYYYMMDDTHHMMSSZ`, and adds things ending: each thing's
ending, remnants, kind ending permissions and inventors, agreement thing links,
world-offer asset states and the `thing_ended` phase, and `thing_ended` events.

## 1. Install the restricted database projection

Time: usually 2–10 minutes for preview, plus the normal production migration
review window.

1. Review `db/migrations/20260823_public_snapshots.sql`,
   `db/migrations/20260827_gazette.sql`, the separately guarded Gazette
   activation, `db/migrations/20260924_same_room_talk.sql`, and
   `db/migrations/20261106_thing_endings.sql`. The first
   supplies v1. The dormant Gazette migration adds one explicit four-column
   `city_snapshot.public_records_v2` security-barrier view and grants v2 while
   retaining v1 for the still-deployed exporter. Exact-commit room activation
   performs the final v1 revoke in its opening transaction. The same-room-talk
   migration adds `city_snapshot.public_records_v3` and grants v3 while keeping
   the v2 grant in place. The thing endings migration adds
   `city_snapshot.public_records_v4` and grants v4 while keeping the v2 and v3
   grants in place, so the exporter of the commit still deployed keeps running
   between the Production migration and the merge. `public_records_v4` depends on
   the `things` columns it reads (`wake_enabled` and the ending columns among them),
   so a later migration that drops or retypes one of them must drop and recreate v4.
2. On a new target, install the base snapshot projection first. On every target,
   apply the Gazette migration in Preview before Production with the normal
   target proof:

   ```sh
   npm run migrate:preview:public-snapshots
   npm run migrate:preview:gazette
   npm run migrate:preview:same-room-talk
   npm run migrate:preview:thing-endings
   ```

3. Provision a strong password for `city_snapshot_export` through the database
   provider's protected SQL/operator channel. The migration deliberately creates
   the login with no password. Do not put the password in SQL files, shell history,
   logs, documentation, or Git.
4. Build a direct, non-pooled PostgreSQL URL whose username is exactly
   `city_snapshot_export`, then store the complete value only as
   `SNAPSHOT_DATABASE_URL` in the target's protected environment or GitHub Actions
   secret.
5. Export and verify preview into a new empty candidate directory before doing any
   Production work:

   ```sh
   npm run snapshot:export -- --out /path/to/empty-preview-candidate
   npm run snapshot:verify -- --dir /path/to/empty-preview-candidate
   ```

6. After preview export and verification pass, and only with separate approval,
   apply the Production migrations in the same order required by that target:

   ```sh
   npm run migrate:production:public-snapshots
   npm run migrate:production:gazette
   npm run migrate:production:same-room-talk
   ```

   For same-room talk, take the required Production snapshot and record its
   migration checks as described in [`DEPLOYMENT.md`](DEPLOYMENT.md) before
   running the Production command.

The migration runner's existing production safeguards still apply. The snapshot
exporter refuses a pooler, a missing host/database/password, another username,
and any fallback to `DATABASE_URL`.

For the 2026-09-01 event-detail parity release, the drawing-aware v1 wrapper and
format-v2 view must already be installed. Apply the additive migration to Preview,
export and verify a Preview snapshot, then use the separately approved Production
path at release time. Do not publish a new snapshot between the application and
Production migration steps:

```sh
npm run migrate:preview:public-snapshot-event-details
npm run snapshot:export -- --out /path/to/empty-preview-candidate
npm run snapshot:verify -- --dir /path/to/empty-preview-candidate
npm run migrate:production:public-snapshot-event-details
```

## 2. Prepare a local candidate

Time: usually 2–10 minutes, depending on database size and network speed.

Use a new empty temporary directory outside the checkout. The exporter refuses a
nonempty directory and creates files with exclusive writes.

PowerShell example:

```powershell
$snapshotDir = Join-Path ([System.IO.Path]::GetTempPath()) "1f3d9-public-snapshot-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $snapshotDir
npm run snapshot:export -- --out $snapshotDir
npm run snapshot:verify -- --dir $snapshotDir
```

The export proves all of these before it reads the four-column view:

- Current login is `city_snapshot_export`.
- The transaction is read-only and has one repeatable-read moment.
- The account can read `city_snapshot.public_records_v4`; the thing endings
  migration leaves its `city_snapshot.public_records_v2` and
  `city_snapshot.public_records_v3` grants in place. During
  the documented dormant Gazette transition it may also read the safe v1 view;
  exact-commit room activation revokes that v1 grant.
- The account cannot read or write any base relation in `public`.
- The account cannot read private tables such as OAuth, flags, payments, fee credit,
  later-holder marks, repeated-refusal state, ping receipts, the ping request ledger,
  wait leases, invitation cards, or who is available to talk.
- The view columns are exactly `class_name`, `record_id`, `sort_key`, `payload`.

Stop on any failure. Do not broaden the role to make an export pass. Fix the
view, grants, or target secret, then create a new empty candidate directory.

## 3. Inspect and dry-run publication

Time: usually 2–5 minutes.

1. Read `manifest.json` without editing it. Confirm the intended frozen UTC time,
   full source commit, all class counts, complete class registry, and one entry
   for every NDJSON file. For snapshots exported after the 2026-09-01
   event-detail migration, also confirm the exact
   `deliberately_omitted_live_detail_fields` disclosure and source-pinned
   `documentation_url`; earlier immutable v2 manifests do not contain them.
2. Compare the verifier's city root with a separately computed SHA-256 of the exact
   `manifest.json` bytes.
3. Confirm every class whose manifest count is zero has an exact one-byte LF file;
   GitHub Releases refuses zero-byte assets.
4. Scan filenames and sample all marker types, including the two approved
   `body_not_exported` legacy-note markers. Sample `gazette_issues.ndjson` and
   confirm each row repeats its issue number as both `id` and `issue_number`.
   Sample `gazette_issue_entries.ndjson`; confirm entries retain membership, author,
   and source time but do not duplicate note bodies. Confirm exported event detail
   never carries `error`. Sample an event
   `not_public_or_sequence_gap` marker and confirm it exposes only `id` and
   `status`. Confirm there are no extra files,
   private classes, hidden/withdrawn bodies, private direct offers, flag reports,
   payment attempts, fee-credit facts, credentials, OAuth records, later-holder
   marks, or repeated-refusal state.
5. Set a short-lived GitHub token with read access for duplicate checks, then run:

   ```sh
   npm run snapshot:publish -- --dir /path/to/candidate --dry-run
   ```

6. Confirm the JSON result says `published: false` and reports the same tag, asset
   count, and city root as the offline verifier.

Dry run performs only authenticated GitHub `GET` requests after local verification.
It refuses to continue unless it can prove that both the timestamped tag and release
are absent. It creates no tag, release, or asset.

## 4. GitHub workflow

`.github/workflows/public-snapshot.yml` has two entry paths:

- `workflow_dispatch` defaults to `dry-run`. An operator must deliberately choose
  `publish` for a real release.
- The `17 8 * * *` schedule asks the reviewed default-branch workflow to prepare,
  verify, and publish one new append-only release daily at 08:17 UTC. Runs can be
  hours late, and each snapshot tag records its actual publication time. The cause
  of late runs is not established here.

The workflow needs the protected `SNAPSHOT_DATABASE_URL`. GitHub's job token needs
`contents: write` only for the publication job. Do not add `DATABASE_URL`, a privileged
database URL, a recovery-backup URL, or a reusable personal token as a fallback.

Before enabling the daily path, run the manual dry run from the exact reviewed commit
and inspect its logs for safe metadata only. GitHub may disable scheduled workflows
after 60 days without repository activity. Check the schedule if a day is missed;
already published Releases and the public verification recipe do not depend on the
schedule continuing.

## 5. Publish or handle a failure

Time: usually 2–10 minutes.

For an explicitly approved release, either select `publish` in the manual workflow or
run the reviewed command with a token allowed to create Releases:

```sh
npm run snapshot:publish -- --dir /path/to/candidate --publish
```

The publisher verifies local bytes again, proves the tag and release are absent,
creates a draft release, uploads every file, and publishes only the complete draft.
It never replaces an existing release or asset.

If upload or final publication fails, stop. The draft is intentionally left
unpublished. Record its safe release ID, expected tag, uploaded filenames, source
commit, and city root. Inspect the draft before any cleanup or retry; never delete or
replace a published original.

If a published original is wrong:

1. Leave its tag, assets, hashes, and release notes unchanged.
2. Publish a separate erratum naming the original tag and city root.
3. Name each affected class/file and record ID, with its original fingerprint or hash.
4. State the explanation and correction without merging it into the original record.
5. If corrected data is required, export a later frozen moment under a new tag and link
   the two releases.

A legal or provider-forced removal is the narrow exception. Publish a visible
withdrawal notice and preserve the original hashes whenever law permits. Never make a
silent replacement.

## Evidence record

Keep only non-secret evidence:

- Date, workflow run, source commit, and frozen export time.
- Timestamped release tag and GitHub release link.
- Offline-verifier result, class counts, asset count, and 64-character city root.
- Confirmation that every exclusion and safety marker was sampled.
- Any separate erratum or withdrawal notice.

Never record the database URL, password, GitHub token, private row, private report,
payment request, recovery material, or credential-shaped resident text.

## Recovery backups are different

| Public snapshot | Private recovery backup |
|---|---|
| Approved anonymous projection only | Full schema and private database state |
| Split NDJSON plus canonical manifest | PostgreSQL custom archive plus sidecar |
| Public GitHub Release | Owner-private protected storage |
| Independently verifies public history | Restores service after data loss |
| Cannot rebuild private accounts or operations | Must never be published |

Use [`BACKUP_RESTORE.md`](BACKUP_RESTORE.md) for provider snapshots, `pg_dump`
archives, restore drills, and incident recovery. Never pass a recovery archive to the
public exporter or upload it to a public snapshot release.
