import { Injectable, Logger } from '@nestjs/common';
import {
  InvoiceDueStatus,
  InvoicePartyType,
  InvoicePaymentFor,
  InvoicePaymentStatus,
  OrderStatus,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { PaginatedResult } from '../../common/dto/response.dto';
import { OrderService } from '../order/order.service';
import { PdfReportTemplateService } from '../pdf-report-template/pdf-report-template.service';
import { PdfTemplateConfigService } from '../pdf-report-template/pdf-template-config.service';
import { TenantService } from '../tenant/tenant.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { ReceiveInvoicePaymentDto } from './dto/receive-invoice-payment.dto';
import { CancelInvoiceDto } from './dto/cancel-invoice.dto';
import { ListInvoicesDto, type InvoiceSortKey } from './dto/list-invoices.dto';
import { InvoiceSummaryQueryDto } from './dto/invoice-summary-query.dto';
import {
  INVOICE_DETAIL_INCLUDE,
  INVOICE_LIST_INCLUDE,
  InvoiceDetail,
  InvoiceListRow,
  InvoicePaymentHistoryRow,
  InvoiceSummary,
} from './entities/invoice.entity';
import {
  InvoiceAlreadyCancelledException,
  InvoiceCancelBlockedHasPaymentsException,
  InvoiceMixedPartyException,
  InvoiceNotFoundException,
  InvoicePaymentNotFoundException,
  InvoiceOrderAlreadyInvoicedException,
  InvoiceOrderCancelledException,
  InvoiceOrderNotFoundException,
  InvoiceOrderNotOutstandingException,
  InvoicePartyMismatchException,
  InvoicePartyResolutionException,
  InvoicePaymentExceedsOutstandingException,
  InvoicePrintCancelledException,
  InvoicePrintOrdersMissingException,
  InvoicePrintPartyNotSupportedException,
  InvoicePrintTemplateEmptyException,
  InvoicePrintTemplateInactiveException,
  InvoicePrintTemplateTypeException,
  InvoiceSourceOrdersEmptyException,
  InvoiceZeroAmountException,
} from './exceptions/invoice.exceptions';
import {
  buildReferralInvoicePrintContext,
  isReferralTemplateEmpty,
  joinDoctorWithQualifications,
  type ReferralInvoicePrintBill,
} from './utils/referral-invoice-print.util';
import { loadLogoDataUri } from './utils/logo-data-uri.util';
import { InvoiceAllocationService } from './invoice-allocation.service';

/** The template `type` key the Referral Invoice print renders with. */
const REFERRAL_INVOICE_TEMPLATE_TYPE = 'referral_invoice';

/**
 * Transaction limits for creating an invoice. The default 5 s timeout is too
 * tight when the database is busy or many orders are selected (a create was seen
 * failing with "Transaction already closed ... 5112 ms").
 */
const INVOICE_CREATE_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

/** Per-order info returned by OrderService for invoice creation. */
interface OrderPartyInfo {
  due: number;
  referralPanelId: string | null;
  referredByDoctorId: string | null;
  internalReferralId: string | null;
  externalReferralId: string | null;
}

/** The resolved party master snapshot used to fill invoice fields. */
interface ResolvedParty {
  name: string;
  mobile: string | null;
  isTdsApplicable: boolean;
  tds: number;
}

/**
 * Finance invoice management. Tenant-scoped + branch-level; Prisma-direct. Invoices
 * are created ONLY from selected outstanding order records — the gross amount and
 * party are re-derived server-side (never trusted from the body). Reuses
 * {@link OrderService} (via DI, rule #3) so an invoice's amount matches the
 * Outstanding report exactly. Completion rule = "Invoice Amount Only".
 */
/**
 * Force a B2B panel filter onto an invoice `where`: only B2B-party invoices for
 * this panel.
 * @param where the Prisma InvoiceWhereInput being built (mutated in place)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function applyB2bInvoiceScope(
  where: Record<string, unknown>,
  panelId: string | undefined,
): void {
  if (panelId) {
    where.partyType = InvoicePartyType.B2B;
    where.partyId = panelId;
  }
}

/**
 * Assert an invoice is a B2B-party invoice billing the active panel.
 * @param invoice fetched invoice (needs `id`, `partyType`, `partyId`)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function assertInvoicePanelOwnership(
  invoice: { id: string; partyType: InvoicePartyType; partyId: string | null },
  panelId: string | undefined,
): void {
  if (!panelId) return;
  if (
    invoice.partyType !== InvoicePartyType.B2B ||
    invoice.partyId !== panelId
  ) {
    throw new ReferralPanelAccessDeniedException('invoice', invoice.id);
  }
}

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orderService: OrderService,
    private readonly pdfReportTemplateService: PdfReportTemplateService,
    private readonly pdfTemplateConfigService: PdfTemplateConfigService,
    private readonly tenantService: TenantService,
    private readonly allocation: InvoiceAllocationService,
  ) {}

  /**
   * Create an invoice from selected outstanding order records. Validates the
   * records exist, all carry the chosen party (same-party), are not already
   * invoiced, and have a positive outstanding due. The gross amount is the sum of
   * those dues; TDS/net are derived; the invoice number is drawn atomically from
   * the tenant's billing settings.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from the JWT profile)
   * @param actorId acting person id (from JWT) — recorded as `createdBy`
   * @param dto party type + source order ids + due dates + optional TDS/notes
   * @returns the created invoice with its source orders + (empty) payment history
   * @throws InvoiceSourceOrdersEmptyException when no records are supplied
   * @throws InvoiceOrderNotFoundException when a record does not resolve
   * @throws InvoiceOrderCancelledException when a record belongs to a cancelled order
   * @throws InvoiceOrderAlreadyInvoicedException when a record was already invoiced
   * @throws InvoicePartyMismatchException when a record lacks the chosen party
   * @throws InvoiceMixedPartyException when records span multiple parties
   * @throws InvoiceOrderNotOutstandingException when a record has no due
   * @throws InvoiceZeroAmountException when the total due is zero
   * @throws InvoicePartyResolutionException when the party master is missing
   */
  async create(
    tenantId: string,
    branchId: string | null,
    actorId: string | null,
    dto: CreateInvoiceDto,
  ): Promise<InvoiceDetail> {
    if (dto.sourceOrderIds.length === 0) {
      throw new InvoiceSourceOrdersEmptyException();
    }
    const orderIds = [...new Set(dto.sourceOrderIds)];

    const id = await this.prisma
      .withTenant(
        tenantId,
        async (tx) => {
          // Lock the source orders FIRST, in the same order the booking of cleared dues locks them (oldest first), and only
          // then read what each owes. Without it a payment written by another save (cleared dues, a collection) between the
          // read and the insert of the link was missed: the invoice came out for the old balance and the same money was
          // collected twice. A save that holds an order waits here; one that comes later waits for this transaction.
          await tx.$queryRaw`SELECT id FROM orders WHERE tenant_id = ${tenantId} AND id IN (${Prisma.join(orderIds)}) ORDER BY order_date ASC, created_at ASC, id ASC FOR UPDATE`;

          // Double-invoice guard: reject any order already carrying an ACTIVE invoice
          // link (a cancelled invoice soft-deletes its links, freeing the order).
          const alreadyLinked = await tx.invoiceSourceOrder.findMany({
            where: { tenantId, orderId: { in: orderIds }, deletedAt: null },
            select: { orderId: true },
          });
          if (alreadyLinked.length > 0) {
            throw new InvoiceOrderAlreadyInvoicedException(
              alreadyLinked.map((r) => r.orderId),
            );
          }

          // Per-order outstanding due + party FKs — reuse the Outstanding report logic.
          const info = await this.orderService.getOutstandingInfoForOrders(
            tx,
            tenantId,
            orderIds,
          );
          const missing = orderIds.filter((oid) => !info.has(oid));
          if (missing.length > 0) {
            throw new InvoiceOrderNotFoundException(missing);
          }

          // A cancelled order owes nothing and no receipt could ever be recorded
          // against it, so it can never be on an invoice.
          const cancelled = await tx.order.findMany({
            where: {
              id: { in: orderIds },
              tenantId,
              status: OrderStatus.CANCELLED,
            },
            select: { id: true },
          });
          if (cancelled.length > 0) {
            throw new InvoiceOrderCancelledException(
              cancelled.map((o) => o.id),
            );
          }

          // Same-party validation against the chosen party type.
          const partyIds = new Set<string>();
          const missingParty: string[] = [];
          const noDue: string[] = [];
          // Invoices are deliberately whole-rupee (Invoice.grossAmount is an `Int`
          // column) — an order's due can now carry paise (PaymentDetails supports
          // decimals), so it's rounded to the nearest rupee here, at the point it
          // enters the invoice, as an intentional business rule rather than a
          // silent truncation.
          const dueByOrder = new Map<string, number>();
          let gross = 0;
          for (const oid of orderIds) {
            const row = info.get(oid) as OrderPartyInfo;
            const fk = this.partyFk(row, dto.partyType);
            if (!fk) {
              missingParty.push(oid);
              continue;
            }
            partyIds.add(fk);
            const due = Math.round(row.due);
            dueByOrder.set(oid, due);
            if (due <= 0) {
              noDue.push(oid);
              continue;
            }
            gross += due;
          }
          if (missingParty.length > 0) {
            throw new InvoicePartyMismatchException(
              dto.partyType,
              missingParty,
            );
          }
          if (partyIds.size > 1) {
            throw new InvoiceMixedPartyException({ partyIds: [...partyIds] });
          }
          if (noDue.length > 0) {
            throw new InvoiceOrderNotOutstandingException(noDue);
          }
          if (gross <= 0) {
            throw new InvoiceZeroAmountException();
          }
          const partyId = [...partyIds][0] as string;

          // Party snapshot + TDS defaults.
          const party = await this.resolveParty(
            tx,
            dto.partyType,
            partyId,
            tenantId,
          );
          const isTdsApplicable = dto.isTdsApplicable ?? party.isTdsApplicable;
          const tdsPercent = isTdsApplicable
            ? (dto.tdsPercent ?? party.tds)
            : 0;
          const tdsAmount = isTdsApplicable
            ? Math.round((gross * tdsPercent) / 100)
            : 0;
          const netAmount = gross - tdsAmount;

          // Invoice number — atomic bump of the tenant's billing settings counter.
          const invoiceNo = await this.nextInvoiceNo(tx, tenantId);

          const invoiceDueDate = new Date(dto.invoiceDueDate);
          const dueStatus = this.deriveDueStatus(invoiceDueDate, netAmount);

          const created = await tx.invoice.create({
            data: {
              tenantId,
              branchId,
              invoiceNo,
              invoiceDueDate,
              tdsDueDate: dto.tdsDueDate ? new Date(dto.tdsDueDate) : null,
              partyType: dto.partyType,
              partyId,
              partyName: party.name,
              partyMobile: party.mobile,
              grossAmount: gross,
              isTdsApplicable,
              tdsPercent,
              tdsAmount,
              netAmount,
              paidInvoice: 0,
              paidTds: 0,
              outstandingInvoice: netAmount,
              outstandingTds: tdsAmount,
              paymentStatus: InvoicePaymentStatus.PENDING,
              dueStatus,
              notes: dto.notes ?? null,
              attachmentUrl: dto.attachmentUrl ?? null,
              createdBy: actorId,
              sourceOrders: {
                create: orderIds.map((oid) => ({
                  tenantId,
                  branchId,
                  orderId: oid,
                  invoicedAmount: dueByOrder.get(oid) ?? 0,
                })),
              },
            },
            select: { id: true },
          });
          return created.id;
        },
        INVOICE_CREATE_TX_OPTIONS,
      )
      .catch((err: unknown) => {
        // A partial-unique-index race on the order link maps to already-invoiced.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new InvoiceOrderAlreadyInvoicedException(orderIds);
        }
        throw err;
      });

    return this.getOne(id, tenantId);
  }

  /**
   * List invoices (paginated) scoped to the caller's tenant + active branch, with
   * optional filters. Newest first.
   * @param tenantId tenant scope
   * @param activeBranchId active branch (from the JWT profile)
   * @param query filters + pagination
   */
  /**
   * Build the Prisma `orderBy` for the invoice list from the whitelisted
   * `sortBy`/`sortOrder` (see {@link INVOICE_SORT_KEYS}). Every key maps to a
   * stored `Invoice` column (money is stored as whole-rupee integers, so amount
   * sorts are exact); name/relation-free sorts add a stable `createdAt` tie-break.
   * Defaults to newest-first (`createdAt desc`). All sorting happens in the DB.
   */
  private buildInvoiceOrderBy(
    sortBy: InvoiceSortKey | undefined,
    sortOrder: 'asc' | 'desc' | undefined,
  ):
    | Prisma.InvoiceOrderByWithRelationInput
    | Prisma.InvoiceOrderByWithRelationInput[] {
    const dir: Prisma.SortOrder = sortOrder === 'asc' ? 'asc' : 'desc';
    switch (sortBy) {
      case 'invoiceId':
        return { invoiceNo: dir };
      case 'dateTime':
        return [{ invoiceDate: dir }, { createdAt: dir }];
      case 'type':
        return [{ partyType: dir }, { createdAt: 'desc' }];
      case 'customerName':
        return [{ partyName: dir }, { createdAt: 'desc' }];
      case 'mobile':
        return [{ partyMobile: dir }, { createdAt: 'desc' }];
      case 'gross':
        return [{ grossAmount: dir }, { createdAt: 'desc' }];
      case 'tdsAmount':
        return [{ tdsAmount: dir }, { createdAt: 'desc' }];
      case 'netAmount':
        return [{ netAmount: dir }, { createdAt: 'desc' }];
      case 'paidInvoice':
        return [{ paidInvoice: dir }, { createdAt: 'desc' }];
      case 'paidTds':
        return [{ paidTds: dir }, { createdAt: 'desc' }];
      case 'outstandingInvoice':
        return [{ outstandingInvoice: dir }, { createdAt: 'desc' }];
      case 'outstandingTds':
        return [{ outstandingTds: dir }, { createdAt: 'desc' }];
      case 'invoiceDue':
        return [{ invoiceDueDate: dir }, { createdAt: 'desc' }];
      case 'tdsDue':
        return [{ tdsDueDate: dir }, { createdAt: 'desc' }];
      case 'status':
        return [{ paymentStatus: dir }, { createdAt: 'desc' }];
      case 'overdue':
        return [{ dueStatus: dir }, { createdAt: 'desc' }];
      default:
        return { createdAt: 'desc' };
    }
  }

  async list(
    tenantId: string,
    activeBranchId: string | null,
    query: ListInvoicesDto,
  ): Promise<PaginatedResult<InvoiceListRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = this.buildInvoiceWhere(query, tenantId, activeBranchId);
    // Two independent reads (not array-form $transaction) so the per-op RLS
    // extension scopes each to the tenant context — see rls-outside-request gaps.
    const [data, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        include: INVOICE_LIST_INCLUDE,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: this.buildInvoiceOrderBy(query.sortBy, query.sortOrder),
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /**
   * Aggregate the seven invoice summary-card totals over the same scoped dataset
   * the list paginates (so cards reconcile with the list).
   * @param tenantId tenant scope
   * @param activeBranchId active branch (from the JWT profile)
   * @param query the same filter set as the list
   */
  async summary(
    tenantId: string,
    activeBranchId: string | null,
    query: InvoiceSummaryQueryDto,
  ): Promise<InvoiceSummary> {
    const where = this.buildInvoiceWhere(query, tenantId, activeBranchId);
    const agg = await this.prisma.invoice.aggregate({
      where,
      _sum: {
        grossAmount: true,
        tdsAmount: true,
        netAmount: true,
        paidInvoice: true,
        paidTds: true,
        outstandingInvoice: true,
        outstandingTds: true,
      },
    });
    return {
      grossAmount: agg._sum.grossAmount ?? 0,
      tdsAmount: agg._sum.tdsAmount ?? 0,
      netAmount: agg._sum.netAmount ?? 0,
      paidInvoice: agg._sum.paidInvoice ?? 0,
      paidTds: agg._sum.paidTds ?? 0,
      outstandingInvoice: agg._sum.outstandingInvoice ?? 0,
      outstandingTds: agg._sum.outstandingTds ?? 0,
    };
  }

  /**
   * Fetch one invoice with its source orders + payment history.
   * @throws InvoiceNotFoundException if missing/soft-deleted/other tenant
   */
  async getOne(id: string, tenantId: string): Promise<InvoiceDetail> {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: INVOICE_DETAIL_INCLUDE,
    });
    if (!invoice) {
      throw new InvoiceNotFoundException(id);
    }
    // B2B Referral Panel isolation: block reading another panel's invoice by id.
    assertInvoicePanelOwnership(invoice, getReferralPanelId());
    return invoice;
  }

  /**
   * Render a B2B invoice as a Referral Invoice PDF with the chosen (or default)
   * `referral_invoice` template. The template is rendered by the Latte engine
   * (bills, and inside each bill its tests), so the data is handed over as the
   * object-shaped `latteData`; the flat context is passed too for a flat-bodied
   * template (bill rows only).
   * @param id invoice id
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from the JWT profile), used to find the
   *   Configuration default template
   * @param templateId explicit template (the picker always sends one); omit to
   *   use the Configuration default, else the first active `referral_invoice`
   * @returns the PDF bytes and the invoice number (used for the file name)
   * @throws InvoiceNotFoundException if the invoice is missing / not visible
   * @throws InvoicePrintCancelledException for a cancelled invoice
   * @throws InvoicePrintPartyNotSupportedException for a non-B2B invoice
   * @throws InvoicePrintTemplateTypeException if `templateId` is not a
   *   `referral_invoice` template
   * @throws InvoicePrintTemplateEmptyException if the template has no header, body or footer
   * @throws InvoicePrintTemplateInactiveException if the template is switched off
   * @throws InvoicePrintOrdersMissingException if a source order can no longer be found
   * @throws NoPdfReportTemplateForTypeException if no template can be resolved
   */
  async print(
    id: string,
    tenantId: string,
    branchId: string | null,
    templateId?: string,
  ): Promise<{ pdf: Buffer; invoiceNo: string }> {
    const invoice = await this.getOne(id, tenantId);
    if (
      invoice.paymentStatus === InvoicePaymentStatus.CANCELLED ||
      invoice.cancelledAt
    ) {
      throw new InvoicePrintCancelledException(id);
    }
    if (invoice.partyType !== InvoicePartyType.B2B) {
      throw new InvoicePrintPartyNotSupportedException(id, invoice.partyType);
    }

    // Resolve + validate the template before doing the heavier data loading.
    const resolvedTemplateId =
      templateId ??
      (await this.pdfTemplateConfigService.resolveTemplateIdForType(
        tenantId,
        branchId,
        REFERRAL_INVOICE_TEMPLATE_TYPE,
      ));
    const template = await this.pdfReportTemplateService.findById(
      resolvedTemplateId,
      tenantId,
    );
    if (template.type !== REFERRAL_INVOICE_TEMPLATE_TYPE) {
      throw new InvoicePrintTemplateTypeException(
        resolvedTemplateId,
        template.type,
      );
    }
    // A switched-off template must not print (the picker never lists it and the
    // default resolver skips it; this closes the stale-screen / direct-call gap).
    if (!template.isActive) {
      throw new InvoicePrintTemplateInactiveException(resolvedTemplateId);
    }
    // A template with no header, body or footer would return a blank PDF as success.
    if (isReferralTemplateEmpty(template.meta)) {
      throw new InvoicePrintTemplateEmptyException(resolvedTemplateId);
    }

    const orderIds = invoice.sourceOrders.map((s) => s.orderId);
    const orderRows = await this.orderService.getOrdersForInvoicePrint(
      tenantId,
      orderIds,
    );
    // Never print a partial invoice: every order the invoice was made from must
    // still resolve, or the bills and the Total row would silently disagree with
    // the invoice.
    const foundIds = new Set(orderRows.map((r) => r.order.id));
    const missing = orderIds.filter((oid) => !foundIds.has(oid));
    if (missing.length > 0) {
      throw new InvoicePrintOrdersMissingException(id, missing);
    }

    // Referring doctors (name parts + qualifications) in ONE query.
    const doctorIds = [
      ...new Set(
        orderRows
          .map((r) => r.order.referredByDoctorId)
          .filter((d): d is string => !!d),
      ),
    ];
    const doctors =
      doctorIds.length > 0
        ? await this.prisma.referralDoctor.findMany({
            where: { id: { in: doctorIds }, tenantId },
            select: {
              id: true,
              firstName: true,
              middleName: true,
              lastName: true,
              qualifications: {
                where: { deletedAt: null },
                orderBy: { createdAt: 'asc' },
                select: { degreeName: true },
              },
            },
          })
        : [];
    const doctorTextById = new Map(
      doctors.map((d) => [
        d.id,
        joinDoctorWithQualifications(
          [d.firstName, d.middleName, d.lastName],
          d.qualifications.map((q) => q.degreeName),
        ),
      ]),
    );

    const [panel, locale, tenant] = await Promise.all([
      this.prisma.referralPanel.findFirst({
        // Not filtered on `deletedAt`: a panel deleted after invoicing still has
        // its address, and the invoice should keep printing it.
        where: { id: invoice.partyId, tenantId },
        select: {
          addressLine1: true,
          addressLine2: true,
          city: true,
          state: true,
          pincode: true,
        },
      }),
      this.tenantService.getLocale(tenantId),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { logoUrl: true, name: true, email: true, phone: true },
      }),
    ]);

    const bills: ReferralInvoicePrintBill[] = orderRows.map(
      ({ order, figures }) => ({
        billId: order.billId || order.orderCode,
        createdAt: order.createdAt,
        patientName: [
          order.patient.firstName,
          order.patient.middleName,
          order.patient.lastName,
        ]
          .filter(Boolean)
          .join(' '),
        patientUmId: order.patient.umId ?? '',
        patientMobile: order.patient.mobile ?? '',
        b2bClient: order.b2bClient,
        referredByName: order.referredByDoctorId
          ? (doctorTextById.get(order.referredByDoctorId) ?? '')
          : '',
        gross: figures.gross,
        discount: figures.discount,
        net: figures.net,
        paid: figures.paid,
        due: figures.due,
        tests: order.items.map((it) => ({
          name:
            it.branchLabTest?.testName ??
            it.branchLabPanel?.panelName ??
            it.direct ??
            '',
          code:
            it.branchLabTest?.testCode ?? it.branchLabPanel?.panelCode ?? '',
          price: Number(it.unitPrice),
          discount: Number(it.discount),
        })),
      }),
    );

    // The logo is fetched here, bounded and checked, and embedded as a data URI so
    // the renderer never waits on (or reads) an arbitrary URL.
    const logoUrl = await loadLogoDataUri(tenant?.logoUrl, {
      onWarn: (m) => this.logger.warn(`Invoice ${id}: ${m}`),
    });

    const built = buildReferralInvoicePrintContext({
      invoice,
      panel,
      bills,
      locale,
      now: new Date(),
      logoUrl,
      company: {
        name: tenant?.name ?? '',
        email: tenant?.email ?? '',
        phone: tenant?.phone ?? '',
      },
    });

    const pdf = await this.pdfReportTemplateService.generatePdf(
      resolvedTemplateId,
      tenantId,
      {
        variables: built.variables,
        images: built.images,
        sections: built.sections,
      },
      built.latteData,
      // Measure the header/footer at their real height (no 57 mm floor), so the
      // invoice does not waste a page. Opt-in: other print types are unchanged.
      { exactHeaderFooterMeasure: true },
    );
    return { pdf, invoiceNo: invoice.invoiceNo };
  }

  /**
   * List an invoice's payment history (newest first). Validates the invoice first.
   * @throws InvoiceNotFoundException if the invoice does not resolve
   */
  async paymentHistory(
    id: string,
    tenantId: string,
  ): Promise<InvoicePaymentHistoryRow[]> {
    await this.getOne(id, tenantId);
    const rows = await this.prisma.invoicePayment.findMany({
      // Reverted receipts are display-hidden here (they surface in the Finance →
      // Payments "Reverted" tab); invoice balances live on the Invoice row.
      where: { invoiceId: id, tenantId, deletedAt: null, revertedAt: null },
      orderBy: { paymentDate: 'desc' },
      select: {
        id: true,
        paymentFor: true,
        amount: true,
        paymentMode: true,
        reference: true,
        attachmentUrl: true,
        paymentDate: true,
        notes: true,
        createdBy: true,
        createdAt: true,
      },
    });
    // Resolve each receipt's recording user (a Person id) to a display name for the
    // "By" column, so the UI shows a name instead of a UUID.
    const names = await this.resolvePersonNames(
      rows.map((r) => r.createdBy).filter((x): x is string => !!x),
    );
    return rows.map((r) => ({
      ...r,
      createdByName: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
    }));
  }

  /**
   * Resolve a set of Person ids to display names (`first middle last`). Mirrors the
   * audit module's resolver. Person is platform-level (no tenant scope).
   * @param ids person ids (may contain blanks/dupes)
   * @returns map of person id → display name (absent ids simply omitted)
   */
  private async resolvePersonNames(
    ids: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const persons = await this.prisma.person.findMany({
      where: { id: { in: unique } },
      select: { id: true, firstName: true, middleName: true, lastName: true },
    });
    return new Map(
      persons.map((p) => [
        p.id,
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' '),
      ]),
    );
  }

  /**
   * Record one receipt (INVOICE or TDS) against an invoice, update its paid /
   * outstanding balances, and recompute its payment + due status. Invoice and TDS
   * receipts are posted as separate calls (distinct mode / reference / audit).
   *
   * The invoice row is locked first and every balance is read from the receipts
   * under that lock, so two receipts at once cannot lose or double-count money. In
   * the same transaction the money received so far is shared out to the invoice's
   * orders, oldest first ({@link InvoiceAllocationService}), so the orders' own
   * Paid / Partially Paid / Not Paid status follows the invoice.
   * @param id invoice id
   * @param tenantId tenant scope
   * @param branchId active branch (from the JWT profile)
   * @param actorId acting person id (recorded as `createdBy` on the receipt)
   * @param dto receipt payload
   * @throws InvoiceNotFoundException if the invoice does not resolve
   * @throws InvoiceAlreadyCancelledException if the invoice is cancelled
   * @throws InvoicePaymentExceedsOutstandingException if the amount is too high
   */
  async receivePayment(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string | null,
    dto: ReceiveInvoicePaymentDto,
  ): Promise<InvoiceDetail> {
    // Existence / tenant / B2B-panel scope (404 or 403 before any write).
    const scoped = await this.getOne(id, tenantId);
    if (scoped.paymentStatus === InvoicePaymentStatus.CANCELLED) {
      throw new InvoiceAlreadyCancelledException(id);
    }

    await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // Take the invoice's row lock FIRST. Two receipts arriving together queue here,
        // so each one reads the other's committed receipt instead of overwriting it.
        // (A no-op UPDATE is the lock: Prisma has no `FOR UPDATE`.)
        await tx.invoice.update({
          where: { id },
          data: { updatedBy: actorId },
        });
        const invoice = await tx.invoice.findFirst({
          where: { id, tenantId, deletedAt: null },
          select: {
            netAmount: true,
            tdsAmount: true,
            invoiceDueDate: true,
            settledLate: true,
            paymentStatus: true,
          },
        });
        if (!invoice) throw new InvoiceNotFoundException(id);
        if (invoice.paymentStatus === InvoicePaymentStatus.CANCELLED) {
          throw new InvoiceAlreadyCancelledException(id);
        }

        // Balances come from the receipts themselves, read under the lock, never from
        // a figure read before it.
        const before = await this.sumReceipts(tx, id, tenantId);
        const outstanding =
          dto.paymentFor === InvoicePaymentFor.INVOICE
            ? invoice.netAmount - before.paidInvoice
            : invoice.tdsAmount - before.paidTds;
        if (dto.amount > outstanding) {
          throw new InvoicePaymentExceedsOutstandingException(
            outstanding,
            dto.amount,
          );
        }

        await tx.invoicePayment.create({
          data: {
            tenantId,
            branchId,
            invoiceId: id,
            paymentFor: dto.paymentFor,
            amount: dto.amount,
            paymentMode: dto.paymentMode,
            reference: dto.reference,
            attachmentUrl: dto.attachmentUrl ?? null,
            paymentDate: dto.paymentDate
              ? new Date(dto.paymentDate)
              : new Date(),
            notes: dto.notes ?? null,
            createdBy: actorId,
          },
        });

        const paidInvoice =
          before.paidInvoice +
          (dto.paymentFor === InvoicePaymentFor.INVOICE ? dto.amount : 0);
        const paidTds =
          before.paidTds +
          (dto.paymentFor === InvoicePaymentFor.TDS ? dto.amount : 0);
        const outstandingInvoice = invoice.netAmount - paidInvoice;
        const outstandingTds = invoice.tdsAmount - paidTds;
        const paymentStatus = this.derivePaymentStatus(
          paidInvoice,
          outstandingInvoice,
        );

        // "Settled Late": the invoice reaches COMPLETED (net fully received) after its
        // due date. Set once on that transition; never cleared. Reporting flag only —
        // dueStatus stays ON_TIME (there is no unpaid balance).
        const settledLate =
          invoice.settledLate ||
          (paymentStatus === InvoicePaymentStatus.COMPLETED &&
            Date.now() > invoice.invoiceDueDate.getTime());

        await tx.invoice.update({
          where: { id },
          data: {
            paidInvoice,
            paidTds,
            outstandingInvoice,
            outstandingTds,
            paymentStatus,
            dueStatus: this.deriveDueStatus(
              invoice.invoiceDueDate,
              outstandingInvoice,
            ),
            settledLate,
            updatedBy: actorId,
          },
        });

        // Share the money out to the invoice's orders (oldest first) in the same
        // transaction: the receipt and the orders' new status succeed or fail together.
        await this.allocation.reallocate(tx, tenantId, id, actorId);
      },
      INVOICE_CREATE_TX_OPTIONS,
    );

    return this.getOne(id, tenantId);
  }

  /**
   * Record a verified online payment-gateway (PayU) collection against an invoice.
   * Books a single **INVOICE** receipt (`paymentMode = ONLINE`, `reference` = the
   * gateway transaction id) through the exact same {@link receivePayment} path as a
   * manual "Receive Payment", so every balance, status and order allocation stays
   * identical — the gateway flow is just another way to trigger that one booking.
   *
   * The amount collected is the invoice's **net** outstanding (the party withholds
   * TDS and deposits it itself), so no TDS receipt is created here. Invoked by the
   * payment-gateway callback on a hash-verified SUCCESS (there is no logged-in
   * actor, so `createdBy` is null).
   * @param tenantId tenant scope (the callback runs inside this tenant's RLS context)
   * @param input the invoice, its branch, the confirmed amount, and the gateway ref
   * @returns the updated invoice detail
   * @throws InvoiceNotFoundException if the invoice does not resolve
   * @throws InvoiceAlreadyCancelledException if the invoice is cancelled
   * @throws InvoicePaymentExceedsOutstandingException if the amount exceeds the net balance
   */
  async recordGatewayInvoicePayment(
    tenantId: string,
    input: {
      invoiceId: string;
      branchId: string | null;
      amount: number;
      reference: string;
    },
  ): Promise<InvoiceDetail> {
    return this.receivePayment(
      input.invoiceId,
      tenantId,
      input.branchId,
      null,
      {
        paymentFor: InvoicePaymentFor.INVOICE,
        amount: input.amount,
        paymentMode: PaymentMode.ONLINE,
        reference: input.reference,
      },
    );
  }

  /**
   * Revert a SINGLE invoice receipt (the Finance → Payments "Revert" action on an
   * invoice row). Unlike cancelling the whole invoice, this affects only the one
   * receipt. The row is kept active (`deletedAt` NULL) but its `amount` is zeroed
   * and `revertedAt`/`revertedAmount` are stamped (symmetric with a direct-payment
   * revert, so the ledger treats both the same); the invoice's paid / outstanding
   * balances and payment + due status are recomputed off the REMAINING
   * non-reverted receipts. The invoice stays active — so if it drops out of
   * COMPLETED, its source orders reappear on the Outstanding report automatically.
   * @param id invoice id
   * @param paymentId the receipt row to revert
   * @param tenantId tenant scope
   * @param actorId acting person id (recorded as `revertedBy`)
   * @param reason optional free-text reason
   * @throws InvoiceNotFoundException if the invoice does not resolve
   * @throws InvoiceAlreadyCancelledException if the invoice is cancelled
   * @throws InvoicePaymentNotFoundException if the receipt does not resolve / is already reverted
   */
  async revertPayment(
    id: string,
    paymentId: string,
    tenantId: string,
    actorId: string | null,
    reason?: string,
  ): Promise<InvoiceDetail> {
    // Existence / tenant / B2B-panel scope (404 or 403 before any write).
    const scoped = await this.getOne(id, tenantId);
    if (scoped.paymentStatus === InvoicePaymentStatus.CANCELLED) {
      throw new InvoiceAlreadyCancelledException(id);
    }

    await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // Same invoice row lock as a new receipt, so a revert and a receipt arriving
        // together queue instead of overwriting each other.
        await tx.invoice.update({
          where: { id },
          data: { updatedBy: actorId },
        });
        const invoice = await tx.invoice.findFirst({
          where: { id, tenantId, deletedAt: null },
          select: {
            netAmount: true,
            tdsAmount: true,
            invoiceDueDate: true,
            paymentStatus: true,
          },
        });
        if (!invoice) throw new InvoiceNotFoundException(id);
        if (invoice.paymentStatus === InvoicePaymentStatus.CANCELLED) {
          throw new InvoiceAlreadyCancelledException(id);
        }

        // A reverted receipt stays active, so exclude `revertedAt` rows too (can't
        // re-revert).
        const payment = await tx.invoicePayment.findFirst({
          where: {
            id: paymentId,
            invoiceId: id,
            tenantId,
            deletedAt: null,
            revertedAt: null,
          },
          select: { id: true, amount: true },
        });
        if (!payment) {
          throw new InvoicePaymentNotFoundException(paymentId);
        }

        await tx.invoicePayment.update({
          where: { id: paymentId },
          data: {
            revertedAt: new Date(),
            revertedBy: actorId,
            revertReason: reason ?? null,
            revertedAmount: payment.amount,
            // Zero the money but keep the row active (symmetric with direct revert).
            amount: 0,
          },
        });

        // Recompute paid totals from the full set of REMAINING non-reverted receipts
        // (a fresh sum, not a delta) so the balances can never drift.
        const { paidInvoice, paidTds } = await this.sumReceipts(
          tx,
          id,
          tenantId,
        );
        const outstandingInvoice = invoice.netAmount - paidInvoice;
        const outstandingTds = invoice.tdsAmount - paidTds;

        await tx.invoice.update({
          where: { id },
          data: {
            paidInvoice,
            paidTds,
            outstandingInvoice,
            outstandingTds,
            paymentStatus: this.derivePaymentStatus(
              paidInvoice,
              outstandingInvoice,
            ),
            dueStatus: this.deriveDueStatus(
              invoice.invoiceDueDate,
              outstandingInvoice,
            ),
            // `settledLate` is a one-way reporting flag — never cleared on revert.
            updatedBy: actorId,
          },
        });

        // Take the reverted receipt's share back off the orders; the remaining
        // receipts are re-shared oldest first.
        await this.allocation.reallocate(tx, tenantId, id, actorId);
      },
      INVOICE_CREATE_TX_OPTIONS,
    );

    return this.getOne(id, tenantId);
  }

  /**
   * Total of the invoice's live (non-reverted) receipts, split into INVOICE and TDS.
   * Read inside the caller's transaction, under the invoice row lock.
   */
  private async sumReceipts(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    tenantId: string,
  ): Promise<{ paidInvoice: number; paidTds: number }> {
    const sum = async (paymentFor: InvoicePaymentFor): Promise<number> => {
      const agg = await tx.invoicePayment.aggregate({
        where: {
          invoiceId,
          tenantId,
          deletedAt: null,
          revertedAt: null,
          paymentFor,
        },
        _sum: { amount: true },
      });
      return agg._sum.amount ?? 0;
    };
    return {
      paidInvoice: await sum(InvoicePaymentFor.INVOICE),
      paidTds: await sum(InvoicePaymentFor.TDS),
    };
  }

  /**
   * Cancel an invoice with a mandatory reason. Blocked when any payment exists. The
   * invoice stays historically visible (not soft-deleted) so its number is never
   * reused; its source-order links are soft-deleted so those orders can be
   * invoiced again.
   * @throws InvoiceNotFoundException if the invoice does not resolve
   * @throws InvoiceAlreadyCancelledException if already cancelled
   * @throws InvoiceCancelBlockedHasPaymentsException if payments were recorded
   */
  async cancel(
    id: string,
    tenantId: string,
    actorId: string | null,
    dto: CancelInvoiceDto,
  ): Promise<InvoiceDetail> {
    const invoice = await this.getOne(id, tenantId);
    if (invoice.paymentStatus === InvoicePaymentStatus.CANCELLED) {
      throw new InvoiceAlreadyCancelledException(id);
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      // Take the invoice's row lock FIRST, exactly like `receivePayment`, and only then look at the receipts: a
      // receipt that arrives while this cancel is running either committed before the lock (so it is counted
      // below and the cancel is refused) or waits for it and finds the invoice cancelled. Counting before the lock
      // left a cancelled invoice that still held a live receipt and an order share.
      // (A no-op UPDATE is the lock: Prisma has no `FOR UPDATE`.)
      await tx.invoice.update({
        where: { id },
        data: { updatedBy: actorId },
      });
      const locked = await tx.invoice.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { paymentStatus: true },
      });
      if (!locked) throw new InvoiceNotFoundException(id);
      if (locked.paymentStatus === InvoicePaymentStatus.CANCELLED) {
        throw new InvoiceAlreadyCancelledException(id);
      }
      // Reverted receipts stay active but no longer represent money — they must not
      // block cancellation (a fully-reverted invoice should be cancellable).
      const paymentCount = await tx.invoicePayment.count({
        where: { invoiceId: id, tenantId, deletedAt: null, revertedAt: null },
      });
      if (paymentCount > 0) {
        throw new InvoiceCancelBlockedHasPaymentsException(id);
      }
      await tx.invoice.update({
        where: { id },
        data: {
          paymentStatus: InvoicePaymentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledBy: actorId,
          cancelReason: dto.cancelReason,
          updatedBy: actorId,
        },
      });
      await tx.invoiceSourceOrder.updateMany({
        where: { invoiceId: id, tenantId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
    });

    return this.getOne(id, tenantId);
  }

  // ── private helpers ──────────────────────────────────────────────────────────

  /** The order's FK for the chosen party type (null when absent). */
  private partyFk(
    info: OrderPartyInfo,
    partyType: InvoicePartyType,
  ): string | null {
    switch (partyType) {
      case InvoicePartyType.B2B:
        return info.referralPanelId;
      case InvoicePartyType.REFERRED_BY:
        return info.referredByDoctorId;
      case InvoicePartyType.INTERNAL_REFERRAL_USER:
        return info.internalReferralId;
      case InvoicePartyType.EXTERNAL_REFERRAL_USER:
        return info.externalReferralId;
    }
  }

  /**
   * Resolve the party master snapshot (name / mobile / TDS defaults) for the chosen
   * party type. B2B (ReferralPanel) carries no TDS config, so TDS defaults off.
   * @throws InvoicePartyResolutionException when the master row is missing
   */
  private async resolveParty(
    tx: Prisma.TransactionClient,
    partyType: InvoicePartyType,
    partyId: string,
    tenantId: string,
  ): Promise<ResolvedParty> {
    const scope = { id: partyId, tenantId, deletedAt: null };
    switch (partyType) {
      case InvoicePartyType.B2B: {
        const panel = await tx.referralPanel.findFirst({
          where: scope,
          select: { name: true, directorMobile: true },
        });
        if (!panel)
          throw new InvoicePartyResolutionException(partyType, partyId);
        return {
          name: panel.name,
          mobile: panel.directorMobile,
          isTdsApplicable: false,
          tds: 0,
        };
      }
      case InvoicePartyType.REFERRED_BY: {
        const doc = await tx.referralDoctor.findFirst({
          where: scope,
          select: {
            firstName: true,
            lastName: true,
            mobileNumber: true,
            isTdsApplicable: true,
            tds: true,
          },
        });
        if (!doc) throw new InvoicePartyResolutionException(partyType, partyId);
        return {
          name: [doc.firstName, doc.lastName].filter(Boolean).join(' ').trim(),
          mobile: doc.mobileNumber,
          isTdsApplicable: doc.isTdsApplicable,
          tds: doc.tds ?? 0,
        };
      }
      case InvoicePartyType.INTERNAL_REFERRAL_USER: {
        const ref = await tx.internalReferral.findFirst({
          where: scope,
          select: {
            firstName: true,
            lastName: true,
            fullName: true,
            mobileNumber: true,
            isTdsApplicable: true,
            tds: true,
          },
        });
        if (!ref) throw new InvoicePartyResolutionException(partyType, partyId);
        const name =
          ref.fullName ??
          [ref.firstName, ref.lastName].filter(Boolean).join(' ').trim();
        return {
          name,
          mobile: ref.mobileNumber,
          isTdsApplicable: ref.isTdsApplicable,
          tds: ref.tds ?? 0,
        };
      }
      case InvoicePartyType.EXTERNAL_REFERRAL_USER: {
        const ref = await tx.externalReferral.findFirst({
          where: scope,
          select: {
            name: true,
            mobileNumber: true,
            isTdsApplicable: true,
            tds: true,
          },
        });
        if (!ref) throw new InvoicePartyResolutionException(partyType, partyId);
        return {
          name: ref.name,
          mobile: ref.mobileNumber,
          isTdsApplicable: ref.isTdsApplicable,
          tds: ref.tds ?? 0,
        };
      }
    }
  }

  /**
   * Draw the next invoice number from the tenant's billing settings, bumping the
   * counter atomically. Auto-creates the settings row on first use (mirrors the
   * billing-settings "created on first access" behaviour).
   */
  private async nextInvoiceNo(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<string> {
    const existing = await tx.billingSetting.findUnique({
      where: { tenantId },
      select: { id: true },
    });
    let prefix: string;
    let num: number;
    if (existing) {
      // One UPDATE ... RETURNING: the row lock makes concurrent creates take
      // different numbers (a read followed by an increment handed two requests
      // the same number).
      const bumped = await tx.billingSetting.update({
        where: { tenantId },
        data: { nextInvoiceNumber: { increment: 1 } },
        select: { invoicePrefix: true, nextInvoiceNumber: true },
      });
      prefix = bumped.invoicePrefix;
      num = bumped.nextInvoiceNumber - 1;
    } else {
      prefix = 'INV-';
      num = 1;
      await tx.billingSetting.create({
        data: { tenantId, nextInvoiceNumber: 2 },
      });
    }
    return `${prefix}${String(num).padStart(4, '0')}`;
  }

  /**
   * Payment status under the "Invoice Amount Only" completion rule: COMPLETED once
   * the net invoice balance is settled (outstanding TDS is tracked separately and
   * does not block completion), PARTIAL once anything is paid, else PENDING.
   */
  private derivePaymentStatus(
    paidInvoice: number,
    outstandingInvoice: number,
  ): InvoicePaymentStatus {
    if (outstandingInvoice <= 0) return InvoicePaymentStatus.COMPLETED;
    if (paidInvoice > 0) return InvoicePaymentStatus.PARTIAL;
    return InvoicePaymentStatus.PENDING;
  }

  /** OVERDUE when a balance remains past the due date, else ON_TIME. */
  private deriveDueStatus(
    invoiceDueDate: Date,
    outstandingInvoice: number,
  ): InvoiceDueStatus {
    if (outstandingInvoice > 0 && invoiceDueDate.getTime() < Date.now()) {
      return InvoiceDueStatus.OVERDUE;
    }
    return InvoiceDueStatus.ON_TIME;
  }

  /** Build the shared WHERE clause for list + summary (tenant + branch + filters). */
  private buildInvoiceWhere(
    query: ListInvoicesDto | InvoiceSummaryQueryDto,
    tenantId: string,
    activeBranchId: string | null,
  ): Prisma.InvoiceWhereInput {
    const where: Prisma.InvoiceWhereInput = { tenantId, deletedAt: null };
    // Multi-branch selection wins; else a single branch; else the active branch
    // (default). Every branch is ANDed with `tenantId`, so a foreign id matches
    // nothing.
    if (query.branchIds && query.branchIds.length > 0) {
      where.branchId = { in: query.branchIds };
    } else {
      const branchId = query.branchId ?? activeBranchId;
      if (branchId) where.branchId = branchId;
    }
    if (query.invoiceType) where.partyType = query.invoiceType;
    if (query.partyId) where.partyId = query.partyId;
    // B2B Referral Panel isolation: force partyType=B2B + this panel (overrides
    // any client-supplied invoiceType/partyId for a B2B session).
    applyB2bInvoiceScope(where, getReferralPanelId());
    if (query.paymentStatus) where.paymentStatus = query.paymentStatus;
    if (query.dueStatus) where.dueStatus = query.dueStatus;
    if (query.dateFrom || query.dateTo) {
      where.invoiceDate = {};
      if (query.dateFrom) where.invoiceDate.gte = new Date(query.dateFrom);
      if (query.dateTo) where.invoiceDate.lte = new Date(query.dateTo);
    }
    if (query.search) {
      const contains = { contains: query.search, mode: 'insensitive' as const };
      where.OR = [
        { invoiceNo: contains },
        { partyName: contains },
        { partyMobile: contains },
      ];
    }
    return where;
  }
}
