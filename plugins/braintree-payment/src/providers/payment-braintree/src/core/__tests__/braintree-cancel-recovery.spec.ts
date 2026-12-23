import { expect, jest, test } from '@jest/globals';
import type { CancelPaymentInput } from '@medusajs/framework/types';
import { logger } from '@medusajs/framework/logger';
import BraintreeProviderService from '../../services/braintree-provider';

type Transaction = { id: string; status: string; amount: string };
type Fixture = {
  provider: BraintreeProviderService;
  find: jest.Mock<() => Promise<Transaction>>;
  voidPayment: jest.Mock<(id: string) => Promise<unknown>>;
};

function arrange(): Fixture {
  const provider = new BraintreeProviderService(
    {
      logger,
      cache: {
        get: async <T>(): Promise<T | null> => null,
        set: async (): Promise<void> => undefined,
        invalidate: async (): Promise<void> => undefined,
      },
    },
    {
      environment: 'sandbox',
      merchantId: 'merchant',
      publicKey: 'public',
      privateKey: 'private',
      clientId: 'client',
      clientSecret: 'secret',
      enable3DSecure: false,
      savePaymentMethod: false,
      webhookSecret: 'webhook',
      autoCapture: false,
      logging: false,
    }
  );
  const find = jest.fn<() => Promise<Transaction>>();
  const voidPayment = jest.fn<(id: string) => Promise<unknown>>();
  Object.defineProperty(provider, 'gateway', { value: { transaction: { find, void: voidPayment } } });
  return { provider, find, voidPayment };
}

const input: CancelPaymentInput = {
  data: { amount: 100, currency_code: 'usd', transaction: { id: 'sale_1' }, order_id: 'order_1' },
};

test('reconciles an already voided transaction without another void', async (): Promise<void> => {
  const f = arrange();
  f.find.mockResolvedValue({ id: 'sale_1', status: 'voided', amount: '100.00' });
  await expect(f.provider.cancelPayment(input)).resolves.toEqual({
    data: { ...input.data, transaction: { id: 'sale_1', status: 'voided', amount: '100.00' } },
  });
  expect(f.find).toHaveBeenCalledWith('sale_1');
  expect(f.voidPayment).not.toHaveBeenCalled();
});

test('confirms the same transaction is voided after a successful cancel', async (): Promise<void> => {
  const f = arrange();
  f.find
    .mockResolvedValueOnce({ id: 'sale_1', status: 'authorized', amount: '100.00' })
    .mockResolvedValueOnce({ id: 'sale_1', status: 'voided', amount: '100.00' });
  f.voidPayment.mockResolvedValue({ success: true });
  await expect(f.provider.cancelPayment(input)).resolves.toMatchObject({
    data: { transaction: { id: 'sale_1', status: 'voided' } },
  });
  expect(f.voidPayment).toHaveBeenCalledTimes(1);
  expect(f.voidPayment).toHaveBeenCalledWith('sale_1');
});

test('retries a lost void response by reconciling the gateway transaction', async (): Promise<void> => {
  const f = arrange();
  let status = 'authorized';
  f.find.mockImplementation(async (): Promise<Transaction> => ({ id: 'sale_1', status, amount: '100.00' }));
  f.voidPayment.mockImplementation(async (): Promise<never> => {
    status = 'voided';
    throw new Error('Void response lost');
  });
  await expect(f.provider.cancelPayment(input)).rejects.toThrow('Void response lost');
  await expect(f.provider.cancelPayment(input)).resolves.toMatchObject({
    data: { transaction: { id: 'sale_1', status: 'voided' } },
  });
  expect(f.voidPayment).toHaveBeenCalledTimes(1);
});

test('rejects a voided transaction belonging to a different payment', async (): Promise<void> => {
  const f = arrange();
  f.find.mockResolvedValue({ id: 'foreign_sale', status: 'voided', amount: '100.00' });
  await expect(f.provider.cancelPayment(input)).rejects.toThrow();
  expect(f.voidPayment).not.toHaveBeenCalled();
});

test('rejects an unconfirmed void even when the void response reports success', async (): Promise<void> => {
  const f = arrange();
  f.find.mockResolvedValue({ id: 'sale_1', status: 'authorized', amount: '100.00' });
  f.voidPayment.mockResolvedValue({ success: true });
  await expect(f.provider.cancelPayment(input)).rejects.toThrow();
  expect(f.voidPayment).toHaveBeenCalledTimes(1);
});

test('rejects confirmation for a different transaction after void', async (): Promise<void> => {
  const f = arrange();
  f.find
    .mockResolvedValueOnce({ id: 'sale_1', status: 'authorized', amount: '100.00' })
    .mockResolvedValueOnce({ id: 'foreign_sale', status: 'voided', amount: '100.00' });
  f.voidPayment.mockResolvedValue({ success: true });
  await expect(f.provider.cancelPayment(input)).rejects.toThrow();
});

test('missing transaction identity cannot acknowledge cancellation', async (): Promise<void> => {
  const f = arrange();
  await expect(f.provider.cancelPayment({ data: { amount: 100, currency_code: 'usd' } })).rejects.toThrow();
  expect(f.find).not.toHaveBeenCalled();
});

test('gateway lookup failure cannot acknowledge cancellation', async (): Promise<void> => {
  const f = arrange();
  f.find.mockRejectedValue(new Error('Gateway unavailable'));
  await expect(f.provider.cancelPayment(input)).rejects.toThrow('Gateway unavailable');
  expect(f.voidPayment).not.toHaveBeenCalled();
});

test('a settled transaction cannot be acknowledged as canceled', async (): Promise<void> => {
  const f = arrange();
  f.find.mockResolvedValue({ id: 'sale_1', status: 'settled', amount: '100.00' });
  await expect(f.provider.cancelPayment(input)).rejects.toThrow();
  expect(f.voidPayment).not.toHaveBeenCalled();
});
