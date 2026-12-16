import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import { SessionRevocationStore } from '../src/auth/revocation-store.ts';
import {
  SecurityEventConflictError,
  SecurityEventInvalidationService,
  SecurityEventValidationError,
} from '../src/auth/security-event-invalidation.ts';
import { issueSessionToken, verifySessionToken } from '../src/auth/session-token.ts';
import { createAuthRouter } from '../src/routes/auth.routes.ts';

const SECRET = 'test-session-secret-0123456789abcdef';
const MAINTAINER_TOKEN = 'test-maintainer-bearer-token-123';
const WALLET_A = Keypair.random().publicKey();
const WALLET_B = Keypair.random().publicKey();

async function withAuthServer(
  revocationStore: SessionRevocationStore,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createAuthRouter({
      enableRateLimiting: false,
      revocationStore,
      env: () => ({
        AUTH_SESSION_SECRET: SECRET,
        MAINTAINER_API_TOKENS: MAINTAINER_TOKEN,
      }),
    })
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

describe('Security-event session invalidation (#481)', () => {
  it('normal path: invalidates all prior sessions for subject while allowing newly issued sessions', () => {
    const store = new SessionRevocationStore();
    const service = new SecurityEventInvalidationService(store, { onAudit: () => {} });

    const issuedAtSec = 1_700_000_000;
    const oldSession = issueSessionToken(SECRET, WALLET_A, { nowMs: issuedAtSec * 1000, ttlSeconds: 3600 });
    const receipt = service.invalidate(
      {
        eventId: 'sec-evt-1',
        eventType: 'KEY_ROTATION',
        subject: WALLET_A,
        actorId: 'maintainer-1',
      },
      (issuedAtSec + 10) * 1000
    );

    assert.equal(receipt.alreadyProcessed, false);
    assert.equal(receipt.scope, 'subject');

    const oldClaims = verifySessionToken(SECRET, oldSession.token, (issuedAtSec + 20) * 1000);
    assert.equal(store.checkSession(oldClaims, (issuedAtSec + 20) * 1000).valid, false);

    const freshSession = issueSessionToken(SECRET, WALLET_A, { nowMs: (issuedAtSec + 30) * 1000, ttlSeconds: 3600 });
    const freshClaims = verifySessionToken(SECRET, freshSession.token, (issuedAtSec + 35) * 1000);
    assert.equal(store.checkSession(freshClaims, (issuedAtSec + 35) * 1000).valid, true);
  });

  it('failure path: rejects invalid eventType, missing subject, and conflicting eventId', () => {
    const store = new SessionRevocationStore();
    const service = new SecurityEventInvalidationService(store, { onAudit: () => {} });

    assert.throws(
      () => service.invalidate({ eventId: 'e1', eventType: 'UNKNOWN' as any, subject: WALLET_A }),
      SecurityEventValidationError
    );
    assert.throws(
      () => service.invalidate({ eventId: 'e2', eventType: 'KEY_ROTATION', subject: '' }),
      SecurityEventValidationError
    );

    service.invalidate({ eventId: 'e3', eventType: 'ACCOUNT_COMPROMISE', subject: WALLET_A });
    assert.throws(
      () => service.invalidate({ eventId: 'e3', eventType: 'ACCOUNT_COMPROMISE', subject: WALLET_B }),
      SecurityEventConflictError
    );
  });

  it('retry path: identical eventId + payload returns idempotent receipt without double-processing', () => {
    const store = new SessionRevocationStore();
    let auditCount = 0;
    const service = new SecurityEventInvalidationService(store, {
      onAudit: () => {
        auditCount += 1;
      },
    });

    const first = service.invalidate({ eventId: 'evt-retry', eventType: 'SUSPICIOUS_ACTIVITY', subject: WALLET_A }, 5000);
    const second = service.invalidate({ eventId: 'evt-retry', eventType: 'SUSPICIOUS_ACTIVITY', subject: WALLET_A }, 6000);

    assert.equal(first.alreadyProcessed, false);
    assert.equal(second.alreadyProcessed, true);
    assert.equal(second.revokedBeforeMs, first.revokedBeforeMs);
    assert.equal(auditCount, 1);
  });

  it('authorization path: enforces authentication and maintainer-only cross-subject invalidation over HTTP', async () => {
    const store = new SessionRevocationStore();
    const userSession = issueSessionToken(SECRET, WALLET_A, { ttlSeconds: 3600 });

    await withAuthServer(store, async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/api/auth/security-events/invalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventId: 'http-1', eventType: 'KEY_ROTATION', subject: WALLET_A }),
      });
      assert.equal(unauth.status, 401);

      const forbiddenCrossSubject = await fetch(`${baseUrl}/api/auth/security-events/invalidate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${userSession.token}`,
        },
        body: JSON.stringify({ eventId: 'http-2', eventType: 'ACCOUNT_COMPROMISE', subject: WALLET_B }),
      });
      assert.equal(forbiddenCrossSubject.status, 403);

      const maintainerOk = await fetch(`${baseUrl}/api/auth/security-events/invalidate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${MAINTAINER_TOKEN}`,
        },
        body: JSON.stringify({ eventId: 'http-3', eventType: 'ADMIN_FORCE_LOGOUT', subject: WALLET_A }),
      });
      assert.equal(maintainerOk.status, 200);
      const body = (await maintainerOk.json()) as any;
      assert.equal(body.data.subject, WALLET_A);
      assert.equal(body.data.alreadyProcessed, false);
    });
  });
});
