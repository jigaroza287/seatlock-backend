import { z } from 'zod';

export const envSchema = z.object({
  BOOKING_HOLD_MINUTES: z.coerce.number().int().min(5).max(30).default(10),
  // stringbool, not coerce: z.coerce.boolean() turns the string "false" into true.
  LOG_QUERIES: z.stringbool().default(false),
  // Which concurrency approach POST /api/shows/:showId/bookings uses.
  BOOKING_STRATEGY: z
    .enum(['naive', 'pessimistic', 'optimistic', 'serializable'])
    .default('pessimistic'),
  // Pause between a booking's seat read and its write. Only widens the race window for the
  // concurrency harness; keep 0 otherwise.
  BOOKING_RACE_DELAY_MS: z.coerce.number().int().min(0).max(5000).default(0),
});

export type Env = z.infer<typeof envSchema>;

// Parsed once at import time. An invalid value throws here, so the app fails on startup.
export const env: Env = envSchema.parse(process.env);
