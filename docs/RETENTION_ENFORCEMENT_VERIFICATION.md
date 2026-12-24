# Retention enforcement verification (#595)

[DATA_RETENTION.md](DATA_RETENTION.md) defines the policy and the sweep. Before
this change, an apply run deleted the planned ids and reported a count. Nothing
proved the deletes did what the plan said, nothing stopped a row that became
protected after planning from being deleted, and nothing checked afterwards
that the policy was actually being enforced.

- **Code:** `backend/src/db/retention-sweep.ts`, `backend/src/db/retention-enforcement.ts` (new)
- **Job types:** `retention.sweep` (unchanged name), `retention.verify` (new)
- **Tests:** `backend/tests/retention-enforcement-verification.test.ts`
  (`backend/tests/data-retention.test.ts` still applies)

## 1. Verified apply

| Property | Behaviour |
| --- | --- |
| Atomic | When the database exposes `begin`, `commit` and `rollback`, all deletes and their checks run in one transaction. Any failure rolls every table back. |
| Count check | Each DELETE must report exactly the planned row count. |
| Survivor check | A follow-up `SELECT ... WHERE id = ANY(...)` must find none of the planned ids. |
| Delete-time protection | Each DELETE carries the table's protection predicate (`DELETE_GUARDS`). A row that became `PAID`, settlement-linked or held after planning is skipped, the count check fails, and the sweep rolls back. The next run re-plans. |
| Manifest | The result carries `deletionManifest` (exact ids per table) and `manifestDigest` (SHA-256 of the canonical manifest), plus `deletionVerified` and `verifiedTables`. |
| Authorization | `registerRetentionJob(worker, { db, authorizeApply })`. For an apply run, only a literal `true` from the authorizer proceeds. `false`, any other value, or a thrown error refuses the run before any read. Dry runs are never gated. |

```sql
DELETE FROM "invoices" WHERE id = ANY($1::uuid[])
  AND status <> 'PAID'
  AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.invoice_id = "invoices".id)
  AND COALESCE(metadata->>'legal_hold', 'false') <> 'true'
  AND COALESCE(metadata->>'under_dispute', 'false') <> 'true'
  AND COALESCE(metadata->>'under_audit', 'false') <> 'true'
```

## 2. Enforcement verification (read-only)

`verifyRetentionEnforcement(db, options)` returns one report:

| Check | Finding | Severity | Meaning |
| --- | --- | --- | --- |
| `overdue_records` | `OVERDUE_RECORDS` | warning | Rows still present more than `graceDays` (default 7) past eligibility: the sweep is not running, or a batch backlog remains. |
| `settlement_integrity` | `ORPHANED_SETTLEMENT` | critical | A transaction references an invoice that no longer exists. Settlement-linked invoices are never eligible, so protection failed somewhere. |
| `manifest_integrity` | `MANIFEST_DIGEST_MISMATCH` | critical | A supplied prior manifest does not match its recorded digest. Its ids are not trusted and not checked. |
| `purged_stay_purged` | `PURGED_RECORD_PRESENT` | critical | An id from a verified manifest is present again (a restore from an older backup, or a COMMIT that never landed). |

`status` is `compliant`, `backlog` (warnings only) or `violations`. Each
finding carries a count, up to `sampleLimit` sorted sample ids (default 10, max
100), and a recovery step.

```ts
const { result } = await runRetentionSweep(db, { dryRun: false });
// Keep result.deletionManifest and result.manifestDigest with the job record.
const report = await verifyRetentionEnforcement(db, {
  priorSweeps: [{ manifest: result.deletionManifest, digest: result.manifestDigest, label: jobId }],
});
```

**Guarantees**

- **Read-only.** Every statement goes through `readOnlyDatabase`, which refuses
  anything but `SELECT` / `WITH` and exposes no transaction control.
- **No injection.** Manifest table names are checked against `TABLE_CLASS`
  before they are interpolated.
- **Bounded.** At most 10 000 manifest ids per run, and `graceDays` from 0 to 365.

## Paths

| Path | Behaviour |
| --- | --- |
| Normal | Verified apply commits and reports `deletionVerified: true`. Verification of an enforced database reports `compliant`, using SELECTs only. |
| Failure | Count mismatch, survivors or drift raise `RetentionVerificationError` and roll back. Orphans, resurrected rows and tampered manifests are critical findings. Invalid input throws before any read. |
| Retry | A rolled-back sweep is safe to re-run; it re-plans. The sweep job is never retried automatically. `retention.verify` rethrows a database error as **retryable**, because it never writes. Invalid input and refusals are not retried. |
| Authorization | `authorizeApply` gates destructive runs. `authorizeVerify` gates verification, because the report lists record ids. A refusal or a throwing authorizer reads nothing. |

## Recovery

| Outcome | What to do |
| --- | --- |
| `RetentionVerificationError`, rolled back | Read the error and re-run. The second run deletes only what is still eligible. |
| Error contains `rollback failed` | The transaction may still be open. Inspect the tables against the logged plan before any re-run. |
| Error contains `no transaction support` | Tables listed before the failure are already deleted. Restore from backup or accept the loss, then add transaction support to the adapter. |
| `OVERDUE_RECORDS` | Check that `retention.sweep` is scheduled. Dry run, then apply. Counts above the batch size need several runs. |
| `ORPHANED_SETTLEMENT` | Stop apply runs. Restore the missing invoices using the transactions' `invoice_id`. Find the responsible sweep through its manifest. |
| `MANIFEST_DIGEST_MISMATCH` | Fetch the original sweep result from the job record and verify again. |
| `PURGED_RECORD_PRESENT` | Look for a restore from a pre-sweep backup, or a sweep whose COMMIT did not land. A dry run will plan those rows again. |

## Edge cases

- **Batch cap.** `deletionVerified` means every attempted batch verified, not
  that every eligible row is gone. Compare `eligible` and `deleted`.
- **Empty apply.** Opens and commits an empty transaction and reports
  `deletionVerified: true`.
- **Holds via metadata.** The DELETE guard mirrors `hasLegalHold`. If holds move
  to a table, update both.
- **Payment events** may legitimately outlive their invoice, so they are not
  part of the orphan check.
- **`src/retention/`** (the dataset-based `RetentionService`) is a separate
  path and is unchanged.

## Contract and migration

- No schema change and no new environment variable.
- `RetentionSweepResult` fields are unchanged. `VerifiedSweepResult` adds
  `deletionVerified`, `verifiedTables`, `deletionManifest` and `manifestDigest`.
- Without `authorizeApply`, an apply runs as before. Wiring an authorizer is
  recommended in production, and it should decide from the job's origin.
- On a database where nothing drifts, apply deletes the same rows as before.
  Where a row drifts, the sweep now rolls back instead of deleting it.
- Rollback: revert the commit.
