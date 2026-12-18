# Evidence Provenance, Resumable Repair, Migration Fixtures & Queue Backpressure

## 1. Cryptographic Provenance for Imported Evidence (#515)
- **Module**: `backend/src/security/imported-evidence-provenance.ts` (`ImportedEvidenceProvenanceService`)
- **Behavior**: Verifies signed envelopes via `ExternalEvidenceVerifier`, links each import into a SHA-256 hash chain (`previousProvenanceHash -> provenanceHash`), deduplicates identical `evidenceId` retries (`alreadyImported: true`), rejects conflicting digests with `409 PROVENANCE_CONFLICT`, and enforces role authorization (`importer`, `maintainer`, `admin`).
- **Recovery / Rollback**: `quarantineEvidence(actor, evidenceId, reason)` marks suspect evidence `QUARANTINED` while preserving the immutable provenance hash chain.

## 2. Resumable Repair Tooling with Checkpoints (#516)
- **Module**: `backend/src/ops/resumable-repair-tooling.ts` (`FileRepairCheckpointStore`, `ResumableRepairTooling`)
- **Behavior**: Persists repair checkpoints atomically via temp-file + `rename` with SHA-256 checksums. `startOrResume(actor, requestKey, options)` resumes interrupted jobs from their exact saved cursor/phase without re-running completed batches.
- **Edge Cases & Recovery**: Corrupted checkpoint files fail closed with `RepairCheckpointIntegrityError` (`500 CHECKPOINT_CORRUPTED`) rather than executing with partial/untrusted cursors.

## 3. Schema Migration Compatibility Fixtures (#514)
- **Module**: `backend/src/db/migration-compatibility-fixtures.ts` (`SCHEMA_MIGRATION_FIXTURES`, `MigrationCompatibilityFixtureRunner`)
- **Behavior**: Validates additive upgrades, blocks unapproved destructive changes (`allowDestructive=false`), blocks multi-version jumps (`1 -> 3`), and verifies legacy (`v0`) + current (`1.0`) record read transforms alongside explicit rollback SQL.

## 4. Bounded Queue Backpressure for Expensive Operations (#513)
- **Module**: `backend/src/jobs/expensive-operation-gate.ts` (`ExpensiveOperationGate`)
- **Behavior**: Wraps `BoundedBackpressureQueue` with cost-aware admission control, idempotent retry protection (preventing double-counted workload cost on duplicate `idempotencyKey` submissions), HTTP `Retry-After` header calculation on `429 QUEUE_BACKPRESSURE_ACTIVE`, and strict `MAINTAINER`/`ADMIN`/`SYSTEM` authorization on `bypassBackpressure`.
