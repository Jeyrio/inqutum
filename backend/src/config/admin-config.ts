/**
 * Audited runtime administrative configuration (#292).
 *
 * Administrative configuration is otherwise environment-only, and an
 * environment change leaves no trace in the audit trail. This service is the
 * one place configuration can change at runtime, today limited to overriding
 * the existing feature flags (already evaluated on every check), and every
 * change produces audit evidence.
 *
 * Invariants:
 *  - Evidence first: the CONFIG_CHANGED event is written to the hash-chained
 *    audit store before the change is applied. If it cannot be written, the
 *    change is not applied (503, retryable). There is never a change without
 *    evidence.
 *  - Optimistic concurrency: every change names the `expectedVersion` it was
 *    based on, so two maintainers cannot silently overwrite each other.
 *  - Attribution comes from the capability that authorized the change, not from
 *    the request body.
 *  - A request that changes nothing is a no-op: no version bump, no event.
 *  - Rollback is a forward change: `enabled: null` clears the override and the
 *    environment value applies again. History is never rewritten.
 *
 * Kill switch (#609): `engageKillSwitch` forces a flag to its safe default
 * ahead of any override or environment value. It needs no capability and no
 * expected version, so a conflict or a slow approval can never delay an
 * emergency stop, and it is idempotent. If the audit store is down, the stop
 * still applies and its evidence is queued for `flushPendingEvidence`.
 * Clearing it is deliberate: capability, current version, reason, and no
 * pending evidence.
 *
 * Signed receipts (#592): every applied change returns an HMAC receipt for its
 * audit event (audit-receipt.ts), disclosed to the acting maintainer only. The
 * key is resolved before evidence is written; in production a missing or
 * invalid key refuses the change (fail closed). An emergency stop is never
 * refused for a receipt problem: it returns `receipt: null`, and the receipt
 * can be reissued later from the audit event.
 *
 * Overrides are process-local and reset on restart; the environment stays the
 * durable source of truth. See docs/ADMIN_CONFIG_AUDIT.md.
 */
import { auditStore, type AuditEvent } from '../audit/audit-service';
import { RECEIPT_KEY_ENV, disclosedReceiptFor, receiptKeyFromEnv, signAuditReceipt } from '../audit/audit-receipt';
import { redactSensitiveText } from '../security/redaction';
import {
  FEATURE_FLAGS,
  environmentFeatureValue,
  featureFlagKillSwitches,
  featureFlagOverrides,
  type FeatureFlag,
} from './feature-flags';

type RecordAudit = (event: Omit<AuditEvent, 'id' | 'timestamp'>) => AuditEvent;

export interface KillSwitchState {
  engagedAt: string;
  engagedBy: string;
  /** Redacted before it is stored: the snapshot serves it (#467). */
  reason: string;
}

export interface FeatureFlagState {
  flag: FeatureFlag;
  env: string;
  description: string;
  effective: boolean;
  /** `kill_switch` while an emergency stop forces the safe default (#609). */
  source: 'override' | 'environment' | 'kill_switch';
  override: boolean | null;
  killSwitch: KillSwitchState | null;
}

export interface AdminConfigSnapshot {
  /** Number of applied runtime changes since process start. */
  version: number;
  featureFlags: FeatureFlagState[];
}

export interface FeatureFlagChangeRequest {
  flag: string;
  /** `true`/`false` sets an override; `null` clears it. */
  enabled: unknown;
  reason: unknown;
  expectedVersion: unknown;
  actorId: string;
  capabilityId: string;
  correlationId?: string;
  ip?: string;
  userAgent?: string;
}

export interface ConfigChangeResult {
  changed: boolean;
  version: number;
  flag: FeatureFlagState;
  /** Evidence written for this change; null for a no-op, or a stop whose evidence is queued. */
  auditEventId: string | null;
  auditEventHash: string | null;
  /** False only for an emergency stop whose evidence is queued for `flushPendingEvidence`. */
  evidenceRecorded: boolean;
  /**
   * Signed receipt for the audit event (#592), disclosed to the acting actor
   * only. Null for a no-op, without a signing key outside production, or for
   * an emergency stop whose receipt could not be signed (reissue it later).
   */
  receipt: string | null;
}

export interface KillSwitchEngageRequest {
  flag: string;
  reason: unknown;
  actorId: string;
  correlationId?: string;
  ip?: string;
  userAgent?: string;
}

export interface KillSwitchClearRequest {
  flag: string;
  reason: unknown;
  expectedVersion: unknown;
  actorId: string;
  capabilityId: string;
  correlationId?: string;
  ip?: string;
  userAgent?: string;
}

export type AdminConfigErrorCode =
  | 'UNKNOWN_FEATURE_FLAG'
  | 'INVALID_CONFIG_CHANGE'
  | 'CONFIG_VERSION_CONFLICT'
  | 'KILL_SWITCH_NOT_ENGAGED'
  | 'CONFIG_AUDIT_UNAVAILABLE';

const HTTP_STATUS: Record<AdminConfigErrorCode, number> = {
  UNKNOWN_FEATURE_FLAG: 404,
  INVALID_CONFIG_CHANGE: 400,
  CONFIG_VERSION_CONFLICT: 409,
  KILL_SWITCH_NOT_ENGAGED: 409,
  CONFIG_AUDIT_UNAVAILABLE: 503,
};

export class AdminConfigError extends Error {
  readonly httpStatus: number;

  constructor(public readonly code: AdminConfigErrorCode, message: string) {
    super(message);
    this.name = 'AdminConfigError';
    this.httpStatus = HTTP_STATUS[code];
  }
}

export interface AdminConfigOptions {
  /** Defaults to the process audit store. */
  recordAudit?: RecordAudit;
  /** Defaults to the process feature-flag override layer. */
  overrides?: typeof featureFlagOverrides;
  /** Defaults to the process kill-switch layer (#609). */
  killSwitches?: typeof featureFlagKillSwitches;
  /** Flag values and the receipt signing key. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

const MIN_REASON_LENGTH = 10;
const MAX_REASON_LENGTH = 500;
const MAX_PENDING_EVIDENCE = 1_000;

type AuditInput = Omit<AuditEvent, 'id' | 'timestamp'>;

const isFlag = (flag: string): flag is FeatureFlag => Object.prototype.hasOwnProperty.call(FEATURE_FLAGS, flag);

export class AdminConfigService {
  private version = 0;
  private readonly recordAudit: RecordAudit;
  private readonly overrides: typeof featureFlagOverrides;
  private readonly killSwitches: typeof featureFlagKillSwitches;
  private readonly now: () => Date;
  private readonly kills = new Map<FeatureFlag, KillSwitchState>();
  private pendingEvidence: AuditInput[] = [];

  constructor(private readonly options: AdminConfigOptions = {}) {
    this.recordAudit = options.recordAudit ?? ((event) => auditStore.recordEvent(event));
    this.overrides = options.overrides ?? featureFlagOverrides;
    this.killSwitches = options.killSwitches ?? featureFlagKillSwitches;
    this.now = options.now ?? (() => new Date());
  }

  private env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  private state(flag: FeatureFlag): FeatureFlagState {
    const override = this.overrides.get(flag);
    const killed = this.killSwitches.isEngaged(flag);
    const kill = this.kills.get(flag);
    return {
      flag,
      env: FEATURE_FLAGS[flag].env,
      description: FEATURE_FLAGS[flag].description,
      effective: killed ? FEATURE_FLAGS[flag].safeDefault : override ?? environmentFeatureValue(flag, this.env()),
      source: killed ? 'kill_switch' : override === undefined ? 'environment' : 'override',
      override: override ?? null,
      killSwitch: killed ? (kill ? { ...kill } : { engagedAt: '', engagedBy: 'unknown', reason: 'engaged outside this service' }) : null,
    };
  }

  /** Evidence queued by emergency stops during an audit outage. */
  pendingEvidenceCount(): number {
    return this.pendingEvidence.length;
  }

  private flagName(flag: string): FeatureFlag {
    if (!isFlag(flag)) throw new AdminConfigError('UNKNOWN_FEATURE_FLAG', `Unknown feature flag "${flag}"`);
    return flag;
  }

  private reasonOf(value: unknown): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
      throw new AdminConfigError('INVALID_CONFIG_CHANGE', `reason must explain the change (${MIN_REASON_LENGTH}-${MAX_REASON_LENGTH} characters)`);
    }
    return reason;
  }

  private checkVersion(expected: unknown): void {
    if (!Number.isSafeInteger(expected) || (expected as number) < 0) {
      throw new AdminConfigError('INVALID_CONFIG_CHANGE', 'expectedVersion must be the current config version (a non-negative integer)');
    }
    if (expected !== this.version) {
      throw new AdminConfigError('CONFIG_VERSION_CONFLICT', `Config is at version ${this.version}, not ${expected}; re-read it and retry`);
    }
  }

  /**
   * Resolves the receipt key before any evidence is written. Production
   * refuses the change when the key is missing or invalid (fail closed).
   */
  private receiptKeyOrRefuse(): string | null {
    const env = this.env();
    let key: string | null;
    try {
      key = receiptKeyFromEnv(env);
    } catch {
      throw new AdminConfigError('CONFIG_AUDIT_UNAVAILABLE', 'Audit receipt signing key is invalid, so the change was not applied; fix configuration and retry');
    }
    if (key === null && env.NODE_ENV === 'production') {
      throw new AdminConfigError('CONFIG_AUDIT_UNAVAILABLE', `${RECEIPT_KEY_ENV} is not set, so the change was not applied`);
    }
    return key;
  }

  /** Writes evidence and signs its receipt; any failure refuses the change before it is applied. */
  private evidenceFirst(event: AuditInput, actorId: string): { evidence: AuditEvent; receipt: string | null } {
    const key = this.receiptKeyOrRefuse();
    let evidence: AuditEvent;
    try {
      evidence = this.recordAudit(event);
    } catch {
      throw new AdminConfigError('CONFIG_AUDIT_UNAVAILABLE', 'Audit evidence could not be recorded, so the change was not applied; retry');
    }
    try {
      const receipt = key === null ? null : disclosedReceiptFor(signAuditReceipt(evidence, key), evidence, actorId);
      return { evidence, receipt };
    } catch {
      // The appended event stays in the append-only chain as a record of the refused attempt.
      throw new AdminConfigError('CONFIG_AUDIT_UNAVAILABLE', 'The audit receipt could not be signed, so the change was not applied; retry');
    }
  }

  /** O(F) for F declared flags. */
  snapshot(): AdminConfigSnapshot {
    return {
      version: this.version,
      featureFlags: (Object.keys(FEATURE_FLAGS) as FeatureFlag[]).map((flag) => this.state(flag)),
    };
  }

  /** O(1) plus one audit append. Synchronous, so no other change can interleave. */
  setFeatureFlag(request: FeatureFlagChangeRequest): ConfigChangeResult {
    if (!isFlag(request.flag)) {
      throw new AdminConfigError('UNKNOWN_FEATURE_FLAG', `Unknown feature flag "${request.flag}"`);
    }
    if (request.enabled !== null && typeof request.enabled !== 'boolean') {
      throw new AdminConfigError('INVALID_CONFIG_CHANGE', 'enabled must be true, false, or null to clear the override');
    }
    const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
    if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
      throw new AdminConfigError('INVALID_CONFIG_CHANGE', `reason must explain the change (${MIN_REASON_LENGTH}-${MAX_REASON_LENGTH} characters)`);
    }
    if (!Number.isSafeInteger(request.expectedVersion) || (request.expectedVersion as number) < 0) {
      throw new AdminConfigError('INVALID_CONFIG_CHANGE', 'expectedVersion must be the current config version (a non-negative integer)');
    }
    if (request.expectedVersion !== this.version) {
      throw new AdminConfigError('CONFIG_VERSION_CONFLICT', `Config is at version ${this.version}, not ${request.expectedVersion}; re-read it and retry`);
    }

    const flag = request.flag;
    const before = this.state(flag);
    const enabled = request.enabled as boolean | null;
    if (before.override === enabled) {
      return { changed: false, version: this.version, flag: before, auditEventId: null, auditEventHash: null, evidenceRecorded: true, receipt: null };
    }

    const nextVersion = this.version + 1;
    const after = {
      enabled: before.killSwitch ? FEATURE_FLAGS[flag].safeDefault : enabled ?? environmentFeatureValue(flag, this.env()),
      source: before.killSwitch ? 'kill_switch' : enabled === null ? 'environment' : 'override',
      override: enabled,
      configVersion: nextVersion,
    };

    const { evidence, receipt } = this.evidenceFirst(
      {
        action: 'CONFIG_CHANGED',
        actor: { type: 'maintainer', id: request.actorId, ip: request.ip, userAgent: request.userAgent },
        scope: { entityType: 'config', entityId: `featureFlags.${flag}` },
        reason,
        beforeState: { enabled: before.effective, source: before.source, override: before.override, configVersion: this.version },
        afterState: after,
        metadata: {
          configKey: `featureFlags.${flag}`,
          envVar: before.env,
          change: enabled === null ? 'override_cleared' : 'override_set',
          capabilityId: request.capabilityId,
        },
        correlationId: request.correlationId,
      },
      request.actorId
    );

    this.overrides.set(flag, enabled);
    this.version = nextVersion;
    return {
      changed: true,
      version: nextVersion,
      flag: this.state(flag),
      auditEventId: evidence.id,
      auditEventHash: evidence.hash ?? null,
      evidenceRecorded: true,
      receipt,
    };
  }

  /**
   * Emergency stop (#609). Forces the flag to its safe default at once.
   * Needs no capability and no version; idempotent. Safety wins over
   * evidence: if the audit store is down the stop still applies and the
   * evidence is queued. O(1).
   */
  engageKillSwitch(request: KillSwitchEngageRequest): ConfigChangeResult {
    const flag = this.flagName(request.flag);
    const reason = this.reasonOf(request.reason);
    const actorId = typeof request.actorId === 'string' ? request.actorId.trim() : '';
    if (!actorId) throw new AdminConfigError('INVALID_CONFIG_CHANGE', 'actorId is required: say who is stopping the feature');

    const before = this.state(flag);
    if (before.killSwitch) {
      return { changed: false, version: this.version, flag: before, auditEventId: null, auditEventHash: null, evidenceRecorded: true, receipt: null };
    }

    // Apply first: an emergency stop is never delayed by evidence or receipts.
    this.killSwitches.set(flag, true);
    this.kills.set(flag, { engagedAt: this.now().toISOString(), engagedBy: actorId, reason: redactSensitiveText(reason) });
    this.version += 1;

    const event: AuditInput = {
      action: 'CONFIG_CHANGED',
      actor: { type: 'maintainer', id: actorId, ip: request.ip, userAgent: request.userAgent },
      scope: { entityType: 'config', entityId: `featureFlags.${flag}` },
      reason,
      beforeState: { enabled: before.effective, source: before.source, override: before.override, killed: false, configVersion: this.version - 1 },
      afterState: { enabled: FEATURE_FLAGS[flag].safeDefault, source: 'kill_switch', override: before.override, killed: true, configVersion: this.version },
      metadata: { configKey: `featureFlags.${flag}`, envVar: before.env, change: 'kill_switch_engaged' },
      correlationId: request.correlationId,
    };
    let recorded: AuditEvent | null = null;
    try {
      recorded = this.recordAudit(event);
    } catch {
      if (this.pendingEvidence.length < MAX_PENDING_EVIDENCE) this.pendingEvidence.push(event);
    }
    let receipt: string | null = null;
    if (recorded) {
      try {
        const key = receiptKeyFromEnv(this.env());
        receipt = key === null ? null : disclosedReceiptFor(signAuditReceipt(recorded, key), recorded, actorId);
      } catch {
        receipt = null;
      }
    }
    return {
      changed: true,
      version: this.version,
      flag: this.state(flag),
      auditEventId: recorded?.id ?? null,
      auditEventHash: recorded?.hash ?? null,
      evidenceRecorded: recorded !== null,
      receipt,
    };
  }

  /**
   * Re-enable after an incident. Deliberate: capability-attributed actor,
   * current version, reason, evidence first, and no stop evidence still pending.
   */
  clearKillSwitch(request: KillSwitchClearRequest): ConfigChangeResult {
    const flag = this.flagName(request.flag);
    const reason = this.reasonOf(request.reason);
    this.checkVersion(request.expectedVersion);
    const before = this.state(flag);
    if (!before.killSwitch) throw new AdminConfigError('KILL_SWITCH_NOT_ENGAGED', `${flag} has no engaged kill switch`);
    if (this.pendingEvidence.length > 0) {
      throw new AdminConfigError('CONFIG_AUDIT_UNAVAILABLE', 'Evidence for an earlier emergency stop is still pending; flush it before re-enabling');
    }
    const nextVersion = this.version + 1;
    const override = before.override;
    const { evidence, receipt } = this.evidenceFirst(
      {
        action: 'CONFIG_CHANGED',
        actor: { type: 'maintainer', id: request.actorId, ip: request.ip, userAgent: request.userAgent },
        scope: { entityType: 'config', entityId: `featureFlags.${flag}` },
        reason,
        beforeState: { enabled: before.effective, source: 'kill_switch', override, killed: true, configVersion: this.version },
        afterState: {
          enabled: override ?? environmentFeatureValue(flag, this.env()),
          source: override === null ? 'environment' : 'override',
          override,
          killed: false,
          configVersion: nextVersion,
        },
        metadata: { configKey: `featureFlags.${flag}`, envVar: before.env, change: 'kill_switch_cleared', capabilityId: request.capabilityId },
        correlationId: request.correlationId,
      },
      request.actorId
    );
    this.killSwitches.set(flag, false);
    this.kills.delete(flag);
    this.version = nextVersion;
    return {
      changed: true,
      version: nextVersion,
      flag: this.state(flag),
      auditEventId: evidence.id,
      auditEventHash: evidence.hash ?? null,
      evidenceRecorded: true,
      receipt,
    };
  }

  /** Retry evidence queued by emergency stops. Stops at the first failure; oldest first. */
  flushPendingEvidence(): { recorded: number; remaining: number } {
    let recorded = 0;
    while (this.pendingEvidence.length > 0) {
      const next = this.pendingEvidence[0];
      try {
        this.recordAudit({ ...next, metadata: { ...next.metadata, evidenceDelayed: true } });
      } catch {
        break;
      }
      this.pendingEvidence.shift();
      recorded += 1;
    }
    return { recorded, remaining: this.pendingEvidence.length };
  }

  /** Tests only: release process kill switches this service engaged. */
  resetKillSwitches(): void {
    for (const flag of this.kills.keys()) this.killSwitches.set(flag, false);
    this.kills.clear();
    this.pendingEvidence = [];
  }
}

export const adminConfig = new AdminConfigService();
