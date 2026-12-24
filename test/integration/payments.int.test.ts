import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma.js';
import { createBookingStrategy } from '../../src/modules/bookings/strategies/booking-strategy.factory.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import { paymentService } from '../../src/modules/payments/payments.service.js';

// The payment service with the real repository and mock provider against a real database.
// HTTP is covered by the route tests, so this calls the service directly.

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mockRef = /^mock_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const missingId = '019a0000-0000-7000-8000-000000000999';
const priceMinor = 50_000;

const strategy = createBookingStrategy('pessimistic');

describe('payments integration', () => {
  let showId: string;
  let seatIds: string[];
  let bookingId: string;

  function showSeats() {
    return prisma.showSeat.findMany({ where: { showId }, orderBy: { seatId: 'asc' } });
  }

  function bookingStatus() {
    return prisma.booking
      .findUniqueOrThrow({ where: { id: bookingId } })
      .then((booking) => booking.status);
  }

  // Parent rows are setup, not under test, so they go straight through Prisma.
  // The booking itself goes through the strategy, so its seats are reserved as in production.
  beforeEach(async () => {
    const event = await prisma.event.create({ data: eventInput });
    const venue = await prisma.venue.create({ data: { name: 'Venue 1', city: 'Pune' } });
    const screen = await prisma.screen.create({ data: { name: 'Screen 1', venueId: venue.id } });
    await prisma.seat.createMany({
      data: [1, 2].map((seatNumber) => ({
        screenId: screen.id,
        rowLabel: 'A',
        seatNumber,
        category: 'standard',
      })),
    });
    const seats = await prisma.seat.findMany({ where: { screenId: screen.id } });
    const show = await prisma.show.create({
      data: {
        eventId: event.id,
        screenId: screen.id,
        startsAt: new Date('2026-12-01T14:30:00.000Z'),
        endsAt: new Date('2026-12-01T16:00:00.000Z'),
        priceMinor,
      },
    });
    await prisma.showSeat.createMany({
      data: seats.map((seat) => ({ showId: show.id, seatId: seat.id })),
    });

    showId = show.id;
    seatIds = seats.map((seat) => seat.id);
    bookingId = (await strategy.book(showId, seatIds, 'alice')).id;
  });

  describe('paying a booking', () => {
    it('saves a succeeded payment, confirms the booking and books its seats', async () => {
      const payment = await paymentService.create(bookingId, { outcome: 'succeed' });

      expect(payment).toEqual({
        id: expect.stringMatching(uuidV7) as string,
        bookingId,
        amountMinor: priceMinor * 2,
        status: 'succeeded',
        provider: 'mock',
        providerRef: expect.stringMatching(mockRef) as string,
        createdAt: expect.any(String) as string,
        updatedAt: expect.any(String) as string,
      });
      await expect(
        prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })
      ).resolves.toMatchObject({
        status: 'succeeded',
        providerRef: payment.providerRef,
        amountMinor: priceMinor * 2,
      });

      await expect(bookingStatus()).resolves.toBe('confirmed');
      // version goes 0 to 1: the status change is visible to an optimistic strategy.
      for (const seat of await showSeats()) {
        expect(seat).toMatchObject({ status: 'booked', bookingId, heldUntil: null, version: 1 });
      }
    });

    it('saves a failed payment and leaves the booking and its seats on hold', async () => {
      const payment = await paymentService.create(bookingId, { outcome: 'fail' });

      expect(payment).toMatchObject({
        status: 'failed',
        providerRef: expect.stringMatching(mockRef) as string,
      });
      await expect(bookingStatus()).resolves.toBe('pending');
      for (const seat of await showSeats()) {
        expect(seat).toMatchObject({ status: 'reserved', bookingId, version: 0 });
        expect(seat.heldUntil).not.toBeNull();
      }
    });

    it('accepts a new payment after a failed one', async () => {
      await paymentService.create(bookingId, { outcome: 'fail' });

      const retry = await paymentService.create(bookingId, { outcome: 'succeed' });

      expect(retry.status).toBe('succeeded');
      await expect(prisma.payment.count({ where: { bookingId } })).resolves.toBe(2);
      await expect(bookingStatus()).resolves.toBe('confirmed');
    });
  });

  describe('refusing a payment', () => {
    it('throws 404 and saves nothing when the booking does not exist', async () => {
      await expect(paymentService.create(missingId, { outcome: 'succeed' })).rejects.toMatchObject({
        statusCode: 404,
        code: 'BOOKING_NOT_FOUND',
        message: `Could not find any booking with id: ${missingId}`,
      });
      await expect(prisma.payment.count()).resolves.toBe(0);
    });

    it('throws 409 when the booking is no longer pending', async () => {
      await paymentService.create(bookingId, { outcome: 'succeed' });

      await expect(paymentService.create(bookingId, { outcome: 'succeed' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'BOOKING_CONFLICT',
        message: 'Booking is confirmed, not pending',
      });
      await expect(prisma.payment.count()).resolves.toBe(1);
    });

    it('throws 409 and saves nothing when the hold has expired', async () => {
      await prisma.$executeRaw`
        UPDATE show_seats
        SET held_until = now() - interval '1 minute'
        WHERE booking_id = ${bookingId}::uuid
      `;

      await expect(paymentService.create(bookingId, { outcome: 'succeed' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'BOOKING_CONFLICT',
        message: 'Booking hold has expired',
      });
      await expect(prisma.payment.count()).resolves.toBe(0);
      await expect(bookingStatus()).resolves.toBe('pending');
    });

    // Stands in for a payment still waiting on an async provider.
    it('throws 409 when the booking already has a pending payment', async () => {
      await prisma.payment.create({ data: { bookingId, amountMinor: priceMinor * 2 } });

      await expect(paymentService.create(bookingId, { outcome: 'succeed' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYMENT_CONFLICT',
        message: 'This booking already has a pending or succeeded payment',
      });
      await expect(prisma.payment.count()).resolves.toBe(1);
      await expect(bookingStatus()).resolves.toBe('pending');
    });
  });

  // The loser waits on the booking's FOR UPDATE lock. Depending on timing it then finds a
  // pending payment (payments_booking_id_active_key) or a confirmed booking. Both are 409.
  it('lets exactly one of two concurrent payments for the same booking succeed', async () => {
    const results = await Promise.allSettled([
      paymentService.create(bookingId, { outcome: 'succeed' }),
      paymentService.create(bookingId, { outcome: 'succeed' }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      statusCode: 409,
      code: expect.stringMatching(/^(PAYMENT|BOOKING)_CONFLICT$/) as string,
    });

    await expect(prisma.payment.count({ where: { bookingId } })).resolves.toBe(1);
    await expect(bookingStatus()).resolves.toBe('confirmed');
  });

  // Raw inserts prove the constraints exist, whatever the service does.
  // Raw query failures surface as P2010; the message carries the constraint name.
  describe('constraints', () => {
    function violationOf(constraint: string) {
      return { code: 'P2010', message: expect.stringContaining(constraint) as string };
    }

    it('rejects an amount of zero', async () => {
      await expect(
        prisma.$executeRaw`
          INSERT INTO payments (booking_id, amount_minor) VALUES (${bookingId}::uuid, 0)
        `
      ).rejects.toMatchObject(violationOf('payments_amount_minor_positive_check'));
    });

    it('rejects an unknown status', async () => {
      await expect(
        prisma.$executeRaw`
          INSERT INTO payments (booking_id, amount_minor, status)
          VALUES (${bookingId}::uuid, 100, 'refunded')
        `
      ).rejects.toMatchObject(violationOf('payments_status_check'));
    });

    it('rejects a second active payment but allows any number of failed ones', async () => {
      await prisma.$executeRaw`
        INSERT INTO payments (booking_id, amount_minor, status)
        VALUES (${bookingId}::uuid, 100, 'failed'), (${bookingId}::uuid, 100, 'failed'),
               (${bookingId}::uuid, 100, 'succeeded')
      `;

      await expect(
        prisma.$executeRaw`
          INSERT INTO payments (booking_id, amount_minor) VALUES (${bookingId}::uuid, 100)
        `
      ).rejects.toMatchObject(violationOf('payments_booking_id_active_key'));
    });

    it('rejects a duplicate providerRef', async () => {
      await prisma.$executeRaw`
        INSERT INTO payments (booking_id, amount_minor, status, provider_ref)
        VALUES (${bookingId}::uuid, 100, 'failed', 'mock_same')
      `;

      await expect(
        prisma.$executeRaw`
          INSERT INTO payments (booking_id, amount_minor, status, provider_ref)
          VALUES (${bookingId}::uuid, 100, 'failed', 'mock_same')
        `
      ).rejects.toMatchObject(violationOf('payments_provider_ref_key'));
    });
  });
});
