import { env, type Env } from '../../../config/env.js';
import { prisma } from '../../../db/prisma.js';
import type { IBookingStrategy } from '../bookings.type.js';
import { NaiveBookingStrategy } from './naive.strategy.js';
import { OptimisticBookingStrategy } from './optimistic.strategy.js';
import { PessimisticBookingStrategy } from './pessimistic.strategy.js';

export type BookingStrategyOptions = {
  holdMinutes: number;
  raceDelayMs: number;
};

// Options default to the env values; tests pass their own, e.g. a race delay.
// The switch is exhaustive over the env enum, so adding a value without a case fails typecheck.
export function createBookingStrategy(
  name: Env['BOOKING_STRATEGY'],
  {
    holdMinutes = env.BOOKING_HOLD_MINUTES,
    raceDelayMs = env.BOOKING_RACE_DELAY_MS,
  }: Partial<BookingStrategyOptions> = {}
): IBookingStrategy {
  switch (name) {
    case 'naive':
      return new NaiveBookingStrategy(prisma, holdMinutes, raceDelayMs);
    case 'pessimistic':
      return new PessimisticBookingStrategy(prisma, holdMinutes, raceDelayMs);
    case 'optimistic':
      return new OptimisticBookingStrategy(prisma, holdMinutes, raceDelayMs);
  }
}
