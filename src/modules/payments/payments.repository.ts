import { prisma } from '../../db/prisma.js';
import type { PrismaClient, Payment as PaymentRow } from '../../generated/prisma/client.js';
import { AppError } from '../../shared/app-error.js';
import { toAppError } from '../../shared/prisma-error.js';
import type { BookingStatus } from '../bookings/bookings.type.js';
import type { ChargeResult, IPaymentRepository, Payment, PaymentStatus } from './payments.type.js';

// $queryRaw's generic is an unchecked cast. status is safe to type: bookings_status_check limits it.
type BookingLockRow = { status: BookingStatus; totalMinor: number };
// bool_and over no rows is NULL.
type HoldRow = { isHeld: boolean | null };

function toPayment(row: PaymentRow): Payment {
  return {
    id: row.id,
    bookingId: row.bookingId,
    amountMinor: row.amountMinor,
    // payments_status_check limits status to PaymentStatus.
    status: row.status as PaymentStatus,
    provider: row.provider,
    providerRef: row.providerRef,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Two short transactions instead of one: the service calls the provider between them, so no
// row lock or pool connection is held while the provider answers.
class PaymentRepository implements IPaymentRepository {
  constructor(private readonly db: PrismaClient) {}

  // The checks run under the booking row lock, so they can't go stale before the insert.
  // A second request for the same booking waits on FOR UPDATE, then hits
  // payments_booking_id_active_key (409) if this payment is still pending or succeeded.
  async createPending(bookingId: string, provider: string): Promise<Payment> {
    try {
      const row = await this.db.$transaction(async (tx) => {
        const [booking] = await tx.$queryRaw<BookingLockRow[]>`
          SELECT status, total_minor AS "totalMinor"
          FROM bookings
          WHERE id = ${bookingId}::uuid
          FOR UPDATE
        `;
        if (!booking) {
          throw AppError.notFound('Booking', `Could not find any booking with id: ${bookingId}`);
        }
        if (booking.status !== 'pending') {
          throw AppError.conflict('Booking', `Booking is ${booking.status}, not pending`);
        }

        // Complement of isSeatAvailable's expiry rule (held_until < now()).
        // No held seats at all (NULL) also counts as expired.
        const [hold] = await tx.$queryRaw<HoldRow[]>`
          SELECT bool_and(ss.status = 'reserved' AND ss.held_until >= now()) AS "isHeld"
          FROM show_seats ss
          WHERE ss.booking_id = ${bookingId}::uuid
        `;
        if (hold?.isHeld !== true) {
          throw AppError.conflict('Booking', 'Booking hold has expired');
        }

        return tx.payment.create({
          data: { bookingId, amountMinor: booking.totalMinor, provider },
        });
      });

      return toPayment(row);
    } catch (error: unknown) {
      throw toAppError(error, 'Payment', 'create');
    }
  }

  // On success, confirms the booking and books its seats in the same transaction as the payment
  // update, so a succeeded payment never sits next to a pending booking.
  // Not handled yet: the hold expiring during the charge. The mock answers at once; a real
  // provider needs a refund flow for that case.
  async complete(paymentId: string, result: ChargeResult): Promise<Payment> {
    try {
      const row = await this.db.$transaction(async (tx) => {
        const payment = await tx.payment.update({
          where: { id: paymentId },
          data: { status: result.status, providerRef: result.providerRef },
        });

        if (result.status === 'succeeded') {
          // Booking writes use raw SQL, so updated_at is set here (see schema.prisma).
          await tx.$executeRaw`
            UPDATE bookings
            SET
              status = 'confirmed',
              updated_at = now()
            WHERE id = ${payment.bookingId}::uuid
              AND status = 'pending'
          `;
          // version + 1: a status change is a write an optimistic strategy must see.
          await tx.$executeRaw`
            UPDATE show_seats
            SET
              status = 'booked',
              held_until = NULL,
              version = version + 1,
              updated_at = now()
            WHERE booking_id = ${payment.bookingId}::uuid
              AND status = 'reserved'
          `;
        }

        return payment;
      });

      return toPayment(row);
    } catch (error: unknown) {
      throw toAppError(error, 'Payment', 'update');
    }
  }
}

export const paymentRepository: IPaymentRepository = new PaymentRepository(prisma);
