import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRareFailureFixtures,
  type FixtureCategory,
} from '../src/sandbox/rare-failure-fixture-coverage';
import { RareFailureFixtures } from '../src/sandbox/rare-failure-fixtures';

const CATEGORIES: FixtureCategory[] = [
  'normal',
  'failure',
  'retry',
  'authorization',
];

describe('Rare-failure fixture coverage verifier (issue #599)', () => {
  it('passes every behavioral check across the four path categories', () => {
    const report = validateRareFailureFixtures();

    assert.equal(report.ok, true);
    assert.ok(report.checks.length > 0);
    for (const check of report.checks) {
      assert.equal(
        check.passed,
        true,
        `${check.category}/${check.name} failed: ${check.detail}`,
      );
    }
  });

  it('exposes generators for normal, failure, retry and authorization paths', () => {
    const report = validateRareFailureFixtures();

    assert.deepEqual(report.counts, {
      normal: 4,
      failure: 6,
      retry: 3,
      authorization: 5,
    });

    const exercised = new Set(report.checks.map((check) => check.category));
    for (const category of CATEGORIES) {
      assert.ok(exercised.has(category), `no checks exercised ${category}`);
    }
  });

  it('covers the specific rare edge cases named by the issue', () => {
    const report = validateRareFailureFixtures();
    const passing = report.checks
      .filter((check) => check.passed)
      .map((check) => check.name);

    for (const expected of [
      'native XLM payment verifies',
      'issued asset payment verifies',
      'sub-stroop underpayment rejected',
      'malicious issuer clone rejected',
      'cross-network replay rejected',
      'dead-letter job is exhausted',
      'stale lock is reclaimable',
      'rate limit advertises backoff',
      'missing second approver is pending',
      'expired intent TTL detected',
      'stale webhook timestamp flagged',
      'forged webhook HMAC rejected',
      'corrupted audit chain detected',
    ]) {
      assert.ok(passing.includes(expected), `missing passing check: ${expected}`);
    }
  });

  it('produces a deterministic report across repeated runs', () => {
    assert.deepEqual(
      validateRareFailureFixtures(),
      validateRareFailureFixtures(),
    );
  });

  it('does not alter the existing fixture registry contract', () => {
    // The verifier is additive: the public registry keeps the same shape and
    // every generator remains callable.
    assert.deepEqual(Object.keys(RareFailureFixtures).sort(), [
      'accounts',
      'authorization',
      'failure',
      'normal',
      'ownership',
      'policy',
      'retry',
      'security',
    ]);
    for (const category of CATEGORIES) {
      const group = RareFailureFixtures[category];
      assert.equal(typeof group, 'object');
      for (const [name, generator] of Object.entries(group)) {
        assert.equal(typeof generator, 'function', `${category}.${name} not callable`);
      }
    }
  });
});
