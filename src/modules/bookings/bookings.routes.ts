import { Router } from 'express';
import { addBooking } from './bookings.controller.js';

const router = Router();

router.post('/shows/:showId/bookings', addBooking);

export { router };
