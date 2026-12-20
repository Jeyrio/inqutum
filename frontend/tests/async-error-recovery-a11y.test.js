'use strict';

/**
 * Accessibility: the async error-recovery announcement lifecycle (Issue #610).
 *
 * The per-reducer a11y suites (#446 api-status-banner, #494 pay-status, #157
 * api-error-state) cover each reducer in isolation, and all start from an
 * up -> down transition where the first failure is left to the role="alert"
 * banner. Two things they do not cover:
 *
 *   1. Recovery from a *config-error* origin. When the backend is already known
 *      down at load (a bad NEXT_PUBLIC_API_URL), `initialApiStatusAnnouncement`
 *      seeds failures=1, so the very first *manual* retry failure is attempt 2
 *      and must be spoken — unlike the up->down path where attempt 1 is silent.
 *   2. The announcement reducer driven together with the retry-state reducer as
 *      one end-to-end async recovery: a screen-reader user must hear each step
 *      and the retry affordance must be debounced so a double-press never
 *      double-announces or runs two in-flight retries.
 *
 * These are pure reducers (WCAG 2.1 SC 4.1.3 status messages), so this is a
 * deterministic, dependency-free verification of the accessible recovery path.
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  API_STATUS_COPY,
  initialApiStatusAnnouncement,
  nextApiStatusAnnouncement,
} = require('../lib/api-status-announcement');
const { nextApiErrorRetryState } = require('../lib/api-error-state-contract');

describe('Async error-recovery accessibility lifecycle (Issue #610)', () => {
  it('normal/recovery path: config-error down -> manual retries -> restored, each spoken correctly', () => {
    // Backend already known down at load: the banner shows it, nothing is spoken yet.
    let s = initialApiStatusAnnouncement(true);
    assert.equal(s.status, 'down');
    assert.equal(s.polite, '');
    assert.equal(s.failures, 1);

    // Manual retry begins — a polite "Checking" keeps the SR user informed.
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_STARTED', manual: true });
    assert.equal(s.polite, API_STATUS_COPY.checking);

    // First manual failure from a config-error origin is attempt 2 and IS spoken
    // (distinct from the up->down path, where the first failure is silent).
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_FAILED', manual: true });
    assert.equal(s.failures, 2);
    assert.equal(s.polite, API_STATUS_COPY.stillDown(2));

    s = nextApiStatusAnnouncement(s, { type: 'CHECK_STARTED', manual: true });
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_FAILED', manual: true });
    assert.equal(s.polite, API_STATUS_COPY.stillDown(3));

    // Recovery is always announced so the banner never vanishes silently.
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_SUCCEEDED', manual: true });
    assert.equal(s.status, 'up');
    assert.equal(s.failures, 0);
    assert.equal(s.polite, API_STATUS_COPY.restored);
  });

  it('retry path: the retry affordance is debounced so recovery never double-announces', () => {
    let retry = nextApiErrorRetryState(undefined, { type: 'RETRY_STARTED' });
    assert.equal(retry.retrying, true);

    // A second press while a retry is in flight is ignored (no duplicate state/announcement).
    const again = nextApiErrorRetryState(retry, { type: 'RETRY_STARTED' });
    assert.equal(again.retrying, true);
    assert.strictEqual(again, retry, 'an in-flight retry must not restart');

    retry = nextApiErrorRetryState(retry, { type: 'RETRY_SETTLED' });
    assert.equal(retry.retrying, false);
  });

  it('failure path: a success resets the counter so the next outage restarts at attempt 1', () => {
    let s = initialApiStatusAnnouncement(true); // failures: 1
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_SUCCEEDED', manual: true });
    assert.equal(s.failures, 0);

    // Next outage: first failure from an up state is left to the alert (silent),
    // and a following manual failure is attempt 2.
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_FAILED', manual: true });
    assert.equal(s.failures, 1);
    assert.equal(s.polite, '');
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_FAILED', manual: true });
    assert.equal(s.polite, API_STATUS_COPY.stillDown(2));
  });

  it('automatic checks during recovery stay silent, so background polling never chatters', () => {
    let s = initialApiStatusAnnouncement(true);
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_STARTED', manual: false });
    assert.equal(s.polite, '');
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_FAILED', manual: false });
    assert.equal(s.polite, '', 'automatic failures while down must not be announced');
    // But an automatic recovery is still announced.
    s = nextApiStatusAnnouncement(s, { type: 'CHECK_SUCCEEDED', manual: false });
    assert.equal(s.polite, API_STATUS_COPY.restored);
  });
});
