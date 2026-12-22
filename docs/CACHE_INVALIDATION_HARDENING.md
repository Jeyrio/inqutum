# Bounded cache invalidation (#606)

`BoundedProjectionCache` is an in-process, size-bounded LRU used to back derived
projection reads. It guarantees that a cached value is only served when it still
matches the authoritative storage version, and bounds how long a value can be
served even if a writer forgets to invalidate it.

## API

```ts
new BoundedProjectionCache<K, V>(maxEntries)
new BoundedProjectionCache<K, V>({ maxEntries, maxAgeMs?, now? })

cache.get(key, currentVersion): V | undefined
cache.set(key, value, version): void
cache.getOrLoad(key, currentVersion, loader): Promise<V>
cache.invalidate(key): boolean
cache.invalidatePrefix(prefix): number
cache.invalidateAll(): void
cache.isStale(key, currentVersion): boolean
cache.inspectStale(currentVersions): StaleCacheEntry[]
cache.evictStale(currentVersions): StaleCacheEntry[]
```

The numeric constructor form is retained, so existing callers are unchanged.
`maxAgeMs` is an absolute TTL measured from insertion; `now` is injectable for
deterministic tests.

## Behaviour by path

- **Normal:** `get` serves a matching, unexpired entry and refreshes its LRU
  position. Entries past `maxAgeMs` are evicted and reported as a miss.
  `invalidate(key)` removes one entry; `invalidatePrefix(prefix)` removes every
  entry whose string form starts with the prefix (for example `seller:<id>:`),
  leaving other tenants/aggregates untouched.
- **Failure:** a loader rejection is propagated to every waiter and nothing is
  cached, so a failed load cannot poison later reads.
- **Retry:** because failures are not cached, a retry re-invokes the loader.
  Concurrent misses for the same key and version share a single in-flight load.
- **Authorization:** the cache is not an authorization boundary. Access control
  and tenant scoping must be enforced by the caller *before* a cached value is
  returned, and the authorization/tenant scope must be part of the cache key
  (for example `seller:<id>:...`). Prefix invalidation is scoped to that key
  prefix, so invalidating one seller cannot read through to another seller's
  projections. Never key an entry in a way that lets a caller from one scope
  observe another scope's value.

## Staleness without mutation

`inspectStale` returns read-only `{ key, version, storedAt, ageMs, reason }`
records with `reason` either `VERSION_MISMATCH` or `TTL_EXPIRED`. Callers that
run stale-projection detection can surface these as `STALE_CACHE_ENTRY`
findings. `evictStale` removes exactly those entries. Inspection never mutates
the cache, so operators can report invalidation gaps before repairing them.

## Edge cases and recovery

- **Invalidated in-flight load:** `invalidate`, `invalidatePrefix`, and
  `invalidateAll` cancel matching in-flight loads. The original caller still
  receives its value, but it cannot reinsert it into the cache. Unrelated keys
  are unaffected.
- **Capacity overflow:** the least-recently-used entry is evicted. Eviction is
  never a correctness event; the value is simply re-derived from storage.
- **Stale version:** a read with a version that differs from the recorded
  version evicts the entry and falls through to storage.
- **TTL safety net:** writes that bypass explicit invalidation are bounded by
  `maxAgeMs`; the entry is not served after the deadline.
- **Recovery / rollback:** the cache is entirely derived and holds no
  authoritative state. Rolling back is safe: clear the affected keys (or the
  whole cache) and let reads re-derive from storage; the worst case is an extra
  storage read. There is no compensating write and no financial state to undo.

## Migration

No persisted schema, API envelope, or wire contract changes. The cache stays an
in-process implementation detail; the detection/repair response shapes are
unchanged. Existing callers using `new BoundedProjectionCache(n)` keep the
previous (no-TTL) behaviour; TTL and prefix invalidation are opt-in.

## Verification

```sh
cd backend
node --import tsx --test tests/bounded-cache-invalidation.test.ts
node --import tsx --test tests/bounded-cache-invalidation-hardening.test.ts
```

The tests cover LRU bounds, TTL boundary/expiry, prefix-scoped (tenant)
invalidation, loader failure and retry, in-flight invalidation, stale reporting
and selective eviction, and invalid-bound rejection.
