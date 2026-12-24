# Signed receipts for administrative changes (#592)

A receipt is a detached, HMAC-signed statement that one administrative change
was recorded in the audit trail. It names who acted, what changed and when,
and it carries digests of the before and after state, never the values or the
free-text reason.

```
iqr.v1.<base64url(canonical claims JSON)>.<base64url(HMAC-SHA256)>
```

- **Key:** `AUDIT_RECEIPT_SIGNING_KEY` (32+ characters, the same on every instance).
- **Code:** `backend/src/audit/audit-receipt.ts`, `backend/src/config/admin-config.ts`,
  `backend/src/routes/ops.routes.ts`
- **Tests:** `backend/tests/signed-admin-receipts.test.ts`

The version prefix fixes the algorithm, so there is no `alg` header to trust.
The signature is checked in constant time before the claims are parsed.

## Which changes carry a receipt

Every change applied by `AdminConfigService` returns `receipt` in its result:

| Change | Route |
| --- | --- |
| Override set or clear | `PUT /api/ops/config/feature-flags/:flag` |
| Kill switch engaged (best effort, see below) | `POST /api/ops/config/feature-flags/:flag/kill-switch` |
| Kill switch cleared | `DELETE /api/ops/config/feature-flags/:flag/kill-switch` |
| Rollout start and rollback (#256) | Through `AdminConfigService`, so their events carry the same claims and can be reissued |

A no-op (nothing to apply) has `receipt: null`.

## Paths

### Normal

Verify with `POST /api/ops/audit-receipts/verify {"receipt": "...", "auditEventId": "..."}`.
With an event id, the receipt must match that event's id, hash, actor, scope and
state digests. The lookup is O(1) over every retained event.

### Failure

| Situation | Override change, kill-switch clear | Kill switch engage |
| --- | --- | --- |
| Key set but shorter than 32 characters | Refused, `503 CONFIG_AUDIT_UNAVAILABLE`. Nothing written or applied. | **Applies.** `receipt: null`. |
| Key unset, `NODE_ENV=production` | Refused, `503` (fail closed). | **Applies.** `receipt: null`. |
| Key unset outside production | Applies, `receipt: null`. | Applies, `receipt: null`. |
| Audit store down | Refused, `503`. | Applies. Evidence is queued, `receipt: null`. |
| Receipt tampered with, or another key | `verify` returns `valid: false, reason: "signature"`. | same |

The key is resolved **before** evidence is written, so a configuration error
never leaves an orphaned audit event. An emergency stop is never blocked by a
receipt problem.

### Retry

- **Response lost.** Call `POST /api/ops/audit-receipts/reissue` with
  `{"auditEventId": "..."}`. Signing is deterministic, so the reissued receipt
  is **byte-identical** to the original. Find the id with
  `GET /api/audit/events?entityId=featureFlags.<flag>`.
- **Stop during an audit outage.** Flush the queued evidence
  (`POST /api/ops/config/evidence/flush`), then reissue for the flushed event.

### Authorization

Reissue needs the admin token **and** a capability for action
`audit.receipt.reissue` whose target is the audit event id. Its subject must be
the actor the change is attributed to.

| Request | Response |
| --- | --- |
| No capability | `401 CAPABILITY_REQUIRED` |
| Capability for another event or action | `403 CAPABILITY_SCOPE_MISMATCH` |
| Capability subject is not the actor | `403 RECEIPT_FORBIDDEN`. The capability is released, not burned. |
| Event attributed to `system` | `403 RECEIPT_FORBIDDEN`. Verify these by event id instead. |
| Unknown, evicted or non-administrative event | `404 RECEIPT_EVENT_NOT_FOUND`. The same answer for both, so ids cannot be probed. |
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

- **Eviction.** The audit store keeps 5 000 events. An evicted event cannot be
  used for verify-by-id or reissue. The receipt itself still verifies without
  an event id. Export events you must keep (`/api/audit/export`).
- **Key rotation.** Old receipts fail verification under a new key. Reissuing
  re-signs under the current key while the event is retained.
- **Multiple instances.** The audit store is per process, so reissue and
  verify-by-id only work on the instance that recorded the change.
- **Symmetric key.** Anyone who can verify can also sign. Third-party
  verification would need asymmetric keys and is out of scope.

## Contract and migration

- New module, new routes (`POST /api/ops/audit-receipts/verify`,
  `POST /api/ops/audit-receipts/reissue`) and a new capability action
  (`audit.receipt.reissue`).
- `ConfigChangeResult` gains `receipt` and `evidenceRecorded`. Existing fields
  are unchanged.
- **Behaviour change in production:** set `AUDIT_RECEIPT_SIGNING_KEY` before
  deploying, or override changes and kill-switch clears return 503.
- Rollback: revert the commit. No state is persisted.
