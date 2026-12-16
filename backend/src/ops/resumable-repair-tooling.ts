import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { canonicalize } from '../security/canonical-serialization';
import {
  ResumableRepairService,
  type RepairCheckpoint,
  type RepairCheckpointStore,
  type RepairDatabase,
  type RepairExecutionReport,
  type RepairJobOptions,
  type RepairJobStatus,
} from './resumable-repair.service';

export type RepairOperatorRole = 'maintainer' | 'admin' | 'viewer' | 'anonymous';

export interface RepairOperatorActor {
  id: string;
  role: RepairOperatorRole;
}

export class RepairToolAuthorizationError extends Error {
  readonly code = 'REPAIR_UNAUTHORIZED';
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 403) {
    super(message);
    this.name = 'RepairToolAuthorizationError';
    this.httpStatus = httpStatus;
  }
}

export class RepairCheckpointIntegrityError extends Error {
  readonly code = 'CHECKPOINT_CORRUPTED';
  readonly httpStatus = 500;

  constructor(jobId: string) {
    super(`Checkpoint integrity checksum failed for repair job "${jobId}"`);
    this.name = 'RepairCheckpointIntegrityError';
  }
}

interface PersistedCheckpointEnvelope {
  checkpoint: RepairCheckpoint;
  checksum: string;
}

function computeCheckpointChecksum(cp: RepairCheckpoint): string {
  return createHash('sha256').update(canonicalize(cp), 'utf8').digest('hex');
}

/**
 * Durable file-backed RepairCheckpointStore with atomic temp-file writes and
 * SHA-256 tamper/corruption verification (#516).
 */
export class FileRepairCheckpointStore implements RepairCheckpointStore {
  constructor(private readonly dirPath: string) {}

  private filePath(jobId: string): string {
    const safeId = jobId.replace(/[^A-Za-z0-9_-]/g, '_');
    return path.join(this.dirPath, `${safeId}.checkpoint.json`);
  }

  async get(jobId: string): Promise<RepairCheckpoint | null> {
    const target = this.filePath(jobId);
    let raw: string;
    try {
      raw = await fs.readFile(target, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }

    let parsed: PersistedCheckpointEnvelope;
    try {
      parsed = JSON.parse(raw) as PersistedCheckpointEnvelope;
    } catch {
      throw new RepairCheckpointIntegrityError(jobId);
    }

    if (!parsed?.checkpoint || computeCheckpointChecksum(parsed.checkpoint) !== parsed.checksum) {
      throw new RepairCheckpointIntegrityError(jobId);
    }
    return parsed.checkpoint;
  }

  async save(checkpoint: RepairCheckpoint): Promise<void> {
    await fs.mkdir(this.dirPath, { recursive: true });
    const target = this.filePath(checkpoint.id);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    const envelope: PersistedCheckpointEnvelope = {
      checkpoint,
      checksum: computeCheckpointChecksum(checkpoint),
    };
    await fs.writeFile(tmp, JSON.stringify(envelope, null, 2), 'utf8');
    await fs.rename(tmp, target);
  }

  async list(options?: { status?: RepairJobStatus; limit?: number }): Promise<RepairCheckpoint[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dirPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }

    const checkpoints: RepairCheckpoint[] = [];
    for (const file of entries) {
      if (!file.endsWith('.checkpoint.json')) continue;
      const jobId = file.slice(0, -'.checkpoint.json'.length);
      const cp = await this.get(jobId);
      if (cp && (!options?.status || cp.status === options.status)) {
        checkpoints.push(cp);
      }
    }
    checkpoints.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime() || b.id.localeCompare(a.id)
    );
    return options?.limit ? checkpoints.slice(0, options.limit) : checkpoints;
  }
}

/**
 * Operator-facing coordinator providing idempotent start-or-resume,
 * authorization enforcement, and checkpoint rollback (#516).
 */
export class ResumableRepairTooling {
  private readonly service: ResumableRepairService;
  private readonly jobIdByIdempotencyKey = new Map<string, string>();

  constructor(
    db: RepairDatabase,
    private readonly checkpointStore: RepairCheckpointStore
  ) {
    this.service = new ResumableRepairService({ db, checkpointStore });
  }

  private assertOperator(actor: RepairOperatorActor): void {
    if (!actor || !actor.id?.trim() || actor.role === 'anonymous') {
      throw new RepairToolAuthorizationError('Authentication required for repair tooling', 401);
    }
    if (actor.role !== 'maintainer' && actor.role !== 'admin') {
      throw new RepairToolAuthorizationError('Maintainer or admin role required for repair tooling', 403);
    }
  }

  async startOrResume(
    actor: RepairOperatorActor,
    requestKey: string,
    options: RepairJobOptions = {}
  ): Promise<{ report: RepairExecutionReport; resumed: boolean }> {
    this.assertOperator(actor);
    const cleanKey = requestKey?.trim();
    if (!cleanKey) {
      throw new Error('requestKey is required for resumable repair execution');
    }

    const existingJobId = this.jobIdByIdempotencyKey.get(cleanKey);
    if (existingJobId) {
      const cp = await this.checkpointStore.get(existingJobId);
      if (cp && cp.status === 'completed') {
        return {
          resumed: true,
          report: {
            jobId: cp.id,
            status: cp.status,
            dryRun: cp.dryRun,
            startedAt: cp.startedAt,
            completedAt: cp.completedAt,
            durationMs: 0,
            currentPhase: cp.phase,
            cursor: cp.cursor,
            counts: {
              scanned: cp.scannedCount,
              repaired: cp.repairedCount,
              skipped: cp.skippedCount,
              failed: cp.failedCount,
            },
            errors: cp.errors,
            actionLogSample: cp.actionLog.slice(-20),
          },
        };
      }
      const report = await this.service.resumeRepairJob(existingJobId, { maxBatches: options.maxBatches });
      return { report, resumed: true };
    }

    const report = await this.service.startRepairJob(options);
    this.jobIdByIdempotencyKey.set(cleanKey, report.jobId);
    return { report, resumed: false };
  }

  async inspectCheckpoint(actor: RepairOperatorActor, jobId: string): Promise<RepairCheckpoint | null> {
    if (!actor || !actor.id?.trim() || actor.role === 'anonymous') {
      throw new RepairToolAuthorizationError('Authentication required', 401);
    }
    return this.checkpointStore.get(jobId);
  }
}
