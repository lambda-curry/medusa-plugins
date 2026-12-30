import {
  AbstractPaymentProvider,
  ContainerRegistrationKeys,
  MathBN,
  MedusaError,
  PaymentActions,
  PaymentSessionStatus,
} from '@medusajs/framework/utils';
import {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  CreateAccountHolderInput,
  CreateAccountHolderOutput,
  DeleteAccountHolderInput,
  DeleteAccountHolderOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from '@medusajs/types';
import Braintree, { Transaction } from 'braintree';
import { z } from 'zod';
import { formatToTwoDecimalString, isFullSaleRefund } from '../../../../utils/format-amount';
import { BraintreeOptions, PaymentProviderKeys } from '../types';
import { buildBraintreeError, isBraintreeFailureResponse, throwOnBraintreeFailure } from './braintree-base';
import type { BraintreeConstructorArgs } from './braintree-base';
import { findSale, isRecoveredVoid, refundSale, requestKey, voidSale } from './transaction-requests';

// Braintree.ValidationErrorCodes.Transaction.HasAlreadyBeenRefunded is missing from @types/braintree.
const ALREADY_FULLY_REFUNDED = '91512';

export interface BraintreeImportInitiatePaymentData {
  transactionId?: string;
  importedAsRefunded?: boolean;
}

export interface BraintreeImportPaymentSessionData {
  transactionId?: string;
  transaction?: Transaction | undefined;
  refundedTotal?: number;
  /** Braintree credit IDs already included in the imported payment's local total. */
  braintreeRefundIds?: string[];
  importedAsRefunded?: boolean;
  status: PaymentSessionStatus;
}

class BraintreeImport extends AbstractPaymentProvider<BraintreeOptions> {
  static identifier = PaymentProviderKeys.IMPORTED;
  options: BraintreeOptions;
  logger: Logger;
  private gateway: Braintree.BraintreeGateway;

  constructor(container: BraintreeConstructorArgs, options: BraintreeOptions) {
    super(container, options);
    this.options = options;
    this.logger = container[ContainerRegistrationKeys.LOGGER];
    // Create a lightweight Braintree gateway for refund operations only
    const envKey = (this.options.environment || 'sandbox').toLowerCase();
    const envMap: Record<string, Braintree.Environment> = {
      qa: Braintree.Environment.Qa,
      sandbox: Braintree.Environment.Sandbox,
      production: Braintree.Environment.Production,
      development: Braintree.Environment.Development,
    };
    const environment = envMap[envKey] ?? Braintree.Environment.Sandbox;

    this.gateway = new Braintree.BraintreeGateway({
      environment,
      merchantId: this.options.merchantId!,
      publicKey: this.options.publicKey!,
      privateKey: this.options.privateKey!,
    });

    if (this.options.logging) {
      this.logger.info(`[Braintree Import] Gateway initialized (environment: ${envKey})`);
    }
  }

  private logDebug(message: string, context?: Record<string, unknown>): void {
    if (this.options.logging) {
      const msg = context ? `${message} ${JSON.stringify(context)}` : message;
      this.logger.info(`[Braintree Import] ${msg}`);
    }
  }

  private logErrorDetail(operation: string, error: unknown, context?: Record<string, unknown>): void {
    if (!this.options.logging) return;
    const msg = error instanceof Error ? error.message : String(error);
    const ctx = context ? ` ${JSON.stringify(context)}` : '';
    this.logger.info(`[Braintree Import] ERROR ${operation}: ${msg}${ctx}`);
  }

  private parseInitiateData(data: Record<string, unknown>): BraintreeImportInitiatePaymentData {
    const schema = z.object({
      transactionId: z.string().optional(),
      importedAsRefunded: z.boolean().optional().default(false),
    });
    const result = schema.safeParse(data ?? {});
    if (!result.success) {
      throw new MedusaError(MedusaError.Types.INVALID_ARGUMENT, result.error.message);
    }
    return result.data as BraintreeImportInitiatePaymentData;
  }

  private parseSessionData(data: Record<string, unknown>): BraintreeImportPaymentSessionData {
    const schema = z.object({
      transactionId: z.string().optional(),
      transaction: z.any().optional(),
      refundedTotal: z.number().optional().default(0),
      braintreeRefundIds: z.array(z.string()).optional(),
      importedAsRefunded: z.boolean().optional().default(false),
      status: z.nativeEnum(PaymentSessionStatus).optional().default(PaymentSessionStatus.PENDING),
    });
    const result = schema.safeParse(data ?? {});
    if (!result.success) {
      throw new MedusaError(MedusaError.Types.INVALID_ARGUMENT, result.error.message);
    }
    return result.data as BraintreeImportPaymentSessionData;
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const data = this.parseInitiateData(input.data ?? {});
    const id = input.context?.idempotency_key ?? crypto.randomUUID();
    this.logDebug('initiatePayment (import)', { transactionId: data.transactionId, id });

    const session: BraintreeImportPaymentSessionData = {
      transactionId: data.transactionId,
      refundedTotal: 0,
      importedAsRefunded: data.importedAsRefunded ?? false,
      status: PaymentSessionStatus.PENDING,
    };

    if (session.transactionId) {
      try {
        session.transaction = await this.gateway.transaction.find(session.transactionId);
      } catch (error) {
        this.logErrorDetail('initiatePayment (transaction.find)', error, {
          transactionId: session.transactionId,
        });
        this.logger.warn(
          `Could not find transaction with ID ${session.transactionId} in Braintree for imported payment`,
        );
      }
    }

    return { id, data: { ...session } };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const session = this.parseSessionData(input.data ?? {});
    this.logDebug('getPaymentStatus (import)', { status: session.status });
    return { status: session.status };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: { ...input.data } };
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const session = this.parseSessionData(input.data ?? {});
    this.logDebug('authorizePayment (import)', { transactionId: session.transactionId });
    const updated: BraintreeImportPaymentSessionData = { ...session, status: PaymentSessionStatus.AUTHORIZED };
    return { data: { ...updated }, status: PaymentSessionStatus.AUTHORIZED };
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    return { data: { ...input.data } };
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const session = this.parseSessionData(input.data ?? {});
    return { data: { ...session, status: PaymentSessionStatus.CANCELED } };
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const session = this.parseSessionData(input.data ?? {});
    return { data: { ...session, status: PaymentSessionStatus.CAPTURED } };
  }

  async createAccountHolder(input: CreateAccountHolderInput): Promise<CreateAccountHolderOutput> {
    return { id: input.context.customer.id };
  }

  async deleteAccountHolder(input: DeleteAccountHolderInput): Promise<DeleteAccountHolderOutput> {
    return { data: {} };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const session = this.parseSessionData(input.data ?? {});
    this.logDebug('refundPayment (import)', {
      transactionId: session.transactionId,
      amount: input.amount,
      refundedTotal: session.refundedTotal,
    });

    const refundAmountBN = MathBN.convert(input.amount, 2);
    const refundAmount = refundAmountBN.toNumber();

    if (!refundAmount) throw new MedusaError(MedusaError.Types.INVALID_DATA, 'Refund amount is invalid');

    const refundAmountRounded = Number(formatToTwoDecimalString(refundAmount));
    const previouslyRefunded = Number(formatToTwoDecimalString(session.refundedTotal ?? 0));

    // If the order was imported as already refunded, simulate refund without hitting Braintree
    if (session.importedAsRefunded) {
      return {
        data: {
          ...session,
          refundedTotal: Number(formatToTwoDecimalString(previouslyRefunded + refundAmountRounded)),
        },
      };
    }

    // Otherwise, perform a real refund/void against Braintree using the provided transaction id
    const transactionId = session.transactionId;

    if (!transactionId) {
      throw new MedusaError(
        MedusaError.Types.INVALID_ARGUMENT,
        'transactionId is required on session data to perform a refund',
      );
    }

    const apiRequestKey = requestKey(input.context);
    try {
      const transaction = await findSale(this.gateway.transaction, transactionId);
      if ((apiRequestKey || this.options.allowRefundOnRefunded) && isRecoveredVoid(transaction, refundAmountRounded)) {
        return { data: { ...session, transaction, refundedTotal: refundAmountRounded } };
      }
      return await this.performRefundOrVoid(
        session,
        transaction,
        refundAmountRounded,
        previouslyRefunded,
        apiRequestKey,
      );
    } catch (error) {
      const request = apiRequestKey ? ` (request ${apiRequestKey})` : '';
      const operation = `refund Braintree transaction ${transactionId}${request}`;
      if (MedusaError.isMedusaError(error)) {
        if (!apiRequestKey) throw error;
        throw new MedusaError(error.type, `Failed to ${operation}: ${error.message}`, error.code);
      }
      throw buildBraintreeError(error, operation, this.logger);
    }
  }

  private async performRefundOrVoid(
    session: BraintreeImportPaymentSessionData,
    transaction: Transaction,
    refundAmountRounded: number,
    previouslyRefunded: number,
    apiRequestKey?: string,
  ): Promise<RefundPaymentOutput> {
    const shouldVoid = ['submitted_for_settlement', 'authorized'].includes(transaction.status);

    if (shouldVoid) {
      if (this.options.disableVoidTransactions && !isFullSaleRefund(refundAmountRounded, transaction.amount)) {
        this.logger.error(
          `Braintree transaction with ID ${transaction.id} cannot be refunded right now because it's in status ${transaction.status}`,
        );
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Braintree transaction with ID ${transaction.id} cannot be refunded right now`,
        );
      }

      const cancelResponse = await voidSale(this.gateway.transaction, transaction.id, apiRequestKey);

      if (isBraintreeFailureResponse(cancelResponse)) {
        throwOnBraintreeFailure(cancelResponse, 'refundPayment (void)', this.logErrorDetail.bind(this), {
          transactionId: transaction.id,
        });
      }

      return {
        data: {
          ...session,
          transaction: cancelResponse?.transaction ?? transaction,
          refundedTotal: Number(formatToTwoDecimalString(previouslyRefunded + refundAmountRounded)),
        },
      };
    }

    const shouldRefund = ['settled', 'settling'].includes(transaction.status);

    if (!shouldRefund) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Braintree transaction with ID ${transaction.id} cannot be refunded`,
      );
    }

    const refundAmountDecimal = formatToTwoDecimalString(refundAmountRounded);

    const refundResponse = await refundSale(
      this.gateway.transaction,
      transaction.id,
      refundAmountDecimal,
      apiRequestKey,
    );

    // Only a validation-only response can confirm an unkeyed historical import.
    // A fully refunded sale cannot identify the credit for a particular request key.
    if (
      !apiRequestKey &&
      this.options.allowRefundOnRefunded &&
      !refundResponse.success &&
      !refundResponse.transaction
    ) {
      const errors = refundResponse.errors?.deepErrors?.();
      if (errors?.length === 1 && errors[0].code === ALREADY_FULLY_REFUNDED) {
        this.logger.warn(
          `Transaction ${transaction.id} is already refunded in Braintree. Recording refund locally only.`,
        );
        return {
          data: {
            ...session,
            refundedTotal: Number(formatToTwoDecimalString(previouslyRefunded + refundAmountRounded)),
          },
        };
      }
    }
    if (isBraintreeFailureResponse(refundResponse)) {
      throwOnBraintreeFailure(refundResponse, 'refundPayment (refund)', this.logErrorDetail.bind(this), {
        transactionId: transaction.id,
        refundAmount: refundAmountDecimal,
      });
    }

    const credit = refundResponse.transaction;
    if (
      !credit?.id ||
      credit.id === transaction.id ||
      (credit.type && credit.type !== 'credit') ||
      (credit.refundedTransactionId && credit.refundedTransactionId !== transaction.id)
    ) {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'Braintree did not return a matching credit');
    }
    // Older sessions kept only the latest credit in transaction. Preserve it before replacing it.
    const ids = new Set(session.braintreeRefundIds);
    const previous = session.transaction;
    if (
      previous?.id &&
      previous.id !== transaction.id &&
      (!previous.type || previous.type === 'credit') &&
      (!previous.refundedTransactionId || previous.refundedTransactionId === transaction.id)
    ) {
      ids.add(previous.id);
    }
    if (ids.has(credit.id)) {
      return { data: { ...session, braintreeRefundIds: [...ids] } };
    }
    ids.add(credit.id);
    return {
      data: {
        ...session,
        braintreeRefundIds: [...ids],
        transaction: credit,
        refundedTotal: Number(formatToTwoDecimalString(previouslyRefunded + refundAmountRounded)),
      },
    };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const session = this.parseSessionData(input.data ?? {});
    this.logDebug('cancelPayment (import)', { transactionId: session.transactionId });
    return { data: { ...session, status: PaymentSessionStatus.CANCELED } };
  }

  async getWebhookActionAndData(_payload: ProviderWebhookPayload['payload']): Promise<WebhookActionResult> {
    return { action: PaymentActions.NOT_SUPPORTED };
  }
}

export default BraintreeImport;
