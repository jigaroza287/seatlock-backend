import { describe, expect, it, vi } from 'vitest';
import { createBookingStrategy } from '../booking-strategy.factory.js';
import { NaiveBookingStrategy } from '../naive.strategy.js';
import { OptimisticBookingStrategy } from '../optimistic.strategy.js';
import { PessimisticBookingStrategy } from '../pessimistic.strategy.js';
import { SerializableBookingStrategy } from '../serializable.strategy.js';

// The factory passes the real Prisma client in; it is never called here.
vi.mock('../../../../db/prisma.js', () => ({ prisma: {} }));

describe('createBookingStrategy', () => {
  it('returns the naive strategy for "naive"', () => {
    expect(createBookingStrategy('naive')).toBeInstanceOf(NaiveBookingStrategy);
  });

  it('returns the pessimistic strategy for "pessimistic"', () => {
    expect(createBookingStrategy('pessimistic')).toBeInstanceOf(PessimisticBookingStrategy);
  });

  it('returns the optimistic strategy for "optimistic"', () => {
    expect(createBookingStrategy('optimistic')).toBeInstanceOf(OptimisticBookingStrategy);
  });

  it('returns the serializable strategy for "serializable"', () => {
    expect(createBookingStrategy('serializable')).toBeInstanceOf(SerializableBookingStrategy);
  });
});
