import type { PrismaClient } from '../../../generated/prisma/client.js';
import { toAppError } from '../../../shared/prisma-error.js';
import { isSeatAvailable } from '../../../shared/sql/seat-availability.js';
import type { Booking, IBookingStrategy } from '../bookings.type.js';
import {
  assertSeatsBookable,
  BASE_TIMEOUT_MS,
  insertBooking,
  readShowPrice,
  reserveSeats,
  toBooking,
  waitForRace,
  type SeatAvailabilityRow,
} from './booking-steps.js';

// Deliberately unprotected: reads seat status, then writes, with no lock or version check.
// The concurrency harness uses it to prove the double booking that the other strategies fix.
export class NaiveBookingStrategy implements IBookingStrategy {
  constructor(
    private readonly db: PrismaClient,
    private readonly holdMinutes: number,
    private readonly raceDelayMs: number
  ) {}

  async book(showId: string, seatIds: readonly string[], customerRef: string): Promise<Booking> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          const priceMinor = await readShowPrice(tx, showId);

          // Plain read, no FOR UPDATE: another request can take these seats before the UPDATE.
          const seats = await tx.$queryRaw<SeatAvailabilityRow[]>`
            SELECT
              ss.seat_id AS "seatId",
              ${isSeatAvailable} AS "isAvailable"
            FROM show_seats ss
            WHERE ss.show_id = ${showId}::uuid
              AND ss.seat_id = ANY(${seatIds}::uuid[])
          `;
          assertSeatsBookable(seats, seatIds);

          await waitForRace(this.raceDelayMs);

          const booking = await insertBooking(tx, showId, customerRef, priceMinor * seatIds.length);
          const expiresAt = await reserveSeats(tx, showId, seatIds, booking.id, this.holdMinutes);

          return toBooking(booking, showId, seatIds, customerRef, expiresAt);
        },
        { timeout: BASE_TIMEOUT_MS + this.raceDelayMs }
      );
    } catch (error: unknown) {
      throw toAppError(error, 'Booking', 'create');
    }
  }
}
