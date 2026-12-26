import { setTimeout } from 'node:timers/promises';
import { isRetryable } from './prisma-error.js';

const MIN_DELAY_MS = 10;
const MAX_DELAY_MS = 50;

type RetryOptions = {
  // Extra attempts after the first one.
  retries: number;
  onRetry?: () => void;
};

// Random, so requests that failed together don't all come back at the same moment.
function jitterMs(): number {
  return MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS);
}

// fn must run a whole new transaction on each call: Postgres accepts no more statements in a
// transaction that failed. Only 40001 and 40P01 are retried; an AppError is final.
// Rethrows the last error unmapped, so the caller still passes it through toAppError.
export async function withRetry<T>(
  fn: () => Promise<T>,
  { retries, onRetry }: RetryOptions
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      if (attempt >= retries || !isRetryable(error)) {
        throw error;
      }
      onRetry?.();
      await setTimeout(jitterMs());
    }
  }
}
