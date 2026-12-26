import { Prisma, type PrismaClient } from '../../../generated/prisma/client.js';
import { toAppError } from '../../../shared/prisma-error.js';
import { isSeatAvailable } from '../../../shared/sql/seat-availability.js';
import { withRetry } from '../../../shared/with-retry.js';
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

const RETRIES = 3;

// Same flow as naive, but at SERIALIZABLE: Postgres detects the race and fails the loser with
// 40001. The retry runs on a new snapshot, sees the seat as reserved and gets 409.
export class SerializableBookingStrategy implements IBookingStrategy {
  constructor(
    private readonly db: PrismaClient,
    private readonly holdMinutes: number,
    private readonly raceDelayMs: number,
    private readonly onRetry?: () => void
  ) {}

  async book(showId: string, seatIds: readonly string[], customerRef: string): Promise<Booking> {
    try {
      return await withRetry(() => this.bookOnce(showId, seatIds, customerRef), {
        retries: RETRIES,
        onRetry: this.onRetry,
      });
    } catch (error: unknown) {
      // Also reached when the retries run out: 40001 and 40P01 become a 503.
      throw toAppError(error, 'Booking', 'create');
    }
  }

  // One attempt: one whole transaction.
  private bookOnce(
    showId: string,
    seatIds: readonly string[],
    customerRef: string
  ): Promise<Booking> {
    return this.db.$transaction(
      async (tx) => {
        const priceMinor = await readShowPrice(tx, showId);

        // Plain read, no FOR UPDATE: the isolation level catches a seat taken after this read.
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
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: BASE_TIMEOUT_MS + this.raceDelayMs,
      }
    );
  }
}
