# Signed receipts for administrative changes (#592)

A receipt is a detached, HMAC-signed statement that one administrative change
was recorded in the audit trail. It names who acted, what changed and when,
and it carries digests of the before and after state. The format and signing
are unchanged from #428 (`backend/src/audit/audit-receipt.ts`):

```
iqr.v1.<base64url(canonical claims JSON)>.<base64url(HMAC-SHA256)>
```

The key is `AUDIT_RECEIPT_SIGNING_KEY` (32+ characters). A receipt never
carries the reason or the configured values, only digests of them.

- **Code:** `backend/src/audit/audit-receipt.ts`, `backend/src/config/feature-rollout.ts`,
  `backend/src/config/admin-config.ts`, `backend/src/routes/ops.routes.ts`
- **Tests:** `backend/tests/signed-admin-receipts.test.ts` (new),
  `backend/tests/audit-receipt.test.ts`, `backend/tests/admin-config-audit.test.ts`

## What #592 adds

| Change | Before | Now |
| --- | --- | --- |
| Feature-flag override (`PUT /api/ops/config/feature-flags/:flag`) | receipt | receipt (unchanged) |
| Staged rollout ramp or completion (`PUT /api/ops/rollouts/:flag`) | none | `receipt` in the result |
| Kill-switch clear (`DELETE /api/ops/rollouts/:flag/kill-switch`) | none | `receipt` |
| Emergency disable (`POST /api/ops/rollouts/:flag/emergency-disable`) | none | `receipt`, best effort (see below) |
| Lost receipt | not recoverable | `POST /api/ops/audit-receipts/reissue` |
| Verify against an event (`POST /api/ops/audit-receipts/verify` with `auditEventId`) | **500**: the handler called a method the audit store does not have | O(1) lookup over every retained event |

## Paths

### Normal

The change is applied and the response carries `receipt`. Verify it with
`POST /api/ops/audit-receipts/verify {"receipt": "...", "auditEventId": "..."}`.
With an event id, the receipt must match that event's id, hash, actor, scope
and state digests. A no-op change (nothing to apply) has `receipt: null`.

### Failure

| Situation | Ramp, completion, clear | Emergency disable |
| --- | --- | --- |
| Key set but shorter than 32 characters | Refused, `503 ROLLOUT_AUDIT_UNAVAILABLE`. Nothing written or applied. | **Applies.** `receipt: null`. |
| Key unset, `NODE_ENV=production` | Refused, `503` (fail closed). | **Applies.** `receipt: null`. |
| Key unset outside production | Applies, `receipt: null`. | Applies, `receipt: null`. |
| Audit store down | Refused, `503`. | Applies. Evidence is queued, `receipt: null`. |
| Receipt tampered with, or signed with another key | `verify` returns `valid: false, reason: "signature"`. | same |

The key is resolved **before** evidence is written, so a configuration error
never leaves an orphaned audit event. An emergency stop is never blocked by a
receipt problem: safety wins, and the receipt can be reissued later.

### Retry

- **Same request again.** A ramp or clear sent again with the same `requestId`
  returns the original result, including the original receipt
  (`replayed: true`). Nothing is applied twice.
- **Response lost, no request id.** Call `POST /api/ops/audit-receipts/reissue`
  with `{"auditEventId": "..."}` (see below). Signing is deterministic, so the
  reissued receipt is **byte-identical** to the original.
- **Emergency disable during an audit outage.** Flush the queued evidence
  (`POST /api/ops/rollouts/evidence/flush`), find the event
  (`GET /api/audit/events?entityId=rollouts.<flag>`), then reissue.

### Authorization

- A receipt is disclosed only to the actor the change is attributed to (the
  capability subject for maintainers). Replays are bound to that actor too, so
  another actor reusing a `requestId` gets `409 ROLLOUT_REQUEST_REUSED`, not a
  receipt.
- Reissue needs the admin token **and** a capability for action
  `audit.receipt.reissue` whose target is the audit event id. Its subject must
  equal the event's actor:

| Request | Response |
| --- | --- |
| No capability | `401 CAPABILITY_REQUIRED` |
| Capability for another event | `403 CAPABILITY_SCOPE_MISMATCH` |
| Capability subject is not the actor | `403 RECEIPT_FORBIDDEN`. The capability is released, not burned. |
| Event attributed to `system` (automatic guardrail) | `403 RECEIPT_FORBIDDEN`. Verify these by event id instead. |
| Unknown, evicted or non-administrative event | `404 RECEIPT_EVENT_NOT_FOUND`. The same answer for both, so the endpoint cannot probe ids. |
| Key missing or invalid | `503 RECEIPT_KEY_MISSING` / `RECEIPT_KEY_INVALID` |
| Capability already used | `409 CAPABILITY_ALREADY_USED` |

```bash
TOKEN=$(curl -s -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d "{\"action\":\"audit.receipt.reissue\",\"target\":\"$EVENT_ID\",\"subject\":\"maintainer-alice\"}" \
  $API/api/ops/capabilities | jq -r .data.token)
curl -s -X POST -H "Authorization: Bearer $T" -H "X-Capability-Token: $TOKEN" -H 'content-type: application/json' \
  -d "{\"auditEventId\":\"$EVENT_ID\"}" $API/api/ops/audit-receipts/reissue
```

## Edge cases

- **Eviction.** The audit store keeps 5 000 events. Once an event is evicted,
  verifying with its id returns 404 and it cannot be reissued. Export events
  you need to keep (`/api/audit/export`). The receipt itself still verifies
  without an event id.
- **Key rotation.** Receipts signed under the old key fail verification under
  the new one. Reissuing re-signs under the current key, as long as the event
  is still retained.
- **Multiple instances.** Every instance needs the same key to verify the
  others' receipts. The audit store is per process, so reissue and verify by
  event id only work on the instance that recorded the change.
- **Symmetric key.** Anyone who can verify can also sign. Third-party
  verification needs an asymmetric scheme. That is out of scope here.

## Contract and migration

- Additive. `RolloutChangeResult` gains `receipt: string | null`. Existing
  fields are unchanged.
- New capability action: `audit.receipt.reissue`.
- New route: `POST /api/ops/audit-receipts/reissue`.
- **Behaviour change in production:** without a valid
  `AUDIT_RECEIPT_SIGNING_KEY`, staged ramps and kill-switch clears are now
  refused, as feature-flag overrides already were. Emergency disables are not
  affected. Set the key before deploying.
- Rollback: revert the commit. No state is persisted.
