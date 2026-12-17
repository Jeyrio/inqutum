# Pay-page component contracts

Issues #164, #165, #166 and #168 cover the four components a payer uses to pay,
verify, and collect proof. Each component's rules live in a plain-JS module
under `frontend/lib/` with a `.d.ts`, and the component imports that module. So
the unit tests and the shipped UI run the same code.

| Component | Contract module | Unit tests | Render tests |
|-----------|-----------------|------------|--------------|
| `PayProofPanel` | `lib/pay-proof-panel-contract.js` | `pay-proof-panel-contract*.test.js` | `pay-proof-panel-render.test.js` |
| `PayVerifyPanel` | `lib/pay-verify-panel-contract.js` | `pay-verify-panel-contract*.test.js` | `pay-verify-panel-render.test.js` |
| `PaymentButton` | `lib/payment-button-contract.js` | `payment-button*.test.js` | `payment-button-render.test.js` |
| `PaymentStatus` | `lib/payment-status-contract.js` | `payment-status-contract*.test.js` | `payment-status-render.test.js` |

The render tests mount the real components through `tests/support/a11y-harness.js`
(esbuild + jsdom). No component here accepts a secret key or signs anything.
Signing stays in Freighter, behind the existing `sendPayment` boundary.

## PayProofPanel (#164)

| Case | Behaviour |
|------|-----------|
| Success | Download / Email call `onDownload` / `onEmail` once. No alert. |
| Validation | Both actions need `status === 'PAID'`. Email also needs `customerEmail`. A button is disabled exactly when the contract would refuse. Messages: `PROOF_ERRORS.UNPAID`, `PROOF_ERRORS.NO_EMAIL`. |
| Failure | A synchronous throw or an async rejection from the handler shows an inline `role="alert"` and calls `onError(Error)`. It is never left uncaught. |
| Retry | Clicking again clears the previous error first. A click while an action is in flight is ignored (`aria-busy` on that button). |

Before this change, the buttons called the raw props directly, so the
error handling that existed in the component never ran.

## PayVerifyPanel (#165)

| Case | Behaviour |
|------|-----------|
| Success | Submit calls `onVerify` once. |
| Validation | Hash format and API rejections remain owned by the page (`error` prop), so wording is unchanged. The input gets `aria-invalid` and `aria-describedby` pointing at the error. |
| Retry | Any failure returns focus to the hash input. A second submit before the first settles is ignored, even before the page sets `verifying`. Editing the hash clears the panel's own error. |
| Degraded dependency | If `onVerify` throws or rejects, `classifyVerifyError` picks the message: `VERIFY_ERRORS.NETWORK` for outages (`fetch failed`, `Failed to fetch`, `timed out`, `timeout`, `unavailable`, `network`, `ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`), otherwise `VERIFY_ERRORS.VERIFY_FAILED`. The form stays usable, and the Boundary fallback is not shown. |

## PaymentButton (#166)

| Case | Behaviour |
|------|-----------|
| Validation | `validatePaymentRequest` runs before the wallet is touched. Failures call `onError` with the message, and `onStart` is not called. Non-`PENDING` invoices render a disabled button. |
| Retry | Two clicks in the same tick start one attempt (a synchronous ref guard, because `loading` only updates on the next render). A new attempt can start once the previous one has ended. |
| Degraded dependency | No Freighter → `WALLET_ERRORS.NOT_INSTALLED` plus the QR fallback. Access denied → `WALLET_ERRORS.ACCESS_DENIED`. |
| Failure | `classifyPaymentError` keeps the message from both `Error` objects and **string** rejections (Freighter's usual shape), and trims it. Blank or non-text errors fall back to "Try again". Trustline errors for non-XLM assets get the `<ASSET> trustline required` title in either shape. |

## PaymentStatus (#168)

| Case | Behaviour |
|------|-----------|
| Success | Title, colour, icon and terminal description come from `STATUS_DISPLAY`. |
| Degraded dependency | An unknown status (API drift) renders the PENDING treatment. It never shows "Payment Successful!". |
| Validation | The explorer link renders only for a non-blank string `txHash`, whatever the status. Surrounding whitespace is trimmed from the URL. A whitespace-only hash used to render a link to an empty transaction. |
| Accessibility | The full card is `role="status"`, `aria-live="polite"`, `aria-atomic="true"`. Compact mode has no live region and no icon. |
