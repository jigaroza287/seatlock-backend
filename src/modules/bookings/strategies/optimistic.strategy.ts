import type { PrismaClient } from '../../../generated/prisma/client.js';
import { AppError } from '../../../shared/app-error.js';
import { toAppError } from '../../../shared/prisma-error.js';
import { isSeatAvailable } from '../../../shared/sql/seat-availability.js';
import type { Booking, IBookingStrategy } from '../bookings.type.js';
import {
  assertSeatsBookable,
  BASE_TIMEOUT_MS,
  insertBooking,
  readShowPrice,
  toBooking,
  waitForRace,
  type SeatAvailabilityRow,
  type Tx,
} from './booking-steps.js';

type SeatVersionRow = SeatAvailabilityRow & { version: number };
type ReservedSeatRow = { seatId: string; expiresAt: Date };

// Version check: the seat read takes no lock but remembers each seat's version, and the write
// only touches seats still at that version. A request that lost the race gets 409.
export class OptimisticBookingStrategy implements IBookingStrategy {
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

          // Plain read, no FOR UPDATE. ORDER BY sets the order the UPDATE below gets the seats in.
          const seats = await tx.$queryRaw<SeatVersionRow[]>`
            SELECT
              ss.seat_id AS "seatId",
              ss.version,
              ${isSeatAvailable} AS "isAvailable"
            FROM show_seats ss
            WHERE ss.show_id = ${showId}::uuid
              AND ss.seat_id = ANY(${seatIds}::uuid[])
            ORDER BY ss.seat_id
          `;
          assertSeatsBookable(seats, seatIds);

          await waitForRace(this.raceDelayMs);

          // Before the seats: show_seats_state_check needs a booking_id on a reserved seat.
          const booking = await insertBooking(tx, showId, customerRef, priceMinor * seatIds.length);
          const expiresAt = await this.reserveUnchangedSeats(tx, showId, seats, booking.id);

          return toBooking(booking, showId, seatIds, customerRef, expiresAt);
        },
        { timeout: BASE_TIMEOUT_MS + this.raceDelayMs }
      );
    } catch (error: unknown) {
      throw toAppError(error, 'Booking', 'create');
    }
  }

  // unnest pairs each seat with the version that was read, so one statement checks every seat.
  // isSeatAvailable stays in WHERE: it checks the hold on the database clock, and keeps the write
  // safe against a writer that doesn't bump version (naive, pessimistic).
  // Seats go in by seat_id so overlapping bookings normally lock them in the same order. SQL doesn't
  // guarantee that order; if two bookings still deadlock, toAppError turns 40P01 into a 503.
  private async reserveUnchangedSeats(
    tx: Tx,
    showId: string,
    seats: readonly SeatVersionRow[],
    bookingId: string
  ): Promise<Date> {
    const seatIds = seats.map((seat) => seat.seatId);
    const versions = seats.map((seat) => seat.version);

    const reserved = await tx.$queryRaw<ReservedSeatRow[]>`
      UPDATE show_seats AS ss
      SET
        status = 'reserved',
        booking_id = ${bookingId}::uuid,
        held_until = now() + make_interval(mins => ${this.holdMinutes}::int),
        version = ss.version + 1,
        updated_at = now()
      FROM unnest(${seatIds}::uuid[], ${versions}::int[]) AS expected(seat_id, version)
      WHERE ss.show_id = ${showId}::uuid
        AND ss.seat_id = expected.seat_id
        AND ss.version = expected.version
        AND ${isSeatAvailable}
      RETURNING
        ss.seat_id    AS "seatId",
        ss.held_until AS "expiresAt"
    `;

    // The throw rolls back the booking and any seats already updated. No retry: the seat changed
    // hands since the read. It may be free again (booked, then cancelled), but a 409 is still safe.
    if (reserved.length < seatIds.length) {
      const reservedIds = new Set(reserved.map((seat) => seat.seatId));
      const lost = seatIds.filter((id) => !reservedIds.has(id));
      throw AppError.conflict('Booking', `Seats not available: ${lost.join(', ')}`);
    }

    const [held] = reserved;
    if (!held) {
      throw new Error('Seat update returned no row');
    }
    return held.expiresAt;
  }
}
