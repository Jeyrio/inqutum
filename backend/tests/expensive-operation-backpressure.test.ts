import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { QueueBackpressureError } from '../src/jobs/backpressure.ts';
import {
  BackpressureBypassAuthorizationError,
  ExpensiveOperationGate,
} from '../src/jobs/expensive-operation-gate.ts';
import { MemoryJobStore } from '../src/jobs/memory-job-store.ts';

describe('Bounded queue backpressure for expensive operations (#513)', () => {
  it('normal & failure path: admits within budget, rejects with Retry-After when saturated, and recovers on completion', async () => {
    const store = new MemoryJobStore();
    const gate = new ExpensiveOperationGate(store, {
      maxQueueDepth: 10,
      maxWorkloadCost: 25,
    });

    // 'reconciliation.ledger-sweep' costs 20 by default
    const first = await gate.submit({
      type: 'reconciliation.ledger-sweep',
      payload: { sweepId: '1' },
    });
    assert.equal(first.created, true);

    // Second 20-cost job exceeds maxWorkloadCost (25) -> 429 QueueBackpressureError
    await assert.rejects(
      async () => {
        try {
          await gate.submit({
            type: 'reconciliation.ledger-sweep',
            payload: { sweepId: '2' },
          });
        } catch (err) {
          if (err instanceof QueueBackpressureError) {
            assert.equal(err.httpStatus, 429);
            assert.ok(ExpensiveOperationGate.toRetryAfterHeaderSeconds(err) >= 1);
          }
          throw err;
        }
      },
      QueueBackpressureError
    );

    // Completing the first expensive job releases its cost budget
    gate.complete('reconciliation.ledger-sweep');
    const afterRelease = await gate.submit({
      type: 'reconciliation.ledger-sweep',
      payload: { sweepId: '2' },
    });
    assert.equal(afterRelease.created, true);
  });

  it('retry path: idempotent retries do not double-count workload cost or fail under tight budget', async () => {
    const store = new MemoryJobStore();
    const gate = new ExpensiveOperationGate(store, {
      maxQueueDepth: 10,
      maxWorkloadCost: 25,
    });

    const first = await gate.submit({
      type: 'reconciliation.ledger-sweep',
      payload: { sweepId: 'idem' },
      options: { idempotencyKey: 'sweep-idem-1' },
    });
    const retry = await gate.submit({
      type: 'reconciliation.ledger-sweep',
      payload: { sweepId: 'idem' },
      options: { idempotencyKey: 'sweep-idem-1' },
    });

    assert.equal(first.created, true);
    assert.equal(retry.alreadySubmitted, true);
    assert.equal(retry.job.id, first.job.id);
    assert.equal((await gate.getStatus()).currentCost, 20);
  });

  it('authorization path: blocks unauthorized backpressure bypass while permitting ADMIN bypass', async () => {
    const store = new MemoryJobStore();
    const gate = new ExpensiveOperationGate(store, {
      maxQueueDepth: 10,
      maxWorkloadCost: 15,
    });

    await assert.rejects(
      () =>
        gate.submit({
          type: 'reconciliation.ledger-sweep',
          payload: {},
          options: { bypassBackpressure: true, actorRole: 'USER' },
        }),
      BackpressureBypassAuthorizationError
    );

    const adminBypass = await gate.submit({
      type: 'reconciliation.ledger-sweep',
      payload: {},
      options: { bypassBackpressure: true, actorRole: 'ADMIN' },
    });
    assert.equal(adminBypass.created, true);
  });
});
