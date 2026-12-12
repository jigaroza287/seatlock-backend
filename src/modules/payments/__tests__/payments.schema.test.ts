import { describe, expect, it } from 'vitest';
import { createPaymentSchema } from '../payments.schema.js';
import { paymentInput } from './payments.fixtures.js';

describe('createPaymentSchema', () => {
  it.each(['succeed', 'fail'])('accepts outcome "%s"', (outcome) => {
    expect(createPaymentSchema.parse({ outcome })).toEqual({ outcome });
  });

  it.each([
    { reason: 'is missing', body: {} },
    { reason: 'is an unknown value', body: { outcome: 'succeeded' } },
    { reason: 'has the wrong case', body: { outcome: 'Succeed' } },
    { reason: 'is not a string', body: { outcome: true } },
  ])('rejects an outcome that $reason', ({ body }) => {
    const result = createPaymentSchema.safeParse(body);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['outcome']);
  });

  it.each([
    { field: 'amountMinor', value: 1 },
    { field: 'status', value: 'succeeded' },
    { field: 'providerRef', value: 'mock_x' },
  ])('rejects an unknown field: $field', ({ field, value }) => {
    const result = createPaymentSchema.safeParse({ ...paymentInput, [field]: value });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
  });
});
