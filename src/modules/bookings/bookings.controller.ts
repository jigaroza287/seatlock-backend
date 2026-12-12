import { type Request, type Response } from 'express';
import { idParamSchema, showIdParamSchema } from '../../shared/schema.js';
import type { IdParam, ShowIdParam } from '../../shared/types.js';
import { createBookingSchema } from './bookings.schema.js';
import { bookingService } from './bookings.service.js';

export async function addBooking(req: Request<ShowIdParam>, res: Response) {
  const { showId } = showIdParamSchema.parse(req.params);
  const input = createBookingSchema.parse(req.body);

  const booking = await bookingService.create(showId, input);
  const location = `/api/bookings/${booking.id}`;
  return res.status(201).location(location).json({ data: booking });
}

export async function getBooking(req: Request<IdParam>, res: Response) {
  const { id } = idParamSchema.parse(req.params);

  const booking = await bookingService.getById(id);
  return res.status(200).json({ data: booking });
}

export async function cancelBooking(req: Request<IdParam>, res: Response) {
  const { id } = idParamSchema.parse(req.params);

  const cancelled = await bookingService.cancel(id);
  return res.status(200).json({ data: cancelled });
}
