import { setTimeout } from 'node:timers/promises';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma.js';
import { bookingRepository } from '../../src/modules/bookings/bookings.repository.js';
import type { Booking, IBookingStrategy } from '../../src/modules/bookings/bookings.type.js';
import { createBookingStrategy } from '../../src/modules/bookings/strategies/booking-strategy.factory.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { AppError } from '../../src/shared/app-error.js';
import { toAppError } from '../../src/shared/prisma-error.js';
import { withRetry } from '../../src/shared/with-retry.js';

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
  // Every rejection must be a 409: a 503 (pool timeout, or retries used up) or any other error is
  // a broken run, not a correct rejection. Listing them, not just counting, puts the errors in the output.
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

  // No lock at the read: all 10 of the first wave read "free" at version 0. The first UPDATE wins;
  // the others wait for its commit, re-check the version, match no row and get 409.
  it(`optimistic: books the seat exactly once when ${CALLS} customers race`, async () => {
    const strategy = createBookingStrategy('optimistic', { raceDelayMs: RACE_DELAY_MS });

    const { successes, conflicts } = await runRace(strategy);

    expect(successes).toHaveLength(1);
    expect(conflicts).toBe(CALLS - 1);

    const [winner] = successes;
    await expect(bookingIdsForShow()).resolves.toEqual(new Set([winner?.id]));

    // version 1: exactly one write reached the seat.
    const seat = await findShowSeat();
    expect(seat).toMatchObject({ status: 'reserved', bookingId: winner?.id, version: 1 });
  });

  // Same reads and writes as naive. The first UPDATE wins; the other 9 of the first wave fail with
  // 40001, retry on a new snapshot, see "reserved" and get 409.
  it(`serializable: books the seat exactly once when ${CALLS} customers race`, async () => {
    let retries = 0;
    const strategy = createBookingStrategy('serializable', {
      raceDelayMs: RACE_DELAY_MS,
      onRetry: () => {
        retries += 1;
      },
    });

    const { successes, conflicts } = await runRace(strategy);

    // Kept for ADR-003, which compares the strategies.
    console.log(`serializable: ${retries} retries for ${CALLS} calls`);

    expect(successes).toHaveLength(1);
    expect(conflicts).toBe(CALLS - 1);
    // 0 would mean the calls never overlapped, so the test proved nothing.
    expect(retries).toBeGreaterThan(0);

    const [winner] = successes;
    await expect(bookingIdsForShow()).resolves.toEqual(new Set([winner?.id]));

    const seat = await findShowSeat();
    expect(seat).toMatchObject({ status: 'reserved', bookingId: winner?.id });
  });

  // Write skew: each transaction reads the row the other one writes. The inner one commits first,
  // so Postgres can only fail the outer one at its COMMIT, after all its statements succeeded.
  describe('40001 raised by COMMIT', () => {
    const serializable = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };

    async function renameShowSubjects(clash: boolean): Promise<void> {
      await prisma.$transaction(async (outer) => {
        await outer.venue.findMany();
        await outer.event.updateMany({ data: { title: 'Outer' } });

        if (clash) {
          await prisma.$transaction(async (inner) => {
            await inner.event.findMany();
            await inner.venue.updateMany({ data: { name: 'Inner' } });
          }, serializable);
        }
      }, serializable);
    }

    it('is mapped to a 503', async () => {
      const error: unknown = await renameShowSubjects(true).catch((err: unknown) => err);

      // Pins the shape: if Prisma starts wrapping COMMIT errors, this fails first.
      expect(error).toMatchObject({
        name: 'DriverAdapterError',
        cause: { originalCode: '40001' },
      });
      expect(toAppError(error, 'Booking', 'create')).toMatchObject({
        statusCode: 503,
        retryAfterSeconds: 1,
      });
    });

    it('is retried', async () => {
      let attempts = 0;

      await withRetry(
        () => {
          attempts += 1;
          return renameShowSubjects(attempts === 1);
        },
        { retries: 3 }
      );

      expect(attempts).toBe(2);
      await expect(prisma.event.findFirstOrThrow()).resolves.toMatchObject({ title: 'Outer' });
    });
  });

  describe('optimistic with several seats', () => {
    // Long enough for a second request to run fully inside the first one's read-to-write gap.
    const LONG_DELAY_MS = 500;

    let a1: string;
    let a2: string;
    let a3: string;

    beforeEach(async () => {
      const { screenId } = await prisma.show.findUniqueOrThrow({ where: { id: showId } });
      const extraIds: string[] = [];
      for (const seatNumber of [2, 3]) {
        const seat = await prisma.seat.create({
          data: { screenId, rowLabel: 'A', seatNumber, category: 'standard' },
        });
        await prisma.showSeat.create({ data: { showId, seatId: seat.id } });
        extraIds.push(seat.id);
      }
      // Sorted: the strategy handles seats in seat_id order.
      [a1 = '', a2 = '', a3 = ''] = [seatId, ...extraIds].sort();
    });

    function showSeat(id: string) {
      return prisma.showSeat.findUniqueOrThrow({
        where: { showId_seatId: { showId, seatId: id } },
      });
    }

    it('lists only the lost seat and rolls back the rest when bookings overlap', async () => {
      const slow = createBookingStrategy('optimistic', { raceDelayMs: LONG_DELAY_MS });
      const fast = createBookingStrategy('optimistic');

      // alice reads a1 and a2 as free, then bob takes a2 and a3 before she writes.
      const alice = slow.book(showId, [a1, a2], 'alice');
      const aliceRejects = expect(alice).rejects.toMatchObject({
        statusCode: 409,
        code: 'BOOKING_CONFLICT',
        message: `Seats not available: ${a2}`,
      });
      await setTimeout(LONG_DELAY_MS / 2);
      const bob = await fast.book(showId, [a2, a3], 'bob');
      await aliceRejects;

      // alice's UPDATE did match a1, so a free a1 proves the rollback.
      await expect(bookingIdsForShow()).resolves.toEqual(new Set([bob.id]));
      await expect(showSeat(a1)).resolves.toMatchObject({
        status: 'available',
        bookingId: null,
        version: 0,
      });
      await expect(showSeat(a2)).resolves.toMatchObject({ bookingId: bob.id });
      await expect(showSeat(a3)).resolves.toMatchObject({ bookingId: bob.id });
    });

    it('gives one 201 and one 409 when two bookings list the same seats in opposite order', async () => {
      const strategy = createBookingStrategy('optimistic', { raceDelayMs: RACE_DELAY_MS });

      const results = await Promise.allSettled([
        strategy.book(showId, [a1, a2], 'alice'),
        strategy.book(showId, [a2, a1], 'bob'),
      ]);

      const rejected = results.filter((result) => result.status === 'rejected');
      expect(rejected).toHaveLength(1);
      // The version check's message, not the deadlock one.
      expect(rejected[0]?.reason).toMatchObject({
        statusCode: 409,
        message: `Seats not available: ${a1}, ${a2}`,
      });
      await expect(bookingIdsForShow()).resolves.toHaveProperty('size', 1);
    });

    // The seat is available again by the time alice writes, so only the version check can stop her.
    it('rejects a seat that was booked and cancelled since the read', async () => {
      const slow = createBookingStrategy('optimistic', { raceDelayMs: LONG_DELAY_MS });
      const fast = createBookingStrategy('optimistic');

      const alice = slow.book(showId, [a1], 'alice');
      const aliceRejects = expect(alice).rejects.toMatchObject({
        statusCode: 409,
        message: `Seats not available: ${a1}`,
      });
      await setTimeout(LONG_DELAY_MS / 2);
      const bob = await fast.book(showId, [a1], 'bob');
      await bookingRepository.cancel(bob.id);
      await aliceRejects;

      await expect(showSeat(a1)).resolves.toMatchObject({ status: 'available', bookingId: null });
    });

    // Forces a real 40P01: another transaction holds a2 and asks for a1 while the booking holds a1
    // and waits for a2. The booking started waiting first, so Postgres' deadlock check (after 1 s)
    // runs in its session first and rolls it back.
    it('returns 503 when Postgres rolls the booking back to break a deadlock', async () => {
      const strategy = createBookingStrategy('optimistic');

      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT seat_id FROM show_seats
          WHERE show_id = ${showId}::uuid AND seat_id = ${a2}::uuid
          FOR UPDATE
        `;
        const bookingRejects = expect(
          strategy.book(showId, [a1, a2], 'alice')
        ).rejects.toMatchObject({
          statusCode: 503,
          code: 'SERVICE_UNAVAILABLE',
          retryAfterSeconds: 1,
        });
        // Time for the booking to lock a1 and start waiting for a2.
        await setTimeout(300);
        await tx.$queryRaw`
          SELECT seat_id FROM show_seats
          WHERE show_id = ${showId}::uuid AND seat_id = ${a1}::uuid
          FOR UPDATE
        `;
        await bookingRejects;
      });

      await expect(bookingIdsForShow()).resolves.toHaveProperty('size', 0);
      await expect(showSeat(a1)).resolves.toMatchObject({ status: 'available', version: 0 });
    });
  });
});
