/**
 * PaymentButton rendered contract (issue #166).
 *
 * Mounts the real button. `@/lib/stellar` is the harness stub, whose
 * `checkWalletConnection` reports no Freighter, so every started attempt ends
 * on the documented "not installed" recovery path without touching a wallet.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadBundle, installDom, getDom, render } = require('./support/a11y-harness');

installDom();

const React = require('react');
const { act } = React;
const bundle = loadBundle();
const { WALLET_ERRORS, classifyPaymentError } = require('../lib/payment-button-contract');

const DESTINATION = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

async function mount(props) {
  return render(
    React.createElement(bundle.PaymentButton, {
      destination: DESTINATION,
      amount: '25',
      memo: 'QT-PAY-166',
      ...props,
    })
  );
}

async function click(button, times = 1) {
  const dom = getDom();
  await act(async () => {
    for (let i = 0; i < times; i += 1) {
      button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    }
  });
  for (let turn = 0; turn < 3; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
    });
  }
}

test('retry: two clicks in the same tick start only one payment attempt', async () => {
  let starts = 0;
  const errors = [];
  const { container, unmount } = await mount({
    onStart: () => { starts += 1; },
    onError: (message) => errors.push(message),
  });
  try {
    await click(container.querySelector('button'), 2);
    assert.equal(starts, 1);
    assert.deepEqual(errors, [WALLET_ERRORS.NOT_INSTALLED]);
  } finally {
    unmount();
  }
});

test('retry: the button can start a new attempt once the previous one has ended', async () => {
  let starts = 0;
  const { container, unmount } = await mount({ onStart: () => { starts += 1; } });
  try {
    const button = container.querySelector('button');
    await click(button);
    await click(button);
    assert.equal(starts, 2);
    assert.equal(button.getAttribute('aria-busy'), 'false');
  } finally {
    unmount();
  }
});

test('validation: an invalid amount is reported without opening the wallet', async () => {
  let starts = 0;
  const errors = [];
  const { container, unmount } = await mount({
    amount: '-5',
    onStart: () => { starts += 1; },
    onError: (message) => errors.push(message),
  });
  try {
    await click(container.querySelector('button'));
    assert.equal(starts, 0);
    assert.deepEqual(errors, ['Payment amount must be a positive number']);
  } finally {
    unmount();
  }
});

test('validation: a non-pending invoice renders a disabled button', async () => {
  for (const invoiceStatus of ['PAID', 'EXPIRED', 'CANCELLED']) {
    const { container, unmount } = await mount({ invoiceStatus });
    try {
      assert.equal(container.querySelector('button').disabled, true, invoiceStatus);
    } finally {
      unmount();
    }
  }
});

test('degraded dependency: a missing wallet ends the attempt with the stable NOT_INSTALLED message', async () => {
  const errors = [];
  let successes = 0;
  const { container, unmount } = await mount({
    onSuccess: () => { successes += 1; },
    onError: (message) => errors.push(message),
  });
  try {
    await click(container.querySelector('button'));
    assert.deepEqual(errors, ['Freighter is not installed']);
    assert.equal(successes, 0);
  } finally {
    unmount();
  }
});

test('classifyPaymentError: string rejections from Freighter keep their message', () => {
  const c = classifyPaymentError('User declined access', 'XLM');
  assert.equal(c.title, 'Payment failed');
  assert.equal(c.description, 'User declined access');
  assert.equal(c.isTrustline, false);
});

test('classifyPaymentError: a string trustline rejection is classified as a trustline error', () => {
  const c = classifyPaymentError('op_no_trust: trustline missing', 'USDC');
  assert.equal(c.isTrustline, true);
  assert.equal(c.title, 'USDC trustline required');
  assert.equal(c.duration, 10000);
});

test('classifyPaymentError: blank or non-text errors fall back to "Try again"', () => {
  for (const error of [undefined, null, '', '   ', 42, {}, { message: 7 }, new Error('')]) {
    const c = classifyPaymentError(error, 'XLM');
    assert.equal(c.title, 'Payment failed');
    assert.equal(c.description, 'Try again');
  }
});

test('classifyPaymentError: Error messages are trimmed', () => {
  assert.equal(classifyPaymentError(new Error('  tx_bad_seq  ')).description, 'tx_bad_seq');
});
