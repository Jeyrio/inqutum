# Reliability & Operational Tooling Notes

This document summarizes edge cases, recovery, and rollback behavior for operational controls in `inqutum-backend`.

## 1. Policy Simulation with Affected-Record Preview (#480)
- **Endpoint**: `POST /api/ops/policy/simulate` (requires `JOBS_ADMIN_TOKEN`).
- **Read-only guarantee**: `simulatePolicyChange` never mutates storage (`readOnlyVerified: true`). Retries are safe and deterministic.
- **Validation & Fail-Closed**: `validateProposedPolicyInput` rejects non-positive numbers, inverted ranges (`minAmount > maxAmount`, `minExpiryDays > maxExpiryDays`), and empty asset codes with `400 INVALID_POLICY_PROPOSAL`. If `storage.getAllInvoices` is unavailable, the endpoint fails closed with `503 SIMULATION_UNAVAILABLE`.
- **Rollback**: Because simulation performs no writes, no state rollback is required. Use `rollbackConstraints` in the report (e.g., `PENDING_INVOICE_INVARIANCE`, `ASSET_ALLOWLIST_RESTRICTION`) to plan grandfathering cutoffs before applying a policy change.

## 2. Security-Event Session Invalidation (#481)
- **Service**: `SecurityEventInvalidationService` (`src/auth/security-event-invalidation.ts`)
- **Endpoints**: `POST /api/auth/security-events/invalidate`, `GET /api/auth/security-events`
- **Authorization**: Requires authentication (`401 UNAUTHENTICATED`). Cross-subject invalidation requires `maintainer` role (`403 FORBIDDEN`).
- **Idempotency & Conflict**: Replaying the same `eventId` with matching `(eventType, subject, jti)` returns the original receipt with `alreadyProcessed: true` without double-auditing. Reusing an `eventId` with a different payload returns `409 SECURITY_EVENT_CONFLICT`.
- **Recovery**: Subject-wide watermarks (`revokedBeforeMs`) are monotonic; newly issued sessions (`iat * 1000 >= revokedBeforeMs`) remain valid so users can immediately re-authenticate after key rotation or compromise remediation.

## 3. Dead-Letter Inspection and Safe Retry Tooling (#499)
- **Service**: `DeadLetterOperator` (`src/jobs/dead-letter-operator.ts`)
- **Endpoints**: `GET /api/jobs/dead-letter/summary`, `POST /api/jobs/:id/retry`, `POST /api/jobs/dead-letter/retry-batch`
- **Safety Guardrails**:
  - Only `dead` jobs can be requeued (`404 JOB_NOT_FOUND`, `409 JOB_NOT_DEAD`).
  - Poison-pill guard rejects jobs whose `errors.length > maxErrorHistory` (default 5) with `422 POISON_PILL_GUARD` unless `force: true` is explicitly supplied.
  - `dryRun: true` validates eligibility without mutating the job store.
  - `idempotencyKey` prevents duplicate requeues on operator retry.
  - Batch retries isolate per-job errors (`requeued`, `skipped`, `failed`) so one invalid job does not abort valid ones.

## 4. Deterministic Sorting for Status and Event Lists (#482)
- **Module**: `src/domain/deterministic-sort.ts`
- **Guarantee**: All status and event list comparators break timestamp ties using the unique record `id` (`(timestamp DESC, id DESC)` or `(timestamp ASC, id ASC)`), preventing pagination drift or reshuffling across retries.
- **Validation**: Invalid sort directions or unparseable timestamps fail fast with `400 INVALID_SORT_OPTIONS`.
