import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoundedProjectionCache } from '../src/ops/stale-projections.service.ts';

/** A cache whose clock advances only when the test says so. */
function clockedCache(maxEntries: number, maxAgeMs: number) {
  const state = { now: 0 };
  const cache = new BoundedProjectionCache<string, string>({
    maxEntries,
    maxAgeMs,
    now: () => state.now,
  });
  return { cache, state };
}

describe('bounded cache invalidation hardening (#606)', () => {
  it('serves fresh entries and expires them at the TTL boundary (normal path)', () => {
    const { cache, state } = clockedCache(2, 100);
    cache.set('invoice:1', 'paid', 1);

    state.now = 50;
    assert.equal(cache.get('invoice:1', 1), 'paid');
    assert.equal(cache.isStale('invoice:1', 1), false);

    // The TTL is inclusive at the boundary and exclusive beyond it.
    state.now = 100;
    assert.equal(cache.get('invoice:1', 1), 'paid');
    state.now = 101;
    assert.equal(cache.isStale('invoice:1', 1), true, 'entry past the TTL is reported stale');
    assert.equal(cache.get('invoice:1', 1), undefined, 'expired entries are never served');
    assert.equal(cache.size, 0, 'expired entry is evicted on read');
  });

  it('keeps the hard LRU bound when TTL is enabled', () => {
    const { cache } = clockedCache(2, 1_000);
    cache.set('a', '1', 1);
    cache.set('b', '2', 1);
    assert.equal(cache.get('a', 1), '1'); // a is now most-recently-used
    cache.set('c', '3', 1); // evicts b
    assert.equal(cache.get('b', 1), undefined);
    assert.equal(cache.size, 2);
  });

  it('invalidates only the targeted authorization/tenant prefix', () => {
    const cache = new BoundedProjectionCache<string, string>(10);
    cache.set('seller:alice:invoices', 'alice-list', 1);
    cache.set('seller:alice:stats', 'alice-stats', 1);
    cache.set('seller:bob:invoices', 'bob-list', 1);

    assert.equal(cache.invalidatePrefix('seller:alice:'), 2, 'only alice entries are removed');
    assert.equal(cache.get('seller:alice:invoices', 1), undefined);
    assert.equal(cache.get('seller:alice:stats', 1), undefined);
    assert.equal(
      cache.get('seller:bob:invoices', 1),
      'bob-list',
      'another tenant projection must not be invalidated'
    );
    assert.equal(cache.size, 1);
    assert.equal(cache.invalidatePrefix('seller:nobody:'), 0);
  });

  it('does not resurrect an invalidated in-flight load but lets unrelated loads cache (retry path)', async () => {
    const cache = new BoundedProjectionCache<string, string>(10);
    const releases: Record<string, (value: string) => void> = {};

    const staleLoad = cache.getOrLoad(
      'seller:alice:invoices',
      1,
      () => new Promise<string>((resolve) => { releases.alice = resolve; })
    );
    const unrelatedLoad = cache.getOrLoad(
      'seller:bob:invoices',
      1,
      () => new Promise<string>((resolve) => { releases.bob = resolve; })
    );
    await Promise.resolve(); // let both loaders start

    assert.equal(cache.invalidatePrefix('seller:alice:'), 0, 'nothing cached yet');

    releases.alice('outdated');
    releases.bob('fresh-bob');
    assert.equal(await staleLoad, 'outdated', 'the original caller still gets its value');
    assert.equal(await unrelatedLoad, 'fresh-bob');

    assert.equal(
      cache.get('seller:alice:invoices', 1),
      undefined,
      'an invalidated in-flight load must not reinsert'
    );
    assert.equal(
      cache.get('seller:bob:invoices', 1),
      'fresh-bob',
      'unrelated in-flight loads are unaffected by a prefix invalidation'
    );
  });

  it('does not cache loader failures so a retry succeeds (failure path)', async () => {
    const { cache } = clockedCache(2, 1_000);
    let attempts = 0;

    await assert.rejects(
      cache.getOrLoad('invoice:1', 1, async () => {
        attempts++;
        throw new Error('storage unavailable');
      }),
      /storage unavailable/
    );
    assert.equal(cache.get('invoice:1', 1), undefined, 'a failure is never cached');

    assert.equal(
      await cache.getOrLoad('invoice:1', 1, async () => {
        attempts++;
        return 'recovered';
      }),
      'recovered'
    );
    assert.equal(attempts, 2);
    assert.equal(cache.get('invoice:1', 1), 'recovered');
  });

  it('reports version and TTL staleness without mutating, then evicts only stale entries', () => {
    const { cache, state } = clockedCache(10, 100);
    cache.set('invoice:stale-version', 'v1', 1);
    cache.set('invoice:expired', 'v2', 2);
    state.now = 50;
    cache.set('invoice:fresh', 'v3', 3);
    state.now = 101;

    const authoritative = new Map([
      ['invoice:stale-version', 2],
      ['invoice:expired', 2],
      ['invoice:fresh', 3],
    ]);
    const stale = cache.inspectStale(authoritative);
    const byKey = new Map(stale.map((entry) => [entry.key, entry.reason]));
    assert.equal(byKey.get('invoice:stale-version'), 'VERSION_MISMATCH');
    assert.equal(byKey.get('invoice:expired'), 'TTL_EXPIRED');
    assert.equal(byKey.has('invoice:fresh'), false);
    assert.equal(cache.size, 3, 'inspection is read-only');

    assert.equal(cache.evictStale(authoritative).length, 2);
    assert.equal(cache.size, 1);
    assert.equal(cache.get('invoice:fresh', 3), 'v3');
  });

  it('rejects invalid bounds', () => {
    assert.throws(() => new BoundedProjectionCache(0), RangeError);
    assert.throws(() => new BoundedProjectionCache({ maxEntries: 1, maxAgeMs: 0 }), RangeError);
    assert.throws(() => new BoundedProjectionCache({ maxEntries: 1, maxAgeMs: -5 }), RangeError);
    assert.throws(() => new BoundedProjectionCache({ maxEntries: 1, maxAgeMs: Number.NaN }), RangeError);
  });
});
