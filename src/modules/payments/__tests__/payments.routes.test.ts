import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../../app.js';
import { AppError } from '../../../shared/app-error.js';
import type { ChargeResult, IPaymentRepository, Payment } from '../payments.type.js';
import { bookingId, paymentInput, pendingPayment } from './payments.fixtures.js';

// Replace the repository so routes, controller, service, the real mock provider and middleware
// run without a database. vi.hoisted lets the vi.mock factory, which runs before imports, use it.
const { repository } = vi.hoisted(() => ({
  repository: {
    createPending: vi.fn<IPaymentRepository['createPending']>(),
    complete: vi.fn<IPaymentRepository['complete']>(),
  },
}));
vi.mock('../payments.repository.js', () => ({ paymentRepository: repository }));
// app.ts also loads the other modules' repositories; stop them creating a real Prisma client.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

const paymentsUrl = `/api/bookings/${bookingId}/payments`;
const mockRef = /^mock_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// complete() returns the pending payment with the provider's answer applied, like the real one.
function completeWith(_paymentId: string, result: ChargeResult): Promise<Payment> {
  return Promise.resolve({ ...pendingPayment, ...result });
}

describe('payments routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('POST /api/bookings/:bookingId/payments', () => {
    it.each([
      { outcome: 'succeed', status: 'succeeded' },
      { outcome: 'fail', status: 'failed' },
    ])(
      'returns 201 with a $status payment and no Location header for "$outcome"',
      async ({ outcome, status }) => {
        repository.createPending.mockResolvedValue(pendingPayment);
        repository.complete.mockImplementation(completeWith);

        const res = await request(app).post(paymentsUrl).send({ outcome });

        expect(res.status).toBe(201);
        expect(res.headers['location']).toBeUndefined();
        expect(res.body).toEqual({
          data: {
            ...pendingPayment,
            status,
            providerRef: expect.stringMatching(mockRef) as string,
          },
        });
        expect(repository.createPending).toHaveBeenCalledWith(bookingId, 'mock');
        expect(repository.complete).toHaveBeenCalledWith(pendingPayment.id, {
          status,
          providerRef: expect.stringMatching(mockRef) as string,
        });
      }
    );

    it('returns 400 when the booking id is not a UUID', async () => {
      const res = await request(app).post('/api/bookings/abc/payments').send(paymentInput);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(repository.createPending).not.toHaveBeenCalled();
    });

    it.each([
      { reason: 'the body is empty', body: {} },
      { reason: 'outcome is unknown', body: { outcome: 'maybe' } },
      { reason: 'the body has an amount', body: { ...paymentInput, amountMinor: 1 } },
    ])('returns 400 when $reason', async ({ body }) => {
      const res = await request(app).post(paymentsUrl).send(body);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect(repository.createPending).not.toHaveBeenCalled();
    });

    it.each([
      {
        reason: 'the booking does not exist',
        error: AppError.notFound('Booking', `Could not find any booking with id: ${bookingId}`),
        status: 404,
        code: 'BOOKING_NOT_FOUND',
      },
      {
        reason: 'the booking is not pending',
        error: AppError.conflict('Booking', 'Booking is confirmed, not pending'),
        status: 409,
        code: 'BOOKING_CONFLICT',
      },
      {
        reason: 'the hold has expired',
        error: AppError.conflict('Booking', 'Booking hold has expired'),
        status: 409,
        code: 'BOOKING_CONFLICT',
      },
      {
        reason: 'the booking already has an active payment',
        error: AppError.conflict(
          'Payment',
          'This booking already has a pending or succeeded payment'
        ),
        status: 409,
        code: 'PAYMENT_CONFLICT',
      },
    ])('returns $status when $reason, without charging', async ({ error, status, code }) => {
      repository.createPending.mockRejectedValue(error);

      const res = await request(app).post(paymentsUrl).send(paymentInput);

      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({
        error: { code, message: error.message, requestId: expect.any(String) as string },
      });
      expect(repository.complete).not.toHaveBeenCalled();
    });
  });
});
