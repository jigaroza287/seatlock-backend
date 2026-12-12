import { z } from 'zod';

export const createPaymentSchema = z
  .object({
    // Mock only: picks the result the mock provider returns.
    outcome: z.enum(['succeed', 'fail']),
  })
  .strict();
