/**
 * Signed receipts for administrative changes (#592).
 *
 * Receipts already covered runtime flag overrides (#428, admin-config.ts).
 * #592 extends them to every staged-rollout change (ramp, completion,
 * emergency disable, kill-switch clear), adds a reissue path for receipts that
 * were lost, and fixes verification against a stored event.
 *
 *  - normal:        each applied change returns a receipt that verifies against its event
 *  - failure:       bad or missing key refuses ramps (fail closed) but never an emergency stop
 *  - retry:         replays and reissue return the byte-identical receipt
 *  - authorization: receipts are disclosed only to the actor the change is attributed to
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import { FeatureRolloutController, RolloutError, type RolloutActor } from '../src/config/feature-rollout';
import { featureFlagKillSwitches, featureFlagRollouts } from '../src/config/feature-flags';
import { RECEIPT_KEY_ENV, reissueAuditReceipt, verifyAuditReceipt, AuditReceiptError } from '../src/audit/audit-receipt';
import { auditStore, type AuditEvent } from '../src/audit/audit-service';
import { CapabilityTokenService } from '../src/security/capability-tokens';
import { createOpsRouter } from '../src/routes/ops.routes';
import { correlationMiddleware } from '../src/observability/telemetry';

const FLAG = 'paymentAmountTolerance';
const KEY = 'signed-admin-receipts-test-key-0123456789';
const REASON = 'Stage 1 of the tolerance rollout';
const ALICE: RolloutActor = { id: 'maintainer-alice', role: 'maintainer' };
const ONCALL: RolloutActor = { id: 'oncall-bob', role: 'operator' };

function controller(env: Record<string, string | undefined>, opts: { failAudit?: () => boolean } = {}) {
  const events: AuditEvent[] = [];
  const c = new FeatureRolloutController({
    env,
    guardrails: { minSoakMs: 0 },
    guardedRolloutActive: () => false,
    recordAudit: (event) => {
      if (opts.failAudit?.()) throw new Error('audit store down');
      const full = auditStore.recordEvent(event);
      events.push(full);
      return full;
    },
  });
  return { c, events };
}

const decode = (receipt: string) => JSON.parse(Buffer.from(receipt.split('.')[2], 'base64url').toString('utf8'));

const rejects = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof RolloutError || err instanceof AuditReceiptError, String(err));
    assert.equal((err as RolloutError).code, code);
    return true;
  });

let controllers: FeatureRolloutController[] = [];
const make = (env: Record<string, string | undefined>, opts?: { failAudit?: () => boolean }) => {
  const h = controller(env, opts);
  controllers.push(h.c);
  return h;
};

beforeEach(() => auditStore.clear());
afterEach(() => {
  for (const c of controllers) c.reset();
  controllers = [];
  featureFlagKillSwitches.set(FLAG, false);
  featureFlagRollouts.set(FLAG, null);
});

describe('rollout receipts — normal path (#592)', () => {
  it('a ramp returns a receipt that verifies against its exact audit event', () => {
    const { c, events } = make({ [RECEIPT_KEY_ENV]: KEY });
    const result = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE });
    assert.ok(result.receipt, 'a receipt is issued');
    const event = events.at(-1)!;
    assert.equal(event.id, result.auditEventId);
    const outcome = verifyAuditReceipt(result.receipt!, KEY, event);
    assert.equal(outcome.valid, true);
    if (outcome.valid) {
      assert.equal(outcome.claims.actorId, ALICE.id);
      assert.equal(outcome.claims.entityId, `rollouts.${FLAG}`);
      assert.equal(outcome.claims.eventHash, event.hash);
    }
  });

  it('every kind of applied change carries a receipt; no-ops do not', () => {
    const { c } = make({ [RECEIPT_KEY_ENV]: KEY });
    assert.ok(c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE }).receipt);
    assert.equal(c.advance({ flag: FLAG, percentage: 10, expectedVersion: 1, reason: REASON, actor: ALICE }).receipt, null, 'no-op');
    const stop = c.emergencyDisable({ flag: FLAG, reason: 'Incident 9: stop the ramp', actor: ONCALL });
    assert.ok(stop.receipt, 'emergency disable');
    assert.equal(c.emergencyDisable({ flag: FLAG, reason: 'Incident 9: pressed twice', actor: ONCALL }).receipt, null, 'idempotent repeat');
    const cleared = c.clearKillSwitch({ flag: FLAG, expectedVersion: 2, reason: 'Incident 9 resolved', actor: ALICE });
    assert.ok(cleared.receipt, 'kill-switch clear');
    const ended = c.advance({ flag: FLAG, percentage: null, expectedVersion: 3, reason: 'Return control to env', actor: ALICE });
    assert.ok(ended.receipt, 'rollout completion');
  });

  it('a receipt carries digests only: never the reason or the configured values', () => {
    const { c } = make({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt } = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: 'Ticket SECRET-RAMP-4471 approved', actor: ALICE });
    const raw = Buffer.from(receipt!.split('.')[2], 'base64url').toString('utf8');
    assert.doesNotMatch(raw, /SECRET-RAMP-4471/);
    assert.doesNotMatch(raw, /"percentage"/);
    const claims = decode(receipt!);
    assert.match(claims.afterDigest, /^[0-9a-f]{64}$/);
  });

  it('a tampered receipt or a different key fails verification', () => {
    const { c, events } = make({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt } = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE });
    const [p1, p2, body, sig] = receipt!.split('.');
    const forged = Buffer.from(JSON.stringify({ ...decode(receipt!), actorId: 'maintainer-mallory' })).toString('base64url');
    assert.deepEqual(verifyAuditReceipt(`${p1}.${p2}.${forged}.${sig}`, KEY), { valid: false, reason: 'signature' });
    assert.deepEqual(verifyAuditReceipt(receipt!, 'another-receipt-signing-key-9876543210'), { valid: false, reason: 'signature' });
    assert.equal(verifyAuditReceipt(`${p1}.${p2}.${body}.${sig}`, KEY, events[0]).valid, true);
  });
});

describe('rollout receipts — failure path (#592)', () => {
  it('an invalid key refuses a ramp before any evidence is written', () => {
    const { c, events } = make({ [RECEIPT_KEY_ENV]: 'too-short' });
    rejects(() => c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE }), 'ROLLOUT_AUDIT_UNAVAILABLE');
    assert.equal(events.length, 0);
    assert.equal(c.state(FLAG).percentage, null, 'nothing applied');
  });

  it('production without a key refuses ramps and clears (fail closed)', () => {
    const { c } = make({ NODE_ENV: 'production' });
    rejects(() => c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE }), 'ROLLOUT_AUDIT_UNAVAILABLE');
    assert.equal(c.state(FLAG).version, 0);
  });

  it('outside production without a key, changes apply with receipt: null', () => {
    const { c } = make({});
    const result = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE });
    assert.equal(result.changed, true);
    assert.equal(result.receipt, null);
  });

  it('an emergency disable is never blocked by a receipt problem', () => {
    for (const env of [{ NODE_ENV: 'production' }, { [RECEIPT_KEY_ENV]: 'too-short' }]) {
      const { c } = make(env);
      const stop = c.emergencyDisable({ flag: FLAG, reason: 'Incident 10: stop now', actor: ONCALL });
      assert.equal(stop.changed, true);
      assert.equal(stop.receipt, null);
      assert.equal(featureFlagKillSwitches.isEngaged(FLAG), true);
      c.reset();
    }
  });

  it('an emergency disable during an audit outage applies, then its receipt is reissued after the flush', () => {
    let down = true;
    const { c } = make({ [RECEIPT_KEY_ENV]: KEY }, { failAudit: () => down });
    const stop = c.emergencyDisable({ flag: FLAG, reason: 'Incident 11: audit store down too', actor: ONCALL });
    assert.equal(stop.evidenceRecorded, false);
    assert.equal(stop.receipt, null);

    down = false;
    assert.deepEqual(c.flushPendingEvidence(), { recorded: 1, remaining: 0 });
    const event = auditStore.getEventsByEntity(`rollouts.${FLAG}`)[0];
    const receipt = reissueAuditReceipt(auditStore.getEventById(event.id), KEY, ONCALL.id);
    assert.equal(verifyAuditReceipt(receipt, KEY, event).valid, true);
  });
});

describe('rollout receipts — retry path (#592)', () => {
  it('a replayed request returns the original receipt without a second change', () => {
    const { c, events } = make({ [RECEIPT_KEY_ENV]: KEY });
    const first = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'r-1' });
    const again = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE, requestId: 'r-1' });
    assert.equal(again.replayed, true);
    assert.equal(again.receipt, first.receipt);
    assert.equal(events.length, 1);
  });

  it('reissue is deterministic: byte-identical to the receipt issued at change time', () => {
    const { c } = make({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt, auditEventId } = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE });
    assert.equal(reissueAuditReceipt(auditStore.getEventById(auditEventId!), KEY, ALICE.id), receipt);
  });
});

describe('rollout receipts — authorization (#592)', () => {
  it('reissue refuses other actors, system actors, unknown and non-administrative events', () => {
    const { c } = make({ [RECEIPT_KEY_ENV]: KEY });
    const { auditEventId } = c.advance({ flag: FLAG, percentage: 10, expectedVersion: 0, reason: REASON, actor: ALICE });
    const event = auditStore.getEventById(auditEventId!);
    rejects(() => reissueAuditReceipt(event, KEY, 'maintainer-mallory'), 'RECEIPT_FORBIDDEN');
    rejects(() => reissueAuditReceipt(event, KEY, ''), 'RECEIPT_FORBIDDEN');
    rejects(() => reissueAuditReceipt(null, KEY, ALICE.id), 'RECEIPT_EVENT_NOT_FOUND');
    rejects(() => reissueAuditReceipt(event, null, ALICE.id), 'RECEIPT_KEY_MISSING');

    const invoiceEvent = auditStore.recordEvent({
      action: 'INVOICE_CREATED',
      actor: { type: 'seller', id: ALICE.id },
      scope: { entityType: 'invoice', entityId: 'inv-1' },
    } as any);
    rejects(() => reissueAuditReceipt(invoiceEvent, KEY, ALICE.id), 'RECEIPT_EVENT_NOT_FOUND');

    const systemEvent = auditStore.recordEvent({
      action: 'CONFIG_CHANGED',
      actor: { type: 'system', id: 'rollout-guardrail' },
      scope: { entityType: 'config', entityId: `rollouts.${FLAG}` },
    });
    rejects(() => reissueAuditReceipt(systemEvent, KEY, 'rollout-guardrail'), 'RECEIPT_FORBIDDEN');
  });
});

describe('receipt routes through the real ops router (#592)', () => {
  const ADMIN = 'signed-receipts-admin-token';
  const capabilities = new CapabilityTokenService({ secret: 'signed-receipts-capability-secret-0123' });
  let server: Server;
  let base: string;
  let rollout: FeatureRolloutController;

  before(async () => {
    rollout = new FeatureRolloutController({ env: { [RECEIPT_KEY_ENV]: KEY }, guardrails: { minSoakMs: 0 }, guardedRolloutActive: () => false });
    const app = express();
    app.use(correlationMiddleware());
    app.use(express.json());
    app.use(
      '/api',
      createOpsRouter({
        storage: {} as any,
        adminToken: ADMIN,
        approvals: null,
        capabilities,
        rollout,
        receiptEnv: { [RECEIPT_KEY_ENV]: KEY },
      })
    );
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  after(async () => {
    rollout.reset();
    await new Promise((resolve) => server.close(resolve));
  });

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const cap = (action: string, target: string, subject: string) => capabilities.issue({ action, target, subject }).token;

  it('ramp over HTTP returns a receipt; verify by event id works (no more 500)', async () => {
    const res = await call(
      'PUT',
      `/ops/rollouts/${FLAG}`,
      { percentage: 10, expectedVersion: 0, reason: REASON },
      { 'x-capability-token': cap('config.feature_flag.rollout', FLAG, ALICE.id) }
    );
    assert.equal(res.status, 200);
    const { receipt, auditEventId } = (await res.json()).data;
    assert.ok(receipt);

    const verified = await call('POST', '/ops/audit-receipts/verify', { receipt, auditEventId });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).data.valid, true);

    const unknown = await call('POST', '/ops/audit-receipts/verify', { receipt, auditEventId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(unknown.status, 404);
  });

  it('verify finds an event that is older than the 500 most recent', async () => {
    const res = await call(
      'PUT',
      `/ops/rollouts/${FLAG}`,
      { percentage: 0, expectedVersion: 1, reason: 'Back to zero before load' },
      { 'x-capability-token': cap('config.feature_flag.rollout', FLAG, ALICE.id) }
    );
    const { receipt, auditEventId } = (await res.json()).data;
    for (let i = 0; i < 600; i++) {
      auditStore.recordEvent({ action: 'INVOICE_CREATED', actor: { type: 'seller', id: 's' }, scope: { entityType: 'invoice', entityId: `i-${i}` } } as any);
    }
    const verified = await call('POST', '/ops/audit-receipts/verify', { receipt, auditEventId });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).data.valid, true);
  });

  it('reissue: the original actor gets the identical receipt; others are refused and the capability is released', async () => {
    const res = await call(
      'PUT',
      `/ops/rollouts/${FLAG}`,
      { percentage: 5, expectedVersion: 2, reason: 'Small step after the reset' },
      { 'x-capability-token': cap('config.feature_flag.rollout', FLAG, ALICE.id) }
    );
    const { receipt, auditEventId } = (await res.json()).data;

    const missingCap = await call('POST', '/ops/audit-receipts/reissue', { auditEventId });
    assert.equal(missingCap.status, 401);

    const wrongTarget = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': cap('audit.receipt.reissue', 'some-other-event', ALICE.id) });
    assert.equal(wrongTarget.status, 403);

    const malloryToken = cap('audit.receipt.reissue', auditEventId, 'maintainer-mallory');
    const mallory = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': malloryToken });
    assert.equal(mallory.status, 403);
    assert.equal((await mallory.json()).code, 'RECEIPT_FORBIDDEN');
    const grant = capabilities.inspectGrant(malloryToken);
    assert.equal(grant.status, 'active', 'a refused reissue does not burn the capability');
    assert.equal(grant.usedCount, 0);

    const aliceToken = cap('audit.receipt.reissue', auditEventId, ALICE.id);
    const ok = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': aliceToken });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data.receipt, receipt);

    const reused = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': aliceToken });
    assert.equal(reused.status, 409, 'single use');

    assert.equal((await call('POST', '/ops/audit-receipts/reissue', {})).status, 400);
    assert.ok([401, 403].includes((await fetch(`${base}/ops/audit-receipts/reissue`, { method: 'POST' })).status));
  });
});
