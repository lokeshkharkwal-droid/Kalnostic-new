import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BranchStatus,
  InvoicePaymentStatus,
  OrderStatus,
  PaymentGatewayContext,
  PaymentGatewayProvider,
  PaymentGatewayTxnStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { BranchService } from '../branch/branch.service';
import { OrderService } from '../order/order.service';
import { OrderWithRelations } from '../order/entities/order.entity';
import { PaymentBlockedOrderInvoicedException } from '../payment-details/exceptions/payment-details.exceptions';
import { CreditPanelPaymentBlockedException } from '../../common/exceptions/credit-panel-payment-blocked.exception';
import { PaymentDetailsService } from '../payment-details/payment-details.service';
import { InvoiceService } from '../invoice/invoice.service';
import { InvoiceDetail } from '../invoice/entities/invoice.entity';
import { PaymentGatewayProviderRegistry } from './payment-gateway-provider.registry';
import { GatewayCallbackResult } from './providers/payment-gateway-provider.interface';
import {
  GatewayInitiationResponse,
  GatewayTransactionStatusView,
} from './entities/payment-gateway-transaction.entity';
import {
  GatewayTransactionNotFoundException,
  NothingToPayException,
  PaymentGatewayDisabledException,
  PaymentGatewayNotConfiguredException,
} from './exceptions/payment-gateway.exceptions';

/** The payer identity PayU requires, resolved from the order's patient. */
interface PayerContact {
  firstName: string;
  email: string;
  phone: string;
}

/** A validated, payable order plus its outstanding balance. */
interface PayableOrder {
  order: OrderWithRelations;
  outstanding: number;
}

/** A validated, payable invoice plus its net outstanding balance and payer. */
interface PayableInvoice {
  invoice: InvoiceDetail;
  outstanding: number;
  payer: PayerContact;
}

/**
 * Centralised online payment-gateway orchestration (provider-agnostic, PayU
 * today). Owns the async transaction lifecycle every surface shares:
 *
 *   initiate → (payer at gateway) → verified callback → funnel into the ledger
 *
 * It persists a {@link PaymentGatewayTransaction} as the staging/audit record and,
 * on a hash-verified SUCCESS, delegates the actual money write to
 * `PaymentDetailsService.recordGatewayPayment` so the clean ledger, overpayment
 * guard and `payment.received` acknowledgement are reused. Tenant isolation is
 * applied via `PrismaService.runWithTenant` (there is no JWT on the public path —
 * the tenant comes from the hash-protected callback `udf`, or the public URL).
 */
@Injectable()
export class PaymentGatewayService {
  private readonly logger = new Logger(PaymentGatewayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly registry: PaymentGatewayProviderRegistry,
    private readonly paymentDetailsService: PaymentDetailsService,
    private readonly tenantService: TenantService,
    private readonly branchService: BranchService,
    private readonly orderService: OrderService,
    private readonly invoiceService: InvoiceService,
  ) {}

  /**
   * Whether online payment can currently be offered at all (master switch on and
   * at least one provider configured). Consumed by the public order page to gate
   * the "Pay Online" action server-side, rather than hardcoding it in the FE.
   */
  isOnlinePaymentAvailable(): boolean {
    return (
      this.config.get<boolean>('paymentGateway.enabled') === true &&
      this.registry.isAnyConfigured()
    );
  }

  /**
   * Start an online payment from the UNAUTHENTICATED public QR bill page. Fully
   * re-validates the tenant → branch → order ownership chain (a swapped URL id can
   * never reach another tenant's bill) and collects the full outstanding balance.
   * @returns the auto-submit form hand-off for the payer's browser
   * @throws PaymentGatewayDisabledException / PaymentGatewayNotConfiguredException
   * @throws NothingToPayException when the bill has no outstanding balance
   */
  async initiatePublic(
    provider: PaymentGatewayProvider,
    tenantId: string,
    branchId: string,
    orderId: string,
  ): Promise<GatewayInitiationResponse> {
    this.assertEnabledAndConfigured(provider);
    const { order, outstanding } = await this.loadPayableOrderForPublic(
      tenantId,
      branchId,
      orderId,
    );
    return this.createInitiation({
      tenantId,
      branchId,
      order,
      amount: outstanding,
      provider,
      context: PaymentGatewayContext.PUBLIC,
      initiatedBy: null,
    });
  }

  /**
   * Start an online payment on behalf of a logged-in staff user (e.g. "pay by
   * link" from the Billings screen). Collects the given `amount`, or the full
   * outstanding balance when omitted.
   * @param tenantId caller's tenant (from JWT)
   * @param personId acting user's `Person.id` (recorded as `initiatedBy`)
   * @throws NothingToPayException when the bill has no outstanding balance
   */
  async initiateStaff(
    tenantId: string,
    personId: string,
    orderId: string,
    provider: PaymentGatewayProvider,
    amount?: number,
  ): Promise<GatewayInitiationResponse> {
    this.assertEnabledAndConfigured(provider);
    const { order, outstanding } = await this.loadPayableOrderForStaff(
      tenantId,
      orderId,
    );
    return this.createInitiation({
      tenantId,
      branchId: order.branchId,
      order,
      amount: amount ?? outstanding,
      provider,
      context: PaymentGatewayContext.STAFF,
      initiatedBy: personId,
    });
  }

  /**
   * Start an online payment against a Finance **invoice** (e.g. a B2B Referring
   * Panel paying its own outstanding invoice from `/finance/invoices`). Collects
   * the invoice's **net** outstanding (the party withholds TDS and deposits it
   * itself); `amount`, when given, is validated against that balance.
   *
   * On the verified callback this funnels into {@link InvoiceService.receivePayment}
   * (a single `INVOICE` receipt, `paymentMode = ONLINE`), so the whole invoice →
   * order allocation and all balances update exactly as a manual "Receive Payment"
   * would. `getOne` enforces B2B panel isolation, so a panel user can only start a
   * payment for one of its own invoices.
   * @param tenantId caller's tenant (from JWT)
   * @param personId acting user's `Person.id` (recorded as `initiatedBy`)
   * @param invoiceId the invoice to collect against
   * @throws NothingToPayException when the invoice is cancelled or has no net balance
   */
  async initiateInvoice(
    tenantId: string,
    personId: string,
    invoiceId: string,
    provider: PaymentGatewayProvider,
    amount?: number,
  ): Promise<GatewayInitiationResponse> {
    this.assertEnabledAndConfigured(provider);
    const { invoice, outstanding, payer } = await this.loadPayableInvoice(
      tenantId,
      invoiceId,
    );
    const collect = amount ?? outstanding;
    if (collect <= 0 || collect > outstanding) {
      throw new NothingToPayException(invoiceId, collect);
    }
    return this.createInvoiceInitiation({
      tenantId,
      branchId: invoice.branchId,
      invoiceId,
      invoiceNo: invoice.invoiceNo,
      amount: collect,
      payer,
      provider,
      initiatedBy: personId,
    });
  }

  /**
   * Handle a provider callback (the gateway POSTs here after the payer finishes).
   * Verifies the response signature, then — only if valid — resolves the
   * transaction (via the hash-protected `udf` context) and, on SUCCESS, funnels
   * the money into the ledger. Never throws for a payer-facing failure: it always
   * returns a frontend result URL for the controller to 302-redirect the browser
   * to, so the patient lands on a clear outcome page rather than a JSON error.
   * @returns the frontend `/payment/result` URL to redirect the browser to
   */
  async handleCallback(
    provider: PaymentGatewayProvider,
    body: Record<string, unknown>,
  ): Promise<{ redirectUrl: string }> {
    const adapter = this.registry.resolve(provider);
    const result = adapter.parseCallback(body);

    // A failed signature means the callback is forged/tampered — never touch any
    // transaction (a real txn id could be spoofed to flip its state). Bounce to a
    // generic failure page.
    if (!result.isHashValid) {
      this.logger.warn(
        `Rejected ${provider} callback with invalid hash (txn=${result.merchantTxnId})`,
      );
      return {
        redirectUrl: this.resultUrl(result.merchantTxnId, 'FAILED'),
      };
    }

    const tenantId = result.udf.tenantId;
    const status = await this.prisma.runWithTenant(tenantId, () =>
      this.reconcile(provider, tenantId, result),
    );
    return { redirectUrl: this.resultUrl(result.merchantTxnId, status) };
  }

  /**
   * Status of one gateway transaction for the public FE result page. The tenant
   * is taken from the public URL (same trust model as the public order page).
   * @throws GatewayTransactionNotFoundException if unknown for this tenant
   */
  async getPublicStatus(
    tenantId: string,
    merchantTxnId: string,
  ): Promise<GatewayTransactionStatusView> {
    return this.prisma.runWithTenant(tenantId, async () => {
      const txn = await this.prisma.paymentGatewayTransaction.findFirst({
        where: { merchantTxnId, tenantId, deletedAt: null },
      });
      if (!txn) {
        throw new GatewayTransactionNotFoundException(merchantTxnId);
      }
      return {
        merchantTxnId: txn.merchantTxnId,
        provider: txn.provider,
        status: txn.status,
        amount: txn.amount.toNumber(),
        orderId: txn.orderId,
        invoiceId: txn.invoiceId,
        providerPaymentId: txn.providerPaymentId,
        providerReference: txn.providerReference,
        failureReason: txn.failureReason,
      };
    });
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /**
   * Resolve a verified callback into a final transaction state (runs inside the
   * tenant RLS context). Idempotent: a duplicate callback for an already-SUCCESS
   * transaction is a no-op. On a fresh SUCCESS it records the ledger payment.
   * @returns the resolved status (for the redirect)
   */
  private async reconcile(
    provider: PaymentGatewayProvider,
    tenantId: string,
    result: GatewayCallbackResult,
  ): Promise<PaymentGatewayTxnStatus> {
    const txn = await this.prisma.paymentGatewayTransaction.findFirst({
      where: {
        merchantTxnId: result.merchantTxnId,
        tenantId,
        provider,
        deletedAt: null,
      },
    });
    if (!txn) {
      this.logger.warn(
        `Verified ${provider} callback for unknown txn=${result.merchantTxnId} (tenant=${tenantId})`,
      );
      return PaymentGatewayTxnStatus.FAILED;
    }
    // Idempotency: a repeated callback for a settled payment must not re-record it.
    if (txn.status === PaymentGatewayTxnStatus.SUCCESS) {
      return PaymentGatewayTxnStatus.SUCCESS;
    }

    const common = {
      providerPaymentId: result.providerPaymentId,
      providerReference: result.providerReference,
      responseRaw: result.raw as unknown as Prisma.InputJsonValue,
    };

    if (result.status !== 'SUCCESS') {
      const status =
        result.status === 'PENDING'
          ? PaymentGatewayTxnStatus.PENDING
          : result.status === 'CANCELLED'
            ? PaymentGatewayTxnStatus.CANCELLED
            : PaymentGatewayTxnStatus.FAILED;
      await this.prisma.paymentGatewayTransaction.update({
        where: { id: txn.id },
        data: { ...common, status, failureReason: result.failureReason },
      });
      return status;
    }

    // Amount tamper check: the gateway must have processed the amount we asked for.
    const expected = txn.amount.toNumber();
    if (result.amount !== null && Math.abs(result.amount - expected) > 0.01) {
      this.logger.error(
        `Amount mismatch on ${provider} txn=${txn.merchantTxnId}: expected ${expected}, got ${result.amount}`,
      );
      await this.prisma.paymentGatewayTransaction.update({
        where: { id: txn.id },
        data: {
          ...common,
          status: PaymentGatewayTxnStatus.FAILED,
          failureReason: `amount_mismatch: expected ${expected}, got ${result.amount}`,
        },
      });
      return PaymentGatewayTxnStatus.FAILED;
    }

    // Funnel the confirmed money into the clean ledger. If that fails (e.g. the
    // bill was settled by another channel meanwhile → overpayment guard), the
    // gateway money still moved, so keep the txn SUCCESS but flag it for ops to
    // reconcile rather than losing the record. An INVOICE-context payment settles a
    // Finance invoice (same path as a manual Receive Payment); every other context
    // settles an order.
    let paymentDetailsId: string | null = null;
    let failureReason: string | null = null;
    try {
      if (txn.context === PaymentGatewayContext.INVOICE) {
        await this.invoiceService.recordGatewayInvoicePayment(tenantId, {
          invoiceId: txn.invoiceId ?? '',
          branchId: txn.branchId,
          amount: expected,
          reference: txn.merchantTxnId,
        });
      } else {
        const payment = await this.paymentDetailsService.recordGatewayPayment(
          tenantId,
          {
            orderId: txn.orderId ?? '',
            amount: expected,
            reference: txn.merchantTxnId,
          },
        );
        paymentDetailsId = payment.id;
      }
    } catch (err) {
      failureReason = `ledger_record_failed: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.error(
        `Gateway payment verified but ledger write failed (txn=${txn.merchantTxnId}): ${failureReason}`,
      );
    }

    await this.prisma.paymentGatewayTransaction.update({
      where: { id: txn.id },
      data: {
        ...common,
        status: PaymentGatewayTxnStatus.SUCCESS,
        paymentDetailsId,
        failureReason,
      },
    });
    return PaymentGatewayTxnStatus.SUCCESS;
  }

  /**
   * Build the provider hand-off and persist the INITIATED transaction. Shared by
   * the public and staff initiate paths.
   */
  private async createInitiation(params: {
    tenantId: string;
    branchId: string | null;
    order: OrderWithRelations;
    amount: number;
    provider: PaymentGatewayProvider;
    context: PaymentGatewayContext;
    initiatedBy: string | null;
  }): Promise<GatewayInitiationResponse> {
    const { tenantId, branchId, order, amount, provider, context } = params;
    if (amount <= 0) {
      throw new NothingToPayException(order.id, amount);
    }
    const adapter = this.registry.resolve(provider);
    const customer = await this.resolvePayerContact(tenantId, order.patientId);
    const merchantTxnId = this.generateMerchantTxnId();
    const apiBaseUrl = this.apiBaseUrl();
    const callbackUrl = `${apiBaseUrl}/public/payments/${provider}/callback`;

    const initiation = adapter.buildInitiation({
      merchantTxnId,
      amount,
      productInfo: `Lab bill ${order.orderCode}`,
      customer,
      successUrl: callbackUrl,
      failureUrl: callbackUrl,
      udf: {
        tenantId,
        branchId: branchId ?? '',
        orderId: order.id,
        context,
      },
    });

    await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.paymentGatewayTransaction.create({
        data: {
          tenantId,
          branchId,
          orderId: order.id,
          provider,
          context,
          status: PaymentGatewayTxnStatus.INITIATED,
          amount,
          merchantTxnId,
          requestHash: initiation.requestHash,
          initiatedBy: params.initiatedBy,
        },
      }),
    );

    return {
      merchantTxnId,
      provider,
      redirect: {
        method: initiation.method,
        action: initiation.action,
        fields: initiation.fields,
      },
    };
  }

  /** Validate the full public tenant → branch → order chain and compute outstanding. */
  private async loadPayableOrderForPublic(
    tenantId: string,
    branchId: string,
    orderId: string,
  ): Promise<PayableOrder> {
    const tenant = await this.tenantService
      .findById(tenantId)
      .catch(() => null);
    if (!tenant || !tenant.isActive) {
      throw new GatewayTransactionNotFoundException(orderId);
    }
    return this.prisma.runWithTenant(tenantId, async () => {
      const branch = await this.branchService
        .findById(branchId, tenantId)
        .catch(() => null);
      if (!branch || branch.status !== BranchStatus.ACTIVE) {
        throw new GatewayTransactionNotFoundException(orderId);
      }
      const order = await this.orderService
        .findById(orderId, tenantId)
        .catch(() => null);
      if (
        !order ||
        order.branchId !== branchId ||
        order.status !== OrderStatus.ORDER
      ) {
        throw new GatewayTransactionNotFoundException(orderId);
      }
      this.assertNotInvoiced(order);
      return { order, outstanding: this.outstandingOf(order) };
    });
  }

  /** Load a staff-payable order by tenant (must be a finalised bill). */
  private async loadPayableOrderForStaff(
    tenantId: string,
    orderId: string,
  ): Promise<PayableOrder> {
    return this.prisma.runWithTenant(tenantId, async () => {
      const order = await this.orderService
        .findById(orderId, tenantId)
        .catch(() => null);
      if (!order || order.status !== OrderStatus.ORDER) {
        throw new GatewayTransactionNotFoundException(orderId);
      }
      this.assertNotInvoiced(order);
      return { order, outstanding: this.outstandingOf(order) };
    });
  }

  /**
   * Load a payable invoice and compute its **net** outstanding + payer identity.
   * `getOne` runs in the caller's request context, so it enforces B2B panel
   * isolation (a panel user can only reach its own invoices) and 404s a cancelled /
   * other-tenant invoice. Called from the authenticated initiate path only.
   */
  private async loadPayableInvoice(
    tenantId: string,
    invoiceId: string,
  ): Promise<PayableInvoice> {
    const invoice = await this.invoiceService.getOne(invoiceId, tenantId);
    if (invoice.paymentStatus === InvoicePaymentStatus.CANCELLED) {
      throw new NothingToPayException(invoiceId, 0);
    }
    return {
      invoice,
      outstanding: Math.max(0, invoice.outstandingInvoice),
      // PayU requires a non-empty name/email/phone; these never route the money
      // (the invoice is identified by the hash-protected udf), so a missing mobile
      // falls back to a safe placeholder and there is no email column to read.
      payer: {
        firstName: invoice.partyName?.trim() || 'Customer',
        email: 'payments@kalnostics.com',
        phone: invoice.partyMobile?.trim() || '0000000000',
      },
    };
  }

  /**
   * Build the provider hand-off and persist the INITIATED transaction for an
   * INVOICE-context payment. Mirrors {@link createInitiation} but stores `invoiceId`
   * (with `orderId` null) and carries the invoice id in the hash-protected udf
   * order-id slot so the callback can resolve it by context.
   */
  private async createInvoiceInitiation(params: {
    tenantId: string;
    branchId: string | null;
    invoiceId: string;
    invoiceNo: string;
    amount: number;
    payer: PayerContact;
    provider: PaymentGatewayProvider;
    initiatedBy: string | null;
  }): Promise<GatewayInitiationResponse> {
    const {
      tenantId,
      branchId,
      invoiceId,
      invoiceNo,
      amount,
      payer,
      provider,
    } = params;
    if (amount <= 0) {
      throw new NothingToPayException(invoiceId, amount);
    }
    const adapter = this.registry.resolve(provider);
    const merchantTxnId = this.generateMerchantTxnId();
    const apiBaseUrl = this.apiBaseUrl();
    const callbackUrl = `${apiBaseUrl}/public/payments/${provider}/callback`;

    const initiation = adapter.buildInitiation({
      merchantTxnId,
      amount,
      productInfo: `Invoice ${invoiceNo}`,
      customer: payer,
      successUrl: callbackUrl,
      failureUrl: callbackUrl,
      udf: {
        tenantId,
        branchId: branchId ?? '',
        // INVOICE context carries the invoice id in the (hash-protected) order-id
        // udf slot; the callback reads it back by context.
        orderId: invoiceId,
        context: PaymentGatewayContext.INVOICE,
      },
    });

    await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.paymentGatewayTransaction.create({
        data: {
          tenantId,
          branchId,
          orderId: null,
          invoiceId,
          provider,
          context: PaymentGatewayContext.INVOICE,
          status: PaymentGatewayTxnStatus.INITIATED,
          amount,
          merchantTxnId,
          requestHash: initiation.requestHash,
          initiatedBy: params.initiatedBy,
        },
      }),
    );

    return {
      merchantTxnId,
      provider,
      redirect: {
        method: initiation.method,
        action: initiation.action,
        fields: initiation.fields,
      },
    };
  }

  /**
   * An order on an invoice is paid through the invoice, so no online payment may be
   * started for it (it would be collected twice).
   * @throws PaymentBlockedOrderInvoicedException when the order is on an invoice
   */
  private assertNotInvoiced(order: OrderWithRelations): void {
    if (order.hasInvoice) {
      throw new PaymentBlockedOrderInvoicedException(order.id, 'online');
    }
    // An order billed to a Credit panel is paid through the panel's invoice, so no online payment may be STARTED for
    // it. A payment the gateway has already confirmed is still recorded by the callback (the money is received).
    if (order.referralPanel?.clientType === 'POSTPAID') {
      throw new CreditPanelPaymentBlockedException(order.id, 'online');
    }
  }

  /** Outstanding balance from the order's denormalised totals (never below 0). */
  private outstandingOf(order: OrderWithRelations): number {
    return Math.max(0, order.netAmount - order.paidAmount);
  }

  /**
   * The order's patient as a PayU payer. PayU requires a non-empty name / email /
   * phone, so missing contact details fall back to safe placeholders (the money
   * still settles against the right bill — we never trust these for routing).
   */
  private async resolvePayerContact(
    tenantId: string,
    patientId: string,
  ): Promise<PayerContact> {
    const patient = await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.patient.findFirst({
        where: { id: patientId, tenantId, deletedAt: null },
        select: { firstName: true, email: true, mobile: true },
      }),
    );
    return {
      firstName: patient?.firstName?.trim() || 'Customer',
      email: patient?.email?.trim() || 'payments@kalnostics.com',
      phone: patient?.mobile?.trim() || '0000000000',
    };
  }

  /** The master switch + provider-config guard every initiate call runs first. */
  private assertEnabledAndConfigured(provider: PaymentGatewayProvider): void {
    if (this.config.get<boolean>('paymentGateway.enabled') !== true) {
      throw new PaymentGatewayDisabledException();
    }
    if (!this.apiBaseUrlOrNull()) {
      throw new PaymentGatewayNotConfiguredException(
        provider,
        'PUBLIC_API_BASE_URL',
      );
    }
    const adapter = this.registry.resolve(provider);
    if (!adapter.isConfigured()) {
      throw new PaymentGatewayNotConfiguredException(
        provider,
        'merchant credentials',
      );
    }
  }

  /** A short, unique, URL/PayU-safe transaction id (the gateway `txnid`). */
  private generateMerchantTxnId(): string {
    return `kn${Date.now().toString(36)}${randomBytes(5).toString('hex')}`;
  }

  /** The configured backend public base URL (incl. /api/v1), trailing slash stripped. */
  private apiBaseUrlOrNull(): string | null {
    const raw = this.config.get<string>('paymentGateway.apiBaseUrl')?.trim();
    return raw ? raw.replace(/\/+$/, '') : null;
  }

  /** Like {@link apiBaseUrlOrNull} but throws if unset (callers past the config guard). */
  private apiBaseUrl(): string {
    const base = this.apiBaseUrlOrNull();
    if (!base) {
      throw new PaymentGatewayNotConfiguredException(
        'gateway',
        'PUBLIC_API_BASE_URL',
      );
    }
    return base;
  }

  /** The frontend `/payment/result` URL the payer's browser lands on after the callback. */
  private resultUrl(merchantTxnId: string, status: string): string {
    const front = (
      this.config.get<string>('paymentGateway.frontendUrl')?.trim() ?? ''
    ).replace(/\/+$/, '');
    const query = `txn=${encodeURIComponent(merchantTxnId)}&status=${encodeURIComponent(String(status))}`;
    return `${front}/payment/result?${query}`;
  }
}
