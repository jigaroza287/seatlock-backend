import { randomUUID } from 'node:crypto';
import type { ChargeResult, IPaymentProvider, PaymentOutcome } from '../payments.type.js';

// Answers at once with the outcome the caller asked for. Returns a Promise anyway, so a real
// async provider can replace it without changing the service.
export class MockPaymentProvider implements IPaymentProvider {
  readonly name = 'mock';

  charge(_amountMinor: number, outcome: PaymentOutcome): Promise<ChargeResult> {
    return Promise.resolve({
      status: outcome === 'succeed' ? 'succeeded' : 'failed',
      providerRef: `mock_${randomUUID()}`,
    });
  }
}
