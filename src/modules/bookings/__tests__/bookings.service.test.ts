import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../shared/app-error.js';
import { BookingService } from '../bookings.service.js';
import type { IBookingStrategy } from '../bookings.type.js';
import { booking, bookingInput, showId } from './bookings.fixtures.js';

// bookings.service.ts creates the real singleton on import, which loads Prisma and needs DATABASE_URL.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

describe('BookingService', () => {
  const book = vi.fn<IBookingStrategy['book']>();
  const service = new BookingService({ book });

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
});
