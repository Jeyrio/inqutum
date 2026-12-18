/**
 * PaymentStatus rendered contract (issue #168).
 *
 * Mounts the real component and checks that what it renders is driven by
 * lib/payment-status-contract.js: titles, live-region semantics, the
 * safe fallback for unknown statuses, and the explorer-link guard.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadBundle, installDom, render } = require('./support/a11y-harness');

installDom();

const React = require('react');
const bundle = loadBundle();
const { STATUS_DISPLAY, KNOWN_STATUSES } = require('../lib/payment-status-contract');

const TX_HASH = 'd'.repeat(64);

async function mount(props) {
  return render(React.createElement(bundle.PaymentStatus, { status: 'PENDING', ...props }));
}

const heading = (container) => container.querySelector('h2')?.textContent ?? null;
const explorerLink = (container) => container.querySelector('a[href*="/tx/"]');

test('success: every known status renders the contract title and colour', async () => {
  for (const status of KNOWN_STATUSES) {
    const { container, unmount } = await mount({ status });
    try {
      assert.equal(heading(container), STATUS_DISPLAY[status].title, status);
      assert.ok(container.querySelector('h2').className.includes(STATUS_DISPLAY[status].color), status);
    } finally {
      unmount();
    }
  }
});

test('success: a PAID status with a hash links to the explorer in a new tab', async () => {
  const { container, unmount } = await mount({ status: 'PAID', txHash: TX_HASH });
  try {
    const link = explorerLink(container);
    assert.ok(link, 'explorer link rendered');
    assert.ok(link.getAttribute('href').endsWith(`/tx/${TX_HASH}`));
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  } finally {
    unmount();
  }
});

test('validation: a blank or whitespace txHash renders no explorer link', async () => {
  for (const txHash of [undefined, '', '   ']) {
    const { container, unmount } = await mount({ status: 'PAID', txHash });
    try {
      assert.equal(explorerLink(container), null, JSON.stringify(txHash));
    } finally {
      unmount();
    }
  }
});

test('validation: surrounding whitespace is trimmed from the explorer URL', async () => {
  const { container, unmount } = await mount({ status: 'PAID', txHash: `  ${TX_HASH}\n` });
  try {
    assert.ok(explorerLink(container).getAttribute('href').endsWith(`/tx/${TX_HASH}`));
  } finally {
    unmount();
  }
});

test('degraded dependency: an unknown status from API drift never claims the payment succeeded', async () => {
  const { container, unmount } = await mount({ status: 'REFUNDED' });
  try {
    assert.equal(heading(container), STATUS_DISPLAY.PENDING.title);
    assert.notEqual(heading(container), STATUS_DISPLAY.PAID.title);
  } finally {
    unmount();
  }
});

test('accessibility: the full card is a polite atomic status region', async () => {
  const { container, unmount } = await mount({ status: 'PAID' });
  try {
    const region = container.firstElementChild;
    assert.equal(region.getAttribute('role'), 'status');
    assert.equal(region.getAttribute('aria-live'), 'polite');
    assert.equal(region.getAttribute('aria-atomic'), 'true');
    assert.ok(container.querySelector('svg[aria-hidden="true"]'), 'decorative icon rendered');
  } finally {
    unmount();
  }
});

test('accessibility: compact mode has no live region and no icon', async () => {
  const { container, unmount } = await mount({ status: 'PAID', compact: true });
  try {
    const region = container.firstElementChild;
    assert.equal(region.getAttribute('role'), null);
    assert.equal(region.getAttribute('aria-live'), null);
    assert.equal(container.querySelector('svg'), null);
  } finally {
    unmount();
  }
});

test('terminal statuses render their contract description', async () => {
  for (const status of ['EXPIRED', 'CANCELLED']) {
    const { container, unmount } = await mount({ status });
    try {
      assert.ok(container.textContent.includes(STATUS_DISPLAY[status].description), status);
    } finally {
      unmount();
    }
  }
});
