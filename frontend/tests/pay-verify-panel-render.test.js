/**
 * PayVerifyPanel rendered contract (issue #165).
 *
 * Mounts the real component (inside its Boundary) and drives the form the way
 * a payer does, covering success, page-owned validation errors, retry focus,
 * duplicate-submit protection and a degraded verification dependency.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadBundle, installDom, getDom, render } = require('./support/a11y-harness');

installDom();

const React = require('react');
const { act } = React;
const bundle = loadBundle();
const { VERIFY_ERRORS, classifyVerifyError } = require('../lib/pay-verify-panel-contract');
const { PAY_FOCUS_IDS } = require('../lib/pay-status-a11y');

const VALID_HASH = 'b'.repeat(64);

async function mount(props) {
  return render(
    React.createElement(bundle.PayVerifyPanel, {
      txHash: VALID_HASH,
      verifying: false,
      error: null,
      onChange: () => {},
      onVerify: async () => true,
      ...props,
    })
  );
}

const input = (container) => container.querySelector(`#${PAY_FOCUS_IDS.verifyInput}`);
const errorText = (container) =>
  container.querySelector(`#${PAY_FOCUS_IDS.verifyError}`)?.textContent ?? null;

async function submit(container, { twice = false } = {}) {
  const dom = getDom();
  const form = container.querySelector('form');
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    if (twice) form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
}

test('success: a verified hash calls onVerify once and shows no error', async () => {
  let calls = 0;
  const { container, unmount } = await mount({ onVerify: async () => { calls += 1; return true; } });
  try {
    await submit(container);
    assert.equal(calls, 1);
    assert.equal(errorText(container), null);
    assert.equal(input(container).getAttribute('aria-invalid'), 'false');
  } finally {
    unmount();
  }
});

test('validation: the page-owned error is shown, linked to the input and marks it invalid', async () => {
  const { container, unmount } = await mount({ error: 'Transaction hash must be 64 hex characters' });
  try {
    assert.equal(errorText(container), 'Transaction hash must be 64 hex characters');
    assert.equal(input(container).getAttribute('aria-invalid'), 'true');
    assert.match(input(container).getAttribute('aria-describedby'), new RegExp(PAY_FOCUS_IDS.verifyError));
  } finally {
    unmount();
  }
});

test('retry: a failed verification returns focus to the hash input', async () => {
  const { container, unmount } = await mount({ onVerify: async () => false });
  try {
    const dom = getDom();
    dom.window.document.body.focus();
    await submit(container);
    assert.equal(dom.window.document.activeElement, input(container));
  } finally {
    unmount();
  }
});

test('retry: a second submit before the first settles does not call onVerify twice', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { container, unmount } = await mount({
    onVerify: () => {
      calls += 1;
      return gate;
    },
  });
  try {
    await submit(container, { twice: true });
    assert.equal(calls, 1);
    await act(async () => { release(true); });
  } finally {
    unmount();
  }
});

test('verifying: submit is ignored while the page reports a verification in flight', async () => {
  let calls = 0;
  const { container, unmount } = await mount({
    verifying: true,
    onVerify: async () => { calls += 1; return true; },
  });
  try {
    await submit(container);
    assert.equal(calls, 0);
  } finally {
    unmount();
  }
});

test('degraded dependency: a service outage thrown by onVerify is shown as unavailable and the form stays usable', async () => {
  const { container, unmount } = await mount({
    onVerify: async () => { throw new Error('fetch failed'); },
  });
  try {
    const dom = getDom();
    await submit(container);
    assert.equal(errorText(container), VERIFY_ERRORS.NETWORK);
    assert.equal(dom.window.document.activeElement, input(container));
    // The panel did not fall back to its Boundary error screen.
    assert.ok(container.querySelector('form'), 'form is still rendered');
  } finally {
    unmount();
  }
});

test('degraded dependency: a non-network throw is shown as not verified', async () => {
  const { container, unmount } = await mount({
    onVerify: async () => { throw new Error('Unexpected response'); },
  });
  try {
    await submit(container);
    assert.equal(errorText(container), VERIFY_ERRORS.VERIFY_FAILED);
  } finally {
    unmount();
  }
});

test('retry: editing the hash clears the panel-owned error', async () => {
  const { container, unmount } = await mount({
    onVerify: async () => { throw new Error('Horizon service timed out'); },
  });
  try {
    const dom = getDom();
    await submit(container);
    assert.equal(errorText(container), VERIFY_ERRORS.NETWORK);
    const field = input(container);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(field, 'c'.repeat(64));
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(errorText(container), null);
  } finally {
    unmount();
  }
});

test('classifyVerifyError: outage wordings from Node, browsers and Horizon map to NETWORK', () => {
  for (const message of [
    'fetch failed',
    'Failed to fetch',
    'Horizon service timed out',
    'Request timeout',
    'Service Unavailable',
    'connect ECONNREFUSED 127.0.0.1:3001',
    'read ECONNRESET',
    'getaddrinfo ENOTFOUND horizon-testnet.stellar.org',
    'Network Error',
  ]) {
    assert.equal(classifyVerifyError(new Error(message)), VERIFY_ERRORS.NETWORK, message);
  }
});

test('classifyVerifyError: hash rejections stay VERIFY_FAILED so the payer re-checks the hash', () => {
  for (const message of ['404 not found', 'Transaction not found', 'Memo mismatch', 'Amount too low']) {
    assert.equal(classifyVerifyError(new Error(message)), VERIFY_ERRORS.VERIFY_FAILED, message);
  }
});
