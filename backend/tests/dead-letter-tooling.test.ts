import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import {
  DeadLetterInvalidStateError,
  DeadLetterJobNotFoundError,
  DeadLetterOperator,
  DeadLetterPoisonPillError,
  OperatorAuthorizationError,
} from '../src/jobs/dead-letter-operator.ts';
import type { Job } from '../src/jobs/job-types.ts';
import { MemoryJobStore } from '../src/jobs/memory-job-store.ts';
import { createJobsRouter } from '../src/routes/jobs.routes.ts';

const ADMIN_TOKEN = 'dlq-admin-token-1234';

function makeDeadJob(id: string, errorCount = 1, type = 'webhook.deliver'): Job {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id,
    type,
    status: 'dead',
    payload: { version: 1, data: { id } },
    attempts: errorCount,
    retryPolicy: { maxAttempts: 3, backoffMs: 1000 },
    runAt: now,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    lockedBy: null,
    lockedUntil: null,
    errors: Array.from({ length: errorCount }, (_, i) => ({
      attempt: i + 1,
      at: now,
      message: `failure-${i + 1}`,
    })),
  };
}

describe('Dead-letter inspection and safe retry tooling (#499)', () => {
  it('normal path: summarizes, dry-runs, and safely requeues dead-lettered jobs', async () => {
    const store = new MemoryJobStore();
    await store.enqueue(makeDeadJob('job-1', 2, 'webhook.deliver'));
    await store.enqueue(makeDeadJob('job-2', 7, 'email.send'));

    const dlq = new DeadLetterOperator(store);
    const admin = { id: 'op-1', role: 'operator' as const };

    const summary = await dlq.summarize(admin);
    assert.equal(summary.total, 2);
    assert.equal(summary.poisonPillCount, 1);
    assert.equal(summary.byType['webhook.deliver'], 1);

    const dryRun = await dlq.safeRetry(admin, 'job-1', { dryRun: true });
    assert.equal(dryRun.status, 'eligible');
    assert.equal((await store.get('job-1'))?.status, 'dead');

    const requeued = await dlq.safeRetry(admin, 'job-1', { reason: 'upstream recovered' });
    assert.equal(requeued.status, 'requeued');
    assert.equal((await store.get('job-1'))?.status, 'queued');
  });

  it('failure path: enforces poison-pill guard, missing job 404, and non-dead 409', async () => {
    const store = new MemoryJobStore();
    await store.enqueue(makeDeadJob('poison-job', 8));
    await store.enqueue({ ...makeDeadJob('queued-job', 1), status: 'queued', completedAt: null });

    const dlq = new DeadLetterOperator(store);
    const admin = { id: 'op-1', role: 'admin' as const };

    await assert.rejects(() => dlq.safeRetry(admin, 'missing-id'), DeadLetterJobNotFoundError);
    await assert.rejects(() => dlq.safeRetry(admin, 'queued-job'), DeadLetterInvalidStateError);
    await assert.rejects(() => dlq.safeRetry(admin, 'poison-job'), DeadLetterPoisonPillError);

    // Explicit force=true overrides poison-pill guard
    const forced = await dlq.safeRetry(admin, 'poison-job', { force: true });
    assert.equal(forced.status, 'requeued');
  });

  it('retry path: idempotent single and batch retries isolate failures and avoid duplicate requeues', async () => {
    const store = new MemoryJobStore();
    await store.enqueue(makeDeadJob('d-1', 1));
    await store.enqueue(makeDeadJob('d-poison', 9));

    const dlq = new DeadLetterOperator(store);
    const admin = { id: 'op-1', role: 'admin' as const };

    const batch1 = await dlq.safeRetryBatch(admin, ['d-1', 'd-poison', 'd-missing'], {
      idempotencyKey: 'batch-1',
    });
    assert.equal(batch1.requeued, 1);
    assert.equal(batch1.skipped, 1);
    assert.equal(batch1.failed, 1);
    assert.equal(batch1.alreadyProcessed, false);

    const batch2 = await dlq.safeRetryBatch(admin, ['d-1', 'd-poison', 'd-missing'], {
      idempotencyKey: 'batch-1',
    });
    assert.equal(batch2.alreadyProcessed, true);
    assert.equal(batch2.requeued, 1);
  });

  it('authorization path: rejects unauthorized principals and enforces admin token on HTTP routes', async () => {
    const store = new MemoryJobStore();
    await store.enqueue(makeDeadJob('http-dead', 1));
    const dlq = new DeadLetterOperator(store);

    await assert.rejects(
      () => dlq.inspect({ id: 'user-1', role: 'viewer' as any }),
      OperatorAuthorizationError
    );

    const app = express();
    app.use(express.json());
    app.use('/api', createJobsRouter({ store, adminToken: ADMIN_TOKEN }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    try {
      const unauth = await fetch(`http://127.0.0.1:${addr.port}/api/jobs/dead-letter/summary`);
      assert.equal(unauth.status, 401);

      const ok = await fetch(`http://127.0.0.1:${addr.port}/api/jobs/dead-letter/summary`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as any;
      assert.equal(body.data.total, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    }
  });
});
