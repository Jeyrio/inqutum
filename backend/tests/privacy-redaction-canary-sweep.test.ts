/**
 * Privacy redaction across every log and export sink: a canary sweep (#467).
 *
 * The unit tests in privacy-redaction-logs-exports.test.ts (#521) pin the
 * redaction engine pattern by pattern. This suite works the other way round:
 * it plants one canary of every secret shape into every free-text field a
 * caller controls, drives each real sink end to end, and scans the complete
 * output for any fragment of any canary. A new field or sink that bypasses
 * redaction fails here even if no unit test mentions it.
 *
 * Sinks: structured logs (recent buffer and console), audit trail exports
 * (JSON, NDJSON, CSV), the tamper-evident ledger export, signed receipts,
 * rollout state, invoice exports (JSON, CSV) and user-facing error bodies.
 *
 * Paths: normal (success), failure (errors carrying secrets), retry (repeated
 * failures, re-export), authorization (denials never echo credentials).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MemoryAuditStore, exportAuditEvents, type AuditEvent } from '../src/audit/audit-service';
import { EventLedger } from '../src/audit/event-ledger';
import { signAuditReceipt } from '../src/audit/audit-receipt';
import { FeatureRolloutController } from '../src/config/feature-rollout';
import { featureFlagKillSwitches, featureFlagRollouts } from '../src/config/feature-flags';
import { metrics, measureOperation } from '../src/observability/telemetry';
import { ExportService } from '../src/exports/export-service';
import { AppError, buildUserSafeErrorResponse } from '../src/errors/error-taxonomy';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';

// Each canary embeds a unique fragment. Redaction must remove every fragment
// from every sink; the surrounding words may survive.
const CANARIES = {
  stellarSeed: { value: `S${'CANARYSEED'}${'X'.repeat(45)}`, fragment: 'CANARYSEED' },
  bearer: { value: 'Bearer canary.bearer.TOKENFRAG1', fragment: 'TOKENFRAG1' },
  dbUrl: { value: 'postgres://svc:DBPASSFRAG@db.internal:5432/app', fragment: 'DBPASSFRAG' },
  pem: { value: '-----BEGIN PRIVATE KEY-----\nPEMFRAGBODY\n-----END PRIVATE KEY-----', fragment: 'PEMFRAGBODY' },
  apiKey: { value: 'api_key=APIKEYFRAG', fragment: 'APIKEYFRAG' },
  password: { value: 'password: PWFRAG', fragment: 'PWFRAG' },
  accessToken: { value: 'access_token=ACCESSFRAG', fragment: 'ACCESSFRAG' },
} as const;

const FRAGMENTS = Object.values(CANARIES).map((c) => c.fragment);
/** One string carrying every canary, separated so each pattern can anchor. */
const ALL = Object.values(CANARIES)
  .map((c) => c.value)
  .join(' ; ');
/** Public values that must survive redaction. */
const SELLER = `G${'A'.repeat(55)}`;
const TX_HASH = 'b'.repeat(64);

function assertClean(sink: string, output: string) {
  const leaked = FRAGMENTS.filter((f) => output.includes(f));
  assert.deepEqual(leaked, [], `${sink} leaked canary fragments: ${leaked.join(', ')}`);
}

/** Captures console output for the duration of `fn`. */
async function captureConsole(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  }
  try {
    await fn().catch(() => undefined);
  } finally {
    Object.assign(console, original);
  }
  return lines.join('\n');
}

function auditEventWithCanaries(store: MemoryAuditStore): AuditEvent {
  return store.recordEvent({
    action: 'CONFIG_CHANGED',
    actor: { type: 'maintainer', id: 'maintainer-alice', ip: '10.0.0.1', userAgent: `curl/8 ${CANARIES.bearer.value}` },
    scope: { entityType: 'config', entityId: 'featureFlags.paymentAmountTolerance' },
    reason: `Incident 42: rotated creds ${ALL}`,
    beforeState: { note: ALL, nested: { list: [ALL], password: 'plain' } },
    afterState: { enabled: true, seller: SELLER, txHash: TX_HASH },
    metadata: { comment: ALL, apiKey: 'raw-key-value' },
  });
}

describe('canary sweep — audit trail and ledger exports (#467)', () => {
  it('normal path: JSON, NDJSON and CSV audit exports carry no canary fragment', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    auditEventWithCanaries(store);
    const events = store.listChronological();
    for (const format of ['json', 'ndjson', 'csv'] as const) {
      assertClean(`audit export (${format})`, exportAuditEvents(events, format));
    }
    const json = exportAuditEvents(events, 'json');
    assert.ok(json.includes(SELLER) && json.includes(TX_HASH), 'public identifiers survive');
    assert.ok(json.includes('Incident 42: rotated creds'), 'the non-secret part of the reason survives');
  });

  it('normal path: redaction happens before hashing, so the chain still verifies', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    auditEventWithCanaries(store);
    auditEventWithCanaries(store);
    assert.equal(store.verifyChain().valid, true);
  });

  it('normal path: the tamper-evident ledger export carries no canary fragment', () => {
    const ledger = new EventLedger();
    const store = new MemoryAuditStore(100, { ledger });
    auditEventWithCanaries(store);
    assertClean('ledger export', JSON.stringify(ledger.export()));
  });

  it('normal path: a signed receipt for the event carries no canary fragment', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    const event = auditEventWithCanaries(store);
    const receipt = signAuditReceipt(event, 'canary-sweep-receipt-key-0123456789abcdef');
    assertClean('receipt', receipt + Buffer.from(receipt.split('.')[2], 'base64url').toString('utf8'));
  });

  it('failure path: a CSV cell that looks like a formula stays text', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    for (const reason of ['=HYPERLINK("http://evil")', '+1+1', '-2+3', '@SUM(A1)']) {
      store.recordEvent({
        action: 'CONFIG_CHANGED',
        actor: { type: 'maintainer', id: 'm' },
        scope: { entityType: 'config', entityId: 'x' },
        reason,
      });
    }
    const rows = exportAuditEvents(store.listChronological(), 'csv').split('\n').slice(1);
    for (const row of rows) {
      const reasonCell = row.split('","')[7];
      assert.match(reasonCell, /^'[=+\-@]/, `formula not neutralised: ${reasonCell}`);
    }
  });

  it('retry path: events recorded before write-time redaction are still scrubbed on export', () => {
    // Simulates an event restored from an older store: raw text, no redaction.
    const legacy = {
      id: 'legacy-1',
      timestamp: new Date().toISOString(),
      action: 'CONFIG_CHANGED',
      actor: { type: 'maintainer', id: 'm' },
      scope: { entityType: 'config', entityId: 'x' },
      reason: ALL,
    } as AuditEvent;
    assertClean('audit export (csv, legacy event)', exportAuditEvents([legacy], 'csv'));
  });

  it('retry path: exporting twice is stable and stays clean', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    auditEventWithCanaries(store);
    const first = exportAuditEvents(store.listChronological(), 'csv');
    assert.equal(exportAuditEvents(store.listChronological(), 'csv'), first);
    assertClean('audit export (csv, second run)', first);
  });
});

describe('canary sweep — rollout state (#467)', () => {
  const FLAG = 'paymentAmountTolerance';
  afterEach(() => {
    featureFlagKillSwitches.set(FLAG, false);
    featureFlagRollouts.set(FLAG, null);
  });

  it('authorization path: an operator reason with secrets is scrubbed in the audit event and the staged snapshot', () => {
    const store = new MemoryAuditStore(100, { ledger: null });
    const rollout = new FeatureRolloutController({ env: {}, guardedRolloutActive: () => false, recordAudit: (e) => store.recordEvent(e) });
    try {
      rollout.emergencyDisable({ flag: FLAG, reason: `Stop: ${ALL}`, actor: { id: 'oncall-bob', role: 'operator', userAgent: CANARIES.bearer.value } });
      assertClean('staged rollout snapshot', JSON.stringify(rollout.snapshot()));
      assertClean('rollout audit export', exportAuditEvents(store.listChronological(), 'json'));
    } finally {
      rollout.reset();
    }
  });
});

describe('canary sweep — structured logs (#467)', () => {
  beforeEach(() => metrics.clear());

  it('normal path: metadata canaries never reach the log buffer or the console', async () => {
    const console = await captureConsole(() =>
      measureOperation('invoice.create', 'seller', 'canary-log-normal', async () => ({ ok: true }), {
        description: ALL,
        nested: { deeper: [ALL], secretKey: CANARIES.stellarSeed.value },
        sellerPublicKey: SELLER,
      })
    );
    assertClean('console (success)', console);
    const entry = metrics.getRecentLogs(10).find((l) => l.correlation_id === 'canary-log-normal');
    assert.ok(entry);
    assertClean('log buffer (success)', JSON.stringify(entry));
    assert.equal(entry!.metadata?.sellerPublicKey, SELLER);
  });

  it('failure path: an error whose message and code carry secrets is logged clean', async () => {
    const console = await captureConsole(() =>
      measureOperation('invoice.verify_payment', 'payer', 'canary-log-failure', async () => {
        throw Object.assign(new Error(`horizon said: ${ALL}`), { code: `E_${CANARIES.apiKey.value}` });
      })
    );
    assertClean('console (failure)', console);
    const entry = metrics.getRecentLogs(10).find((l) => l.correlation_id === 'canary-log-failure');
    assert.ok(entry);
    assertClean('log buffer (failure)', JSON.stringify(entry));
  });

  it('retry path: repeated failures never accumulate an unredacted message', async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      await measureOperation('horizon.poll', 'system', `canary-retry-${attempt}`, async () => {
        throw Object.assign(new Error(`attempt ${attempt}: ${ALL}`), { code: 'HORIZON_UNAVAILABLE' });
      }, { attempt }).catch(() => undefined);
    }
    assertClean('log buffer (retries)', JSON.stringify(metrics.getRecentLogs(50)));
  });

  it('production format: the JSON log line is clean too', async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const console = await captureConsole(() =>
        measureOperation('invoice.create', 'seller', 'canary-log-prod', async () => {
          throw Object.assign(new Error(ALL), { code: `X ${CANARIES.bearer.value}` });
        }, { note: ALL })
      );
      assert.ok(console.includes('canary-log-prod'), 'the structured line was emitted');
      assertClean('console (production JSON)', console);
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});

describe('canary sweep — invoice exports and error bodies (#467)', () => {
  let storage: MemoryInvoiceStorage;

  beforeEach(() => {
    memoryStorage.clear();
    storage = new MemoryInvoiceStorage();
  });

  it('normal path: JSON and CSV invoice exports carry no canary fragment', async () => {
    await storage.createInvoice({
      amount: 100,
      assetCode: 'XLM',
      sellerPublicKey: SELLER,
      description: `Consulting ${ALL}`,
      memo: 'INV-77 api_key=APIKEYFRAG',
      sellerName: 'Hidden Seller',
      customerEmail: 'hidden@example.com',
    } as any);
    const service = new ExportService(storage);
    for (const format of ['json', 'csv'] as const) {
      const artifact = await service.create(SELLER, { format });
      assertClean(`invoice export (${format})`, artifact.body);
      assert.ok(!artifact.body.includes('hidden@example.com'), 'PII is not exported');
    }
  });

  it('failure path: user-facing error bodies carry no canary fragment', () => {
    for (const err of [
      Object.assign(new Error(`db failed: ${ALL}`), { code: 'VALIDATION_FAILED' }),
      Object.assign(new Error(`connect ETIMEDOUT ${ALL}`), { code: 'ETIMEDOUT' }),
      new Error(`multi-line\n${ALL}\n    at /app/src/secret.ts:1:1`),
    ]) {
      assertClean('error body', JSON.stringify(buildUserSafeErrorResponse(err, 'canary-err')));
    }
  });

  it('authorization path: a denial never echoes the credential the caller sent', () => {
    const err = new AppError('UNAUTHORIZED_SELLER', `Denied for ${CANARIES.bearer.value} using ${CANARIES.stellarSeed.value}`);
    const body = buildUserSafeErrorResponse(err, 'canary-auth');
    assert.equal(body.code, 'UNAUTHORIZED_SELLER');
    assertClean('authorization error body', JSON.stringify(body));
  });

  it('authorization path: a cross-seller export is refused and the refusal leaks nothing', async () => {
    const service = new ExportService(storage);
    let caught: unknown;
    try {
      // The requester tries to export another scope while sending a secret as its identity.
      await service.create(CANARIES.stellarSeed.value, { format: 'json' }, SELLER);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'a cross-scope export is refused');
    assertClean('export refusal', JSON.stringify(buildUserSafeErrorResponse(caught, 'canary-export-auth')));
  });
});
