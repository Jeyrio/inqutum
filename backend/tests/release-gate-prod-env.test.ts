/**
 * Release readiness gate — production environment invariants (Issue #613).
 *
 * The gate suite (#270, #313, #551) proves the security gate *blocks* an unsafe
 * production env (ALLOW_SIMULATE, wildcard CORS, weak admin token). It does not
 * prove the other half of the contract, which is what makes a gate safe to put
 * in front of every release:
 *
 *   - normal path: a correctly hardened production env PASSES (no false block);
 *   - scoping: the production-only invariants are skipped outside production, so
 *     a dev/test release is not blocked by production rules;
 *   - boundary: JOBS_ADMIN_TOKEN of exactly 16 chars passes, 15 fails, and an
 *     unset token is allowed.
 *
 * `checkSecurityGate` is run against the real repo root so its secret/PII/export
 * scans pass (as the #270 "evaluates all 4 gates" test establishes), isolating
 * the env invariants under test.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as path from 'path';
import { checkSecurityGate } from '../../scripts/release-readiness-gate';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const hardened = (): Record<string, string> => ({
  NODE_ENV: 'production',
  ALLOW_SIMULATE: 'false',
  FRONTEND_URL: 'https://app.example.com',
  JOBS_ADMIN_TOKEN: 'a'.repeat(32),
});

const run = (releaseEnv: Record<string, string | undefined>) =>
  checkSecurityGate(REPO_ROOT, { releaseEnv: releaseEnv as NodeJS.ProcessEnv });

describe('Release gate production-env invariants (Issue #613)', () => {
  it('normal path: a correctly hardened production env passes the security gate', async () => {
    const res = await run(hardened());
    assert.equal(res.status, 'PASS');
    assert.ok(
      (res.details ?? []).some((d) => /production environment security invariants/i.test(d)),
      'the gate should record that it verified the production invariants'
    );
  });

  it('scoping: production-only invariants do not block non-production releases', async () => {
    for (const NODE_ENV of ['development', 'test', undefined]) {
      // ALLOW_SIMULATE=true + wildcard CORS would block in production; outside it they must be ignored.
      const res = await run({ NODE_ENV, ALLOW_SIMULATE: 'true', FRONTEND_URL: '*', JOBS_ADMIN_TOKEN: 'short' });
      assert.equal(res.status, 'PASS', `NODE_ENV=${String(NODE_ENV)} must not trigger production env guards`);
    }
  });

  it('boundary: admin token of exactly 16 chars passes, 15 fails, and an unset token is allowed', async () => {
    const at16 = await run({ ...hardened(), JOBS_ADMIN_TOKEN: 'a'.repeat(16) });
    assert.equal(at16.status, 'PASS', '16-char token is the inclusive lower bound');

    const at15 = await run({ ...hardened(), JOBS_ADMIN_TOKEN: 'a'.repeat(15) });
    assert.equal(at15.status, 'FAIL', '15-char token must be rejected');
    assert.ok(at15.remediation && at15.remediation.length > 0, 'a failed gate must carry remediation');

    const noToken = hardened();
    delete noToken.JOBS_ADMIN_TOKEN;
    const unset = await run(noToken);
    assert.equal(unset.status, 'PASS', 'the gate only checks the token when one is set');
  });
});
