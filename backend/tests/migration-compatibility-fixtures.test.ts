import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MigrationCompatibilityFixtureRunner,
  MigrationFixtureAuthorizationError,
  SCHEMA_MIGRATION_FIXTURES,
} from '../src/db/migration-compatibility-fixtures.ts';

describe('Schema migration compatibility fixtures (#514)', () => {
  const ciActor = { id: 'ci-runner', role: 'ci' as const };

  it('normal & failure fixture paths: verifies additive, destructive, skipped-version, and future-record fixtures', () => {
    const runner = new MigrationCompatibilityFixtureRunner();
    const report = runner.runSuite(ciActor);

    assert.equal(report.allPassed, true);
    assert.equal(report.results.length, SCHEMA_MIGRATION_FIXTURES.length);

    const additive = report.results.find((r) => r.fixtureId === 'v1-to-v2-additive-settlement-columns');
    assert.equal(additive?.planReport.ok, true);
    assert.equal(additive?.upgradedRecordCount, 2);

    const destructive = report.results.find((r) => r.fixtureId === 'v1-to-v2-unapproved-drop-column');
    assert.equal(destructive?.planReport.ok, false);

    const unsupportedRecord = report.results.find((r) => r.fixtureId === 'unsupported-future-record-schema');
    assert.ok(unsupportedRecord?.recordError?.includes('not supported'));
  });

  it('retry path: idempotencyKey returns cached verification report without re-execution drift', () => {
    const runner = new MigrationCompatibilityFixtureRunner();
    const first = runner.runSuite(ciActor, SCHEMA_MIGRATION_FIXTURES, { idempotencyKey: 'gate-run-1' });
    const second = runner.runSuite(ciActor, SCHEMA_MIGRATION_FIXTURES, { idempotencyKey: 'gate-run-1' });

    assert.equal(first.alreadyProcessed, false);
    assert.equal(second.alreadyProcessed, true);
    assert.deepEqual(second.results, first.results);
  });

  it('authorization path: blocks anonymous and viewer actors', () => {
    const runner = new MigrationCompatibilityFixtureRunner();
    assert.throws(
      () => runner.runSuite({ id: '', role: 'anonymous' }),
      MigrationFixtureAuthorizationError
    );
    assert.throws(
      () => runner.runSuite({ id: 'v1', role: 'viewer' }),
      MigrationFixtureAuthorizationError
    );
  });
});
