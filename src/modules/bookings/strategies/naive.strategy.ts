import { setTimeout } from 'node:timers/promises';
import type { PrismaClient } from '../../../generated/prisma/client.js';
import { AppError } from '../../../shared/app-error.js';
import { toAppError } from '../../../shared/prisma-error.js';
import { isSeatAvailable } from '../../../shared/sql/seat-availability.js';
import type { Booking, BookingStatus, IBookingStrategy } from '../bookings.type.js';

type ShowPriceRow = { priceMinor: number };
type SeatAvailabilityRow = { seatId: string; isAvailable: boolean };
// $queryRaw's generic is an unchecked cast. status is safe to type: bookings_status_check limits it.
type BookingDbRow = { id: string; status: BookingStatus; totalMinor: number; createdAt: Date };
type ExpiresAtRow = { expiresAt: Date };

// Prisma's default interactive transaction timeout. The race delay is added on top of it.
const BASE_TIMEOUT_MS = 5_000;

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
          const [show] = await tx.$queryRaw<ShowPriceRow[]>`
            SELECT price_minor AS "priceMinor"
            FROM shows
            WHERE id = ${showId}::uuid
          `;
          if (!show) {
            throw AppError.notFound('Show', `Could not find any show with id: ${showId}`);
          }

          // Plain read, no FOR UPDATE: another request can take these seats before the UPDATE.
          const seats = await tx.$queryRaw<SeatAvailabilityRow[]>`
            SELECT
              ss.seat_id AS "seatId",
              ${isSeatAvailable} AS "isAvailable"
            FROM show_seats ss
            WHERE ss.show_id = ${showId}::uuid
              AND ss.seat_id = ANY(${seatIds}::uuid[])
          `;

          const foundIds = new Set(seats.map((seat) => seat.seatId));
          const notOnShow = seatIds.filter((id) => !foundIds.has(id));
          if (notOnShow.length > 0) {
            throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request', [
              { field: 'seatIds', message: `Seats not on this show: ${notOnShow.join(', ')}` },
            ]);
          }

          const taken = seats.filter((seat) => !seat.isAvailable).map((seat) => seat.seatId);
          if (taken.length > 0) {
            throw AppError.conflict('Booking', `Seats not available: ${taken.join(', ')}`);
          }

          // Widens the gap between the read and the write so concurrent requests overlap.
          if (this.raceDelayMs > 0) {
            await setTimeout(this.raceDelayMs);
          }

          const [booking] = await tx.$queryRaw<BookingDbRow[]>`
            INSERT INTO bookings (show_id, customer_ref, status, total_minor)
            VALUES (${showId}::uuid, ${customerRef}, 'pending', ${show.priceMinor * seatIds.length})
            RETURNING
              id,
              status,
              total_minor AS "totalMinor",
              created_at  AS "createdAt"
          `;
          if (!booking) {
            throw new Error('Booking insert returned no row');
          }

          // No availability check in WHERE: this is the unconditional write that loses updates.
          // now() is the transaction start time, so the race delay comes out of the hold.
          const [held] = await tx.$queryRaw<ExpiresAtRow[]>`
            UPDATE show_seats
            SET
              status = 'reserved',
              booking_id = ${booking.id}::uuid,
              held_until = now() + make_interval(mins => ${this.holdMinutes}::int),
              updated_at = now()
            WHERE show_id = ${showId}::uuid
              AND seat_id = ANY(${seatIds}::uuid[])
            RETURNING held_until AS "expiresAt"
          `;
          if (!held) {
            throw new Error('Seat update returned no row');
          }

          return {
            id: booking.id,
            showId,
            customerRef,
            status: booking.status,
            totalMinor: booking.totalMinor,
            seatIds: [...seatIds],
            expiresAt: held.expiresAt.toISOString(),
            createdAt: booking.createdAt.toISOString(),
          };
        },
        { timeout: BASE_TIMEOUT_MS + this.raceDelayMs }
      );
    } catch (error: unknown) {
      throw toAppError(error, 'Booking', 'create');
    }
  }
}
