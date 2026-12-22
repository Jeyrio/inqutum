/**
 * Issue #603 — problem-details error codes on the job routes.
 *
 * Drives the real router over HTTP and covers the normal, failure, retry and
 * authorization paths.
 */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';

import { DOMAIN_ERROR_TAXONOMY } from '../src/errors/error-taxonomy';
import { PROBLEM_CONTENT_TYPE, problemTypeUri } from '../src/errors/problem-details';
import {
  DeadLetterForbiddenError,
  DeadLetterOperator,
  MAX_DEAD_LETTER_RETRY_BATCH,
} from '../src/jobs/dead-letter-operator';
import { DEFAULT_RETRY_POLICY } from '../src/jobs/job-types';
import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { JobQueue, JobWorker } from '../src/jobs/worker';
import { createJobsRouter } from '../src/routes/jobs.routes';
import { redactErrorMessage } from '../src/security/redaction';

const TOKEN = 'secret-admin-token';

describe('job routes answer failures with problem details (#603)', () => {
  const store = new MemoryJobStore();
  const queue = new JobQueue(store, { ...DEFAULT_RETRY_POLICY, maxAttempts: 1 });
  let server: Server;
  let base: string;

  const call = async (path: string, init: RequestInit = {}, token: string | null = TOKEN) => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
    return { status: res.status, type: res.headers.get('content-type') ?? '', body: (await res.json()) as any };
  };
  const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  const assertProblem = (res: Awaited<ReturnType<typeof call>>, status: number, code: string) => {
    assert.equal(res.status, status);
    assert.ok(res.type.startsWith(PROBLEM_CONTENT_TYPE), `unexpected media type ${res.type}`);
    assert.equal(res.body.code, code);
    assert.equal(res.body.type, problemTypeUri(code));
    assert.equal(res.body.status, status);
    assert.equal(status, DOMAIN_ERROR_TAXONOMY[code].httpStatus, 'status must match the catalog');
    assert.equal(res.body.title, DOMAIN_ERROR_TAXONOMY[code].userSafeMessage);
    assert.deepEqual(res.body.remediation, DOMAIN_ERROR_TAXONOMY[code].remediation.map(redactErrorMessage));
    // Keys the previous envelope exposed stay available to existing clients.
    assert.equal(res.body.success, false);
    assert.equal(res.body.error, res.body.detail);
    assert.equal(res.body.correlationId, 'corr-603');
    assert.equal(res.body.instance, '/errors/instances/corr-603');
  };

  const deadJob = async () => {
    const { job } = await queue.enqueue('always-fails', {});
    const worker = new JobWorker({ store, workerId: 'w', log: () => {} });
    worker.register('always-fails', async () => {
      throw new Error('boom');
    });
    await worker.runOnce();
    assert.equal((await store.get(job.id))?.status, 'dead');
    return job.id;
  };

  before(async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as any).correlationId = 'corr-603';
      next();
    });
    app.use('/disabled', createJobsRouter({ store, adminToken: '' }));
    app.use('/api', createJobsRouter({ store, adminToken: TOKEN }));
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it('leaves the success envelope unchanged (normal path)', async () => {
    const res = await call('/api/jobs');
    assert.equal(res.status, 200);
    assert.ok(res.type.startsWith('application/json'));
    assert.equal(res.body.success, true);
  });

  it('describes invalid input and unknown jobs (failure path)', async () => {
    assertProblem(await call('/api/jobs?status=nope'), 400, 'INVALID_STATUS');
    assertProblem(await call('/api/jobs/missing'), 404, 'JOB_NOT_FOUND');
    assertProblem(await call('/api/jobs/dead/missing'), 404, 'JOB_NOT_FOUND');
    assertProblem(await post('/api/jobs/missing/cancel'), 404, 'JOB_NOT_FOUND');
    assertProblem(await post('/api/jobs/dead/retry', { ids: 'x' }), 400, 'DEAD_LETTER_INVALID_IDS');
    assertProblem(await post('/api/jobs/dead/retry-all', { maxTotal: 0 }), 400, 'DEAD_LETTER_INVALID_MAX_TOTAL');
  });

  it('explains refused retries, then accepts the corrected request (retry path)', async () => {
    const id = await deadJob();
    assertProblem(await post('/api/jobs/dead/retry', { ids: [] }), 400, 'DEAD_LETTER_EMPTY_BATCH');
    assertProblem(
      await post('/api/jobs/dead/retry', { ids: Array.from({ length: MAX_DEAD_LETTER_RETRY_BATCH + 1 }, (_, i) => (i ? `job-${i}` : id)) }),
      400,
      'DEAD_LETTER_BATCH_TOO_LARGE'
    );
    assert.equal((await store.get(id))?.status, 'dead', 'a refused batch must not change the job');

    const retried = await post('/api/jobs/dead/retry', { ids: [id] });
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.body.data.requeued, [id]);
    assertProblem(await post(`/api/jobs/${id}/retry`), 409, 'JOB_NOT_DEAD');
  });

  it('separates disabled, unauthenticated and forbidden callers (authorization path)', async () => {
    assertProblem(await call('/api/jobs', {}, null), 401, 'UNAUTHORIZED');
    const wrong = await call('/api/jobs', {}, 'wrong-token');
    assertProblem(wrong, 401, 'UNAUTHORIZED');
    assert.equal(JSON.stringify(wrong.body).includes('wrong-token'), false);

    const original = process.env.JOBS_ADMIN_TOKEN;
    delete process.env.JOBS_ADMIN_TOKEN;
    try {
      assertProblem(await call('/disabled/jobs'), 403, 'JOBS_ADMIN_DISABLED');
    } finally {
      if (original !== undefined) process.env.JOBS_ADMIN_TOKEN = original;
    }
  });

  it('does not reveal the actor label when the operator refuses access', async (t) => {
    t.mock.method(DeadLetterOperator.prototype, 'inspect', async (query: { actorId: string }) => {
      throw new DeadLetterForbiddenError(query.actorId, 'inspect');
    });
    const res = await call('/api/jobs/dead');
    assertProblem(res, 403, 'DEAD_LETTER_FORBIDDEN');
    assert.equal(JSON.stringify(res.body).includes(TOKEN.slice(0, 4)), false);
  });
});
