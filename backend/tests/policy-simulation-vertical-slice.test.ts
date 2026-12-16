import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createOpsRouter } from '../src/routes/ops.routes.ts';
import type { InvoiceStorage, StoredInvoice } from '../src/storage/invoice-storage.ts';

const ADMIN_TOKEN = 'test-ops-admin-token-1234';
const SELLER_A = 'G' + 'A'.repeat(55);
const SELLER_B = 'G' + 'B'.repeat(55);

function makeInvoice(id: string, over: Partial<StoredInvoice> = {}): StoredInvoice {
  return {
    id,
    sellerPublicKey: SELLER_A,
    amount: 100,
    assetCode: 'XLM',
    memo: `INV-${id}`,
    status: 'PENDING',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2026-01-10T00:00:00.000Z'),
    ...over,
  };
}

function makeStorage(invoices: StoredInvoice[] | null): InvoiceStorage {
  const base: Partial<InvoiceStorage> = {};
  if (invoices !== null) {
    base.getAllInvoices = async () => invoices;
  }
  return base as InvoiceStorage;
}

async function withServer(
  storage: InvoiceStorage,
  adminToken: string | undefined,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.use(express.json());
  app.use('/api', createOpsRouter({ storage, adminToken }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

describe('Policy simulation vertical slice (#480)', () => {
  it('normal path: previews affected records, sellers, and rollback constraints deterministically', async () => {
    const invoices = [
      makeInvoice('inv-b', { amount: 750, sellerPublicKey: SELLER_B }),
      makeInvoice('inv-a', { amount: 600, sellerPublicKey: SELLER_A }),
      makeInvoice('inv-ok', { amount: 50, sellerPublicKey: SELLER_A }),
    ];
    await withServer(makeStorage(invoices), ADMIN_TOKEN, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({
          proposedPolicy: { maxAmount: 500 },
          idempotencyKey: 'sim-001',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as any;
      assert.equal(body.success, true);
      assert.equal(body.data.readOnlyVerified, true);
      assert.equal(body.data.idempotencyKey, 'sim-001');
      assert.equal(body.data.totalAffectedRecords, 2);
      assert.deepEqual(
        body.data.affectedRecords.map((r: any) => r.invoiceId),
        ['inv-a', 'inv-b']
      );
      assert.ok(body.data.rollbackConstraints.some((c: any) => c.id === 'MAX_AMOUNT_LOWERED'));
    });
  });

  it('failure path: rejects invalid policy proposals with 400 and missing enumeration with 503', async () => {
    await withServer(makeStorage([]), ADMIN_TOKEN, async (baseUrl) => {
      const badRange = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ proposedPolicy: { minAmount: 500, maxAmount: 100 } }),
      });
      assert.equal(badRange.status, 400);
      const badBody = (await badRange.json()) as any;
      assert.equal(badBody.code, 'INVALID_POLICY_PROPOSAL');
    });

    await withServer(makeStorage(null), ADMIN_TOKEN, async (baseUrl) => {
      const unavailable = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ proposedPolicy: { maxAmount: 500 } }),
      });
      assert.equal(unavailable.status, 503);
      const body = (await unavailable.json()) as any;
      assert.equal(body.code, 'SIMULATION_UNAVAILABLE');
    });
  });

  it('retry path: repeated simulation calls are read-only and yield identical results', async () => {
    const invoices = [
      makeInvoice('inv-1', { amount: 250 }),
      makeInvoice('inv-2', { amount: 900 }),
    ];
    await withServer(makeStorage(invoices), ADMIN_TOKEN, async (baseUrl) => {
      const call = async () => {
        const res = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ADMIN_TOKEN}`,
            'idempotency-key': 'retry-sim-1',
          },
          body: JSON.stringify({ proposedPolicy: { maxAmount: 300 } }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as any;
      };
      const first = await call();
      const second = await call();
      assert.deepEqual(first.data.affectedRecords, second.data.affectedRecords);
      assert.equal(first.data.riskLevel, second.data.riskLevel);
      assert.equal(second.data.idempotencyKey, 'retry-sim-1');
    });
  });

  it('authorization path: requires valid admin bearer token', async () => {
    await withServer(makeStorage([]), ADMIN_TOKEN, async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proposedPolicy: { maxAmount: 500 } }),
      });
      assert.equal(unauth.status, 401);
    });

    await withServer(makeStorage([]), '', async (baseUrl) => {
      const disabled = await fetch(`${baseUrl}/api/ops/policy/simulate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ proposedPolicy: { maxAmount: 500 } }),
      });
      assert.equal(disabled.status, 403);
    });
  });
});
