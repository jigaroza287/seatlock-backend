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

// Row locks: the seat read takes FOR UPDATE, so concurrent requests for the same seat queue at
// the SELECT until the holder commits or rolls back. Same flow as naive otherwise.
export class PessimisticBookingStrategy implements IBookingStrategy {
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

          // FOR UPDATE locks the seat rows until commit. A waiter gets the row as committed by
          // the holder (Read Committed re-reads it after the wait), so it sees "reserved" and
          // gets 409. ORDER BY seat_id locks in one order, so overlapping bookings can't deadlock.
          const seats = await tx.$queryRaw<SeatAvailabilityRow[]>`
            SELECT
              ss.seat_id AS "seatId",
              ${isSeatAvailable} AS "isAvailable"
            FROM show_seats ss
            WHERE ss.show_id = ${showId}::uuid
              AND ss.seat_id = ANY(${seatIds}::uuid[])
            ORDER BY ss.seat_id
            FOR UPDATE
          `;
          assertSeatsBookable(seats, seatIds);

          // Kept to match naive. It no longer opens a race: everyone else waits at the SELECT.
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
