/**
 * Feature rollout guardrails across both controllers (#609).
 *
 * Two controllers manage the same flags: staged percentage rollouts with a
 * kill switch (#309, feature-rollout.ts) and guarded cohort rollouts with
 * automatic rollback (#256, rollout-guard.ts). Before #609 the only wired call
 * site (payment verification) asked the guard alone, so the kill switch and
 * the staged percentage never reached it. These tests pin:
 *
 *  - normal:        one evaluation order everywhere, staged % reaches the call site
 *  - failure:       the kill switch stops env-on, overrides-on and guarded cohorts
 *  - retry:         a refused start/ramp succeeds once the other owner lets go
 *  - authorization: only maintainers ramp; replays are bound to their actor
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';

import { FeatureRolloutController, RolloutError, type RolloutActor } from '../src/config/feature-rollout';
import { RolloutGuard, RolloutGuardError } from '../src/config/rollout-guard';
import {
  FEATURE_FLAGS,
  evaluateFeatureFlag,
  featureFlagKillSwitches,
  featureFlagOverrides,
  featureFlagRollouts,
  isFeatureEnabled,
  isFeatureEnabledFor,
} from '../src/config/feature-flags';
import { amountsMatch } from '../src/services/payment-verification';
import type { AuditEvent } from '../src/audit/audit-service';
import { CapabilityTokenService } from '../src/security/capability-tokens';
import { createOpsRouter } from '../src/routes/ops.routes';
import { correlationMiddleware } from '../src/observability/telemetry';

const FLAG = 'paymentAmountTolerance' as const;
const ENV = FEATURE_FLAGS[FLAG].env;
const REASON = 'Stage tolerance for pilot sellers';
const ALICE: RolloutActor = { id: 'maintainer-alice', role: 'maintainer' };
const MALLORY: RolloutActor = { id: 'maintainer-mallory', role: 'maintainer' };
const ONCALL: RolloutActor = { id: 'oncall-bob', role: 'operator' };
const SELLERS = Array.from({ length: 400 }, (_, i) => `G${String(i).padStart(55, 'S')}`);

function recorder() {
  const events: AuditEvent[] = [];
  return {
    events,
    recordAudit: (event: Omit<AuditEvent, 'id' | 'timestamp'>) => {
      const full = { ...event, id: `evt-${events.length + 1}`, timestamp: new Date().toISOString() } as AuditEvent;
      events.push(full);
      return full;
    },
  };
}

/** A guard and a staged controller wired to each other and to the process flag state. */
function pair(env: Record<string, string | undefined> = {}) {
  const audit = recorder();
  const guard = new RolloutGuard({ env, recordAudit: audit.recordAudit });
  const staged = new FeatureRolloutController({
    env,
    guardrails: { minSoakMs: 0, maxStepPercent: 100 },
    recordAudit: audit.recordAudit,
    guardedRolloutActive: (flag) => guard.isActive(flag),
  });
  return { guard, staged, audit };
}

const rejectsWith = (fn: () => unknown, code: string, status: number) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof RolloutError || err instanceof RolloutGuardError, `unexpected ${String(err)}`);
    assert.equal((err as RolloutError).code, code);
    assert.equal((err as RolloutError).httpStatus, status);
    return true;
  });

const savedEnv = process.env[ENV];
let cleanup: Array<() => void> = [];

beforeEach(() => {
  featureFlagKillSwitches.set(FLAG, false);
  featureFlagRollouts.set(FLAG, null);
  featureFlagOverrides.set(FLAG, null);
});

afterEach(() => {
  for (const fn of cleanup.reverse()) fn();
  cleanup = [];
  featureFlagKillSwitches.set(FLAG, false);
  featureFlagRollouts.set(FLAG, null);
  featureFlagOverrides.set(FLAG, null);
  if (savedEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = savedEnv;
});

describe('one evaluation order for every caller (#609) — normal path', () => {
  it('evaluateFeatureFlag matches isFeatureEnabled / isFeatureEnabledFor in every state', () => {
    const env = { [ENV]: 'true' };
    const states: Array<() => void> = [
      () => {},
      () => featureFlagRollouts.set(FLAG, 30),
      () => featureFlagOverrides.set(FLAG, false),
      () => featureFlagKillSwitches.set(FLAG, true),
    ];
    for (const apply of states) {
      apply();
      assert.equal(evaluateFeatureFlag(FLAG, undefined, { env }), isFeatureEnabled(FLAG, env));
      for (const s of SELLERS.slice(0, 50)) {
        assert.equal(evaluateFeatureFlag(FLAG, s, { env }), isFeatureEnabledFor(FLAG, s, env));
      }
    }
  });

  it('with nothing configured, the guard serves exactly the environment value', () => {
    const on = new RolloutGuard({ env: { [ENV]: 'true' } });
    const off = new RolloutGuard({ env: {} });
    for (const s of SELLERS.slice(0, 20)) {
      assert.equal(on.isEnabledFor(FLAG, s), true);
      assert.equal(off.isEnabledFor(FLAG, s), false);
    }
    assert.equal(on.isEnabledFor(FLAG), true);
  });

  it('a staged percentage now reaches the guard (and so the payment call site) per seller', () => {
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    staged.advance({ flag: FLAG, percentage: 40, expectedVersion: 0, reason: REASON, actor: ALICE });

    const served = SELLERS.filter((s) => guard.isEnabledFor(FLAG, s));
    assert.ok(served.length > 100 && served.length < 220, `~40% of sellers expected, got ${served.length}`);
    for (const s of SELLERS) assert.equal(guard.isEnabledFor(FLAG, s), isFeatureEnabledFor(FLAG, s, {}));
    assert.equal(guard.isEnabledFor(FLAG), false, 'no subject: a partial rollout is off');
  });

  it('amountsMatch applies the staged rollout to the seller it is verifying for', () => {
    delete process.env[ENV];
    const staged = new FeatureRolloutController({ env: {}, guardrails: { minSoakMs: 0, maxStepPercent: 100 }, recordAudit: recorder().recordAudit });
    cleanup.push(() => staged.reset());
    assert.equal(amountsMatch('10.0000001', '10.0000000', SELLERS[0]), false, 'exact match before any rollout');
    staged.advance({ flag: FLAG, percentage: 100, expectedVersion: 0, reason: REASON, actor: ALICE });
    assert.equal(amountsMatch('10.0000001', '10.0000000', SELLERS[0]), true, '±1 stroop once the seller is in the rollout');
  });
});

describe('the kill switch stops every path (#609) — failure path', () => {
  it('stops tolerance at the payment call site even when the environment turns it on', () => {
    process.env[ENV] = 'true';
    const staged = new FeatureRolloutController({ env: {}, recordAudit: recorder().recordAudit });
    cleanup.push(() => staged.reset());
    assert.equal(amountsMatch('10.0000001', '10.0000000', SELLERS[0]), true, 'environment enables tolerance');

    staged.emergencyDisable({ flag: FLAG, reason: 'Incident 51: wrong settlements', actor: ONCALL });
    assert.equal(amountsMatch('10.0000001', '10.0000000', SELLERS[0]), false, 'kill switch wins at the call site');
    assert.equal(amountsMatch('10.0000001', '10.0000000'), false, 'and without a subject');
  });

  it('stops a guarded cohort that is still marked active', () => {
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    guard.start({ flag: FLAG, scope: { percentage: 100, allowList: [SELLERS[0]] }, reason: REASON, actorId: 'maint-1' });
    assert.equal(guard.isEnabledFor(FLAG, SELLERS[0]), true);

    staged.emergencyDisable({ flag: FLAG, reason: 'Incident 52: cohort misbehaving', actor: ONCALL });
    assert.equal(guard.get(FLAG)!.status, 'active', 'the guard record is untouched');
    for (const s of SELLERS.slice(0, 50)) assert.equal(guard.isEnabledFor(FLAG, s), false);
  });

  it('wins over a runtime override of true', () => {
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    featureFlagOverrides.set(FLAG, true);
    assert.equal(guard.isEnabledFor(FLAG, SELLERS[1]), true);
    staged.emergencyDisable({ flag: FLAG, reason: 'Incident 53: override misapplied', actor: ONCALL });
    assert.equal(guard.isEnabledFor(FLAG, SELLERS[1]), false);
  });

  it('refuses to start a guarded rollout while the kill switch is engaged, writing no evidence', () => {
    const { guard, staged, audit } = pair();
    cleanup.push(() => staged.reset());
    staged.emergencyDisable({ flag: FLAG, reason: 'Incident 54: stop everything', actor: ONCALL });
    const before = audit.events.length;
    rejectsWith(() => guard.start({ flag: FLAG, scope: { percentage: 10 }, reason: REASON, actorId: 'maint-1' }), 'ROLLOUT_KILLED', 409);
    assert.equal(audit.events.length, before);
    assert.equal(guard.get(FLAG), null);
  });
});

describe('one owner per flag (#609) — retry path', () => {
  it('a guarded start is refused during a staged rollout, and succeeds after the staged rollout ends', () => {
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    staged.advance({ flag: FLAG, percentage: 20, expectedVersion: 0, reason: REASON, actor: ALICE });
    rejectsWith(() => guard.start({ flag: FLAG, scope: { percentage: 10 }, reason: REASON, actorId: 'maint-1' }), 'ROLLOUT_CONFLICT', 409);

    staged.advance({ flag: FLAG, percentage: 0, expectedVersion: 1, reason: 'Back out the staged ramp', actor: ALICE });
    staged.advance({ flag: FLAG, percentage: null, expectedVersion: 2, reason: 'Hand control back to env', actor: ALICE });
    const record = guard.start({ flag: FLAG, scope: { percentage: 10 }, reason: REASON, actorId: 'maint-1' });
    assert.equal(record.status, 'active');
  });

  it('a staged ramp is refused while a guarded rollout is active, without changing state', () => {
    const { guard, staged, audit } = pair();
    cleanup.push(() => staged.reset());
    guard.start({ flag: FLAG, scope: { percentage: 10 }, reason: REASON, actorId: 'maint-1' });
    const events = audit.events.length;
    rejectsWith(
      () => staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'ramp-1' }),
      'ROLLOUT_CONFLICT',
      409
    );
    assert.equal(staged.state(FLAG).percentage, null);
    assert.equal(staged.state(FLAG).version, 0);
    assert.equal(audit.events.length, events, 'a refused ramp writes no evidence');

    // Retry with the same request id once the guard lets go: failures are not remembered.
    guard.rollback(FLAG, { reason: 'Hand the flag to the staged rollout', actorId: 'maint-1' });
    const retried = staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'ramp-1' });
    assert.equal(retried.changed, true);
    assert.equal(retried.replayed, false);
  });

  it('clearing the kill switch is refused while a guarded rollout is still active', () => {
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    guard.start({ flag: FLAG, scope: { percentage: 10 }, reason: REASON, actorId: 'maint-1' });
    staged.emergencyDisable({ flag: FLAG, reason: 'Incident 55: stop the cohort', actor: ONCALL });
    rejectsWith(
      () => staged.clearKillSwitch({ flag: FLAG, expectedVersion: 1, reason: 'Incident 55 resolved', actor: ALICE }),
      'ROLLOUT_CONFLICT',
      409
    );
    assert.ok(staged.state(FLAG).killSwitch, 'kill switch stays engaged');

    guard.rollback(FLAG, { reason: 'Roll back the cohort after incident 55', actorId: 'maint-1' });
    const cleared = staged.clearKillSwitch({ flag: FLAG, expectedVersion: 1, reason: 'Incident 55 resolved', actor: ALICE });
    assert.equal(cleared.state.percentage, 0);
  });
});

describe('rollout authorization (#609)', () => {
  it('an operator may stop but never ramp, and a viewer may do neither', () => {
    const { staged } = pair();
    cleanup.push(() => staged.reset());
    rejectsWith(() => staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ONCALL }), 'ROLLOUT_FORBIDDEN', 403);
    rejectsWith(
      () => staged.emergencyDisable({ flag: FLAG, reason: 'Viewers cannot stop things', actor: { id: 'carol', role: 'viewer' } }),
      'ROLLOUT_FORBIDDEN',
      403
    );
    assert.equal(staged.emergencyDisable({ flag: FLAG, reason: 'On call may always stop', actor: ONCALL }).changed, true);
  });

  it('a request id replays only for the actor who made it', () => {
    const { staged } = pair();
    cleanup.push(() => staged.reset());
    const first = staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'shared-id' });
    const replay = staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'shared-id' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.auditEventId, first.auditEventId);
    rejectsWith(
      () => staged.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: MALLORY, requestId: 'shared-id' }),
      'ROLLOUT_REQUEST_REUSED',
      409
    );
  });
});

describe('rollout routes through the real ops router (#609)', () => {
  it('GET /ops/rollouts/staged serves the staged snapshot while GET /ops/rollouts keeps the guard list', async () => {
    const ADMIN = 'rollout-unified-admin-token';
    const { guard, staged } = pair();
    cleanup.push(() => staged.reset());
    const app = express();
    app.use(correlationMiddleware());
    app.use(express.json());
    app.use(
      '/api',
      createOpsRouter({
        storage: {} as any,
        adminToken: ADMIN,
        approvals: null,
        capabilities: new CapabilityTokenService({ secret: 'rollout-unified-capability-secret-0123' }),
        rollout: staged,
        rollouts: guard,
      })
    );
    const server = app.listen(0);
    cleanup.push(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const get = (path: string, token = ADMIN) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });

    const snapshot = await (await get('/ops/rollouts/staged')).json();
    assert.equal(snapshot.success, true);
    assert.ok(Array.isArray(snapshot.data.flags));
    assert.equal(snapshot.data.flags.find((f: any) => f.flag === FLAG).version, 0);

    const list = await (await get('/ops/rollouts')).json();
    assert.ok(Array.isArray(list.data), 'the #256 contract is unchanged');

    assert.ok([401, 403].includes((await get('/ops/rollouts/staged', 'wrong-token')).status));
  });
});
