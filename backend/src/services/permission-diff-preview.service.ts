/**
 * Permission-diff preview tooling (Issue #602).
 *
 * The report engine in `domain/permission-diff.ts` and
 * `services/permission-diff.service.ts` already knows how to compute a role,
 * assignment or policy diff. This module turns that engine into an operator
 * preview tool:
 *
 *  - `parsePermissionDiffPreviewRequest` validates raw JSON before any work is
 *    done, so malformed operator input fails fast with an actionable code.
 *  - `runPermissionDiffPreview` authorizes the actor, generates a strictly
 *    read-only report, and (when an idempotency key is supplied) records the
 *    result so a retry returns the original preview instead of minting a new
 *    report.
 *  - `formatPermissionDiffPreview` renders the human-readable CLI form.
 *
 * Contract preservation
 * ────────────────────
 * Nothing here changes the existing `PermissionDiffService` signatures or the
 * `PermissionDiffReport` shape. The preview result *wraps* a report and adds
 * tooling metadata (`previewId`, `inputDigest`, `readOnly`, `retryGuidance`).
 *
 * Guarantees
 * ──────────
 *  - Read-only: no role, user or policy is ever written. Applying a change is
 *    still the caller's responsibility, using `report.reversalRecipe` to roll
 *    back if needed.
 *  - Retry-safe: the same `idempotencyKey` + same normalized input replays the
 *    original report (`replayed: true`). Reusing a key for different input is
 *    rejected with HTTP 409 so a stale preview is never silently returned.
 *  - Deterministic identity: `previewId` is a SHA-256 over the normalized
 *    request plus actor, so an interrupted generation retried without a store
 *    produces the same identity.
 *
 * Time complexity: O(P) for role/user diffs (P = permission count, effectively
 * constant), O(1) for policy diffs. Space: O(P) for the report.
 */

import crypto from 'crypto';
import {
  DEFAULT_ROLE_PERMISSIONS,
  DiffRiskLevel,
  PermissionDiffError,
  PermissionDiffReport,
  PolicyParamDiff,
  RolePermissionDiff,
  SystemPermission,
  UnauthorizedPermissionDiffError,
} from '../domain/permission-diff';
import { CollaborationRole } from '../domain/invitation';
import { BusinessPolicy, DEFAULT_POLICY } from '../domain/policy';
import { PermissionDiffService } from './permission-diff.service';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const COLLABORATION_ROLES: readonly CollaborationRole[] = ['OWNER', 'ADMIN', 'COLLABORATOR', 'VIEWER'];

/** Every permission known to the system, derived from the role defaults. */
const ALL_SYSTEM_PERMISSIONS = new Set<SystemPermission>(
  Object.values(DEFAULT_ROLE_PERMISSIONS).flat() as SystemPermission[]
);

const PREVIEW_IDEMPOTENCY_KEY_MAX = 200;

const POLICY_INVOICE_FIELDS = [
  'minAmount',
  'maxAmount',
  'minExpiryDays',
  'maxExpiryDays',
  'defaultExpiryDays',
  'allowedAssets',
] as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type PreviewErrorCode =
  | 'INVALID_PREVIEW_REQUEST'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'PREVIEW_GENERATION_FAILED'
  | 'PREVIEW_STORAGE_UNAVAILABLE';

export interface PreviewRetryGuidance {
  retryable: boolean;
  action: 'FIX_REQUEST' | 'RETRY' | 'REUSE_DIFFERENT_KEY' | 'DO_NOT_RETRY';
  reason: string;
}

function defaultRetryGuidance(code: PreviewErrorCode, message: string): PreviewRetryGuidance {
  switch (code) {
    case 'IDEMPOTENCY_KEY_REUSED':
      return { retryable: false, action: 'REUSE_DIFFERENT_KEY', reason: message };
    case 'PREVIEW_GENERATION_FAILED':
    case 'PREVIEW_STORAGE_UNAVAILABLE':
      return { retryable: true, action: 'RETRY', reason: message };
    default:
      return { retryable: false, action: 'FIX_REQUEST', reason: message };
  }
}

export class PermissionDiffPreviewError extends Error {
  readonly httpStatus: number;
  readonly retryGuidance: PreviewRetryGuidance;

  constructor(
    public readonly code: PreviewErrorCode,
    message: string,
    httpStatus?: number,
    retryGuidance?: PreviewRetryGuidance
  ) {
    super(message);
    this.name = 'PermissionDiffPreviewError';
    this.httpStatus =
      httpStatus ?? (code === 'IDEMPOTENCY_KEY_REUSED' ? 409 : code === 'INVALID_PREVIEW_REQUEST' ? 400 : 503);
    this.retryGuidance = retryGuidance ?? defaultRetryGuidance(code, message);
  }
}

// ---------------------------------------------------------------------------
// Request model
// ---------------------------------------------------------------------------

export interface PreviewActor {
  id: string;
  role: CollaborationRole;
}

export type PermissionDiffPreviewRequest =
  | {
      kind: 'role';
      actor: PreviewActor;
      role: CollaborationRole;
      permissions: SystemPermission[];
      idempotencyKey?: string;
    }
  | {
      kind: 'user';
      actor: PreviewActor;
      targetUserId: string;
      currentRole: CollaborationRole;
      proposedRole: CollaborationRole;
      idempotencyKey?: string;
    }
  | {
      kind: 'policy';
      actor: PreviewActor;
      proposedPolicy: BusinessPolicy;
      idempotencyKey?: string;
    };

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new PermissionDiffPreviewError('INVALID_PREVIEW_REQUEST', message);
}

function parseRole(value: unknown, field: string): CollaborationRole {
  if (typeof value !== 'string' || !COLLABORATION_ROLES.includes(value as CollaborationRole)) {
    invalid(`${field} must be one of: ${COLLABORATION_ROLES.join(', ')}`);
  }
  return value as CollaborationRole;
}

function parseActor(value: unknown): PreviewActor {
  if (!isPlainObject(value)) {
    invalid('actor must be an object with id and role');
  }
  if (typeof value.id !== 'string' || value.id.trim().length === 0) {
    invalid('actor.id is required');
  }
  return { id: value.id, role: parseRole(value.role, 'actor.role') };
}

function parsePermissions(value: unknown): SystemPermission[] {
  if (!Array.isArray(value)) {
    invalid('permissions must be an array of permission strings');
  }
  const seen = new Set<SystemPermission>();
  const out: SystemPermission[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !ALL_SYSTEM_PERMISSIONS.has(entry as SystemPermission)) {
      invalid(`permissions contains unknown permission '${String(entry)}'`);
    }
    const perm = entry as SystemPermission;
    if (!seen.has(perm)) {
      seen.add(perm);
      out.push(perm);
    }
  }
  return out;
}

function parseIdempotencyKey(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > PREVIEW_IDEMPOTENCY_KEY_MAX) {
    invalid(`idempotencyKey must be a string between 1 and ${PREVIEW_IDEMPOTENCY_KEY_MAX} characters`);
  }
  return value;
}

function assertKnownKeys(raw: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key)) {
      invalid(`unknown field "${key}"`);
    }
  }
}

function parseFiniteNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    invalid(`${field} must be a finite number >= 0`);
  }
  return value;
}

function parsePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    invalid(`${field} must be a positive integer`);
  }
  return value;
}

function parseAssetList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    invalid('invoice.allowedAssets must be an array of asset codes');
  }
  return value.map((asset, i) => {
    if (typeof asset !== 'string' || asset.trim().length === 0) {
      invalid(`invoice.allowedAssets[${i}] must be a non-empty string`);
    }
    return asset.trim().toUpperCase();
  });
}

/**
 * Merges a partial `{ invoice: {...} }` proposal over the current policy and
 * validates the result. Unknown fields and empty proposals are rejected rather
 * than silently producing a "no changes" report.
 */
function parsePolicyProposal(value: unknown, currentPolicy: BusinessPolicy): BusinessPolicy {
  if (!isPlainObject(value)) {
    invalid('proposedPolicy must be an object of the form { invoice: { ... } }');
  }
  assertKnownKeys(value, ['invoice']);
  if (!isPlainObject(value.invoice)) {
    invalid('proposedPolicy.invoice must be an object');
  }
  const invoice = value.invoice;
  assertKnownKeys(invoice, POLICY_INVOICE_FIELDS);
  if (Object.keys(invoice).length === 0) {
    invalid('proposedPolicy.invoice must set at least one field');
  }

  const merged: BusinessPolicy['invoice'] = { ...currentPolicy.invoice };
  if (invoice.minAmount !== undefined) merged.minAmount = parseFiniteNonNegative(invoice.minAmount, 'invoice.minAmount');
  if (invoice.maxAmount !== undefined) merged.maxAmount = parseFiniteNonNegative(invoice.maxAmount, 'invoice.maxAmount');
  if (invoice.minExpiryDays !== undefined) {
    merged.minExpiryDays = parsePositiveInteger(invoice.minExpiryDays, 'invoice.minExpiryDays');
  }
  if (invoice.maxExpiryDays !== undefined) {
    merged.maxExpiryDays = parsePositiveInteger(invoice.maxExpiryDays, 'invoice.maxExpiryDays');
  }
  if (invoice.defaultExpiryDays !== undefined) {
    merged.defaultExpiryDays = parsePositiveInteger(invoice.defaultExpiryDays, 'invoice.defaultExpiryDays');
  }
  if (invoice.allowedAssets !== undefined) merged.allowedAssets = parseAssetList(invoice.allowedAssets);

  if (merged.minAmount > merged.maxAmount) {
    invalid('invoice.minAmount must be <= invoice.maxAmount');
  }
  if (merged.minExpiryDays > merged.maxExpiryDays) {
    invalid('invoice.minExpiryDays must be <= invoice.maxExpiryDays');
  }
  if (merged.defaultExpiryDays < merged.minExpiryDays || merged.defaultExpiryDays > merged.maxExpiryDays) {
    invalid('invoice.defaultExpiryDays must be within [minExpiryDays, maxExpiryDays]');
  }
  return { invoice: merged };
}

// ---------------------------------------------------------------------------
// Request parser
// ---------------------------------------------------------------------------

/**
 * Validates a raw JSON preview request. The `kind` discriminator selects a
 * role diff, a user-assignment diff, or a policy diff.
 */
export function parsePermissionDiffPreviewRequest(
  body: unknown,
  currentPolicy: BusinessPolicy = DEFAULT_POLICY
): PermissionDiffPreviewRequest {
  if (!isPlainObject(body)) {
    invalid('request body must be a JSON object');
  }
  const kind = body.kind;
  if (kind !== 'role' && kind !== 'user' && kind !== 'policy') {
    invalid('kind must be one of: role, user, policy');
  }
  const actor = parseActor(body.actor);
  const idempotencyKey = parseIdempotencyKey(body.idempotencyKey);

  if (kind === 'role') {
    assertKnownKeys(body, ['kind', 'actor', 'role', 'permissions', 'idempotencyKey']);
    const request: PermissionDiffPreviewRequest = {
      kind: 'role',
      actor,
      role: parseRole(body.role, 'role'),
      permissions: parsePermissions(body.permissions),
    };
    if (idempotencyKey !== undefined) request.idempotencyKey = idempotencyKey;
    return request;
  }

  if (kind === 'user') {
    assertKnownKeys(body, [
      'kind',
      'actor',
      'targetUserId',
      'currentRole',
      'proposedRole',
      'idempotencyKey',
    ]);
    if (typeof body.targetUserId !== 'string' || body.targetUserId.trim().length === 0) {
      invalid('targetUserId is required');
    }
    const request: PermissionDiffPreviewRequest = {
      kind: 'user',
      actor,
      targetUserId: body.targetUserId,
      currentRole: parseRole(body.currentRole, 'currentRole'),
      proposedRole: parseRole(body.proposedRole, 'proposedRole'),
    };
    if (idempotencyKey !== undefined) request.idempotencyKey = idempotencyKey;
    return request;
  }

  assertKnownKeys(body, ['kind', 'actor', 'proposedPolicy', 'idempotencyKey']);
  const request: PermissionDiffPreviewRequest = {
    kind: 'policy',
    actor,
    proposedPolicy: parsePolicyProposal(body.proposedPolicy, currentPolicy),
  };
  if (idempotencyKey !== undefined) request.idempotencyKey = idempotencyKey;
  return request;
}

// ---------------------------------------------------------------------------
// Idempotency store
// ---------------------------------------------------------------------------

export interface PermissionDiffPreviewRecord {
  idempotencyKey: string;
  inputDigest: string;
  previewId: string;
  generatedAt: string;
  report: PermissionDiffReport;
}

export interface PermissionDiffPreviewStore {
  get(idempotencyKey: string): PermissionDiffPreviewRecord | undefined;
  put(record: PermissionDiffPreviewRecord): void;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Process-local store for retry-safe previews. A persistent implementation can
 * implement the same interface; the preview tool only depends on get/put.
 */
export class InMemoryPermissionDiffPreviewStore implements PermissionDiffPreviewStore {
  private readonly records = new Map<string, PermissionDiffPreviewRecord>();

  get(idempotencyKey: string): PermissionDiffPreviewRecord | undefined {
    const record = this.records.get(idempotencyKey);
    return record ? clone(record) : undefined;
  }

  put(record: PermissionDiffPreviewRecord): void {
    this.records.set(record.idempotencyKey, clone(record));
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}

// ---------------------------------------------------------------------------
// Preview runner
// ---------------------------------------------------------------------------

export interface PermissionDiffPreviewResult {
  previewId: string;
  inputDigest: string;
  generatedAt: string;
  replayed: boolean;
  /** Always true: previewing never writes roles, users or policy. */
  readOnly: true;
  kind: PermissionDiffPreviewRequest['kind'];
  actor: PreviewActor;
  riskLevel: DiffRiskLevel;
  /** HIGH and CRITICAL reports require maintainer quorum before applying. */
  requiresApproval: boolean;
  report: PermissionDiffReport;
  retryGuidance: PreviewRetryGuidance;
}

export interface PreviewRunnerOptions {
  service?: PermissionDiffService;
  store?: PermissionDiffPreviewStore;
  now?: () => Date;
}

function normalizedInput(request: PermissionDiffPreviewRequest): Record<string, unknown> {
  const actor = { id: request.actor.id, role: request.actor.role };
  switch (request.kind) {
    case 'role':
      return { kind: request.kind, actor, role: request.role, permissions: request.permissions };
    case 'user':
      return {
        kind: request.kind,
        actor,
        targetUserId: request.targetUserId,
        currentRole: request.currentRole,
        proposedRole: request.proposedRole,
      };
    case 'policy':
      return { kind: request.kind, actor, proposedPolicy: request.proposedPolicy };
  }
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function assertPreviewAuthorized(actor: PreviewActor): void {
  if (actor.role !== 'OWNER' && actor.role !== 'ADMIN') {
    throw new UnauthorizedPermissionDiffError(actor.id, actor.role);
  }
}

function generateReport(
  service: PermissionDiffService,
  request: PermissionDiffPreviewRequest
): PermissionDiffReport {
  const options = { actorId: request.actor.id, actorRole: request.actor.role };
  switch (request.kind) {
    case 'role':
      return service.generateRoleDiff(request.role, request.permissions, options);
    case 'user':
      return service.generateUserAssignmentDiff(
        request.targetUserId,
        request.currentRole,
        request.proposedRole,
        options
      );
    case 'policy':
      return service.generatePolicyDiff(DEFAULT_POLICY, request.proposedPolicy, options);
  }
}

function buildResult(
  request: PermissionDiffPreviewRequest,
  record: PermissionDiffPreviewRecord,
  replayed: boolean
): PermissionDiffPreviewResult {
  const report = clone(record.report);
  return {
    previewId: record.previewId,
    inputDigest: record.inputDigest,
    generatedAt: record.generatedAt,
    replayed,
    readOnly: true,
    kind: request.kind,
    actor: { ...request.actor },
    riskLevel: report.overallRisk,
    requiresApproval: report.overallRisk === 'HIGH' || report.overallRisk === 'CRITICAL',
    report,
    retryGuidance: {
      retryable: false,
      action: 'DO_NOT_RETRY',
      reason: replayed
        ? 'Preview replayed from the idempotency store.'
        : 'Preview generated successfully. Review before applying.',
    },
  };
}

/**
 * Generates a read-only permission-diff preview.
 *
 * @throws {UnauthorizedPermissionDiffError} actor is not ADMIN/OWNER (403)
 * @throws {RoleEscalationForbiddenError} assignment grants an equal/higher role
 * @throws {PermissionDiffPreviewError} invalid/conflicting input or storage failure
 */
export function runPermissionDiffPreview(
  request: PermissionDiffPreviewRequest,
  options: PreviewRunnerOptions = {}
): PermissionDiffPreviewResult {
  // Authorize before consulting the idempotency store so a cached report is
  // never disclosed to an unprivileged caller.
  assertPreviewAuthorized(request.actor);

  const service = options.service ?? new PermissionDiffService();
  const inputDigest = sha256(JSON.stringify(normalizedInput(request)));
  const previewId = sha256(`${inputDigest}:${request.actor.id}:${request.actor.role}`);
  const generatedAt = (options.now ? options.now() : new Date()).toISOString();

  if (request.idempotencyKey !== undefined && options.store) {
    const existing = options.store.get(request.idempotencyKey);
    if (existing) {
      if (existing.inputDigest !== inputDigest) {
        throw new PermissionDiffPreviewError(
          'IDEMPOTENCY_KEY_REUSED',
          `idempotencyKey '${request.idempotencyKey}' was already used for a different preview request`,
          409
        );
      }
      return buildResult(request, existing, true);
    }
  }

  let report: PermissionDiffReport;
  try {
    report = generateReport(service, request);
  } catch (err) {
    if (err instanceof PermissionDiffError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new PermissionDiffPreviewError(
      'PREVIEW_GENERATION_FAILED',
      `permission diff generation failed: ${reason}`,
      503
    );
  }

  const record: PermissionDiffPreviewRecord = {
    idempotencyKey: request.idempotencyKey ?? '',
    inputDigest,
    previewId,
    generatedAt,
    report,
  };

  if (request.idempotencyKey !== undefined && options.store) {
    try {
      options.store.put(record);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new PermissionDiffPreviewError(
        'PREVIEW_STORAGE_UNAVAILABLE',
        `preview generated but could not be recorded for retry: ${reason}`,
        503
      );
    }
  }

  return buildResult(request, record, false);
}

// ---------------------------------------------------------------------------
// Human-readable rendering
// ---------------------------------------------------------------------------

function renderRoleDiff(diff: RolePermissionDiff): string[] {
  return [
    `  Role scope: ${diff.role}`,
    `  Current:   ${diff.currentPermissions.length} permission(s)`,
    `  Proposed:  ${diff.proposedPermissions.length} permission(s)`,
    `  Added:     ${diff.addedPermissions.join(', ') || '(none)'}`,
    `  Revoked:   ${diff.revokedPermissions.join(', ') || '(none)'}`,
    `  Retained:  ${diff.retainedPermissions.length} permission(s)`,
    `  Escalation: ${diff.isPrivilegeEscalation ? 'YES' : 'no'}   Breaking revocation: ${
      diff.isBreakingRevocation ? 'YES' : 'no'
    }`,
    `  Risk: ${diff.riskLevel}`,
  ];
}

function renderPolicyDiff(diff: PolicyParamDiff): string[] {
  return [
    `  Parameter: ${diff.parameter}`,
    `  Before:    ${JSON.stringify(diff.currentValue)}`,
    `  After:     ${JSON.stringify(diff.proposedValue)}`,
    `  Change:    ${diff.changeType} (risk ${diff.riskLevel})`,
    `  Impact:    ${diff.impactAnalysis}`,
  ];
}

/** Renders a preview result for an operator terminal, without emoji. */
export function formatPermissionDiffPreview(result: PermissionDiffPreviewResult): string {
  const lines: string[] = [];
  lines.push('='.repeat(72));
  lines.push('PERMISSION DIFF PREVIEW (read-only)');
  lines.push('='.repeat(72));
  lines.push(`Preview id:   ${result.previewId}`);
  lines.push(`Generated at: ${result.generatedAt}${result.replayed ? ' (replayed)' : ''}`);
  lines.push(`Requested by: ${result.actor.id} (${result.actor.role})`);
  lines.push(`Scope:        ${result.report.scope}`);
  lines.push(`Overall risk: ${result.riskLevel}`);
  lines.push(`Quorum:       ${result.requiresApproval ? 'REQUIRED' : 'not required'}`);
  lines.push('');
  lines.push(result.report.summary);
  lines.push('');

  if (result.report.roleDiffs.length > 0) {
    lines.push('ROLE DIFFS');
    for (const diff of result.report.roleDiffs) {
      lines.push(...renderRoleDiff(diff), '');
    }
  }

  if (result.report.policyDiffs && result.report.policyDiffs.length > 0) {
    lines.push('POLICY DIFFS');
    for (const diff of result.report.policyDiffs) {
      lines.push(...renderPolicyDiff(diff), '');
    }
  }

  lines.push('REVERSAL RECIPE (apply only if the change is later committed)');
  for (const step of result.report.reversalRecipe) {
    lines.push(`  ${step}`);
  }
  lines.push('');
  lines.push('No changes were applied. This preview is strictly read-only.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI option parsing (file/stdin I/O lives in scripts/preview-permission-diff.ts)
// ---------------------------------------------------------------------------

export interface PermissionDiffPreviewCliOptions {
  requestPath?: string;
  requestJson?: string;
  actorId?: string;
  actorRole?: CollaborationRole;
  idempotencyKey?: string;
  json: boolean;
  failOnRisk: boolean;
  help: boolean;
}

export const PREVIEW_EXIT = {
  OK: 0,
  RISK: 1,
  INVALID: 2,
  FORBIDDEN: 3,
  UNAVAILABLE: 4,
} as const;

/** Parses CLI arguments; throws `PermissionDiffPreviewError` on misuse. */
export function parsePermissionDiffPreviewCliOptions(
  argv: readonly string[]
): PermissionDiffPreviewCliOptions {
  const options: PermissionDiffPreviewCliOptions = {
    json: false,
    failOnRisk: true,
    help: false,
  };

  const takeValue = (arg: string, inline: string | undefined, i: number): [string, number] => {
    if (inline !== undefined) return [inline, i];
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      invalid(`missing value for ${arg}`);
    }
    return [next, i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      options.help = true;
      continue;
    }
    if (raw === '--json') {
      options.json = true;
      continue;
    }
    if (raw === '--no-fail-on-risk') {
      options.failOnRisk = false;
      continue;
    }
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      const flag = eq === -1 ? raw : raw.slice(0, eq);
      const inline = eq === -1 ? undefined : raw.slice(eq + 1);
      if (flag === '--actor-id') {
        const [value, consumed] = takeValue(flag, inline, i);
        options.actorId = value;
        i = consumed;
      } else if (flag === '--actor-role') {
        const [value, consumed] = takeValue(flag, inline, i);
        options.actorRole = parseRole(value, '--actor-role');
        i = consumed;
      } else if (flag === '--idempotency-key') {
        const [value, consumed] = takeValue(flag, inline, i);
        options.idempotencyKey = parseIdempotencyKey(value);
        i = consumed;
      } else if (flag === '--request-json' || flag === '--request') {
        const [value, consumed] = takeValue(flag, inline, i);
        options.requestJson = value;
        i = consumed;
      } else {
        invalid(`unknown option ${flag}`);
      }
      continue;
    }
    if (options.requestPath !== undefined) {
      invalid('only one request path may be supplied');
    }
    options.requestPath = raw;
  }

  return options;
}

/**
 * Applies `--actor-id` / `--actor-role` overrides to a raw request body so the
 * operator identity can be supplied out-of-band from the diff payload.
 */
export function applyCliActorToBody(
  body: unknown,
  options: PermissionDiffPreviewCliOptions
): unknown {
  if (options.actorId === undefined && options.actorRole === undefined) return body;
  if (!isPlainObject(body)) return body;
  const actor = isPlainObject(body.actor) ? body.actor : {};
  return {
    ...body,
    actor: {
      ...actor,
      ...(options.actorId !== undefined ? { id: options.actorId } : {}),
      ...(options.actorRole !== undefined ? { role: options.actorRole } : {}),
    },
  };
}
