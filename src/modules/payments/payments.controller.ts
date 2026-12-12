import { type Request, type Response } from 'express';
import { bookingIdParamSchema } from '../../shared/schema.js';
import type { BookingIdParam } from '../../shared/types.js';
import { createPaymentSchema } from './payments.schema.js';
import { paymentService } from './payments.service.js';

// No Location header: there is no GET /api/payments/:id yet.
// 201 for a failed charge too: the attempt is recorded, and its status says how it went.
export async function addPayment(req: Request<BookingIdParam>, res: Response) {
  const { bookingId } = bookingIdParamSchema.parse(req.params);
  const input = createPaymentSchema.parse(req.body);

  const payment = await paymentService.create(bookingId, input);
  return res.status(201).json({ data: payment });
}
