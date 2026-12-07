import { env } from '../../config/env.js';
import type { Booking, CreateBookingInput, IBookingStrategy } from './bookings.type.js';
import { createBookingStrategy } from './strategies/booking-strategy.factory.js';

export class BookingService {
  constructor(private readonly strategy: IBookingStrategy) {}

  // No transaction here: the strategy owns it, with its own locks and isolation level.
  create(showId: string, input: CreateBookingInput): Promise<Booking> {
    return this.strategy.book(showId, input.seatIds, input.customerRef);
  }
}

export const bookingService = new BookingService(createBookingStrategy(env.BOOKING_STRATEGY));
