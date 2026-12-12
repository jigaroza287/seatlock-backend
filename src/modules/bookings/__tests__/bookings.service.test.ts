import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../shared/app-error.js';
import { BookingService } from '../bookings.service.js';
import type { IBookingRepository, IBookingStrategy } from '../bookings.type.js';
import { booking, bookingInput, cancelledBooking, showId } from './bookings.fixtures.js';

// bookings.service.ts creates the real singleton on import, which loads Prisma and needs DATABASE_URL.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

const missingId = '019a0000-0000-7000-8000-000000000999';

describe('BookingService', () => {
  const book = vi.fn<IBookingStrategy['book']>();
  const repository = {
    findById: vi.fn<IBookingRepository['findById']>(),
    cancel: vi.fn<IBookingRepository['cancel']>(),
  };
  const service = new BookingService({ book }, repository);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('create', () => {
    it('passes the show id, seat ids and customer ref to the strategy', async () => {
      book.mockResolvedValue(booking);

      await expect(service.create(showId, bookingInput)).resolves.toEqual(booking);
      expect(book).toHaveBeenCalledWith(showId, bookingInput.seatIds, bookingInput.customerRef);
    });

    it('lets a strategy error through unchanged', async () => {
      const taken = AppError.conflict('Booking', 'Seats not available: x');
      book.mockRejectedValue(taken);

      await expect(service.create(showId, bookingInput)).rejects.toBe(taken);
    });
  });

  describe('getById', () => {
    it('returns the booking', async () => {
      repository.findById.mockResolvedValue(booking);

      await expect(service.getById(booking.id)).resolves.toEqual(booking);
      expect(repository.findById).toHaveBeenCalledWith(booking.id);
    });

    it('throws 404 when the booking does not exist', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(service.getById(missingId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'BOOKING_NOT_FOUND',
        message: `Could not find any booking with id: ${missingId}`,
      });
    });
  });

  describe('cancel', () => {
    it('returns the cancelled booking', async () => {
      repository.cancel.mockResolvedValue(cancelledBooking);

      await expect(service.cancel(booking.id)).resolves.toEqual(cancelledBooking);
      expect(repository.cancel).toHaveBeenCalledWith(booking.id);
    });

    it('throws 404 when the booking does not exist', async () => {
      repository.cancel.mockResolvedValue(null);

      await expect(service.cancel(missingId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'BOOKING_NOT_FOUND',
      });
    });

    it('lets a repository conflict through unchanged', async () => {
      const expired = AppError.conflict('Booking', 'Booking hold has expired');
      repository.cancel.mockRejectedValue(expired);

      await expect(service.cancel(booking.id)).rejects.toBe(expired);
    });
  });
});
