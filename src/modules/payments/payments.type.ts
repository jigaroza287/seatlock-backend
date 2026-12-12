import { z } from 'zod';
import type { createPaymentSchema } from './payments.schema.js';

export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;
export type PaymentOutcome = CreatePaymentInput['outcome'];

// Matches payments_status_check.
export type PaymentStatus = 'pending' | 'succeeded' | 'failed';

// createdAt and updatedAt are ISO 8601 strings in UTC. amountMinor is the booking's totalMinor.
// providerRef is null until the provider answers.
export type Payment = {
  id: string;
  bookingId: string;
  amountMinor: number;
  status: PaymentStatus;
  provider: string;
  providerRef: string | null;
  createdAt: string;
  updatedAt: string;
};

// status includes 'pending' so an async provider can answer later (by webhook) without an
// interface change. The service then leaves the booking pending.
export type ChargeResult = {
  status: PaymentStatus;
  providerRef: string;
};

// One implementation per payment provider. name is stored in payments.provider.
// outcome is a mock-only test hook; a real provider ignores it.
export interface IPaymentProvider {
  readonly name: string;
  charge(amountMinor: number, outcome: PaymentOutcome): Promise<ChargeResult>;
}

export interface IPaymentRepository {
  createPending(bookingId: string, provider: string): Promise<Payment>;
  complete(paymentId: string, result: ChargeResult): Promise<Payment>;
}
