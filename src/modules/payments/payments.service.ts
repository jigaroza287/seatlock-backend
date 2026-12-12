import { paymentRepository } from './payments.repository.js';
import type {
  CreatePaymentInput,
  IPaymentProvider,
  IPaymentRepository,
  Payment,
} from './payments.type.js';
import { MockPaymentProvider } from './providers/mock.provider.js';

export class PaymentService {
  constructor(
    private readonly repository: IPaymentRepository,
    private readonly provider: IPaymentProvider
  ) {}

  // The charge runs between the two transactions, never inside one.
  // A 'failed' result leaves the booking pending, so the client can retry.
  async create(bookingId: string, input: CreatePaymentInput): Promise<Payment> {
    const pending = await this.repository.createPending(bookingId, this.provider.name);
    const result = await this.provider.charge(pending.amountMinor, input.outcome);
    return this.repository.complete(pending.id, result);
  }
}

export const paymentService = new PaymentService(paymentRepository, new MockPaymentProvider());
