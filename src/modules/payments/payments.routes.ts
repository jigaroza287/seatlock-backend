import { Router } from 'express';
import { addPayment } from './payments.controller.js';

const router = Router();

router.post('/bookings/:bookingId/payments', addPayment);

export { router };
