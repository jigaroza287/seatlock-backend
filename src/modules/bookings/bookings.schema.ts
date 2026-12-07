import { z } from 'zod';

export const createBookingSchema = z
  .object({
    seatIds: z
      .array(z.uuid())
      .min(1)
      .max(10)
      .refine((ids) => new Set(ids).size === ids.length, 'Seat ids must be unique'),
    // Placeholder until auth, see the Booking model in schema.prisma.
    customerRef: z.string().trim().min(1).max(100),
  })
  .strict();
