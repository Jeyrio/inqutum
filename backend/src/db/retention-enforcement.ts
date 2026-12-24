/**
 * Retention enforcement verification (#595).
 *
 * The sweep (retention-sweep.ts) proves that one apply run deleted what it
 * planned. It cannot prove that the policy is being *enforced* over time:
 * that sweeps actually run, that nothing protected was lost, and that purged
 * rows stay purged. This verifier answers those questions with reads only.
 *
 * Checks, in order:
 *
 *   1. overdue_records        Rows still present more than `graceDays` past
 *                             the day they became eligible. The policy is not
 *                             being enforced (no sweep, or a batch backlog).
 *   2. settlement_integrity   Transactions whose invoice no longer exists. A
 *                             settlement-linked invoice is never eligible, so
 *                             an orphan means protection failed somewhere.
 *   3. manifest_integrity     Each supplied prior deletion manifest still
 *                             matches the digest recorded with its sweep.
 *   4. purged_stay_purged     No id from a verified manifest is present again
 *                             (a restore from backup, or a delete that never
 *                             committed, would bring it back).
 *
 * Guarantees:
 *
 *  - Read-only. Every statement goes through a guard that refuses anything but
 *    SELECT, so a bug here can never delete or modify a row.
 *  - Table names are never taken from input unchecked: manifest tables must be
 *    in TABLE_CLASS, because they are interpolated into a query.
 *  - Bounded: at most MAX_MANIFEST_IDS ids across all manifests per run, and
 *    sample ids per finding are capped at `sampleLimit`.
 *  - Safe to retry. A database error is thrown as-is (retryable by the job
 *    worker); invalid input and refused authorization are not retried.
 *
 * See docs/RETENTION_ENFORCEMENT_VERIFICATION.md.
 */

import { TABLE_CLASS, type ClassifiedRecord } from './retention';
import {
  buildRetentionPlan,
  verifyDeletionManifest,
  type DeletionManifest,
  type RetentionDatabase,
} from './retention-sweep';
import type { JobWorker } from '../jobs/worker';
import { NonRetryableJobError } from '../jobs/job-types';

export const RETENTION_VERIFY_JOB = 'retention.verify';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GRACE_DAYS = 7;
const DEFAULT_SAMPLE_LIMIT = 10;
export const MAX_MANIFEST_IDS = 10_000;
const MAX_GRACE_DAYS = 365;

export type EnforcementCheckName =
  | 'overdue_records'
  | 'settlement_integrity'
  | 'manifest_integrity'
  | 'purged_stay_purged';

export type EnforcementFindingCode =
  | 'OVERDUE_RECORDS'
  | 'ORPHANED_SETTLEMENT'
  | 'MANIFEST_DIGEST_MISMATCH'
  | 'PURGED_RECORD_PRESENT';

export interface EnforcementFinding {
  code: EnforcementFindingCode;
  /** `critical`: protected data may be lost or purged data is back. `warning`: enforcement is behind. */
  severity: 'critical' | 'warning';
  check: EnforcementCheckName;
  table: string;
  count: number;
  /** At most `sampleLimit` ids, sorted, for the operator to inspect. */
  sampleIds: string[];
  detail: string;
  recovery: string;
}

export interface PriorSweepRecord {
  /** `deletionManifest` from a VerifiedSweepResult. */
  manifest: DeletionManifest;
  /** `manifestDigest` recorded with that result. */
  digest: string | null;
  /** Optional label for the report, e.g. the job id of the sweep. */
  label?: string;
}

export interface EnforcementOptions {
  now?: Date;
  /** Days past eligibility before a still-present row counts as overdue. Default 7. */
  graceDays?: number;
  tables?: string[];
  sampleLimit?: number;
  priorSweeps?: PriorSweepRecord[];
}

export interface EnforcementReport {
  /** `compliant`: no findings. `backlog`: warnings only. `violations`: at least one critical finding. */
  status: 'compliant' | 'backlog' | 'violations';
  checkedAt: string;
  graceDays: number;
  tables: string[];
  checks: Array<{ name: EnforcementCheckName; ok: boolean; skipped?: boolean }>;
  findings: EnforcementFinding[];
  counts: { overdue: number; orphanedSettlement: number; manifestMismatches: number; resurrected: number };
}

/** Invalid input: never retried, nothing was read. */
export class RetentionEnforcementInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionEnforcementInputError';
  }
}

/** Raised if any statement other than a SELECT reaches the database. */
export class RetentionReadOnlyViolation extends Error {
  constructor(statement: string) {
    super(`retention verification is read-only; refused statement: ${statement.trim().split(/\s+/)[0] ?? ''}`);
    this.name = 'RetentionReadOnlyViolation';
  }
}

/**
 * Wraps a database so only SELECT (or WITH ... SELECT) statements pass, and
 * drops transaction control so the planner can never open one.
 */
export function readOnlyDatabase(db: RetentionDatabase): RetentionDatabase {
  return {
    query(text: string, params?: unknown[]) {
      const head = text.trim().slice(0, 10).toUpperCase();
      if (!(head.startsWith('SELECT') || head.startsWith('WITH'))) {
        return Promise.reject(new RetentionReadOnlyViolation(text));
      }
      return db.query(text, params);
    },
  };
}

function sample(ids: string[], limit: number): string[] {
  return [...ids].sort().slice(0, limit);
}

function validate(options: EnforcementOptions): { graceDays: number; sampleLimit: number; tables: string[] } {
  const graceDays = options.graceDays ?? DEFAULT_GRACE_DAYS;
  if (!Number.isSafeInteger(graceDays) || graceDays < 0 || graceDays > MAX_GRACE_DAYS) {
    throw new RetentionEnforcementInputError(`graceDays must be an integer from 0 to ${MAX_GRACE_DAYS}`);
  }
  const sampleLimit = options.sampleLimit ?? DEFAULT_SAMPLE_LIMIT;
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 100) {
    throw new RetentionEnforcementInputError('sampleLimit must be an integer from 0 to 100');
  }
  const tables = options.tables ?? Object.keys(TABLE_CLASS);
  if (!Array.isArray(tables) || tables.some((t) => typeof t !== 'string' || !TABLE_CLASS[t])) {
    throw new RetentionEnforcementInputError('tables must name tables in the retention policy');
  }

  let total = 0;
  for (const sweep of options.priorSweeps ?? []) {
    if (!sweep || typeof sweep.manifest !== 'object' || sweep.manifest === null) {
      throw new RetentionEnforcementInputError('each prior sweep needs a manifest object');
    }
    for (const [table, ids] of Object.entries(sweep.manifest)) {
      if (!TABLE_CLASS[table]) throw new RetentionEnforcementInputError(`manifest names unknown table "${table}"`);
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id === '')) {
        throw new RetentionEnforcementInputError(`manifest ids for "${table}" must be non-empty strings`);
      }
      total += ids.length;
    }
  }
  if (total > MAX_MANIFEST_IDS) {
    throw new RetentionEnforcementInputError(`at most ${MAX_MANIFEST_IDS} manifest ids may be verified per run (got ${total})`);
  }
  return { graceDays, sampleLimit, tables: [...new Set(tables)] };
}

/**
 * Runs every check and returns one report. Never writes. O(R) for R rows in
 * the checked tables (one planning read), plus one query per manifest table.
 */
export async function verifyRetentionEnforcement(
  database: RetentionDatabase,
  options: EnforcementOptions = {}
): Promise<EnforcementReport> {
  const { graceDays, sampleLimit, tables } = validate(options);
  const now = options.now ?? new Date();
  const db = readOnlyDatabase(database);
  const findings: EnforcementFinding[] = [];
  const checks: EnforcementReport['checks'] = [];

  // 1. Overdue: eligible, and past eligibility by more than the grace period.
  const plan = await buildRetentionPlan(db, { now, tables, dryRun: true, sampleLimit: 0 });
  const cutoff = now.getTime() - graceDays * DAY_MS;
  const overdueByTable = new Map<string, ClassifiedRecord[]>();
  for (const entry of plan.eligible) {
    const eligibleAt = entry.verdict.eligibleAt ? Date.parse(entry.verdict.eligibleAt) : NaN;
    if (Number.isNaN(eligibleAt) || eligibleAt > cutoff) continue;
    const list = overdueByTable.get(entry.record.table) ?? [];
    list.push(entry);
    overdueByTable.set(entry.record.table, list);
  }
  let overdue = 0;
  for (const [table, entries] of [...overdueByTable].sort(([a], [b]) => a.localeCompare(b))) {
    overdue += entries.length;
    findings.push({
      code: 'OVERDUE_RECORDS',
      severity: 'warning',
      check: 'overdue_records',
      table,
      count: entries.length,
      sampleIds: sample(entries.map((e) => e.record.id), sampleLimit),
      detail: `${entries.length} ${entries[0].class} row(s) are more than ${graceDays} day(s) past their retention window`,
      recovery:
        'Confirm the retention.sweep job is scheduled, run it as a dry run, then apply. ' +
        'A count above the batch size needs several runs.',
    });
  }
  checks.push({ name: 'overdue_records', ok: overdue === 0 });

  // 2. Settlement integrity: a transaction must never outlive its invoice.
  let orphaned = 0;
  if (tables.includes('invoices')) {
    const { rows } = await db.query(
      `SELECT t.id AS id, t.invoice_id AS invoice_id FROM transactions t
         LEFT JOIN invoices i ON i.id = t.invoice_id
         WHERE t.invoice_id IS NOT NULL AND i.id IS NULL`
    );
    const ids = rows.map((r: any) => String(r.id));
    orphaned = ids.length;
    if (orphaned > 0) {
      findings.push({
        code: 'ORPHANED_SETTLEMENT',
        severity: 'critical',
        check: 'settlement_integrity',
        table: 'transactions',
        count: orphaned,
        sampleIds: sample(ids, sampleLimit),
        detail: `${orphaned} transaction(s) reference an invoice that no longer exists; settlement-linked invoices are never eligible`,
        recovery:
          'Stop retention apply runs. Restore the missing invoices from backup using the invoice ids on these transactions, ' +
          'then find the sweep that removed them through its deletion manifest.',
      });
    }
    checks.push({ name: 'settlement_integrity', ok: orphaned === 0 });
  } else {
    checks.push({ name: 'settlement_integrity', ok: true, skipped: true });
  }

  // 3 and 4. Manifests: digest first, then the ids of trusted manifests.
  const sweeps = options.priorSweeps ?? [];
  let mismatches = 0;
  const resurrected = new Map<string, string[]>();
  for (const [index, sweep] of sweeps.entries()) {
    const label = sweep.label ?? `sweep #${index + 1}`;
    if (!verifyDeletionManifest(sweep.manifest, sweep.digest)) {
      mismatches += 1;
      findings.push({
        code: 'MANIFEST_DIGEST_MISMATCH',
        severity: 'critical',
        check: 'manifest_integrity',
        table: Object.keys(sweep.manifest).sort().join(',') || '-',
        count: Object.values(sweep.manifest).reduce((n, ids) => n + ids.length, 0),
        sampleIds: [],
        detail: `${label}: the manifest does not match its recorded digest, so its ids cannot be trusted and were not checked`,
        recovery: 'Retrieve the original sweep result from the job record and re-run verification with it.',
      });
      continue;
    }
    for (const [table, ids] of Object.entries(sweep.manifest)) {
      if (ids.length === 0) continue;
      // `table` was checked against TABLE_CLASS in validate().
      const { rows } = await db.query(`SELECT id FROM "${table}" WHERE id = ANY($1::uuid[])`, [ids]);
      const wanted = new Set(ids);
      const present = rows.map((r: any) => String(r.id)).filter((id: string) => wanted.has(id));
      if (present.length > 0) resurrected.set(table, [...(resurrected.get(table) ?? []), ...present]);
    }
  }
  checks.push({ name: 'manifest_integrity', ok: mismatches === 0, skipped: sweeps.length === 0 || undefined });

  let resurrectedCount = 0;
  for (const [table, ids] of [...resurrected].sort(([a], [b]) => a.localeCompare(b))) {
    const unique = [...new Set(ids)];
    resurrectedCount += unique.length;
    findings.push({
      code: 'PURGED_RECORD_PRESENT',
      severity: 'critical',
      check: 'purged_stay_purged',
      table,
      count: unique.length,
      sampleIds: sample(unique, sampleLimit),
      detail: `${unique.length} row(s) recorded as deleted by a verified sweep are present again`,
      recovery:
        'Check for a restore from a backup taken before the sweep, or a sweep whose COMMIT did not land. ' +
        'Re-run the sweep as a dry run; rows past their window will be planned again.',
    });
  }
  checks.push({ name: 'purged_stay_purged', ok: resurrectedCount === 0, skipped: sweeps.length === 0 || undefined });

  const critical = findings.some((f) => f.severity === 'critical');
  return {
    status: critical ? 'violations' : findings.length > 0 ? 'backlog' : 'compliant',
    checkedAt: now.toISOString(),
    graceDays,
    tables,
    checks,
    findings,
    counts: { overdue, orphanedSettlement: orphaned, manifestMismatches: mismatches, resurrected: resurrectedCount },
  };
}

export interface RetentionVerifyPayload {
  graceDays?: number;
  tables?: string[];
  sampleLimit?: number;
  priorSweeps?: PriorSweepRecord[];
}

export interface RetentionVerifyJobDeps {
  db: RetentionDatabase;
  /**
   * The report lists record ids, so it is gated like the apply path: when set,
   * only a literal `true` lets the run read anything. Omit it to allow every
   * run (the verifier never writes).
   */
  authorizeVerify?: (request: { jobId: string; payload: RetentionVerifyPayload }) => boolean | Promise<boolean>;
  now?: () => Date;
}

/**
 * Registers `retention.verify`. Unlike the sweep, a failed verification is
 * safe to retry: it is read-only, so a database error is rethrown for the
 * worker's retry policy. Invalid input and refusals are not retried.
 */
export function registerRetentionVerificationJob(worker: JobWorker, deps: RetentionVerifyJobDeps): JobWorker {
  return worker.register(RETENTION_VERIFY_JOB, async (payload, ctx) => {
    const data = (payload?.data ?? {}) as RetentionVerifyPayload;

    if (deps.authorizeVerify) {
      let allowed = false;
      try {
        allowed = (await deps.authorizeVerify({ jobId: ctx?.job?.id ?? '', payload: data })) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) throw new NonRetryableJobError('retention verification refused: not authorized');
    }

    try {
      const report = await verifyRetentionEnforcement(deps.db, {
        now: deps.now?.(),
        graceDays: data.graceDays,
        tables: data.tables,
        sampleLimit: data.sampleLimit,
        priorSweeps: data.priorSweeps,
      });
      return report as unknown as Record<string, unknown>;
    } catch (error) {
      if (error instanceof RetentionEnforcementInputError || error instanceof RetentionReadOnlyViolation) {
        throw new NonRetryableJobError(`retention verification failed: ${error.message}`);
      }
      throw error;
    }
  });
}
