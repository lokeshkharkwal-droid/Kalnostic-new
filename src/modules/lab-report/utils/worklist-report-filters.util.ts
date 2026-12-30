import { Prisma, TransferKind, TransferStatus } from '@prisma/client';
import {
  dateOnlyRange,
  timestampRangeInZone,
} from '../../../common/utils/date-range.util';

/**
 * Technician -> Reporting worklist: the filters whose rule is about the SAMPLES a report was made from
 * (collection date, Outsource Center, Internal / External Ref. Center). Each returns a plain `LabReport`
 * `where` fragment, so the list, the counts, the TAT summary and the five special worklists (re-run, critical
 * alert, out-of-range, delta check, scheduled test) all apply the same rule and always agree.
 */

/** A live sample linked to the report's order line (a sample or link that was removed does not count). */
function liveSample(
  sample: Prisma.OrderSampleWhereInput,
): Prisma.OrderSampleTestWhereInput {
  return { deletedAt: null, sample: { deletedAt: null, ...sample } };
}

/**
 * Transfers that no longer hold the sample: the receiving centre rejected it, or asked for a repeat (a fresh
 * sample is then collected and sent on its own transfer). They stay in the data as history but must not make the
 * report show under that centre.
 */
const ENDED_TRANSFER_STATUSES: TransferStatus[] = [
  TransferStatus.REJECTED,
  TransferStatus.REPEAT,
];

/**
 * A report whose order line has a live sample with a CURRENT transfer of this kind meeting the conditions (live =
 * not removed, and not rejected / repeat-requested - the sample is where the transfer says it is).
 */
function viaTransfer(
  kind: TransferKind,
  conditions: Prisma.SampleTransferWhereInput,
): Prisma.LabReportWhereInput {
  return {
    orderItem: {
      orderSampleTests: {
        some: liveSample({
          transfers: {
            some: {
              deletedAt: null,
              kind,
              transferStatus: { notIn: ENDED_TRANSFER_STATUSES },
              ...conditions,
            },
          },
        }),
      },
    },
  };
}

/**
 * The worklist's date range, as a rule on the report: the day the report's sample was COLLECTED. A report that
 * has not been collected yet (no live linked sample carries a collection time - bill-only lines, drafts,
 * reports made before collection was tracked) falls back to its ORDER date, so it never disappears from a
 * date-filtered list. A report made from several samples matches when ANY of them was collected in the range.
 * A plain day means that day on the LAB's clock (`timeZone`, the tenant's zone), so an early-morning collection
 * stays on its own day; without a zone the day is the UTC day. `undefined` when no bound is given.
 *
 * @param dateFrom first day (YYYY-MM-DD), inclusive
 * @param dateTo last day (YYYY-MM-DD), inclusive
 * @param timeZone the lab's IANA time zone (e.g. `Asia/Kolkata`)
 */
export function reportDateWhere(
  dateFrom?: string,
  dateTo?: string,
  timeZone?: string | null,
): Prisma.LabReportWhereInput | undefined {
  const collected = timestampRangeInZone(dateFrom, dateTo, timeZone);
  const orderDay = dateOnlyRange(dateFrom, dateTo);
  if (!collected || !orderDay) return undefined;
  return {
    OR: [
      {
        orderItem: {
          orderSampleTests: { some: liveSample({ collectedAt: collected }) },
        },
      },
      {
        AND: [
          {
            orderItem: {
              orderSampleTests: {
                none: liveSample({ collectedAt: { not: null } }),
              },
            },
          },
          { orderItem: { order: { orderDate: orderDay } } },
        ],
      },
    ],
  };
}

/**
 * "Outsource Center": the center was chosen on the order line, OR a current Accession OUTSOURCE transfer of one
 * of the report's samples went to it (a sample outsourced later, from Accession, carries only the transfer).
 *
 * @param outsourceCenterId the Outsource Center (tenant master data)
 */
export function outsourceCenterWhere(
  outsourceCenterId: string,
): Prisma.LabReportWhereInput {
  return {
    OR: [
      { orderItem: { outsourceCenterId } },
      viaTransfer(TransferKind.OUTSOURCE, { outsourceCenterId }),
    ],
  };
}

/**
 * Work done by an outside lab: the line was booked as outsourced (the report's
 * own flag), OR a sample of it was outsourced from Accession afterwards.
 */
export function outsourcedWhere(): Prisma.LabReportWhereInput {
  return {
    OR: [{ isOutsourced: true }, viaTransfer(TransferKind.OUTSOURCE, {})],
  };
}

/** Urgent: the report's own flag, or the order was billed as urgent. */
export function urgentWhere(): Prisma.LabReportWhereInput {
  return {
    OR: [{ isUrgent: true }, { orderItem: { order: { isUrgentBill: true } } }],
  };
}

/**
 * "Internal Ref. Center": the collection centre the report came from - the order was registered at that branch,
 * OR one of the report's samples was sent from it on a current INTERNAL transfer to the lab branch.
 *
 * @param branchId the collection-centre branch
 */
export function internalCenterWhere(
  branchId: string,
): Prisma.LabReportWhereInput {
  return {
    OR: [
      { orderItem: { order: { branchId } } },
      viaTransfer(TransferKind.INTERNAL, { originBranchId: branchId }),
    ],
  };
}

/**
 * How a partner name is compared: edge spaces and letter case do not matter, and the same accented letter typed
 * as one character or as letter + accent is one name.
 *
 * @param name a partner name as typed
 */
export function normalizePartnerName(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/**
 * "External Ref. Center": the partner lab a sample of the report was forwarded to on a current EXTERNAL
 * transfer. `partnerNames` are the names AS STORED on the transfers that the chosen name stands for (see
 * `normalizePartnerName`), so the compare is an exact one - `%`, `_` and `\` in a name are ordinary characters,
 * never search patterns. An empty list matches nothing.
 *
 * @param partnerNames the stored partner names to match
 */
export function externalCenterWhere(
  partnerNames: string[],
): Prisma.LabReportWhereInput {
  return viaTransfer(TransferKind.EXTERNAL, {
    externalPartnerName: { in: partnerNames },
  });
}
