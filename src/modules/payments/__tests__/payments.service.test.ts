import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../shared/app-error.js';
import { PaymentService } from '../payments.service.js';
import type { IPaymentProvider, IPaymentRepository } from '../payments.type.js';
import {
  bookingId,
  failedCharge,
  failedPayment,
  paymentInput,
  pendingPayment,
  succeededCharge,
  succeededPayment,
} from './payments.fixtures.js';

// payments.service.ts creates the real singleton on import, which loads Prisma and needs DATABASE_URL.
vi.mock('../../../db/prisma.js', () => ({ prisma: {} }));

describe('PaymentService', () => {
  const repository = {
    createPending: vi.fn<IPaymentRepository['createPending']>(),
    complete: vi.fn<IPaymentRepository['complete']>(),
  };
  const provider = { name: 'test-provider', charge: vi.fn<IPaymentProvider['charge']>() };
  const service = new PaymentService(repository, provider);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('create', () => {
    it('creates a pending payment, charges it, then completes it, in that order', async () => {
      repository.createPending.mockResolvedValue(pendingPayment);
      provider.charge.mockResolvedValue(succeededCharge);
      repository.complete.mockResolvedValue(succeededPayment);

      await expect(service.create(bookingId, paymentInput)).resolves.toEqual(succeededPayment);

      expect(repository.createPending).toHaveBeenCalledWith(bookingId, 'test-provider');
      expect(provider.charge).toHaveBeenCalledWith(pendingPayment.amountMinor, 'succeed');
      expect(repository.complete).toHaveBeenCalledWith(pendingPayment.id, succeededCharge);

      const [createOrder] = repository.createPending.mock.invocationCallOrder;
      const [chargeOrder] = provider.charge.mock.invocationCallOrder;
      const [completeOrder] = repository.complete.mock.invocationCallOrder;
      expect(createOrder).toBeLessThan(chargeOrder ?? 0);
      expect(chargeOrder).toBeLessThan(completeOrder ?? 0);
    });

    it('completes a failed charge too, and returns the failed payment', async () => {
      repository.createPending.mockResolvedValue(pendingPayment);
      provider.charge.mockResolvedValue(failedCharge);
      repository.complete.mockResolvedValue(failedPayment);

      await expect(service.create(bookingId, { outcome: 'fail' })).resolves.toEqual(failedPayment);

      expect(provider.charge).toHaveBeenCalledWith(pendingPayment.amountMinor, 'fail');
      expect(repository.complete).toHaveBeenCalledWith(pendingPayment.id, failedCharge);
    });

    it('does not charge when the pending payment cannot be created', async () => {
      const expired = AppError.conflict('Booking', 'Booking hold has expired');
      repository.createPending.mockRejectedValue(expired);

      await expect(service.create(bookingId, paymentInput)).rejects.toBe(expired);

      expect(provider.charge).not.toHaveBeenCalled();
      expect(repository.complete).not.toHaveBeenCalled();
    });

    it('lets a provider error through and does not complete the payment', async () => {
      const down = new Error('provider unavailable');
      repository.createPending.mockResolvedValue(pendingPayment);
      provider.charge.mockRejectedValue(down);

      await expect(service.create(bookingId, paymentInput)).rejects.toBe(down);

      expect(repository.complete).not.toHaveBeenCalled();
    });

    it('lets a complete error through unchanged', async () => {
      const dbError = new Error('connection lost');
      repository.createPending.mockResolvedValue(pendingPayment);
      provider.charge.mockResolvedValue(succeededCharge);
      repository.complete.mockRejectedValue(dbError);

      await expect(service.create(bookingId, paymentInput)).rejects.toBe(dbError);
    });
  });
});
