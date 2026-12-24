import { LabReportStatus, SampleStatus } from '@prisma/client';
import {
  CANCEL_BLOCKING_REPORT_STATUSES,
  CANCEL_BLOCKING_REPORT_WHERE,
} from './cancel-rules.util';
import { BLOCKING_REPORT_STATUSES, isTestDeletable } from './order-item-diff';
import { deleteEligibility } from './price-sync.util';
import {
  VALIDATED_REPORT_STATUSES,
  VALIDATED_REPORT_WHERE,
  isReportValidated,
} from '../../lab-report/utils/validated-report.util';
import { OUTSOURCE_SENT_BACK_UNLOCKED_STATUSES } from '../../lab-report/utils/sent-out-report.util';

/**
 * Cross-checks between the several hand-kept "which report statuses count as ..." lists.
 * They must not drift apart: a status that blocks a cancel but not a remove (or the other
 * way round) lets one door stay open while the other is shut.
 */
describe('report-status list invariants', () => {
  const ALL = Object.values(LabReportStatus);
  const sorted = (a: readonly LabReportStatus[]) => [...a].sort();

  it('cancel-blocking and remove-blocking statuses are exactly the same set', () => {
    expect(sorted(CANCEL_BLOCKING_REPORT_STATUSES)).toEqual(
      sorted(BLOCKING_REPORT_STATUSES),
    );
  });

  it('every cancel-blocking status makes isTestDeletable false, every other status leaves it true', () => {
    for (const s of ALL) {
      expect(isTestDeletable([s])).toBe(
        !CANCEL_BLOCKING_REPORT_STATUSES.includes(s),
      );
    }
  });

  it('Update Order removal is at least as strict as Cancel: every cancel-blocking status also blocks removal', () => {
    // Removal uses the stricter Sync-price rule (an accepted sample or any live report also
    // blocks it); Cancel keeps its own, looser rule on purpose. The one thing that must hold:
    // a state that stops a cancel never lets a single test be dropped.
    for (const s of CANCEL_BLOCKING_REPORT_STATUSES) {
      expect(
        deleteEligibility({ reportStatuses: [s], sampleStatuses: [] })
          .canDelete,
      ).toBe(false);
    }
  });

  it('removal is blocked by ANY live report, and by an accepted sample with no report at all', () => {
    for (const s of ALL) {
      expect(
        deleteEligibility({ reportStatuses: [s], sampleStatuses: [] })
          .canDelete,
      ).toBe(false);
    }
    expect(
      deleteEligibility({
        reportStatuses: [],
        sampleStatuses: [SampleStatus.ACCEPTED],
      }).canDelete,
    ).toBe(false);
    expect(
      deleteEligibility({ reportStatuses: [], sampleStatuses: [] }).canDelete,
    ).toBe(true);
  });

  it('a test is not deletable when ANY of its reports (panel members) is blocking', () => {
    expect(
      isTestDeletable([LabReportStatus.PENDING, LabReportStatus.PROVISIONAL]),
    ).toBe(false);
    expect(
      isTestDeletable([LabReportStatus.APPROVED, LabReportStatus.PENDING]),
    ).toBe(false);
    expect(
      isTestDeletable([
        LabReportStatus.SAVED,
        LabReportStatus.VALIDATION_PENDING,
      ]),
    ).toBe(true);
    expect(isTestDeletable([])).toBe(true);
  });

  it('Provisional is validated; Error Reported is NOT validated (but still blocks cancel/remove)', () => {
    expect(isReportValidated(LabReportStatus.PROVISIONAL)).toBe(true);
    expect(isReportValidated(LabReportStatus.ERROR_REPORTED)).toBe(false);
    expect(CANCEL_BLOCKING_REPORT_STATUSES).toContain(
      LabReportStatus.ERROR_REPORTED,
    );
  });

  it('the validated list is a subset of the cancel list; the cancel list adds only Error Reported', () => {
    for (const s of VALIDATED_REPORT_STATUSES)
      expect(CANCEL_BLOCKING_REPORT_STATUSES).toContain(s);
    expect(
      CANCEL_BLOCKING_REPORT_STATUSES.filter(
        (s) => !VALIDATED_REPORT_STATUSES.includes(s),
      ),
    ).toEqual([LabReportStatus.ERROR_REPORTED]);
  });

  it('work-in-progress statuses never block', () => {
    for (const s of [
      LabReportStatus.PENDING,
      LabReportStatus.PARTIAL_PENDING,
      LabReportStatus.SAVED,
      LabReportStatus.VALIDATION_PENDING,
      LabReportStatus.RESULT_REJECTED,
    ]) {
      expect(CANCEL_BLOCKING_REPORT_STATUSES).not.toContain(s);
    }
  });

  it('the live-copy clause (lastReleasedVersionId not null) is in both Prisma filters', () => {
    for (const w of [CANCEL_BLOCKING_REPORT_WHERE, VALIDATED_REPORT_WHERE]) {
      expect(JSON.stringify(w)).toContain('lastReleasedVersionId');
    }
  });

  it('the sent-back-unlocked list equals validated + Error Reported (Re-Run must stay reachable)', () => {
    expect(sorted(OUTSOURCE_SENT_BACK_UNLOCKED_STATUSES)).toEqual(
      sorted(CANCEL_BLOCKING_REPORT_STATUSES),
    );
  });

  it('no list contains a duplicate or an unknown status', () => {
    for (const list of [
      CANCEL_BLOCKING_REPORT_STATUSES,
      BLOCKING_REPORT_STATUSES,
      VALIDATED_REPORT_STATUSES,
    ]) {
      expect(new Set(list).size).toBe(list.length);
      for (const s of list) expect(ALL).toContain(s);
    }
  });
});
