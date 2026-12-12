import { Router } from 'express';
import { addBooking, cancelBooking, getBooking } from './bookings.controller.js';

const router = Router();

router.post('/shows/:showId/bookings', addBooking);
router.get('/bookings/:id', getBooking);
router.post('/bookings/:id/cancel', cancelBooking);

export { router };
