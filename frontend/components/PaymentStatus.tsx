'use client';

import { CheckCircle, XCircle, Clock } from 'lucide-react';
import { NETWORK_DISPLAY_NAME, getExplorerTransactionUrl } from '@/lib/stellar';
import { statusText } from '@/lib/a11y';
import {
  getStatusDisplayInfo,
  getStatusAccessibilityAttrs,
  shouldShowExplorerLink,
  type PaymentStatusIcon,
} from '@/lib/payment-status-contract';
import { Boundary } from './Boundary';

interface PaymentStatusProps {
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  txHash?: string;
  assetCode?: string;
  /** Removes the large card/icon treatment when embedded in payment details. */
  compact?: boolean;
}

const STATUS_ICONS: Record<PaymentStatusIcon, typeof CheckCircle> = {
  'check-circle': CheckCircle,
  'x-circle': XCircle,
  clock: Clock,
};

/*
 * Contract (issue #168), shared with lib/payment-status-contract.js:
 * - Title, colour, icon and terminal-state description come from
 *   STATUS_DISPLAY, so the component and its regression tests cannot drift.
 * - A status outside the known four (API drift, casing) renders the PENDING
 *   treatment: it never claims a payment succeeded. The shared sr-only
 *   wording still comes from `statusText`.
 * - Compact mode carries no live-region semantics; the full card is a polite
 *   atomic status region.
 * - The explorer link renders only for a non-blank string txHash.
 *
 * Both the colour and the icon are decorative, and `statusText` supplies the
 * wording so the dashboard badge and the pay-page dot say exactly the same
 * thing. Colours sit a step darker (green-700, yellow-800) to clear 4.5:1 on
 * white.
 */
function PaymentStatus({ status, txHash, compact = false }: PaymentStatusProps) {
  const statusInfo = getStatusDisplayInfo(status);
  const Icon = STATUS_ICONS[statusInfo.icon];
  const { label, description: sharedDescription } = statusText(status);
  const description = statusInfo.description ?? sharedDescription;
  const showExplorerLink = shouldShowExplorerLink(status, txHash);

  return (
    <div
      className={compact ? 'pay-status-compact text-center' : 'card text-center'}
      {...getStatusAccessibilityAttrs(compact)}
    >
      <div className="flex flex-col items-center gap-4">
        {!compact && <Icon className={`w-16 h-16 ${statusInfo.color}`} aria-hidden="true" />}

        <div>
          <h2 className={`text-2xl font-bold ${statusInfo.color}`}>
            {statusInfo.title}
          </h2>
          <p className="text-gray-700 mt-2">{description}</p>
          <p className="text-xs text-gray-600 mt-2">Network: {NETWORK_DISPLAY_NAME}</p>
          {/* Text equivalent for the icon and colour, in the shared wording. */}
          <p className="sr-only">Invoice status: {label}.</p>
        </div>

        {showExplorerLink && txHash && (
          <a
            href={getExplorerTransactionUrl(txHash.trim())}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-outline mt-4"
          >
            View on Stellar Explorer
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )}
      </div>
    </div>
  );
}

export default function BoundaryWrappedPaymentStatus(props: PaymentStatusProps) {
  return (
    <Boundary name="PaymentStatus" fallbackMessage="Failed to load payment status">
      <PaymentStatus {...props} />
    </Boundary>
  );
}
