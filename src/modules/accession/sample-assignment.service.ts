import { Injectable, Logger } from '@nestjs/common';
import { LabReportStatus, OrderStatus, SampleStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ValidationException } from '../../common/exceptions/kaltros.exception';
import { LabReportService } from '../lab-report/lab-report.service';
import { OrderSampleService } from './accession-sample.service';
import { BarcodeService } from './barcode.service';
import {
  AssignNewSampleRefusedException,
  OrderSampleNotFoundException,
  SampleBarcodeLockedException,
} from './exceptions/accession.exceptions';
import { isSampleItemRemoved } from './utils/item-removed.util';
import {
  NEW_SAMPLE_ACTION,
  clearBarcodeForRepeatInTx,
} from './utils/repeat-barcode.util';
import {
  NOT_DRAWN_STATUSES,
  findReportTubes,
  findSampleMismatches,
  identityOf,
  isAway,
} from './utils/sample-match.util';

/** A tube that needs a new sample ("No Sample Assigned"), for the dialog. */
export interface SampleAssignmentNeeded {
  sampleId: string;
  accessionNo: string;
  testName: string | null;
  oldName: string;
  newName: string | null;
  newType: string | null;
  barcode: string | null;
  /** False when the tube is at, or came from, another branch or lab: re-run with a fresh sample instead. */
  canAssign: boolean;
}

export interface AssignedNewSample {
  sampleId: string;
  accessionNo: string;
  testName: string | null;
  oldName: string;
  newName: string | null;
  oldBarcode: string | null;
  newBarcode: string;
  /** True when the test already has a result: it must be re-run before anything else can be done with its report. */
  rerunRequired: boolean;
}

/** A result that stays on the report until the Re-run wipes it (Re-run is allowed from these). */
const RERUN_FIRST: readonly LabReportStatus[] = [
  LabReportStatus.RESULT_DONE,
  LabReportStatus.RESULT_REJECTED,
  LabReportStatus.ERROR_REPORTED,
];

/**
 * "No Sample Assigned" and "Assign New Sample".
 *
 * When the Sample Name of a test is changed after its tube was collected, the tube and its barcode belong to the old name.
 * Repeat and Re-run refuse such a tube. Assigning a new sample replaces it in ONE step: the same sample row (so its order, test
 * and report links stay) takes the new Sample Name, the old barcode comes off for good, a new barcode is made, and the new tube
 * counts as collected and accepted now. After that the test can be repeated at once.
 */
@Injectable()
export class SampleAssignmentService {
  private readonly logger = new Logger(SampleAssignmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly samples: OrderSampleService,
    private readonly labReports: LabReportService,
    private readonly barcodes: BarcodeService,
  ) {}

  /**
   * The tubes of a report (or one sample), at the caller's branch, that need a new sample first. Empty = nothing to do.
   * Tubes outside the caller's departments are left out.
   */
  async needed(
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    query: { reportId?: string; sampleId?: string },
  ): Promise<SampleAssignmentNeeded[]> {
    if (!query.reportId === !query.sampleId) {
      throw new ValidationException('Give either a report or a sample.');
    }
    const rows = await this.prisma.withTenant(tenantId, async (tx) => {
      const tubes = await tx.orderSample.findMany({
        where: {
          id: {
            in: query.sampleId
              ? [query.sampleId]
              : (await findReportTubes(tx, tenantId, query.reportId!)).map(
                  (t) => t.id,
                ),
          },
          tenantId,
          deletedAt: null,
          ...(branchId ? { branchId } : {}),
          status: { notIn: [...NOT_DRAWN_STATUSES] },
        },
        select: { id: true, status: true, sourceTransferId: true },
      });
      const mismatches = await findSampleMismatches(
        tx,
        tenantId,
        tubes.map((t) => t.id),
      );
      return tubes.flatMap((t) => {
        const m = mismatches.get(t.id);
        return m ? [{ ...m, canAssign: !isAway(t) }] : [];
      });
    });
    const outside = new Set(
      await this.samples.findSamplesOutsideDepartmentScope(
        tenantId,
        personId,
        rows.map((r) => r.sampleId),
      ),
    );
    return rows
      .filter((r) => !outside.has(r.sampleId))
      .map((r) => ({
        sampleId: r.sampleId,
        accessionNo: r.accessionNo,
        testName: r.testName,
        oldName: r.oldName,
        newName: r.required.sampleName,
        newType: r.required.sampleType,
        barcode: r.barcode,
        canAssign: r.canAssign,
      }));
  }

  /**
   * Assign a new sample to a tube that no longer matches its test (see the class comment).
   *
   * The report: a result already done, rejected or reported as an error keeps its values in view, but nothing except a Re-run
   * can be done with it (they were measured on the old tube). An earlier one starts over, as a Repeat does. An Approved,
   * Published or Provisional report refuses the assignment.
   * @throws OrderSampleNotFoundException not at the caller's branch
   * @throws SampleBarcodeLockedException the tube is at, or came from, another branch or lab
   * @throws AssignNewSampleRefusedException nothing to replace, or not possible now (the message says why)
   */
  async assignNewSample(
    tenantId: string,
    branchId: string | null,
    personId: string,
    sampleId: string,
    notes?: string,
  ): Promise<AssignedNewSample> {
    await this.samples.assertSamplesInDepartmentScope(tenantId, personId, [
      sampleId,
    ]);
    return this.prisma.withTenant(
      tenantId,
      async (tx) => {
        const refuse = (message: string) =>
          new AssignNewSampleRefusedException(sampleId, message);
        const sample = await tx.orderSample.findFirst({
          where: {
            id: sampleId,
            tenantId,
            deletedAt: null,
            ...(branchId ? { branchId } : {}),
          },
          include: {
            order: { select: { status: true } },
            tests: {
              where: { deletedAt: null },
              select: { orderItemId: true, labTestId: true },
            },
          },
        });
        if (!sample) throw new OrderSampleNotFoundException(sampleId);
        if (sample.order.status === OrderStatus.CANCELLED)
          throw refuse('The order is cancelled.');
        if (await isSampleItemRemoved(tx, tenantId, sampleId))
          throw refuse('The test was removed from the order.');
        if (isAway(sample))
          throw new SampleBarcodeLockedException(sample.status);
        if (NOT_DRAWN_STATUSES.includes(sample.status)) {
          throw refuse(
            sample.status === SampleStatus.CANCELLED
              ? 'The sample is cancelled.'
              : 'This sample is still waiting to be collected. Collect it: it will take the new Sample Name.',
          );
        }
        if (!sample.branchId)
          throw refuse(
            'The sample belongs to no branch, so no barcode can be made for it.',
          );

        // The order row, then the reports, then the sample: the same order every sample and report action locks in.
        const reportIds = await this.labReports.findReportIdsForSampleTests(
          tx,
          tenantId,
          sample.branchId,
          sample.tests,
        );
        await this.labReports.lockReports(tx, tenantId, reportIds);
        const claimed = await tx.orderSample.updateMany({
          where: {
            id: sampleId,
            tenantId,
            deletedAt: null,
            status: sample.status,
            barcode: sample.barcode,
          },
          data: { updatedBy: personId },
        });
        // Someone else moved it, or already assigned the new sample (a double click).
        if (claimed.count !== 1)
          throw refuse('This sample was just changed. Refresh and look again.');

        const mismatch = (
          await findSampleMismatches(tx, tenantId, [sampleId])
        ).get(sampleId);
        if (!mismatch) {
          throw refuse(
            `The collected sample already matches the Sample Name of this test (${sample.sampleName ?? 'not set'}). No new sample is needed.`,
          );
        }
        const reports = await tx.labReport.findMany({
          where: { id: { in: reportIds }, tenantId, deletedAt: null },
          select: { id: true, status: true, isLocked: true },
        });
        this.assertReportsAllow(reports, refuse);

        const now = new Date();
        const at = (ms: number) => new Date(now.getTime() + ms);
        // The old barcode comes off for good (a later Retrieve cannot bring it back); the new batch tag keeps this tube from
        // sharing a barcode with the group it was in.
        await clearBarcodeForRepeatInTx(tx, {
          tenantId,
          personId,
          sampleIds: [sampleId],
          via: 'new-sample',
        });
        const newBarcode = await this.barcodes.allocateNumberInTx(
          tx,
          tenantId,
          sample.branchId,
        );
        await tx.orderSample.update({
          where: { id: sampleId },
          data: {
            ...identityOf(mismatch.required),
            barcode: newBarcode,
            orderIdBarcode: await this.barcodeImage(newBarcode, tenantId),
            status: SampleStatus.ACCEPTED,
            previousStatus: SampleStatus.COLLECTED,
            collectedAt: now,
            collectedBy: personId,
            receivedAt: now,
            acceptedAt: now,
            tubeType:
              mismatch.required.containerType ?? mismatch.required.sampleType,
            // What was recorded about the OLD tube does not describe the new one.
            sampleCondition: null,
            storeLocation: null,
            isRecoverable: null,
            returnedVerifiedAt: null,
            returnedVerifiedBy: null,
            sampleReassignedAt: now,
            updatedBy: personId,
          },
        });
        const line = {
          tenantId,
          branchId: sample.branchId,
          sampleId,
          changedBy: personId,
        };
        await tx.orderSampleStatusHistory.create({
          data: {
            ...line,
            action: NEW_SAMPLE_ACTION,
            fromStatus: sample.status,
            toStatus: SampleStatus.COLLECTED,
            reason: `The Sample Name of the test changed from "${mismatch.oldName}" to "${mismatch.required.sampleName}"`,
            notes: [
              `New sample "${mismatch.required.sampleName}" with barcode ${newBarcode}${sample.barcode ? `, replacing ${sample.barcode}` : ''}.`,
              notes?.trim(),
            ]
              .filter(Boolean)
              .join(' '),
            createdAt: at(1),
          },
        });
        await tx.orderSampleStatusHistory.create({
          data: {
            ...line,
            action: 'accept',
            fromStatus: SampleStatus.COLLECTED,
            toStatus: SampleStatus.ACCEPTED,
            reason: 'Accepted with the assignment of the new sample',
            createdAt: at(2),
          },
        });

        const withResult = reports
          .filter((r) => RERUN_FIRST.includes(r.status))
          .map((r) => r.id);
        await this.labReports.resetReportsForReturn(
          tx,
          tenantId,
          reportIds.filter((id) => !withResult.includes(id)),
          personId,
        );
        await this.labReports.requireRerunInTx(
          tx,
          tenantId,
          withResult,
          personId,
          `New sample assigned: "${mismatch.oldName}"${sample.barcode ? ` (${sample.barcode})` : ''} to "${mismatch.required.sampleName}" (${newBarcode}). Re-run the test to enter its result.`,
        );
        // A tube replaced before it was ever accepted has no report yet.
        await this.samples.ensureLabReportsForAcceptedSample(
          tx,
          tenantId,
          sampleId,
          personId,
        );
        return {
          sampleId,
          accessionNo: sample.accessionNo,
          testName: mismatch.testName,
          oldName: mismatch.oldName,
          newName: mismatch.required.sampleName,
          oldBarcode: sample.barcode,
          newBarcode,
          rerunRequired: withResult.length > 0,
        };
      },
      { maxWait: 5000, timeout: 20000 }, // the barcode image is uploaded in here
    );
  }

  private assertReportsAllow(
    reports: { status: LabReportStatus; isLocked: boolean }[],
    refuse: (message: string) => Error,
  ): void {
    if (reports.some((r) => r.isLocked))
      throw refuse('The report is locked. Unlock it first.');
    if (
      reports.some(
        (r) =>
          r.status === LabReportStatus.APPROVED ||
          r.status === LabReportStatus.PUBLISHED,
      )
    ) {
      throw refuse(
        'The report of this test is already Approved or Published. Report an error on it first, then assign a new sample.',
      );
    }
    if (reports.some((r) => r.status === LabReportStatus.PROVISIONAL)) {
      throw refuse(
        'The report of this test is released as Provisional. Reject it first, then assign a new sample.',
      );
    }
  }

  /** The picture of a barcode is a bonus (it is made again when the label is printed): storage being down must not stop the work. */
  private async barcodeImage(
    barcode: string,
    tenantId: string,
  ): Promise<string | null> {
    try {
      return await this.barcodes.generateAndUpload(barcode, tenantId);
    } catch (e) {
      this.logger.warn(
        `Barcode image for ${barcode} could not be made while assigning a new sample (made at print time): ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }
}
