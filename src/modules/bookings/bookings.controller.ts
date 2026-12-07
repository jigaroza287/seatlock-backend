import { type Request, type Response } from 'express';
import { showIdParamSchema } from '../../shared/schema.js';
import type { ShowIdParam } from '../../shared/types.js';
import { createBookingSchema } from './bookings.schema.js';
import { bookingService } from './bookings.service.js';

// No Location header: there is no GET /api/bookings/:id yet.
export async function addBooking(req: Request<ShowIdParam>, res: Response) {
  const { showId } = showIdParamSchema.parse(req.params);
  const input = createBookingSchema.parse(req.body);

  const booking = await bookingService.create(showId, input);
  return res.status(201).json({ data: booking });
}
