import { env } from '../../config/env.js';
import { AppError } from '../../shared/app-error.js';
import { bookingRepository } from './bookings.repository.js';
import type {
  Booking,
  CreateBookingInput,
  IBookingRepository,
  IBookingStrategy,
} from './bookings.type.js';
import { createBookingStrategy } from './strategies/booking-strategy.factory.js';

function notFound(id: string): AppError {
  return AppError.notFound('Booking', `Could not find any booking with id: ${id}`);
}

export class BookingService {
  constructor(
    private readonly strategy: IBookingStrategy,
    private readonly repository: IBookingRepository
  ) {}

  // No transaction here: the strategy owns it, with its own locks and isolation level.
  create(showId: string, input: CreateBookingInput): Promise<Booking> {
    return this.strategy.book(showId, input.seatIds, input.customerRef);
  }

  async getById(id: string): Promise<Booking> {
    const booking = await this.repository.findById(id);
    if (booking === null) {
      throw notFound(id);
    }

    return booking;
  }

  // The status rules (409) run in the repository, under the booking's row lock.
  async cancel(id: string): Promise<Booking> {
    const cancelled = await this.repository.cancel(id);
    if (cancelled === null) {
      throw notFound(id);
    }

    return cancelled;
  }
}

export const bookingService = new BookingService(
  createBookingStrategy(env.BOOKING_STRATEGY),
  bookingRepository
);
