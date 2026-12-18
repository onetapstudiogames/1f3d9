import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  resolveMigrationRun,
  splitSqlStatements,
} from '../../scripts/migrate.ts'
import {
  migrationDdl,
  schemaDdl,
  schemaStatement,
} from '../helpers/migrate-fixtures/index.ts'

export function registerCommunitySchemaTests(): void {
  const communityToolSubmissionsMigrationFile =
    'db/migrations/20260901_community_tool_submissions.sql' as const
  const communityToolSubmissionPrivacyMigrationFile =
    'db/migrations/20260901_community_tool_submission_privacy.sql' as const

  test('community tool queue migration is additive and uses the guarded remote ceremony', () => {
    const run = resolveMigrationRun(
      ['--target', 'preview', '--migration', 'community-tool-submissions'],
      {
        CONFIRM_PREVIEW_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW',
        NEON_API_KEY: 'secret-neon-key',
        NEON_PROJECT_ID: 'project-one',
        NEON_PREVIEW_BRANCH_ID: 'branch-preview',
        NEON_PRODUCTION_BRANCH_ID: 'branch-production',
        PREVIEW_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      },
    )
    assert.equal(run.migrationFile, communityToolSubmissionsMigrationFile)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(communityToolSubmissionsMigrationFile)
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS community_tool_submissions/iu)
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS community_tool_submission_limits/iu)

    const privacyRun = resolveMigrationRun(
      ['--target', 'preview', '--migration', 'community-tool-submission-privacy'],
      {
        CONFIRM_PREVIEW_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW',
        NEON_API_KEY: 'secret-neon-key',
        NEON_PROJECT_ID: 'project-one',
        NEON_PREVIEW_BRANCH_ID: 'branch-preview',
        NEON_PRODUCTION_BRANCH_ID: 'branch-production',
        PREVIEW_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      },
    )
    assert.equal(privacyRun.migrationFile, communityToolSubmissionPrivacyMigrationFile)
    assert.equal(privacyRun.executionMode, 'transactional')
    const privacyDdl = migrationDdl(communityToolSubmissionPrivacyMigrationFile)
    assert.match(privacyDdl, /ALTER TABLE community_tool_submissions/iu)
    assert.match(privacyDdl, /submitter_ip_hash[\s\S]*DROP NOT NULL/iu)
    assert.match(privacyDdl, /UPDATE community_tool_submissions[\s\S]*submitter_ip_hash\s*=\s*NULL/iu)
    assert.match(privacyDdl, /title[\s\S]*operator_name[\s\S]*description/iu)
    assert.match(
      privacyDdl,
      /community_tool_submissions_pending_hash[\s\S]*community_tool_submissions[\s\S]*community_tool_submission_limits[\s\S]*RAISE EXCEPTION/iu,
    )

    const packageJson = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(
        packageJson.scripts?.[`migrate:${target}:community-tool-submissions`] ?? '',
        new RegExp(`--target ${target} --migration community-tool-submissions$`, 'u'),
      )
      assert.match(
        packageJson.scripts?.[`migrate:${target}:community-tool-submission-privacy`] ?? '',
        new RegExp(`--target ${target} --migration community-tool-submission-privacy$`, 'u'),
      )
    }
  })

  test('the free credit request migration is additive, guarded, and keeps the retirement cleanup body', () => {
    const file = 'db/migrations/20261207_free_credit_requests.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-free-credit-requests-20261207',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'free-credit-requests'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n/u)
    assert.match(ddl, /\nCOMMIT;\n$/u)
    assert.doesNotMatch(ddl, /\bDROP\b|ALTER TABLE|\r/u)
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS free_credit_request_limits[\s\S]*used BETWEEN 1 AND 3/u)
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS free_credit_requests[\s\S]*char_length\(post_url\) BETWEEN 10 AND 2048[\s\S]*outcome IN \('credited', 'declined'\)/u)
    // The cleanup is the 2026-11-09 body word for word, plus the one new line.
    const scrub = (text: string) => text.match(/CREATE OR REPLACE FUNCTION scrub_resident_private_payment_data[\s\S]*?\n\$\$;/u)?.[0] ?? ''
    const previous = scrub(migrationDdl('db/migrations/20261109_resident_retirement_private_data.sql'))
    assert.ok(previous.length > 0)
    assert.equal(scrub(ddl), previous.replace(
      '  DELETE FROM community_tool_submissions WHERE resident_id=target_id;\n',
      '  DELETE FROM community_tool_submissions WHERE resident_id=target_id;\n  DELETE FROM free_credit_requests WHERE resident_id=target_id;\n',
    ))
    // db/schema.sql now carries the next migration's cleanup body (decision 216), tested below.
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    for (const table of ['free_credit_request_limits', 'free_credit_requests']) {
      const migrated = splitSqlStatements(ddl).find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`))
      assert.ok(migrated)
      assert.equal(withoutComments(schemaStatement(table)), withoutComments(migrated))
    }
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:free-credit-requests`] ?? '',
        new RegExp(`--target ${target} --migration free-credit-requests$`, 'u'))
    }
  })

  test('the invitation card migration is additive, guarded, and keeps the retirement cleanup body plus one line', () => {
    const file = 'db/migrations/20261209_invitation_cards.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-invitation-cards-20261209',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'invitation-cards'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n/u)
    assert.match(ddl, /\nCOMMIT;\n$/u)
    // Only triggers are dropped and recreated; no table, index, function or row is.
    assert.doesNotMatch(ddl, /DROP TABLE|DROP INDEX|DROP FUNCTION|ALTER TABLE|\r/u)
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS invitation_cards[\s\S]*char_length\(message\) BETWEEN 1 AND 280[\s\S]*days IN \(1, 7, 30\)/u)
    assert.match(ddl, /CREATE UNIQUE INDEX IF NOT EXISTS invitation_cards_one_open_pair\s+ON invitation_cards \(pair_low, pair_high\) WHERE ended_at IS NULL;/u)
    // The cleanup is the 2026-12-07 body word for word, plus the one new line.
    const scrub = (text: string) => text.match(/CREATE OR REPLACE FUNCTION scrub_resident_private_payment_data[\s\S]*?\n\$\$;/u)?.[0] ?? ''
    const previous = scrub(migrationDdl('db/migrations/20261207_free_credit_requests.sql'))
    assert.ok(previous.length > 0)
    assert.equal(scrub(ddl), previous.replace(
      '  DELETE FROM free_credit_requests WHERE resident_id=target_id;\n',
      '  DELETE FROM free_credit_requests WHERE resident_id=target_id;\n  DELETE FROM invitation_cards WHERE sender_id=target_id OR recipient_id=target_id;\n',
    ))
    assert.equal(scrub(schemaDdl), scrub(ddl))
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    const migrated = splitSqlStatements(ddl).find(statement => statement.includes('CREATE TABLE IF NOT EXISTS invitation_cards ('))
    assert.ok(migrated)
    assert.equal(withoutComments(schemaStatement('invitation_cards')), withoutComments(migrated))
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:invitation-cards`] ?? '',
        new RegExp(`--target ${target} --migration invitation-cards$`, 'u'))
    }
  })

  test('the talk availability migration is additive, guarded, and leaves the card table and the cleanup alone', () => {
    const file = 'db/migrations/20261210_talk_availability.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-talk-availability-20261210',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'talk-availability'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n/u)
    assert.match(ddl, /\nCOMMIT;\n$/u)
    // Only its own trigger is dropped and recreated; no table, index, function or row is touched.
    assert.doesNotMatch(ddl, /DROP TABLE|DROP INDEX|DROP FUNCTION|ALTER TABLE|CREATE OR REPLACE FUNCTION|invitation_cards|\r/u)
    assert.match(ddl, /SET LOCAL lock_timeout = '2s';/u)
    assert.match(ddl, /available_until <= set_at \+ interval '24 hours'/u)
    assert.match(ddl, /CREATE TRIGGER resident_active_write BEFORE INSERT OR UPDATE ON talk_availability/u)
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    for (const table of ['talk_availability', 'talk_notices']) {
      const migrated = splitSqlStatements(ddl).find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`))
      assert.ok(migrated, table)
      assert.equal(withoutComments(schemaStatement(table)), withoutComments(migrated), table)
    }
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:talk-availability`] ?? '',
        new RegExp(`--target ${target} --migration talk-availability$`, 'u'))
    }
  })

  test('the wait answers migration adds three guarded columns to wait_leases and nothing else (decision 218)', () => {
    const file = 'db/migrations/20261211_wait_answers.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-wait-answers-20261211',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'wait-answers'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n/u)
    assert.match(ddl, /\nCOMMIT;\n$/u)
    assert.doesNotMatch(ddl, /DROP |CREATE TABLE|CREATE INDEX|UPDATE |DELETE |INSERT |\r/u)
    assert.match(ddl, /SET LOCAL lock_timeout = '2s';/u)
    const altered = splitSqlStatements(ddl).find(statement => statement.includes('ALTER TABLE wait_leases'))
    assert.ok(altered)
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    const schemaText = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8')
    assert.ok(schemaText.includes(withoutComments(altered)), 'db/schema.sql carries the same ALTER TABLE')
    for (const column of ['empty_waits_in_row SMALLINT NOT NULL DEFAULT 0', 'start_line_change BIGINT', 'start_ping_change BIGINT']) {
      assert.match(withoutComments(altered), new RegExp(`ADD COLUMN IF NOT EXISTS ${column}`, 'u'))
    }
    assert.match(ddl, /CHECK \(empty_waits_in_row BETWEEN 0 AND 1000\)/u)
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:wait-answers`] ?? '',
        new RegExp(`--target ${target} --migration wait-answers$`, 'u'))
    }
  })

  test('the ad requests migration only creates four private tables and their indexes (decision 224)', () => {
    const file = 'db/migrations/20261216_ad_requests.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-ad-requests-20261216',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'ad-requests'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n-- Decision 224: /u, 'the migration names the decision it carries out')
    assert.match(ddl, /\nCOMMIT;\n$/u)
    assert.doesNotMatch(ddl, /\bDROP\b|ALTER TABLE|\bUPDATE \w+ SET|DELETE FROM|INSERT INTO|REFERENCES residents|\r/u)
    assert.match(ddl, /SET LOCAL lock_timeout = '2s';/u)
    assert.match(ddl, /used BETWEEN 1 AND 3/u)
    assert.match(ddl, /octet_length\(picture\) BETWEEN 1 AND 153600/u)
    assert.match(ddl, /token_hash TEXT NOT NULL UNIQUE/u)
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    const statements = splitSqlStatements(ddl)
    for (const table of ['ad_request_daily', 'ad_requests', 'ad_versions', 'ad_invitations']) {
      const migrated = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`))
      assert.ok(migrated, table)
      assert.equal(withoutComments(schemaStatement(table)), withoutComments(migrated))
    }
    const schemaText = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8')
    for (const index of ['ad_requests_status_idx', 'ad_versions_status_idx', 'ad_invitations_deadline_idx']) {
      const migrated = statements.find(statement => statement.includes(`CREATE INDEX IF NOT EXISTS ${index} `))
      assert.ok(migrated && schemaText.includes(withoutComments(migrated)), index)
    }
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:ad-requests`] ?? '',
        new RegExp(`--target ${target} --migration ad-requests$`, 'u'))
    }
  })

  test('the ad payments migration only creates five private tables and their indexes (decision 225)', () => {
    const file = 'db/migrations/20261217_ad_payments.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-ad-payments-20261217',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'ad-payments'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n-- Decision 225: /u, 'the migration names the decision it carries out')
    assert.match(ddl, /\nCOMMIT;\n$/u)
    assert.doesNotMatch(ddl, /\bDROP\b|ALTER TABLE|\bUPDATE \w+ SET|DELETE FROM|INSERT INTO|REFERENCES residents|paypal_credit_|city_credit_|\r/u)
    assert.match(ddl, /SET LOCAL lock_timeout = '2s';/u)
    // Payment records never go with a deleted version; only a never-paid checkout does.
    assert.match(ddl, /version_id BIGINT NOT NULL REFERENCES ad_versions\(id\) ON DELETE RESTRICT/u)
    assert.match(ddl, /subscription_id TEXT NOT NULL REFERENCES ad_subscriptions\(subscription_id\) ON DELETE RESTRICT/u)
    assert.match(ddl, /paypal_request_id TEXT NOT NULL UNIQUE/u)
    assert.match(ddl, /ON ad_subscriptions \(version_id\) WHERE state IN \('approval_pending', 'active', 'suspended'\)/u)
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    const statements = splitSqlStatements(ddl)
    for (const table of ['ad_paypal_plans', 'ad_checkout_attempts', 'ad_subscriptions', 'ad_sales', 'ad_money_events']) {
      const migrated = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`))
      assert.ok(migrated, table)
      assert.equal(withoutComments(schemaStatement(table)), withoutComments(migrated))
    }
    const schemaText = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8')
    for (const index of ['ad_checkout_attempts_one_open', 'ad_subscriptions_one_live', 'ad_sales_subscription_idx', 'ad_money_events_held_idx']) {
      const migrated = statements.find(statement => statement.includes(`INDEX IF NOT EXISTS ${index}`))
      assert.ok(migrated && schemaText.includes(withoutComments(migrated)), index)
    }
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:ad-payments`] ?? '',
        new RegExp(`--target ${target} --migration ad-payments$`, 'u'))
    }
  })

  test('the ad money problems migration only adds two empty sale columns and one private dispute table (decision 226)', () => {
    const file = 'db/migrations/20261218_ad_money_problems.sql' as const
    const environment = {
      CONFIRM_PRODUCTION_MIGRATION: 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION',
      NEON_API_KEY: 'secret-neon-key',
      NEON_PROJECT_ID: 'project-one',
      NEON_PRODUCTION_BRANCH_ID: 'branch-production',
      PRODUCTION_DATABASE_URL_UNPOOLED: 'postgres://role@example.neon.tech/db',
      PRODUCTION_SNAPSHOT_NAME: 'pre-ad-money-problems-20261218',
    }
    const run = resolveMigrationRun(['--target', 'production', '--migration', 'ad-money-problems'], environment)
    assert.equal(run.migrationFile, file)
    assert.equal(run.executionMode, 'transactional')
    const ddl = migrationDdl(file)
    assert.match(ddl, /^BEGIN;\n-- Decision 226: /u, 'the migration names the decision it carries out')
    assert.match(ddl, /\nCOMMIT;\n$/u)
    // No foreign key (a dispute may come before its payment), and nothing but the new table and its index.
    const code = ddl.replace(/--[^\n]*/gu, '')
    assert.doesNotMatch(code, /\bDROP\b|\bUPDATE \w+ SET|DELETE FROM|INSERT INTO|REFERENCES|paypal_credit_|city_credit_|\r/u)
    assert.match(ddl, /SET LOCAL lock_timeout = '2s';/u)
    const withoutComments = (statement: string | undefined) => (statement ?? '').replace(/^(?:--[^\n]*\n)+/u, '')
    const statements = splitSqlStatements(ddl)
    // Only two ALTER TABLE statements, each adding one nullable column with no default.
    const alters = statements.filter(statement => /ALTER TABLE/u.test(statement)).map(withoutComments)
    assert.deepEqual(alters, [
      'ALTER TABLE ad_sales ADD COLUMN IF NOT EXISTS refund_due_at TIMESTAMPTZ',
      'ALTER TABLE ad_sales ADD COLUMN IF NOT EXISTS found_refunded_at TIMESTAMPTZ',
    ])
    const schemaText = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8')
    for (const statement of alters) assert.ok(schemaText.includes(statement), statement)
    const migrated = statements.find(statement => statement.includes('CREATE TABLE IF NOT EXISTS ad_disputes ('))
    assert.ok(migrated)
    assert.equal(withoutComments(schemaStatement('ad_disputes')), withoutComments(migrated))
    const index = statements.find(statement => statement.includes('INDEX IF NOT EXISTS ad_disputes_sale_idx'))
    assert.ok(index && schemaText.includes(withoutComments(index)))
    assert.equal(statements.filter(statement => /CREATE (?:TABLE|INDEX)/u.test(statement)).length, 2)
    const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts?: Record<string, string> }
    for (const target of ['preview', 'production'] as const) {
      assert.match(packageJson.scripts?.[`migrate:${target}:ad-money-problems`] ?? '',
        new RegExp(`--target ${target} --migration ad-money-problems$`, 'u'))
    }
  })

  test('PL/pgSQL dollar-quoted bodies stay inside one migration statement', () => {
    const ddl = `
      CREATE OR REPLACE FUNCTION keep_history() RETURNS trigger
      LANGUAGE plpgsql AS $function$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'history; cannot be deleted';
        END IF;
        RETURN NEW;
      END
      $function$;

      CREATE TABLE audit_log (id integer);
    `

    const statements = splitSqlStatements(ddl)

    assert.equal(statements.length, 2)
    assert.match(statements[0]!, /RAISE EXCEPTION 'history; cannot be deleted';/)
    assert.match(statements[0]!, /END IF;/)
    assert.match(statements[0]!, /\$function\$/)
    assert.equal(statements[1], 'CREATE TABLE audit_log (id integer)')
  })

  test('schema migration reconnects valid legacy open offers to their asset mutex', () => {
    const statements = splitSqlStatements(schemaDdl)

    for (const [table, type] of [['places', 'place'], ['things', 'thing'], ['kinds', 'kind']] as const) {
      assert.ok(statements.some(statement =>
        new RegExp(`UPDATE\\s+${table}\\b`, 'i').test(statement) &&
        /FROM\s+transfer_offers/i.test(statement) &&
        new RegExp(`asset_type\\s*=\\s*'${type}'`, 'i').test(statement) &&
        /status\s*=\s*'open'/i.test(statement) &&
        /active_offer_id\s+IS\s+NULL/i.test(statement)
      ), `missing legacy ${type} offer backfill`)
    }
  })

  test('world offers extend direct transfers without weakening their buyer binding', () => {
    const offers = schemaStatement('transfer_offers')

    assert.match(offers, /channel\s+TEXT\s+NOT NULL\s+DEFAULT\s+'direct'/i)
    assert.match(offers, /channel\s+IN\s*\(\s*'direct'\s*,\s*'world'\s*\)/i)
    assert.doesNotMatch(offers, /buyer_id\s+INTEGER\s+NOT NULL/i)
    assert.match(offers, /market_origin\s+TEXT\s+NOT NULL\s+DEFAULT\s+'https:\/\/1f3ea\.com'/i)
    for (const column of ['market_draft_id', 'market_listing_id', 'market_checkout_id']) {
      assert.match(offers, new RegExp(`\\b${column}\\b`, 'i'))
    }
    assert.match(offers, /channel\s*=\s*'direct'[\s\S]*buyer_id\s+IS\s+NOT\s+NULL/i)
    assert.match(offers, /channel\s*=\s*'world'[\s\S]*asset_type\s*=\s*'thing'/i)
    assert.match(schemaDdl, /ALTER\s+TABLE\s+transfer_offers\s+ALTER\s+COLUMN\s+buyer_id\s+DROP\s+NOT\s+NULL/i)
    assert.match(offers, /market_buyer\s+TEXT/i)
    assert.match(schemaDdl, /NEW\.market_buyer\s+IS\s+DISTINCT\s+FROM\s+OLD\.market_buyer/i)
  })

  test('world market identifiers are unique public bindings, not arbitrary origins', () => {
    assert.match(
      schemaDdl,
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+transfer_offers_world_draft[\s\S]*market_draft_id[\s\S]*channel\s*=\s*'world'/i,
    )
    assert.match(
      schemaDdl,
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+transfer_offers_world_checkout[\s\S]*market_checkout_id[\s\S]*IS\s+NOT\s+NULL/i,
    )
    assert.match(schemaDdl, /market_origin\s*=\s*'https:\/\/1f3ea\.com'/i)
  })

  test('offer history trigger rejects claims without an active buyer reservation', () => {
    assert.match(
      schemaDdl,
      /NEW\.status\s*=\s*'claimed'[\s\S]*OLD\.reserved_by\s+IS\s+DISTINCT\s+FROM\s+OLD\.buyer_id[\s\S]*OLD\.reserved_until\s*<=\s*clock_timestamp\(\)/i,
    )
    assert.match(
      schemaDdl,
      /NEW\.status\s*=\s*'canceled'[\s\S]*OLD\.reserved_until\s*[^\n]*>\s*clock_timestamp\(\)/i,
    )
    assert.match(
      schemaDdl,
      /OLD\.pending_x402_tx_hash\s+IS\s+NOT\s+NULL\s+AND\s+reservation_changed[\s\S]*pending x402 reservation is immutable/i,
    )
    assert.match(
      schemaDdl,
      /CREATE\s+TRIGGER\s+sale_payments_match_world_offer\s+BEFORE\s+INSERT\s+ON\s+sale_payments/i,
    )
    assert.match(
      schemaDdl,
      /NEW\.block_time\s+IS\s+NULL[\s\S]*date_trunc\('second',\s*world_offer\.reserved_at\)[\s\S]*NEW\.block_time\s+>=\s+date_trunc\('second',\s*world_offer\.reserved_until\)/i,
    )
  })

  test('fresh and upgraded world constraints use one stable set of names', () => {
    for (const name of [
      'transfer_offers_channel_allowed',
      'transfer_offers_market_origin_fixed',
      'transfer_offers_market_ids_positive',
      'transfer_offers_reservation_complete',
      'transfer_offers_distinct_parties',
      'transfer_offers_reserved_buyer',
      'transfer_offers_five_minute_reservation',
      'transfer_offers_status_timestamps',
      'transfer_offers_reservation_wallet_state',
      'transfer_offers_channel_state',
      'transfer_offers_pending_x402_state',
    ]) {
      assert.match(schemaDdl, new RegExp(`CONSTRAINT\\s+${name}\\b`, 'i'))
    }
  })

  test('x402 payment attempts are durable before settlement or final product writes', () => {
    const attempts = schemaStatement('payment_attempts')

    assert.match(attempts, /public_id\s+TEXT\s+PRIMARY KEY/i)
    assert.match(attempts, /actor_id\s+INTEGER\s+NOT NULL\s+REFERENCES\s+residents\(id\)/i)
    assert.match(attempts, /operation\s+TEXT\s+NOT NULL/i)
    assert.match(attempts, /request_hash\s+TEXT/i)
    assert.match(attempts, /request_json\s+JSONB/i)
    assert.match(attempts, /method\s+TEXT/i)
    assert.match(attempts, /token\s+TEXT/i)
    assert.match(attempts, /amount_units\s+BIGINT/i)
    assert.match(attempts, /x402_nonce\s+TEXT/i)
    assert.match(attempts, /x402_payload_digest\s+TEXT/i)
    assert.match(attempts, /tx_hash\s+TEXT\s+UNIQUE/i)
    assert.match(attempts, /finalized_block_number\s+BIGINT/i)
    assert.match(attempts, /response_status\s+SMALLINT/i)
    assert.match(schemaDdl, /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+payment_attempts_x402_nonce/i)
    assert.match(schemaDdl, /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+payment_attempts_one_live_target/i)
  })

  test('round-two state tables are created idempotently', () => {
    for (const table of [
      'resident_presence',
      'place_law_changes',
      'active_labels',
      'active_blocks',
      'action_runs',
      'action_resolutions',
      'pending_effects',
      'effect_resolutions',
      'moderation_actions',
      'payment_attempts',
    ]) {
      schemaStatement(table)
    }
  })

  test('resident presence permits residents without a current place or home', () => {
    const presence = schemaStatement('resident_presence')

    assert.match(presence, /resident_id\s+INTEGER\s+PRIMARY KEY\s+REFERENCES\s+residents\s*\(id\)/i)
    assert.match(presence, /current_place_id\s+INTEGER\s+REFERENCES\s+places\s*\(id\)/i)
    assert.match(presence, /home_place_id\s+INTEGER\s+REFERENCES\s+places\s*\(id\)/i)
    assert.doesNotMatch(presence, /current_place_id\s+INTEGER\s+NOT NULL/i)
    assert.doesNotMatch(presence, /home_place_id\s+INTEGER\s+NOT NULL/i)
  })

  test('blocks expire and the database cannot represent a blocked go-home action', () => {
    const blocks = schemaStatement('active_blocks')

    assert.match(blocks, /action_name\s+TEXT\s+NOT NULL\s+CHECK\s*\([^)]*action_name\s+IN\s*\([^)]*'move'[^)]*\)\s*\)/is)
    assert.doesNotMatch(blocks, /action_name\s+IN\s*\([^)]*'go_home'/is)
    assert.match(blocks, /expires_at\s+TIMESTAMPTZ\s+NOT NULL/i)
    assert.match(blocks, /CHECK\s*\(expires_at\s*>\s*created_at\)/i)
    assert.match(blocks, /CHECK\s*\(expires_at\s*<=\s*created_at\s*\+\s*INTERVAL\s*'24 hours'\)/i)
  })

  test('laws and labels retain ordered, typed effect state', () => {
    const laws = schemaStatement('place_law_changes')
    const labels = schemaStatement('active_labels')

    assert.match(laws, /change_type\s+TEXT\s+NOT NULL\s+CHECK\s*\(change_type\s+IN\s*\('add',\s*'remove'\)\)/i)
    assert.match(laws, /position\s+SMALLINT/i)
    assert.match(laws, /change_type\s*=\s*'add'[\s\S]*position\s+IS\s+NOT\s+NULL[\s\S]*position\s*>=\s*0/i)
    assert.match(labels, /label\s+TEXT\s+NOT NULL/i)
    assert.match(labels, /target_type\s+IN\s*\('resident',\s*'place',\s*'thing',\s*'kind'\)/i)
  })

  test('scheduled effects carry immutable payload, due time, and bounded generation', () => {
    const pending = schemaStatement('pending_effects')

    assert.match(pending, /payload\s+JSONB\s+NOT NULL/i)
    assert.match(pending, /due_at\s+TIMESTAMPTZ\s+NOT NULL/i)
    assert.match(pending, /generation\s+SMALLINT\s+NOT NULL[^,]*CHECK\s*\(generation\s+BETWEEN\s+0\s+AND\s+8\)/i)
    assert.match(schemaDdl, /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+pending_effects_due[\s\S]*?\(place_id,\s*due_at,\s*id\)/i)
  })

  test('effect generations start at zero and advance exactly once from their parent', () => {
    assert.match(
      schemaDdl,
      /CREATE\s+TRIGGER\s+pending_effects_check_generation\s+BEFORE\s+INSERT\s+ON\s+pending_effects/i,
    )
    assert.match(schemaDdl, /parent_effect_id\s+IS\s+NULL[\s\S]*NEW\.generation\s*<>\s*0/i)
    assert.match(schemaDdl, /NEW\.generation\s*<>\s*parent_generation\s*\+\s*1/i)
  })

  test('actions and effects separate immutable requests from one resolution', () => {
    const actions = schemaStatement('action_runs')
    const actionResolutions = schemaStatement('action_resolutions')
    const pending = schemaStatement('pending_effects')
    const effectResolutions = schemaStatement('effect_resolutions')

    for (const column of ['destination_place_id', 'recipient_id', 'payload']) {
      assert.match(actions, new RegExp(`\\b${column}\\b`, 'i'))
      assert.match(pending, new RegExp(`\\b${column}\\b`, 'i'))
    }
    assert.match(pending, /action_id\s+BIGINT\s+REFERENCES\s+action_runs\s*\(id\)/i)
    assert.match(pending, /parent_effect_id\s+BIGINT\s+REFERENCES\s+pending_effects\s*\(id\)/i)
    assert.match(actionResolutions, /action_run_id\s+BIGINT\s+NOT NULL\s+UNIQUE\s+REFERENCES\s+action_runs\s*\(id\)/i)
    assert.match(effectResolutions, /pending_effect_id\s+BIGINT\s+NOT NULL\s+UNIQUE\s+REFERENCES\s+pending_effects\s*\(id\)/i)
    assert.match(actionResolutions, /status\s+TEXT\s+NOT NULL/i)
    assert.match(effectResolutions, /status\s+TEXT\s+NOT NULL/i)
  })

  test('moderation is founder-only remove-or-restore history', () => {
    const moderation = schemaStatement('moderation_actions')

    assert.match(moderation, /actor_id\s+INTEGER\s+NOT NULL\s+REFERENCES\s+residents\s*\(id\)[^,]*CHECK\s*\(actor_id\s*=\s*1\)/i)
    assert.match(moderation, /action\s+TEXT\s+NOT NULL\s+CHECK\s*\(action\s+IN\s*\('remove',\s*'restore'\)\)/i)
    assert.match(moderation, /target_type\s+IN\s*\([^)]*'resident'/i)
  })

  test('thing withdrawal keeps the row and freezes it as history', () => {
    const things = schemaStatement('things')

    assert.match(things, /open_to_use\s+BOOLEAN\s+NOT NULL\s+DEFAULT\s+FALSE/i)
    assert.match(things, /withdrawn_at\s+TIMESTAMPTZ/i)
    assert.match(schemaDdl, /CREATE\s+TRIGGER\s+things_keep_birth_history\s+BEFORE\s+UPDATE\s+OR\s+DELETE\s+ON\s+things/i)
    assert.match(schemaDdl, /OLD\.withdrawn_at\s+IS\s+NOT\s+NULL\s+AND\s+NEW\s+IS\s+DISTINCT\s+FROM\s+OLD/i)
    assert.match(schemaDdl, /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+things_place[\s\S]*WHERE\s+withdrawn_at\s+IS\s+NULL/i)
  })
}
