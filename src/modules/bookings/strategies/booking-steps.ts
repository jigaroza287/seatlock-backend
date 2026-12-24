import { setTimeout } from 'node:timers/promises';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError } from '../../../shared/app-error.js';
import type { Booking, BookingStatus } from '../bookings.type.js';

// Steps every booking strategy shares. Each strategy runs them inside its own transaction and
// differs in how it reads (and later, writes) the seats.

export type Tx = Prisma.TransactionClient;
export type SeatAvailabilityRow = { seatId: string; isAvailable: boolean };

type ShowPriceRow = { priceMinor: number };
// $queryRaw's generic is an unchecked cast. status is safe to type: bookings_status_check limits it.
type BookingDbRow = { id: string; status: BookingStatus; totalMinor: number; createdAt: Date };
type ExpiresAtRow = { expiresAt: Date };

// Prisma's default interactive transaction timeout. The race delay is added on top of it.
export const BASE_TIMEOUT_MS = 5_000;

export async function readShowPrice(tx: Tx, showId: string): Promise<number> {
  const [show] = await tx.$queryRaw<ShowPriceRow[]>`
    SELECT price_minor AS "priceMinor"
    FROM shows
    WHERE id = ${showId}::uuid
  `;
  if (!show) {
    throw AppError.notFound('Show', `Could not find any show with id: ${showId}`);
  }
  return show.priceMinor;
}

// 400 for a seat that is not on the show, then 409 for a seat that is taken.
export function assertSeatsBookable(
  seats: readonly SeatAvailabilityRow[],
  seatIds: readonly string[]
): void {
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
}

// Widens the gap between the seat read and the write so concurrent requests overlap.
export async function waitForRace(raceDelayMs: number): Promise<void> {
  if (raceDelayMs > 0) {
    await setTimeout(raceDelayMs);
  }
}

export async function insertBooking(
  tx: Tx,
  showId: string,
  customerRef: string,
  totalMinor: number
): Promise<BookingDbRow> {
  const [booking] = await tx.$queryRaw<BookingDbRow[]>`
    INSERT INTO bookings (show_id, customer_ref, status, total_minor)
    VALUES (${showId}::uuid, ${customerRef}, 'pending', ${totalMinor})
    RETURNING
      id,
      status,
      total_minor AS "totalMinor",
      created_at  AS "createdAt"
  `;
  if (!booking) {
    throw new Error('Booking insert returned no row');
  }
  return booking;
}

// No availability check in WHERE: an unconditional write. Safe only when the caller holds the
// seat locks (pessimistic); without them (naive) this is the write that loses updates.
// now() is the transaction start time, so the race delay comes out of the hold.
export async function reserveSeats(
  tx: Tx,
  showId: string,
  seatIds: readonly string[],
  bookingId: string,
  holdMinutes: number
): Promise<Date> {
  const [held] = await tx.$queryRaw<ExpiresAtRow[]>`
    UPDATE show_seats
    SET
      status = 'reserved',
      booking_id = ${bookingId}::uuid,
      held_until = now() + make_interval(mins => ${holdMinutes}::int),
      updated_at = now()
    WHERE show_id = ${showId}::uuid
      AND seat_id = ANY(${seatIds}::uuid[])
    RETURNING held_until AS "expiresAt"
  `;
  if (!held) {
    throw new Error('Seat update returned no row');
  }
  return held.expiresAt;
}

export function toBooking(
  row: BookingDbRow,
  showId: string,
  seatIds: readonly string[],
  customerRef: string,
  expiresAt: Date
): Booking {
  return {
    id: row.id,
    showId,
    customerRef,
    status: row.status,
    totalMinor: row.totalMinor,
    seatIds: [...seatIds],
    expiresAt: expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}
