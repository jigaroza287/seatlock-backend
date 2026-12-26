import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import { AppError } from '../app-error.js';
import { withRetry } from '../with-retry.js';

function dbError(originalCode: string) {
  return new Prisma.PrismaClientKnownRequestError('Database error', {
    code: 'P2010',
    clientVersion: 'test',
    meta: { driverAdapterError: { cause: { originalCode } } },
  });
}

describe('withRetry', () => {
  it('returns the result without retrying when the first attempt succeeds', async () => {
    const fn = vi.fn<() => Promise<string>>().mockResolvedValue('ok');
    const onRetry = vi.fn<() => void>();

    await expect(withRetry(fn, { retries: 3, onRetry })).resolves.toBe('ok');

    expect(fn).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each(['40001', '40P01'])('retries %s until an attempt succeeds', async (sqlState) => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(dbError(sqlState))
      .mockRejectedValueOnce(dbError(sqlState))
      .mockResolvedValue('ok');
    const onRetry = vi.fn<() => void>();

    await expect(withRetry(fn, { retries: 3, onRetry })).resolves.toBe('ok');

    expect(fn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('rethrows the last error unchanged when the retries run out', async () => {
    const lastError = dbError('40001');
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(dbError('40001'))
      .mockRejectedValueOnce(dbError('40001'))
      .mockRejectedValueOnce(dbError('40001'))
      .mockRejectedValue(lastError);
    const onRetry = vi.fn<() => void>();

    await expect(withRetry(fn, { retries: 3, onRetry })).rejects.toBe(lastError);

    // The first attempt plus 3 retries.
    expect(fn).toHaveBeenCalledTimes(4);
    expect(onRetry).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: 'an AppError', error: AppError.conflict('Booking', 'Seats not available') },
    { name: 'another database error', error: dbError('23505') },
  ])('never retries $name', async ({ error }) => {
    const fn = vi.fn<() => Promise<string>>().mockRejectedValue(error);

    await expect(withRetry(fn, { retries: 3 })).rejects.toBe(error);

    expect(fn).toHaveBeenCalledTimes(1);
  });
});
