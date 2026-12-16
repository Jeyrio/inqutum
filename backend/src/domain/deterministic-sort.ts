/**
 * Deterministic sorting helpers for status and event lists (#482).
 *
 * Guarantees a total order across repeated queries and retries even when
 * multiple records share identical timestamps or status values by always
 * breaking ties on a unique record identifier (`id`).
 */

export type SortDirection = 'asc' | 'desc';

export class DeterministicSortError extends Error {
  readonly code = 'INVALID_SORT_OPTIONS';
  readonly httpStatus = 400;

  constructor(message: string) {
    super(message);
    this.name = 'DeterministicSortError';
  }
}

export interface TimestampedRecord {
  id: string;
  timestamp?: string | Date;
  createdAt?: string | Date;
  updatedAt?: string | Date;
}

export interface StatusRecord extends TimestampedRecord {
  status: string;
}

function toEpochMs(value: string | Date | undefined): number {
  if (value === undefined) return 0;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new DeterministicSortError(`Invalid timestamp value for deterministic sort: ${String(value)}`);
  }
  return Math.trunc(ms);
}

export function validateSortDirection(direction: string | undefined): SortDirection {
  if (direction === undefined) return 'desc';
  if (direction !== 'asc' && direction !== 'desc') {
    throw new DeterministicSortError(`Invalid sort direction "${direction}"; expected "asc" or "desc"`);
  }
  return direction;
}

/**
 * Total-order comparator on `(timestamp, id)`.
 * Never returns 0 unless both `timestamp` (to ms precision) and `id` match.
 */
export function compareByTimestampAndId(
  a: { id: string; timestamp: string | Date },
  b: { id: string; timestamp: string | Date },
  direction: SortDirection = 'desc'
): number {
  const dir = validateSortDirection(direction);
  const msA = toEpochMs(a.timestamp);
  const msB = toEpochMs(b.timestamp);
  if (msA !== msB) {
    return dir === 'desc' ? msB - msA : msA - msB;
  }
  if (a.id === b.id) return 0;
  return dir === 'desc' ? (b.id < a.id ? -1 : 1) : (a.id < b.id ? -1 : 1);
}

/**
 * Deterministically sort an event list by `(timestamp, id)`.
 * Returns a new array without mutating the input.
 */
export function sortEventList<T extends TimestampedRecord>(
  events: readonly T[],
  direction: SortDirection = 'desc'
): T[] {
  const dir = validateSortDirection(direction);
  for (const item of events) {
    toEpochMs(item.timestamp ?? item.createdAt ?? (0 as unknown as string));
  }
  return [...events].sort((a, b) =>
    compareByTimestampAndId(
      { id: a.id, timestamp: a.timestamp ?? a.createdAt ?? (0 as unknown as string) },
      { id: b.id, timestamp: b.timestamp ?? b.createdAt ?? (0 as unknown as string) },
      dir
    )
  );
}

/**
 * Deterministically sort a status list.
 * When `statusPriority` is provided, items are ordered by priority first,
 * then by `(updatedAt ?? createdAt ?? timestamp, id)`.
 */
export function sortStatusList<T extends StatusRecord>(
  items: readonly T[],
  options: {
    direction?: SortDirection;
    statusPriority?: Record<string, number>;
  } = {}
): T[] {
  const dir = validateSortDirection(options.direction);
  const priority = options.statusPriority;
  for (const item of items) {
    toEpochMs(item.updatedAt ?? item.createdAt ?? item.timestamp ?? new Date(0));
  }
  return [...items].sort((a, b) => {
    if (priority) {
      const pa = priority[a.status] ?? Number.MAX_SAFE_INTEGER;
      const pb = priority[b.status] ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
    }
    const tsA = a.updatedAt ?? a.createdAt ?? a.timestamp ?? new Date(0);
    const tsB = b.updatedAt ?? b.createdAt ?? b.timestamp ?? new Date(0);
    return compareByTimestampAndId({ id: a.id, timestamp: tsA }, { id: b.id, timestamp: tsB }, dir);
  });
}
