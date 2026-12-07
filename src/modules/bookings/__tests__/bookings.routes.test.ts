import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../../app.js';
import { AppError } from '../../../shared/app-error.js';
import type { IBookingStrategy } from '../bookings.type.js';
import { booking, bookingInput, showId } from './bookings.fixtures.js';

// Replace the strategy so routes, controller, service and middleware run without a database.
// vi.hoisted lets the vi.mock factory, which runs before imports, use this mock.
const { strategy } = vi.hoisted(() => ({
  strategy: { book: vi.fn<IBookingStrategy['book']>() },
}));
vi.mock('../strategies/booking-strategy.factory.js', () => ({
  createBookingStrategy: () => strategy,
}));
// app.ts also loads the other modules' repositories; stop them creating a real Prisma client.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

const bookingsUrl = `/api/shows/${showId}/bookings`;
const [seatA = '', seatB = ''] = bookingInput.seatIds;

describe('bookings routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('POST /api/shows/:showId/bookings', () => {
    it('returns 201 with the booking and no Location header', async () => {
      strategy.book.mockResolvedValue(booking);

      const res = await request(app).post(bookingsUrl).send(bookingInput);

      expect(res.status).toBe(201);
      expect(res.headers['location']).toBeUndefined();
      expect(res.body).toEqual({ data: booking });
      expect(strategy.book).toHaveBeenCalledWith(
        showId,
        bookingInput.seatIds,
        bookingInput.customerRef
      );
    });

    it('returns 400 when the show id is not a UUID', async () => {
      const res = await request(app).post('/api/shows/abc/bookings').send(bookingInput);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(strategy.book).not.toHaveBeenCalled();
    });

    it.each([
      { reason: 'the body is empty', body: {} },
      { reason: 'seatIds is empty', body: { ...bookingInput, seatIds: [] } },
      { reason: 'seatIds has duplicates', body: { ...bookingInput, seatIds: [seatA, seatA] } },
      { reason: 'customerRef is blank', body: { ...bookingInput, customerRef: ' ' } },
      { reason: 'the body has a status', body: { ...bookingInput, status: 'confirmed' } },
    ])('returns 400 when $reason', async ({ body }) => {
      const res = await request(app).post(bookingsUrl).send(body);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(strategy.book).not.toHaveBeenCalled();
    });

    it.each([
      {
        reason: 'the show does not exist',
        error: AppError.notFound('Show', `Could not find any show with id: ${showId}`),
        status: 404,
        code: 'SHOW_NOT_FOUND',
      },
      {
        reason: 'a seat is not on the show',
        error: new AppError(400, 'VALIDATION_ERROR', 'Invalid request', [
          { field: 'seatIds', message: `Seats not on this show: ${seatB}` },
        ]),
        status: 400,
        code: 'VALIDATION_ERROR',
      },
      {
        reason: 'a seat is taken',
        error: AppError.conflict('Booking', `Seats not available: ${seatA}`),
        status: 409,
        code: 'BOOKING_CONFLICT',
      },
    ])('returns $status when $reason', async ({ error, status, code }) => {
      strategy.book.mockRejectedValue(error);

      const res = await request(app).post(bookingsUrl).send(bookingInput);

      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({
        error: { code, message: error.message, requestId: expect.any(String) as string },
      });
      if (error.details !== undefined) {
        expect(res.body).toMatchObject({ error: { details: error.details } });
      }
    });
  });
});
