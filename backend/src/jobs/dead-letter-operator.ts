import type { Job, JobFilter, JobStore } from './job-types';

export interface OperatorPrincipal {
  id: string;
  role: 'operator' | 'admin';
}

export class OperatorAuthorizationError extends Error {
  readonly code = 'OPERATOR_AUTH_REQUIRED';
  readonly httpStatus = 403;

  constructor() {
    super('An operator or admin principal is required for dead-letter operations');
    this.name = 'OperatorAuthorizationError';
  }
}

export class DeadLetterJobNotFoundError extends Error {
  readonly code = 'JOB_NOT_FOUND';
  readonly httpStatus = 404;

  constructor(jobId: string) {
    super(`Job ${jobId} was not found`);
    this.name = 'DeadLetterJobNotFoundError';
  }
}

export class DeadLetterInvalidStateError extends Error {
  readonly code = 'JOB_NOT_DEAD';
  readonly httpStatus = 409;

  constructor(jobId: string, status: string) {
    super(`Job ${jobId} is not dead-lettered (current status: ${status})`);
    this.name = 'DeadLetterInvalidStateError';
  }
}

export class DeadLetterPoisonPillError extends Error {
  readonly code = 'POISON_PILL_GUARD';
  readonly httpStatus = 422;

  constructor(jobId: string, errorCount: number, maxErrorHistory: number) {
    super(
      `Job ${jobId} has ${errorCount} recorded errors exceeding safe retry threshold (${maxErrorHistory}); pass force=true to override`
    );
    this.name = 'DeadLetterPoisonPillError';
  }
}

export class DeadLetterValidationError extends Error {
  readonly code = 'INVALID_DLQ_REQUEST';
  readonly httpStatus = 400;

  constructor(message: string) {
    super(message);
    this.name = 'DeadLetterValidationError';
  }
}

export interface SafeRetryOptions {
  now?: Date;
  dryRun?: boolean;
  force?: boolean;
  maxErrorHistory?: number;
  idempotencyKey?: string;
  reason?: string;
}

export interface SafeRetryResult {
  jobId: string;
  status: 'requeued' | 'eligible' | 'skipped' | 'failed';
  dryRun: boolean;
  alreadyProcessed: boolean;
  job?: Job;
  code?: string;
  error?: string;
}

export interface DeadLetterSummary {
  total: number;
  byType: Record<string, number>;
  poisonPillCount: number;
  oldestCreatedAt: string | null;
  newestCreatedAt: string | null;
}

export interface BatchRetryResult {
  dryRun: boolean;
  alreadyProcessed: boolean;
  totalRequested: number;
  requeued: number;
  eligible: number;
  skipped: number;
  failed: number;
  results: SafeRetryResult[];
}

function authorize(principal: OperatorPrincipal): void {
  if (!principal?.id?.trim() || !['operator', 'admin'].includes(principal.role)) {
    throw new OperatorAuthorizationError();
  }
}

/** Operator-facing dead-letter tooling shared by HTTP handlers and scripts. */
export class DeadLetterOperator {
  private readonly singleIdempotency = new Map<string, SafeRetryResult>();
  private readonly batchIdempotency = new Map<string, BatchRetryResult>();

  constructor(private readonly store: JobStore) {}

  async inspect(principal: OperatorPrincipal, filter: Omit<JobFilter, 'status'> = {}): Promise<{ jobs: Job[]; total: number }> {
    authorize(principal);
    const result = await this.store.list({ ...filter, status: 'dead' });
    const sorted = [...result.jobs].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    return { jobs: sorted, total: result.total };
  }

  async summarize(
    principal: OperatorPrincipal,
    options: { type?: string; maxErrorHistory?: number } = {}
  ): Promise<DeadLetterSummary> {
    authorize(principal);
    const maxErrors = options.maxErrorHistory ?? 5;
    const byType: Record<string, number> = {};
    let poisonPillCount = 0;
    let oldestCreatedAt: string | null = null;
    let newestCreatedAt: string | null = null;
    let total = 0;

    for (let offset = 0; ; offset += 200) {
      const page = await this.store.list({ status: 'dead', type: options.type, limit: 200, offset });
      if (offset === 0) total = page.total;
      for (const job of page.jobs) {
        byType[job.type] = (byType[job.type] ?? 0) + 1;
        if (job.errors.length > maxErrors) poisonPillCount += 1;
        if (!oldestCreatedAt || job.createdAt < oldestCreatedAt) oldestCreatedAt = job.createdAt;
        if (!newestCreatedAt || job.createdAt > newestCreatedAt) newestCreatedAt = job.createdAt;
      }
      if (offset + page.jobs.length >= page.total || page.jobs.length === 0) break;
    }

    return { total, byType, poisonPillCount, oldestCreatedAt, newestCreatedAt };
  }

  async retry(principal: OperatorPrincipal, jobId: string, now = new Date()): Promise<Job> {
    authorize(principal);
    const job = await this.store.requeueDead(jobId, now);
    if (!job) throw new Error(`Job ${jobId} is not dead-lettered or does not exist`);
    return job;
  }

  async safeRetry(
    principal: OperatorPrincipal,
    jobId: string,
    options: SafeRetryOptions = {}
  ): Promise<SafeRetryResult> {
    authorize(principal);
    const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
    if (!cleanId) {
      throw new DeadLetterValidationError('jobId must be a non-empty string');
    }

    const dryRun = options.dryRun === true;
    const force = options.force === true;
    const maxErrorHistory = options.maxErrorHistory ?? 5;
    const now = options.now ?? new Date();
    const idempotencyKey = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
      ? `${cleanId}:${options.idempotencyKey.trim()}`
      : null;

    if (!dryRun && idempotencyKey && this.singleIdempotency.has(idempotencyKey)) {
      return { ...this.singleIdempotency.get(idempotencyKey)!, alreadyProcessed: true };
    }

    const existing = await this.store.get(cleanId);
    if (!existing) {
      throw new DeadLetterJobNotFoundError(cleanId);
    }
    if (existing.status !== 'dead') {
      throw new DeadLetterInvalidStateError(cleanId, existing.status);
    }
    if (!force && existing.errors.length > maxErrorHistory) {
      throw new DeadLetterPoisonPillError(cleanId, existing.errors.length, maxErrorHistory);
    }

    if (dryRun) {
      return {
        jobId: cleanId,
        status: 'eligible',
        dryRun: true,
        alreadyProcessed: false,
        job: existing,
      };
    }

    const requeued = await this.store.requeueDead(cleanId, now);
    if (!requeued) {
      throw new DeadLetterInvalidStateError(cleanId, existing.status);
    }

    const result: SafeRetryResult = {
      jobId: cleanId,
      status: 'requeued',
      dryRun: false,
      alreadyProcessed: false,
      job: requeued,
    };
    if (idempotencyKey) {
      this.singleIdempotency.set(idempotencyKey, result);
    }
    return result;
  }

  async safeRetryBatch(
    principal: OperatorPrincipal,
    jobIds: readonly string[],
    options: SafeRetryOptions = {}
  ): Promise<BatchRetryResult> {
    authorize(principal);
    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      throw new DeadLetterValidationError('jobIds must be a non-empty array');
    }
    if (jobIds.length > 100) {
      throw new DeadLetterValidationError('jobIds cannot exceed 100 jobs per batch');
    }

    const dryRun = options.dryRun === true;
    const batchKey = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
      ? options.idempotencyKey.trim()
      : null;

    if (!dryRun && batchKey && this.batchIdempotency.has(batchKey)) {
      return { ...this.batchIdempotency.get(batchKey)!, alreadyProcessed: true };
    }

    const uniqueIds = [...new Set(jobIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new DeadLetterValidationError('jobIds must contain at least one non-empty job id');
    }

    const results: SafeRetryResult[] = [];
    let requeued = 0;
    let eligible = 0;
    let skipped = 0;
    let failed = 0;

    for (const id of uniqueIds) {
      try {
        const res = await this.safeRetry(principal, id, {
          ...options,
          idempotencyKey: batchKey ? `${batchKey}:${id}` : undefined,
        });
        results.push(res);
        if (res.status === 'requeued') requeued += 1;
        else if (res.status === 'eligible') eligible += 1;
      } catch (err) {
        if (err instanceof DeadLetterInvalidStateError || err instanceof DeadLetterPoisonPillError) {
          skipped += 1;
          results.push({
            jobId: id,
            status: 'skipped',
            dryRun,
            alreadyProcessed: false,
            code: err.code,
            error: err.message,
          });
        } else {
          failed += 1;
          results.push({
            jobId: id,
            status: 'failed',
            dryRun,
            alreadyProcessed: false,
            code: err instanceof DeadLetterJobNotFoundError ? err.code : 'RETRY_FAILED',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const summary: BatchRetryResult = {
      dryRun,
      alreadyProcessed: false,
      totalRequested: uniqueIds.length,
      requeued,
      eligible,
      skipped,
      failed,
      results,
    };

    if (!dryRun && batchKey) {
      this.batchIdempotency.set(batchKey, summary);
    }
    return summary;
  }
}
