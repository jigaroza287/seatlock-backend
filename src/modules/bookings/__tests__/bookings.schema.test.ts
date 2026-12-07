import { describe, expect, it } from 'vitest';
import { createBookingSchema } from '../bookings.schema.js';
import type { CreateBookingInput } from '../bookings.type.js';
import { bookingInput, seatIdsOf } from './bookings.fixtures.js';

describe('createBookingSchema', () => {
  it('accepts a valid booking', () => {
    expect(createBookingSchema.safeParse(bookingInput).success).toBe(true);
  });

  it.each([1, 10])('accepts %i seat ids', (count) => {
    const result = createBookingSchema.safeParse({ ...bookingInput, seatIds: seatIdsOf(count) });

    expect(result.success).toBe(true);
  });

  it.each([
    { reason: 'is empty', seatIds: [] },
    { reason: 'has 11 ids', seatIds: seatIdsOf(11) },
    { reason: 'has an id that is not a UUID', seatIds: ['not-a-uuid'] },
    { reason: 'is not an array', seatIds: bookingInput.seatIds[0] },
  ])('rejects seatIds that $reason', ({ seatIds }) => {
    const result = createBookingSchema.safeParse({ ...bookingInput, seatIds });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path[0]).toBe('seatIds');
  });

  it('rejects duplicate seat ids', () => {
    const [first = ''] = bookingInput.seatIds;
    const result = createBookingSchema.safeParse({ ...bookingInput, seatIds: [first, first] });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ['seatIds'],
      message: 'Seat ids must be unique',
    });
  });

  it('trims customerRef', () => {
    const result = createBookingSchema.parse({ ...bookingInput, customerRef: '  customer-1  ' });

    expect(result.customerRef).toBe('customer-1');
  });

  it.each([
    { reason: 'is empty', customerRef: '' },
    { reason: 'is only spaces', customerRef: '   ' },
    { reason: 'is over 100 characters', customerRef: 'a'.repeat(101) },
    { reason: 'is a number', customerRef: 1 },
  ])('rejects a customerRef that $reason', ({ customerRef }) => {
    const result = createBookingSchema.safeParse({ ...bookingInput, customerRef });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['customerRef']);
  });

  it('accepts a customerRef of 100 characters', () => {
    const result = createBookingSchema.safeParse({ ...bookingInput, customerRef: 'a'.repeat(100) });

    expect(result.success).toBe(true);
  });

  it.each(['seatIds', 'customerRef'] as const)('rejects a missing %s', (field) => {
    const body: Partial<CreateBookingInput> = { ...bookingInput };
    delete body[field];

    const result = createBookingSchema.safeParse(body);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([field]);
  });

  it.each([
    { reason: 'an unknown field', extra: { note: 'aisle' } },
    { reason: 'a showId', extra: { showId: bookingInput.seatIds[0] } },
    { reason: 'a status', extra: { status: 'confirmed' } },
  ])('rejects $reason in the body', ({ extra }) => {
    const result = createBookingSchema.safeParse({ ...bookingInput, ...extra });

    expect(result.success).toBe(false);
  });
});
