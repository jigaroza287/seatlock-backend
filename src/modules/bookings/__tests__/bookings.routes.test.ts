import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../../app.js';
import { AppError } from '../../../shared/app-error.js';
import type { IBookingRepository, IBookingStrategy } from '../bookings.type.js';
import { booking, bookingInput, cancelledBooking, showId } from './bookings.fixtures.js';

// Replace the strategy and repository so routes, controller, service and middleware run without
// a database. vi.hoisted lets the vi.mock factories, which run before imports, use these mocks.
const { strategy, repository } = vi.hoisted(() => ({
  strategy: { book: vi.fn<IBookingStrategy['book']>() },
  repository: {
    findById: vi.fn<IBookingRepository['findById']>(),
    cancel: vi.fn<IBookingRepository['cancel']>(),
  },
}));
vi.mock('../strategies/booking-strategy.factory.js', () => ({
  createBookingStrategy: () => strategy,
}));
vi.mock('../bookings.repository.js', () => ({ bookingRepository: repository }));
// app.ts also loads the other modules' repositories; stop them creating a real Prisma client.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

const bookingsUrl = `/api/shows/${showId}/bookings`;
const bookingUrl = `/api/bookings/${booking.id}`;
const missingId = '019a0000-0000-7000-8000-000000000999';
const [seatA = '', seatB = ''] = bookingInput.seatIds;

describe('bookings routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('POST /api/shows/:showId/bookings', () => {
    it('returns 201 with the booking and a Location header', async () => {
      strategy.book.mockResolvedValue(booking);

      const res = await request(app).post(bookingsUrl).send(bookingInput);

      expect(res.status).toBe(201);
      expect(res.headers['location']).toBe(bookingUrl);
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

  describe('GET /api/bookings/:id', () => {
    it.each([
      { state: 'pending', data: booking },
      { state: 'cancelled', data: cancelledBooking },
    ])('returns 200 with a $state booking', async ({ data }) => {
      repository.findById.mockResolvedValue(data);

      const res = await request(app).get(bookingUrl);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data });
      expect(repository.findById).toHaveBeenCalledWith(booking.id);
    });

    it('returns 404 when the booking does not exist', async () => {
      repository.findById.mockResolvedValue(null);

      const res = await request(app).get(`/api/bookings/${missingId}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        error: {
          code: 'BOOKING_NOT_FOUND',
          message: `Could not find any booking with id: ${missingId}`,
        },
      });
    });

    it('returns 400 when the id is not a UUID', async () => {
      const res = await request(app).get('/api/bookings/abc');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(repository.findById).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/bookings/:id/cancel', () => {
    it('returns 200 with the cancelled booking', async () => {
      repository.cancel.mockResolvedValue(cancelledBooking);

      const res = await request(app).post(`${bookingUrl}/cancel`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: cancelledBooking });
      expect(repository.cancel).toHaveBeenCalledWith(booking.id);
    });

    it('returns 404 when the booking does not exist', async () => {
      repository.cancel.mockResolvedValue(null);

      const res = await request(app).post(`/api/bookings/${missingId}/cancel`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'BOOKING_NOT_FOUND' } });
    });

    it('returns 400 when the id is not a UUID', async () => {
      const res = await request(app).post('/api/bookings/abc/cancel');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(repository.cancel).not.toHaveBeenCalled();
    });

    // Idempotent: the repository returns an already cancelled booking as is.
    it('returns 200 with the booking when it is already cancelled', async () => {
      repository.cancel.mockResolvedValue(cancelledBooking);

      const first = await request(app).post(`${bookingUrl}/cancel`);
      const second = await request(app).post(`${bookingUrl}/cancel`);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
    });

    it.each([
      { reason: 'the booking has expired', message: "Booking is expired and can't be cancelled" },
      { reason: 'the hold has lapsed', message: 'Booking hold has expired' },
    ])('returns 409 when $reason', async ({ message }) => {
      repository.cancel.mockRejectedValue(AppError.conflict('Booking', message));

      const res = await request(app).post(`${bookingUrl}/cancel`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'BOOKING_CONFLICT', message } });
    });
  });
});
