/**
 * Feature rollout guardrails: the emergency kill switch (#609).
 *
 * Before #609 the only way to stop a feature at runtime was a normal override
 * change, which needs a capability and the current config version, so a
 * concurrent change or a slow approval could delay an emergency stop. These
 * tests pin the kill switch and how the rollout guard (#256) respects it.
 *
 *  - normal:        kill switch beats overrides and the environment, at the payment call site too
 *  - failure:       an audit outage never blocks a stop; evidence is queued, clearing is refused
 *  - retry:         repeated stops are no-ops; flush then clear; guard rollback is verified
 *  - authorization: stop needs only the admin token; clearing needs a capability and the version
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import { AdminConfigError, AdminConfigService } from '../src/config/admin-config';
import { FEATURE_FLAGS, featureFlagKillSwitches, featureFlagOverrides, isFeatureEnabled } from '../src/config/feature-flags';
import type { AuditEvent } from '../src/audit/audit-service';
import { RolloutGuard, RolloutGuardError, type SignalSample } from '../src/ops/rollout-guard';
import { amountsMatch } from '../src/services/payment-verification';
import { CapabilityTokenService } from '../src/security/capability-tokens';
import { createOpsRouter } from '../src/routes/ops.routes';
import { correlationMiddleware } from '../src/observability/telemetry';

const FLAG = 'paymentAmountTolerance';
const ENV = FEATURE_FLAGS[FLAG].env;
const REASON = 'Incident 51: wrong settlements';
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function localOverrides() {
  const map = new Map<string, boolean>();
  return {
    get: (flag: string) => map.get(flag),
    set: (flag: string, value: boolean | null) => (value === null ? map.delete(flag) : map.set(flag, value)),
  } as typeof featureFlagOverrides;
}

function localKillSwitches() {
  const set = new Set<string>();
  return {
    isEngaged: (flag: string) => set.has(flag),
    set: (flag: string, engaged: boolean) => (engaged ? set.add(flag) : set.delete(flag), undefined),
  } as typeof featureFlagKillSwitches;
}

function harness(opts: { env?: Record<string, string | undefined>; auditDown?: () => boolean } = {}) {
  let nowMs = T0;
  const audit: AuditEvent[] = [];
  const config = new AdminConfigService({
    overrides: localOverrides(),
    killSwitches: localKillSwitches(),
    env: opts.env ?? {},
    now: () => new Date(nowMs),
    recordAudit: (event) => {
      if (opts.auditDown?.()) throw new Error('audit store down');
      const full = { ...event, id: `evt-${audit.length + 1}`, timestamp: new Date(nowMs).toISOString(), hash: `h-${audit.length + 1}` } as AuditEvent;
      audit.push(full);
      return full;
    },
  });
  let sample: SignalSample = { total: 0, failures: 0 };
  let n = 0;
  const guard = new RolloutGuard({ config, signals: () => ({ ...sample }), now: () => new Date(nowMs), newId: () => `r-${++n}` });
  return {
    config,
    guard,
    audit,
    advance: (ms: number) => (nowMs += ms),
    traffic: (total: number, failures: number) => (sample = { total: sample.total + total, failures: sample.failures + failures }),
  };
}

const flagOf = (config: AdminConfigService) => config.snapshot().featureFlags.find((f) => f.flag === FLAG)!;
const engage = (config: AdminConfigService, actorId = 'oncall-bob', reason: unknown = REASON) =>
  config.engageKillSwitch({ flag: FLAG, reason, actorId });
const rejects = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof AdminConfigError || err instanceof RolloutGuardError, String(err));
    assert.equal((err as AdminConfigError).code, code);
    return true;
  });

describe('kill switch — normal path (#609)', () => {
  it('forces the safe default over the environment and an override, and reports its source', () => {
    const { config } = harness({ env: { [ENV]: 'true' } });
    config.setFeatureFlag({ flag: FLAG, enabled: true, reason: 'Enable for pilot', expectedVersion: 0, actorId: 'alice', capabilityId: 'c1' });
    assert.equal(flagOf(config).effective, true);

    const result = engage(config);
    assert.equal(result.changed, true);
    assert.equal(result.version, 2, 'a stop moves the version so concurrent writers notice');
    const state = flagOf(config);
    assert.deepEqual([state.effective, state.source, state.override], [false, 'kill_switch', true]);
    assert.equal(state.killSwitch?.engagedBy, 'oncall-bob');
  });

  it('writes a CONFIG_CHANGED event with kill_switch_engaged', () => {
    const { config, audit } = harness();
    engage(config);
    const event = audit.at(-1)!;
    assert.equal(event.action, 'CONFIG_CHANGED');
    assert.equal(event.metadata?.change, 'kill_switch_engaged');
    assert.equal(event.scope.entityId, `featureFlags.${FLAG}`);
  });

  it('the process kill switch reaches the payment call site even when the environment enables tolerance', () => {
    const saved = process.env[ENV];
    process.env[ENV] = 'true';
    const config = new AdminConfigService({ recordAudit: (e) => ({ ...e, id: 'x', timestamp: new Date().toISOString() }) as AuditEvent });
    try {
      assert.equal(amountsMatch('10.0000001', '10.0000000'), true, 'environment enables ±1 stroop');
      config.engageKillSwitch({ flag: FLAG, reason: REASON, actorId: 'oncall-bob' });
      assert.equal(isFeatureEnabled(FLAG), false);
      assert.equal(amountsMatch('10.0000001', '10.0000000'), false, 'kill switch wins at the call site');
    } finally {
      config.resetKillSwitches();
      if (saved === undefined) delete process.env[ENV];
      else process.env[ENV] = saved;
    }
    assert.equal(featureFlagKillSwitches.isEngaged(FLAG), false);
  });
});

describe('kill switch — failure path (#609)', () => {
  it('an audit outage never blocks the stop; evidence is queued and clearing is refused until flushed', () => {
    let down = true;
    const { config, audit } = harness({ auditDown: () => down });
    const stop = engage(config);
    assert.equal(stop.changed, true);
    assert.equal(stop.evidenceRecorded, false);
    assert.equal(flagOf(config).effective, false, 'the stop applied');
    assert.equal(config.pendingEvidenceCount(), 1);

    down = false;
    rejects(() => config.clearKillSwitch({ flag: FLAG, reason: 'Incident 51 resolved', expectedVersion: 1, actorId: 'alice', capabilityId: 'c2' }), 'CONFIG_AUDIT_UNAVAILABLE');
    assert.deepEqual(config.flushPendingEvidence(), { recorded: 1, remaining: 0 });
    assert.equal(audit.at(-1)!.metadata?.evidenceDelayed, true);
    const cleared = config.clearKillSwitch({ flag: FLAG, reason: 'Incident 51 resolved', expectedVersion: 1, actorId: 'alice', capabilityId: 'c2' });
    assert.equal(cleared.changed, true);
  });

  it('a flush during a continuing outage stops at the first failure and keeps the queue', () => {
    const { config } = harness({ auditDown: () => true });
    engage(config);
    assert.deepEqual(config.flushPendingEvidence(), { recorded: 0, remaining: 1 });
  });

  it('a clear refused by the audit store applies nothing', () => {
    let down = false;
    const { config } = harness({ auditDown: () => down });
    engage(config);
    down = true;
    rejects(() => config.clearKillSwitch({ flag: FLAG, reason: 'Trying during outage', expectedVersion: 1, actorId: 'alice', capabilityId: 'c' }), 'CONFIG_AUDIT_UNAVAILABLE');
    assert.ok(flagOf(config).killSwitch, 'still engaged');
    assert.equal(config.snapshot().version, 1);
  });

  it('rejects unknown flags, missing reasons and anonymous stops', () => {
    const { config } = harness();
    rejects(() => config.engageKillSwitch({ flag: 'nope', reason: REASON, actorId: 'bob' }), 'UNKNOWN_FEATURE_FLAG');
    rejects(() => engage(config, 'bob', 'short'), 'INVALID_CONFIG_CHANGE');
    rejects(() => engage(config, '  '), 'INVALID_CONFIG_CHANGE');
    rejects(() => config.clearKillSwitch({ flag: FLAG, reason: 'Nothing to clear here', expectedVersion: 0, actorId: 'a', capabilityId: 'c' }), 'KILL_SWITCH_NOT_ENGAGED');
  });
});

describe('kill switch — retry path (#609)', () => {
  it('pressing stop again is a no-op: no version move, no second event', () => {
    const { config, audit } = harness();
    engage(config);
    const again = engage(config, 'oncall-carol');
    assert.equal(again.changed, false);
    assert.equal(again.version, 1);
    assert.equal(audit.length, 1);
    assert.equal(flagOf(config).killSwitch?.engagedBy, 'oncall-bob', 'the first stop is kept');
  });

  it('a stale version on clear is a conflict; re-read and retry succeeds and restores the previous override', () => {
    const { config } = harness();
    config.setFeatureFlag({ flag: FLAG, enabled: true, reason: 'Enable for pilot', expectedVersion: 0, actorId: 'alice', capabilityId: 'c1' });
    engage(config);
    rejects(() => config.clearKillSwitch({ flag: FLAG, reason: 'Incident 51 resolved', expectedVersion: 1, actorId: 'alice', capabilityId: 'c2' }), 'CONFIG_VERSION_CONFLICT');
    const cleared = config.clearKillSwitch({ flag: FLAG, reason: 'Incident 51 resolved', expectedVersion: config.snapshot().version, actorId: 'alice', capabilityId: 'c2' });
    assert.deepEqual([cleared.flag.effective, cleared.flag.source], [true, 'override']);
  });
});

describe('rollout guard respects the kill switch (#609)', () => {
  it('refuses to start a rollout while the kill switch is engaged, changing nothing', async () => {
    const { config, guard, audit } = harness();
    engage(config);
    const events = audit.length;
    await assert.rejects(
      guard.start({ flag: FLAG, reason: 'Stage tolerance on testnet', actorId: 'alice', capabilityId: 'c' }),
      (err: unknown) => err instanceof RolloutGuardError && err.code === 'ROLLOUT_KILLED' && err.httpStatus === 409
    );
    assert.equal(audit.length, events);
    assert.equal(flagOf(config).override, null);
  });

  it('a kill switch during monitoring rolls the rollout back and verifies, so clearing cannot resume it', async () => {
    const { config, guard } = harness();
    const rollout = await guard.start({ flag: FLAG, reason: 'Stage tolerance on testnet', actorId: 'alice', capabilityId: 'c' });
    assert.equal(flagOf(config).override, true);

    engage(config);
    const after = await guard.evaluate(rollout.id);
    assert.equal(after.state, 'ROLLED_BACK');
    assert.equal(after.trigger, 'KILL_SWITCH');
    assert.equal(after.rollbackVerification?.verified, true);
    assert.equal(flagOf(config).override, null, 'pre-rollout override restored');

    config.clearKillSwitch({ flag: FLAG, reason: 'Incident 51 resolved', expectedVersion: config.snapshot().version, actorId: 'alice', capabilityId: 'c3' });
    assert.equal(flagOf(config).effective, false, 'the rollout does not silently resume');
  });
});

describe('kill switch routes (#609)', () => {
  const ADMIN = 'kill-switch-admin-token';
  const capabilities = new CapabilityTokenService({ secret: 'kill-switch-capability-secret-0123456789' });
  let down = false;
  const h = harness({ auditDown: () => down });
  let server: Server;
  let base: string;

  before(async () => {
    const app = express();
    app.use(correlationMiddleware());
    app.use(express.json());
    app.use('/api', createOpsRouter({ storage: {} as any, adminToken: ADMIN, approvals: null, capabilities, adminConfig: h.config }));
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  afterEach(() => {
    down = false;
  });

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('every kill-switch route needs the admin token', async () => {
    for (const [method, path] of [
      ['POST', `/ops/config/feature-flags/${FLAG}/kill-switch`],
      ['DELETE', `/ops/config/feature-flags/${FLAG}/kill-switch`],
      ['POST', '/ops/config/evidence/flush'],
    ]) {
      const res = await fetch(`${base}${path}`, { method });
      assert.ok([401, 403].includes(res.status), `${method} ${path} answered ${res.status}`);
    }
  });

  it('stop with the admin token alone, during an audit outage; flush; clear only with a capability', async () => {
    down = true;
    const stop = await call('POST', `/ops/config/feature-flags/${FLAG}/kill-switch`, { actorId: 'oncall-bob', reason: REASON });
    assert.equal(stop.status, 200);
    assert.equal((await stop.json()).data.evidenceRecorded, false);
    assert.equal((await call('POST', '/ops/config/evidence/flush')).status, 503);
    down = false;
    assert.equal((await call('POST', '/ops/config/evidence/flush')).status, 200);

    const version = (await (await call('GET', '/ops/config')).json()).data.version;
    const body = { reason: 'Incident 51 resolved', expectedVersion: version };
    assert.equal((await call('DELETE', `/ops/config/feature-flags/${FLAG}/kill-switch`, body)).status, 401, 'no capability');
    const wrong = capabilities.issue({ action: 'config.feature_flag.set', target: FLAG, subject: 'alice' }).token;
    assert.equal((await call('DELETE', `/ops/config/feature-flags/${FLAG}/kill-switch`, body, { 'x-capability-token': wrong })).status, 403, 'wrong action');
    const token = capabilities.issue({ action: 'config.feature_flag.kill_switch.clear', target: FLAG, subject: 'alice' }).token;
    const ok = await call('DELETE', `/ops/config/feature-flags/${FLAG}/kill-switch`, body, { 'x-capability-token': token });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data.flag.source, 'environment');
  });

  it('a stop without an actor is refused', async () => {
    const res = await call('POST', `/ops/config/feature-flags/${FLAG}/kill-switch`, { reason: REASON });
    assert.equal(res.status, 400);
  });
});
