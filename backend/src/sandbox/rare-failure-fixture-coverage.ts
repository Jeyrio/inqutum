/**
 * Executable coverage verification for the rare-failure fixture generators
 * (issue #599).
 *
 * `rare-failure-fixtures.ts` provides the deterministic generators; the unit
 * suite (`tests/rare-failure-fixtures.test.ts`) exercises them through the real
 * domain services. This module adds a *service-level* verification pass that
 * can be run without a test runner, so contributors and operators can confirm
 * the corpus still covers normal, failure, retry and authorization paths:
 *
 *   npm run fixtures:rare-failure            # human-readable summary
 *   npm run fixtures:rare-failure -- --json  # machine-readable report
 *
 * Every check is deterministic and offline: no database, no network and no
 * wall-clock dependence except the freshness of the webhook fixtures, which is
 * measured against a single `Date.now()` sample. The module only consumes the
 * public generators, so adding it does not change any existing contract.
 */
import { createHash } from 'node:crypto';
import {
  RareFailureFixtures,
  DEFAULT_FIXTURE_EPOCH_MS,
  canonicalFixtureJson,
} from './rare-failure-fixtures';
import {
  verifyHorizonPayment,
  checkInvoiceIsPayable,
  type VerificationResult,
} from '../services/payment-verification';
import { computeBackoffMs } from '../jobs/job-types';
import {
  verifyWebhookSignature,
  isTimestampStale,
} from '../webhooks/webhook-verification';

export type FixtureCategory = 'normal' | 'failure' | 'retry' | 'authorization';

export interface FixtureCheck {
  category: FixtureCategory;
  name: string;
  passed: boolean;
  detail: string;
}

export interface FixtureCoverageReport {
  ok: boolean;
  /** Fixed fixture epoch the run is anchored to. */
  epoch: string;
  /** Number of generators exposed per path category. */
  counts: Record<FixtureCategory, number>;
  checks: FixtureCheck[];
}

class FixtureAssertionError extends Error {}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new FixtureAssertionError(message);
}

function expectFailureCode(
  result: VerificationResult<unknown>,
  code: string,
): void {
  assert(result.ok === false, `expected a failure result, got success`);
  assert(
    result.code === code,
    `expected code ${code}, got ${String(result.code)}`,
  );
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalFixtureJson(value)).digest('hex');
}

/** Collects one pass/fail outcome per named behavior, never throwing. */
class CheckRecorder {
  readonly checks: FixtureCheck[] = [];

  run(category: FixtureCategory, name: string, fn: () => string): void {
    try {
      const detail = fn();
      this.checks.push({ category, name, passed: true, detail });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.checks.push({ category, name, passed: false, detail });
    }
  }
}

function countGenerators(
  group: Record<string, unknown> | undefined,
): number {
  return group ? Object.keys(group).length : 0;
}

/**
 * Runs the full behavioral matrix against the fixture corpus.
 *
 * Returns a report instead of throwing so CI scripts can print every failure at
 * once (mirroring `validateSeedDataset`). `ok` is true only when every check
 * passes and every category exposes at least one generator.
 */
export function validateRareFailureFixtures(
  nowMs = DEFAULT_FIXTURE_EPOCH_MS,
): FixtureCoverageReport {
  const r = new CheckRecorder();
  const wallClock = Date.now();

  /* ------------------------------- Normal -------------------------------- */
  r.run('normal', 'native XLM payment verifies', () => {
    const result = verifyHorizonPayment(
      RareFailureFixtures.normal.nativePayment().verifyInput,
    );
    assert(result.ok, 'native payment was rejected');
    return `accepted ${result.value.amount} ${result.value.assetCode}`;
  });

  r.run('normal', 'issued asset payment verifies', () => {
    const result = verifyHorizonPayment(
      RareFailureFixtures.normal.assetPayment().verifyInput,
    );
    assert(result.ok, 'issued asset payment was rejected');
    return `accepted ${result.value.amount} ${result.value.assetCode}`;
  });

  r.run('normal', 'queued job is claimable', () => {
    const job = RareFailureFixtures.normal.queuedJob({}, nowMs);
    assert(job.status === 'queued', `status was ${job.status}`);
    assert(job.attempts === 0, `attempts was ${job.attempts}`);
    assert(job.retryPolicy.maxAttempts > 0, 'retry policy missing attempts');
    return `job ${job.id} queued with ${job.retryPolicy.maxAttempts} attempts`;
  });

  r.run('normal', 'fresh webhook verifies and is not stale', () => {
    const webhook = RareFailureFixtures.normal.webhook({}, wallClock);
    assert(
      verifyWebhookSignature(
        webhook.payload,
        webhook.signature,
        webhook.secret,
        webhook.timestamp,
      ),
      'valid webhook signature was rejected',
    );
    assert(
      isTimestampStale(webhook.timestamp, 300) === false,
      'fresh webhook was reported stale',
    );
    return 'HMAC valid, timestamp inside 300s window';
  });

  /* ------------------------------- Failure ------------------------------- */
  r.run('failure', 'sub-stroop underpayment rejected', () => {
    const result = verifyHorizonPayment(
      RareFailureFixtures.failure.subStroopUnderpaid(2).verifyInput,
    );
    expectFailureCode(result, 'AMOUNT_MISMATCH');
    return 'AMOUNT_MISMATCH at 2 stroops short';
  });

  r.run('failure', 'malicious issuer clone rejected', () => {
    const result = verifyHorizonPayment(
      RareFailureFixtures.failure.maliciousIssuerClone().verifyInput,
    );
    expectFailureCode(result, 'ASSET_MISMATCH');
    return 'ASSET_MISMATCH for cloned USDC issuer';
  });

  r.run('failure', 'cross-network replay rejected', () => {
    const result = verifyHorizonPayment(
      RareFailureFixtures.failure.networkMismatch().verifyInput,
    );
    expectFailureCode(result, 'NETWORK_MISMATCH');
    return 'NETWORK_MISMATCH for TESTNET tx against PUBLIC invoice';
  });

  r.run('failure', 'target payment isolated among many operations', () => {
    const valid = verifyHorizonPayment(
      RareFailureFixtures.failure.multiOperation(true).verifyInput,
    );
    assert(valid.ok, 'valid target payment was not found');
    const invalid = verifyHorizonPayment(
      RareFailureFixtures.failure.multiOperation(false).verifyInput,
    );
    expectFailureCode(invalid, 'DESTINATION_MISMATCH');
    return 'target found when present, DESTINATION_MISMATCH when absent';
  });

  r.run('failure', 'expired invoice is not payable', () => {
    const race = RareFailureFixtures.failure.expiredInvoiceRace(nowMs);
    const result = checkInvoiceIsPayable(race.invoice.status);
    expectFailureCode(result, 'INVOICE_EXPIRED');
    return 'INVOICE_EXPIRED for settlement race';
  });

  r.run('failure', 'partial batch keeps mixed outcomes', () => {
    const batch = RareFailureFixtures.failure.partialBatchFailure();
    const retryable = batch.items.filter((i) => i.retryable).length;
    const permanent = batch.items.filter((i) => !i.retryable && i.outcome === 'failed').length;
    assert(retryable >= 1, 'no retryable item');
    assert(permanent >= 1, 'no permanent failure item');
    return `${batch.items.length} items (${retryable} retryable, ${permanent} permanent)`;
  });

  /* -------------------------------- Retry -------------------------------- */
  r.run('retry', 'dead-letter job is exhausted', () => {
    const { job } = RareFailureFixtures.retry.deadLetterEscalation({}, nowMs);
    assert(job.status === 'dead', `status was ${job.status}`);
    assert(
      job.attempts === job.retryPolicy.maxAttempts,
      `attempts ${job.attempts} != max ${job.retryPolicy.maxAttempts}`,
    );
    assert(
      job.errors.length === job.attempts,
      `${job.errors.length} errors for ${job.attempts} attempts`,
    );
    return `dead after ${job.attempts} attempts`;
  });

  r.run('retry', 'stale lock is reclaimable', () => {
    const job = RareFailureFixtures.retry.staleLockRecovery(nowMs);
    assert(job.lockedUntil !== null, 'no lease on running job');
    assert(
      Date.parse(job.lockedUntil) < nowMs,
      'lease is not in the past',
    );
    return `lease expired at ${job.lockedUntil}`;
  });

  r.run('retry', 'rate limit advertises backoff', () => {
    const fixture = RareFailureFixtures.retry.horizonRateLimit(nowMs);
    assert(fixture.status === 429, `status was ${fixture.status}`);
    assert(
      fixture.headers['retry-after'] === '3',
      'missing retry-after header',
    );
    const policy = { maxAttempts: 5, baseDelayMs: 1_000, backoffFactor: 2, maxDelayMs: 30_000 };
    const delays = [1, 2, 3, 4].map((attempt) => computeBackoffMs(policy, attempt));
    assert(
      delays.every((value, index) => index === 0 || value > delays[index - 1]),
      `backoff not increasing: ${delays.join(',')}`,
    );
    return `429 retry-after=3, backoff ${delays.join('/')}ms`;
  });

  /* ---------------------------- Authorization ---------------------------- */
  r.run('authorization', 'missing second approver is pending', () => {
    const bundle = RareFailureFixtures.authorization.missingSecondApprover(
      undefined,
      nowMs,
    );
    assert(bundle.intent.status === 'pending', `status was ${bundle.intent.status}`);
    assert(bundle.intent.approvedBy === null, 'intent was already approved');
    assert(
      bundle.intent.requestedBy !== bundle.secondApproverId,
      'requester and approver are the same actor',
    );
    assert(
      /^[0-9a-f]{64}$/.test(bundle.intent.paramsHash),
      'params hash is not sha256 hex',
    );
    return 'pending intent requires a distinct second approver';
  });

  r.run('authorization', 'expired intent TTL detected', () => {
    const bundle = RareFailureFixtures.authorization.expiredTtl(
      undefined,
      nowMs,
    );
    assert(
      Date.parse(bundle.intent.expiresAt) < nowMs,
      'intent is not past its TTL',
    );
    return `expired at ${bundle.intent.expiresAt}`;
  });

  r.run('authorization', 'stale webhook timestamp flagged', () => {
    const webhook = RareFailureFixtures.authorization.webhookStaleTimestamp(
      wallClock,
    );
    assert(
      isTimestampStale(webhook.timestamp, 300) === true,
      'stale timestamp was accepted',
    );
    return 'timestamp older than 300s is rejected';
  });

  r.run('authorization', 'forged webhook HMAC rejected', () => {
    const webhook = RareFailureFixtures.authorization.webhookForgedHmac(
      wallClock,
    );
    assert(
      verifyWebhookSignature(
        webhook.payload,
        webhook.signature,
        webhook.secret,
        webhook.timestamp,
      ) === false,
      'forged signature was accepted',
    );
    return 'forged signature rejected';
  });

  r.run('authorization', 'corrupted audit chain detected', () => {
    const { validChain, corruptedChain, tamperedIndex } =
      RareFailureFixtures.authorization.corruptedAuditChain(nowMs);

    // The clean chain is hash-linked and each stored hash recomputes.
    for (let i = 0; i < validChain.length; i++) {
      if (i > 0) {
        assert(
          validChain[i].previousHash === validChain[i - 1].hash,
          `valid chain link ${i} is broken`,
        );
      }
      const { hash, ...raw } = validChain[i];
      assert(sha256(raw) === hash, `valid event ${i} hash does not recompute`);
    }

    // The tampered node keeps its old hash, so recomputation exposes it.
    const tampered = corruptedChain[tamperedIndex];
    const { hash: tamperedHash, ...tamperedRaw } = tampered;
    assert(
      sha256(tamperedRaw) !== tamperedHash,
      `tampered event ${tamperedIndex} was not detected`,
    );
    return `tamper detected at index ${tamperedIndex}`;
  });

  /* ----------------------------- Determinism ----------------------------- */
  r.run('normal', 'generators are deterministic', () => {
    const pairs: Array<[string, unknown, unknown]> = [
      ['queuedJob', RareFailureFixtures.normal.queuedJob(), RareFailureFixtures.normal.queuedJob()],
      ['webhook', RareFailureFixtures.normal.webhook(), RareFailureFixtures.normal.webhook()],
      ['deadLetter', RareFailureFixtures.retry.deadLetterEscalation(), RareFailureFixtures.retry.deadLetterEscalation()],
      ['staleLock', RareFailureFixtures.retry.staleLockRecovery(), RareFailureFixtures.retry.staleLockRecovery()],
      ['auditChain', RareFailureFixtures.authorization.corruptedAuditChain(), RareFailureFixtures.authorization.corruptedAuditChain()],
    ];
    for (const [name, a, b] of pairs) {
      assert(
        canonicalFixtureJson(a) === canonicalFixtureJson(b),
        `${name} is not deterministic`,
      );
    }
    return `${pairs.length} generators byte-identical across runs`;
  });

  const counts: Record<FixtureCategory, number> = {
    normal: countGenerators(RareFailureFixtures.normal),
    failure: countGenerators(RareFailureFixtures.failure),
    retry: countGenerators(RareFailureFixtures.retry),
    authorization: countGenerators(RareFailureFixtures.authorization),
  };

  const categoryCovered = (Object.keys(counts) as FixtureCategory[]).every(
    (category) => counts[category] > 0,
  );

  return {
    ok: categoryCovered && r.checks.every((check) => check.passed),
    epoch: new Date(nowMs).toISOString(),
    counts,
    checks: r.checks,
  };
}
