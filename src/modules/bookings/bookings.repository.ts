import { prisma } from '../../db/prisma.js';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../shared/app-error.js';
import { toAppError } from '../../shared/prisma-error.js';
import type { Booking, BookingStatus, IBookingRepository } from './bookings.type.js';

const withSeats = {
  showSeats: { select: { seatId: true, heldUntil: true }, orderBy: { seatId: 'asc' } },
} satisfies Prisma.BookingInclude;

type BookingWithSeatsRow = Prisma.BookingGetPayload<{ include: typeof withSeats }>;

// $queryRaw's generic is an unchecked cast. status is safe to type: bookings_status_check limits it.
type BookingDbRow = {
  id: string;
  showId: string;
  customerRef: string;
  status: BookingStatus;
  totalMinor: number;
  createdAt: Date;
};
type SeatHoldRow = { seatId: string; status: string; isHeld: boolean | null };

function toBooking(row: BookingWithSeatsRow): Booking {
  // bookings_status_check limits status to BookingStatus.
  const status = row.status as BookingStatus;
  // Every seat of a booking shares one held_until, so the first seat's is the booking's.
  const heldUntil = row.showSeats[0]?.heldUntil ?? null;

  return {
    id: row.id,
    showId: row.showId,
    customerRef: row.customerRef,
    status,
    totalMinor: row.totalMinor,
    seatIds: row.showSeats.map((seat) => seat.seatId),
    expiresAt: status === 'pending' && heldUntil ? heldUntil.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

// A cancelled booking has released its seats, so it has no seat ids and no hold deadline.
function toCancelledBooking(row: BookingDbRow): Booking {
  return {
    id: row.id,
    showId: row.showId,
    customerRef: row.customerRef,
    status: 'cancelled',
    totalMinor: row.totalMinor,
    seatIds: [],
    expiresAt: null,
    createdAt: row.createdAt.toISOString(),
  };
}

class BookingRepository implements IBookingRepository {
  constructor(private readonly db: PrismaClient) {}

  async findById(id: string): Promise<Booking | null> {
    const row = await this.db.booking.findUnique({ where: { id }, include: withSeats });
    return row === null ? null : toBooking(row);
  }

  // Lock order: the booking row, then its seats. Payment takes the same order, so a cancel and
  // a payment running at the same time wait for each other instead of deadlocking.
  // pending (hold still valid) or confirmed -> cancelled; its seats go back to available.
  // Idempotent: an already cancelled booking is returned as is, so a client retry gets 200.
  async cancel(id: string): Promise<Booking | null> {
    try {
      return await this.db.$transaction(async (tx) => {
        const [booking] = await tx.$queryRaw<BookingDbRow[]>`
          SELECT
            id,
            show_id      AS "showId",
            customer_ref AS "customerRef",
            status,
            total_minor  AS "totalMinor",
            created_at   AS "createdAt"
          FROM bookings
          WHERE id = ${id}::uuid
          FOR UPDATE
        `;
        if (!booking) {
          return null;
        }
        if (booking.status === 'cancelled') {
          return toCancelledBooking(booking);
        }
        if (booking.status === 'expired') {
          throw AppError.conflict('Booking', "Booking is expired and can't be cancelled");
        }

        // ORDER BY seat_id: concurrent transactions lock seats in the same order.
        const seats = await tx.$queryRaw<SeatHoldRow[]>`
          SELECT
            ss.seat_id AS "seatId",
            ss.status,
            ss.held_until >= now() AS "isHeld"
          FROM show_seats ss
          WHERE ss.booking_id = ${id}::uuid
          ORDER BY ss.seat_id
          FOR UPDATE
        `;

        // Nothing sets status = 'expired' yet, so a lapsed hold is still 'pending' here. Same rule
        // as paying: no seat held, or any hold passed, means the booking has expired.
        const isLapsed =
          seats.length === 0 ||
          seats.some((seat) => seat.status !== 'reserved' || seat.isHeld !== true);
        if (booking.status === 'pending' && isLapsed) {
          throw AppError.conflict('Booking', 'Booking hold has expired');
        }

        // The row is locked, so this update can't miss it.
        await tx.$executeRaw`
          UPDATE bookings
          SET
            status = 'cancelled',
            updated_at = now()
          WHERE id = ${id}::uuid
        `;

        // WHERE booking_id: a seat another booking has since taken is not this booking's to free.
        // version + 1: a status change is a write an optimistic strategy must see.
        await tx.$executeRaw`
          UPDATE show_seats
          SET
            status = 'available',
            booking_id = NULL,
            held_until = NULL,
            version = version + 1,
            updated_at = now()
          WHERE booking_id = ${id}::uuid
        `;

        return toCancelledBooking(booking);
      });
    } catch (error: unknown) {
      throw toAppError(error, 'Booking', 'update');
    }
  }
}

export const bookingRepository: IBookingRepository = new BookingRepository(prisma);
