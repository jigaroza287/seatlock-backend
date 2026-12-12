import z from 'zod';

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const idParamSchema = z.object({
  id: z.uuid(),
});

export const venueIdParamSchema = z.object({
  venueId: z.uuid(),
});

export const screenIdParamSchema = z.object({
  screenId: z.uuid(),
});

export const eventIdParamSchema = z.object({
  eventId: z.uuid(),
});

export const showIdParamSchema = z.object({
  showId: z.uuid(),
});

export const bookingIdParamSchema = z.object({
  bookingId: z.uuid(),
});
