export type KnownPaymentStatus = 'PAID' | 'EXPIRED' | 'CANCELLED' | 'PENDING';
export type PaymentStatusIcon = 'check-circle' | 'x-circle' | 'clock';

export interface StatusDisplay {
  readonly title: string;
  readonly color: string;
  readonly icon: PaymentStatusIcon;
  readonly description: string | null;
}

export declare const STATUS_DISPLAY: Readonly<Record<KnownPaymentStatus, StatusDisplay>>;
export declare const KNOWN_STATUSES: readonly KnownPaymentStatus[];

export function getStatusDisplayInfo(
  status: string | undefined | null
): StatusDisplay & { isUnknown: boolean };

export function getStatusAccessibilityAttrs(
  compact: boolean
): { role?: 'status'; 'aria-live'?: 'polite'; 'aria-atomic'?: 'true' };

export function shouldShowExplorerLink(status: unknown, txHash: unknown): boolean;
