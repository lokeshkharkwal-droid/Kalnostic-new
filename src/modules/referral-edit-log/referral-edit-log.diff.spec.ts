import { Prisma } from '@prisma/client';
import {
  diffTrackedFields,
  LAB_PANEL_LIST_FIELD,
  LAB_TEST_LIST_FIELD,
  listAssignmentChangedFields,
  normalizeForDiff,
  projectChildRows,
  TrackedField,
  valuesDiffer,
} from './referral-edit-log.diff';
import { REFERRAL_EDIT_TRACKED_FIELDS } from './constants/tracked-fields.constant';

const field = (key: string, ...columns: string[]): TrackedField => ({
  key,
  columns: columns.length ? columns : [key],
});

describe('referral-edit-log diff', () => {
  describe('normalizeForDiff / valuesDiffer', () => {
    it('treats undefined, null and blank strings as the same empty value', () => {
      expect(valuesDiffer(undefined, null)).toBe(false);
      expect(valuesDiffer(null, '')).toBe(false);
      expect(valuesDiffer('   ', null)).toBe(false);
      expect(valuesDiffer(null, 'x')).toBe(true);
    });

    it('compares Prisma Decimals by numeric value', () => {
      expect(
        valuesDiffer(new Prisma.Decimal('10.00'), new Prisma.Decimal(10)),
      ).toBe(false);
      expect(
        valuesDiffer(new Prisma.Decimal('10.5'), new Prisma.Decimal('10.50')),
      ).toBe(false);
      expect(
        valuesDiffer(new Prisma.Decimal('10.5'), new Prisma.Decimal('10.51')),
      ).toBe(true);
    });

    it('compares Dates by instant', () => {
      expect(
        valuesDiffer(
          new Date('2026-01-02T00:00:00Z'),
          new Date('2026-01-02T00:00:00.000Z'),
        ),
      ).toBe(false);
      expect(
        valuesDiffer(
          new Date('2026-01-02T00:00:00Z'),
          new Date('2026-01-03T00:00:00Z'),
        ),
      ).toBe(true);
    });

    it('ignores JSON object key order but not array order or values', () => {
      const a = [
        { monthlyBusinessFrom: 0, monthlyBusinessTo: 10, bonusPct: 5 },
      ];
      const b = [
        { bonusPct: 5, monthlyBusinessTo: 10, monthlyBusinessFrom: 0 },
      ];
      expect(valuesDiffer(a, b)).toBe(false);
      expect(valuesDiffer(a, [{ ...a[0], bonusPct: 6 }])).toBe(true);
      expect(valuesDiffer([], [])).toBe(false);
      expect(valuesDiffer([], a)).toBe(true);
    });

    it('normalises nested Decimals and Dates', () => {
      expect(
        normalizeForDiff({
          b: new Prisma.Decimal('1.50'),
          a: new Date('2026-01-01T00:00:00Z'),
        }),
      ).toEqual({ a: '2026-01-01T00:00:00.000Z', b: 1.5 });
    });

    it('keeps booleans and zero distinct from empty', () => {
      expect(valuesDiffer(false, null)).toBe(true);
      expect(valuesDiffer(0, null)).toBe(true);
      expect(valuesDiffer(true, false)).toBe(true);
    });
  });

  describe('diffTrackedFields', () => {
    const fields = [
      field('name'),
      field('mobileNumber'),
      field('attachment', 'fileName', 'fileUrl'),
      field('fixedAmount'),
    ];
    const base = {
      id: 'r1',
      name: 'A',
      mobileNumber: null,
      fileName: 'a.pdf',
      fileUrl: 'https://x/a.pdf',
      fixedAmount: new Prisma.Decimal('100.00'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };

    it('returns nothing when no tracked value changed (untracked columns ignored)', () => {
      expect(
        diffTrackedFields(
          base,
          {
            ...base,
            mobileNumber: '',
            fixedAmount: new Prisma.Decimal(100),
            updatedAt: new Date(),
          },
          fields,
        ),
      ).toEqual([]);
    });

    it('returns the changed keys in field order', () => {
      expect(
        diffTrackedFields(
          base,
          { ...base, mobileNumber: '9999999999', name: 'B' },
          fields,
        ),
      ).toEqual(['name', 'mobileNumber']);
    });

    it('reports a multi-column field once when any of its columns changes', () => {
      expect(
        diffTrackedFields(
          base,
          { ...base, fileName: 'b.pdf', fileUrl: 'https://x/b.pdf' },
          fields,
        ),
      ).toEqual(['attachment']);
      expect(
        diffTrackedFields(base, { ...base, fileUrl: 'https://y' }, fields),
      ).toEqual(['attachment']);
    });
  });

  describe('projectChildRows', () => {
    const props = ['degreeName', 'yearOfCompletion'];

    it('ignores ids, timestamps and row order', () => {
      const before = [
        { id: '1', degreeName: 'MBBS', yearOfCompletion: 2010, createdAt: 1 },
        { id: '2', degreeName: 'MD', yearOfCompletion: 2014, createdAt: 1 },
      ];
      const after = [
        { id: '9', degreeName: 'MD', yearOfCompletion: 2014, createdAt: 2 },
        { id: '8', degreeName: 'MBBS', yearOfCompletion: 2010, createdAt: 2 },
      ];
      expect(projectChildRows(before, props)).toEqual(
        projectChildRows(after, props),
      );
    });

    it('detects an edited, added or removed row', () => {
      const one = [{ degreeName: 'MBBS', yearOfCompletion: 2010 }];
      expect(
        valuesDiffer(
          projectChildRows(one, props),
          projectChildRows(
            [{ degreeName: 'MBBS', yearOfCompletion: 2011 }],
            props,
          ),
        ),
      ).toBe(true);
      expect(
        valuesDiffer(
          projectChildRows(one, props),
          projectChildRows([...one, { degreeName: 'MD' }], props),
        ),
      ).toBe(true);
      expect(
        valuesDiffer(projectChildRows(one, props), projectChildRows([], props)),
      ).toBe(true);
    });
  });

  describe('listAssignmentChangedFields', () => {
    it('maps the upsert outcome to list field keys', () => {
      expect(listAssignmentChangedFields(null)).toEqual([]);
      expect(
        listAssignmentChangedFields({
          testListChanged: false,
          panelListChanged: false,
        }),
      ).toEqual([]);
      expect(
        listAssignmentChangedFields({
          testListChanged: true,
          panelListChanged: true,
        }),
      ).toEqual([LAB_TEST_LIST_FIELD, LAB_PANEL_LIST_FIELD]);
    });
  });

  describe('REFERRAL_EDIT_TRACKED_FIELDS', () => {
    it.each(Object.entries(REFERRAL_EDIT_TRACKED_FIELDS))(
      '%s has unique keys and never tracks ids, timestamps, derived or branch columns',
      (_type, fields) => {
        const keys = fields.map((f) => f.key);
        expect(new Set(keys).size).toBe(keys.length);
        const cols = fields.flatMap((f) => f.columns);
        for (const banned of [
          'id',
          'tenantId',
          'branchId',
          'code',
          'fullName',
          'createdAt',
          'updatedAt',
          'deletedAt',
          'legacyId',
        ]) {
          expect(cols).not.toContain(banned);
        }
      },
    );
  });
});
