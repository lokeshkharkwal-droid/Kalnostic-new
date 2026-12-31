import { Injectable } from '@nestjs/common';
import { PatientWalletTransactionType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { WalletReportQueryDto } from './dto/wallet-report-query.dto';

/** One row of the Patient Wallet Statement (every entry, with running balance). */
export interface WalletStatementRow {
  id: string;
  createdAt: Date;
  patientName: string;
  type: PatientWalletTransactionType;
  paymentMode: string | null;
  amount: number;
  balance: number;
  branchName: string | null;
  orderCode: string | null;
  doneBy: string | null;
  referenceOrReason: string | null;
}

/** One row of the Branch Wallet Report (money flows by branch). */
export interface BranchWalletRow {
  branchId: string | null;
  branchName: string | null;
  rechargesReceived: number;
  withdrawalsPaid: number;
  walletPaymentsAccepted: number;
  refunds: number;
}

/** One row of the Cross-Branch Usage report (recharged at X, spent at Y). */
export interface CrossBranchRow {
  rechargeBranchId: string | null;
  rechargeBranchName: string | null;
  usedBranchId: string | null;
  usedBranchName: string | null;
  amount: number;
}

/** One row of the Outstanding Balances report (unused money per patient). */
export interface OutstandingRow {
  walletId: string;
  patientName: string;
  patientMobile: string | null;
  branchName: string | null;
  balance: number;
}

const toNum = (v: Prisma.Decimal) => v.toNumber();
const isMoneyIn = (t: PatientWalletTransactionType) =>
  t === PatientWalletTransactionType.CREDIT ||
  t === PatientWalletTransactionType.REFUND;

/**
 * Patient-wallet reporting: statement, branch summary, cross-branch usage
 * (oldest-recharge-spent-first), and outstanding balances. All reads are
 * tenant-scoped; the four reports the Patient Wallet spec requires.
 */
@Injectable()
export class PatientWalletReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Build a transaction `where` from the shared report filters. */
  private txnWhere(
    tenantId: string,
    q: WalletReportQueryDto,
  ): Prisma.PatientWalletTransactionWhereInput {
    const where: Prisma.PatientWalletTransactionWhereInput = { tenantId };
    if (q.branchId) where.branchId = q.branchId;
    if (q.patientId) where.wallet = { patientId: q.patientId };
    if (q.from || q.to) {
      where.createdAt = {
        ...(q.from ? { gte: new Date(`${q.from}T00:00:00.000Z`) } : {}),
        ...(q.to ? { lte: new Date(`${q.to}T23:59:59.999Z`) } : {}),
      };
    }
    return where;
  }

  /** Resolve branch names + patient names + staff names for a set of rows. */
  private async resolveNames(
    tenantId: string,
    branchIds: (string | null)[],
    patientIds: (string | null)[],
    personIds: (string | null)[],
    orderIds: (string | null)[],
  ) {
    const uniq = (xs: (string | null)[]) => [
      ...new Set(xs.filter((v): v is string => !!v)),
    ];
    const [branches, patients, persons, orders] = await Promise.all([
      this.prisma.branch.findMany({
        where: { id: { in: uniq(branchIds) }, tenantId },
        select: { id: true, name: true },
      }),
      this.prisma.patient.findMany({
        where: { id: { in: uniq(patientIds) }, tenantId },
        select: { id: true, firstName: true, lastName: true, mobile: true },
      }),
      this.prisma.person.findMany({
        where: { id: { in: uniq(personIds) } },
        select: { id: true, firstName: true, lastName: true },
      }),
      this.prisma.order.findMany({
        where: { id: { in: uniq(orderIds) }, tenantId },
        select: { id: true, orderCode: true },
      }),
    ]);
    const name = (f: string, l: string | null) =>
      [f, l].filter(Boolean).join(' ').trim();
    return {
      branch: new Map(branches.map((b) => [b.id, b.name])),
      patient: new Map(
        patients.map((p) => [p.id, name(p.firstName, p.lastName)]),
      ),
      patientMobile: new Map(patients.map((p) => [p.id, p.mobile])),
      person: new Map(
        persons.map((p) => [p.id, name(p.firstName, p.lastName)]),
      ),
      order: new Map(orders.map((o) => [o.id, o.orderCode])),
    };
  }

  /**
   * Patient Wallet Statement — every recharge, payment, withdrawal and refund,
   * newest first, with its branch + running balance. Filterable by patient,
   * branch and date. Returns the rows plus money-in / money-out totals.
   */
  async statement(tenantId: string, q: WalletReportQueryDto) {
    const rows = await this.prisma.patientWalletTransaction.findMany({
      where: this.txnWhere(tenantId, q),
      orderBy: { createdAt: 'desc' },
      include: { wallet: { select: { patientId: true } } },
    });
    const names = await this.resolveNames(
      tenantId,
      rows.map((r) => r.branchId),
      rows.map((r) => r.wallet.patientId),
      rows.map((r) => r.createdBy),
      rows.map((r) => r.orderId),
    );
    const data: WalletStatementRow[] = rows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      patientName: names.patient.get(r.wallet.patientId) ?? '—',
      type: r.type,
      paymentMode: r.paymentMode,
      amount: toNum(r.amount),
      balance: toNum(r.balance),
      branchName: r.branchId ? (names.branch.get(r.branchId) ?? null) : null,
      orderCode: r.orderId ? (names.order.get(r.orderId) ?? null) : null,
      doneBy:
        r.createdByName ??
        (r.createdBy ? (names.person.get(r.createdBy) ?? null) : null),
      referenceOrReason: r.reason ?? r.reference ?? r.comment ?? null,
    }));
    const totals = data.reduce(
      (t, r) => {
        if (isMoneyIn(r.type)) t.moneyIn += r.amount;
        else t.moneyOut += r.amount;
        return t;
      },
      { moneyIn: 0, moneyOut: 0 },
    );
    return { data, totals };
  }

  /**
   * Branch Wallet Report — per branch: recharges received, withdrawals paid out,
   * wallet payments accepted, and refunds. Grouped by the branch each entry was
   * recorded at.
   */
  async branchSummary(tenantId: string, q: WalletReportQueryDto) {
    const rows = await this.prisma.patientWalletTransaction.findMany({
      where: this.txnWhere(tenantId, q),
      select: { branchId: true, type: true, amount: true },
    });
    const byBranch = new Map<string, BranchWalletRow>();
    for (const r of rows) {
      const key = r.branchId ?? 'none';
      const bucket = byBranch.get(key) ?? {
        branchId: r.branchId,
        branchName: null,
        rechargesReceived: 0,
        withdrawalsPaid: 0,
        walletPaymentsAccepted: 0,
        refunds: 0,
      };
      const amt = toNum(r.amount);
      if (r.type === PatientWalletTransactionType.CREDIT)
        bucket.rechargesReceived += amt;
      else if (r.type === PatientWalletTransactionType.WITHDRAWAL)
        bucket.withdrawalsPaid += amt;
      else if (r.type === PatientWalletTransactionType.PAYMENT)
        bucket.walletPaymentsAccepted += amt;
      else if (r.type === PatientWalletTransactionType.REFUND)
        bucket.refunds += amt;
      byBranch.set(key, bucket);
    }
    const names = await this.resolveNames(
      tenantId,
      [...byBranch.values()].map((b) => b.branchId),
      [],
      [],
      [],
    );
    const data = [...byBranch.values()].map((b) => ({
      ...b,
      branchName: b.branchId ? (names.branch.get(b.branchId) ?? null) : null,
    }));
    const totals = data.reduce(
      (t, b) => {
        t.rechargesReceived += b.rechargesReceived;
        t.withdrawalsPaid += b.withdrawalsPaid;
        t.walletPaymentsAccepted += b.walletPaymentsAccepted;
        t.refunds += b.refunds;
        return t;
      },
      {
        rechargesReceived: 0,
        withdrawalsPaid: 0,
        walletPaymentsAccepted: 0,
        refunds: 0,
      },
    );
    return { data, totals };
  }

  /**
   * Cross-Branch Usage — money recharged at one branch and SPENT (as a wallet
   * payment) at another, with older recharges treated as spent first (FIFO). For
   * each wallet the full history is replayed to attribute every payment to the
   * recharge(s) it consumed; a payment chunk whose source recharge branch differs
   * from the payment branch is cross-branch usage. Aggregated by
   * (recharge branch → used branch); the date filter bounds the PAYMENT date.
   */
  async crossBranchUsage(tenantId: string, q: WalletReportQueryDto) {
    // The whole per-wallet history is needed for FIFO; date/branch filters are
    // applied to the resulting payment usage, not the source replay.
    const walletWhere: Prisma.PatientWalletWhereInput = {
      tenantId,
      deletedAt: null,
    };
    if (q.patientId) walletWhere.patientId = q.patientId;
    const wallets = await this.prisma.patientWallet.findMany({
      where: walletWhere,
      select: {
        id: true,
        transactions: {
          orderBy: { createdAt: 'asc' },
          select: { type: true, amount: true, branchId: true, createdAt: true },
        },
      },
    });
    const from = q.from ? new Date(`${q.from}T00:00:00.000Z`) : null;
    const to = q.to ? new Date(`${q.to}T23:59:59.999Z`) : null;
    type Pair = {
      rechargeBranchId: string | null;
      usedBranchId: string | null;
      amount: number;
    };
    const pairs = new Map<string, Pair>();
    for (const w of wallets) {
      // FIFO queue of money-in chunks (branch of the recharge/refund + remaining).
      const queue: { branchId: string | null; remaining: number }[] = [];
      for (const t of w.transactions) {
        const amt = toNum(t.amount);
        if (isMoneyIn(t.type)) {
          queue.push({ branchId: t.branchId, remaining: amt });
          continue;
        }
        // Money out (PAYMENT or WITHDRAWAL): consume oldest-first.
        let need = amt;
        const isPayment = t.type === PatientWalletTransactionType.PAYMENT;
        const inRange =
          isPayment &&
          (!from || t.createdAt >= from) &&
          (!to || t.createdAt <= to) &&
          (!q.branchId || t.branchId === q.branchId);
        while (need > 0 && queue.length > 0) {
          const head = queue[0];
          if (!head) break;
          const used = Math.min(need, head.remaining);
          head.remaining -= used;
          need -= used;
          // Only a PAYMENT counts as "usage"; a cross-branch chunk is money spent
          // at a branch other than where it was recharged.
          if (inRange && head.branchId !== t.branchId) {
            const key = `${head.branchId ?? 'none'}>${t.branchId ?? 'none'}`;
            const p = pairs.get(key) ?? {
              rechargeBranchId: head.branchId,
              usedBranchId: t.branchId,
              amount: 0,
            };
            p.amount += used;
            pairs.set(key, p);
          }
          if (head.remaining <= 0) queue.shift();
        }
      }
    }
    const list = [...pairs.values()];
    const names = await this.resolveNames(
      tenantId,
      list.flatMap((p) => [p.rechargeBranchId, p.usedBranchId]),
      [],
      [],
      [],
    );
    const data: CrossBranchRow[] = list.map((p) => ({
      rechargeBranchId: p.rechargeBranchId,
      rechargeBranchName: p.rechargeBranchId
        ? (names.branch.get(p.rechargeBranchId) ?? null)
        : null,
      usedBranchId: p.usedBranchId,
      usedBranchName: p.usedBranchId
        ? (names.branch.get(p.usedBranchId) ?? null)
        : null,
      amount: Math.round(p.amount * 100) / 100,
    }));
    return { data, totals: { amount: data.reduce((s, r) => s + r.amount, 0) } };
  }

  /**
   * Outstanding Balances — total unused patient money the business holds. Every
   * active wallet with a positive balance, plus the grand total.
   */
  async outstanding(tenantId: string, q: WalletReportQueryDto) {
    const where: Prisma.PatientWalletWhereInput = {
      tenantId,
      deletedAt: null,
      balance: { gt: 0 },
    };
    if (q.branchId) where.branchId = q.branchId;
    if (q.patientId) where.patientId = q.patientId;
    const wallets = await this.prisma.patientWallet.findMany({
      where,
      orderBy: { balance: 'desc' },
      select: {
        id: true,
        balance: true,
        branchId: true,
        patient: { select: { firstName: true, lastName: true, mobile: true } },
      },
    });
    const names = await this.resolveNames(
      tenantId,
      wallets.map((w) => w.branchId),
      [],
      [],
      [],
    );
    const data: OutstandingRow[] = wallets.map((w) => ({
      walletId: w.id,
      patientName: [w.patient.firstName, w.patient.lastName]
        .filter(Boolean)
        .join(' ')
        .trim(),
      patientMobile: w.patient.mobile,
      branchName: w.branchId ? (names.branch.get(w.branchId) ?? null) : null,
      balance: toNum(w.balance),
    }));
    return {
      data,
      totals: {
        outstanding: data.reduce((s, r) => s + r.balance, 0),
        wallets: data.length,
      },
    };
  }
}
