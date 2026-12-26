import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import { AppError } from '../app-error.js';
import { isRetryable, toAppError } from '../prisma-error.js';

// Shape the pg adapter puts under meta.driverAdapterError.cause.
type AdapterCause = {
  originalCode?: string;
  constraint?: { index: string };
  message?: string;
};

function prismaError(code: string, cause?: AdapterCause) {
  return new Prisma.PrismaClientKnownRequestError('Database error', {
    code,
    clientVersion: 'test',
    meta: cause ? { driverAdapterError: { cause } } : undefined,
  });
}

// A failed COMMIT reaches us as the adapter's own error, not as a Prisma error.
function commitError(originalCode: string) {
  const error = new Error('TransactionWriteConflict', { cause: { originalCode } });
  error.name = 'DriverAdapterError';
  return error;
}

describe('isRetryable', () => {
  it.each(['40001', '40P01'])('is true for %s from a query or from COMMIT', (sqlState) => {
    expect(isRetryable(prismaError('P2010', { originalCode: sqlState }))).toBe(true);
    expect(isRetryable(prismaError('P2034', { originalCode: sqlState }))).toBe(true);
    expect(isRetryable(commitError(sqlState))).toBe(true);
  });

  it.each([
    { name: 'a transaction timeout (P2028)', error: prismaError('P2028') },
    { name: 'a unique violation', error: prismaError('P2002', { originalCode: '23505' }) },
    { name: 'an AppError', error: AppError.conflict('Booking', 'Seats not available') },
    { name: 'an unknown error', error: new Error('boom') },
  ])('is false for $name', ({ error }) => {
    expect(isRetryable(error)).toBe(false);
  });
});

describe('toAppError', () => {
  let warn: MockInstance<Console['warn']>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns errors that are not from Prisma unchanged', () => {
    const error = new Error('boom');

    expect(toAppError(error, 'Event', 'create')).toBe(error);
  });

  it('returns Prisma errors without a mapping unchanged', () => {
    const error = prismaError('P2025');

    expect(toAppError(error, 'Event', 'update')).toBe(error);
  });

  describe('P2002 unique violation', () => {
    it('returns 409 with the message for a known constraint', () => {
      const error = prismaError('P2002', {
        originalCode: '23505',
        constraint: { index: 'events_title_lower_key' },
      });

      const result = toAppError(error, 'Event', 'create');

      expect(result).toBeInstanceOf(AppError);
      expect(result).toMatchObject({
        statusCode: 409,
        code: 'EVENT_CONFLICT',
        message: 'An event with this title already exists',
      });
    });

    it('returns 409 for a second active payment on a booking', () => {
      const error = prismaError('P2002', {
        originalCode: '23505',
        constraint: { index: 'payments_booking_id_active_key' },
      });

      expect(toAppError(error, 'Payment', 'create')).toMatchObject({
        statusCode: 409,
        code: 'PAYMENT_CONFLICT',
        message: 'This booking already has a pending or succeeded payment',
      });
    });

    it('returns 409 with a fallback message for an unknown constraint', () => {
      const error = prismaError('P2002', {
        originalCode: '23505',
        constraint: { index: 'unknown_key' },
      });

      expect(toAppError(error, 'Event', 'create')).toMatchObject({
        statusCode: 409,
        code: 'EVENT_CONFLICT',
        message: 'Event already exists',
      });
    });
  });

  describe('P2003 foreign key', () => {
    it('returns 409 on delete when a known row still references it (23001)', () => {
      const error = prismaError('P2003', {
        originalCode: '23001',
        constraint: { index: 'shows_event_id_fkey' },
      });

      expect(toAppError(error, 'Event', 'delete')).toMatchObject({
        statusCode: 409,
        code: 'EVENT_CONFLICT',
        message: 'Event has scheduled shows',
      });
    });

    it('returns 409 on seat delete when a show still uses the seat (23001)', () => {
      const error = prismaError('P2003', {
        originalCode: '23001',
        constraint: { index: 'show_seats_seat_id_fkey' },
      });

      expect(toAppError(error, 'Seat', 'delete')).toMatchObject({
        statusCode: 409,
        code: 'SEAT_CONFLICT',
        message: 'Seat is used by a show',
      });
    });

    it('returns 409 with a fallback message on delete when the constraint is unknown', () => {
      expect(toAppError(prismaError('P2003'), 'Event', 'delete')).toMatchObject({
        statusCode: 409,
        code: 'EVENT_CONFLICT',
        message: 'Event is still referenced',
      });
    });

    it.each(['create', 'update'] as const)(
      'returns 404 for the parent on %s when the FK id comes from the path',
      (operation) => {
        const error = prismaError('P2003', {
          originalCode: '23503',
          constraint: { index: 'screens_venue_id_fkey' },
        });

        const result = toAppError(error, 'Screen', operation);

        expect(result).toBeInstanceOf(AppError);
        expect(result).toMatchObject({
          statusCode: 404,
          code: 'VENUE_NOT_FOUND',
          message: 'Venue does not exist',
        });
      }
    );

    it('still returns 409 on delete for a path parent FK (23001)', () => {
      const error = prismaError('P2003', {
        originalCode: '23001',
        constraint: { index: 'screens_venue_id_fkey' },
      });

      expect(toAppError(error, 'Venue', 'delete')).toMatchObject({
        statusCode: 409,
        code: 'VENUE_CONFLICT',
        message: 'Venue still has screens',
      });
    });

    it('returns 400 with field details on create for a known constraint (23503)', () => {
      const error = prismaError('P2003', {
        originalCode: '23503',
        constraint: { index: 'events_category_fkey' },
      });

      expect(toAppError(error, 'Event', 'create')).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'category', message: 'Unknown event category' }],
      });
    });

    it('returns 400 without details on update for an unknown constraint', () => {
      const error = prismaError('P2003', {
        originalCode: '23503',
        constraint: { index: 'unknown_fkey' },
      });

      expect(toAppError(error, 'Event', 'update')).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: undefined,
      });
    });
  });

  describe('23P01 exclusion violation', () => {
    // The adapter gives no constraint field for 23P01, so the name comes from the message.
    const overlapMessage = 'conflicting key value violates exclusion constraint "shows_no_overlap"';

    it('returns 409 with the message for a known constraint from the query API (P2039)', () => {
      const error = prismaError('P2039', { originalCode: '23P01', message: overlapMessage });

      expect(toAppError(error, 'Show', 'create')).toMatchObject({
        statusCode: 409,
        code: 'SHOW_CONFLICT',
        message: 'Shows on this screen would overlap',
      });
      // An overlap is a business conflict, not a Zod gap.
      expect(warn).not.toHaveBeenCalled();
    });

    it('returns 409 with a fallback message for an unknown constraint', () => {
      const error = prismaError('P2039', {
        originalCode: '23P01',
        message: 'conflicting key value violates exclusion constraint "unknown_excl"',
      });

      expect(toAppError(error, 'Show', 'update')).toMatchObject({
        statusCode: 409,
        code: 'SHOW_CONFLICT',
        message: 'Show conflicts with an existing row',
      });
    });

    it('returns 409 for the given entity when raw SQL hits it (P2010)', () => {
      const error = prismaError('P2010', { originalCode: '23P01', message: overlapMessage });

      expect(toAppError(error, 'Event', 'update')).toMatchObject({
        statusCode: 409,
        code: 'EVENT_CONFLICT',
        message: 'Shows on this screen would overlap',
      });
    });

    it('returns other raw SQL errors unchanged', () => {
      const error = prismaError('P2010', {
        originalCode: '23505',
        constraint: { index: 'events_title_lower_key' },
      });

      expect(toAppError(error, 'Event', 'update')).toBe(error);
    });
  });

  describe('transient failures', () => {
    const unavailable = {
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service is busy, please try again',
      retryAfterSeconds: 1,
    };

    it('returns 503 when a transaction could not start or timed out (P2028)', () => {
      const result = toAppError(prismaError('P2028'), 'Booking', 'create');

      expect(result).toBeInstanceOf(AppError);
      expect(result).toMatchObject(unavailable);
    });

    // P2010 is raw SQL, P2034 is the query API.
    it.each([
      { sqlState: '40P01', code: 'P2010' },
      { sqlState: '40P01', code: 'P2034' },
      { sqlState: '40001', code: 'P2010' },
      { sqlState: '40001', code: 'P2034' },
    ])('returns 503 for $sqlState as $code', ({ sqlState, code }) => {
      const error = prismaError(code, { originalCode: sqlState });

      expect(toAppError(error, 'Booking', 'create')).toMatchObject(unavailable);
    });

    it('returns 503 for a 40001 raised by COMMIT, which Prisma does not wrap', () => {
      expect(toAppError(commitError('40001'), 'Booking', 'create')).toMatchObject(unavailable);
    });

    it('returns other COMMIT errors unchanged', () => {
      const error = commitError('23505');

      expect(toAppError(error, 'Booking', 'create')).toBe(error);
    });
  });

  describe('errors that Zod should have caught', () => {
    it.each([
      { code: 'P2011', sqlState: '23502' },
      { code: 'P2007', sqlState: '22P02' },
    ])('returns 400 and warns for $code ($sqlState)', ({ code, sqlState }) => {
      const result = toAppError(prismaError(code, { originalCode: sqlState }), 'Event', 'create');

      expect(result).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      expect(warn).toHaveBeenCalledWith(`Zod gap on Event: SQLSTATE ${sqlState}, constraint none`);
    });

    it('returns 400 with field details for a known check constraint (23514)', () => {
      const error = prismaError('P2039', {
        originalCode: '23514',
        message:
          'new row for relation "events" violates check constraint "events_duration_mins_range_check"',
      });

      const result = toAppError(error, 'Event', 'create');

      expect(result).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'durationMins', message: 'Must be 1 to 1440 minutes' }],
      });
      expect(warn).toHaveBeenCalledWith(
        'Zod gap on Event: SQLSTATE 23514, constraint events_duration_mins_range_check'
      );
    });

    it('returns 400 without details for an unknown check constraint', () => {
      const error = prismaError('P2039', {
        originalCode: '23514',
        message: 'new row for relation "events" violates check constraint "unknown_check"',
      });

      expect(toAppError(error, 'Event', 'create')).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: undefined,
      });
    });

    it('returns 400 without details when P2039 is not a check violation', () => {
      const error = prismaError('P2039', { originalCode: '22012' });

      expect(toAppError(error, 'Event', 'update')).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: undefined,
      });
    });
  });
});
