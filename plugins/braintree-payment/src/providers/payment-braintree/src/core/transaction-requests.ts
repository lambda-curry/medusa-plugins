import { MedusaError } from '@medusajs/framework/utils';
import type { PaymentProviderContext } from '@medusajs/types';
import type { Transaction, TransactionGateway } from 'braintree';
import { isFullSaleRefund } from '../../../../utils/format-amount';

// The Node SDK accepts options for both calls, but @types/braintree 3.4.6 only
// declares their positional signatures. Keep the additional overloads local.
type KeyedTransactions = TransactionGateway & {
  refund(id: string, options: { amount: string; apiRequestKey: string }): ReturnType<TransactionGateway['refund']>;
  void(id: string, options: { apiRequestKey: string }): ReturnType<TransactionGateway['void']>;
};

export function requestKey(context?: PaymentProviderContext): string | undefined {
  const key = context?.idempotency_key;
  return key?.trim() ? key : undefined;
}

export async function findSale(transactions: TransactionGateway, id: string): Promise<Transaction> {
  const sale = await transactions.find(id);
  if (!sale?.id) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Braintree transaction not found: ${id}`);
  }
  if (sale.id !== id) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `Braintree returned a different transaction for ${id}`);
  }
  return sale;
}

export function isRecoveredVoid(sale: Transaction, amount: number): boolean {
  if (sale.status !== 'voided') return false;
  // A void reverses the whole sale. It cannot confirm a partial refund.
  if (!isFullSaleRefund(amount, sale.amount)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'Refund amount does not match the voided Braintree sale');
  }
  return true;
}

export function refundSale(transactions: TransactionGateway, id: string, amount: string, apiRequestKey?: string) {
  return apiRequestKey
    ? (transactions as KeyedTransactions).refund(id, { amount, apiRequestKey })
    : transactions.refund(id, amount);
}

export function voidSale(transactions: TransactionGateway, id: string, apiRequestKey?: string) {
  return apiRequestKey ? (transactions as KeyedTransactions).void(id, { apiRequestKey }) : transactions.void(id);
}
