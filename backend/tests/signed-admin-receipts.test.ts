/**
 * Signed receipts for administrative changes (#592).
 *
 * Every applied admin config change (override set/clear, kill-switch engage
 * and clear) returns an HMAC receipt for its audit event. Receipts can be
 * verified against the stored event and reissued to the actor they belong to.
 *
 *  - normal:        each applied change returns a receipt that verifies against its event
 *  - failure:       bad or missing key refuses changes (fail closed) but never an emergency stop
 *  - retry:         reissue returns the byte-identical receipt; queued stop evidence can be reissued
 *  - authorization: receipts are disclosed only to the actor the change is attributed to
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import { AdminConfigError, AdminConfigService } from '../src/config/admin-config';
import { featureFlagKillSwitches, featureFlagOverrides } from '../src/config/feature-flags';
import { AuditReceiptError, RECEIPT_KEY_ENV, reissueAuditReceipt, verifyAuditReceipt } from '../src/audit/audit-receipt';
import { auditStore } from '../src/audit/audit-service';
import { CapabilityTokenService } from '../src/security/capability-tokens';
import { createOpsRouter } from '../src/routes/ops.routes';
import { correlationMiddleware } from '../src/observability/telemetry';

const FLAG = 'paymentAmountTolerance';
const KEY = 'signed-admin-receipts-test-key-0123456789';
const ALICE = 'maintainer-alice';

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

function service(env: Record<string, string | undefined>, opts: { auditDown?: () => boolean } = {}) {
  return new AdminConfigService({
    env,
    overrides: localOverrides(),
    killSwitches: localKillSwitches(),
    recordAudit: (event) => {
      if (opts.auditDown?.()) throw new Error('audit store down');
      return auditStore.recordEvent(event);
    },
  });
}

const set = (config: AdminConfigService, enabled: boolean | null, actorId = ALICE) =>
  config.setFeatureFlag({ flag: FLAG, enabled, reason: 'Pilot tolerance for testnet', expectedVersion: config.snapshot().version, actorId, capabilityId: 'cap-1' });

const decode = (receipt: string) => JSON.parse(Buffer.from(receipt.split('.')[2], 'base64url').toString('utf8'));

const rejects = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof AdminConfigError || err instanceof AuditReceiptError, String(err));
    assert.equal((err as AdminConfigError).code, code);
    return true;
  });

beforeEach(() => auditStore.clear());

describe('admin receipts — normal path (#592)', () => {
  it('an override change returns a receipt that verifies against its exact audit event', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    const result = set(config, true);
    assert.ok(result.receipt);
    const event = auditStore.getEventById(result.auditEventId!)!;
    const outcome = verifyAuditReceipt(result.receipt!, KEY, event);
    assert.equal(outcome.valid, true);
    if (outcome.valid) {
      assert.equal(outcome.claims.actorId, ALICE);
      assert.equal(outcome.claims.entityId, `featureFlags.${FLAG}`);
      assert.equal(outcome.claims.eventHash, event.hash);
    }
  });

  it('every applied change kind carries a receipt; no-ops do not', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    assert.ok(set(config, true).receipt, 'override set');
    assert.equal(set(config, true).receipt, null, 'no-op');
    assert.ok(config.engageKillSwitch({ flag: FLAG, reason: 'Incident 9: stop now', actorId: 'oncall-bob' }).receipt, 'kill switch');
    assert.equal(config.engageKillSwitch({ flag: FLAG, reason: 'Incident 9: pressed twice', actorId: 'oncall-bob' }).receipt, null, 'repeat');
    assert.ok(
      config.clearKillSwitch({ flag: FLAG, reason: 'Incident 9 resolved', expectedVersion: config.snapshot().version, actorId: ALICE, capabilityId: 'c' }).receipt,
      'kill switch clear'
    );
    assert.ok(set(config, null).receipt, 'override clear');
  });

  it('a receipt carries digests only: never the reason or the configured values', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt } = config.setFeatureFlag({
      flag: FLAG,
      enabled: true,
      reason: 'Ticket SECRET-RAMP-4471 approved',
      expectedVersion: 0,
      actorId: ALICE,
      capabilityId: 'c',
    });
    const raw = Buffer.from(receipt!.split('.')[2], 'base64url').toString('utf8');
    assert.doesNotMatch(raw, /SECRET-RAMP-4471/);
    assert.doesNotMatch(raw, /"enabled"/);
    assert.match(decode(receipt!).afterDigest, /^[0-9a-f]{64}$/);
  });

  it('a tampered receipt or another key fails verification', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt } = set(config, true);
    const [p1, p2, , sig] = receipt!.split('.');
    const forged = Buffer.from(JSON.stringify({ ...decode(receipt!), actorId: 'maintainer-mallory' })).toString('base64url');
    assert.deepEqual(verifyAuditReceipt(`${p1}.${p2}.${forged}.${sig}`, KEY), { valid: false, reason: 'signature' });
    assert.deepEqual(verifyAuditReceipt(receipt!, 'another-receipt-signing-key-9876543210'), { valid: false, reason: 'signature' });
  });
});

describe('admin receipts — failure path (#592)', () => {
  it('an invalid key refuses a change before any evidence is written', () => {
    const config = service({ [RECEIPT_KEY_ENV]: 'too-short' });
    rejects(() => set(config, true), 'CONFIG_AUDIT_UNAVAILABLE');
    assert.equal(auditStore.listChronological().length, 0);
    assert.equal(config.snapshot().version, 0);
  });

  it('production without a key refuses changes and clears (fail closed)', () => {
    const config = service({ NODE_ENV: 'production' });
    rejects(() => set(config, true), 'CONFIG_AUDIT_UNAVAILABLE');
    config.engageKillSwitch({ flag: FLAG, reason: 'Stop even without a key', actorId: 'oncall-bob' });
    rejects(
      () => config.clearKillSwitch({ flag: FLAG, reason: 'Trying to clear without key', expectedVersion: config.snapshot().version, actorId: ALICE, capabilityId: 'c' }),
      'CONFIG_AUDIT_UNAVAILABLE'
    );
  });

  it('outside production without a key, changes apply with receipt: null', () => {
    const result = set(service({}), true);
    assert.equal(result.changed, true);
    assert.equal(result.receipt, null);
  });

  it('an emergency stop is never blocked by a receipt problem', () => {
    for (const env of [{ NODE_ENV: 'production' }, { [RECEIPT_KEY_ENV]: 'too-short' }]) {
      const config = service(env);
      const stop = config.engageKillSwitch({ flag: FLAG, reason: 'Incident 10: stop now', actorId: 'oncall-bob' });
      assert.equal(stop.changed, true);
      assert.equal(stop.receipt, null);
      assert.equal(stop.flag.source, 'kill_switch');
    }
  });
});

describe('admin receipts — retry and authorization (#592)', () => {
  it('reissue is deterministic: byte-identical to the receipt issued at change time', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    const { receipt, auditEventId } = set(config, true);
    assert.equal(reissueAuditReceipt(auditStore.getEventById(auditEventId!), KEY, ALICE), receipt);
  });

  it('a stop recorded during an audit outage gets its receipt after the flush', () => {
    let down = true;
    const config = service({ [RECEIPT_KEY_ENV]: KEY }, { auditDown: () => down });
    const stop = config.engageKillSwitch({ flag: FLAG, reason: 'Incident 11: audit down too', actorId: 'oncall-bob' });
    assert.equal(stop.receipt, null);
    down = false;
    config.flushPendingEvidence();
    const event = auditStore.getEventsByEntity(`featureFlags.${FLAG}`)[0];
    const receipt = reissueAuditReceipt(event, KEY, 'oncall-bob');
    assert.equal(verifyAuditReceipt(receipt, KEY, event).valid, true);
  });

  it('reissue refuses other actors, system actors, unknown and non-administrative events', () => {
    const config = service({ [RECEIPT_KEY_ENV]: KEY });
    const event = auditStore.getEventById(set(config, true).auditEventId!);
    rejects(() => reissueAuditReceipt(event, KEY, 'maintainer-mallory'), 'RECEIPT_FORBIDDEN');
    rejects(() => reissueAuditReceipt(event, KEY, ''), 'RECEIPT_FORBIDDEN');
    rejects(() => reissueAuditReceipt(null, KEY, ALICE), 'RECEIPT_EVENT_NOT_FOUND');
    rejects(() => reissueAuditReceipt(event, null, ALICE), 'RECEIPT_KEY_MISSING');
    const invoiceEvent = auditStore.recordEvent({ action: 'INVOICE_CREATED', actor: { type: 'seller', id: ALICE }, scope: { entityType: 'invoice', entityId: 'i' } } as any);
    rejects(() => reissueAuditReceipt(invoiceEvent, KEY, ALICE), 'RECEIPT_EVENT_NOT_FOUND');
    const systemEvent = auditStore.recordEvent({ action: 'CONFIG_CHANGED', actor: { type: 'system', id: 'rollout-guard' }, scope: { entityType: 'config', entityId: 'x' } });
    rejects(() => reissueAuditReceipt(systemEvent, KEY, 'rollout-guard'), 'RECEIPT_FORBIDDEN');
  });
});

describe('receipt routes through the real ops router (#592)', () => {
  const ADMIN = 'signed-receipts-admin-token';
  const capabilities = new CapabilityTokenService({ secret: 'signed-receipts-capability-secret-0123' });
  const config = service({ [RECEIPT_KEY_ENV]: KEY });
  let server: Server;
  let base: string;

  before(async () => {
    const app = express();
    app.use(correlationMiddleware());
    app.use(express.json());
    app.use('/api', createOpsRouter({ storage: {} as any, adminToken: ADMIN, approvals: null, capabilities, adminConfig: config, receiptEnv: { [RECEIPT_KEY_ENV]: KEY } }));
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  afterEach(() => undefined);

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const cap = (action: string, target: string, subject: string) => capabilities.issue({ action, target, subject }).token;

  const change = async (enabled: boolean | null) => {
    const version = (await (await call('GET', '/ops/config')).json()).data.version;
    const res = await call(
      'PUT',
      `/ops/config/feature-flags/${FLAG}`,
      { enabled, reason: 'Pilot tolerance for testnet', expectedVersion: version },
      { 'x-capability-token': cap('config.feature_flag.set', FLAG, ALICE) }
    );
    assert.equal(res.status, 200);
    return (await res.json()).data as { receipt: string; auditEventId: string };
  };

  it('an override over HTTP returns a receipt that verifies by event id, also beyond the 500 newest events', async () => {
    const { receipt, auditEventId } = await change(true);
    assert.ok(receipt);
    for (let i = 0; i < 600; i++) {
      auditStore.recordEvent({ action: 'INVOICE_CREATED', actor: { type: 'seller', id: 's' }, scope: { entityType: 'invoice', entityId: `i-${i}` } } as any);
    }
    const verified = await call('POST', '/ops/audit-receipts/verify', { receipt, auditEventId });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).data.valid, true);
    assert.equal((await call('POST', '/ops/audit-receipts/verify', { receipt, auditEventId: 'missing' })).status, 404);
    assert.equal((await call('POST', '/ops/audit-receipts/verify', {})).status, 400);
  });

  it('reissue: the actor gets the identical receipt; others are refused without burning their capability', async () => {
    const { receipt, auditEventId } = await change(null);

    assert.equal((await call('POST', '/ops/audit-receipts/reissue', { auditEventId })).status, 401, 'no capability');
    const wrongTarget = cap('audit.receipt.reissue', 'another-event', ALICE);
    assert.equal((await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': wrongTarget })).status, 403);

    const malloryToken = cap('audit.receipt.reissue', auditEventId, 'maintainer-mallory');
    const mallory = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': malloryToken });
    assert.equal(mallory.status, 403);
    assert.equal((await mallory.json()).code, 'RECEIPT_FORBIDDEN');

    const aliceToken = cap('audit.receipt.reissue', auditEventId, ALICE);
    const ok = await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': aliceToken });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data.receipt, receipt);
    assert.equal((await call('POST', '/ops/audit-receipts/reissue', { auditEventId }, { 'x-capability-token': aliceToken })).status, 409, 'single use');
    assert.ok([401, 403].includes((await fetch(`${base}/ops/audit-receipts/reissue`, { method: 'POST' })).status));
  });
});
