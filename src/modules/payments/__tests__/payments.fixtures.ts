import type { ChargeResult, CreatePaymentInput, Payment } from '../payments.type.js';

// Shared valid baseline for payments tests. Frozen so a test can't change it for the others.
// Keep case-specific changes inline in each test, e.g. { ...paymentInput, outcome: 'fail' }.

export const bookingId = '019a0000-0000-7000-8000-000000000501';

export const paymentInput: Readonly<CreatePaymentInput> = Object.freeze({ outcome: 'succeed' });

// Before the provider answers: no providerRef yet. amountMinor is the booking's totalMinor.
export const pendingPayment: Readonly<Payment> = Object.freeze({
  id: '019a0000-0000-7000-8000-000000000601',
  bookingId,
  amountMinor: 100_000,
  status: 'pending',
  provider: 'mock',
  providerRef: null,
  createdAt: '2026-12-01T10:01:00.000Z',
  updatedAt: '2026-12-01T10:01:00.000Z',
});

export const succeededCharge: Readonly<ChargeResult> = Object.freeze({
  status: 'succeeded',
  providerRef: 'mock_019a0000-0000-7000-8000-000000000701',
});

export const failedCharge: Readonly<ChargeResult> = Object.freeze({
  status: 'failed',
  providerRef: 'mock_019a0000-0000-7000-8000-000000000702',
});

export const succeededPayment: Readonly<Payment> = Object.freeze({
  ...pendingPayment,
  ...succeededCharge,
  updatedAt: '2026-12-01T10:01:01.000Z',
});

export const failedPayment: Readonly<Payment> = Object.freeze({
  ...pendingPayment,
  ...failedCharge,
  updatedAt: '2026-12-01T10:01:01.000Z',
});
