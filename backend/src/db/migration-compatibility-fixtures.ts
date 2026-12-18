import { transformForRead } from '../schema/compatibility';
import { CURRENT_SCHEMA_VERSION } from '../schema/schema-version';
import {
  checkMigrationCompatibility,
  type MigrationCompatibilityOptions,
  type MigrationCompatibilityReport,
} from './migration-compatibility';
import type { MigrationPlan, PlannedAction } from './migration-safety';

export type MigrationFixtureActorRole = 'maintainer' | 'admin' | 'ci' | 'viewer' | 'anonymous';

export interface MigrationFixtureActor {
  id: string;
  role: MigrationFixtureActorRole;
}

export class MigrationFixtureAuthorizationError extends Error {
  readonly code = 'MIGRATION_FIXTURE_UNAUTHORIZED';
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 403) {
    super(message);
    this.name = 'MigrationFixtureAuthorizationError';
    this.httpStatus = httpStatus;
  }
}

export interface SchemaMigrationFixture {
  id: string;
  description: string;
  plan: MigrationPlan;
  options: MigrationCompatibilityOptions;
  sampleRecords: Array<Record<string, unknown>>;
  expectedPlanCompatible: boolean;
  expectedRecordUpgradeValid: boolean;
  rollbackSql: string[];
}

function makePlan(actions: PlannedAction[]): MigrationPlan {
  return {
    actions,
    creates: actions.filter((a) => a.kind.startsWith('create-') || a.kind === 'add-column'),
    destructive: actions.filter((a) => a.destructive),
    dataChanges: actions.filter((a) => a.touchesData),
    isConverged: actions.length === 0,
  };
}

export const SCHEMA_MIGRATION_FIXTURES: readonly SchemaMigrationFixture[] = [
  {
    id: 'v1-to-v2-additive-settlement-columns',
    description: 'Additive single-step upgrade adding nullable settlement_context and index onlegacy + v1.0 records',
    plan: makePlan([
      {
        kind: 'add-column',
        name: 'invoices.settlement_context',
        table: 'invoices',
        column: 'settlement_context',
        destructive: false,
        touchesData: false,
        sql: 'ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement_context JSONB;',
      },
      {
        kind: 'create-index',
        name: 'idx_invoices_seller_status',
        table: 'invoices',
        destructive: false,
        touchesData: false,
        sql: 'CREATE INDEX IF NOT EXISTS idx_invoices_seller_status ON invoices(seller_public_key, status);',
      },
    ]),
    options: { currentVersion: 1, targetVersion: 2 },
    sampleRecords: [
      // Unversioned legacy v0 record
      {
        id: 'inv-legacy-001',
        sellerPublicKey: 'G' + 'A'.repeat(55),
        amount: 42,
        memo: 'LEGACY-001',
      },
      // Explicit v1.0 record
      {
        id: 'inv-v1-002',
        sellerPublicKey: 'G' + 'B'.repeat(55),
        amount: 100,
        assetCode: 'USDC',
        memo: 'V1-002',
        status: 'PAID',
        _schemaVersion: CURRENT_SCHEMA_VERSION,
        version: 2,
      },
    ],
    expectedPlanCompatible: true,
    expectedRecordUpgradeValid: true,
    rollbackSql: [
      'DROP INDEX IF EXISTS idx_invoices_seller_status;',
      'ALTER TABLE invoices DROP COLUMN IF EXISTS settlement_context;',
    ],
  },
  {
    id: 'v1-to-v2-unapproved-drop-column',
    description: 'Destructive drop-column rejected when allowDestructive is not granted',
    plan: makePlan([
      {
        kind: 'drop-column',
        name: 'invoices.legacy_notes',
        table: 'invoices',
        column: 'legacy_notes',
        destructive: true,
        touchesData: true,
        sql: 'ALTER TABLE invoices DROP COLUMN legacy_notes;',
      },
    ]),
    options: { currentVersion: 1, targetVersion: 2, allowDestructive: false },
    sampleRecords: [],
    expectedPlanCompatible: false,
    expectedRecordUpgradeValid: true,
    rollbackSql: ['-- Restore invoices.legacy_notes from pre-migration snapshot'],
  },
  {
    id: 'v1-to-v3-skipped-version-jump',
    description: 'Multi-version jump (1 -> 3) rejected to enforce sequential single-step upgrades',
    plan: makePlan([
      {
        kind: 'add-column',
        name: 'invoices.trace_id',
        table: 'invoices',
        column: 'trace_id',
        destructive: false,
        touchesData: false,
        sql: 'ALTER TABLE invoices ADD COLUMN trace_id TEXT;',
      },
    ]),
    options: { currentVersion: 1, targetVersion: 3 },
    sampleRecords: [],
    expectedPlanCompatible: false,
    expectedRecordUpgradeValid: true,
    rollbackSql: ['ALTER TABLE invoices DROP COLUMN IF EXISTS trace_id;'],
  },
  {
    id: 'unsupported-future-record-schema',
    description: 'Future unsupported record version (99.0) fails record compatibility check cleanly',
    plan: makePlan([
      {
        kind: 'create-index',
        name: 'idx_noop',
        table: 'invoices',
        destructive: false,
        touchesData: false,
        sql: 'CREATE INDEX IF NOT EXISTS idx_noop ON invoices(id);',
      },
    ]),
    options: { currentVersion: 1, targetVersion: 2 },
    sampleRecords: [
      {
        id: 'inv-future-999',
        _schemaVersion: '99.0',
      },
    ],
    expectedPlanCompatible: true,
    expectedRecordUpgradeValid: false,
    rollbackSql: ['DROP INDEX IF EXISTS idx_noop;'],
  },
];

export interface FixtureVerificationResult {
  fixtureId: string;
  passed: boolean;
  planReport: MigrationCompatibilityReport;
  upgradedRecordCount: number;
  recordError?: string;
}

export interface FixtureSuiteReport {
  runId: string;
  alreadyProcessed: boolean;
  allPassed: boolean;
  results: FixtureVerificationResult[];
}

export class MigrationCompatibilityFixtureRunner {
  private readonly cache = new Map<string, FixtureSuiteReport>();

  runSuite(
    actor: MigrationFixtureActor,
    fixtures: readonly SchemaMigrationFixture[] = SCHEMA_MIGRATION_FIXTURES,
    options: { idempotencyKey?: string } = {}
  ): FixtureSuiteReport {
    if (!actor || !actor.id?.trim() || actor.role === 'anonymous') {
      throw new MigrationFixtureAuthorizationError('Authentication required to run migration compatibility gates', 401);
    }
    if (!['maintainer', 'admin', 'ci'].includes(actor.role)) {
      throw new MigrationFixtureAuthorizationError('Only maintainer, admin, or ci actors may run migration gates', 403);
    }

    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.cache.has(idemKey)) {
      return { ...this.cache.get(idemKey)!, alreadyProcessed: true };
    }

    const results: FixtureVerificationResult[] = [];
    for (const fixture of fixtures) {
      const planReport = checkMigrationCompatibility(fixture.plan, fixture.options);
      let recordUpgradeOk = true;
      let upgradedCount = 0;
      let recordError: string | undefined;

      try {
        for (const raw of fixture.sampleRecords) {
          const upgraded = transformForRead(raw);
          if (upgraded._schemaVersion !== CURRENT_SCHEMA_VERSION) {
            throw new Error(`Expected upgraded _schemaVersion ${CURRENT_SCHEMA_VERSION}, got ${upgraded._schemaVersion}`);
          }
          upgradedCount += 1;
        }
      } catch (err) {
        recordUpgradeOk = false;
        recordError = err instanceof Error ? err.message : String(err);
      }

      const passed =
        planReport.ok === fixture.expectedPlanCompatible &&
        recordUpgradeOk === fixture.expectedRecordUpgradeValid;

      results.push({
        fixtureId: fixture.id,
        passed,
        planReport,
        upgradedRecordCount: upgradedCount,
        recordError,
      });
    }

    const report: FixtureSuiteReport = {
      runId: idemKey ?? `mig-suite-${Date.now()}`,
      alreadyProcessed: false,
      allPassed: results.every((r) => r.passed),
      results,
    };

    if (idemKey) {
      this.cache.set(idemKey, report);
    }
    return report;
  }
}
