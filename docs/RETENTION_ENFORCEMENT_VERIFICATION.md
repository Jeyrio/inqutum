# Retention enforcement verification (#595)

[DATA_RETENTION.md](DATA_RETENTION.md) defines the policy.
[RETENTION_DELETION_VERIFICATION.md](RETENTION_DELETION_VERIFICATION.md)
proves that one apply run deleted exactly what it planned. This note covers
two additions:

1. **Delete-time protection.** The sweep re-checks protection inside each
   DELETE, which closes the plan-to-delete window that #431 left open.
2. **Enforcement verification.** A read-only check that proves the policy is
   enforced over time.

- **Code:** `backend/src/db/retention-enforcement.ts` (new), `backend/src/db/retention-sweep.ts`
- **Job type:** `retention.verify` (`registerRetentionVerificationJob`)
- **Tests:** `backend/tests/retention-enforcement-verification.test.ts`

## 1. Delete-time protection

The plan is built in one read and the deletes run later. Before #595, a row
could become `PAID`, settlement-linked or held in between, and it was still
deleted. Each DELETE now carries the table's protection predicate
(`DELETE_GUARDS`):

```sql
DELETE FROM "invoices" WHERE id = ANY($1::uuid[])
  AND status <> 'PAID'
  AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.invoice_id = "invoices".id)
  AND COALESCE(metadata->>'legal_hold', 'false') <> 'true'
  AND COALESCE(metadata->>'under_dispute', 'false') <> 'true'
  AND COALESCE(metadata->>'under_audit', 'false') <> 'true'
```

A row that became protected is skipped. The row count then differs from the
plan, verification fails with `RetentionVerificationError` ("a planned row may
have become protected since planning; re-run to re-plan"), and the whole sweep
rolls back. The next run re-plans and deletes only what is still eligible.

## 2. Enforcement verification

`verifyRetentionEnforcement(db, options)` runs four checks and returns one
report:

| Check | Finding | Severity | Meaning |
| --- | --- | --- | --- |
| `overdue_records` | `OVERDUE_RECORDS` | warning | Rows still present more than `graceDays` (default 7) past eligibility. The sweep is not running, or a batch backlog remains. |
| `settlement_integrity` | `ORPHANED_SETTLEMENT` | critical | A transaction references an invoice that no longer exists. Settlement-linked invoices are never eligible, so protection failed somewhere. |
| `manifest_integrity` | `MANIFEST_DIGEST_MISMATCH` | critical | A supplied prior deletion manifest does not match its recorded digest. Its ids are not trusted and not checked. |
| `purged_stay_purged` | `PURGED_RECORD_PRESENT` | critical | An id from a verified manifest is present again, for example after a restore from an older backup or a COMMIT that never landed. |

`status` is `compliant` (no findings), `backlog` (warnings only) or
`violations` (at least one critical finding). Each finding carries a count, up
to `sampleLimit` sorted sample ids (default 10, max 100), and a recovery step.

```ts
const { result } = await runRetentionSweep(db, { dryRun: false });
// Keep result.deletionManifest and result.manifestDigest with the job record.
const report = await verifyRetentionEnforcement(db, {
  priorSweeps: [{ manifest: result.deletionManifest, digest: result.manifestDigest, label: jobId }],
});
```

### Guarantees

- **Read-only.** Every statement goes through `readOnlyDatabase`, which
  refuses anything but `SELECT` / `WITH` and exposes no transaction control.
- **No injection through manifests.** Manifest table names are interpolated
  into a query, so they must be in `TABLE_CLASS`. Anything else is refused
  before any read.
- **Bounded.** At most 10 000 manifest ids per run, and `graceDays` from 0 to 365.
- **Cost.** One planning read of the checked tables (the same read as a dry
  run), one join for settlement integrity, and one lookup per manifest table.

## Paths

| Path | Behaviour |
| --- | --- |
| Normal | A database where the policy is enforced reports `compliant`, using SELECTs only. |
| Failure | Orphans, resurrected rows and tampered manifests are critical findings. Invalid input throws `RetentionEnforcementInputError` before any read. A write attempt throws `RetentionReadOnlyViolation`. |
| Retry | Verification never writes, so the job rethrows a database error as **retryable** (unlike the sweep, which never retries). Invalid input and refusals are `NonRetryableJobError`. After a drift rollback, re-running the sweep re-plans and succeeds. |
| Authorization | The report lists record ids. `authorizeVerify` gates the job like `authorizeApply` gates the sweep: only a literal `true` proceeds, and a refusal or a throwing authorizer reads nothing. Without an authorizer every run is allowed, because the verifier never writes. |

## Recovery

| Finding | What to do |
| --- | --- |
| `OVERDUE_RECORDS` | Check that `retention.sweep` is scheduled. Run it as a dry run, then apply. Counts above the batch size need several runs. |
| `ORPHANED_SETTLEMENT` | Stop apply runs. Restore the missing invoices from backup using the transactions' `invoice_id`. Find the sweep that removed them through its manifest. |
| `MANIFEST_DIGEST_MISMATCH` | Fetch the original sweep result from the job record and re-run verification with it. |
| `PURGED_RECORD_PRESENT` | Look for a restore from a backup taken before the sweep, or a sweep whose COMMIT did not land. Re-run the sweep as a dry run; rows past their window are planned again. |

## Edge cases

- **Hold via metadata only.** The DELETE guard mirrors `hasLegalHold`, which
  reads the `metadata` JSONB keys. If holds move to a dedicated table, update
  both `hasLegalHold` and `DELETE_GUARDS.invoices`.
- **Jobs, payment events.** These have no row-level protection beyond their
  class window, so they have no DELETE guard. Payment events may legitimately
  outlive their invoice, so they are not part of the orphan check.
- **Grace period 0.** Every eligible row counts as overdue as soon as it
  becomes eligible. Use it right after a sweep to confirm the sweep caught up.
- **No prior sweeps.** `manifest_integrity` and `purged_stay_purged` report
  `ok: true, skipped: true`.

## Contract and migration

- No schema change and no new environment variable.
- The sweep's DELETE statement for `invoices` gains a predicate. On a database
  where no row drifts, the result is identical. Where a row drifts, the sweep
  now rolls back instead of deleting a protected row.
- `retention.verify` is registered only by callers of
  `registerRetentionVerificationJob`. Nothing enqueues it yet, like
  `retention.sweep`.
- Rollback: revert the commit.
