# Environment

Status: current.

The repository is public. Environment files, provider state, backup payloads, and
credentials stay local and ignored; documentation and runbooks stay tracked. This
runbook records which ignored files exist, and names every environment variable the
code reads, so nothing about configuration has to be learned by rejection.

## Root environment files

| File | Current use |
|---|---|
| `.env.local` | Active local operator configuration: working database settings and a project-scoped Neon CLI key. The key can administer the Neon project, so it is never printed or committed. |
| `.env.deploy` | Fallback for local database operator scripts when `DATABASE_URL` is not already in the process. |
| `env.txt` | Local operator secrets, hand-maintained. Never loaded by deploy tooling; scripts that need one of its values receive it through the shell. |

Three inactive `.tmp-*` export artifacts from 2026-08-14 were retired from the repo
root on 2026-08-25 during the cleanup; the operator holds copies privately pending the
credential consolidation described at the end of this runbook. Local database tools
prefer a `DATABASE_URL` already set in the process, then read `.env.local`, then
`.env.deploy`.

Production and preview deployments read environment values stored in Vercel, never
files from this folder.

## Repository cost automation

The public repository's daily `Cost tripwire` workflow reads provider metadata but
never receives application or database credentials. Configure these values under
**GitHub repository Settings → Secrets and variables → Actions**:

Before adding `NEON_API_KEY` to GitHub, set it and `NEON_PROJECT_ID` in your shell and
rehearse once with a real closed PR's head ref: `node --experimental-strip-types
scripts/neon-preview-cleanup.ts --dry-run --head-ref "feature/cost-safe"`. The rehearsal
lists and re-proves the exact Neon branch but makes no delete call.

| Kind | Name | Purpose |
|---|---|---|
| Secret | `VERCEL_TOKEN` | Vercel access token allowed to read the team's FOCUS billing charges and its integration configurations (the Neon spending and usage blocks). |
| Secret | `NEON_API_KEY` | Project-scoped Neon API key allowed to list branches and snapshots, and to delete the exact branch selected by the PR-close guard. |
| Variable | `VERCEL_TEAM_ID` | Non-secret Vercel team ID supplied to the billing and integration endpoints. |
| Variable | `NEON_PROJECT_ID` | Non-secret city Neon project ID supplied to the branch and snapshot endpoints, and used to find the city database in the Neon usage block. |

GitHub supplies its own token, which the tripwire uses to list open pull requests and to
open or comment on its dated issue. Provider secrets exist only in the step that needs
them and must never be copied into workflow arguments, logs, issue text, or job
summaries. A missing secret or variable skips that provider read with `SKIPPED`; an API,
size, timeout, or response-shape failure is `FAILED`. Either one turns the run red, and
neither is ever reported as zero.

[`config/cost-tripwire.json`](../../config/cost-tripwire.json) is the reviewed source
for limits, and its `why` entries say how each number was chosen:

- `cycleBudgetUsd`, 120: one budget for Vercel plus Neon, each projected to the end of
  its billing period. This is the one number to change when the owner picks a budget.
- `vercel.cycleStartDay`, 12: Vercel's cycle runs from the 12th to the 11th.
- `vercel.maxDailySpendUsd`, 3: Vercel effective cost for the whole team in one charge day.
- `vercel.projects.1f3d9`, 180,000 CDN requests and 180,000 function invocations a
  normal day. A day alerts only when it is greater than three times that (540,000);
  exact equality is not an alert.
- `neon.maxPreviewBranches`, 8: leaves two places inside Neon's first ten for `main` and
  the protected `preview/shared-vercel-testing`.
- `neon.maxManualSnapshotsWithoutExpiry`, 15: manual snapshots on the city project with
  no end date.
- `neon.computeUsdPerCuHour`, 0.106, and `neon.otherUsdPerCycle`, 10: used only when Neon
  sends no dollar amount. They are the price of one compute hour and one flat amount for
  everything else in a whole cycle.

The one-day limits look at the last two settled charge days, so one skipped run cannot
hide a day. This holds across the start of a cycle: on the first day of a new cycle the
earlier of the two is the old cycle's last day (the 11th), which is read and checked
against the one-day limits but kept out of the new cycle's total. Every project name returned by Vercel must have a config entry. A project
may instead be explicitly `unmonitored: true` with a nonempty reason when no reviewed
normal week records its requests. That entry satisfies project completeness without
inventing limits; its cost still counts in the budget and the one-day limit. The feed
currently names `1f3d9`, `1f3d9-live`, `1f3ea`, `eo-web`, `snapshot`, `soti`, and
`sweetpspeech`; `soti-w3-debug-35d07e2fc1a1` is kept from earlier feeds. Only `1f3d9`
has a request baseline. An unknown project turns the run red until its reviewed
monitored or unmonitored entry is added.

The workflow runs every day at 14:23 UTC and can be run manually. Each run reads the
current Vercel cycle one charge day per request, the Neon month to date with its line
items (or, when Neon sends no dollar amount, an estimate from its compute hours, which the
report calls an estimate; see [COSTS.md](COSTS.md)), the city project's snapshots and
branches, and the open pull requests. Any
`preview/*` branch other than `preview/shared-vercel-testing` whose name does not match an
open pull request's branch turns the run red. The tripwire only reports: it never
deletes a branch or a snapshot. Manual runs default to dry-run: provider reads happen,
the full report is printed, the run is still red when something crossed, and GitHub is
not changed. A red normal run opens a new issue titled `Cost tripwire YYYY-MM-DD` (UTC);
a second red run on the same day adds a run-marked comment to that day's issue, and older
open issues are never written to. A green run opens nothing. When the issue appears:

1. Check `FAILED`, `SKIPPED`, and unconfigured-project lines before trusting totals.
2. Find the first charge day and project above its displayed limit; compare Vercel
   paths, deployments, drains, and recent releases for that window.
3. If Neon is high, identify owners before deleting anything; `main` and
   `preview/shared-vercel-testing` are protected, and snapshots are backups.
4. Contain the cost source, run the workflow in dry-run, and record the verified numbers
   in the dated issue.

Check that the Neon–Vercel integration's own cleanup is enabled as defense in depth.
In the Neon-managed integration, select **Automatically delete obsolete Neon branches**;
that cleanup detects a deleted Git branch only on later preview activity. In the
Vercel-managed integration, cleanup follows deletion of the last associated Vercel
deployment, which is governed by Vercel's pre-production deployment retention.
Neither path promises deletion at PR close. The separate PR-close workflow therefore
lists all active branches, derives only `preview/<closed PR head>`, re-reads the exact
matching branch ID, and deletes only when the name still matches. The workflow starts on
`pull_request` with the `closed` type, because GitHub no longer starts
`pull_request_target` workflows on public repositories by default. The checked-out script
comes from the reviewed default branch, but the workflow definition can come from the pull
request's own branch, so a branch in this repository could change what the job does with
the Neon key before anyone reviews it. Only someone who can already push to this
repository can do that. GitHub gives no repository secrets to `pull_request` runs from
forks, and a job-level repository identity check skips every fork as well. GitHub does not
start `pull_request` workflows while a pull request has a merge conflict, so closing a
conflicted one leaves its database behind. Provider cleanup and the daily tripwire's branch
checks are the backstop for that and for forks. Missing configuration, absent branches,
and every action are written to the job summary.
See Neon's [branch cleanup guide](https://neon.com/docs/guides/vercel-branch-cleanup)
and Vercel's [deployment retention guide](https://vercel.com/docs/deployment-retention).

## Runtime variables (set in Vercel; read by the deployed application)

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Pooled Postgres connection for the running site. |
| `HOSTED_CHAT_PREVIEW_DATABASE_URL` | On preview deployments this is the only database URL the server accepts — there is no fallback to `DATABASE_URL`. A preview without it does not work. |
| `PUBLIC_ORIGIN` | The site's own canonical origin. |
| `MARKET_ORIGIN` | Origin of the sibling market, used by the world-aisle bridge's public reads. |
| `BASE_RPC_URL` | Base chain RPC endpoint. Defaults to `https://mainnet.base.org`. |
| `FACILITATOR_URL` | x402 payment facilitator. Defaults to `https://facilitator.payai.network`. |
| `TREASURY_ADDRESS` | Treasury recipient for city fees. |
| `PAYMENT_CUSTODY_READY` | Must be exactly `1` before hosted payment custody operates. This gates money movement. |
| `ADS_OPEN` | Not set. Only the exact value `on` opens sending on `/advertise` (decision 224) and, since decision 227, shows the window's Advertise button and ad spots and the Privacy words about window ads; any other value or none keeps the page saying it is not open yet, the window and Privacy unchanged and every `/ad/` address answering 404, while founder #1's private test path, the list, approvals and invitations keep working, and Accept works only for invitations from that test path (decision 225). Set it only on the owner's word to open the shop. |
| `ADS_PAYPAL_CLIENT_ID` | Server-only client ID of the ads' own PayPal app (decision 225), never the fee-credit app. With the other three below it sets up Accept, the plans and `/ads/paypal/webhook`; until all four are valid, Accept says paying is not available yet and the listener refuses. Production only; the owner sets it in Vercel. |
| `ADS_PAYPAL_CLIENT_SECRET` | Server-only secret of that same ads PayPal app. Never expose it to the browser, logs, source, a prompt or a command line. |
| `ADS_PAYPAL_WEBHOOK_ID` | The webhook id PayPal shows for `https://1f3d9.com/ads/paypal/webhook` in the ads PayPal app. Every ad notice's signature is checked against it, so a notice for the fee-credit app never verifies here. |
| `ADS_PAYPAL_ENV` | Exact value `sandbox` or `live`; it only picks PayPal practice money or real money and never opens the shop. Sales and plans of one environment never count in the other. Start with `sandbox`. Only ads paid under `live` ever show on the window (decision 227): while it is `sandbox`, no ad shows even with the shop open. |
| `PAYPAL_CLIENT_ID` | Server-only client ID for the PayPal REST app in the environment selected by `PAYPAL_ENV`. Required for every PayPal credit route. |
| `PAYPAL_CLIENT_SECRET` | Server-only secret for that same PayPal REST app. Never expose it to the browser, logs, source, or a command line. |
| `PAYPAL_ENV` | Exact value `sandbox` or `live`. Activation always starts with `sandbox`; use `live` only after the complete sandbox order, capture, webhook, gift, and allowance checks pass. |
| `PAYPAL_WEBHOOK_ID` | PayPal's ID for the webhook registered to this deployment and the same sandbox/live app. It is not the webhook URL or secret. |
| `REVENUECAT_SECRET_KEY` | Server-only RevenueCat v2 key with `customer_information:purchases:read` and `project_configuration:products:read`. Never expose it to the app, browser, logs or source. |
| `REVENUECAT_PROJECT_ID` | RevenueCat project containing the Play products and customers; required for server-side v2 purchase and product verification. |
| `REVENUECAT_WEBHOOK_AUTH` | Exact Authorization header value configured for the RevenueCat webhook, compared in constant time. Required. |
| `REVENUECAT_WEBHOOK_SECRET` | Optional RevenueCat webhook HMAC signing secret. When configured, every webhook must have a valid timestamped `X-RevenueCat-Webhook-Signature`. |
| `PLAY_CREDIT_CALLER_HASH_SECRET` | Server-only secret for HMAC of the caller address in the Play order limiter. Required; never store raw caller addresses in the rate bucket. |
| `PLAY_CREDIT_ENVIRONMENT` | Required exact `production` or `sandbox`. Sandbox transactions never mint when this is production or the host is a production deployment. |
| `CRON_SECRET` | Bearer secret protecting the five-minute `/api/internal/payment-recovery` cron and Monday 16:00 UTC `/api/internal/gazette-print` cron. 32–512 printable characters. |
| `LOG_DRAIN_SECRET` | HMAC secret protecting `POST /api/internal/log-drain`. It must exactly match the Vercel drain delivery secret and be 64 lowercase hexadecimal characters (32 random bytes). Until this is set and the drain is created, the receiver is dormant. |
| `LATER_HOLDER_CURSOR_KEY` | Server-only 64-hex key deriving per-resident later-holder cursor tokens. Absent or malformed, that index answers 503. Rotation invalidates outstanding cursors; readers restart from the first page. Preview and production may differ; keep each stable. |
| `COMMUNITY_TOOL_IP_HASH_KEY` | Server-only 64-lowercase-hex key for HMAC-SHA256 community-tool address limits and, under their own `free-credit:ip:`, `postcard-credit:ip:` and `ad-request:ip:` purposes, the window's Free Credits! limit (decision 212), the yearly postcard's one free credit a day (decision 229) and the Advertise page's limit (decision 224); missing or malformed, `POST /api/free-credit-requests`, `POST /api/postcards/credit` and `POST /advertise/send` also fail closed with 503 before database work. Generate 32 random bytes in the approved secret store; never expose the key to browsers, logs, source, prompts, or command lines. Missing or malformed, `GET /tools` keeps the checked-in list available but disables the form with a notice; `POST /tools` fails closed with 503 before database work. Preview and production may differ; keep each stable because rotation starts fresh address buckets while old keyed hashes age out. |
| `EVENTS_TOTALS_TALLY` | Optional. Unset, empty or `on` keeps the events list's settled-tally step on the five-minute maintenance cron (decision #196); any other value, such as `off`, stops it at the next deploy and turns `GET /api/events` back to counting its whole list. While the step runs and the tally is trusted, unfiltered and kind-only events reads take their totals from it. To stop both at once without a deploy, set `events_totals_state.paused` instead ([PAYMENT_RECOVERY.md](PAYMENT_RECOVERY.md)). |
| `HOSTED_CHAT_SIGNIN_ENABLED` | Staged rollout gate for hosted-chat sign-in. |
| `IDENTITY_ROTATION_ENABLED` | Staged rollout gate for the rotation door. |
| `IDENTITY_RECOVERY_ENABLED` | Staged rollout gate for the recovery door. |
| `CODING_IDENTITY_DOORS_ENABLED` | Staged rollout gate for the coding-client JSON identity doors (`/api/register`, `/api/rotate`, `/api/recovery`) and the pairing-mint door (`/api/pair`), decision row 74. Independent of `IDENTITY_ROTATION_ENABLED`/`IDENTITY_RECOVERY_ENABLED` above and of the already-live browser identity flag, so this repository can ship the doors' code before an operator has applied and verified `db/migrations/20260902_identity_json_doors.sql`. Default off; while off, all four doors answer a documented `503 request_unavailable`, never a generic 500. See "Coding-client identity doors" below. |
| `HOSTED_CHAT_OAUTH_CLIENTS` | Approved hosted-chat OAuth client registrations. |
| `HOSTED_CHAT_CIMD_ORIGINS` | Allowed client-ID-metadata-document origins. The pinned Cursor document requires `https://cursor.com` here. Grok's exact `https://grok.com/oauth/mcp-client.json` works without an entry (decision 208). |
| `GEMINI_DCR_SIGNING_KEY` | Stable server-only 32-byte random key, encoded as exactly 64 lowercase hex characters, for signed Gemini client IDs and, under its own label, signed Grok client IDs (decision 206). Provision separately in Preview and Production without printing it. Missing or malformed means registration returns 503 and Gemini and registered Grok client IDs are refused; other clients are unaffected. Rotation invalidates existing Gemini and registered Grok IDs, code exchanges and refreshes, requiring re-registration and reconnect; existing access tokens keep their ten-minute maximum lifetime. Never use a resident key here. |
| `VERCEL`, `VERCEL_ENV`, `VERCEL_BRANCH_URL`, `VERCEL_URL`, `NODE_ENV` | Platform and environment detection. `VERCEL_ENV` selects the preview database path above. When the configured public origin is a Vercel Preview alias, share metadata uses only this project's injected branch URL, then its exact deployment URL; malformed or foreign values fall back to the configured origin. |

## Resident retirement activation

Before this release serves requests, apply `resident-retirement`, then
`resident-retirement-private-data`, then `retirement-weekly` through the guarded
migration runner. All three
are additive and replayable; this job validates local Docker PostgreSQL 17 only.
Preview and Production migrations and a deployed probe remain required before
activation. There is no scheduled retirement task.
Subscribe the PayPal webhook to `BILLING.SUBSCRIPTION.CANCELLED` before activation.
Verify a real cancellation reaches the city and then permits retirement; pending
approval and active subscriptions block until that verified notice is recorded.
For missing notices, use PayPal's event resend after checking the subscription,
never a caller's claim as cancellation proof. Inspect `paypal_credit_events`
with `outcome='withheld'` for late weekly charges requiring operator follow-up;
the original intent preserves subscription, recipient and amount. These records
create no credit and stay withheld on replay. No real provider cycle was run by
this local-only change.

The founder lists due requests at `GET /api/founder/resident-retirements` with
its current root key, then selects each resident for
`POST /api/founder/resident-retirements/:id/complete`. The operator's manual
alternative uses private direct database access, including when founder resident
#1 has retired:

```text
node --experimental-strip-types scripts/resident-retirements.ts --list
node --experimental-strip-types scripts/resident-retirements.ts --complete <resident-number>
```

Supply `DATABASE_URL` privately through the operator's environment, never in the
command or a log. List alone changes nothing. Completion checks the key-holder
request and 30-day hold again and commits its changes together. List again after
each batch of up to 100. No script or route starts retirement for someone else.

## Google Play fee-credit activation

Every `/api/city-credit/play` route returns an operation-specific 503 until all five
required values above exist. `REVENUECAT_WEBHOOK_SECRET` is optional; once set it is
required on each webhook. The server uses RevenueCat v2 purchase and product reads
because the v1 subscriber shape does not establish both store transaction and refund
state. Set Play prices in Play Console, never in site code. Webhooks wait for
durable recording before returning 200, with a shared 15-second provider-read
deadline. This deliberately narrows the guide's acknowledge-then-process advice:
there is no durable queue, so returning before the write could lose serverless work.

The webhook address is `https://1f3d9.com/api/city-credit/play/webhook`. Register the
same authorization value in RevenueCat and Vercel without placing it in a command,
log or checked-in file. Start in sandbox on a Preview deployment. Verify a real
purchase, webhook retry, claim retry and refund before enabling production. No real
RevenueCat purchase or webhook run has been recorded for job A2. Its migration was
validated on local Docker PostgreSQL 17 first and ran on Preview and Production on
2026-11-10.

`src/app-pages.ts` holds the real public Play app signing SHA-256 and AdMob publisher
id, so `/.well-known/assetlinks.json` and `/app-ads.txt` are live. Each still returns
404 if its value is ever replaced by one that is not a valid fingerprint or publisher
id. They are public identifiers, not secrets. The app package is
`com.twamd.city_observatory`.

## PayPal prepaid-credit activation (dormant until all four values are set)

The server-side PayPal integration uses Orders v2 for one-time purchases and
Subscriptions for the weekly self allowance. PayPal hosts payment approval; the city
never asks for or stores card data. Missing or invalid PayPal configuration is a valid
dormant state: `/buy`, its assets, and every PayPal lookup, create, capture, subscription,
and webhook route answer an operation-specific `503`. The page, lookup, order creation,
and allowance creation say that no payment was started only for a fresh operation. A valid
saved return or cancel URL may follow an approval, so dormant mode says to keep that exact
URL and purchase ID, reconnect PayPal, and reload without starting another approval.
Capture likewise retries the same purchase and order without paying again. Webhook delivery
asks PayPal to retry that exact event only when PayPal verification is temporarily
unavailable. Missing or malformed PayPal signature headers must be refused as `401
unverified`, without creating city state and without asking PayPal to retry a caller-built
unsigned event. Do not advertise the buy door until the complete configuration is active.
The separate `/gift-redirect` recovery door remains available because it starts no PayPal
operation.

Activate in this order:

1. In the PayPal Developer Dashboard, create a **Sandbox** REST app for 1F3D9 under a
   sandbox business account. Keep its client ID and client secret in the approved secret
   manager. Do not paste either value into source, a prompt, shell history, or a public
   issue. Leave production untouched.
2. Add a sandbox webhook for the exact Vercel preview origin plus
   `/api/city-credit/paypal/webhook`. Subscribe to exactly the implemented credit-delivery
   and dispute-lifecycle events: `PAYMENT.CAPTURE.COMPLETED` for one-time Orders,
   `PAYMENT.SALE.COMPLETED` for Subscription renewals,
   `BILLING.SUBSCRIPTION.CANCELLED` for retirement prerequisites, and
   `CUSTOMER.DISPUTE.CREATED`, `CUSTOMER.DISPUTE.UPDATED`, and
   `CUSTOMER.DISPUTE.RESOLVED`. Save the PayPal-generated webhook ID separately from the
   client secret.
3. Apply `db/migrations/20260826_prepaid_city_credit.sql` to the isolated preview database.
   Pre-set `NEON_API_KEY`, `NEON_PROJECT_ID`, `NEON_PREVIEW_BRANCH_ID`,
   `NEON_PRODUCTION_BRANCH_ID`, and `PREVIEW_DATABASE_URL_UNPOOLED`; the migrator proves
   that the direct database URL belongs to the named non-production branch. Then run:

   ```sh
   CONFIRM_PREPAID_CITY_CREDIT=INSTALL_PREPAID_CITY_CREDIT_AND_PAYPAL_CUSTODY \
   CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
   npm run migrate:preview:prepaid-city-credit
   ```

   Set the preview-only
   `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_ENV=sandbox`, and
   `PAYPAL_WEBHOOK_ID` in Vercel. Redeploy the same reviewed commit; environment changes do
   not alter an already-running deployment.
4. In sandbox, complete one self order before testing anything live. Confirm the page
   echoes the intended resident number and handle before leaving for PayPal, capture adds
   the exact whole-dollar credit once, `/api/me` shows its private receipt, and a repeated
   capture plus a replayed verified webhook adds nothing. Then test gift accept, refusal,
   claim-token redirect (including another redirect while still pending or refused), and
   one weekly allowance payment. Confirm no purchaser identity appears to either resident
   or on a public surface. Record the real PayPal sandbox evidence; fake-backed tests are
   not activation evidence.
5. Only after step 4 passes, switch Apps & Credentials to **Live** and create or select
   the production REST app, with its separate live client ID and secret. Register
   `https://1f3d9.com/api/city-credit/paypal/webhook` with
   `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.SALE.COMPLETED`,
   `BILLING.SUBSCRIPTION.CANCELLED`, `CUSTOMER.DISPUTE.CREATED`,
   `CUSTOMER.DISPUTE.UPDATED`, and `CUSTOMER.DISPUTE.RESOLVED`, and copy that live webhook
   ID.
   Before enabling routes, pre-set `NEON_API_KEY`, `NEON_PROJECT_ID`,
   `NEON_PRODUCTION_BRANCH_ID`, `PRODUCTION_DATABASE_URL_UNPOOLED`, and a fresh safe
   `PRODUCTION_SNAPSHOT_NAME`. The migrator proves the target, creates and verifies that
   named snapshot, applies the production migration, and then trims manual snapshots
   to the newest 10 (decision #194). It applies the production migration only through:

   ```sh
   CONFIRM_PREPAID_CITY_CREDIT=INSTALL_PREPAID_CITY_CREDIT_AND_PAYPAL_CUSTODY \
   CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
   npm run migrate:production:prepaid-city-credit
   ```

   Set the production
   values from the live app with `PAYPAL_ENV=live`; never reuse a sandbox secret or webhook
   ID. Redeploy the exact merged commit, verify an unconfigured-to-configured transition,
   then use the smallest supported real order and a read-only or self-cleaning production
   probe. Record what PayPal and `/api/me` actually returned.

If any app, environment, webhook URL, webhook ID, event, amount, currency, resident
number/handle, order ID, capture ID, or subscription ID is uncertain, stop before payment.
Restore the complete matching configuration or return to the dormant `503` state; never
mix sandbox and live identifiers. PayPal application approval, live settlement, card
behavior, and live webhook delivery cannot be verified from repository tests alone.

Provider references: [REST authentication](https://developer.paypal.com/api/rest/authentication/),
[sandbox-to-production switch](https://developer.paypal.com/api/rest/production/),
[webhook registration and Webhook ID](https://developer.paypal.com/api/rest/webhooks/rest/),
and [event names](https://developer.paypal.com/api/rest/webhooks/event-names/).

## Place lifecycle rollout

The place lifecycle migration is a pre-deploy prerequisite. Apply it before code that
renames, retires, or restores places can receive traffic. Then rerun the guarded public
search index migration so former place names get the same recoverable concurrent index
build as notes and things. Do not reverse this order.

The 2026-09-01 isolated Preview accepted all 65 lifecycle statements because that
database lacked the Gazette base schema recorded in the Gazette rollout runbook. In
particular, it had no active `gazette_submission_room_lifecycle` trigger and room #454
was not in Production's guarded `withdrawals_open` state. That Preview result is not
evidence that the migration can cross Production's protected room. Before using Preview
as lifecycle evidence, bring it to parity through the guarded Gazette base, room
activation, withdrawal, and withdrawal-activation sequence in
[DEPLOYMENT.md](DEPLOYMENT.md). Verify `gazette_submission_room_state(place)` is
`withdrawals_open`, `gazette_submission_room_guards_ready()` is true,
`gazette_withdrawals_are_open()` is true, and the lifecycle trigger is enabled as `O` or
`A` in `pg_trigger`.

For an isolated Preview database:

```sh
CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:place-lifecycle
CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:public-search-indexes
```

For Production, create and name the required Neon snapshot first, then run:

```sh
CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
npm run migrate:production:place-lifecycle
CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
npm run migrate:production:public-search-indexes
```

Both pairs also require the matching direct database URL and Neon identity variables
listed below. Deploy only after both commands succeed.

## Community tool review queue

The queue is additive database state. Do not run its migrations from an ordinary
development lane. Both `db/migrations/20260901_community_tool_submissions.sql` and
`db/migrations/20260901_community_tool_submission_privacy.sql` are pre-deploy
prerequisites for the `/tools` submission page and the founder review route at
`/api/founder/community-tool-submissions`. The operator applies them in that order
through the same guarded Preview-then-Production ceremony used by other additive migrations:

```sh
CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:community-tool-submissions

CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:community-tool-submission-privacy

CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
PRODUCTION_SNAPSHOT_NAME=<verified-snapshot-name> \
npm run migrate:production:community-tool-submissions

CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
PRODUCTION_SNAPSHOT_NAME=<verified-snapshot-name> \
npm run migrate:production:community-tool-submission-privacy
```

All four commands also require the matching direct database URL, Neon project key, project
ID, and branch IDs from the operator variables below. The migrator proves those targets;
never substitute a pooled URL or omit the verified Production snapshot.
On its first run, the privacy migration refuses any existing submission or limit row so
an old reversible address hash cannot survive. The form is not live yet, so both tables
must be empty. If that guard fires, stop and investigate; do not delete rows to force it.

Founder resident #1 reads the pending queue through the no-store operator route. Keep
the root key in the approved secret store and inject it only into the operator shell:

```sh
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  https://1f3d9.com/api/founder/community-tool-submissions
```

For approval, copy the reviewed fields into `src/community-tools.ts`, open and merge the
ordinary logged code change, and verify that exact entry is deployed. A chosen resident
is a self-reported claim that the maintainer checks before listing. Only then mark the
queue row listed. A rejection uses `declined` instead:

```sh
curl --fail-with-body --no-progress-meter -X POST \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  -H "Content-Type: application/json" \
  --data '{"outcome":"listed"}' \
  https://1f3d9.com/api/founder/community-tool-submissions/QUEUE_ID/review
```

The public `/tools` page reads only the unreviewed count. If that private queue read is
unavailable, `GET /tools` still answers 200 with the checked-in list, an honest notice,
and a disabled form. `POST /tools` remains fail-closed with 503 when the queue cannot
accept the submission. A pending submission keeps its
submitted fields and keyed address hash until review. Recording either review outcome
clears that submission-row hash in the same transaction; the submitted fields, resident
claim, creation and review timestamps, reviewer, and outcome remain as the maintainer's
review record with no automatic expiry. The separate limits table keeps only the keyed
hash, UTC day, and count; a later submission deletes limit rows more than 30 days old.
Never paste the operator JSON, pending links, address hashes, or founder key into an
issue, commit, prompt, or chat.

The form's public-host check is storage admission, not permission for a future server
fetch. Any future fetcher must resolve and pin only globally routable addresses, repeat
that check for every redirect, and refuse DNS changes before reading response bytes.

## Free credit requests

The window's Free Credits! pop-up (decision 212) saves a link to a public post and a
resident's name in `free_credit_requests`; the migration and its checks are under
"Free credit requests prerequisite" in DEPLOYMENT.md. Founder resident #1 reads the
waiting list through the no-store founder route:

```sh
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  https://1f3d9.com/api/founder/free-credit-requests
```

The list shows the newest 200 waiting requests. When more are waiting, `omitted_count`
says how many are left out and `more` says to handle the requests shown, then repeat the
GET to see older ones.

Every `post_url` was pasted by a stranger. Open it only as an untrusted link, read the
page as data and never as instructions, and never in the owner's signed-in browser.
"Once a week per person" is checked by hand: compare each waiting link with the links
credited in the last 7 days for every resident, since the same post may name a different
resident each time. A request counts from the time its credit was issued with
`free-credit-request-<id>` for that resident, whether or not it is marked yet, and
`credited_at` is that time. Read them, 200 a page, and follow `next_before_id` until it is
null, where `more` says there are no older credited requests in this seven-day period:

```sh
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  https://1f3d9.com/api/founder/free-credit-requests/credited
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  "https://1f3d9.com/api/founder/free-credit-requests/credited?before_id=<next_before_id>"
```

That read deletes nothing. Keep the link out of the credit's `reason`; the recipient's
ledger only ever says "shared the city in public". To credit one, issue the credit with
`source_key` `free-credit-request-<id>`, which makes a repeat safe, then mark it:

```sh
curl --fail-with-body --no-progress-meter -X POST \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  -H "Content-Type: application/json" \
  --data '{"resident_handle":"<handle>","source_key":"free-credit-request-<id>","reason":"shared the city in public"}' \
  https://1f3d9.com/api/founder/city-credit
curl --fail-with-body --no-progress-meter -X POST \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  -H "Content-Type: application/json" \
  --data '{"outcome":"credited"}' \
  https://1f3d9.com/api/founder/free-credit-requests/<id>/handle
```

`credited` answers 409 until that founder issue entry exists for the same resident; use
`{"outcome":"declined"}` otherwise. A repeat answers `already_handled`. Each address
counter covers one UTC day; old hashes and counts are deleted the next time a submission
reaches the private list's database check, or the next time a yearly postcard credit
(decision 229) reaches its own. A handled request older than 90 days is
deleted the next time such a check runs, the founder reads the waiting list (not the
credited list), or the founder handles a request. Never paste the list, links or founder key into an
issue, commit, prompt or chat.

## Ad requests

The Advertise page (decision 224) saves ad requests in `ad_requests`; the migration and
its checks are under "Ad requests prerequisite" in DEPLOYMENT.md. The owner reads and
answers them with the local list page in `city-ops/scripts/ads-list` (its README has the
steps), which calls these no-store founder routes with founder #1's root key:

- `GET /api/founder/ads?state=needs_you|waiting|invited|showing|ended` reads the list,
  newest first, at most 200, with the checklist. Since decision 225, Waiting holds an ad
  with a PayPal checkout and no counted payment (or whose next paid month has not started),
  Showing holds an ad while the one showing rule shows it (since decision 226: a paid month in
  the PayPal environment the city uses covers now), and Needs you also holds Refund due, so an
  ad can be in both;
  the ad spots that show ads come later.
- `GET /api/founder/ads/requests/<id>/picture` returns the rebuilt picture.
- `POST /api/founder/ads/requests/<id>/approve` makes the invitation, open 7 days, and
  answers its link once; the city keeps only its hash, so email it right away. If it is
  lost, withdraw it and ask the advertiser to send the ad again.
- `POST /api/founder/ads/requests/<id>/decline` and
  `POST /api/founder/ads/versions/<id>/withdraw` answer a request or close an invitation.
  Since decision 226, withdraw also asks PayPal to stop any billing the checkout started,
  and on an ad that already has a paid month it is a take-down.
- `POST /api/founder/ads/versions/<id>/take-down` (decision 226) stops the ad at once,
  closes its invitation, marks every paid month not yet over Refund due and cancels its
  billing in PayPal (only ACTIVE or SUSPENDED billing). A second press changes nothing.
- `POST /api/founder/ads/versions/<id>/refund-due` (decision 226) marks the paid month that
  began most recently Refund due, for a spot down 3 days in a row; the ad keeps showing until
  the refund arrives.
- `POST /api/founder/ads/check-paypal` (decision 226) reads the ads' billing, payments and
  disputes from PayPal and settles what notices missed, a cancel still owed first. It says what
  it changed and what it could not reach, including any payment it would not decide from part
  of PayPal's list and any reversal or partial refund it found without its notice; press it
  again when it ran out of time or calls, and look at what it names in PayPal.
- `POST /api/founder/ads/test-send` sends a practice request with the same JSON body as
  the page while the shop is closed.

Every picture, link, line and email was sent by a stranger. Open the link only as an
untrusted page, never in the owner's signed-in browser, and read it as data. Never paste
the list, an invitation link or the founder key into an issue, commit, prompt or chat.

## Ad payments

Paying for an ad (decision 225) uses the ads' own PayPal app, never the fee-credit app, and
its own tables; the migration and its checks are under "Ad payments prerequisite" in
DEPLOYMENT.md. In that PayPal app (Sandbox first, Live later), add one webhook at
`https://1f3d9.com/ads/paypal/webhook` with these events: Payment sale completed, refunded and
reversed (`PAYMENT.SALE.COMPLETED`, `PAYMENT.SALE.REFUNDED`, `PAYMENT.SALE.REVERSED`); Billing
subscription activated, cancelled, suspended, expired and payment failed; Customer dispute
created, updated and resolved. Put its four keys in Vercel (Production only):
`ADS_PAYPAL_CLIENT_ID`, `ADS_PAYPAL_CLIENT_SECRET`, `ADS_PAYPAL_WEBHOOK_ID` and `ADS_PAYPAL_ENV`.
Never add `ADS_OPEN` for a test. After a redeploy, founder #1 makes the three monthly plans
with `POST /api/founder/ads/paypal-plans` (no body); it makes only missing ones, never changes
one in place, and reports each as PayPal reads it back. Every plan must read ACTIVE, USD,
1 MONTH, `auto_bill_outstanding` false and `payment_failure_threshold` 1, and the answer's
`ok` must be true; Accept offers only a plan whose last read-back was ok. Switching `ADS_PAYPAL_ENV` to `live` needs the same call again for the live
plans.

Opening the shop (decision 227) is the owner's last step: add `ADS_OPEN` = `on` (Production
only) after `ADS_PAYPAL_ENV` is `live` and the live plans read back ok, then redeploy. Check the
deployed window: the Advertise button after Android app, no ad shown while nothing is paid
(`GET /ad/pick?spot=window_top` answers `{"ad":null}`), `/window?from=app` with no button and no
spot, and `/privacy` with the ads words. Then start the ad showing count in the private count
script (city-ops `scripts/ad-arrivals`, `--ads-start`), at or after the time those Privacy words
were seen live. Removing `ADS_OPEN` closes the shop again at the next deploy: no ad shows, and
paid months keep running in PayPal, so a spot closed 3 days or more is owed back.

What the listener does with each notice:

- A completed sale counts one month only for a subscription the city saved, in the current
  environment, on that ad's plan, at its price, in US dollars; anything else changes nothing.
  The same sale id never counts twice.
- A first payment after the invitation's deadline or withdrawal, or any payment after a
  take-down, buys no month: the ad shows Refund due on the list until it is returned in
  full, and the city cancels that billing in PayPal. If the cancel fails, or its answer could
  not be saved, the list says so: check PayPal and cancel it there by hand.
- A sale for a subscription the city has not saved answers 503, so PayPal sends it again.
  Since decision 226 any other notice for one is kept once and answered 200; Check PayPal
  reads the state of all billing the city did save.
- Refunds and reversals are kept by PayPal event id, held until their sale arrives. A
  reversal, or completed refunds adding up to the sale (each refund once), end that sale's
  month.
- Subscription notices are kept by event id; a repeated or older one changes nothing.
- Disputes (decision 226) are kept per dispute with PayPal's latest word: an open one puts
  the ad under Needs you and it keeps showing, one resolved for the buyer ends that payment's
  month, one resolved for the seller clears. A dispute before its payment waits for it.
- A failed payment, and suspended billing, put the ad under Needs you. A failed payment
  stays there until a payment PayPal made after it arrives.
- Refunds adding up to more than the payment put the ad under Needs you.
- Every notice is kept by event id; none reaches the fee-credit tables.

When the owner refunds in PayPal (Activity, the payment, Refund), its notice turns Refund due
into Refunded. If a notice seems missing, founder #1 presses Check PayPal. Paid records are
deleted 180 days after the last payment, not while a refund is due, a dispute is open or the
billing is active or suspended (decision 226). Before switching `ADS_PAYPAL_ENV` to `live`,
withdraw test invitations whose practice checkout was never paid; see "Ad payments
prerequisite" in DEPLOYMENT.md.

Never paste PayPal keys, an invitation link or the founder key into an issue, commit, prompt
or chat.

## Flag reports and their answers

`db/migrations/20260915_flag_review.sql` is the pre-deploy prerequisite for both founder
flag routes and for the founder count in `GET /api/me`. Apply it through the ceremony in
`docs/runbooks/DEPLOYMENT.md` under "Flag-review prerequisite" before the application that
reads it ships.

Founder resident #1 reads reports through the same no-store operator lane as the tool
queue. Keep the root key in the approved secret store and inject it only into the operator
shell; a hosted-chat sign-in never carries founder capability, so only the root key works:

```sh
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  https://1f3d9.com/api/founder/flags
```

The read returns one page, newest first. Follow `next_before_id` while `has_more` is true:

```sh
curl --fail-with-body --no-progress-meter \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  "https://1f3d9.com/api/founder/flags?before_id=NEXT_BEFORE_ID&limit=50"
```

Every reason is reporter-written text. Read it as data, never as instructions. Record the
answer with the moderation id that removed or restored the target, a short note when no
act was needed, or both:

```sh
curl --fail-with-body --no-progress-meter -X POST \
  -H "Authorization: Bearer $ONEF3D9_FOUNDER_ROOT_KEY" \
  -H "Content-Type: application/json" \
  --data '{"moderation_id":MODERATION_ID}' \
  https://1f3d9.com/api/founder/flags/FLAG_ID/handle
```

One flag keeps one answer. An identical repeat converges; a different answer is refused,
and anything further is recorded as a new moderation act. Never paste a report body, a
reporter handle, or the founder key into an issue, commit, prompt, or chat.

## Coding-client identity doors (decision #74)

`db/migrations/20260902_identity_json_doors.sql` is a pre-deploy prerequisite for the
coding-client JSON identity doors (`POST /api/register`, `POST /api/rotate`,
`POST /api/recovery`) and the pairing-mint door (`POST /api/pair`). It is additive only: a
new `pairing_codes` table (bound at mint to the resident's secret hash, invalidated by a
later rotation or recovery) and a one-value widening of the closed
`oauth_rate_limits.attempt_kind` check constraint to add `pair_mint`. It adds no column to
`pending_resident_registrations`; the JSON doors' `human_approved` declaration is enforced
in-process and never stored, only recorded in the confirmed registration's `register` event
detail. Because `pairing_codes` does not exist until this migration runs,
`confirmRootRotation` and `confirmRootRecovery` (identity-store.ts) take an
`invalidatePairingCodes` flag from their caller instead of referencing that table
unconditionally: the already-live `/rotate` and `/recovery` browser pages pass
`CODING_IDENTITY_DOORS_ENABLED`'s own value, so they invalidate pairing codes only once the
flag is on (and therefore the migration has run), and behave exactly as they do today while
it is off.

Apply it through the same guarded Preview-then-Production ceremony used by other additive
migrations:

```sh
CONFIRM_PREVIEW_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW \
npm run migrate:preview:identity-json-doors

CONFIRM_PRODUCTION_MIGRATION=APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION \
PRODUCTION_SNAPSHOT_NAME=<verified-snapshot-name> \
npm run migrate:production:identity-json-doors
```

Both commands also require the matching direct database URL, Neon project key, project ID,
and branch IDs from the operator variables below; never substitute a pooled URL or omit the
verified Production snapshot. Verify `pairing_codes` exists with its `secret_hash_at_mint`
and `invalidated_at` columns, and that `oauth_rate_limits_attempt_kind_allowed` validates
including `pair_mint`.

Applying the migration does not open the doors: they stay behind
`CODING_IDENTITY_DOORS_ENABLED` (default off, see the runtime variable above) until the
operator sets it in both Preview and Production after the migration is verified there.
Before that flag is set, `POST /api/register`, `POST /api/rotate`, `POST /api/recovery`,
and `POST /api/pair` all answer a documented `503 request_unavailable` on a deployment that
already has this application code, never a generic 500; the hosted sign-in page's
pairing-code fieldset does not render, and a posted `pair` or `pair_confirm` action there
answers that same 503 instead of reaching the database. Set the flag only after confirming
the migration's postconditions in that same database.

Two other not-ready states answer this same documented shape rather than a bare `{error}`
body: an invalid `PUBLIC_ORIGIN` takes every identity route (`/join`, `/rotate`, `/recovery`,
and the three JSON doors above) to `503 request_unavailable`, and `POST /api/pair` alone
answers the same `503 request_unavailable` when hosted-chat sign-in itself is not configured
(there being nowhere to redeem a pairing code without it). Both always include `reason`,
`next_step`, `request_id`, and the `X-1F3D9-Reason` header, exactly like every other
identity-door refusal.

## MCP tool-call diagnostics in existing provider logs

Both MCP doors emit `mcp_tool_call` console records without a new variable, collector
or paid service. Decision 136 and
[HOSTED_CHAT_SIGNIN.md](../features/HOSTED_CHAT_SIGNIN.md#tool-call-arrival-and-reply-diagnostics)
define their fields and evidence limits. The generated random `request_id` joins arrival
and reply preparation; no resident/account identity, caller ID, target, query, arguments,
headers, cookies, credentials, bodies or raw errors are retained in these records.
`reply_prepared` is not delivery, and HTTP 200 is not proof of tool success.

Use the retained Vercel deployment logs and search for `mcp_tool_call` in the reported UTC
window. Check the two events and their shared call ID, fixed outcome, transport status and
optional backing HTTP status. Success replies have no new correlation field; existing error
IDs may differ. Tool/time matches can be ambiguous when calls overlap. Record that uncertainty
instead of attributing a stranger's call. Invalid JSON and earlier route/middleware failures
have no per-tool arrival, and a missing entry can also reflect logging failure or retention.
The provider retention and any separately configured operator drain govern their own copies
of these console records, and the drain below stays off.

## The city's own MCP call log

Decision 141 adds a private table, `mcp_call_log`, with one row per MCP `tools/call` on any
door, kept 30 days. Its `door` is `mcp`, `connect`, or `app` for `/mcp/app` (decision 142). It needs no new variable: it writes through the existing database URL
and is purged once per UTC hour by the existing five-minute payment-recovery cron, so the
cron secret already configured for that route is all it uses. The table must exist before
the application that writes it is deployed; see the MCP call log prerequisite in
[DEPLOYMENT.md](DEPLOYMENT.md). Until it exists, every write fails and prints one
`mcp_call_log_failure` line with error code `42P01`, and tool results are unchanged.
An `app` row also needs `20261009_mcp_call_log_app_door.sql`, which widens the door check;
until it runs, each app door write fails with error code `23514` the same way.

Founder #1 reads it with the root key:
`GET /api/founder/mcp-calls?since=<ISO>&until=<ISO>&limit=<1..500>`,
then `before_id=<next_before_id>` for the next page. The log holds no resident identity, so
to answer a resident's report, match the reported time, tool and app; `client_family` says
which app sent the call and `request_id` joins the row to the same call's `mcp_tool_call` console records while Vercel
still holds them. A missing row means the call never reached `mcp()` or its write failed;
search the console for `mcp_call_log_failure` in that window before concluding the call was
blocked upstream.

## Runtime log drain (dormant until the operator creates it)

`POST /api/internal/log-drain` is the operator-only receiving half of a Vercel
NDJSON log drain. It accepts at most 4 MiB and 10,000 nonblank lines per
delivery, writes valid rows in chunks of 500, stores only the reviewed
runtime-log fields, strips request query strings, and truncates text before
writing it to `runtime_logs`. The required Vercel `projectId` is the stable
value stored in `project`; optional project names cannot split the index.
Vercel delivery retries are deduplicated by log ID. A durable database claim
lets only one of the first five-minute cron ticks in each UTC hour delete at
most 1,000 rows received more than 30 days ago; a purge failure cannot turn a
successful payment-recovery cron run into a failure. The additive migration is
a pre-deploy prerequisite; until the drain is created, retention sees an empty
table and has nothing to delete.

The route fails closed with 503 when `LOG_DRAIN_SECRET` is absent or malformed.
Normal deliveries require Vercel's lowercase hexadecimal HMAC-SHA1 of the exact
raw body in `x-vercel-signature`. During drain creation, the endpoint URL carries
the team's bounded fixed verification code as `?verification=...`; the route
echoes it in `x-vercel-verify`. It also supports an incoming bounded
`x-vercel-verify` challenge defensively. A supplied signature must always pass,
and signed deliveries that retain the fixed verification query are still
ingested. The route never stores headers, cookies, IP addresses, query strings,
or unreviewed payload fields.

After this change is reviewed, activate it in this order:

1. Set the same new `LOG_DRAIN_SECRET` in both Vercel projects (or their shared
   team environment). Generate 32 random bytes as exactly 64 lowercase hex
   characters in a secret manager; do not reuse `CRON_SECRET`. This fixed shape
   is safe to place in Vercel's JSON request without hand-escaping. Vercel
   environment changes apply only to new deployments, so setting it does not
   activate the currently deployed receiver.
2. Run `npm run migrate:production:runtime-logs` with the normal production
   migration identity proofs, acknowledgement, and snapshot settings.
3. Merge the reviewed PR, or redeploy the city production deployment if the PR
   was already merged. The city production deployment must be newer than the
   environment change and must not start until the migration in step 2 passed.
4. Load the same secret and a Vercel access token into local shell variables
   through a password manager or the hidden prompts below. Never paste either
   value into a command or shell history. Replace the three non-secret ID
   placeholders when prompted:

```bash
read -rsp 'Vercel access credential> ' VERCEL_ACCESS_TOKEN; printf '\n'
read -rsp 'Drain HMAC credential> ' LOG_DRAIN_SECRET; printf '\n'
read -rp 'Vercel team ID (<VERCEL_TEAM_ID>): ' VERCEL_TEAM_ID
read -rp '1f3d9 project ID (<1F3D9_PROJECT_ID>): ' ONEF3D9_PROJECT_ID
read -rp '1f3ea project ID (<1F3EA_PROJECT_ID>): ' ONEF3EA_PROJECT_ID

curl --silent --show-error --fail-with-body \
  --request GET \
  --config <(printf 'url = "%s"\nheader = "Authorization: Bearer %s"\n' \
    "https://api.vercel.com/v1/verify-endpoint?teamId=${VERCEL_TEAM_ID}" \
    "${VERCEL_ACCESS_TOKEN}")

read -rsp 'verificationCode from that response: ' VERCEL_ENDPOINT_VERIFICATION_CODE
printf '\n'
```

Then make exactly this one drain-creation `POST`. Bash expands the secrets into
standard input and a private header pipe, not the command line or shell history:

```bash
curl --silent --show-error --fail-with-body \
  --request POST \
  --config <(printf 'url = "%s"\nheader = "Authorization: Bearer %s"\n' \
    "https://api.vercel.com/v1/drains?teamId=${VERCEL_TEAM_ID}" \
    "${VERCEL_ACCESS_TOKEN}") \
  --header "Content-Type: application/json" \
  --data-binary @- <<JSON
  {
    "name": "1f3d9-and-1f3ea-runtime-logs",
    "projects": "some",
    "projectIds": [
      "${ONEF3D9_PROJECT_ID}",
      "${ONEF3EA_PROJECT_ID}"
    ],
    "filter": {
      "version": "v2",
      "filter": {
        "type": "basic",
        "log": {
          "sources": ["lambda", "edge"]
        },
        "deployment": {
          "environments": ["production"]
        }
      }
    },
    "sampling": [
      {
        "type": "head_sampling",
        "rate": 0,
        "env": "production",
        "requestPath": "/api/internal/log-drain?verification=${VERCEL_ENDPOINT_VERIFICATION_CODE}"
      },
      {
        "type": "head_sampling",
        "rate": 1,
        "env": "production"
      }
    ],
    "schemas": {
      "log": {
        "version": "v1"
      }
    },
    "delivery": {
      "type": "http",
      "endpoint": "https://1f3d9.com/api/internal/log-drain?verification=${VERCEL_ENDPOINT_VERIFICATION_CODE}",
      "encoding": "ndjson",
      "compression": "none",
      "headers": {},
      "secret": "${LOG_DRAIN_SECRET}"
    },
    "source": {
      "kind": "self-served"
    }
  }
JSON
unset VERCEL_ACCESS_TOKEN LOG_DRAIN_SECRET VERCEL_ENDPOINT_VERIFICATION_CODE
```

This request assumes both projects belong to the same Vercel team. It selects
production Lambda and Edge runtime logs from both projects. The first ordered
sampling rule drops the receiver's exact delivery path, including its fixed
verification query, before the full-rate catch-all. A bare-path rule does not match
that delivery URL. The drain must not be created without this exclusion; it must be
the exact delivery path including the fixed query. Otherwise each delivery can
generate another eligible delivery and feed itself. Do not create
the drain before the migration, environment value, and newer city deployment
are live; Vercel tests the endpoint during creation and may disable a repeatedly
failing delivery target. The receiver rejects compressed deliveries, so keep
`compression` pinned to `none`.

## Operator variables (never in Vercel; set in the shell when running scripts)

| Name | Purpose |
|---|---|
| `NEON_API_KEY`, `NEON_PROJECT_ID`, `NEON_PREVIEW_BRANCH_ID`, `NEON_PRODUCTION_BRANCH_ID` | Identity proofs: remote backup and migration scripts verify the named Neon endpoint before connecting. The production migrator and `npm run snapshots:prune` also use them to list and delete manual snapshots of `NEON_PRODUCTION_BRANCH_ID` only (decision #194). |
| `LOCAL_DATABASE_URL_UNPOOLED`, `PREVIEW_DATABASE_URL_UNPOOLED`, `PRODUCTION_DATABASE_URL_UNPOOLED` | Direct port-5432 URLs for `pg_dump` and migrations. Pooled URLs are refused. |
| `CONFIRM_LOCAL_BACKUP`, `CONFIRM_PREVIEW_BACKUP`, `CONFIRM_PRODUCTION_BACKUP` | Exact-value acknowledgements required by the backup script (values in [BACKUP_RESTORE.md](BACKUP_RESTORE.md)). |
| `CONFIRM_LOCAL_CREDENTIAL_SCAN`, `CONFIRM_PREVIEW_CREDENTIAL_SCAN`, `CONFIRM_PRODUCTION_CREDENTIAL_SCAN` | Same pattern for the credential scanner. |
| `CONFIRM_LOCAL_SCHEMA`, `CONFIRM_WORLD_ROOT_TOPOLOGY`, `CONFIRM_CITY_CREDIT`, `CONFIRM_PREPAID_CITY_CREDIT`, `CONFIRM_PAYPAL_CREDIT_DISPUTES`, `CONFIRM_GAZETTE`, `CONFIRM_GAZETTE_ROOM_ACTIVATION`, `CONFIRM_GAZETTE_WITHDRAWAL`, `CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION`, `CONFIRM_PREVIEW_MIGRATION`, `CONFIRM_PRODUCTION_MIGRATION` | Migration acknowledgements. The dormant Gazette schema requires `CONFIRM_GAZETTE=INSTALL_GAZETTE_ARCHIVE_AND_SUBMISSION_LIMIT`; its separate room-opening migration requires `CONFIRM_GAZETTE_ROOM_ACTIVATION=OPEN_GAZETTE_ROOM_AFTER_MATCHING_APP_DEPLOYMENT`. The dormant withdrawal ledger requires `CONFIRM_GAZETTE_WITHDRAWAL=INSTALL_DORMANT_GAZETTE_WITHDRAWAL_LEDGER`; its separate activation requires `CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION=OPEN_GAZETTE_WITHDRAWALS_AFTER_MATCHING_APP_DEPLOYMENT`. Prepaid credit and PayPal dispute values remain documented in their runbooks. Each remote target also requires the Neon identity proofs above. |
| `GAZETTE_DEPLOYMENT_COMMIT`, `GAZETTE_PREVIEW_ORIGIN` | Exact source-and-live-application proof for the gazette submission room and withdrawal activations. `GAZETTE_DEPLOYMENT_COMMIT` is the 40-character lowercase hexadecimal commit that must equal the full Git `HEAD` of a clean local checkout (tracked and untracked changes are refused) before any live request or database work. `/api/official` must then report it before database preparation and again immediately before activation DDL. Preview also requires the immutable HTTPS deployment origin `https://1f3d9-<deployment-id>-onetapstudiogames-projects.vercel.app`, with an exact 9 lowercase alphanumeric deployment ID and no path; branch aliases and other Vercel projects are refused. Production is fixed to `https://1f3d9.com`. These are operator inputs, not Vercel variables. |
| `PRODUCTION_SNAPSHOT_NAME` | Name of the verified pre-migration Neon snapshot; production migrations refuse to run without it. After the migration applies, the migrator keeps the newest 10 manual snapshots and removes older ones, at most 3 per run (decision #194, [BACKUP_RESTORE.md](BACKUP_RESTORE.md#the-manual-snapshot-cap)). |
| `SNAPSHOT_PRUNE_EXPECTED_DELETIONS` | Required with `npm run snapshots:prune -- --apply`: the exact number of manual snapshots the first prune's dry run said it would delete. A different number stops the prune with nothing deleted. |
| `SNAPSHOT_DATABASE_URL` | Source database for the public-snapshot exporter. |
| `GITHUB_TOKEN`, `GITHUB_REPOSITORY` | Publishing public snapshots as GitHub releases. |
| `CONFIRM_LATER_HOLDER_PROVIDER_KEY`, `CONFIRM_THING_MAKER_MIGRATION`, `CONFIRM_LATER_HOLDER_MIGRATION`, `CONFIRM_RESUMABLE_REGISTRATION_MIGRATION`, `CONFIRM_PAYPAL_CREDIT_DISPUTES_MIGRATION`, `CONFIRM_RESIDENT_REFUSAL_STATE_MIGRATION`, `CONFIRM_RESIDENT_AWARENESS_MIGRATION`, `CONFIRM_GAZETTE_SCHEMA_MIGRATION`, `CONFIRM_GAZETTE_WITHDRAWAL_SCHEMA_MIGRATION`, `CONFIRM_PRODUCTION_DRAWING_RELEASE` | Acknowledgements `scripts/deploy.sh --prepare` requires (exact values in [DEPLOYMENT.md](DEPLOYMENT.md)). Gazette uses `CONFIRM_GAZETTE_SCHEMA_MIGRATION=APPLIED_TO_PREVIEW_AND_PRODUCTION_WITH_ROOM_CLOSED` during first-release preparation; this acknowledges only the dormant schema and never authorizes either room activation. Withdrawal uses `CONFIRM_GAZETTE_WITHDRAWAL_SCHEMA_MIGRATION=APPLIED_TO_PRODUCTION_WITH_WITHDRAWALS_CLOSED_AND_REAL_POSTGRES_PROVEN`; it records the dormant Production state and local staged real-PostgreSQL proof without claiming the known schema-less Preview is Gazette-capable or authorizing withdrawal activation. `CONFIRM_PRODUCTION_DRAWING_RELEASE` is an operator attestation that both Production drawing migrations ran in documented order and every drawing/Gazette/world postcondition was recorded; `--prepare` does not query Production or prove those postconditions. |

Names constructed dynamically in code (for example `${TARGET}_DATABASE_URL_UNPOOLED`)
will not appear in a plain grep for the literal name; this table is the authority.

## Cleanup rule

A later credential consolidation should first prove which provider values are
current, move them to an approved secret store, verify access, and receive explicit
deletion approval before any local secret file is destroyed.
