import { auditStore } from '../audit/audit-service';
import type { SessionRevocationStore } from './revocation-store';

export const SECURITY_EVENT_TYPES = [
  'KEY_ROTATION',
  'SUSPICIOUS_ACTIVITY',
  'PRIVILEGE_CHANGE',
  'ACCOUNT_COMPROMISE',
  'REPLAY_DETECTED',
  'ADMIN_FORCE_LOGOUT',
] as const;

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export interface SecurityEventInput {
  eventId: string;
  eventType: SecurityEventType;
  subject: string;
  jti?: string;
  expiresAtMs?: number;
  effectiveAtMs?: number;
  reason?: string;
  actorId?: string;
  correlationId?: string;
}

export interface SecurityEventReceipt {
  eventId: string;
  eventType: SecurityEventType;
  subject: string;
  scope: 'token' | 'subject';
  jti: string | null;
  revokedBeforeMs: number | null;
  processedAtMs: number;
  processedAt: string;
  alreadyProcessed: boolean;
}

export class SecurityEventValidationError extends Error {
  readonly code = 'INVALID_SECURITY_EVENT';
  readonly httpStatus = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SecurityEventValidationError';
  }
}

export class SecurityEventConflictError extends Error {
  readonly code = 'SECURITY_EVENT_CONFLICT';
  readonly httpStatus = 409;

  constructor(message: string) {
    super(message);
    this.name = 'SecurityEventConflictError';
  }
}

export interface SecurityEventInvalidationOptions {
  maxReceipts?: number;
  onAudit?: (receipt: Omit<SecurityEventReceipt, 'alreadyProcessed'>, actorId: string, reason?: string, correlationId?: string) => void;
}

/**
 * Coordinates security-event-driven session invalidation with idempotent
 * retries, audit logging, and strict validation.
 */
export class SecurityEventInvalidationService {
  private readonly receipts = new Map<string, Omit<SecurityEventReceipt, 'alreadyProcessed'>>();
  private readonly maxReceipts: number;
  private readonly onAudit: NonNullable<SecurityEventInvalidationOptions['onAudit']>;

  constructor(
    private readonly revocationStore: SessionRevocationStore,
    options: SecurityEventInvalidationOptions = {}
  ) {
    this.maxReceipts = options.maxReceipts ?? 10_000;
    this.onAudit =
      options.onAudit ??
      ((receipt, actorId, reason, correlationId) => {
        auditStore.recordEvent({
          action: 'MAINTAINER_ACTION',
          actor: { type: 'maintainer', id: actorId },
          scope: { entityType: 'system', entityId: receipt.subject },
          reason: reason ?? `Security event session invalidation: ${receipt.eventType}`,
          metadata: {
            securityEventId: receipt.eventId,
            eventType: receipt.eventType,
            scope: receipt.scope,
            jti: receipt.jti,
            revokedBeforeMs: receipt.revokedBeforeMs,
          },
          correlationId,
        });
      });
  }

  invalidate(input: SecurityEventInput, nowMs: number = Date.now()): SecurityEventReceipt {
    const eventId = typeof input.eventId === 'string' ? input.eventId.trim() : '';
    if (!eventId) {
      throw new SecurityEventValidationError('eventId is required');
    }
    if (!SECURITY_EVENT_TYPES.includes(input.eventType)) {
      throw new SecurityEventValidationError(`Unsupported security eventType: ${String(input.eventType)}`);
    }
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    if (!subject) {
      throw new SecurityEventValidationError('subject is required');
    }
    if (!Number.isFinite(nowMs)) {
      throw new SecurityEventValidationError('nowMs must be a finite timestamp');
    }

    const jti = typeof input.jti === 'string' && input.jti.trim() ? input.jti.trim() : null;
    if (jti !== null && (typeof input.expiresAtMs !== 'number' || !Number.isFinite(input.expiresAtMs))) {
      throw new SecurityEventValidationError('expiresAtMs is required when invalidating a specific jti');
    }
    if (input.effectiveAtMs !== undefined && (typeof input.effectiveAtMs !== 'number' || !Number.isFinite(input.effectiveAtMs))) {
      throw new SecurityEventValidationError('effectiveAtMs must be a finite timestamp');
    }

    const existing = this.receipts.get(eventId);
    if (existing) {
      if (existing.eventType !== input.eventType || existing.subject !== subject || existing.jti !== jti) {
        throw new SecurityEventConflictError(
          `Security eventId "${eventId}" was already processed with a different payload`
        );
      }
      return { ...existing, alreadyProcessed: true };
    }

    let revokedBeforeMs: number | null = null;
    let scope: 'token' | 'subject' = 'subject';

    if (jti !== null) {
      scope = 'token';
      this.revocationStore.revokeToken(jti, input.expiresAtMs!, input.reason ?? input.eventType, nowMs);
    } else {
      const effectiveMs = input.effectiveAtMs ?? nowMs;
      const res = this.revocationStore.revokeAllForSubject(subject, effectiveMs, input.reason ?? input.eventType);
      revokedBeforeMs = res.revokedBeforeMs;
    }

    const receipt: Omit<SecurityEventReceipt, 'alreadyProcessed'> = {
      eventId,
      eventType: input.eventType,
      subject,
      scope,
      jti,
      revokedBeforeMs,
      processedAtMs: nowMs,
      processedAt: new Date(nowMs).toISOString(),
    };

    if (this.receipts.size >= this.maxReceipts) {
      const oldestKey = this.receipts.keys().next().value;
      if (oldestKey !== undefined) this.receipts.delete(oldestKey);
    }
    this.receipts.set(eventId, receipt);

    this.onAudit(receipt, input.actorId?.trim() || 'system', input.reason, input.correlationId);

    return { ...receipt, alreadyProcessed: false };
  }

  listEvents(limit = 50): Omit<SecurityEventReceipt, 'alreadyProcessed'>[] {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit) || 50, 200));
    return [...this.receipts.values()]
      .sort((a, b) => b.processedAtMs - a.processedAtMs || b.eventId.localeCompare(a.eventId))
      .slice(0, safeLimit);
  }
}
