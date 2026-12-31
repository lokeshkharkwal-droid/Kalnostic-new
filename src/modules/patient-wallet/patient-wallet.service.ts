import { Injectable } from '@nestjs/common';
import {
  PatientWalletTransactionType,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { roundToTwoDecimalPlaces } from '../../common/utils';
import { CreateWalletDto } from './dto/create-wallet.dto';
import { RechargeWalletDto } from './dto/recharge-wallet.dto';
import { WithdrawWalletDto } from './dto/withdraw-wallet.dto';
import { ListWalletsQueryDto } from './dto/list-wallets-query.dto';
import { ListWalletTransactionsQueryDto } from './dto/list-wallet-transactions-query.dto';
import {
  mapWallet,
  mapWalletTransaction,
  PatientWalletEntity,
  PatientWalletTransactionEntity,
  WALLET_PATIENT_INCLUDE,
} from './entities/patient-wallet.entity';
import {
  InsufficientWalletBalanceException,
  WalletAlreadyExistsException,
  WalletInactiveException,
  WalletNotFoundException,
  WalletPatientNotFoundException,
} from './exceptions/patient-wallet.exceptions';

/** The signed-in user performing a wallet action (its active branch + name are
 *  stamped on every ledger entry — "Branch" + "Done By"). */
export interface WalletActor {
  personId: string | null;
  branchId: string | null;
  displayName?: string | null;
}

/** A wallet debit requested inside another module's transaction (payment flows). */
export interface WalletDebitInput {
  tenantId: string;
  patientId: string;
  amount: number;
  /** The branch the entry happened at (the order's branch) — stamped on the ledger. */
  branchId: string | null;
  orderId: string | null;
  paymentDetailsId: string | null;
  actorId: string | null;
  actorName?: string | null;
  reference?: string | null;
  comment?: string | null;
}

/** A wallet credit-back requested inside another module's transaction (reverts). */
export interface WalletRefundInput {
  tenantId: string;
  patientId: string;
  amount: number;
  /** The branch the entry happened at (the order's branch) — stamped on the ledger. */
  branchId: string | null;
  orderId: string | null;
  paymentDetailsId: string | null;
  actorId: string | null;
  actorName?: string | null;
  comment?: string | null;
}

/**
 * Patient prepaid-wallet business logic: register, list, recharge, withdraw and
 * ledger history, plus the in-transaction debit/refund the payment flows call.
 * Every read/write is tenant-scoped (CLAUDE.md §4.7); multi-statement writes run
 * inside `PrismaService.withTenant` so RLS resolves. `balance` is kept in
 * lock-step with the append-only ledger; a debit locks the wallet row
 * (`FOR UPDATE`) so two concurrent payments can't both pass the balance check.
 */
@Injectable()
export class PatientWalletService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Register a prepaid wallet for a patient (opens at a zero balance). One ACTIVE
   * wallet per patient per tenant — enforced here and by the partial unique index.
   * @param tenantId tenant scope
   * @param dto the patient to open a wallet for
   * @param actor the acting user + active branch (branch stored on the wallet)
   * @returns the created wallet
   * @throws WalletPatientNotFoundException if the patient isn't in the tenant
   * @throws WalletAlreadyExistsException if the patient already has a wallet
   */
  async register(
    tenantId: string,
    dto: CreateWalletDto,
    actor: WalletActor,
  ): Promise<PatientWalletEntity> {
    const patient = await this.prisma.patient.findFirst({
      where: { id: dto.patientId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!patient) throw new WalletPatientNotFoundException(dto.patientId);

    const existing = await this.prisma.patientWallet.findFirst({
      where: { tenantId, patientId: dto.patientId, deletedAt: null },
      select: { id: true },
    });
    if (existing) throw new WalletAlreadyExistsException(dto.patientId);

    try {
      const created = await this.prisma.withTenant(tenantId, (tx) =>
        tx.patientWallet.create({
          data: {
            tenantId,
            branchId: actor.branchId,
            patientId: dto.patientId,
            balance: 0,
            createdBy: actor.personId,
            updatedBy: actor.personId,
          },
          include: WALLET_PATIENT_INCLUDE,
        }),
      );
      return mapWallet(created);
    } catch (e) {
      // Partial unique index backstop against a concurrent double-register.
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new WalletAlreadyExistsException(dto.patientId);
      }
      throw e;
    }
  }

  /**
   * Paginated register of the tenant's wallets, newest first, optionally filtered
   * by the patient's name or mobile.
   */
  async findAll(
    tenantId: string,
    query: ListWalletsQueryDto,
  ): Promise<PaginatedResult<PatientWalletEntity>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.PatientWalletWhereInput = { tenantId, deletedAt: null };
    const search = query.search?.trim();
    if (search) {
      where.patient = {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { middleName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { mobile: { contains: search, mode: 'insensitive' } },
        ],
      };
    }
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
        ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}),
      };
    }
    const [data, total] = await Promise.all([
      this.prisma.patientWallet.findMany({
        where,
        include: WALLET_PATIENT_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.patientWallet.count({ where }),
    ]);
    return { data: data.map(mapWallet), total, page, limit };
  }

  /**
   * Fetch one wallet by id, scoped to the caller's tenant.
   * @throws WalletNotFoundException if missing/soft-deleted/other tenant
   */
  async findById(id: string, tenantId: string): Promise<PatientWalletEntity> {
    const row = await this.prisma.patientWallet.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: WALLET_PATIENT_INCLUDE,
    });
    if (!row) throw new WalletNotFoundException({ id });
    return mapWallet(row);
  }

  /**
   * The patient's active wallet, or `null` when they have none. Drives the
   * balance badge on the registration/billing payment screens, so it never
   * throws — a patient without a wallet simply resolves to `null`.
   */
  async findByPatient(
    tenantId: string,
    patientId: string,
  ): Promise<PatientWalletEntity | null> {
    const row = await this.prisma.patientWallet.findFirst({
      where: { tenantId, patientId, deletedAt: null },
      include: WALLET_PATIENT_INCLUDE,
    });
    return row ? mapWallet(row) : null;
  }

  /**
   * Paginated ledger history for a wallet, newest first.
   * @throws WalletNotFoundException if the wallet isn't in the tenant
   */
  async listTransactions(
    id: string,
    tenantId: string,
    query: ListWalletTransactionsQueryDto,
  ): Promise<PaginatedResult<PatientWalletTransactionEntity>> {
    await this.assertWalletExists(id, tenantId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.PatientWalletTransactionWhereInput = {
      walletId: id,
      tenantId,
    };
    if (query.type) where.type = query.type;
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
        ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}),
      };
    }
    const order = query.sort === 'asc' ? 'asc' : 'desc';
    const [data, total] = await Promise.all([
      this.prisma.patientWalletTransaction.findMany({
        where,
        orderBy: { createdAt: order },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.patientWalletTransaction.count({ where }),
    ]);
    const resolved = await this.resolveTxnRefs(tenantId, data);
    return {
      data: data.map((r) =>
        mapWalletTransaction(r, {
          branchName: r.branchId ? resolved.branches.get(r.branchId) : null,
          orderCode: r.orderId ? resolved.orders.get(r.orderId) : null,
          // Fall back to the person's name when "Done By" wasn't stamped at write
          // time (e.g. a payment collected via the order/billing flow).
          createdByName:
            r.createdByName ??
            (r.createdBy ? resolved.persons.get(r.createdBy) : null),
        }),
      ),
      total,
      page,
      limit,
    };
  }

  /**
   * Resolve the branch names, order codes and actor names referenced by a page of
   * ledger entries, in one lookup per dimension (the "Branch" + "Done By" columns
   * and the linked order number on PAYMENT/REFUND rows).
   */
  private async resolveTxnRefs(
    tenantId: string,
    rows: {
      branchId: string | null;
      orderId: string | null;
      createdBy: string | null;
    }[],
  ): Promise<{
    branches: Map<string, string>;
    orders: Map<string, string>;
    persons: Map<string, string>;
  }> {
    const uniq = (xs: (string | null)[]) => [
      ...new Set(xs.filter((v): v is string => !!v)),
    ];
    const branchIds = uniq(rows.map((r) => r.branchId));
    const orderIds = uniq(rows.map((r) => r.orderId));
    const personIds = uniq(rows.map((r) => r.createdBy));
    const [branchRows, orderRows, personRows] = await Promise.all([
      branchIds.length
        ? this.prisma.branch.findMany({
            where: { id: { in: branchIds }, tenantId },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      orderIds.length
        ? this.prisma.order.findMany({
            where: { id: { in: orderIds }, tenantId },
            select: { id: true, orderCode: true },
          })
        : Promise.resolve([]),
      personIds.length
        ? this.prisma.person.findMany({
            where: { id: { in: personIds } },
            select: { id: true, firstName: true, lastName: true },
          })
        : Promise.resolve([]),
    ]);
    return {
      branches: new Map(branchRows.map((b) => [b.id, b.name])),
      orders: new Map(orderRows.map((o) => [o.id, o.orderCode])),
      persons: new Map(
        personRows.map((p) => [
          p.id,
          [p.firstName, p.lastName].filter(Boolean).join(' ').trim(),
        ]),
      ),
    };
  }

  /**
   * Add funds to a wallet (a CREDIT ledger entry) and raise the balance.
   * @throws WalletNotFoundException / WalletInactiveException
   */
  async recharge(
    id: string,
    tenantId: string,
    dto: RechargeWalletDto,
    actor: WalletActor,
  ): Promise<PatientWalletEntity> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const wallet = await this.lockWallet(tx, id, tenantId);
      if (!wallet.isActive) throw new WalletInactiveException(id);
      const next = roundToTwoDecimalPlaces(
        wallet.balance.toNumber() + dto.amount,
      );
      await this.applyEntry(tx, {
        wallet,
        tenantId,
        branchId: actor.branchId,
        amount: dto.amount,
        nextBalance: next,
        type: PatientWalletTransactionType.CREDIT,
        paymentMode: dto.paymentMode,
        actorId: actor.personId,
        actorName: actor.displayName ?? null,
        reference: dto.reference ?? null,
        comment: dto.comment ?? null,
      });
      return this.readWalletInTx(tx, id, tenantId);
    });
  }

  /**
   * Manually remove funds from a wallet (a WITHDRAWAL ledger entry), guarding the
   * available balance.
   * @throws WalletNotFoundException / WalletInactiveException /
   *   InsufficientWalletBalanceException
   */
  async withdraw(
    id: string,
    tenantId: string,
    dto: WithdrawWalletDto,
    actor: WalletActor,
  ): Promise<PatientWalletEntity> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const wallet = await this.lockWallet(tx, id, tenantId);
      if (!wallet.isActive) throw new WalletInactiveException(id);
      const balance = wallet.balance.toNumber();
      if (dto.amount > balance) {
        throw new InsufficientWalletBalanceException(balance, dto.amount);
      }
      const next = roundToTwoDecimalPlaces(balance - dto.amount);
      await this.applyEntry(tx, {
        wallet,
        tenantId,
        branchId: actor.branchId,
        amount: dto.amount,
        nextBalance: next,
        type: PatientWalletTransactionType.WITHDRAWAL,
        paymentMode: dto.paymentMode,
        reason: dto.reason,
        actorId: actor.personId,
        actorName: actor.displayName ?? null,
        comment: dto.comment ?? null,
      });
      return this.readWalletInTx(tx, id, tenantId);
    });
  }

  /**
   * Debit a patient's wallet as a PAYMENT, INSIDE the caller's existing
   * transaction (the payment-ledger write). Because it shares that transaction,
   * an overdraw throws and rolls the whole payment back — money is never deducted
   * for a payment that doesn't persist. The wallet row is locked (`FOR UPDATE`),
   * so two concurrent payments can't both pass the balance check.
   *
   * No-ops silently for a non-positive amount. Overdraw is blocked unless the
   * tenant's `canPatientWalletGoNegative` setting is on.
   * @param tx the caller's active tenant-scoped transaction client
   * @param input the debit (patient, amount, order/payment linkage)
   * @throws WalletNotFoundException if the patient has no active wallet
   * @throws InsufficientWalletBalanceException if it would overdraw
   */
  async debitForPaymentInTx(
    tx: Prisma.TransactionClient,
    input: WalletDebitInput,
  ): Promise<{ amount: number; remaining: number } | null> {
    const amount = roundToTwoDecimalPlaces(input.amount);
    if (amount <= 0) return null;
    const wallet = await this.lockWalletByPatient(
      tx,
      input.patientId,
      input.tenantId,
    );
    if (!wallet.isActive) throw new WalletInactiveException(wallet.id);
    const balance = wallet.balance.toNumber();
    const allowNegative = await this.canGoNegative(tx, input.tenantId);
    if (!allowNegative && amount > balance) {
      throw new InsufficientWalletBalanceException(balance, amount);
    }
    const next = roundToTwoDecimalPlaces(balance - amount);
    await this.applyEntry(tx, {
      wallet,
      tenantId: input.tenantId,
      // The entry is recorded at the branch the order was placed at, not the
      // wallet's registration branch.
      branchId: input.branchId,
      amount,
      nextBalance: next,
      type: PatientWalletTransactionType.PAYMENT,
      actorId: input.actorId,
      actorName: input.actorName ?? null,
      orderId: input.orderId,
      paymentDetailsId: input.paymentDetailsId,
      reference: input.reference ?? null,
      comment: input.comment ?? null,
    });
    // The caller emits `wallet.deducted` AFTER its transaction commits so the
    // patient is messaged (amount used + remaining balance) only for a payment
    // that actually persisted.
    return { amount, remaining: next };
  }

  /**
   * Credit a wallet back as a REFUND, INSIDE the caller's transaction — used when
   * a WALLET payment is reverted/refunded so the money returns to the wallet. A
   * no-op (not an error) when the patient has no active wallet or the amount is
   * non-positive, so a revert never fails just because the wallet was closed.
   * @param tx the caller's active tenant-scoped transaction client
   * @param input the credit-back (patient, amount, order/payment linkage)
   */
  async refundToWalletInTx(
    tx: Prisma.TransactionClient,
    input: WalletRefundInput,
  ): Promise<void> {
    const amount = roundToTwoDecimalPlaces(input.amount);
    if (amount <= 0) return;
    const wallet = await this.findActiveWalletForUpdate(
      tx,
      input.patientId,
      input.tenantId,
    );
    if (!wallet) return; // wallet closed — nothing to credit back to
    const next = roundToTwoDecimalPlaces(wallet.balance.toNumber() + amount);
    await this.applyEntry(tx, {
      wallet,
      tenantId: input.tenantId,
      branchId: input.branchId,
      amount,
      nextBalance: next,
      type: PatientWalletTransactionType.REFUND,
      actorId: input.actorId,
      actorName: input.actorName ?? null,
      orderId: input.orderId,
      paymentDetailsId: input.paymentDetailsId,
      comment: input.comment ?? null,
    });
  }

  // ── Internal helpers ──────────────────────────────────────────────────────────

  /** Whether this tenant permits a wallet balance to go negative (default false). */
  private async canGoNegative(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<boolean> {
    const setting = await tx.tenantSetting.findUnique({
      where: { tenantId },
      select: { canPatientWalletGoNegative: true },
    });
    return setting?.canPatientWalletGoNegative ?? false;
  }

  /**
   * Re-read a wallet (with its patient) INSIDE the write transaction and map it,
   * so the response reflects the just-applied balance. Reading via the service's
   * own `this.prisma` here would open a separate connection that can't see the
   * uncommitted update under RLS, returning a stale balance.
   */
  private async readWalletInTx(
    tx: Prisma.TransactionClient,
    id: string,
    tenantId: string,
  ): Promise<PatientWalletEntity> {
    const row = await tx.patientWallet.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: WALLET_PATIENT_INCLUDE,
    });
    if (!row) throw new WalletNotFoundException({ id });
    return mapWallet(row);
  }

  /** Confirm a wallet is in the tenant (for read endpoints that then query it). */
  private async assertWalletExists(
    id: string,
    tenantId: string,
  ): Promise<void> {
    const row = await this.prisma.patientWallet.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!row) throw new WalletNotFoundException({ id });
  }

  /** Lock a wallet row by id (`FOR UPDATE`) and return it; throws if missing. */
  private async lockWallet(
    tx: Prisma.TransactionClient,
    id: string,
    tenantId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM patient_wallets WHERE id = ${id} AND tenant_id = ${tenantId} AND deleted_at IS NULL FOR UPDATE`;
    const wallet = await tx.patientWallet.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!wallet) throw new WalletNotFoundException({ id });
    return wallet;
  }

  /** Lock a patient's active wallet (`FOR UPDATE`); throws if they have none. */
  private async lockWalletByPatient(
    tx: Prisma.TransactionClient,
    patientId: string,
    tenantId: string,
  ) {
    const wallet = await this.findActiveWalletForUpdate(
      tx,
      patientId,
      tenantId,
    );
    if (!wallet) throw new WalletNotFoundException({ patientId });
    return wallet;
  }

  /** Find+lock a patient's active wallet, or `null` if they have none. */
  private async findActiveWalletForUpdate(
    tx: Prisma.TransactionClient,
    patientId: string,
    tenantId: string,
  ) {
    const existing = await tx.patientWallet.findFirst({
      where: { tenantId, patientId, deletedAt: null },
      select: { id: true },
    });
    if (!existing) return null;
    await tx.$queryRaw`SELECT id FROM patient_wallets WHERE id = ${existing.id} AND tenant_id = ${tenantId} FOR UPDATE`;
    return tx.patientWallet.findFirst({
      where: { id: existing.id, tenantId, deletedAt: null },
    });
  }

  /**
   * Write a ledger entry and move the wallet's balance to `nextBalance`, in one
   * step inside the caller's transaction. `amount` is always stored as a positive
   * magnitude; `type` says whether it added or removed funds.
   */
  private async applyEntry(
    tx: Prisma.TransactionClient,
    input: {
      wallet: { id: string; branchId: string | null };
      tenantId: string;
      /** The branch the entry happened at (active/order branch) — NOT the wallet's
       *  registration branch, so branch reporting reflects where the money moved. */
      branchId: string | null;
      amount: number;
      nextBalance: number;
      type: PatientWalletTransactionType;
      paymentMode?: PaymentMode | null;
      reason?: string | null;
      actorId: string | null;
      actorName?: string | null;
      orderId?: string | null;
      paymentDetailsId?: string | null;
      reference?: string | null;
      comment?: string | null;
    },
  ): Promise<void> {
    await tx.patientWalletTransaction.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        walletId: input.wallet.id,
        amount: input.amount,
        balance: input.nextBalance,
        type: input.type,
        paymentMode: input.paymentMode ?? null,
        reason: input.reason ?? null,
        orderId: input.orderId ?? null,
        paymentDetailsId: input.paymentDetailsId ?? null,
        reference: input.reference ?? null,
        comment: input.comment ?? null,
        createdBy: input.actorId,
        createdByName: input.actorName ?? null,
      },
    });
    await tx.patientWallet.update({
      where: { id: input.wallet.id },
      data: { balance: input.nextBalance, updatedBy: input.actorId },
    });
  }
}
