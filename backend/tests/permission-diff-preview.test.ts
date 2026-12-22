/**
 * Permission-diff preview tooling (Issue #602).
 *
 * Covers normal, failure, retry/idempotency and authorization paths for the
 * preview service, and exercises the real CLI as executable verification.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  InMemoryPermissionDiffPreviewStore,
  PermissionDiffPreviewError,
  PermissionDiffPreviewRecord,
  PermissionDiffPreviewStore,
  PREVIEW_EXIT,
  applyCliActorToBody,
  parsePermissionDiffPreviewCliOptions,
  parsePermissionDiffPreviewRequest,
  runPermissionDiffPreview,
} from '../src/services/permission-diff-preview.service';
import {
  RoleEscalationForbiddenError,
  UnauthorizedPermissionDiffError,
} from '../src/domain/permission-diff';
import { DEFAULT_POLICY } from '../src/domain/policy';

const ADMIN = { id: 'ops-admin-1', role: 'ADMIN' as const };
const OWNER = { id: 'ops-owner-1', role: 'OWNER' as const };
const VIEWER = { id: 'user-viewer-1', role: 'VIEWER' as const };

const roleRequest = (permissions: string[], extra: Record<string, unknown> = {}) =>
  parsePermissionDiffPreviewRequest({
    kind: 'role',
    actor: ADMIN,
    role: 'COLLABORATOR',
    permissions,
    ...extra,
  });

describe('permission-diff preview — normal paths', () => {
  it('produces a read-only role diff with added and retained permissions', () => {
    const result = runPermissionDiffPreview(roleRequest(['invoice:read', 'invoice:create', 'invoice:update', 'export:create', 'audit:read']));

    assert.equal(result.readOnly, true);
    assert.equal(result.replayed, false);
    assert.equal(result.kind, 'role');
    assert.equal(result.report.scope, 'ROLE_MODIFICATION');
    assert.deepEqual(result.report.roleDiffs[0].addedPermissions, ['audit:read']);
    assert.equal(result.report.roleDiffs[0].revokedPermissions.length, 0);
    assert.equal(result.riskLevel, 'MEDIUM');
    assert.equal(result.requiresApproval, false);
    assert.ok(result.report.reversalRecipe.length > 0);
    assert.match(result.retryGuidance.action, /DO_NOT_RETRY/);
  });

  it('flags privilege escalation and requires approval', () => {
    const result = runPermissionDiffPreview(
      roleRequest(['invoice:read', 'invoice:create', 'invoice:update', 'export:create', 'policy:update'])
    );

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresApproval, true);
    assert.equal(result.report.privilegeEscalationDetected, true);
    assert.equal(result.report.requiresMaintainerQuorum, true);
  });

  it('computes a user-assignment diff for a promotion', () => {
    const request = parsePermissionDiffPreviewRequest({
      kind: 'user',
      actor: ADMIN,
      targetUserId: 'user-alice',
      currentRole: 'VIEWER',
      proposedRole: 'COLLABORATOR',
    });
    const result = runPermissionDiffPreview(request);

    assert.equal(result.report.scope, 'USER_ROLE_ASSIGNMENT');
    assert.ok(result.report.roleDiffs[0].addedPermissions.includes('invoice:create'));
    assert.match(result.report.reversalRecipe[1], /SET role = 'VIEWER'/);
  });

  it('merges and analyzes a partial policy proposal', () => {
    const request = parsePermissionDiffPreviewRequest({
      kind: 'policy',
      actor: ADMIN,
      proposedPolicy: { invoice: { minAmount: 1, maxAmount: 500, allowedAssets: ['xlm'] } },
    });
    const result = runPermissionDiffPreview(request);

    assert.equal(result.report.scope, 'POLICY_CHANGE');
    const params = result.report.policyDiffs ?? [];
    assert.equal(params.find((d) => d.parameter === 'minAmount')?.changeType, 'RESTRICTED');
    assert.equal(params.find((d) => d.parameter === 'maxAmount')?.changeType, 'RESTRICTED');
    assert.deepEqual(params.find((d) => d.parameter === 'allowedAssets')?.proposedValue, ['XLM']);
    assert.ok(result.report.reversalRecipe.some((line) => line.includes(`SET_POLICY_MAX_AMOUNT=${DEFAULT_POLICY.invoice.maxAmount}`)));
  });
});

describe('permission-diff preview — failure paths', () => {
  const invalid = (body: unknown, message: RegExp) =>
    assert.throws(
      () => parsePermissionDiffPreviewRequest(body),
      (err: unknown) => {
        assert.ok(err instanceof PermissionDiffPreviewError);
        assert.equal(err.code, 'INVALID_PREVIEW_REQUEST');
        assert.equal(err.httpStatus, 400);
        assert.equal(err.retryGuidance.retryable, false);
        assert.equal(err.retryGuidance.action, 'FIX_REQUEST');
        assert.match(err.message, message);
        return true;
      }
    );

  it('rejects non-object bodies and unknown/missing kind', () => {
    for (const body of [null, 'str', [], 42]) invalid(body, /must be a JSON object/);
    invalid({ actor: ADMIN }, /kind must be one of/);
    invalid({ kind: 'bogus', actor: ADMIN }, /kind must be one of/);
  });

  it('rejects missing/invalid actors and unknown roles', () => {
    invalid({ kind: 'role', role: 'COLLABORATOR', permissions: [] }, /actor must be an object/);
    invalid({ kind: 'role', actor: { role: 'ADMIN' }, role: 'COLLABORATOR', permissions: [] }, /actor\.id is required/);
    invalid({ kind: 'role', actor: { id: 'x', role: 'SUPER' }, role: 'COLLABORATOR', permissions: [] }, /actor\.role must be one of/);
    invalid({ kind: 'role', actor: ADMIN, role: 'SUPER', permissions: [] }, /role must be one of/);
  });

  it('rejects unknown permissions and unknown fields instead of guessing', () => {
    invalid({ kind: 'role', actor: ADMIN, role: 'COLLABORATOR', permissions: ['invoice:fly'] }, /unknown permission/);
    invalid({ kind: 'role', actor: ADMIN, role: 'COLLABORATOR', permissions: [], extra: true }, /unknown field "extra"/);
    invalid({ kind: 'user', actor: ADMIN, targetUserId: '', currentRole: 'VIEWER', proposedRole: 'ADMIN' }, /targetUserId is required/);
  });

  it('rejects empty, unknown, or inconsistent policy proposals', () => {
    invalid({ kind: 'policy', actor: ADMIN, proposedPolicy: { invoice: {} } }, /at least one field/);
    invalid({ kind: 'policy', actor: ADMIN, proposedPolicy: { invoice: { maxAmmount: 5 } } }, /unknown field "maxAmmount"/);
    invalid({ kind: 'policy', actor: ADMIN, proposedPolicy: { invoice: { minAmount: 100, maxAmount: 10 } } }, /minAmount must be <=/);
    invalid(
      { kind: 'policy', actor: ADMIN, proposedPolicy: { invoice: { defaultExpiryDays: 999 } } },
      /defaultExpiryDays must be within/
    );
    invalid({ kind: 'policy', actor: ADMIN, proposedPolicy: { invoice: { minAmount: -1 } } }, /finite number >= 0/);
  });
});

describe('permission-diff preview — retry and idempotency', () => {
  it('replays the same report for the same key and input', () => {
    const store = new InMemoryPermissionDiffPreviewStore();
    const request = roleRequest(['invoice:read', 'audit:read'], { idempotencyKey: 'once-1' });

    const first = runPermissionDiffPreview(request, { store });
    const second = runPermissionDiffPreview(request, { store });

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.previewId, first.previewId);
    assert.equal(second.report.reportId, first.report.reportId);
    assert.equal(store.size, 1);
  });

  it('rejects reuse of a key for different input with HTTP 409', () => {
    const store = new InMemoryPermissionDiffPreviewStore();
    runPermissionDiffPreview(roleRequest(['invoice:read'], { idempotencyKey: 'once-2' }), { store });

    assert.throws(
      () => runPermissionDiffPreview(roleRequest(['invoice:read', 'audit:read'], { idempotencyKey: 'once-2' }), { store }),
      (err: unknown) => {
        assert.ok(err instanceof PermissionDiffPreviewError);
        assert.equal(err.code, 'IDEMPOTENCY_KEY_REUSED');
        assert.equal(err.httpStatus, 409);
        assert.equal(err.retryGuidance.action, 'REUSE_DIFFERENT_KEY');
        return true;
      }
    );
  });

  it('surfaces a retryable storage failure and succeeds when retried', () => {
    class FlakyStore implements PermissionDiffPreviewStore {
      readonly inner = new Map<string, PermissionDiffPreviewRecord>();
      failPuts = 1;
      get(key: string): PermissionDiffPreviewRecord | undefined {
        return this.inner.get(key);
      }
      put(record: PermissionDiffPreviewRecord): void {
        if (this.failPuts > 0) {
          this.failPuts -= 1;
          throw new Error('simulated quota exhaustion');
        }
        this.inner.set(record.idempotencyKey, record);
      }
    }

    const store = new FlakyStore();
    const request = roleRequest(['invoice:read', 'audit:read'], { idempotencyKey: 'retry-1' });
    const baseline = runPermissionDiffPreview(request);

    assert.throws(
      () => runPermissionDiffPreview(request, { store }),
      (err: unknown) => {
        assert.ok(err instanceof PermissionDiffPreviewError);
        assert.equal(err.code, 'PREVIEW_STORAGE_UNAVAILABLE');
        assert.equal(err.httpStatus, 503);
        assert.equal(err.retryGuidance.retryable, true);
        assert.equal(err.retryGuidance.action, 'RETRY');
        return true;
      }
    );

    const retried = runPermissionDiffPreview(request, { store });
    assert.equal(retried.replayed, false);
    assert.equal(retried.previewId, baseline.previewId);
    assert.equal(store.inner.size, 1);
  });

  it('derives a stable previewId independent of the idempotency key', () => {
    const base = roleRequest(['invoice:read', 'audit:read']);
    const withKey = roleRequest(['invoice:read', 'audit:read'], { idempotencyKey: 'k-9' });

    const a = runPermissionDiffPreview(base);
    const b = runPermissionDiffPreview(withKey, { store: new InMemoryPermissionDiffPreviewStore() });

    assert.equal(a.previewId, b.previewId);
    assert.equal(a.inputDigest, b.inputDigest);
  });
});

describe('permission-diff preview — authorization', () => {
  it('denies unprivileged actors with a 403 before any generation', () => {
    const request = parsePermissionDiffPreviewRequest({
      kind: 'role',
      actor: VIEWER,
      role: 'COLLABORATOR',
      permissions: ['invoice:read'],
    });
    assert.throws(
      () => runPermissionDiffPreview(request),
      (err: unknown) => {
        assert.ok(err instanceof UnauthorizedPermissionDiffError);
        assert.equal(err.httpStatus, 403);
        return true;
      }
    );
  });

  it('does not leak a cached preview to an unauthorized actor', () => {
    const store = new InMemoryPermissionDiffPreviewStore();
    runPermissionDiffPreview(roleRequest(['invoice:read'], { idempotencyKey: 'shared' }), { store });

    const attacker = parsePermissionDiffPreviewRequest({
      kind: 'role',
      actor: VIEWER,
      role: 'COLLABORATOR',
      permissions: ['invoice:read'],
      idempotencyKey: 'shared',
    });
    assert.throws(() => runPermissionDiffPreview(attacker, { store }), UnauthorizedPermissionDiffError);
  });

  it('allows OWNER and forbids an admin from granting an equal/higher role', () => {
    const ownerRequest = parsePermissionDiffPreviewRequest({
      kind: 'user',
      actor: OWNER,
      targetUserId: 'user-bob',
      currentRole: 'VIEWER',
      proposedRole: 'ADMIN',
    });
    assert.equal(runPermissionDiffPreview(ownerRequest).report.scope, 'USER_ROLE_ASSIGNMENT');

    const adminRequest = parsePermissionDiffPreviewRequest({
      kind: 'user',
      actor: ADMIN,
      targetUserId: 'user-bob',
      currentRole: 'VIEWER',
      proposedRole: 'ADMIN',
    });
    assert.throws(() => runPermissionDiffPreview(adminRequest), RoleEscalationForbiddenError);
  });
});

describe('permission-diff preview — CLI option parsing', () => {
  it('parses flags, inline values and actor overrides', () => {
    const options = parsePermissionDiffPreviewCliOptions([
      'request.json',
      '--actor-id=ops-2',
      '--actor-role',
      'ADMIN',
      '--idempotency-key',
      'abc',
      '--json',
      '--no-fail-on-risk',
    ]);
    assert.equal(options.requestPath, 'request.json');
    assert.equal(options.actorId, 'ops-2');
    assert.equal(options.actorRole, 'ADMIN');
    assert.equal(options.idempotencyKey, 'abc');
    assert.equal(options.json, true);
    assert.equal(options.failOnRisk, false);

    const body = applyCliActorToBody({ kind: 'role', actor: { id: 'old' } }, options);
    assert.deepEqual((body as { actor: unknown }).actor, { id: 'ops-2', role: 'ADMIN' });
  });

  it('rejects unknown options, missing values, multiple paths and bad roles', () => {
    for (const argv of [
      ['--bogus'],
      ['--actor-id'],
      ['a.json', 'b.json'],
      ['--actor-role', 'SUPER'],
    ]) {
      assert.throws(
        () => parsePermissionDiffPreviewCliOptions(argv),
        (err: unknown) => err instanceof PermissionDiffPreviewError && err.code === 'INVALID_PREVIEW_REQUEST'
      );
    }
  });
});

describe('permission-diff preview — executable CLI verification', () => {
  const script = path.resolve(process.cwd(), 'scripts', 'preview-permission-diff.ts');
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      timeout: 60_000,
    });

  const lowRisk = JSON.stringify({
    kind: 'role',
    role: 'COLLABORATOR',
    permissions: ['invoice:read', 'invoice:create', 'invoice:update', 'export:create', 'audit:read'],
  });
  const highRisk = JSON.stringify({
    kind: 'role',
    role: 'COLLABORATOR',
    permissions: ['invoice:read', 'invoice:create', 'invoice:update', 'export:create', 'policy:update'],
  });

  it('renders a low-risk preview and exits 0', () => {
    const result = runCli(['--request-json', lowRisk, '--actor-id', ADMIN.id, '--actor-role', 'ADMIN']);
    assert.equal(result.status, PREVIEW_EXIT.OK, result.stderr);
    assert.match(result.stdout, /PERMISSION DIFF PREVIEW \(read-only\)/);
    assert.match(result.stdout, /audit:read/);
  });

  it('exits 1 on high risk unless --no-fail-on-risk is set', () => {
    const strict = runCli(['--request-json', highRisk, '--actor-id', ADMIN.id, '--actor-role', 'ADMIN']);
    assert.equal(strict.status, PREVIEW_EXIT.RISK);
    assert.match(strict.stderr, /approval required/);

    const relaxed = runCli([
      '--request-json',
      highRisk,
      '--actor-id',
      ADMIN.id,
      '--actor-role',
      'ADMIN',
      '--no-fail-on-risk',
    ]);
    assert.equal(relaxed.status, PREVIEW_EXIT.OK);
  });

  it('emits machine-readable JSON with --json', () => {
    const result = runCli([
      '--request-json',
      lowRisk,
      '--actor-id',
      ADMIN.id,
      '--actor-role',
      'ADMIN',
      '--json',
    ]);
    assert.equal(result.status, PREVIEW_EXIT.OK, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.readOnly, true);
    assert.equal(parsed.kind, 'role');
    assert.equal(parsed.report.scope, 'ROLE_MODIFICATION');
  });

  it('maps invalid input to 2 and authorization failures to 3', () => {
    const badJson = runCli(['--request-json', '{not json', '--actor-role', 'ADMIN']);
    assert.equal(badJson.status, PREVIEW_EXIT.INVALID);
    assert.match(badJson.stderr, /not valid JSON/);

    const forbidden = runCli(['--request-json', lowRisk, '--actor-id', VIEWER.id, '--actor-role', 'VIEWER']);
    assert.equal(forbidden.status, PREVIEW_EXIT.FORBIDDEN);
    assert.match(forbidden.stderr, /not authorized/);
  });

  it('prints help and exits 0', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, PREVIEW_EXIT.OK);
    assert.match(result.stdout, /Usage: preview-permission-diff/);
  });
});
