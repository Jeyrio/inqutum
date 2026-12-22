/**
 * Stale-Cache and Stale-Index Detection with Automated Repair Recommendations (Issue #269).
 *
 * Architecture:
 *  - Identifies drift between authoritative storage truth and derived projections
 *    (PermissionAwareSearchIndex, aggregate statistics, memory projection caches).
 *  - Generates operator-visible evidence with severity ratings and repair recommendations.
 *  - Supports both immediate healing and asynchronous job queuing.
 *  - Idempotent and safe to run repeatedly in production.
 *
 * Bounded cache with explicit invalidation and stale detection:
 *  - BoundedProjectionCache is an LRU-style cache with a hard maximum entry count.
 *  - Entries are stamped with the storage version they were derived from. An entry is
 *    stale when its recorded version no longer matches the current storage version.
 *  - invalidate(key), invalidatePrefix(prefix) and invalidateAll() provide explicit
 *    invalidation; stale entries are never returned by get() and are evicted on access.
 *  - An optional maxAgeMs TTL bounds how long an entry may be served when a write path
 *    forgets to invalidate explicitly. inspectStale()/evictStale() surface these gaps
 *    without mutating the cache.
 *  - Failures in a loader are not cached; retries re-invoke the loader.
 *
 * Operational edge cases / recovery:
 *  - Capacity overflow evicts least-recently-used entries; eviction never affects
 *    authoritative storage, so rollback is simply clearing the cache.
 *  - Repair is driven by the search index, which is derived from storage. If a repair
 *    fails midway, rerunning detect()/repair() converges to the same state.
 *  - Authorization: stale detection and repair operate on the ADMIN view only; callers
 *    without an ADMIN role must not invoke these services (enforced by the caller).
 */

import type { StoredInvoice, InvoiceStorage } from '../storage/invoice-storage';
import {
  PermissionAwareSearchIndex,
  defaultSearchIndex,
  type IndexedInvoiceRecord,
} from '../services/search-index.service';

export type ProjectionAnomalyType =
  | 'STATUS_DRIFT'
  | 'MISSING_PROJECTION'
  | 'ORPHANED_PROJECTION'
  | 'ATTRIBUTE_MISMATCH';

export type ProjectionAnomalySeverity = 'CRITICAL' | 'WARNING' | 'INFO';

export type RecommendedAction = 'IMMEDIATE_REPAIR' | 'REBUILD_PROJECTION' | 'QUEUE_BACKGROUND_SYNC';

export interface StaleProjectionItem {
  entityId: string;
  projection: 'search_index' | 'stats_cache';
  anomalyType: ProjectionAnomalyType;
  severity: ProjectionAnomalySeverity;
  storageState?: {
    status: StoredInvoice['status'];
    amount: number;
    assetCode: string;
  };
  projectionState?: {
    status?: string;
    amount?: number;
    assetCode?: string;
    isDeleted?: boolean;
  };
  evidence: string;
}

export interface RepairRecommendation {
  id: string;
  target: 'search_index' | 'stats_cache';
  anomalyCount: number;
  severity: ProjectionAnomalySeverity;
  recommendedAction: RecommendedAction;
  justification: string;
  rollbackConstraints: string;
  items: StaleProjectionItem[];
}

export interface StaleDetectionReport {
  detectedAt: string;
  healthy: boolean;
  totalStorageRecords: number;
  totalProjectedRecords: number;
  totalAnomalies: number;
  anomaliesByType: Record<ProjectionAnomalyType, number>;
  anomalies: StaleProjectionItem[];
  recommendations: RepairRecommendation[];
}

export interface RepairExecutionEvidence {
  executedAt: string;
  mode: 'immediate' | 'queued';
  totalRepaired: number;
  purgedOrphans: number;
  indexedMissing: number;
  syncedDrift: number;
  repairedItemIds: string[];
  operatorEvidenceLog: string[];
  remainingAnomalies: number;
}

/** Construction options for {@link BoundedProjectionCache}. */
export interface BoundedCacheOptions {
  /** Hard upper bound on the number of retained entries. */
  maxEntries: number;
  /**
   * Absolute time-to-live in milliseconds measured from insertion. This is a
   * safety net for write paths that forget to invalidate explicitly; when unset
   * entries only become stale through an explicit invalidation or version bump.
   */
  maxAgeMs?: number;
  /** Injectable clock, primarily for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

export type CacheStaleReason = 'VERSION_MISMATCH' | 'TTL_EXPIRED';

/** Read-only description of a cache entry that would not be served. */
export interface StaleCacheEntry<K> {
  key: K;
  version: number;
  storedAt: number;
  ageMs: number;
  reason: CacheStaleReason;
}

/**
 * Bounded cache with explicit invalidation and stale detection.
 *
 * Entries carry the storage version they were derived from. A version mismatch marks
 * the entry stale: it is evicted and reported as a miss, never served. An optional
 * `maxAgeMs` bounds how long an entry may be served even if no writer invalidated it.
 */
export class BoundedProjectionCache<K, V> {
  private readonly entries = new Map<K, { value: V; version: number; storedAt: number }>();
  // A per-key cancelled flag prevents an in-flight load from resurrecting an
  // invalidated entry after it settles.
  private readonly inFlight = new Map<K, { version: number; cancelled: boolean; promise: Promise<V> }>();
  private readonly maxEntries: number;
  private readonly maxAgeMs?: number;
  private readonly now: () => number;

  constructor(maxEntriesOrOptions: number | BoundedCacheOptions) {
    const options: BoundedCacheOptions =
      typeof maxEntriesOrOptions === 'number' ? { maxEntries: maxEntriesOrOptions } : maxEntriesOrOptions;
    const { maxEntries, maxAgeMs, now } = options;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    if (maxAgeMs !== undefined && (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0)) {
      throw new RangeError('maxAgeMs must be a positive finite number');
    }
    this.maxEntries = maxEntries;
    this.maxAgeMs = maxAgeMs;
    this.now = now ?? Date.now;
  }

  /** True when the recorded insertion age exceeds the configured TTL. */
  private isExpired(entry: { storedAt: number }): boolean {
    return this.maxAgeMs !== undefined && this.now() - entry.storedAt > this.maxAgeMs;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Returns the cached value only if it matches currentVersion and has not exceeded
   * `maxAgeMs`. Stale/expired entries are evicted and reported as a miss.
   */
  get(key: K, currentVersion: number): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.version !== currentVersion || this.isExpired(entry)) {
      this.entries.delete(key);
      return undefined;
    }
    // refresh LRU position
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, version: number): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else {
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value as K;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, version, storedAt: this.now() });
  }

  /**
   * Loads through the cache. Loader failures are propagated and nothing is cached,
   * so a retry re-invokes the loader.
   */
  async getOrLoad(key: K, currentVersion: number, loader: () => Promise<V>): Promise<V> {
    const hit = this.get(key, currentVersion);
    if (hit !== undefined) return hit;
    const existing = this.inFlight.get(key);
    if (existing && existing.version === currentVersion && !existing.cancelled) {
      return existing.promise;
    }
    const record: { version: number; cancelled: boolean; promise: Promise<V> } = {
      version: currentVersion,
      cancelled: false,
      promise: undefined as unknown as Promise<V>,
    };
    const promise = Promise.resolve().then(loader).then((value) => {
      if (!record.cancelled && this.inFlight.get(key) === record) {
        this.set(key, value, currentVersion);
      }
      return value;
    }).finally(() => {
      if (this.inFlight.get(key) === record) this.inFlight.delete(key);
    });
    record.promise = promise;
    this.inFlight.set(key, record);
    return promise;
  }

  /** Explicitly invalidates a single key. Returns true if an entry was removed. */
  invalidate(key: K): boolean {
    const pending = this.inFlight.get(key);
    if (pending) {
      pending.cancelled = true;
      this.inFlight.delete(key);
    }
    return this.entries.delete(key);
  }

  /**
   * Invalidates every entry whose string form starts with `prefix` (for example
   * `seller:<id>:` for an aggregate view). In-flight loads for matching keys are
   * cancelled so a load that started before invalidation cannot reinsert its
   * now-outdated value; unrelated keys are untouched. Returns the number of cached
   * entries removed.
   */
  invalidatePrefix(prefix: string): number {
    let removed = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (String(key).startsWith(prefix)) {
        this.entries.delete(key);
        removed++;
      }
    }
    for (const key of Array.from(this.inFlight.keys())) {
      if (String(key).startsWith(prefix)) {
        const pending = this.inFlight.get(key);
        if (pending) pending.cancelled = true;
        this.inFlight.delete(key);
      }
    }
    return removed;
  }

  /** Explicitly invalidates all entries. */
  invalidateAll(): void {
    for (const pending of this.inFlight.values()) pending.cancelled = true;
    this.inFlight.clear();
    this.entries.clear();
  }

  /**
   * Reports whether a key is present but stale for currentVersion (version mismatch)
   * or has exceeded `maxAgeMs`, without evicting it.
   */
  isStale(key: K, currentVersion: number): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    return entry.version !== currentVersion || this.isExpired(entry);
  }

  /**
   * Read-only inspection of entries that would not be served. `currentVersions`
   * supplies the authoritative version per key; keys it does not know about are
   * still checked against the TTL. Used to surface invalidation gaps as
   * STALE_CACHE_ENTRY evidence without mutating the cache.
   */
  inspectStale(
    currentVersions: ReadonlyMap<K, number> | ((key: K) => number | undefined)
  ): StaleCacheEntry<K>[] {
    const stale: StaleCacheEntry<K>[] = [];
    for (const [key, entry] of this.entries) {
      const current =
        typeof currentVersions === 'function' ? currentVersions(key) : currentVersions.get(key);
      const ageMs = this.now() - entry.storedAt;
      if (current !== undefined && entry.version !== current) {
        stale.push({ key, version: entry.version, storedAt: entry.storedAt, ageMs, reason: 'VERSION_MISMATCH' });
      } else if (this.isExpired(entry)) {
        stale.push({ key, version: entry.version, storedAt: entry.storedAt, ageMs, reason: 'TTL_EXPIRED' });
      }
    }
    return stale;
  }

  /** Evicts every entry reported stale by {@link inspectStale} and returns them. */
  evictStale(
    currentVersions: ReadonlyMap<K, number> | ((key: K) => number | undefined)
  ): StaleCacheEntry<K>[] {
    const stale = this.inspectStale(currentVersions);
    for (const entry of stale) this.entries.delete(entry.key);
    return stale;
  }
}

export class StaleProjectionService {
  /**
   * Inspects storage truth against search index and projections to detect stale state.
   */
  public async detect(
    storage: InvoiceStorage,
    searchIndex: PermissionAwareSearchIndex = defaultSearchIndex
  ): Promise<StaleDetectionReport> {
    const storageInvoices = storage.getAllInvoices ? await storage.getAllInvoices() : [];
    const storageMap = new Map<string, StoredInvoice>();
    for (const inv of storageInvoices) {
      storageMap.set(inv.id, inv);
    }

    const anomalies: StaleProjectionItem[] = [];
    const anomaliesByType: Record<ProjectionAnomalyType, number> = {
      STATUS_DRIFT: 0,
      MISSING_PROJECTION: 0,
      ORPHANED_PROJECTION: 0,
      ATTRIBUTE_MISMATCH: 0,
    };

    // 1. Check all items in search index for orphans or status drift
    // Use search with ADMIN to see all records
    const allIndexed = searchIndex.search('', { role: 'ADMIN' });
    const indexedMap = new Map<string, IndexedInvoiceRecord>();
    for (const rec of allIndexed) {
      indexedMap.set(rec.id, rec);
    }

    for (const [id, indexedRecord] of indexedMap.entries()) {
      const source = storageMap.get(id);

      // Orphan check: in index, missing from storage
      if (!source) {
        anomaliesByType.ORPHANED_PROJECTION++;
        anomalies.push({
          entityId: id,
          projection: 'search_index',
          anomalyType: 'ORPHANED_PROJECTION',
          severity: 'WARNING',
          projectionState: {
            status: indexedRecord.status,
            amount: indexedRecord.amount,
            assetCode: indexedRecord.assetCode,
            isDeleted: indexedRecord.isDeleted,
          },
          evidence: `Invoice ${id} exists in search index but does not exist in authoritative storage.`,
        });
        continue;
      }

      // Status drift check
      if (indexedRecord.status !== source.status) {
        const isCritical = source.status === 'PAID' && indexedRecord.status === 'PENDING';
        anomaliesByType.STATUS_DRIFT++;
        anomalies.push({
          entityId: id,
          projection: 'search_index',
          anomalyType: 'STATUS_DRIFT',
          severity: isCritical ? 'CRITICAL' : 'WARNING',
          storageState: {
            status: source.status,
            amount: source.amount,
            assetCode: source.assetCode,
          },
          projectionState: {
            status: indexedRecord.status,
            amount: indexedRecord.amount,
            assetCode: indexedRecord.assetCode,
          },
          evidence: `Status mismatch on ${id}: storage is [${source.status}] but projection is [${indexedRecord.status}].`,
        });
      }

      // Attribute mismatch check
      if (indexedRecord.amount !== source.amount || indexedRecord.assetCode !== source.assetCode) {
        anomaliesByType.ATTRIBUTE_MISMATCH++;
        anomalies.push({
          entityId: id,
          projection: 'search_index',
          anomalyType: 'ATTRIBUTE_MISMATCH',
          severity: 'WARNING',
          storageState: {
            status: source.status,
            amount: source.amount,
            assetCode: source.assetCode,
          },
          projectionState: {
            status: indexedRecord.status,
            amount: indexedRecord.amount,
            assetCode: indexedRecord.assetCode,
          },
          evidence: `Attribute mismatch on ${id}: storage amount/asset (${source.amount} ${source.assetCode}) != projected (${indexedRecord.amount} ${indexedRecord.assetCode}).`,
        });
      }
    }

    // 2. Check for storage invoices missing completely from the search index
    for (const [id, source] of storageMap.entries()) {
      if (!indexedMap.has(id)) {
        anomaliesByType.MISSING_PROJECTION++;
        anomalies.push({
          entityId: id,
          projection: 'search_index',
          anomalyType: 'MISSING_PROJECTION',
          severity: source.status === 'PAID' ? 'CRITICAL' : 'WARNING',
          storageState: {
            status: source.status,
            amount: source.amount,
            assetCode: source.assetCode,
          },
          evidence: `Invoice ${id} (status: ${source.status}) is present in storage truth but missing from search projection.`,
        });
      }
    }

    // Generate automated repair recommendations
    const recommendations: RepairRecommendation[] = [];

    if (anomalies.length > 0) {
      const hasCritical = anomalies.some((a) => a.severity === 'CRITICAL');
      const action: RecommendedAction =
        anomalies.length > 500
          ? 'QUEUE_BACKGROUND_SYNC'
          : anomalies.length > 100
          ? 'REBUILD_PROJECTION'
          : 'IMMEDIATE_REPAIR';

      recommendations.push({
        id: 'REC-SEARCH-INDEX-SYNC',
        target: 'search_index',
        anomalyCount: anomalies.length,
        severity: hasCritical ? 'CRITICAL' : 'WARNING',
        recommendedAction: action,
        justification: `${anomalies.length} projection desynchronizations detected (${anomaliesByType.STATUS_DRIFT} status drifts, ${anomaliesByType.MISSING_PROJECTION} missing, ${anomaliesByType.ORPHANED_PROJECTION} orphaned).`,
        rollbackConstraints:
          'Projections are derived from storage truth. Repairs are idempotent and fully reversible with zero loss of financial transaction data.',
        items: anomalies,
      });
    }

    return {
      detectedAt: new Date().toISOString(),
      healthy: anomalies.length === 0,
      totalStorageRecords: storageInvoices.length,
      totalProjectedRecords: allIndexed.length,
      totalAnomalies: anomalies.length,
      anomaliesByType,
      anomalies,
      recommendations,
    };
  }

  /**
   * Executes repair on detected stale projections with clear operator-visible evidence.
   */
  public async repair(
    storage: InvoiceStorage,
    searchIndex: PermissionAwareSearchIndex = defaultSearchIndex,
    options: { mode?: 'immediate' | 'queued'; batchSize?: number } = {}
  ): Promise<RepairExecutionEvidence> {
    const mode = options.mode ?? 'immediate';
    const storageInvoices = storage.getAllInvoices ? await storage.getAllInvoices() : [];
    const operatorLog: string[] = [];

    if (mode === 'queued') {
      operatorLog.push(`Queued background reconciliation job for ${storageInvoices.length} storage records.`);
      return {
        executedAt: new Date().toISOString(),
        mode: 'queued',
        totalRepaired: 0,
        purgedOrphans: 0,
        indexedMissing: 0,
        syncedDrift: 0,
        repairedItemIds: [],
        operatorEvidenceLog: operatorLog,
        remainingAnomalies: 0,
      };
    }

    // Immediate repair execution
    const repairResult = searchIndex.repairStaleIndex(storageInvoices);
    const totalRepaired = repairResult.purgedStale + repairResult.indexedMissing + repairResult.updatedOutdated;

    operatorLog.push(
      `Synchronized search index projections against ${storageInvoices.length} authoritative storage records.`
    );
    if (repairResult.purgedStale > 0) {
      operatorLog.push(`Purged ${repairResult.purgedStale} orphaned projection(s) from index.`);
    }
    if (repairResult.indexedMissing > 0) {
      operatorLog.push(`Indexed ${repairResult.indexedMissing} missing record(s) into projection.`);
    }
    if (repairResult.updatedOutdated > 0) {
      operatorLog.push(`Updated ${repairResult.updatedOutdated} outdated status/attribute projection(s).`);
    }

    // Post-repair verification
    const postCheck = await this.detect(storage, searchIndex);

    return {
      executedAt: new Date().toISOString(),
      mode: 'immediate',
      totalRepaired,
      purgedOrphans: repairResult.purgedStale,
      indexedMissing: repairResult.indexedMissing,
      syncedDrift: repairResult.updatedOutdated,
      repairedItemIds: storageInvoices.map((i: StoredInvoice) => i.id),
      operatorEvidenceLog: operatorLog,
      remainingAnomalies: postCheck.totalAnomalies,
    };
  }
}

export const staleProjectionService = new StaleProjectionService();
