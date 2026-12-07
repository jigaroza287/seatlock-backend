import { env, type Env } from '../../../config/env.js';
import { prisma } from '../../../db/prisma.js';
import type { IBookingStrategy } from '../bookings.type.js';
import { NaiveBookingStrategy } from './naive.strategy.js';

// The switch is exhaustive over the env enum, so adding a value without a case fails typecheck.
export function createBookingStrategy(name: Env['BOOKING_STRATEGY']): IBookingStrategy {
  switch (name) {
    case 'naive':
      return new NaiveBookingStrategy(prisma, env.BOOKING_HOLD_MINUTES, env.BOOKING_RACE_DELAY_MS);
  }
}
