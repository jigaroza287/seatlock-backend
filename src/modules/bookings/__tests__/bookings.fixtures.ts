import type { Booking, CreateBookingInput } from '../bookings.type.js';

// Shared valid baseline for bookings tests. Frozen so a test can't change it for the others.
// Keep case-specific changes inline in each test, e.g. { ...bookingInput, seatIds: [] }.

export const showId = '019a0000-0000-7000-8000-000000000001';

export const bookingInput: Readonly<CreateBookingInput> = Object.freeze({
  seatIds: ['019a0000-0000-7000-8000-000000000301', '019a0000-0000-7000-8000-000000000303'],
  customerRef: 'customer-1',
});

// Two seats at a show price of 50,000 paise.
export const booking: Readonly<Booking> = Object.freeze({
  id: '019a0000-0000-7000-8000-000000000501',
  showId,
  ...bookingInput,
  status: 'pending',
  totalMinor: 100_000,
  expiresAt: '2026-12-01T10:10:00.000Z',
  createdAt: '2026-12-01T10:00:00.000Z',
});

// Builds n distinct UUID v7 seat ids, for the seat count limits.
export function seatIdsOf(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `019a0000-0000-7000-8000-${String(400 + i).padStart(12, '0')}`
  );
}

// The same booking after cancel: seats released, so no seat ids and no hold deadline.
export const cancelledBooking: Readonly<Booking> = Object.freeze({
  ...booking,
  status: 'cancelled',
  seatIds: [],
  expiresAt: null,
});
