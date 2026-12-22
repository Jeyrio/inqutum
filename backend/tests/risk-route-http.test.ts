/**
 * Explainable risk scoring — HTTP route contract (Issue #612).
 *
 * The scoring suite (#550) tests the pure `scoreInvoiceRisk` and the
 * `loadInvoiceRisk` route-logic function. It does not drive the actual Express
 * router, so the route's input validation, status codes, authorization scoping
 * and the shape of the explainable response are unverified end to end. This
 * suite mounts `createRiskRouter` and exercises the normal, failure and
 * authorization paths over real HTTP.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createRiskRouter } from '../src/routes/risk.routes';

const SELLER = 'G' + 'A'.repeat(55);
const OTHER = 'G' + 'B'.repeat(55);
const NOW = new Date('2026-01-01T00:00:00.000Z');

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    sellerPublicKey: SELLER,
    amount: 50_000, // at/above the 10,000 high-value threshold
    assetCode: 'XLM',
    assetIssuer: undefined,
    memo: 'order-1',
    status: 'PENDING',
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
    payerPublicKey: undefined,
    ...overrides,
  };
}

const store: Record<string, unknown> = {
  'inv-1': invoice(),
  'inv-other': invoice({ id: 'inv-other', sellerPublicKey: OTHER }),
};

const storage = {
  async getInvoiceById(id: string) {
    return (store[id] as any) ?? null;
  },
};

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', createRiskRouter({ storage: storage as any, now: () => NOW }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/risk/invoices`;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
});

const get = (p: string) => fetch(`${base}${p}`);

describe('Risk scoring HTTP route (Issue #612)', () => {
  it('normal path: returns an explainable assessment for the owning seller', async () => {
    const res = await get(`/inv-1?recipient=${SELLER}&rejections=2`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.success, true);

    const a = body.data;
    assert.equal(a.invoiceId, 'inv-1');
    // high_value (20) + prior_rejections capped per weight (2 * 15 = 30) = 50 -> high
    assert.equal(a.score, 50);
    assert.equal(a.level, 'high');
    const ids = a.signals.map((s: any) => s.id);
    assert.deepEqual(ids, ['high_value', 'prior_rejections']);
    // Every signal is explained with a human reason and its points — the point of #612.
    for (const s of a.signals) {
      assert.ok(typeof s.reason === 'string' && s.reason.length > 0, 'each signal must carry a reason');
      assert.ok(Number.isFinite(s.points));
    }
    assert.equal(a.evaluatedAt, NOW.toISOString());
  });

  it('failure path: a missing or invalid recipient is a 400, not a leaked default', async () => {
    const missing = await get('/inv-1');
    assert.equal(missing.status, 400);
    assert.equal((await missing.json() as any).code, 'RECIPIENT_REQUIRED');

    const invalid = await get('/inv-1?recipient=not-a-key');
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as any).code, 'RECIPIENT_REQUIRED');
  });

  it('failure path: a negative or non-integer rejections count is rejected with a 400', async () => {
    // The route emits HTTP 400 with a message naming the bad field. Its
    // INVALID_REJECTIONS code is not registered in the shared problem-details
    // catalogue, so the envelope's top-level code falls back to the generic
    // value; the status and the actionable detail are the stable contract, so
    // those are what this test pins (see implementation.md, #612 edge case).
    for (const q of ['-1', 'abc', '1.5']) {
      const res = await get(`/inv-1?recipient=${SELLER}&rejections=${q}`);
      assert.equal(res.status, 400, `rejections=${q}`);
      const body = JSON.stringify(await res.json());
      assert.match(body, /rejections/i, `rejections=${q} should name the bad field`);
      assert.match(body, /integer/i, `rejections=${q} should explain the constraint`);
    }
  });

  it('authorization path: another wallet and a missing invoice are both an indistinguishable 404', async () => {
    const other = await get(`/inv-other?recipient=${SELLER}`);
    assert.equal(other.status, 404);
    assert.equal((await other.json() as any).code, 'INVOICE_NOT_FOUND');

    const missing = await get(`/does-not-exist?recipient=${SELLER}`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as any).code, 'INVOICE_NOT_FOUND');
  });
});
