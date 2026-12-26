import { Prisma } from '../generated/prisma/client.js';
import { AppError } from './app-error.js';

// Maps database errors to API errors. Rules and tables follow docs/pg-errors.md.

type Operation = 'create' | 'update' | 'delete';

type FieldError = { field: string; message: string };

// 23505 unique_violation -> 409
const UNIQUE_MESSAGES: Record<string, string> = {
  venues_name_city_key: 'A venue with this name already exists in this city',
  screens_venue_id_name_lower_key: 'A screen with this name already exists at this venue',
  seats_screen_id_row_label_seat_number_key: 'This seat already exists on this screen',
  events_title_lower_key: 'An event with this title already exists',
  shows_screen_id_starts_at_key: 'This screen already has a show at this time',
  payments_booking_id_active_key: 'This booking already has a pending or succeeded payment',
};

// 23503 foreign_key_violation on create or update, parent id from the URL path -> 404
// Value is the parent entity. Only valid while the FK gets its id from the path alone.
const PATH_PARENT_FKS: Record<string, string> = {
  screens_venue_id_fkey: 'Venue',
  seats_screen_id_fkey: 'Screen',
};

// 23503 foreign_key_violation on create or update, referenced id from the body -> 400
const FOREIGN_KEY_FIELDS: Record<string, FieldError> = {
  seats_category_fkey: { field: 'category', message: 'Unknown seat category' },
  events_category_fkey: { field: 'category', message: 'Unknown event category' },
  shows_event_id_fkey: { field: 'eventId', message: 'Event does not exist' },
  shows_screen_id_fkey: { field: 'screenId', message: 'Screen does not exist' },
};

// 23001 restrict_violation on delete -> 409
const RESTRICT_MESSAGES: Record<string, string> = {
  screens_venue_id_fkey: 'Venue still has screens',
  shows_screen_id_fkey: 'Screen has scheduled shows',
  shows_event_id_fkey: 'Event has scheduled shows',
  show_seats_seat_id_fkey: 'Seat is used by a show',
};

// 23514 check_violation -> 400
const CHECK_FIELDS: Record<string, FieldError> = {
  venues_name_length_check: { field: 'name', message: 'Must be 1 to 100 characters' },
  venues_city_length_check: { field: 'city', message: 'Must be 1 to 100 characters' },
  venues_address_length_check: { field: 'address', message: 'Must be 1 to 500 characters' },
  screens_name_length_check: { field: 'name', message: 'Must be 1 to 100 characters' },
  seats_row_label_not_empty_check: { field: 'rowLabel', message: 'Must not be empty' },
  seats_row_label_uppercase_check: { field: 'rowLabel', message: 'Must be uppercase' },
  seats_seat_number_range_check: { field: 'seatNumber', message: 'Must be 1 to 100' },
  events_title_length_check: { field: 'title', message: 'Must be 1 to 100 characters' },
  events_description_length_check: {
    field: 'description',
    message: 'Must be 20 to 2000 characters',
  },
  events_duration_mins_range_check: { field: 'durationMins', message: 'Must be 1 to 1440 minutes' },
  events_language_length_check: { field: 'language', message: 'Must be exactly 2 characters' },
  shows_price_minor_non_negative_check: { field: 'priceMinor', message: 'Must not be negative' },
};

// 23P01 exclusion_violation -> 409
// Hit by show create and update, and by an event update that changes durationMins.
const EXCLUSION_MESSAGES: Record<string, string> = {
  shows_no_overlap: 'Shows on this screen would overlap',
};

type DbErrorInfo = {
  sqlState?: string;
  constraint?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// A failed query arrives as a Prisma error with the adapter error under meta.driverAdapterError.
// A failed COMMIT is not wrapped: the adapter error itself is thrown.
function readAdapterError(err: unknown): unknown {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.meta?.['driverAdapterError'];
  }
  return err instanceof Error && err.name === 'DriverAdapterError' ? err : undefined;
}

// The pg adapter keeps the original Postgres error under the adapter error's cause.
function readDbError(err: unknown): DbErrorInfo {
  const adapterError = readAdapterError(err);
  if (!isRecord(adapterError) || !isRecord(adapterError['cause'])) {
    return {};
  }
  const cause = adapterError['cause'];
  const sqlState = typeof cause['originalCode'] === 'string' ? cause['originalCode'] : undefined;

  // 23505, 23503, 23001: the adapter exposes the constraint name as { index }.
  const constraintInfo = cause['constraint'];
  if (isRecord(constraintInfo) && typeof constraintInfo['index'] === 'string') {
    return { sqlState, constraint: constraintInfo['index'] };
  }

  // 23514: no constraint field, so read it from the Postgres message.
  const message = typeof cause['message'] === 'string' ? cause['message'] : '';
  const constraint = /constraint "([^"]+)"/.exec(message)?.[1];
  return { sqlState, constraint };
}

function validationError(details?: FieldError[]): AppError {
  return new AppError(400, 'VALIDATION_ERROR', 'Invalid request', details);
}

function transientFailure(): AppError {
  return AppError.unavailable('Service is busy, please try again');
}

function exclusionConflict(entity: string, constraint: string): AppError {
  const message = EXCLUSION_MESSAGES[constraint] ?? `${entity} conflicts with an existing row`;
  return AppError.conflict(entity, message);
}

// 23514, 23502 and 22P02 mean Zod let bad input through.
function warnZodGap(entity: string, info: DbErrorInfo): void {
  console.warn(
    `Zod gap on ${entity}: SQLSTATE ${info.sqlState ?? 'unknown'}, constraint ${info.constraint ?? 'none'}`
  );
}

// 40001 serialization_failure, 40P01 deadlock_detected: Postgres rolled the transaction back, so
// running the whole transaction again is safe. Checks the SQLSTATE because the Prisma code varies:
// P2010 for raw SQL, P2034 for the query API, none for a failed COMMIT.
export function isRetryable(err: unknown): boolean {
  const { sqlState } = readDbError(err);
  return sqlState === '40001' || sqlState === '40P01';
}

/**
 * Converts a Prisma error into an AppError.
 * Returns the original error when there is no mapping, so the error middleware sends a 500.
 * Usage: `catch (err) { throw toAppError(err, 'Event', 'create'); }`
 */
export function toAppError(err: unknown, entity: string, operation: Operation): unknown {
  if (isRetryable(err)) {
    return transientFailure();
  }
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) {
    return err;
  }
  const info = readDbError(err);
  const constraint = info.constraint ?? '';

  switch (err.code) {
    // 23505 unique_violation
    case 'P2002': {
      const message = UNIQUE_MESSAGES[constraint] ?? `${entity} already exists`;
      return AppError.conflict(entity, message);
    }

    // Prisma uses P2003 for both 23503 and 23001, so the operation decides.
    case 'P2003': {
      if (operation === 'delete') {
        const message = RESTRICT_MESSAGES[constraint] ?? `${entity} is still referenced`;
        return AppError.conflict(entity, message);
      }
      const parent = PATH_PARENT_FKS[constraint];
      if (parent) {
        return AppError.notFound(parent, `${parent} does not exist`);
      }
      const fieldError = FOREIGN_KEY_FIELDS[constraint];
      return fieldError ? validationError([fieldError]) : validationError();
    }

    // 23502 not_null_violation, 22P02 invalid_text_representation
    case 'P2011':
    case 'P2007': {
      warnZodGap(entity, info);
      return validationError();
    }

    // Raw SQL ($queryRaw, $executeRaw): Prisma wraps every database error in P2010.
    // Only the exclusion constraint is expected here; anything else stays a 500.
    case 'P2010': {
      return info.sqlState === '23P01' ? exclusionConflict(entity, constraint) : err;
    }

    // No free connection in time to start the transaction, or it ran past its timeout.
    case 'P2028': {
      return transientFailure();
    }

    // Postgres errors without a Prisma code, e.g. 23514 check_violation
    case 'P2039': {
      if (info.sqlState === '23P01') {
        return exclusionConflict(entity, constraint);
      }
      warnZodGap(entity, info);
      if (info.sqlState !== '23514') {
        return validationError();
      }
      const fieldError = CHECK_FIELDS[constraint];
      if (!fieldError) {
        return validationError();
      }
      return validationError([fieldError]);
    }

    default:
      return err;
  }
}

// P2025: update or delete found no row with this id.
export function isRecordNotFound(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}

// P2002: 23505 unique_violation. For callers that need a message other than UNIQUE_MESSAGES.
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
