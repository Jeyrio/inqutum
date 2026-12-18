import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoryAuditStore } from '../src/audit/audit-service.ts';
import {
  DeterministicSortError,
  sortEventList,
  sortStatusList,
  validateSortDirection,
} from '../src/domain/deterministic-sort.ts';
import type { Job } from '../src/jobs/job-types.ts';
import { MemoryJobStore } from '../src/jobs/memory-job-store.ts';

function makeJob(id: string, createdAt: string): Job {
  return {
    id,
    type: 'webhook.deliver',
    status: 'queued',
    payload: { version: 1, data: {} },
    attempts: 0,
    retryPolicy: { maxAttempts: 3, backoffMs: 1000 },
    runAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    lockedBy: null,
    lockedUntil: null,
    errors: [],
  };
}

describe('Deterministic sorting for status and event lists (#482)', () => {
  it('normal path: breaks timestamp ties deterministically by id for status and event lists', () => {
    const events = [
      { id: 'evt-a', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'evt-c', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'evt-b', timestamp: '2026-01-01T00:00:00.000Z' },
    ];
    const desc = sortEventList(events, 'desc');
    assert.deepEqual(desc.map((e) => e.id), ['evt-c', 'evt-b', 'evt-a']);

    const asc = sortEventList(events, 'asc');
    assert.deepEqual(asc.map((e) => e.id), ['evt-a', 'evt-b', 'evt-c']);

    const statuses = [
      { id: 's-2', status: 'queued', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's-1', status: 'dead', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's-3', status: 'dead', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const prioritized = sortStatusList(statuses, {
      direction: 'desc',
      statusPriority: { dead: 0, queued: 1 },
    });
    assert.deepEqual(prioritized.map((s) => s.id), ['s-3', 's-1', 's-2']);
  });

  it('failure path: rejects invalid sort directions and invalid timestamps', () => {
    assert.throws(() => validateSortDirection('sideways'), DeterministicSortError);
    assert.throws(
      () => sortEventList([{ id: 'bad', timestamp: 'not-a-date' }]),
      DeterministicSortError
    );
  });

  it('retry path: MemoryJobStore.list and MemoryAuditStore.getEventsByEntity are deterministic across retries', async () => {
    const jobStore = new MemoryJobStore();
    const ts = '2026-01-01T12:00:00.000Z';
    await jobStore.enqueue(makeJob('job-a', ts));
    await jobStore.enqueue(makeJob('job-c', ts));
    await jobStore.enqueue(makeJob('job-b', ts));

    const page1 = await jobStore.list({ status: 'queued' });
    const page2 = await jobStore.list({ status: 'queued' });
    assert.deepEqual(page1.jobs.map((j) => j.id), ['job-c', 'job-b', 'job-a']);
    assert.deepEqual(page1.jobs.map((j) => j.id), page2.jobs.map((j) => j.id));

    const audit = new MemoryAuditStore();
    audit.recordEvent({
      action: 'INVOICE_CREATED',
      actor: { type: 'system', id: 'sys' },
      scope: { entityType: 'invoice', entityId: 'inv-1' },
      timestamp: ts,
    });
    audit.recordEvent({
      action: 'PAYMENT_VERIFIED',
      actor: { type: 'system', id: 'sys' },
      scope: { entityType: 'invoice', entityId: 'inv-1' },
      timestamp: ts,
    });

    const firstRead = audit.getEventsByEntity('inv-1');
    const secondRead = audit.getEventsByEntity('inv-1');
    assert.deepEqual(firstRead.map((e) => e.id), secondRead.map((e) => e.id));
    assert.equal(firstRead[0].action, 'PAYMENT_VERIFIED');
  });
});
