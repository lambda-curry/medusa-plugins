import { expect, jest, test } from '@jest/globals';
import { MedusaError } from '@medusajs/framework/utils';
import BraintreeImportService from '../../services/braintree-import';
import BraintreeProviderService from '../../services/braintree-provider';
import type { BraintreeOptions } from '../../types';
import type { BraintreeConstructorArgs } from '../braintree-base';

function arrange(
  Provider: typeof BraintreeProviderService | typeof BraintreeImportService = BraintreeProviderService,
  options: Partial<BraintreeOptions> = {},
) {
  const container = {
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    cache: { get: jest.fn(), set: jest.fn() },
  } as unknown as BraintreeConstructorArgs;
  const service = new Provider(container, {
    environment: 'sandbox',
    clientId: 'client',
    clientSecret: 'secret',
    merchantId: 'merchant',
    publicKey: 'public',
    privateKey: 'private',
    enable3DSecure: false,
    savePaymentMethod: false,
    webhookSecret: 'whsec',
    autoCapture: true,
    ...options,
  });
  // Exercise the installed SDK, including the request body it sends to the gateway.
  const request = () => jest.fn<(path: string, body?: unknown) => Promise<unknown>>();
  const http = { get: request(), post: request(), put: request() };
  Object.assign(service['gateway'], { http });
  return { service, http };
}

const data = { amount: 10, currency_code: 'usd', transaction: { id: 'sale' }, order_id: 'order' };
const context = { idempotency_key: 'refund-1' };
const settled = { id: 'sale', status: 'settled', amount: '10.00' };
const pending = { ...settled, status: 'submitted_for_settlement' };
const voided = { ...settled, status: 'voided' };

test('reuses the refund request key after a lost response and keeps distinct equal refunds separate', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: settled });
  http.post
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ transaction: { id: 'credit1' } })
    .mockResolvedValueOnce({ transaction: { id: 'credit2' } });
  const input = { amount: 3, data, context };

  await expect(service.refundPayment(input)).rejects.toThrow();
  const recovered = await service.refundPayment(input);
  const next = await service.refundPayment({
    amount: 3,
    data: recovered.data,
    context: { idempotency_key: 'refund-2' },
  });

  const path = '/merchants/merchant/transactions/sale/refund';
  expect(http.post.mock.calls).toEqual([
    [path, { transaction: { amount: '3.00', apiRequestKey: 'refund-1' } }],
    [path, { transaction: { amount: '3.00', apiRequestKey: 'refund-1' } }],
    [path, { transaction: { amount: '3.00', apiRequestKey: 'refund-2' } }],
  ]);
  expect(next.data?.braintreeRefunds).toMatchObject([
    { type: 'refund', transaction: { id: 'credit1' } },
    { type: 'refund', transaction: { id: 'credit2' } },
  ]);
});

test('records a replayed Braintree credit only once', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ transaction: { id: 'credit1' } });
  const first = await service.refundPayment({ amount: 3, data, context });
  const retry = await service.refundPayment({ amount: 3, data: first.data, context });

  expect(retry.data?.braintreeRefunds).toMatchObject([{ type: 'refund', transaction: { id: 'credit1' } }]);
});

test('recovers a keyed full-sale void after a lost response without voiding twice', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValueOnce({ transaction: pending }).mockResolvedValue({ transaction: voided });
  http.put.mockRejectedValueOnce(new Error('connection lost'));
  const input = { amount: 10, data, context };

  await expect(service.refundPayment(input)).rejects.toThrow();
  const recovered = await service.refundPayment(input);
  const retry = await service.refundPayment({ ...input, data: recovered.data });

  expect(http.put.mock.calls).toEqual([
    ['/merchants/merchant/transactions/sale/void', { transaction: { apiRequestKey: 'refund-1' } }],
  ]);
  expect(http.post).not.toHaveBeenCalled();
  expect(retry.data?.braintreeRefunds).toMatchObject([{ type: 'voided', transaction: voided }]);
});

test('requires a key to recognize a previously voided sale as a full refund', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: voided });
  await expect(service.refundPayment({ amount: 10, data })).rejects.toMatchObject({
    type: MedusaError.Types.NOT_FOUND,
  });
  expect(http.put).not.toHaveBeenCalled();
});

test('a blank key cannot enable recovery of a void', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: voided });
  await expect(service.refundPayment({ amount: 10, data, context: { idempotency_key: '  ' } })).rejects.toMatchObject({
    type: MedusaError.Types.NOT_FOUND,
  });
  expect(http.put).not.toHaveBeenCalled();
});

test('rejects a partial refund of a voided sale', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: voided });
  await expect(service.refundPayment({ amount: 3, data, context })).rejects.toThrow();
  expect(http.post).not.toHaveBeenCalled();
  expect(http.put).not.toHaveBeenCalled();
});

test('rejects a full refund when the voided sale belongs to another transaction', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: { ...voided, id: 'other' } });
  await expect(service.refundPayment({ amount: 10, data, context })).rejects.toMatchObject({
    type: MedusaError.Types.UNEXPECTED_STATE,
  });
});

test('keys an imported refund and counts a replayed credit once', async () => {
  const { service, http } = arrange(BraintreeImportService);
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ transaction: { id: 'credit1' } });
  const first = await service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context });
  const retry = await service.refundPayment({ amount: 3, data: first.data, context });

  expect(http.post).toHaveBeenCalledWith('/merchants/merchant/transactions/sale/refund', {
    transaction: { amount: '3.00', apiRequestKey: 'refund-1' },
  });
  expect(retry.data?.refundedTotal).toBe(3);
});

test('a new imported refund preserves the legacy credit when it replaces transaction', async () => {
  const { service, http } = arrange(BraintreeImportService);
  http.get.mockResolvedValue({ transaction: settled });
  http.post
    .mockResolvedValueOnce({ transaction: { id: 'credit2' } })
    .mockResolvedValueOnce({ transaction: { id: 'credit1' } });
  const previous = { transactionId: 'sale', transaction: { id: 'credit1' }, refundedTotal: 3 };
  const next = await service.refundPayment({
    amount: 3,
    data: previous,
    context: { idempotency_key: 'refund-2' },
  });
  expect(next.data).toMatchObject({
    transaction: { id: 'credit2' },
    refundedTotal: 6,
    braintreeRefundIds: ['credit1', 'credit2'],
  });

  const replay = await service.refundPayment({ amount: 3, data: next.data, context });
  expect(replay.data?.refundedTotal).toBe(6);
  expect(replay.data?.braintreeRefundIds).toEqual(['credit1', 'credit2']);
});

test('a first imported credit records only its own ID even without a request key', async () => {
  const { service, http } = arrange(BraintreeImportService);
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ transaction: { id: 'credit1' } });
  const result = await service.refundPayment({ amount: 3, data: { transactionId: 'sale', transaction: settled } });
  expect(result.data?.braintreeRefundIds).toEqual(['credit1']);
});

test('an older imported refund replay preserves distinct credits of the same amount', async () => {
  const { service, http } = arrange(BraintreeImportService);
  http.get.mockResolvedValue({ transaction: settled });
  http.post
    .mockResolvedValueOnce({ transaction: { id: 'credit1' } })
    .mockResolvedValueOnce({ transaction: { id: 'credit2' } })
    .mockResolvedValueOnce({ transaction: { id: 'credit1' } });
  const first = await service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context });
  const second = await service.refundPayment({
    amount: 3,
    data: first.data,
    context: { idempotency_key: 'refund-2' },
  });
  const retry = await service.refundPayment({ amount: 3, data: second.data, context });

  expect(second.data?.refundedTotal).toBe(6);
  expect(retry.data?.refundedTotal).toBe(6);
});

test.each([
  'API request key already in use',
  'Transaction cannot be refunded',
  'Transaction has already been refunded',
])('a keyed imported refund surfaces "%s" without creating a local credit', async (message) => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockRejectedValue(new Error(message));
  await expect(service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context })).rejects.toMatchObject({
    type: MedusaError.Types.INVALID_DATA,
    message: `Failed to refund Braintree transaction sale (request refund-1): ${message}`,
  });
});

test('an unsettled partial imported refund cannot be recorded locally when voids are disabled', async () => {
  const { service, http } = arrange(BraintreeImportService, {
    disableVoidTransactions: true,
    allowRefundOnRefunded: true,
  });
  http.get.mockResolvedValue({ transaction: pending });
  await expect(service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context })).rejects.toMatchObject({
    type: MedusaError.Types.INVALID_DATA,
    message: expect.stringContaining('cannot be refunded right now'),
  });
  expect(http.post).not.toHaveBeenCalled();
  expect(http.put).not.toHaveBeenCalled();
});

test('a sale returned instead of an imported credit cannot confirm a refund', async () => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ transaction: settled });
  await expect(service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context })).rejects.toMatchObject({
    type: MedusaError.Types.UNEXPECTED_STATE,
  });
});

const alreadyRefunded = { attribute: 'base', code: '91512', message: 'Transaction has already been fully refunded.' };
const excessiveAmount = { attribute: 'amount', code: '91517', message: 'Refund amount is too large.' };

test('an opted-in unkeyed import recognizes the SDK validation result for a fully refunded sale', async () => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ apiErrorResponse: { errors: { transaction: { errors: [alreadyRefunded] } } } });

  const result = await service.refundPayment({ amount: 7, data: { transactionId: 'sale', refundedTotal: 3 } });
  expect(result.data?.refundedTotal).toBe(10);
  expect(result.data?.braintreeRefundIds).toBeUndefined();
  expect(http.post).toHaveBeenCalledTimes(1);
});

test.each([
  { scenario: 'a keyed request', keyed: true, enabled: true, errors: [alreadyRefunded] },
  { scenario: 'the default options', keyed: false, enabled: false, errors: [alreadyRefunded] },
  { scenario: 'an unrelated validation error', keyed: false, enabled: true, errors: [excessiveAmount] },
  { scenario: 'mixed failures', keyed: false, enabled: true, errors: [alreadyRefunded, excessiveAmount] },
])('an imported refund rejects $scenario without local fallback', async ({ keyed, enabled, errors }) => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: enabled });
  http.get.mockResolvedValue({ transaction: settled });
  http.post.mockResolvedValue({ apiErrorResponse: { errors: { transaction: { errors } } } });

  const attempt = service.refundPayment({
    amount: 3,
    data: { transactionId: 'sale' },
    context: keyed ? context : undefined,
  });
  await expect(attempt).rejects.toMatchObject({
    type: MedusaError.Types.INVALID_DATA,
    message: expect.stringContaining(errors[0].code),
  });
});

test('keys an imported void and recovers the full sale without doubling the refunded total', async () => {
  const { service, http } = arrange(BraintreeImportService);
  http.get.mockResolvedValueOnce({ transaction: pending }).mockResolvedValue({ transaction: voided });
  http.put.mockResolvedValue({ transaction: voided });
  const first = await service.refundPayment({ amount: 10, data: { transactionId: 'sale' }, context });
  const retry = await service.refundPayment({ amount: 10, data: first.data, context });

  expect(http.put.mock.calls).toEqual([
    ['/merchants/merchant/transactions/sale/void', { transaction: { apiRequestKey: 'refund-1' } }],
  ]);
  expect(retry.data).toMatchObject({ transaction: voided, refundedTotal: 10 });
});

test('an imported void cannot confirm a keyed partial refund even with local fallback enabled', async () => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: voided });
  await expect(service.refundPayment({ amount: 3, data: { transactionId: 'sale' }, context })).rejects.toThrow();
  expect(http.put).not.toHaveBeenCalled();
  expect(http.post).not.toHaveBeenCalled();
});

test('the imported local fallback still recognizes a full void without a key', async () => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: voided });
  const result = await service.refundPayment({ amount: 10, data: { transactionId: 'sale' } });
  expect(result.data?.refundedTotal).toBe(10);
  expect(http.put).not.toHaveBeenCalled();
  expect(http.post).not.toHaveBeenCalled();
});

test('the imported local fallback rejects a refund larger than the voided sale', async () => {
  const { service, http } = arrange(BraintreeImportService, { allowRefundOnRefunded: true });
  http.get.mockResolvedValue({ transaction: voided });
  await expect(service.refundPayment({ amount: 12, data: { transactionId: 'sale' }, context })).rejects.toMatchObject({
    type: MedusaError.Types.INVALID_DATA,
  });
  expect(http.post).not.toHaveBeenCalled();
  expect(http.put).not.toHaveBeenCalled();
});

test('cancellation requires a sale id before contacting the gateway', async () => {
  const { service, http } = arrange();
  await expect(service.cancelPayment({ data: { ...data, transaction: {} } })).rejects.toMatchObject({
    type: MedusaError.Types.INVALID_DATA,
  });
  expect(http.get).not.toHaveBeenCalled();
});

test('rejects a cancellation lookup with no transaction id', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: { status: 'voided' } });
  await expect(service.cancelPayment({ data })).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND });
  expect(http.put).not.toHaveBeenCalled();
});

test('cancellation returns an already voided sale without another void', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: voided });
  const result = await service.cancelPayment({ data });
  expect(result.data).toMatchObject({ ...data, transaction: voided });
  expect(http.put).not.toHaveBeenCalled();
});

test('cancellation never voids a different transaction returned by the initial lookup', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: { ...pending, id: 'other' } });
  await expect(service.cancelPayment({ data })).rejects.toMatchObject({ type: MedusaError.Types.UNEXPECTED_STATE });
  expect(http.put).not.toHaveBeenCalled();
});

test('keys a PayPal cancellation and verifies the void against the original sale', async () => {
  const { service, http } = arrange();
  http.get
    .mockResolvedValueOnce({ transaction: { ...settled, status: 'settling', paymentInstrumentType: 'paypal_account' } })
    .mockResolvedValueOnce({ transaction: voided });
  http.put.mockResolvedValue({ transaction: voided });

  const result = await service.cancelPayment({ data, context: { idempotency_key: 'cancel-1' } });

  expect(http.put).toHaveBeenCalledWith('/merchants/merchant/transactions/sale/void', {
    transaction: { apiRequestKey: 'cancel-1' },
  });
  expect(http.get).toHaveBeenCalledTimes(2);
  expect(result.data).toMatchObject({ ...data, transaction: voided });
});

test('rejects cancellation if the sale is still pending after a successful void response', async () => {
  const { service, http } = arrange();
  http.get.mockResolvedValue({ transaction: pending });
  http.put.mockResolvedValue({ transaction: voided });
  await expect(service.cancelPayment({ data })).rejects.toMatchObject({ type: MedusaError.Types.UNEXPECTED_STATE });
  expect(http.put).toHaveBeenCalledTimes(1);
});

test('rejects cancellation when the follow-up lookup returns another voided sale', async () => {
  const { service, http } = arrange();
  http.get
    .mockResolvedValueOnce({ transaction: pending })
    .mockResolvedValueOnce({ transaction: { ...voided, id: 'other' } });
  http.put.mockResolvedValue({ transaction: voided });
  await expect(service.cancelPayment({ data })).rejects.toMatchObject({ type: MedusaError.Types.UNEXPECTED_STATE });
  expect(http.get.mock.calls).toEqual([
    ['/merchants/merchant/transactions/sale'],
    ['/merchants/merchant/transactions/sale'],
  ]);
});
