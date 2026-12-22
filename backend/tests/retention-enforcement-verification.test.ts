/**
 * Retention enforcement verification (#595).
 *
 * The sweep proves one apply did what it planned (#431). These tests pin the
 * two #595 additions:
 *
 *  1. Delete-time protection: each DELETE re-checks the protection rules, so
 *     a row that became PAID, settlement-linked or held after planning is not
 *     deleted. The count mismatch rolls the sweep back; a re-run re-plans.
 *  2. A read-only verifier that proves the policy is enforced over time:
 *     nothing overdue, no orphaned settlement, manifests intact, purged rows
 *     not back.
 *
 * Paths: normal, failure, retry and authorization.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DELETE_GUARDS,
  RetentionVerificationError,
  digestDeletionManifest,
  runRetentionSweep,
  type RetentionDatabase,
} from '../src/db/retention-sweep';
import {
  MAX_MANIFEST_IDS,
  RETENTION_VERIFY_JOB,
  RetentionEnforcementInputError,
  RetentionReadOnlyViolation,
  readOnlyDatabase,
  registerRetentionVerificationJob,
  verifyRetentionEnforcement,
  type PriorSweepRecord,
} from '../src/db/retention-enforcement';
import { JobWorker } from '../src/jobs/worker';
import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { NonRetryableJobError } from '../src/jobs/job-types';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

interface Rows {
  invoices: any[];
  transactions: any[];
  payment_events: any[];
  jobs: any[];
}

interface Fake {
  db: RetentionDatabase;
  rows: Rows;
  log: string[];
  /** Runs once, right before the first DELETE (simulates a concurrent writer). */
  beforeDelete?: (rows: Rows) => void;
  /** Throw this many times on the next queries (transient outage). */
  failNext: number;
}

const HOLD_KEYS = ['legal_hold', 'under_dispute', 'under_audit'];
const protectedNow = (rows: Rows, inv: any) =>
  inv.status === 'PAID' ||
  rows.transactions.some((t) => t.invoice_id === inv.id) ||
  HOLD_KEYS.some((k) => inv.metadata?.[k] === true || inv.metadata?.[k] === 'true');

/**
 * In-memory stand-in for Postgres. It understands exactly the statements the
 * sweep and the verifier issue, applies the DELETE guards the way the SQL
 * predicate would, and supports BEGIN/COMMIT/ROLLBACK by snapshot.
 */
function fake(seed: Partial<Rows> = {}): Fake {
  const state: Fake = {
    rows: {
      invoices: [
        { id: 'i-old-1', status: 'EXPIRED', created_at: daysAgo(800), metadata: null },
        { id: 'i-old-2', status: 'CANCELLED', created_at: daysAgo(740), metadata: null },
        { id: 'i-recent', status: 'PENDING', created_at: daysAgo(3), metadata: null },
        { id: 'i-paid', status: 'PAID', created_at: daysAgo(900), metadata: null },
      ],
      transactions: [{ id: 't-1', invoice_id: 'i-paid', created_at: daysAgo(900) }],
      payment_events: [{ id: 'e-recent', created_at: daysAgo(10) }],
      jobs: [],
      ...seed,
    },
    log: [],
    failNext: 0,
    db: undefined as unknown as RetentionDatabase,
  };
  let snapshot: Rows | null = null;
  let deleted = false;

  const query: RetentionDatabase['query'] = async (text, params = []) => {
    state.log.push(text.trim().split(/\s+/).slice(0, 4).join(' '));
    if (state.failNext > 0) {
      state.failNext -= 1;
      throw new Error('connection terminated unexpectedly');
    }
    const rows = state.rows as any;
    if (/^\s*DELETE/i.test(text)) {
      if (!deleted) {
        deleted = true;
        // A concurrent writer commits outside our transaction, so its change
        // survives our ROLLBACK: apply it to the snapshot as well.
        state.beforeDelete?.(state.rows);
        if (snapshot) state.beforeDelete?.(snapshot);
      }
      const table = /DELETE FROM "([^"]+)"/.exec(text)![1];
      const ids = params[0] as string[];
      const guarded = text.includes(DELETE_GUARDS.invoices ?? '\u0000') && table === 'invoices';
      const before = rows[table].length;
      rows[table] = rows[table].filter((r: any) => !ids.includes(r.id) || (guarded && protectedNow(state.rows, r)));
      return { rows: [], rowCount: before - rows[table].length };
    }
    if (text.includes("status = 'PAID'")) {
      const ids = new Set<string>();
      for (const inv of state.rows.invoices) if (inv.status === 'PAID') ids.add(inv.id);
      for (const t of state.rows.transactions) ids.add(t.invoice_id);
      return { rows: [...ids].map((id) => ({ id })) };
    }
    if (text.includes('LEFT JOIN invoices')) {
      const invoiceIds = new Set(state.rows.invoices.map((i) => i.id));
      return { rows: state.rows.transactions.filter((t) => t.invoice_id && !invoiceIds.has(t.invoice_id)) };
    }
    const table = /FROM "([^"]+)"/.exec(text)?.[1] ?? '';
    if (text.includes('WHERE id = ANY')) {
      const ids = params[0] as string[];
      return { rows: (rows[table] ?? []).filter((r: any) => ids.includes(r.id)) };
    }
    return { rows: rows[table] ?? [] };
  };

  state.db = {
    query,
    async begin() {
      state.log.push('BEGIN');
      snapshot = JSON.parse(JSON.stringify(state.rows));
    },
    async commit() {
      state.log.push('COMMIT');
      snapshot = null;
    },
    async rollback() {
      state.log.push('ROLLBACK');
      if (snapshot) state.rows = snapshot;
      snapshot = null;
    },
  };
  return state;
}

const onlySelects = (log: string[]) => log.every((l) => /^SELECT/i.test(l));

describe('enforcement verification — normal path (#595)', () => {
  it('a database where the policy is enforced is compliant, using only SELECTs', async () => {
    const f = fake({ invoices: [{ id: 'i-recent', status: 'PENDING', created_at: daysAgo(3), metadata: null }], transactions: [] });
    const report = await verifyRetentionEnforcement(f.db, { now: NOW });
    assert.equal(report.status, 'compliant');
    assert.deepEqual(report.findings, []);
    assert.ok(report.checks.every((c) => c.ok));
    assert.ok(onlySelects(f.log), `unexpected statements: ${f.log.join(' | ')}`);
    assert.ok(!f.log.includes('BEGIN'), 'never opens a transaction');
  });

  it('after a verified sweep, its manifest proves the purged rows stay purged', async () => {
    const f = fake();
    const { result } = await runRetentionSweep(f.db, { now: NOW, dryRun: false });
    assert.equal(result.deletionVerified, true);
    const prior: PriorSweepRecord = { manifest: result.deletionManifest, digest: result.manifestDigest, label: 'job-1' };

    const report = await verifyRetentionEnforcement(f.db, { now: NOW, priorSweeps: [prior] });
    assert.equal(report.status, 'compliant');
    assert.deepEqual(
      report.checks.map((c) => [c.name, c.ok]),
      [
        ['overdue_records', true],
        ['settlement_integrity', true],
        ['manifest_integrity', true],
        ['purged_stay_purged', true],
      ]
    );
  });

  it('rows inside the grace period are not overdue; rows past it are a backlog warning', async () => {
    // invoices are eligible after 730 days. i-old-2 (740 d) is 10 days past, i-old-1 (800 d) is 70 days past.
    const f = fake();
    const lenient = await verifyRetentionEnforcement(f.db, { now: NOW, graceDays: 30 });
    assert.deepEqual(lenient.findings.map((x) => [x.code, x.sampleIds]), [['OVERDUE_RECORDS', ['i-old-1']]]);
    assert.equal(lenient.status, 'backlog');

    const strict = await verifyRetentionEnforcement(f.db, { now: NOW, graceDays: 0 });
    const overdue = strict.findings.find((x) => x.code === 'OVERDUE_RECORDS')!;
    assert.equal(overdue.severity, 'warning');
    assert.equal(overdue.count, 2);
    assert.deepEqual(overdue.sampleIds, ['i-old-1', 'i-old-2']);
    assert.ok(!overdue.sampleIds.includes('i-paid'), 'a PAID invoice is never overdue, however old');
  });

  it('caps sample ids per finding', async () => {
    const invoices = Array.from({ length: 30 }, (_, i) => ({ id: `i-${String(i).padStart(2, '0')}`, status: 'EXPIRED', created_at: daysAgo(900), metadata: null }));
    const report = await verifyRetentionEnforcement(fake({ invoices, transactions: [] }).db, { now: NOW, sampleLimit: 5 });
    const overdue = report.findings[0];
    assert.equal(overdue.count, 30);
    assert.deepEqual(overdue.sampleIds, ['i-00', 'i-01', 'i-02', 'i-03', 'i-04']);
  });
});

describe('enforcement verification — failure path (#595)', () => {
  it('a transaction whose invoice was deleted is a critical violation', async () => {
    const f = fake({ transactions: [{ id: 't-orphan', invoice_id: 'i-gone', created_at: daysAgo(100) }] });
    const report = await verifyRetentionEnforcement(f.db, { now: NOW });
    assert.equal(report.status, 'violations');
    const finding = report.findings.find((x) => x.code === 'ORPHANED_SETTLEMENT')!;
    assert.equal(finding.severity, 'critical');
    assert.deepEqual(finding.sampleIds, ['t-orphan']);
    assert.match(finding.recovery, /Stop retention apply runs/);
  });

  it('a purged row that came back (restore from an old backup) is a critical violation', async () => {
    const f = fake();
    const { result } = await runRetentionSweep(f.db, { now: NOW, dryRun: false });
    f.rows.invoices.push({ id: 'i-old-1', status: 'EXPIRED', created_at: daysAgo(800), metadata: null });

    const report = await verifyRetentionEnforcement(f.db, {
      now: NOW,
      priorSweeps: [{ manifest: result.deletionManifest, digest: result.manifestDigest }],
    });
    assert.equal(report.status, 'violations');
    const finding = report.findings.find((x) => x.code === 'PURGED_RECORD_PRESENT')!;
    assert.deepEqual([finding.table, finding.sampleIds], ['invoices', ['i-old-1']]);
    assert.equal(report.counts.resurrected, 1);
  });

  it('a manifest that does not match its digest is reported and its ids are not trusted', async () => {
    const f = fake();
    const manifest = { invoices: ['i-recent'] };
    const report = await verifyRetentionEnforcement(f.db, {
      now: NOW,
      priorSweeps: [{ manifest, digest: digestDeletionManifest({ invoices: ['i-old-1'] }), label: 'job-7' }],
    });
    const finding = report.findings.find((x) => x.code === 'MANIFEST_DIGEST_MISMATCH')!;
    assert.match(finding.detail, /job-7/);
    assert.ok(!report.findings.some((x) => x.code === 'PURGED_RECORD_PRESENT'), 'ids of a tampered manifest are not checked');
    assert.ok(!f.log.some((l) => l.includes('WHERE id')), 'no lookup for a tampered manifest');
  });

  it('the read-only guard refuses any write before it reaches the database', async () => {
    const f = fake();
    const db = readOnlyDatabase(f.db);
    for (const statement of ['DELETE FROM "invoices"', 'UPDATE invoices SET status = 1', '  insert into jobs values (1)', 'BEGIN']) {
      await assert.rejects(() => db.query(statement), RetentionReadOnlyViolation);
    }
    assert.deepEqual(f.log, []);
    assert.equal(db.begin, undefined);
  });

  it('refuses unknown or injected manifest tables and oversized input before any query', async () => {
    const f = fake();
    const bad: Array<[string, Parameters<typeof verifyRetentionEnforcement>[1]]> = [
      ['injected table', { priorSweeps: [{ manifest: { 'invoices"; DROP TABLE invoices; --': ['x'] }, digest: null }] }],
      ['unknown table', { priorSweeps: [{ manifest: { users: ['x'] }, digest: null }] }],
      ['empty id', { priorSweeps: [{ manifest: { invoices: [''] }, digest: null }] }],
      ['too many ids', { priorSweeps: [{ manifest: { invoices: Array.from({ length: MAX_MANIFEST_IDS + 1 }, (_, i) => `i-${i}`) }, digest: null }] }],
      ['grace days', { graceDays: -1 }],
      ['unknown checked table', { tables: ['users'] }],
    ];
    for (const [name, options] of bad) {
      await assert.rejects(() => verifyRetentionEnforcement(f.db, options), RetentionEnforcementInputError, name);
    }
    assert.deepEqual(f.log, [], 'validation happens before any read');
  });
});

describe('delete-time protection closes the plan-to-delete window (#595)', () => {
  it('an invoice that becomes PAID after planning is not deleted; the sweep rolls back', async () => {
    const f = fake();
    f.beforeDelete = (rows) => {
      rows.invoices.find((i) => i.id === 'i-old-1')!.status = 'PAID';
    };
    await assert.rejects(
      () => runRetentionSweep(f.db, { now: NOW, dryRun: false }),
      (err: unknown) => {
        assert.ok(err instanceof RetentionVerificationError);
        assert.match((err as Error).message, /become protected since planning/);
        return true;
      }
    );
    assert.ok(f.log.includes('ROLLBACK'));
    assert.ok(f.rows.invoices.some((i) => i.id === 'i-old-1'), 'the now-PAID invoice survives');
    assert.ok(f.rows.invoices.some((i) => i.id === 'i-old-2'), 'the rollback restores the rest of the batch');
  });

  it('a legal hold or a new transaction set after planning also blocks the delete', async () => {
    for (const drift of [
      (rows: Rows) => (rows.invoices.find((i) => i.id === 'i-old-2')!.metadata = { legal_hold: true }),
      (rows: Rows) => rows.transactions.push({ id: 't-late', invoice_id: 'i-old-2', created_at: NOW.toISOString() }),
    ]) {
      const f = fake();
      f.beforeDelete = drift;
      await assert.rejects(() => runRetentionSweep(f.db, { now: NOW, dryRun: false }), RetentionVerificationError);
      assert.ok(f.rows.invoices.some((i) => i.id === 'i-old-2'));
    }
  });

  it('retry: re-running after the rollback re-plans and deletes only what is still eligible', async () => {
    const f = fake();
    f.beforeDelete = (rows) => {
      rows.invoices.find((i) => i.id === 'i-old-1')!.status = 'PAID';
    };
    await assert.rejects(() => runRetentionSweep(f.db, { now: NOW, dryRun: false }));
    const { result } = await runRetentionSweep(f.db, { now: NOW, dryRun: false });
    assert.equal(result.deletionVerified, true);
    assert.deepEqual(result.deletionManifest, { invoices: ['i-old-2'] });

    const report = await verifyRetentionEnforcement(f.db, { now: NOW, priorSweeps: [{ manifest: result.deletionManifest, digest: result.manifestDigest }] });
    assert.equal(report.status, 'compliant');
  });

  it('every DELETE on a guarded table carries its guard', async () => {
    const statements: string[] = [];
    const f = fake();
    const db: RetentionDatabase = {
      ...f.db,
      query: (text, params) => {
        statements.push(text);
        return f.db.query(text, params);
      },
    };
    await runRetentionSweep(db, { now: NOW, dryRun: false });
    const deletes = statements.filter((s) => /^\s*DELETE FROM "invoices"/.test(s));
    assert.equal(deletes.length, 1);
    assert.ok(deletes[0].endsWith(DELETE_GUARDS.invoices));
  });
});

describe('retention.verify job — retry and authorization (#595)', () => {
  const worker = (db: RetentionDatabase, authorizeVerify?: (r: any) => boolean | Promise<boolean>) => {
    const w = new JobWorker({ store: new MemoryJobStore(), workerId: 'test-retention-595' });
    registerRetentionVerificationJob(w, { db, authorizeVerify, now: () => NOW });
    return w;
  };
  const invoke = (w: JobWorker, data: Record<string, unknown>, jobId = 'job-595') =>
    (w as any).handlers.get(RETENTION_VERIFY_JOB)({ version: 1, data }, { job: { id: jobId } });

  it('a transient database error is rethrown as retryable, and the retry succeeds', async () => {
    const f = fake();
    f.failNext = 1;
    const w = worker(f.db);
    await assert.rejects(
      () => invoke(w, {}),
      (err: unknown) => {
        assert.ok(!(err instanceof NonRetryableJobError), 'read-only verification is safe to retry');
        return true;
      }
    );
    const report = await invoke(w, {});
    assert.equal(report.status, 'backlog');
  });

  it('invalid input is not retried', async () => {
    const w = worker(fake().db);
    await assert.rejects(() => invoke(w, { tables: ['users'] }), NonRetryableJobError);
  });

  it('a refused or failing authorizer stops the run before any read', async () => {
    for (const authorize of [() => false, () => 'yes' as unknown as boolean, async () => { throw new Error('policy down'); }]) {
      const f = fake();
      await assert.rejects(() => invoke(worker(f.db, authorize), {}), (err: unknown) => {
        assert.ok(err instanceof NonRetryableJobError);
        assert.match((err as Error).message, /not authorized/);
        return true;
      });
      assert.deepEqual(f.log, []);
    }
  });

  it('an authorized run receives the job id and payload and returns the report', async () => {
    let seen: unknown;
    const f = fake();
    const report = await invoke(
      worker(f.db, (request) => {
        seen = request;
        return true;
      }),
      { graceDays: 30 },
      'job-xyz'
    );
    assert.deepEqual(seen, { jobId: 'job-xyz', payload: { graceDays: 30 } });
    assert.equal(report.graceDays, 30);
  });
});
