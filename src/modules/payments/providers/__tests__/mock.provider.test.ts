import { describe, expect, it } from 'vitest';
import { MockPaymentProvider } from '../mock.provider.js';

const mockRef = /^mock_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('MockPaymentProvider', () => {
  const provider = new MockPaymentProvider();

  it('is named mock, the value stored in payments.provider', () => {
    expect(provider.name).toBe('mock');
  });

  it.each([
    { outcome: 'succeed', status: 'succeeded' },
    { outcome: 'fail', status: 'failed' },
  ] as const)('returns $status for "$outcome"', async ({ outcome, status }) => {
    await expect(provider.charge(100_000, outcome)).resolves.toEqual({
      status,
      providerRef: expect.stringMatching(mockRef) as string,
    });
  });

  it('returns a new providerRef on every charge', async () => {
    const first = await provider.charge(100_000, 'succeed');
    const second = await provider.charge(100_000, 'succeed');

    expect(first.providerRef).not.toBe(second.providerRef);
  });
});
