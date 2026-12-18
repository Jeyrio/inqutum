import { createHash } from 'node:crypto';
import { canonicalize } from './canonical-serialization';
import {
  EvidenceVerificationError,
  ExternalEvidenceVerifier,
  type SignedEvidenceEnvelope,
  type VerificationReceipt,
} from './external-evidence-verifier';

export type ProvenanceActorRole = 'importer' | 'maintainer' | 'admin' | 'viewer' | 'anonymous';

export interface ProvenanceActor {
  id: string;
  role: ProvenanceActorRole;
}

export interface ProvenanceRecord {
  provenanceId: string;
  sequence: number;
  evidenceId: string;
  sourceSystem: string;
  invoiceId: string;
  transactionHash: string;
  signerKeyId: string;
  algorithm: 'ed25519' | 'hmac-sha256';
  canonicalDigestHex: string;
  importedBy: string;
  importedAt: string;
  status: 'ACTIVE' | 'QUARANTINED';
  quarantineReason: string | null;
  previousProvenanceHash: string | null;
  provenanceHash: string;
}

export interface ImportEvidenceResult {
  record: ProvenanceRecord;
  receipt: VerificationReceipt;
  alreadyImported: boolean;
}

export class ProvenanceAuthorizationError extends Error {
  readonly code = 'PROVENANCE_UNAUTHORIZED';
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 403) {
    super(message);
    this.name = 'ProvenanceAuthorizationError';
    this.httpStatus = httpStatus;
  }
}

export class ProvenanceConflictError extends Error {
  readonly code = 'PROVENANCE_CONFLICT';
  readonly httpStatus = 409;

  constructor(message: string) {
    super(message);
    this.name = 'ProvenanceConflictError';
  }
}

export function computeProvenanceHash(entry: Omit<ProvenanceRecord, 'provenanceHash' | 'status' | 'quarantineReason'>): string {
  return createHash('sha256').update(canonicalize(entry), 'utf8').digest('hex');
}

/**
 * Maintains a tamper-evident cryptographic provenance ledger for imported
 * external evidence envelopes (#515).
 */
export class ImportedEvidenceProvenanceService {
  private readonly chain: ProvenanceRecord[] = [];
  private readonly byEvidenceId = new Map<string, { record: ProvenanceRecord; receipt: VerificationReceipt }>();

  constructor(private readonly verifier: ExternalEvidenceVerifier) {}

  private assertAuthorized(actor: ProvenanceActor, allowed: readonly ProvenanceActorRole[]): void {
    if (!actor || !actor.id?.trim() || actor.role === 'anonymous') {
      throw new ProvenanceAuthorizationError('Authentication required for evidence provenance operations', 401);
    }
    if (!allowed.includes(actor.role)) {
      throw new ProvenanceAuthorizationError(`Role "${actor.role}" is not permitted to perform this provenance action`, 403);
    }
  }

  importEvidence(
    actor: ProvenanceActor,
    envelope: SignedEvidenceEnvelope,
    now: Date = new Date()
  ): ImportEvidenceResult {
    this.assertAuthorized(actor, ['importer', 'maintainer', 'admin']);

    if (!envelope?.payload?.evidenceId?.trim()) {
      throw new EvidenceVerificationError('MALFORMED_ENVELOPE', 'evidenceId is required');
    }

    const candidateDigest = ExternalEvidenceVerifier.computeCanonicalDigest(envelope.payload).toString('hex');
    const existing = this.byEvidenceId.get(envelope.payload.evidenceId);
    if (existing) {
      if (existing.record.canonicalDigestHex !== candidateDigest) {
        throw new ProvenanceConflictError(
          `Evidence "${envelope.payload.evidenceId}" was already imported with a different cryptographic digest`
        );
      }
      return {
        record: { ...existing.record },
        receipt: { ...existing.receipt, replayed: true },
        alreadyImported: true,
      };
    }

    const receipt = this.verifier.verify(envelope, now);
    const sequence = this.chain.length + 1;
    const previousProvenanceHash = this.chain.at(-1)?.provenanceHash ?? null;
    const provenanceId = `prov-${sequence}`;
    const importedAt = now.toISOString();

    const core = {
      provenanceId,
      sequence,
      evidenceId: envelope.payload.evidenceId,
      sourceSystem: envelope.payload.sourceSystem,
      invoiceId: envelope.payload.invoiceId,
      transactionHash: envelope.payload.transactionHash,
      signerKeyId: envelope.signerKeyId,
      algorithm: envelope.algorithm,
      canonicalDigestHex: receipt.canonicalDigestHex,
      importedBy: actor.id,
      importedAt,
      previousProvenanceHash,
    };

    const record: ProvenanceRecord = {
      ...core,
      status: 'ACTIVE',
      quarantineReason: null,
      provenanceHash: computeProvenanceHash(core),
    };

    this.chain.push(record);
    this.byEvidenceId.set(record.evidenceId, { record, receipt });

    return {
      record: { ...record },
      receipt,
      alreadyImported: false,
    };
  }

  quarantineEvidence(actor: ProvenanceActor, evidenceId: string, reason: string): ProvenanceRecord {
    this.assertAuthorized(actor, ['maintainer', 'admin']);
    const cleanReason = reason?.trim();
    if (!cleanReason) {
      throw new EvidenceVerificationError('INVALID_QUARANTINE_REASON', 'Quarantine reason is required');
    }
    const entry = this.byEvidenceId.get(evidenceId);
    if (!entry) {
      throw new EvidenceVerificationError('EVIDENCE_NOT_FOUND', `Evidence "${evidenceId}" not found`, 404);
    }
    entry.record.status = 'QUARANTINED';
    entry.record.quarantineReason = cleanReason;
    return { ...entry.record };
  }

  verifyProvenanceChain(actor: ProvenanceActor): {
    valid: boolean;
    checked: number;
    brokenAtSequence?: number;
  } {
    this.assertAuthorized(actor, ['importer', 'maintainer', 'admin', 'viewer']);
    let expectedPrev: string | null = null;
    for (const item of this.chain) {
      if (item.previousProvenanceHash !== expectedPrev) {
        return { valid: false, checked: item.sequence, brokenAtSequence: item.sequence };
      }
      const { provenanceHash, status: _s, quarantineReason: _q, ...core } = item;
      if (computeProvenanceHash(core) !== provenanceHash) {
        return { valid: false, checked: item.sequence, brokenAtSequence: item.sequence };
      }
      expectedPrev = provenanceHash;
    }
    return { valid: true, checked: this.chain.length };
  }

  listProvenance(actor: ProvenanceActor): ProvenanceRecord[] {
    this.assertAuthorized(actor, ['importer', 'maintainer', 'admin', 'viewer']);
    return this.chain.map((r) => ({ ...r }));
  }
}
