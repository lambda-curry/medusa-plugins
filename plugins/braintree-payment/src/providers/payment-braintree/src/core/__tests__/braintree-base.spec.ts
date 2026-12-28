import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import type { RefundPaymentInput } from '@medusajs/types';
import BraintreeProviderService from '../../services/braintree-provider';
import type { BraintreeOptions } from '../../types';
import { BraintreeConstructorArgs, BraintreePaymentSessionData } from '../braintree-base';

type RefundHistoryEntry = {
  type?: 'voided' | 'refund';
  transaction?: { id?: string; status?: string };
};

type RefundResultData = {
  transaction?: { id?: string };
  braintreeRefund?: RefundHistoryEntry[] | Record<string, unknown>;
  braintreeRefunds?: RefundHistoryEntry[];
};

const lastRefundEntry = (data: unknown): RefundHistoryEntry | undefined => {
  const history = (data as RefundResultData)?.braintreeRefunds;
  return history?.[history.length - 1];
};

const createService = (overrideOptions?: Partial<BraintreeOptions>) => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
  const cache = { get: jest.fn(), set: jest.fn() } as any;

  const container: BraintreeConstructorArgs = {
    logger,
    cache,
  };

  const options = {
    environment: 'sandbox' as const,
    merchantId: 'merchant',
    publicKey: 'public',
    privateKey: 'private',
    enable3DSecure: false,
    savePaymentMethod: false,
    webhookSecret: 'whsec',
    autoCapture: true,
    logging: false,
    ...overrideOptions,
  } as BraintreeOptions;

  const service = new BraintreeProviderService(container, options);
  return { service, logger, cache };
};

// Stub only the transport so SDK validation, result objects, and webhook signatures stay real.
const buildServiceWithSdk = (overrideOptions?: Partial<BraintreeOptions>) => {
  const fixture = createService(overrideOptions);
  const gateway = fixture.service.init();
  const request = () => jest.fn<(path: string, body?: unknown) => Promise<unknown>>();
  const http = { get: request(), post: request(), put: request(), delete: request() };
  Object.assign(gateway, { http });
  return { ...fixture, gateway, http };
};

const buildService = (overrideOptions?: Partial<BraintreeOptions>) => {
  const { service, logger, cache } = createService(overrideOptions);

  // Replace gateway with a mock implementation
  const gateway = {
    clientToken: { generate: jest.fn() },
    transaction: {
      sale: jest.fn(),
      find: jest.fn(),
      submitForSettlement: jest.fn(),
      void: jest.fn(),
      refund: jest.fn(),
    },
    paymentMethod: { create: jest.fn() },
    customer: { find: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    webhookNotification: { parse: jest.fn() },
    testing: { settle: jest.fn() },
  } as any;

  (service as any).gateway = gateway;

  return { service, gateway, logger, cache };
};

const settledRefundInput = (amount: number, transactionId = 't-settled'): RefundPaymentInput => ({
  amount,
  data: {
    clientToken: 'ct',
    amount: 350000,
    currency_code: 'USD',
    braintreeTransaction: { id: transactionId },
  },
});

describe('BraintreeProviderService core behaviors', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns cached client token when available', async () => {
    const { service, gateway, cache } = buildService();
    cache.get.mockResolvedValueOnce('cached-token');

    const token = await service.getValidClientToken('cust_1', undefined);

    expect(token).toBe('cached-token');
    expect(cache.get).toHaveBeenCalledWith('braintree:clientToken:cust_1');
    expect(gateway.clientToken.generate).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it.each([null, '   ', { token: 'invalid' }])('replaces an unusable cached token (%p)', async (cachedToken) => {
    const { service, gateway, cache } = buildService();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2020-01-01T00:00:00Z'));

    cache.get.mockResolvedValueOnce(cachedToken);
    gateway.clientToken.generate.mockResolvedValueOnce({ success: true, clientToken: 'new-token' });

    const token = await service.getValidClientToken('cust_2', undefined);

    expect(token).toBe('new-token');
    expect(cache.set).toHaveBeenCalledWith('braintree:clientToken:cust_2', 'new-token', 24 * 3600 - 1);
  });

  it('starts each guest session with a fresh SDK token without using the customer cache', async () => {
    const { service, cache, http } = buildServiceWithSdk();
    http.post
      .mockResolvedValueOnce({ clientToken: { value: 'first-token' } })
      .mockResolvedValueOnce({ clientToken: { value: 'second-token' } });

    const input = { amount: 10, currency_code: 'USD', data: { paymentMethodNonce: 'guest-nonce' } };
    const first = await service.initiatePayment({ ...input, context: { idempotency_key: 'session_1' } });
    const second = await service.initiatePayment({ ...input, context: { idempotency_key: 'session_2' } });

    expect(first).toMatchObject({
      id: 'session_1',
      data: { client_token: 'first-token', payment_method_nonce: 'guest-nonce' },
    });
    expect(second.data?.client_token).toBe('second-token');
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it.each([
    { checkout: 'guest', customer: undefined },
    { checkout: 'customer', customer: { id: 'cust_1', email: 'customer@example.com' } },
  ])('rejects $checkout checkout when the SDK returns a token error', async ({ customer }) => {
    const { service, cache, logger, http } = buildServiceWithSdk({ logging: true });
    http.post.mockResolvedValueOnce({ apiErrorResponse: { message: 'Invalid merchant account', errors: {} } });

    await expect(
      service.initiatePayment({
        amount: 10,
        currency_code: 'USD',
        context: { idempotency_key: 'session_1', customer },
      }),
    ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_ARGUMENT, message: 'Failed to generate client token' });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Invalid merchant account'));
    expect(cache.set).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'missing result', response: undefined },
    { reason: 'unsuccessful result', response: { success: false, clientToken: 'do-not-use' } },
    { reason: 'missing token', response: { success: true } },
    { reason: 'blank token', response: { success: true, clientToken: '   ' } },
  ])('never returns or caches a token for a $reason', async ({ response }) => {
    const { service, gateway, cache } = buildService();
    gateway.clientToken.generate.mockResolvedValueOnce(response);

    await expect(service.getValidClientToken('cust_1', undefined)).resolves.toBeNull();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('allows a clean retry after a token request throws', async () => {
    const { service, gateway, cache } = buildService();
    const input = {
      amount: 10,
      currency_code: 'USD',
      context: { idempotency_key: 'session_1', customer: { id: 'cust_1', email: 'customer@example.com' } },
    };
    gateway.clientToken.generate
      .mockRejectedValueOnce(new Error('Gateway timed out'))
      .mockResolvedValueOnce({ success: true, clientToken: 'retry-token' });

    await expect(service.initiatePayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'Failed to generate client token: Gateway timed out',
    });
    expect(cache.set).not.toHaveBeenCalled();

    const session = await service.initiatePayment(input);
    expect(session.data?.client_token).toBe('retry-token');
    expect(cache.set).toHaveBeenCalledWith('braintree:clientToken:cust_1', 'retry-token', expect.any(Number));
  });

  it('authorizePayment creates a sale with decimal string amount (2dp) and returns captured when autoCapture=true', async () => {
    const { service, gateway } = buildService();

    const input = {
      data: {
        clientToken: 'ct',
        amount: 10, // standard unit -> "10.00"
        currency_code: 'USD',
        payment_method_nonce: 'fake-nonce',
      },
      context: {
        idempotency_key: 'idem_1',
        customer: { id: 'cust', email: 'c@example.com' },
      },
    } as any;

    gateway.transaction.sale.mockResolvedValueOnce({ success: true, transaction: { id: 't1' } });
    gateway.transaction.find.mockResolvedValue({ id: 't1', status: 'authorized', amount: '10.00' });

    const result = await service.authorizePayment(input);

    expect(gateway.transaction.sale).toHaveBeenCalled();
    const saleArgs = gateway.transaction.sale.mock.calls[0][0];
    expect(saleArgs.amount).toBe('10.00');
    expect(result.status).toBe('captured');
  });

  it('authorizes a sale with custom_fields and no addresses or line items through the SDK', async () => {
    const { service, http } = buildServiceWithSdk();
    const transaction = { id: 't1', status: 'submitted_for_settlement', amount: '10.00' };
    http.post.mockResolvedValueOnce({ transaction });
    http.get.mockResolvedValue({ transaction });

    const result = await service.authorizePayment({
      data: { amount: 10, currency_code: 'USD', payment_method_nonce: 'fake-nonce' },
      context: { custom_fields: { medusa_payment_session_id: 'sess_123' } },
    });

    expect(result.status).toBe('captured');
    expect(http.post).toHaveBeenCalledWith(expect.any(String), {
      transaction: expect.objectContaining({ customFields: { medusa_payment_session_id: 'sess_123' } }),
    });
  });

  it('forwards addresses and line items and prefers customFields when both aliases are present', async () => {
    const { service, gateway } = buildService();
    const transaction = { id: 't2', status: 'authorized', amount: '10.00' };
    gateway.transaction.sale.mockResolvedValueOnce({ success: true, transaction });
    gateway.transaction.find.mockResolvedValue(transaction);
    const context = {
      billing: { postalCode: '10001' },
      shipping: { postalCode: '90210' },
      lineItems: [{ name: 'Item', kind: 'debit', quantity: '1', unitAmount: '10.00', totalAmount: '10.00' }],
      customFields: { cart_id: 'cart_1' },
    };

    await service.authorizePayment({
      data: { amount: 10, currency_code: 'USD', payment_method_nonce: 'fake-nonce' },
      context: { ...context, custom_fields: { cart_id: 'cart_2' } },
    });

    expect(gateway.transaction.sale).toHaveBeenCalledWith(expect.objectContaining(context));
  });

  it('submits a 3D Secure authorization only once when checkout retries an existing sale', async () => {
    const { service, http } = buildServiceWithSdk({ enable3DSecure: true, autoCapture: false });
    const transaction = { id: 'sale_1-2', status: 'authorized', amount: '10.00' };
    http.post.mockResolvedValueOnce({ transaction });
    http.get.mockResolvedValue({ transaction });

    const first = await service.authorizePayment({
      data: { amount: 10, currency_code: 'USD', payment_method_nonce: 'verified-nonce' },
      context: { billing: { postalCode: '10001' } },
    });
    const retry = await service.authorizePayment({ data: first.data });

    expect(retry.status).toBe('authorized');
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post).toHaveBeenCalledWith(expect.any(String), {
      transaction: expect.objectContaining({
        paymentMethodNonce: 'verified-nonce',
        options: expect.objectContaining({ submitForSettlement: false, threeDSecure: { required: true } }),
      }),
    });
  });

  it('authorizePayment surfaces validation errors when Braintree returns an unknown error message', async () => {
    const { service, gateway } = buildService();

    const input = {
      data: {
        clientToken: 'ct',
        amount: 10,
        currency_code: 'USD',
        payment_method_nonce: 'fake-nonce',
      },
      context: {
        idempotency_key: 'idem_2',
      },
    } as any;

    gateway.transaction.sale.mockResolvedValueOnce({
      success: false,
      message: '',
      errors: {
        deepErrors: () => [
          {
            attribute: 'postalCode',
            code: '81813',
            message: 'Postal code is invalid.',
          },
        ],
      },
      transaction: {},
    });

    await expect(service.authorizePayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      message: 'BT: postalCode: Postal code is invalid. (81813)',
    });
  });

  it('capturePayment submits for settlement when status is authorized', async () => {
    const { service, gateway } = buildService();

    const input = {
      data: {
        clientToken: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    } as any;

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't1', status: 'authorized', amount: '10.00' }) // pre-check
      .mockResolvedValueOnce({ id: 't1', status: 'submitted_for_settlement', amount: '10.00' }); // retrieve after submit
    gateway.transaction.submitForSettlement.mockResolvedValueOnce({ success: true });

    const result = await service.capturePayment(input);

    expect(gateway.transaction.submitForSettlement).toHaveBeenCalledWith('t1', '10.00');

    const data = result.data as unknown as BraintreePaymentSessionData;
    expect(data?.transaction?.id).toBe('t1');
  });

  it('does not submit a second capture when settlement has already started', async () => {
    const { service, gateway } = buildService();
    const transaction = { id: 't1', status: 'submitted_for_settlement', amount: '10.00' };
    gateway.transaction.find.mockResolvedValue(transaction);

    const result = await service.capturePayment({
      data: { amount: 10, currency_code: 'USD', transaction: { id: 't1', status: 'authorized' } },
    });

    expect(result.data?.transaction).toEqual(transaction);
    expect(gateway.transaction.submitForSettlement).not.toHaveBeenCalled();
  });

  it('voids an authorization when deleting a payment and returns its refreshed status', async () => {
    const { service, http } = buildServiceWithSdk();
    const transaction = { id: 'sale_1-2', status: 'authorized' };
    const voided = { ...transaction, status: 'voided' };
    http.get.mockResolvedValueOnce({ transaction }).mockResolvedValueOnce({ transaction: voided });
    http.put.mockResolvedValueOnce({ transaction: voided });

    const result = await service.deletePayment({ data: { amount: 10, currency_code: 'USD', transaction } });

    expect(http.put).toHaveBeenCalledWith(expect.stringMatching(/\/transactions\/sale_1-2\/void$/), null);
    expect(result.data?.transaction).toMatchObject(voided);
  });

  it('refuses to void a sale that settled after the session was saved', async () => {
    const { service, gateway } = buildService();
    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'settled' });

    await expect(
      service.cancelPayment({
        data: { amount: 10, currency_code: 'USD', transaction: { id: 't1', status: 'authorized' } },
      }),
    ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND });
    expect(gateway.transaction.void).not.toHaveBeenCalled();
  });

  it('refundPayment voids when transaction is authorized', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 5, // standard unit, will be converted internally
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'authorized' });
    gateway.transaction.void.mockResolvedValueOnce({ success: true });
    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'voided' });

    const result = await service.refundPayment(input);

    expect(gateway.transaction.void).toHaveBeenCalledWith('t1');
    expect((result.data as RefundResultData)?.transaction?.id).toBe('t1');
    const entry = lastRefundEntry(result.data);
    expect(entry?.type).toBe('voided');
    expect(entry?.transaction?.id).toBe('t1');
  });

  it('refundPayment throws when disableVoidTransactions and status is authorized', async () => {
    const { service, gateway } = buildService({ disableVoidTransactions: true });

    const input: RefundPaymentInput = {
      amount: 5,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'authorized' });

    await expect(service.refundPayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: "Braintree transaction with ID t1 cannot be refunded right now because it's in status authorized",
    });
    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
  });

  it('refundPayment voids a full unsettled sale when disableVoidTransactions is enabled', async () => {
    const { service, gateway } = buildService({ disableVoidTransactions: true });

    const input: RefundPaymentInput = {
      amount: 10,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't1', status: 'submitted_for_settlement', amount: '10.00' })
      .mockResolvedValueOnce({ id: 't1', status: 'voided', amount: '10.00' });
    gateway.transaction.void.mockResolvedValueOnce({ success: true });

    const result = await service.refundPayment(input);

    expect(gateway.transaction.void).toHaveBeenCalledWith('t1');
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
    expect(lastRefundEntry(result.data)?.type).toBe('voided');
    expect(lastRefundEntry(result.data)?.transaction?.id).toBe('t1');
  });

  it('refundPayment throws for a partial unsettled sale when disableVoidTransactions is enabled', async () => {
    const { service, gateway } = buildService({ disableVoidTransactions: true });

    const input: RefundPaymentInput = {
      amount: 5,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({
      id: 't1',
      status: 'submitted_for_settlement',
      amount: '10.00',
    });

    await expect(service.refundPayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message:
        "Braintree transaction with ID t1 cannot be refunded right now because it's in status submitted_for_settlement",
    });
    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
  });

  it('refundPayment refunds settled transactions when disableVoidTransactions is enabled', async () => {
    const { service, gateway } = buildService({ disableVoidTransactions: true });

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't-settled', status: 'settled' })
      .mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      transaction: { id: 'r-settled', status: 'submitted_for_settlement' },
    });

    const result = await service.refundPayment(settledRefundInput(10));

    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).toHaveBeenCalledWith('t-settled', '10.00');
    expect((result.data as RefundResultData)?.transaction?.id).toBe('t-settled');
    expect(lastRefundEntry(result.data)?.type).toBe('refund');
    expect(lastRefundEntry(result.data)?.transaction?.id).toBe('r-settled');
  });

  it('refundPayment appends to existing braintreeRefunds history', async () => {
    const { service, gateway } = buildService();
    const priorEntry = {
      type: 'refund' as const,
      transaction: { id: 'r-prior', status: 'submitted_for_settlement' },
    };

    const input: RefundPaymentInput = {
      amount: 3,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
        braintreeRefunds: [priorEntry],
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      transaction: { id: 'r-new', status: 'submitted_for_settlement' },
    });

    const result = await service.refundPayment(input);
    const history = (result.data as RefundResultData)?.braintreeRefunds;

    expect((result.data as RefundResultData)?.transaction?.id).toBe('t1');
    expect(history).toHaveLength(2);
    expect(history?.[0]).toMatchObject(priorEntry);
    expect(history?.[1]?.type).toBe('refund');
    expect(history?.[1]?.transaction?.id).toBe('r-new');
    expect((result.data as RefundResultData)?.braintreeRefund).toBeUndefined();
  });

  it('refundPayment keeps the original sale id across sequential partial refunds', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 3,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find.mockResolvedValue({ id: 't1', status: 'settled' });
    gateway.transaction.refund
      .mockResolvedValueOnce({ success: true, transaction: { id: 'r1' } })
      .mockResolvedValueOnce({ success: true, transaction: { id: 'r2' } });

    const first = await service.refundPayment(input);
    const firstData = first.data as RefundResultData;

    expect(gateway.transaction.refund).toHaveBeenCalledWith('t1', '3.00');
    expect(firstData?.transaction?.id).toBe('t1');
    expect(firstData?.braintreeRefunds).toHaveLength(1);
    expect(firstData?.braintreeRefunds?.[0]?.transaction?.id).toBe('r1');

    const second = await service.refundPayment({ amount: 2, data: first.data });
    const secondData = second.data as RefundResultData;

    expect(gateway.transaction.refund).toHaveBeenNthCalledWith(2, 't1', '2.00');
    expect(secondData?.transaction?.id).toBe('t1');
    expect(secondData?.braintreeRefunds).toHaveLength(2);
    expect(secondData?.braintreeRefunds?.[0]?.transaction?.id).toBe('r1');
    expect(secondData?.braintreeRefunds?.[1]?.transaction?.id).toBe('r2');
  });

  it('refundPayment migrates leftover braintreeRefund array onto braintreeRefunds', async () => {
    const { service, gateway } = buildService();
    const priorEntry = {
      type: 'refund' as const,
      transaction: { id: 'r-prior', status: 'submitted_for_settlement' },
    };

    const input: RefundPaymentInput = {
      amount: 3,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
        braintreeRefund: [priorEntry],
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      transaction: { id: 'r-new', status: 'submitted_for_settlement' },
    });

    const result = await service.refundPayment(input);
    const history = (result.data as RefundResultData)?.braintreeRefunds;

    expect(history).toHaveLength(2);
    expect(history?.[0]).toMatchObject(priorEntry);
    expect(history?.[1]?.type).toBe('refund');
    expect(history?.[1]?.transaction?.id).toBe('r-new');
    expect((result.data as RefundResultData)?.braintreeRefund).toBeUndefined();
  });

  it('refundPayment prefers braintreeRefunds when both history keys are present', async () => {
    const { service, gateway } = buildService();
    const pluralEntry = {
      type: 'refund' as const,
      transaction: { id: 'r-plural', status: 'submitted_for_settlement' },
    };
    const singularEntry = {
      type: 'refund' as const,
      transaction: { id: 'r-singular', status: 'submitted_for_settlement' },
    };

    const input: RefundPaymentInput = {
      amount: 3,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
        braintreeRefunds: [pluralEntry],
        braintreeRefund: [singularEntry],
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      transaction: { id: 'r-new', status: 'submitted_for_settlement' },
    });

    const result = await service.refundPayment(input);
    const history = (result.data as RefundResultData)?.braintreeRefunds;

    expect(history).toHaveLength(2);
    expect(history?.[0]).toMatchObject(pluralEntry);
    expect(history?.[1]?.transaction?.id).toBe('r-new');
    expect((result.data as RefundResultData)?.braintreeRefund).toBeUndefined();
  });

  it('refundPayment voids when transaction is submitted_for_settlement', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 10, // standard unit
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'submitted_for_settlement' });
    gateway.transaction.void.mockResolvedValueOnce({ success: true });
    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'voided' });

    const result = await service.refundPayment(input);

    expect(gateway.transaction.void).toHaveBeenCalledWith('t1');
    const entry = lastRefundEntry(result.data);
    expect(entry?.type).toBe('voided');
    expect(entry?.transaction?.id).toBe('t1');
  });

  it('refundPayment refunds with 2dp when transaction is settling', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 7.5, // -> "7.50"
      data: {
        clientToken: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't2' },
      },
    };

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't2', status: 'settling' })
      .mockResolvedValueOnce({ id: 't2', status: 'settling' });
    gateway.transaction.refund.mockResolvedValueOnce({ success: true, transaction: { id: 'r2' } });

    const result = await service.refundPayment(input);

    expect(gateway.transaction.refund).toHaveBeenCalledWith('t2', '7.50');
    expect((result.data as RefundResultData)?.transaction?.id).toBe('t2');
    const entry = lastRefundEntry(result.data);
    expect(entry?.type).toBe('refund');
    expect(entry?.transaction?.id).toBe('r2');
  });

  it('refundPayment throws for non-refundable statuses', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 5,
      data: {
        clientToken: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't3' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't3', status: 'failed' });

    await expect(service.refundPayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.NOT_FOUND,
      message: "Braintree transaction with ID t3 cannot be refunded because it's in status failed",
    });
    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
  });

  it('refundPayment throws when transaction is already voided', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 10,
      data: {
        clientToken: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't-voided' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-voided', status: 'voided' });

    await expect(service.refundPayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.NOT_FOUND,
      message: "Braintree transaction with ID t-voided cannot be refunded because it's in status voided",
    });
    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
  });

  it('refundPayment refunds with 2dp decimal string when transaction is settled', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 5.001, // -> "5.00"
      data: {
        clientToken: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't2' },
      },
    };

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't2', status: 'settled' }) // retrieveTransaction
      .mockResolvedValueOnce({ id: 't2', status: 'settled' }); // updated after refund
    gateway.transaction.refund.mockResolvedValueOnce({ success: true, transaction: { id: 'r1' } });

    const result = await service.refundPayment(input);

    expect(gateway.transaction.refund).toHaveBeenCalledWith('t2', '5.00');
    expect((result.data as RefundResultData)?.transaction?.id).toBe('t2');
    const entry = lastRefundEntry(result.data);
    expect(entry?.type).toBe('refund');
    expect(entry?.transaction?.id).toBe('r1');
  });

  it('refundPayment throws PAYMENT_AUTHORIZATION_ERROR with processor code 2005 on decline', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: false,
      message: '',
      transaction: {
        status: 'processor_declined',
        processorResponseText: 'Invalid Credit Card Number',
        processorResponseCode: '2005',
      },
    });

    await expect(service.refundPayment(settledRefundInput(2005))).rejects.toMatchObject({
      type: MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      message: 'Invalid Credit Card Number (2005)',
    });
  });

  it('refundPayment throws PAYMENT_AUTHORIZATION_ERROR on settlement_declined', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: false,
      message: '',
      transaction: {
        status: 'settlement_declined',
        processorSettlementResponseText: 'Settlement Declined',
        processorSettlementResponseCode: '4001',
      },
    });

    await expect(service.refundPayment(settledRefundInput(50))).rejects.toMatchObject({
      type: MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      message: 'Settlement Declined (4001)',
    });
  });

  it('refundPayment throws INVALID_DATA for validation-only refund failures', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: false,
      message: '',
      errors: {
        deepErrors: () => [
          {
            attribute: 'amount',
            code: '91517',
            message: 'Refund amount is too large.',
          },
        ],
      },
      transaction: {},
    });

    await expect(service.refundPayment(settledRefundInput(9999))).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'BT: amount: Refund amount is too large. (91517)',
    });
  });

  it('refundPayment does not double-wrap handled decline errors', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: false,
      message: 'Gateway rejected refund',
      transaction: {
        status: 'processor_declined',
        processorResponseText: 'Invalid Credit Card Number',
        processorResponseCode: '2005',
      },
    });

    await expect(service.refundPayment(settledRefundInput(2005))).rejects.not.toThrow(
      /Failed to create Braintree refund/,
    );
  });

  it('refundPayment treats processor_declined status as failure even when success is true', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-settled', status: 'settled' });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      message: '',
      transaction: {
        status: 'processor_declined',
        processorResponseText: 'Expired Card',
        processorResponseCode: '2004',
      },
    });

    await expect(service.refundPayment(settledRefundInput(2004))).rejects.toMatchObject({
      type: MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      message: 'Expired Card (2004)',
    });
  });

  it('refundPayment void failure surfaces processor decline details', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 10,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't-void' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't-void', status: 'authorized' });
    gateway.transaction.void.mockResolvedValueOnce({
      success: false,
      message: '',
      transaction: {
        status: 'processor_declined',
        processorResponseText: 'Do Not Honor',
        processorResponseCode: '2000',
      },
    });

    await expect(service.refundPayment(input)).rejects.toMatchObject({
      type: MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      message: 'Do Not Honor (2000)',
    });
  });

  it('refundPayment settles then refunds when testForceSettled is enabled in sandbox', async () => {
    const { service, gateway } = buildService({ environment: 'sandbox', testForceSettled: true });

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't-force', status: 'authorized' })
      .mockResolvedValueOnce({ id: 't-force', status: 'settled' });
    gateway.testing.settle.mockResolvedValueOnce({ success: true });
    gateway.transaction.refund.mockResolvedValueOnce({
      success: true,
      transaction: { id: 'r-force', status: 'submitted_for_settlement' },
    });

    const result = await service.refundPayment(settledRefundInput(10, 't-force'));

    expect(gateway.testing.settle).toHaveBeenCalledWith('t-force');
    expect(gateway.transaction.void).not.toHaveBeenCalled();
    expect(gateway.transaction.refund).toHaveBeenCalledWith('t-force', '10.00');
    expect((result.data as RefundResultData)?.transaction?.id).toBe('t-force');
    const forceEntry = lastRefundEntry(result.data);
    expect(forceEntry?.type).toBe('refund');
    expect(forceEntry?.transaction?.id).toBe('r-force');
  });

  it('refundPayment ignores testForceSettled outside sandbox and voids authorized transactions', async () => {
    const { service, gateway, logger } = buildService({ environment: 'production', testForceSettled: true });

    gateway.transaction.find
      .mockResolvedValueOnce({ id: 't-prod', status: 'authorized' })
      .mockResolvedValueOnce({ id: 't-prod', status: 'voided' });
    gateway.transaction.void.mockResolvedValueOnce({ success: true, transaction: { id: 't-prod', status: 'voided' } });

    const result = await service.refundPayment(settledRefundInput(10, 't-prod'));

    expect(gateway.testing.settle).not.toHaveBeenCalled();
    expect(gateway.transaction.void).toHaveBeenCalledWith('t-prod');
    expect(gateway.transaction.refund).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      '[Braintree refund] testForceSettled ignored — only supported when environment is sandbox',
    );
    const prodEntry = lastRefundEntry(result.data);
    expect(prodEntry?.type).toBe('voided');
    expect(prodEntry?.transaction?.id).toBe('t-prod');
  });

  it('refundPayment tolerates legacy non-array braintreeRefund session data', async () => {
    const { service, gateway } = buildService();

    const input: RefundPaymentInput = {
      amount: 5,
      data: {
        client_token: 'ct',
        amount: 1000,
        currency_code: 'USD',
        braintreeTransaction: { id: 't1' },
        braintreeRefund: { success: true, type: 'void' },
      },
    };

    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'authorized' });
    gateway.transaction.void.mockResolvedValueOnce({ success: true });
    gateway.transaction.find.mockResolvedValueOnce({ id: 't1', status: 'voided' });

    const result = await service.refundPayment(input);
    const history = (result.data as RefundResultData)?.braintreeRefunds;

    expect(Array.isArray(history)).toBe(true);
    expect(history).toHaveLength(1);
    expect(history?.[0]?.type).toBe('voided');
    expect((result.data as RefundResultData)?.braintreeRefund).toBeUndefined();
  });

  it('vaults a nonce under the Braintree customer ID returned when creating the account holder', async () => {
    const { service, http } = buildServiceWithSdk();
    const customer = { id: 'medusa_1', email: 'customer@example.com' };
    http.post
      .mockResolvedValueOnce({ customer: { id: 'bt_1-2' } })
      .mockResolvedValueOnce({ creditCard: { token: 'card_1' } });

    const holder = await service.createAccountHolder({ context: { customer } });
    const saved = await service.savePaymentMethod({
      data: { amount: 10, currency_code: 'USD', payment_method_nonce: 'card-nonce' },
      context: { account_holder: { data: holder.data! }, customer },
    });

    expect(http.post).toHaveBeenLastCalledWith(expect.stringMatching(/\/payment_methods$/), {
      paymentMethod: { customerId: 'bt_1-2', paymentMethodNonce: 'card-nonce' },
    });
    expect(saved.id).toBe('card_1');
  });

  it('preserves existing customer details when updating only the email', async () => {
    const { service, http } = buildServiceWithSdk();
    const customer = { id: 'bt_1-2', firstName: 'Sam', lastName: 'Lee', email: 'old@example.com' };
    const email = 'new@example.com';
    http.get.mockResolvedValueOnce({ customer });
    http.put.mockResolvedValueOnce({ customer: { ...customer, email } });

    const result = await service.updateAccountHolder({
      context: { account_holder: { data: { id: customer.id } }, customer: { id: 'medusa_1', email } },
    });

    expect(http.put).toHaveBeenCalledWith(expect.stringMatching(/\/customers\/bt_1-2$/), {
      customer: expect.objectContaining({ firstName: 'Sam', lastName: 'Lee', email }),
    });
    expect(result.data?.email).toBe(email);
  });

  it('does not delete a customer if the SDK rejects the stored ID', async () => {
    const { service, http } = buildServiceWithSdk();

    await expect(
      service.deleteAccountHolder({ context: { account_holder: { data: { id: 'invalid id' } } } }),
    ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA });
    expect(http.get).not.toHaveBeenCalled();
    expect(http.delete).not.toHaveBeenCalled();
  });

  it('getPaymentStatus maps provider status correctly', async () => {
    const { service, gateway } = buildService();
    const input = { data: { braintreeTransaction: { id: 't3' } } } as any;
    gateway.transaction.find.mockResolvedValueOnce({ id: 't3', status: 'failed' });

    const result = await service.getPaymentStatus(input);
    expect(result.status).toBe('error');
  });

  it('getWebhookActionAndData returns successful for transaction_settled', async () => {
    const { service, gateway } = buildService();
    const payloadStr = 'bt_signature=s&bt_payload=p';
    gateway.webhookNotification.parse.mockResolvedValueOnce({
      kind: 'transaction_settled',
      transaction: { id: 't4' },
    });
    gateway.transaction.find.mockResolvedValueOnce({
      id: 't4',
      amount: '12.34',
      customFields: { medusa_payment_session_id: 'sess_123' },
    });

    const result = await service.getWebhookActionAndData({ data: payloadStr } as any);
    expect(result.action).toBe(PaymentActions.SUCCESSFUL);
    expect((result as any).data.session_id).toBe('sess_123');
  });

  it('matches a signed settlement decline using the camelCase session ID returned by the SDK', async () => {
    const { service, gateway, http } = buildServiceWithSdk();
    const sample = await gateway.webhookTesting.sampleNotification('transaction_settlement_declined', 't4');
    const transaction = { id: 't4', amount: '12.34', customFields: { medusaPaymentSessionId: 'sess_123' } };
    http.get.mockResolvedValueOnce({ transaction });

    const result = await service.getWebhookActionAndData({
      data: { ...sample },
      rawData: new URLSearchParams({ ...sample }).toString(),
      headers: {},
    });

    expect(result).toEqual({ action: PaymentActions.FAILED, data: { session_id: 'sess_123', amount: '12.34' } });
  });

  it('getWebhookActionAndData tolerates transactions without customFields', async () => {
    const { service, gateway } = buildService();
    gateway.webhookNotification.parse.mockResolvedValueOnce({
      kind: 'transaction_settled',
      transaction: { id: 't-foreign' },
    });
    gateway.transaction.find.mockResolvedValueOnce({
      id: 't-foreign',
      amount: '1.00',
    });

    const result = await service.getWebhookActionAndData({
      data: 'bt_signature=s&bt_payload=p',
    } as any);

    expect(result.action).toBe(PaymentActions.SUCCESSFUL);
    expect((result as any).data.session_id).toBe('');
  });

  it('authorizePayment fails clearly when sale Result omits transaction id', async () => {
    const { service, gateway } = buildService();

    gateway.transaction.sale.mockResolvedValueOnce({ success: true, transaction: undefined });

    await expect(
      service.authorizePayment({
        data: {
          clientToken: 'ct',
          amount: 10,
          currency_code: 'USD',
          payment_method_nonce: 'fake-nonce',
        },
        context: { idempotency_key: 'idem_missing_tx' },
      } as any),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'Braintree sale succeeded without a transaction id',
    });
  });

  it('authorizePayment preserves sync error when orphan void rejects', async () => {
    const { service, gateway, logger } = buildService();

    gateway.transaction.sale.mockResolvedValueOnce({ success: true, transaction: { id: 't-orphan' } });
    gateway.transaction.find.mockRejectedValueOnce(new Error('sync failed'));
    gateway.transaction.void.mockRejectedValueOnce(new Error('void network error'));

    await expect(
      service.authorizePayment({
        data: {
          clientToken: 'ct',
          amount: 10,
          currency_code: 'USD',
          payment_method_nonce: 'fake-nonce',
        },
        context: { idempotency_key: 'idem_orphan_reject' },
      } as any),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: expect.stringContaining('sync payment session'),
    });

    expect(gateway.transaction.void).toHaveBeenCalledWith('t-orphan');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to void orphan Braintree transaction t-orphan'),
      expect.any(Error),
    );
  });

  it('authorizePayment preserves sync error when orphan void returns success false', async () => {
    const { service, gateway, logger } = buildService();

    gateway.transaction.sale.mockResolvedValueOnce({ success: true, transaction: { id: 't-orphan2' } });
    gateway.transaction.find.mockRejectedValueOnce(new Error('sync failed'));
    gateway.transaction.void.mockResolvedValueOnce({
      success: false,
      message: 'Cannot void',
      transaction: { status: 'processor_declined', processorResponseText: 'Do Not Honor' },
    });

    await expect(
      service.authorizePayment({
        data: {
          clientToken: 'ct',
          amount: 10,
          currency_code: 'USD',
          payment_method_nonce: 'fake-nonce',
        },
        context: { idempotency_key: 'idem_orphan_false' },
      } as any),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: expect.stringContaining('sync payment session'),
    });

    expect(gateway.transaction.void).toHaveBeenCalledWith('t-orphan2');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to void orphan Braintree transaction t-orphan2 after sync failure'),
    );
  });

  it('getWebhookActionAndData returns NOT_SUPPORTED for webhook parse failures', async () => {
    const { service, gateway, logger } = buildService();
    gateway.webhookNotification.parse.mockRejectedValueOnce(new Error('invalid signature'));

    const result = await service.getWebhookActionAndData({
      data: 'bt_signature=bad&bt_payload=x',
    } as any);

    expect(result.action).toBe(PaymentActions.NOT_SUPPORTED);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('webhook validation failed'));
  });
});
