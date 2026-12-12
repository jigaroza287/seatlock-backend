import { z } from 'zod';
import type { createBookingSchema } from './bookings.schema.js';

export type CreateBookingInput = z.infer<typeof createBookingSchema>;

// Matches bookings_status_check.
export type BookingStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired';

// expiresAt and createdAt are ISO 8601 strings in UTC. expiresAt is the hold deadline, stored as
// show_seats.held_until; null unless the booking is pending. totalMinor is the price snapshot
// taken at reservation. seatIds come from show_seats.booking_id, so a cancelled booking has none:
// releasing a seat clears the only link (see ADR-001).
export type Booking = {
  id: string;
  showId: string;
  customerRef: string;
  status: BookingStatus;
  totalMinor: number;
  seatIds: string[];
  expiresAt: string | null;
  createdAt: string;
};

// One implementation per concurrency approach. Each one owns its whole transaction, so it picks
// its own locks and isolation level. The service only delegates.
export interface IBookingStrategy {
  book(showId: string, seatIds: readonly string[], customerRef: string): Promise<Booking>;
}

// Reads and cancels. Creating a booking is the strategy's job.
// Both return null for an unknown id; the service turns that into a 404.
export interface IBookingRepository {
  findById(id: string): Promise<Booking | null>;
  cancel(id: string): Promise<Booking | null>;
}
