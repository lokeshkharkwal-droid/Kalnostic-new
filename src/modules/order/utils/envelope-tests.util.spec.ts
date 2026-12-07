import {
  buildEnvelopeTestRows,
  envelopePanelSectionRows,
  envelopeTestSectionRows,
  envelopeTestVariables,
  formatPatientAddress,
  selectEnvelopeRows,
  type EnvelopeOrderItem,
  type EnvelopeTestInfo,
} from './envelope-tests.util';

const info = (
  testName: string,
  testDisplayName: string | null = null,
  aka: string | null = null,
): EnvelopeTestInfo => ({ testName, testDisplayName, aka });

const testInfoById = new Map<string, EnvelopeTestInfo>([
  ['t-cbc', info('Complete Blood Count', 'CBC (Haemogram)', 'Haemogram')],
  ['t-hb', info('Haemoglobin', null, 'Hb')],
  ['t-tsh', info('TSH', 'Thyroid Stimulating Hormone', null)],
  ['t-t3', info('T3')],
  ['t-ra', info('RA Factor', '', '  ')],
]);

const membersByPanel = new Map<string, string[]>([
  ['p-anemia', ['t-cbc', 't-hb']],
  ['p-thyroid', ['t-tsh', 't-t3', 't-hb']],
]);

const testItem = (id: string, testId: string, billOnly = false) =>
  ({
    id,
    direct: null,
    branchLabTest: { id: testId, isBillOnlyTest: billOnly },
    branchLabPanel: null,
  }) satisfies EnvelopeOrderItem;

const panelItem = (
  id: string,
  panelId: string,
  panelName: string,
  selected: string[] = [],
  billOnly = false,
) =>
  ({
    id,
    direct: null,
    selectedMemberBranchLabTestIds: selected,
    branchLabTest: null,
    branchLabPanel: { id: panelId, panelName, isBillOnlyTest: billOnly },
  }) satisfies EnvelopeOrderItem;

describe('envelope-tests util', () => {
  describe('buildEnvelopeTestRows', () => {
    it('lists a test line as one row keyed by the order item', () => {
      const rows = buildEnvelopeTestRows(
        [testItem('oi-1', 't-cbc')],
        membersByPanel,
        testInfoById,
      );
      expect(rows).toEqual([
        {
          key: 'oi-1',
          orderItemId: 'oi-1',
          branchLabTestId: 't-cbc',
          testName: 'Complete Blood Count',
          displayName: 'CBC (Haemogram)',
          akaName: 'Haemogram',
          panelName: '',
        },
      ]);
    });

    it('expands a panel into its members in panel order, tagged with the panel name', () => {
      const rows = buildEnvelopeTestRows(
        [panelItem('oi-2', 'p-anemia', 'Anemia Panel')],
        membersByPanel,
        testInfoById,
      );
      expect(rows.map((r) => [r.key, r.testName, r.panelName])).toEqual([
        ['oi-2:t-cbc', 'Complete Blood Count', 'Anemia Panel'],
        ['oi-2:t-hb', 'Haemoglobin', 'Anemia Panel'],
      ]);
    });

    it('lists only the members a partially-ordered panel was ordered with', () => {
      const rows = buildEnvelopeTestRows(
        [panelItem('oi-3', 'p-thyroid', 'Thyroid Profile', ['t-tsh'])],
        membersByPanel,
        testInfoById,
      );
      expect(rows.map((r) => r.key)).toEqual(['oi-3:t-tsh']);
    });

    it('keeps a test shared by two panels once per panel (distinct keys)', () => {
      const rows = buildEnvelopeTestRows(
        [
          panelItem('oi-2', 'p-anemia', 'Anemia Panel'),
          panelItem('oi-3', 'p-thyroid', 'Thyroid Profile'),
        ],
        membersByPanel,
        testInfoById,
      );
      expect(rows.filter((r) => r.branchLabTestId === 't-hb')).toHaveLength(2);
      expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    });

    it('skips bill-only tests and panels', () => {
      const rows = buildEnvelopeTestRows(
        [
          testItem('oi-1', 't-cbc', true),
          panelItem('oi-2', 'p-anemia', 'Anemia Panel', [], true),
          testItem('oi-4', 't-t3'),
        ],
        membersByPanel,
        testInfoById,
      );
      expect(rows.map((r) => r.key)).toEqual(['oi-4']);
    });

    it('lists a direct line by its text and blanks its other fields', () => {
      const rows = buildEnvelopeTestRows(
        [
          {
            id: 'oi-5',
            direct: ' Home collection kit ',
            branchLabTest: null,
            branchLabPanel: null,
          },
          {
            id: 'oi-6',
            direct: '  ',
            branchLabTest: null,
            branchLabPanel: null,
          },
        ],
        membersByPanel,
        testInfoById,
      );
      expect(rows).toEqual([
        {
          key: 'oi-5',
          orderItemId: 'oi-5',
          branchLabTestId: null,
          testName: 'Home collection kit',
          displayName: '',
          akaName: '',
          panelName: '',
        },
      ]);
    });

    it('falls back to one row named after a panel whose members are unknown', () => {
      const rows = buildEnvelopeTestRows(
        [panelItem('oi-7', 'p-empty', 'Legacy Panel')],
        membersByPanel,
        testInfoById,
      );
      expect(rows).toEqual([
        expect.objectContaining({
          key: 'oi-7',
          branchLabTestId: null,
          testName: 'Legacy Panel',
          panelName: 'Legacy Panel',
        }),
      ]);
    });

    it('prints missing / blank display and AKA names as empty strings', () => {
      const [row] = buildEnvelopeTestRows(
        [testItem('oi-8', 't-ra')],
        membersByPanel,
        testInfoById,
      );
      expect(row).toMatchObject({ displayName: '', akaName: '' });
    });
  });

  describe('selectEnvelopeRows', () => {
    const rows = buildEnvelopeTestRows(
      [
        testItem('oi-1', 't-cbc'),
        panelItem('oi-2', 'p-anemia', 'Anemia Panel'),
      ],
      membersByPanel,
      testInfoById,
    );

    it('returns every row when no keys are given', () => {
      expect(selectEnvelopeRows(rows)).toBe(rows);
    });

    it('keeps only the selected keys, in row order, ignoring unknown keys', () => {
      const picked = selectEnvelopeRows(rows, ['oi-2:t-hb', 'nope', 'oi-1']);
      expect(picked.map((r) => r.key)).toEqual(['oi-1', 'oi-2:t-hb']);
    });

    it('returns nothing when no key matches', () => {
      expect(selectEnvelopeRows(rows, ['nope'])).toEqual([]);
    });
  });

  describe('envelopeTestVariables / envelopeTestSectionRows', () => {
    const rows = buildEnvelopeTestRows(
      [
        panelItem('oi-2', 'p-anemia', 'Anemia Panel'),
        panelItem('oi-3', 'p-thyroid', 'Thyroid Profile'),
        testItem('oi-1', 't-ra'),
      ],
      membersByPanel,
      testInfoById,
    );

    it('comma-joins distinct non-empty values; panel names never repeat', () => {
      expect(envelopeTestVariables(rows)).toEqual({
        lab_test_name: 'Complete Blood Count, Haemoglobin, TSH, T3, RA Factor',
        lab_test_display_name: 'CBC (Haemogram), Thyroid Stimulating Hormone',
        lab_test_aka_name: 'Haemogram, Hb',
        lab_panel_name: 'Anemia Panel, Thyroid Profile',
        lab_panel_tests:
          'Anemia Panel : Complete Blood Count, Haemoglobin; Thyroid Profile : TSH, T3, Haemoglobin',
        lab_panel_test_names: 'Complete Blood Count, Haemoglobin, TSH, T3',
      });
    });

    it('gives all-blank tags for a selection with no panel / names', () => {
      const only = selectEnvelopeRows(rows, ['oi-1']);
      expect(envelopeTestVariables(only)).toEqual({
        lab_test_name: 'RA Factor',
        lab_test_display_name: '',
        lab_test_aka_name: '',
        lab_panel_name: '',
        lab_panel_tests: '',
        lab_panel_test_names: '',
      });
    });

    it('builds numbered section rows with each test’s own values', () => {
      const section = envelopeTestSectionRows(
        selectEnvelopeRows(rows, ['oi-3:t-tsh', 'oi-1']),
      );
      expect(section).toEqual([
        {
          sr_no: 1,
          lab_test_name: 'TSH',
          lab_test_display_name: 'Thyroid Stimulating Hormone',
          lab_test_aka_name: '',
          lab_panel_name: 'Thyroid Profile',
        },
        {
          sr_no: 2,
          lab_test_name: 'RA Factor',
          lab_test_display_name: '',
          lab_test_aka_name: '',
          lab_panel_name: '',
        },
      ]);
    });
  });

  describe('formatPatientAddress', () => {
    it('joins the set parts with ", "', () => {
      expect(
        formatPatientAddress({
          addressLine1: '12 MG Road',
          addressLine2: ' ',
          area: 'Indiranagar',
          city: 'Bengaluru',
          state: null,
          pincode: '560038',
        }),
      ).toBe('12 MG Road, Indiranagar, Bengaluru, 560038');
    });

    it('is empty when no part is set', () => {
      expect(formatPatientAddress({})).toBe('');
    });
  });
  describe('panel tags ({lab_panel_tests} / {{#each panels}})', () => {
    const rows = buildEnvelopeTestRows(
      [
        testItem('oi-1', 't-ra'),
        panelItem('oi-2', 'p-anemia', 'Anemia Panel'),
        panelItem('oi-3', 'p-thyroid', 'Thyroid Profile'),
      ],
      membersByPanel,
      testInfoById,
    );

    it('lists each panel once with its tests; standalone tests are left out', () => {
      expect(envelopePanelSectionRows(rows)).toEqual([
        {
          sr_no: 1,
          lab_panel_name: 'Anemia Panel',
          lab_panel_test_names: 'Complete Blood Count, Haemoglobin',
          lab_panel_tests: 'Anemia Panel : Complete Blood Count, Haemoglobin',
        },
        {
          sr_no: 2,
          lab_panel_name: 'Thyroid Profile',
          lab_panel_test_names: 'TSH, T3, Haemoglobin',
          lab_panel_tests: 'Thyroid Profile : TSH, T3, Haemoglobin',
        },
      ]);
    });

    it('only the selected members are listed; an unselected panel drops out', () => {
      const picked = selectEnvelopeRows(rows, [
        'oi-1',
        'oi-3:t-tsh',
        'oi-3:t-t3',
      ]);
      expect(envelopeTestVariables(picked).lab_panel_tests).toBe(
        'Thyroid Profile : TSH, T3',
      );
      expect(envelopePanelSectionRows(picked)).toHaveLength(1);
    });

    it('a partially-ordered panel lists only the tests it was ordered with', () => {
      const partial = buildEnvelopeTestRows(
        [panelItem('oi-9', 'p-thyroid', 'Thyroid Profile', ['t-t3'])],
        membersByPanel,
        testInfoById,
      );
      expect(envelopeTestVariables(partial).lab_panel_tests).toBe(
        'Thyroid Profile : T3',
      );
    });

    it('a panel whose members are unknown prints just its name', () => {
      const unknown = buildEnvelopeTestRows(
        [panelItem('oi-8', 'p-missing', 'Lipid Profile')],
        membersByPanel,
        testInfoById,
      );
      expect(envelopePanelSectionRows(unknown)).toEqual([
        {
          sr_no: 1,
          lab_panel_name: 'Lipid Profile',
          lab_panel_test_names: '',
          lab_panel_tests: 'Lipid Profile',
        },
      ]);
      expect(envelopeTestVariables(unknown).lab_panel_tests).toBe(
        'Lipid Profile',
      );
    });

    it('no panel selected: empty tags and no panel rows', () => {
      const only = selectEnvelopeRows(rows, ['oi-1']);
      expect(envelopePanelSectionRows(only)).toEqual([]);
      expect(envelopeTestVariables(only).lab_panel_tests).toBe('');
    });
  });
});
