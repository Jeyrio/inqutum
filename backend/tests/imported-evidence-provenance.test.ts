import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EvidenceVerificationError,
  ExternalEvidenceVerifier,
  type ExternalEvidencePayload,
  type SignedEvidenceEnvelope,
} from '../src/security/external-evidence-verifier.ts';
import {
  ImportedEvidenceProvenanceService,
  ProvenanceAuthorizationError,
  ProvenanceConflictError,
} from '../src/security/imported-evidence-provenance.ts';

const SECRET = 'partner-oracle-hmac-secret-0123456789';
const NOW = new Date('2026-06-01T12:00:00.000Z');

function makeVerifier(): ExternalEvidenceVerifier {
  return new ExternalEvidenceVerifier({
    trustStore: {
      getSignerKey(keyId) {
        if (keyId === 'oracle-1') return { key: SECRET, algorithm: 'hmac-sha256' };
        return null;
      },
    },
  });
}

function makeSignedEnvelope(evidenceId: string, amount = '100.0000000'): SignedEvidenceEnvelope {
  const payload: ExternalEvidencePayload = {
    evidenceId,
    sourceSystem: 'horizon-oracle',
    transactionHash: `tx-${evidenceId}`,
    invoiceId: `inv-${evidenceId}`,
    amount,
    assetCode: 'XLM',
    timestamp: NOW.toISOString(),
    nonce: `nonce-${evidenceId}-${amount}`,
  };
  return {
    payload,
    algorithm: 'hmac-sha256',
    signerKeyId: 'oracle-1',
    signature: ExternalEvidenceVerifier.signHmac(payload, SECRET),
  };
}

describe('Cryptographic provenance for imported evidence (#515)', () => {
  const importer = { id: 'imp-1', role: 'importer' as const };
  const maintainer = { id: 'maint-1', role: 'maintainer' as const };
  const viewer = { id: 'view-1', role: 'viewer' as const };

  it('normal path: verifies signature, chains provenance hashes, and supports quarantine rollback', () => {
    const svc = new ImportedEvidenceProvenanceService(makeVerifier());

    const r1 = svc.importEvidence(importer, makeSignedEnvelope('ev-1'), NOW);
    const r2 = svc.importEvidence(importer, makeSignedEnvelope('ev-2'), NOW);

    assert.equal(r1.alreadyImported, false);
    assert.equal(r1.record.previousProvenanceHash, null);
    assert.equal(r2.record.previousProvenanceHash, r1.record.provenanceHash);

    const check = svc.verifyProvenanceChain(viewer);
    assert.equal(check.valid, true);
    assert.equal(check.checked, 2);

    const quarantined = svc.quarantineEvidence(maintainer, 'ev-1', 'disputed upstream attestation');
    assert.equal(quarantined.status, 'QUARANTINED');
    // Quarantine preserves hash-chain integrity
    assert.equal(svc.verifyProvenanceChain(viewer).valid, true);
  });

  it('failure path: rejects invalid signatures and conflicting payload digests for the same evidenceId', () => {
    const svc = new ImportedEvidenceProvenanceService(makeVerifier());
    const bad = makeSignedEnvelope('ev-bad');
    bad.signature = '00'.repeat(32);

    assert.throws(() => svc.importEvidence(importer, bad, NOW), EvidenceVerificationError);

    svc.importEvidence(importer, makeSignedEnvelope('ev-dup', '50.0000000'), NOW);
    assert.throws(
      () => svc.importEvidence(importer, makeSignedEnvelope('ev-dup', '99.0000000'), NOW),
      ProvenanceConflictError
    );
  });

  it('retry path: re-importing identical evidence envelope returns idempotent receipt without duplicating chain', () => {
    const svc = new ImportedEvidenceProvenanceService(makeVerifier());
    const env = makeSignedEnvelope('ev-retry');

    const first = svc.importEvidence(importer, env, NOW);
    const second = svc.importEvidence(importer, env, NOW);

    assert.equal(first.alreadyImported, false);
    assert.equal(second.alreadyImported, true);
    assert.equal(second.record.provenanceHash, first.record.provenanceHash);
    assert.equal(svc.listProvenance(viewer).length, 1);
  });

  it('authorization path: blocks anonymous and viewer actors from importing or quarantining', () => {
    const svc = new ImportedEvidenceProvenanceService(makeVerifier());
    const env = makeSignedEnvelope('ev-auth');

    assert.throws(
      () => svc.importEvidence({ id: '', role: 'anonymous' }, env, NOW),
      ProvenanceAuthorizationError
    );
    assert.throws(() => svc.importEvidence(viewer, env, NOW), ProvenanceAuthorizationError);

    svc.importEvidence(importer, env, NOW);
    assert.throws(
      () => svc.quarantineEvidence(importer, 'ev-auth', 'not maintainer'),
      ProvenanceAuthorizationError
    );
  });
});
