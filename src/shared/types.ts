import type z from 'zod';
import type {
  bookingIdParamSchema,
  eventIdParamSchema,
  idParamSchema,
  screenIdParamSchema,
  showIdParamSchema,
  venueIdParamSchema,
} from './schema.js';

export type CommonError = {
  code: string;
  message: string;
  details?: unknown;
  requestId: string;
};

export type CommonErrorResponse = {
  error: CommonError;
};

export type IdParam = z.infer<typeof idParamSchema>;

export type VenueIdParam = z.infer<typeof venueIdParamSchema>;

export type ScreenIdParam = z.infer<typeof screenIdParamSchema>;

export type EventIdParam = z.infer<typeof eventIdParamSchema>;

export type ShowIdParam = z.infer<typeof showIdParamSchema>;

export type BookingIdParam = z.infer<typeof bookingIdParamSchema>;
