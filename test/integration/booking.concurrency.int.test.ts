import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma.js';
import type { Booking, IBookingStrategy } from '../../src/modules/bookings/bookings.type.js';
import { createBookingStrategy } from '../../src/modules/bookings/strategies/booking-strategy.factory.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import { AppError } from '../../src/shared/app-error.js';

// Concurrency harness: many customers race for one seat at the same moment.
// Each strategy gets one test that builds it with the factory and hands it to runRace.

const CALLS = 50;

// The delay holds every transaction of a pool wave between its read and its write together,
// so the race shows up on every run.
const RACE_DELAY_MS = 50;

// Pool note: the client has 10 connections (src/db/prisma.ts), so the 50 calls queue in
// 5 waves of about 60 ms each. That's about 300 ms of waiting, well under Prisma's 2 s
// maxWait, so no call fails with P2028 (could not start a transaction in time). More calls
// or a longer delay would need maxWait raised.

type RaceResult = { successes: Booking[]; conflicts: number };

function isConflict(reason: unknown): boolean {
  return reason instanceof AppError && reason.statusCode === 409;
}

describe('booking strategies under concurrency', () => {
  let showId: string;
  let seatId: string;

  // Parent rows are setup, not under test, so they go straight through Prisma.
  beforeEach(async () => {
    const event = await prisma.event.create({ data: eventInput });
    const venue = await prisma.venue.create({ data: { name: 'Venue 1', city: 'Pune' } });
    const screen = await prisma.screen.create({ data: { name: 'Screen 1', venueId: venue.id } });
    const seat = await prisma.seat.create({
      data: { screenId: screen.id, rowLabel: 'A', seatNumber: 1, category: 'standard' },
    });
    const show = await prisma.show.create({
      data: {
        eventId: event.id,
        screenId: screen.id,
        startsAt: new Date('2026-12-01T14:30:00.000Z'),
        endsAt: new Date('2026-12-01T16:00:00.000Z'),
        priceMinor: 50_000,
      },
    });
    await prisma.showSeat.create({ data: { showId: show.id, seatId: seat.id } });

    showId = show.id;
    seatId = seat.id;
  });

  // Fires CALLS bookings for the same seat at once, each with its own customerRef.
  // Every rejection must be a 409: a pool timeout (P2028) or any other error is a broken run,
  // not a correct rejection. Listing them, not just counting, puts the errors in the output.
  async function runRace(strategy: IBookingStrategy): Promise<RaceResult> {
    const results = await Promise.allSettled(
      Array.from({ length: CALLS }, (_, i) => strategy.book(showId, [seatId], `customer-${i}`))
    );

    const successes = results
      .filter((result): result is PromiseFulfilledResult<Booking> => result.status === 'fulfilled')
      .map((result) => result.value);
    const rejections = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result): unknown => result.reason);

    expect(rejections.filter((reason) => !isConflict(reason))).toEqual([]);

    return { successes, conflicts: rejections.length };
  }

  async function bookingIdsForShow(): Promise<Set<string>> {
    const bookings = await prisma.booking.findMany({ where: { showId }, select: { id: true } });
    return new Set(bookings.map((booking) => booking.id));
  }

  function findShowSeat() {
    return prisma.showSeat.findUniqueOrThrow({ where: { showId_seatId: { showId, seatId } } });
  }

  // Why about 10 successes: the pool has 10 connections, so only 10 transactions overlap.
  // All 10 read "free" during the delay, then overwrite one another. The next 40 start after
  // the first wave commits and read "reserved", so they get 409. The test asserts > 1, not
  // exactly 10, because the split can shift a little with timing.
  it(`naive: double-books one seat when ${CALLS} customers race for it`, async () => {
    const strategy = createBookingStrategy('naive', { raceDelayMs: RACE_DELAY_MS });

    const { successes, conflicts } = await runRace(strategy);

    expect(successes.length + conflicts).toBe(CALLS);
    // The bug: more than one customer was told the seat is theirs.
    expect(successes.length).toBeGreaterThan(1);

    // Every success left a booking row, all for the same single seat.
    await expect(bookingIdsForShow()).resolves.toEqual(
      new Set(successes.map((booking) => booking.id))
    );

    // Last writer wins: the seat points at one of the successful bookings. The others are
    // pending bookings with no seat, and their customers think they have one.
    const seat = await findShowSeat();
    expect(seat.status).toBe('reserved');
    expect(successes.map((booking) => booking.id)).toContain(seat.bookingId);
  });

  // The fix: FOR UPDATE makes the other 9 of the first wave wait at the seat read until the
  // winner commits. They then see "reserved" and get 409, as do the later waves.
  it(`pessimistic: books the seat exactly once when ${CALLS} customers race`, async () => {
    const strategy = createBookingStrategy('pessimistic', { raceDelayMs: RACE_DELAY_MS });

    const { successes, conflicts } = await runRace(strategy);

    expect(successes).toHaveLength(1);
    expect(conflicts).toBe(CALLS - 1);

    const [winner] = successes;
    await expect(bookingIdsForShow()).resolves.toEqual(new Set([winner?.id]));

    const seat = await findShowSeat();
    expect(seat).toMatchObject({ status: 'reserved', bookingId: winner?.id });
  });
});
