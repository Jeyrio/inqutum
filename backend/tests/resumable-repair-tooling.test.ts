import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  FileRepairCheckpointStore,
  RepairCheckpointIntegrityError,
  RepairToolAuthorizationError,
  ResumableRepairTooling,
} from '../src/ops/resumable-repair-tooling.ts';
import type { RepairDatabase } from '../src/ops/resumable-repair.service.ts';

function makeEmptyDb(): RepairDatabase {
  return {
    async query() {
      return { rows: [] };
    },
  };
}

describe('Resumable repair tooling with durable checkpoints (#516)', () => {
  const admin = { id: 'admin-1', role: 'admin' as const };
  const viewer = { id: 'viewer-1', role: 'viewer' as const };

  it('normal & retry path: persists verified checkpoints and idempotently resumes by requestKey', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inqutum-repair-cp-'));
    try {
      const store = new FileRepairCheckpointStore(tmpDir);
      const tooling = new ResumableRepairTooling(makeEmptyDb(), store);

      const first = await tooling.startOrResume(admin, 'repair-req-1', {
        dryRun: true,
        phases: ['detached_transactions'],
        maxBatches: 1,
      });
      assert.equal(first.resumed, false);
      assert.equal(first.report.status, 'completed');

      const cp = await tooling.inspectCheckpoint(admin, first.report.jobId);
      assert.ok(cp);
      assert.equal(cp.id, first.report.jobId);

      const second = await tooling.startOrResume(admin, 'repair-req-1', {
        dryRun: true,
        phases: ['detached_transactions'],
      });
      assert.equal(second.resumed, true);
      assert.equal(second.report.jobId, first.report.jobId);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('failure path: detects corrupted checkpoint file and fails closed with RepairCheckpointIntegrityError', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inqutum-repair-corrupt-'));
    try {
      const store = new FileRepairCheckpointStore(tmpDir);
      const tooling = new ResumableRepairTooling(makeEmptyDb(), store);

      const started = await tooling.startOrResume(admin, 'repair-corrupt', {
        dryRun: true,
        phases: ['detached_transactions'],
      });
      const cpFile = path.join(tmpDir, `${started.report.jobId}.checkpoint.json`);
      await fs.writeFile(cpFile, JSON.stringify({ checkpoint: { id: started.report.jobId }, checksum: 'tampered' }));

      await assert.rejects(() => store.get(started.report.jobId), RepairCheckpointIntegrityError);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('authorization path: rejects viewer and anonymous actors from starting or resuming repairs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inqutum-repair-auth-'));
    try {
      const store = new FileRepairCheckpointStore(tmpDir);
      const tooling = new ResumableRepairTooling(makeEmptyDb(), store);

      await assert.rejects(
        () => tooling.startOrResume({ id: '', role: 'anonymous' }, 'k1'),
        RepairToolAuthorizationError
      );
      await assert.rejects(() => tooling.startOrResume(viewer, 'k2'), RepairToolAuthorizationError);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
