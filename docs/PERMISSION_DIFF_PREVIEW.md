# Permission-Diff Preview Tooling (#602)

## Overview

The report engine described in [PERMISSION_DIFF.md](PERMISSION_DIFF.md) computes
role, user-assignment and policy diffs, but until now it had no operator-facing
way to preview a change before applying it. This tool turns the engine into a
focused, read-only preview pipeline:

- `backend/src/services/permission-diff-preview.service.ts` — validation,
  authorization, idempotent execution, formatting and CLI option parsing.
- `backend/scripts/preview-permission-diff.ts` — the executable wrapper
  (`npm run preview:permission-diff`).
- `backend/tests/permission-diff-preview.test.ts` — normal, failure,
  retry/idempotency, authorization and executable-CLI coverage.

The preview is **strictly read-only**. It never writes a role, a user or a
policy. Applying a change remains a separate, deliberate operation; the report's
`reversalRecipe` is the rollback plan for that later step.

> The existing `PermissionDiffService` method signatures and the
> `PermissionDiffReport` shape are unchanged. The preview result *wraps* a report
> and adds tooling metadata only (see [Contract preservation](#contract-preservation--migration-plan)).

## Usage

```bash
# From backend/
npm run preview:permission-diff -- request.json \
  --actor-id ops-1 --actor-role ADMIN

# Read the request from stdin
cat request.json | npm run preview:permission-diff -- - \
  --actor-id ops-1 --actor-role ADMIN

# Inline payload, machine-readable output
npm run preview:permission-diff -- --request-json '{
  "kind": "role",
  "role": "COLLABORATOR",
  "permissions": ["invoice:read", "invoice:create", "invoice:update", "export:create", "audit:read"]
}' --actor-id ops-1 --actor-role ADMIN --json
```

### Request kinds

```jsonc
// 1. Propose a role's full permission set
{ "kind": "role", "role": "COLLABORATOR", "permissions": ["invoice:read", "audit:read"] }

// 2. Preview a user role reassignment
{ "kind": "user", "targetUserId": "user-alice", "currentRole": "VIEWER", "proposedRole": "COLLABORATOR" }

// 3. Preview a partial policy change (merged over the current policy)
{ "kind": "policy", "proposedPolicy": { "invoice": { "maxAmount": 500, "allowedAssets": ["XLM"] } } }
```

An `actor` object (`{ "id": "...", "role": "ADMIN" }`) may be embedded in the
request or supplied with `--actor-id` / `--actor-role`. The role is required:
there is no implicit privileged default.

### Options

| Flag | Meaning |
|---|---|
| `--actor-id <id>` | Operator identity recorded on the report. |
| `--actor-role <role>` | `OWNER`, `ADMIN`, `COLLABORATOR` or `VIEWER`. |
| `--idempotency-key <key>` | Replay the original preview on retry. |
| `--request-json <json>` | Inline request instead of a file/stdin. |
| `--json` | Print the full `PermissionDiffPreviewResult` as JSON. |
| `--no-fail-on-risk` | Exit `0` even when risk is `HIGH`/`CRITICAL`. |
| `-h`, `--help` | Usage text. |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Preview generated; overall risk `LOW`/`MEDIUM` (or risk gate disabled). |
| `1` | Preview generated; risk `HIGH`/`CRITICAL` — maintainer quorum required. |
| `2` | Invalid arguments, invalid JSON, invalid request, or idempotency-key conflict. |
| `3` | Authorization denied (actor not `ADMIN`/`OWNER`, or forbidden assignment). |
| `4` | Preview could not be generated or recorded; safe to retry. |

## Path coverage

### Normal path
The request is validated, the actor is authorized, the diff is generated from
the existing engine, and the result is printed. `previewId` is a SHA-256 over
the normalized request plus actor, so the same request yields the same identity.
`readOnly` is always `true`.

### Failure path
Malformed input fails before any generation with `INVALID_PREVIEW_REQUEST`
(HTTP 400). Unknown fields, unknown permissions, empty proposals and
cross-field violations (e.g. `minAmount > maxAmount`) are rejected rather than
silently producing a "no changes" report. Unexpected engine failures are wrapped
as `PREVIEW_GENERATION_FAILED` (HTTP 503, retryable).

### Retry path
When `--idempotency-key` is supplied, the generated report is recorded in a
`PermissionDiffPreviewStore` (in-memory by default). A retry with the same key
and the same normalized input returns the original report with
`replayed: true` — no duplicate preview is minted. If recording fails after
generation (`PREVIEW_STORAGE_UNAVAILABLE`, HTTP 503), the failure is marked
retryable; the retry regenerates the same deterministic `previewId` and stores
it. Reusing a key for *different* input is rejected with
`IDEMPOTENCY_KEY_REUSED` (HTTP 409) so a stale preview is never returned.

### Authorization path
Only `ADMIN` and `OWNER` may generate previews; anyone else gets
`UnauthorizedPermissionDiffError` (HTTP 403). Authorization is checked **before**
the idempotency store is consulted, so a cached preview is never disclosed to an
unprivileged caller. User-assignment previews additionally enforce the role
hierarchy: a non-`OWNER` cannot grant a role equal to or higher than its own
(`RoleEscalationForbiddenError`, HTTP 403).

## Edge cases and recovery / rollback behavior

| Scenario | Behavior | Recovery / rollback |
|---|---|---|
| Actor is `COLLABORATOR`/`VIEWER` | Rejected with 403 before generation; CLI exits `3`. | Have an `ADMIN`/`OWNER` run the preview. |
| Admin tries to grant `ADMIN`/`OWNER` | `RoleEscalationForbiddenError` (403); CLI exits `3`. | Only `OWNER` can grant those roles. |
| Same idempotency key, different request | `IDEMPOTENCY_KEY_REUSED` (409); CLI exits `2`. | Use a new key; the old report is intentionally preserved. |
| Store write fails after generation | `PREVIEW_STORAGE_UNAVAILABLE` (503); CLI exits `4`. | Retry with the same key; `previewId` is stable. |
| Process dies mid-preview | Nothing is written; no side effects exist to roll back. | Re-run — the preview is pure and repeatable. |
| Preview was never applied | No rollback needed. | — |
| Preview was applied and caused disruption | Preview itself never mutates; the *apply* step is external. | Run `report.reversalRecipe` (exact restore payload) generated by the engine. |
| High risk (`HIGH`/`CRITICAL`) | `requiresApproval: true`; CLI exits `1` by default. | Require maintainer quorum; override the gate only with `--no-fail-on-risk` for inspection. |
| Unknown/typo'd policy field | `INVALID_PREVIEW_REQUEST` with the offending field name. | Fix the field; typos never silently no-op. |
| Duplicate permissions in a proposal | Deduplicated, order preserved. | — |

Because previewing is read-only, the only recoverable state is the idempotency
record itself, which is process-local by default and therefore needs no rollback.

## Contract preservation & migration plan

This change is additive:

1. **No signature changes.** `PermissionDiffService.generateRoleDiff`,
   `generateUserAssignmentDiff`, `generatePolicyDiff`, the error classes and the
   `PermissionDiffReport` interface are untouched.
2. **New wrapper contract.** `PermissionDiffPreviewResult` embeds the original
   `report` unchanged under `result.report`; existing consumers are unaffected.
3. **New optional npm script.** `preview:permission-diff` is added alongside
   `preview:policy-diff`. No existing script is modified.
4. **Wiring migration (future, not required for this slice).** To expose the
   preview over HTTP, add a `POST /api/ops/permissions/preview` handler that calls
   `parsePermissionDiffPreviewRequest` then `runPermissionDiffPreview`, and map
   `PermissionDiffPreviewError` to its `httpStatus`. No data migration is needed
   because nothing is persisted; a durable `PermissionDiffPreviewStore` can be
   introduced behind the existing interface when multi-instance replay is needed.

## Verification

```bash
cd backend
node --import tsx --test tests/permission-diff-preview.test.ts
npm test          # full suite
npm run typecheck # note: pre-existing allow-list.ts syntax errors fail this repo-wide
```
