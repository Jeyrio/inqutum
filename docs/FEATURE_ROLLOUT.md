# Feature rollout guardrails and emergency disablement (#309)

Staged, percentage-based rollouts for the flags in
[FEATURE_FLAGS.md](FEATURE_FLAGS.md), with guardrails against unsafe ramps and
a kill switch that always works. Code: `backend/src/config/feature-rollout.ts`,
`backend/src/config/feature-flags.ts`. Tests: `backend/tests/feature-rollout.test.ts`,
`backend/tests/governance-routes.test.ts`.

## How a flag is evaluated

```
kill switch engaged      -> safe default (always off today)
else runtime override    -> override value            (ADMIN_CONFIG_AUDIT.md)
else rollout configured  -> stable bucket < percentage
else                     -> environment / safe default (unchanged behaviour)
```

- A flag that has never had a rollout behaves exactly as before. Existing
  callers of `isFeatureEnabled(flag)` need no change.
- `isFeatureEnabledFor(flag, subjectKey)` buckets a subject (a wallet or an
  invoice id) with `sha256(flag:subject) mod 10000`. The same subject keeps its
  bucket, so ramping up only adds subjects and never turns one back off.
- Subject-less `isFeatureEnabled(flag)` treats a partial rollout as **off**:
  only 100% enables it there.
- Once a rollout is configured it takes over from the environment. To hand
  control back, end it with `percentage: null`, which is only allowed when the
  rollout already equals the environment value (0% or 100%).

## Guardrails

| Guardrail | Default | Error |
| --- | --- | --- |
| Max increase per step | 25 points | `422 ROLLOUT_STEP_TOO_LARGE` |
| Soak time before the next increase | 15 min | `409 ROLLOUT_SOAK_INCOMPLETE` |
| Error-rate trip | > 5% over the last 500 outcomes, at least 50 samples | Kill switch engages automatically. Increases get `409 ROLLOUT_GUARDRAIL_BREACHED`. |
| Optimistic concurrency | `expectedVersion` must match | `409 ROLLOUT_VERSION_CONFLICT` |
| Kill switch engaged | Ramps refused | `409 ROLLOUT_KILLED` |

Decreases (rollbacks) are never limited by step size or soak time. Every
change resets the health window, so each stage is judged on its own traffic.

Code that runs behind a flag reports its outcomes:

```ts
featureRollout.recordOutcome('paymentAmountTolerance', { ok: verification.ok });
```

> Since #609 the staged percentage reaches the payment call site:
> `amountsMatch(actual, expected, sellerPublicKey)` asks the rollout guard,
> which evaluates exactly like `isFeatureEnabledFor` whenever no guarded
> rollout is active. `recordOutcome` is still not fed by that call site,
> because "the amount was within tolerance" is not an error signal. Feed it
> from synthetic journeys or dashboards.

## Who may do what

| Action | Roles | HTTP |
| --- | --- | --- |
| Read state | any admin | `GET /api/ops/rollouts/staged` (#609, see below) |
| Ramp, or end a rollout | `maintainer` (capability `config.feature_flag.rollout`) | `PUT /api/ops/rollouts/:flag` |
| Emergency disable | `maintainer`, `operator`, `system` (guardrail) | `POST /api/ops/rollouts/:flag/emergency-disable` (admin token only) |
| Clear the kill switch | `maintainer` (capability) | `DELETE /api/ops/rollouts/:flag/kill-switch` |

Emergency disable deliberately needs no capability and no version. A
conflicting change or a slow approval must never delay stopping a feature.

## Runbook

**Ramp**

```bash
TOKEN=$(curl -s -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"action":"config.feature_flag.rollout","target":"paymentAmountTolerance","subject":"alice"}' \
  $API/api/ops/capabilities | jq -r .data.token)
curl -s -X PUT -H "Authorization: Bearer $T" -H "X-Capability-Token: $TOKEN" -H 'content-type: application/json' \
  -d '{"percentage":10,"expectedVersion":0,"reason":"Stage 1: testnet sellers","requestId":"ramp-1"}' \
  $API/api/ops/rollouts/paymentAmountTolerance
```

**Stop now** (anyone on call with the admin token)

```bash
curl -s -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"actorId":"oncall-bob","reason":"Incident 51: wrong settlements"}' \
  $API/api/ops/rollouts/paymentAmountTolerance/emergency-disable
```

Pressing it again is harmless (`changed: false`). Then make the stop durable by
setting the environment variable off, as in [FEATURE_FLAGS.md](FEATURE_FLAGS.md).
A restart clears the in-memory kill switch, and the environment applies again.

**Re-enable after the incident**: `DELETE /api/ops/rollouts/:flag/kill-switch`
with the current `expectedVersion` and a reason. The rollout restarts at **0%**
and must be ramped again through the guardrails.

## Failure, retry and edge cases

| Case | Behaviour |
| --- | --- |
| Audit store down during a ramp or clear | Refused with `503 ROLLOUT_AUDIT_UNAVAILABLE`. Nothing is applied. Retry later. |
| Audit store down during an emergency disable | **The disable still applies.** Evidence is queued (`pendingEvidence` in `GET /api/ops/rollouts`). Retry with `POST /api/ops/rollouts/evidence/flush`. Clearing the kill switch is refused while evidence is pending. |
| Same request sent twice (network retry) | With the same `requestId`, the second call returns the first result with `replayed: true` and applies nothing. A stale `expectedVersion` on the retry is not a conflict. |
| `requestId` reused for a different change | `409 ROLLOUT_REQUEST_REUSED`. |
| Failed request retried with the same `requestId` | Failures are not remembered, so it is re-evaluated. |
| Many concurrent identical requests | Exactly one applies. All changes are synchronous within the process. |
| Process restart | Rollout state, kill switches and pending evidence are in memory and lost, like runtime overrides. The environment applies again. Make emergency stops durable in the environment. |
| Multiple instances | State is per process. Run the emergency disable against every instance, or rely on the environment change plus restart. A shared store is a follow-up. |

Every ramp, clear and disable writes a `CONFIG_CHANGED` audit event
(`scope.entityId: rollouts.<flag>`, `metadata.change`). That event is also
mirrored into the tamper-evident ledger ([EVENT_LEDGER.md](EVENT_LEDGER.md)).

## One evaluation order, one owner per flag (#609)

Two controllers manage the same flags: this staged controller and the guarded
cohort rollout in [FEATURE_FLAG_ROLLOUT_GUARD.md](FEATURE_FLAG_ROLLOUT_GUARD.md).
Before #609 they did not know about each other, and the only wired call site
(payment verification) asked the guard alone. So an **emergency disable did not
stop payment-amount tolerance** when the environment variable was on or a
guarded cohort was active, and a staged ramp never reached that call site.

Now:

- `evaluateFeatureFlag(flag, subject?, sources?)` in `feature-flags.ts` is the
  single evaluation order: kill switch > runtime override > staged rollout >
  environment. `isFeatureEnabled`, `isFeatureEnabledFor` and the guard all use it.
- The guard checks the kill switch first, even for a cohort that is still
  marked `active`. The kill switch reaches every subject at every call site.
- A flag has one owner at a time. Starting a guarded rollout while a staged
  percentage is configured returns `409 ROLLOUT_CONFLICT`, and while the kill
  switch is engaged it returns `409 ROLLOUT_KILLED`. A staged ramp or a
  kill-switch clear while a guarded rollout is active returns
  `409 ROLLOUT_CONFLICT`. A refusal writes no evidence and changes nothing, so
  the same request (same `requestId`) can be retried once the other owner
  lets go.
- A `requestId` replays only for the actor who made it. Another actor reusing
  it gets `409 ROLLOUT_REQUEST_REUSED`, so a replay never discloses someone
  else's receipt.
- `GET /api/ops/rollouts` was registered twice. The guard list is mounted first,
  so this snapshot was unreachable in the real server. The snapshot now lives
  at `GET /api/ops/rollouts/staged`. `GET /api/ops/rollouts` still returns the
  guard list, unchanged.
- Every applied ramp, completion, kill-switch clear and emergency disable
  returns a signed `receipt` ([SIGNED_ADMIN_RECEIPTS.md](SIGNED_ADMIN_RECEIPTS.md)).
- Kill-switch reasons are redacted before they are stored, because the
  snapshot serves them ([REDACTION.md](REDACTION.md)).

| Edge case | Behaviour |
| --- | --- |
| Kill switch engaged while a guarded cohort is active | Every subject gets the safe default at once. The guard record stays `active`. Roll it back, then clear the kill switch. Clearing is refused until then. |
| Empty subject (`''`) | Treated as no subject: a partial rollout is off. Before #609 an empty string was bucketed like any other subject. |
| Staged rollout at 100% | Without a subject, the guard's baseline is `true`, so a guarded rollout cannot start (`ROLLOUT_CONFLICT`). |

## Migration and rollback

No migration. The new state starts empty, so existing flags evaluate exactly as
before until someone configures a rollout.

#609 changes one route path: clients of the staged snapshot must read
`GET /api/ops/rollouts/staged` instead of `GET /api/ops/rollouts`. In the real
server the old path never served the snapshot, so no working client breaks.
To roll #609 back, revert the commit. No state is persisted. To roll the feature back, end each
rollout (`percentage: null`) or restart the process. Removing the
`/ops/rollouts` routes and the new branches in `isFeatureEnabled` restores the
previous code path.
