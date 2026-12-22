# Rare-Failure Fixture Generators (#599)

Deterministic, self-contained fixtures for the paths that are hardest to
reproduce by hand: rare settlement failures, retries after infrastructure
faults, and authorization edge cases. They never touch a real network, database
or clock (beyond one `Date.now()` sample for webhook freshness), so the same
corpus runs on every machine.

- Generators: `backend/src/sandbox/rare-failure-fixtures.ts`
- Executable verification: `backend/src/sandbox/rare-failure-fixture-coverage.ts`
- CLI: `backend/scripts/validate-rare-failure-fixtures.ts`
- Tests: `backend/tests/rare-failure-fixtures.test.ts`,
  `backend/tests/rare-failure-fixtures-coverage.test.ts`

## Coverage

| Category | Generators | What it pins |
| --- | --- | --- |
| **Normal** | native payment, issued-asset payment, queued job, fresh webhook | Happy paths stay accepted and claimable |
| **Failure** | sub-stroop underpayment, malicious issuer clone, cross-network replay, multi-operation transaction, expired-invoice settlement race, mixed-outcome batch | Rare-but-real settlement failures are rejected with the expected code |
| **Retry** | dead-letter escalation, stale worker lease, Horizon 429 | Exhaustion, reclamation and backoff are observable |
| **Authorization** | missing second approver, expired intent TTL, stale webhook timestamp, forged HMAC, corrupted audit chain | Dual control, replay windows and tamper detection hold |

`RareFailureFixtures` groups every generator by category; the coverage report
asserts `normal=4 failure=6 retry=3 authorization=5`.

## Edge cases and expected outcomes

| Fixture | Trigger | Expected result |
| --- | --- | --- |
| `subStroopUnderpaid(2)` | Payment is 2 stroops (2 × 10⁻⁷) short | `AMOUNT_MISMATCH`; within the 1-stroop tolerance window it would still settle |
| `maliciousIssuerClone()` | `asset_code` matches `USDC` but the issuer is a look-alike account | `ASSET_MISMATCH`; code alone is never trusted |
| `networkMismatch()` | TESTNET transaction presented for a PUBLIC invoice | `NETWORK_MISMATCH`; blocks cross-network replay |
| `multiOperation(true/false)` | Target payment buried among `account_merge` / unrelated payments | Found when present; `DESTINATION_MISMATCH` when absent |
| `expiredInvoiceRace()` | Valid payment arrives after the invoice expires | `INVOICE_EXPIRED`; no late settlement |
| `partialBatchFailure()` | One success, one retryable 429, one permanent invalid-issuer failure | Retryable and permanent outcomes stay distinct |
| `deadLetterEscalation()` | Worker exhausts `maxAttempts` | Job is `dead`, one error per attempt |
| `staleLockRecovery()` | Worker crashes with an expired lease (`lockedUntil < now`) | Job is reclaimable by the next claim cycle |
| `horizonRateLimit()` | Horizon returns `429` with `Retry-After` | Backoff delays grow: 1 s → 2 s → 4 s → 8 s |
| `missingSecondApprover()` | Maintainer tries to execute a `pending` intent | `APPROVAL_REQUIRED`; requester cannot self-approve (`SELF_APPROVAL`) |
| `expiredTtl()` | Intent executed after its 15-minute TTL | `INTENT_EXPIRED` |
| `webhookStaleTimestamp()` | Webhook older than the 300 s replay window | Rejected as stale |
| `webhookForgedHmac()` | Signature is `sha256=000…` | Signature verification fails |
| `corruptedAuditChain()` | One event's payload is changed without recomputing its hash | Hash recomputation exposes the tampered node |

## Recovery and rollback behavior

- **Retry / dead-letter.** A dead job keeps its full error history and a reset-
  friendly `retryPolicy`; `MemoryJobStore.requeueDead` returns it to `queued`
  with `attempts = 0`. Requeue is the recovery action, not a silent drop.
- **Stale leases.** The lease (`lockedUntil`) is the source of truth. Once it is
  in the past the job is reclaimed by `claimNext`, so a crashed worker cannot
  strand work forever.
- **Rate limits.** The fixture carries the `Retry-After` header and the policy
  caps delays at `maxDelayMs`; retries resume automatically and never busy-loop.
- **Authorization.** Failed authorizations never execute: self-approval and
  missing second approval throw before the executor runs, and expired intents
  are rejected at execution time. Rollback is simply not writing the state.
- **Audit tampering.** The hash chain is verified end-to-end; a corrupted node
  is reported with its index so the affected range can be quarantined/restored
  from the last known-good prefix.
- **Settlement failures.** A rejected payment leaves the invoice unpaid; there is
  no partial credit, so retrying with a corrected transaction is safe.

## Determinism

Every generator is pure and anchored to `DEFAULT_FIXTURE_EPOCH_MS`
(`2026-10-01T12:00:00Z`). Passing the same `nowMs` returns deeply-equal output;
the verifier asserts byte-identical JSON for repeated runs. Webhook freshness is
the only wall-clock-dependent check and uses a single sampled `Date.now()`.

## Preserving existing contracts

This work is strictly additive: it adds a coverage module, a CLI, tests and this
document. `rare-failure-fixtures.ts` and every exported interface/function are
unchanged, so existing imports and tests are unaffected. **No migration is
required.** If a future change needs to rename a generator, add a new export and
deprecate the old one for one release instead of editing the call sites.

## Commands

Run from `backend/`. All commands are offline and need no database.

```bash
npm run fixtures:rare-failure            # validate + per-check summary
npm run fixtures:rare-failure -- --json  # full JSON report for CI artifacts
npm test -- tests/rare-failure-fixtures  # behavior tests through the services
npm run typecheck                        # TypeScript
```

Exit code `0` means all checks passed; `1` means at least one behavior regressed.
CI runs `npm run typecheck` and `npm test` (which includes the coverage tests).
