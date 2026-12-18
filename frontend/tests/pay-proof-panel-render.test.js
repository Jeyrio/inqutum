/**
 * PayProofPanel rendered contract (issue #164).
 *
 * The pure rules live in lib/pay-proof-panel-contract.js and are covered by
 * pay-proof-panel-contract*.test.js. These tests mount the real component so
 * a regression in the wiring — e.g. a button calling the raw prop again and
 * bypassing the error handling — fails here.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadBundle, installDom, getDom, render } = require('./support/a11y-harness');

installDom();

const React = require('react');
const { act } = React;
const bundle = loadBundle();
const { PROOF_ERRORS } = require('../lib/pay-proof-panel-contract');

const PAID_INVOICE = {
  id: 'inv_proof_164',
  amount: 25,
  assetCode: 'XLM',
  status: 'PAID',
  memo: 'QT-PROOF-164',
  customerEmail: 'client@example.com',
  sellerPublicKey: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  paidAt: '2026-01-01T01:00:00.000Z',
  paymentTxHash: 'a'.repeat(64),
};

const noop = () => {};

async function mount(props) {
  return render(
    React.createElement(bundle.PayProofPanel, {
      invoice: PAID_INVOICE,
      onDownload: noop,
      onEmail: noop,
      ...props,
    })
  );
}

const downloadButton = (container) =>
  container.querySelector('button[aria-label="Download Payment Proof PDF"]');
const emailButton = (container) => container.querySelector('button[aria-label="Email proof"]');
const alertText = (container) => container.querySelector('[role="alert"]')?.textContent ?? null;

async function click(button) {
  const dom = getDom();
  await act(async () => {
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  // Let the async executor settle and commit its state.
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
}

test('success: download and email call their handlers once and show no error', async () => {
  let downloads = 0;
  let emails = 0;
  const { container, unmount } = await mount({
    onDownload: () => { downloads += 1; },
    onEmail: () => { emails += 1; },
  });
  try {
    await click(downloadButton(container));
    await click(emailButton(container));
    assert.equal(downloads, 1);
    assert.equal(emails, 1);
    assert.equal(alertText(container), null);
  } finally {
    unmount();
  }
});

test('failure: a synchronous throw from onDownload is shown inline and reported, not left uncaught', async () => {
  const reported = [];
  const { container, unmount } = await mount({
    onDownload: () => { throw new Error('Pop-up blocked'); },
    onError: (error) => reported.push(error),
  });
  try {
    await click(downloadButton(container));
    assert.match(alertText(container), /Pop-up blocked/);
    assert.equal(reported.length, 1);
    assert.ok(reported[0] instanceof Error);
  } finally {
    unmount();
  }
});

test('degraded dependency: an async rejection from onEmail is shown inline', async () => {
  const { container, unmount } = await mount({
    onEmail: async () => { throw new Error('Mail client unavailable'); },
  });
  try {
    await click(emailButton(container));
    assert.match(alertText(container), /Mail client unavailable/);
  } finally {
    unmount();
  }
});

test('retry: a successful retry clears the previous error', async () => {
  let fail = true;
  const { container, unmount } = await mount({
    onDownload: () => {
      if (fail) throw new Error('Temporary failure');
    },
  });
  try {
    await click(downloadButton(container));
    assert.match(alertText(container), /Temporary failure/);
    fail = false;
    await click(downloadButton(container));
    assert.equal(alertText(container), null);
  } finally {
    unmount();
  }
});

test('retry: a repeat click while the action is in flight does not run it twice', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { container, unmount } = await mount({
    onDownload: () => {
      calls += 1;
      return gate;
    },
  });
  try {
    const dom = getDom();
    const button = downloadButton(container);
    await act(async () => {
      button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(button.getAttribute('aria-busy'), 'true');
    await act(async () => {
      release();
      await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
    });
    assert.equal(button.getAttribute('aria-busy'), 'false');
    await click(button);
    // First click ran, the in-flight duplicate was dropped, the post-settle click ran.
    assert.equal(calls, 2);
  } finally {
    unmount();
  }
});

test('validation: email is disabled without a customer email and never calls onEmail', async () => {
  let emails = 0;
  const { container, unmount } = await mount({
    invoice: { ...PAID_INVOICE, customerEmail: undefined },
    onEmail: () => { emails += 1; },
  });
  try {
    const button = emailButton(container);
    assert.equal(button.disabled, true);
    await click(button);
    assert.equal(emails, 0);
  } finally {
    unmount();
  }
});

test('validation: proof actions are disabled for an unpaid invoice', async () => {
  const { container, unmount } = await mount({ invoice: { ...PAID_INVOICE, status: 'PENDING' } });
  try {
    assert.equal(downloadButton(container).disabled, true);
    assert.equal(emailButton(container).disabled, true);
  } finally {
    unmount();
  }
});

test('stable error codes: unpaid and missing-email messages are unchanged', () => {
  assert.equal(PROOF_ERRORS.UNPAID, 'Payment proof is available only after the invoice is paid');
  assert.equal(PROOF_ERRORS.NO_EMAIL, 'Client email is required to send proof');
});
