#!/usr/bin/env -S npx tsx
/**
 * Permission-diff preview CLI (Issue #602).
 *
 * Renders a read-only permission/role/policy diff for operator review before a
 * change is committed. The diff is computed by the existing
 * `PermissionDiffService`; this wrapper only parses input, authorizes, and maps
 * failures to stable exit codes.
 *
 * Usage:
 *   npm run preview:permission-diff -- request.json --actor-id ops-1 --actor-role ADMIN
 *   cat request.json | npm run preview:permission-diff -- - --actor-id ops-1 --actor-role ADMIN
 *   npm run preview:permission-diff -- --request-json '{...}' --json
 *
 * Exit codes:
 *   0  preview generated and overall risk is LOW/MEDIUM
 *   1  preview generated but risk is HIGH/CRITICAL (approval required)
 *   2  invalid arguments or request payload
 *   3  authorization denied (actor not ADMIN/OWNER, or forbidden assignment)
 *   4  preview could not be generated or recorded; safe to retry
 */

import { existsSync, readFileSync } from 'fs';
import {
  PREVIEW_EXIT,
  PermissionDiffPreviewCliOptions,
  PermissionDiffPreviewError,
  applyCliActorToBody,
  formatPermissionDiffPreview,
  parsePermissionDiffPreviewCliOptions,
  parsePermissionDiffPreviewRequest,
  runPermissionDiffPreview,
} from '../src/services/permission-diff-preview.service';
import {
  PermissionDiffError,
  RoleEscalationForbiddenError,
  UnauthorizedPermissionDiffError,
} from '../src/domain/permission-diff';
import { DEFAULT_POLICY } from '../src/domain/policy';

const USAGE = `Usage: preview-permission-diff <request.json | -> [options]

Request kinds:
  { "kind": "role",   "actor": {...}, "role": "COLLABORATOR", "permissions": [...] }
  { "kind": "user",   "actor": {...}, "targetUserId": "...", "currentRole": "VIEWER", "proposedRole": "COLLABORATOR" }
  { "kind": "policy", "actor": {...}, "proposedPolicy": { "invoice": { "maxAmount": 500 } } }

Options:
  --actor-id <id>          Override actor.id from the request body
  --actor-role <role>      Override actor.role (OWNER|ADMIN|COLLABORATOR|VIEWER)
  --idempotency-key <key>  Replay the same preview on retry
  --request-json <json>    Inline request payload instead of a file/stdin
  --json                   Print the raw preview result as JSON
  --no-fail-on-risk        Exit 0 even when risk is HIGH/CRITICAL
  -h, --help               Show this help

Exit codes: 0 ok, 1 high risk, 2 invalid request, 3 forbidden, 4 retryable failure.`;

export interface CliIo {
  out: (message: string) => void;
  err: (message: string) => void;
}

function readRequestText(options: PermissionDiffPreviewCliOptions): string {
  if (options.requestJson !== undefined) return options.requestJson;
  if (options.requestPath === undefined || options.requestPath === '-') {
    return readFileSync(0, 'utf-8');
  }
  if (!existsSync(options.requestPath)) {
    throw new PermissionDiffPreviewError(
      'INVALID_PREVIEW_REQUEST',
      `request file not found: ${options.requestPath}`
    );
  }
  return readFileSync(options.requestPath, 'utf-8');
}

function exitCodeForError(err: unknown): number {
  if (err instanceof UnauthorizedPermissionDiffError || err instanceof RoleEscalationForbiddenError) {
    return PREVIEW_EXIT.FORBIDDEN;
  }
  if (err instanceof PermissionDiffPreviewError) {
    if (err.code === 'INVALID_PREVIEW_REQUEST' || err.code === 'IDEMPOTENCY_KEY_REUSED') {
      return PREVIEW_EXIT.INVALID;
    }
    return PREVIEW_EXIT.UNAVAILABLE;
  }
  if (err instanceof PermissionDiffError) {
    return err.httpStatus === 403 ? PREVIEW_EXIT.FORBIDDEN : PREVIEW_EXIT.INVALID;
  }
  return PREVIEW_EXIT.UNAVAILABLE;
}

/**
 * Runs the CLI with explicit argv/IO so the mapping can be exercised in tests.
 * Returns the process exit code.
 */
export function runPermissionDiffPreviewCli(argv: readonly string[], io: CliIo): number {
  let options: PermissionDiffPreviewCliOptions;
  try {
    options = parsePermissionDiffPreviewCliOptions(argv);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err(USAGE);
    return PREVIEW_EXIT.INVALID;
  }

  if (options.help) {
    io.out(USAGE);
    return PREVIEW_EXIT.OK;
  }

  try {
    const text = readRequestText(options);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch (err) {
      throw new PermissionDiffPreviewError(
        'INVALID_PREVIEW_REQUEST',
        `request is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const request = parsePermissionDiffPreviewRequest(
      applyCliActorToBody(body, options),
      DEFAULT_POLICY
    );
    const result = runPermissionDiffPreview(
      options.idempotencyKey !== undefined
        ? { ...request, idempotencyKey: options.idempotencyKey }
        : request
    );

    if (options.json) {
      io.out(JSON.stringify(result, null, 2));
    } else {
      io.out(formatPermissionDiffPreview(result));
    }

    if (options.failOnRisk && result.requiresApproval) {
      io.err(`High-risk preview (${result.riskLevel}); approval required before applying.`);
      return PREVIEW_EXIT.RISK;
    }
    return PREVIEW_EXIT.OK;
  } catch (err) {
    const code = exitCodeForError(err);
    const message = err instanceof Error ? err.message : String(err);
    io.err(`preview failed (${code}): ${message}`);
    if (err instanceof PermissionDiffPreviewError) {
      io.err(`retry: ${err.retryGuidance.retryable ? 'yes' : 'no'} (${err.retryGuidance.action})`);
    }
    return code;
  }
}

function main(): void {
  const code = runPermissionDiffPreviewCli(process.argv.slice(2), {
    out: (message) => process.stdout.write(`${message}\n`),
    err: (message) => process.stderr.write(`${message}\n`),
  });
  process.exitCode = code;
}

main();
