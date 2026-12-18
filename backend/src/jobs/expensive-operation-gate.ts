import {
  BoundedBackpressureQueue,
  QueueBackpressureError,
  type BackpressureConfig,
  type BackpressureMetrics,
  type BoundedEnqueueOptions,
} from './backpressure';
import type { Job, JobStore } from './job-types';

export class BackpressureBypassAuthorizationError extends Error {
  readonly code = 'BACKPRESSURE_BYPASS_FORBIDDEN';
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 403) {
    super(message);
    this.name = 'BackpressureBypassAuthorizationError';
    this.httpStatus = httpStatus;
  }
}

export interface SubmitExpensiveJobInput {
  type: string;
  payload: Record<string, unknown>;
  options?: BoundedEnqueueOptions;
}

export interface SubmitExpensiveJobResult {
  job: Job;
  created: boolean;
  alreadySubmitted: boolean;
  retryAfterSeconds: null;
}

/**
 * Coordinates admission control, idempotent retries, cost release on completion,
 * and strict bypass authorization for expensive background operations (#513).
 */
export class ExpensiveOperationGate {
  private readonly boundedQueue: BoundedBackpressureQueue;
  private readonly submittedByIdempotencyKey = new Map<string, Job>();

  constructor(store: JobStore, config: Partial<BackpressureConfig> = {}) {
    this.boundedQueue = new BoundedBackpressureQueue(store, undefined, config);
  }

  async submit(input: SubmitExpensiveJobInput): Promise<SubmitExpensiveJobResult> {
    if (!input.type?.trim()) {
      throw new Error('Job type is required');
    }

    const opts = input.options ?? {};
    if (opts.bypassBackpressure) {
      if (!opts.actorRole) {
        throw new BackpressureBypassAuthorizationError(
          'Actor authentication required to bypass backpressure',
          401
        );
      }
      if (!['MAINTAINER', 'ADMIN', 'SYSTEM'].includes(opts.actorRole)) {
        throw new BackpressureBypassAuthorizationError(
          `Actor role "${opts.actorRole}" is not authorized to bypass queue backpressure`,
          403
        );
      }
    }

    const idemKey = opts.idempotencyKey?.trim() || null;
    if (idemKey && this.submittedByIdempotencyKey.has(idemKey)) {
      return {
        job: this.submittedByIdempotencyKey.get(idemKey)!,
        created: false,
        alreadySubmitted: true,
        retryAfterSeconds: null,
      };
    }

    const { job, created } = await this.boundedQueue.enqueue(input.type, input.payload, opts);
    if (!created) {
      // Avoid double-counting workload cost when store deduplicated an existing key
      this.boundedQueue.getController().releaseJob(input.type, opts.costOverride);
    }
    if (idemKey) {
      this.submittedByIdempotencyKey.set(idemKey, job);
    }

    return {
      job,
      created,
      alreadySubmitted: !created,
      retryAfterSeconds: null,
    };
  }

  complete(type: string, costOverride?: number): void {
    this.boundedQueue.getController().releaseJob(type, costOverride);
  }

  async getStatus(): Promise<BackpressureMetrics> {
    return this.boundedQueue.getMetrics();
  }

  static toRetryAfterHeaderSeconds(err: QueueBackpressureError): number {
    return Math.max(1, Math.ceil(err.retryAfterMs / 1000));
  }
}
