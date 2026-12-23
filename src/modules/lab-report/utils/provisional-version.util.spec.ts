import {
  RESULT_AWAITED_TEXT,
  VERSION_FROZEN_VARIABLES,
  buildVersionSnapshot,
  markAwaitedResults,
  parseVersionSnapshot,
  provisionalAllowedFor,
  provisionalStatusLine,
  reportPreparedAt,
  resolveEntrySwitch,
  supersedesRow,
  supersedesText,
  withoutSignatures,
} from './provisional-version.util';

const MARK = {
  versionNo: 2,
  releasedAtText: '05 Dec 2026 10:30',
  releasedByName: 'Dr A Kumar',
  note: 'Culture still growing',
  nextUpdateText: 'In 48 hours',
};

describe('markAwaitedResults', () => {
  it('prints "Result awaited" for a row with no reading and keeps real readings', () => {
    const rows = markAwaitedResults([
      { parameter_name: 'Hb', observed1: '12', observed1_raw: '12' },
      { parameter_name: 'WBC', observed1: '', observed1_raw: '' },
    ]);
    expect(rows[0]).toMatchObject({ observed1: '12' });
    expect(rows[1]).toMatchObject({
      parameter_name: 'WBC',
      observed1: RESULT_AWAITED_TEXT,
      is_observed_1_abnormal: false,
    });
  });

  it('treats a whitespace-only reading as blank', () => {
    const rows = markAwaitedResults([
      { parameter_name: 'X', observed1: '  ', observed1_raw: '  ' },
    ]);
    expect(rows[0]?.observed1).toBe(RESULT_AWAITED_TEXT);
  });

  it('does not treat a row as blank when only the second value is typed', () => {
    const rows = markAwaitedResults([
      {
        parameter_name: 'X',
        observed1_raw: '',
        observed2_raw: '5',
        observed2: '5',
      },
    ]);
    expect(rows[0]?.observed1).not.toBe(RESULT_AWAITED_TEXT);
  });

  it('adds a row for each parameter that has no result row at all, keeping its group', () => {
    const rows = markAwaitedResults([], [{ name: 'Culture', group: 'Micro' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      parameter_name: 'Culture',
      group_name: 'Micro',
      observed1: RESULT_AWAITED_TEXT,
    });
  });

  it('does not change the rows it was given', () => {
    const input = [{ parameter_name: 'WBC', observed1: '', observed1_raw: '' }];
    markAwaitedResults(input);
    expect(input[0]?.observed1).toBe('');
  });
});

describe('version snapshot', () => {
  it('copies only the frozen header and content variables, as text', () => {
    const snap = buildVersionSnapshot(
      {
        patient_name: 'Asha',
        test_name: 'CBC',
        patient_age: 34,
        order_code: 'ORD-1',
        sample_note: 'live note',
      },
      [],
    );
    expect(Object.keys(snap.variables).sort()).toEqual(
      [...VERSION_FROZEN_VARIABLES].sort(),
    );
    expect(snap.variables.patient_name).toBe('Asha');
    expect(snap.variables.patient_age).toBe('34');
    expect(snap.variables.interpretation).toBe('');
    expect(snap.variables).not.toHaveProperty('order_code');
  });

  it('is a deep copy: changing the live rows afterwards does not change it', () => {
    const rows = [{ parameter_name: 'Hb', observed1: '12' }];
    const snap = buildVersionSnapshot({}, rows);
    rows[0]!.observed1 = '99';
    expect(snap.results[0]?.observed1).toBe('12');
  });

  it('round-trips through JSON and rejects anything that is not a snapshot', () => {
    const snap = buildVersionSnapshot({ test_name: 'CBC' }, [
      { parameter_name: 'Hb' },
    ]);
    expect(parseVersionSnapshot(JSON.parse(JSON.stringify(snap)))).toEqual(
      snap,
    );
    expect(parseVersionSnapshot(null)).toBeNull();
    expect(
      parseVersionSnapshot({ schema: 2, variables: {}, results: [] }),
    ).toBeNull();
    expect(parseVersionSnapshot({ schema: 1, variables: {} })).toBeNull();
  });
});

describe('provisional marking', () => {
  it('builds the status line', () => {
    expect(provisionalStatusLine(MARK)).toBe(
      'PROVISIONAL — Update #2 · Released 05 Dec 2026 10:30 by Dr A Kumar',
    );
  });
});

describe('supersedes line on a final report', () => {
  it('lists every superseded release', () => {
    expect(supersedesText(['05 Dec 10:30', '06 Dec 09:00'])).toBe(
      'This final report supersedes provisional report(s) issued on 05 Dec 10:30, 06 Dec 09:00.',
    );
  });

  it('is empty when nothing was superseded', () => {
    expect(supersedesText([])).toBe('');
  });

  it('is printed as an italic first row', () => {
    expect(String(supersedesRow('Done.').observed1)).toBe('<i>Done.</i>');
  });
});

describe('withoutSignatures', () => {
  const ctx = {
    variables: {
      test_name: 'CBC',
      report_approved_by_name: 'Dr Old Approver',
      report_approved_by_designation: 'Pathologist',
      report_approved_by_certifications: 'MD',
      report_approved_by_qualification: 'MBBS',
      report_approved_by_registration_no: '123',
      report_approved_by_signature: 'data:image/png;base64,xx',
    },
    images: {
      report_approved_by_signature: 'data:image/png;base64,xx',
      patient_image: 'img',
    },
    signatories: [{ name: 'Dr Old Approver' }],
  };

  it('takes off the signature block and every approver value, keeps everything else', () => {
    const out = withoutSignatures(ctx);
    expect(out.signatories).toEqual([]);
    expect(out.images).toEqual({
      report_approved_by_signature: '',
      patient_image: 'img',
    });
    expect(out.variables).toMatchObject({
      test_name: 'CBC',
      report_approved_by_name: '',
      report_approved_by_designation: '',
      report_approved_by_certifications: '',
      report_approved_by_qualification: '',
      report_approved_by_registration_no: '',
      report_approved_by_signature: '',
    });
  });

  it('does not change the context it was given', () => {
    withoutSignatures(ctx);
    expect(ctx.signatories).toHaveLength(1);
    expect(ctx.variables.report_approved_by_name).toBe('Dr Old Approver');
  });
});

describe('version snapshot keeps the values that used to be read live', () => {
  it('freezes mobile number and sample note', () => {
    const snap = buildVersionSnapshot(
      { patient_mobile: '9999900000', sample_note: 'hemolysed' },
      [],
    );
    expect(snap.variables.patient_mobile).toBe('9999900000');
    expect(snap.variables.sample_note).toBe('hemolysed');
  });
});

describe('resolveEntrySwitch', () => {
  const master = new Map([
    ['m-on', true],
    ['m-off', false],
  ]);

  it('uses the Master Data switch, not the price-list copy', () => {
    expect(
      resolveEntrySwitch(
        { sourceLabTestId: 'm-on', allowProvisionalReport: false },
        master,
      ),
    ).toEqual({ allowProvisionalReport: true });
    expect(
      resolveEntrySwitch(
        { sourceLabTestId: 'm-off', allowProvisionalReport: true },
        master,
      ),
    ).toEqual({ allowProvisionalReport: false });
  });

  it("falls back to the copy's own switch when the Master Data test is not found or not linked", () => {
    expect(
      resolveEntrySwitch(
        { sourceLabTestId: 'gone', allowProvisionalReport: true },
        master,
      ),
    ).toEqual({ allowProvisionalReport: true });
    expect(
      resolveEntrySwitch({ allowProvisionalReport: false }, master),
    ).toEqual({ allowProvisionalReport: false });
  });

  it('no entry stays no entry', () => {
    expect(resolveEntrySwitch(null, master)).toBeNull();
    expect(resolveEntrySwitch(undefined, master)).toBeNull();
  });
});

describe('reportPreparedAt', () => {
  const released = new Date('2026-12-07T06:00:00Z');
  const approved = new Date('2026-12-01T06:00:00Z');
  const published = new Date('2026-12-02T06:00:00Z');

  it('a test with a live provisional copy is dated by its release (so the all-reports template prints it)', () => {
    expect(reportPreparedAt({ liveVersionReleasedAt: released })).toBe(
      released,
    );
  });

  it('the live copy wins over an older approval stamp that survived Edit Report or Re-Run', () => {
    expect(
      reportPreparedAt({
        approvedAt: approved,
        liveVersionReleasedAt: released,
      }),
    ).toBe(released);
  });

  it('a finished test keeps approval time, then publish time', () => {
    expect(
      reportPreparedAt({ approvedAt: approved, publishedAt: published }),
    ).toBe(approved);
    expect(reportPreparedAt({ publishedAt: published })).toBe(published);
  });

  it('an unfinished test with no live copy has no date, so it stays out of the document', () => {
    expect(reportPreparedAt({})).toBeNull();
    expect(
      reportPreparedAt({
        approvedAt: null,
        publishedAt: null,
        liveVersionReleasedAt: null,
      }),
    ).toBeNull();
  });
});

describe('provisionalAllowedFor', () => {
  const ON = { allowProvisionalReport: true };
  const OFF = { allowProvisionalReport: false };

  it('uses the order line test of a plain (non-panel) report', () => {
    const base = { hasMemberTest: false, isPanelLine: false };
    expect(provisionalAllowedFor({ ...base, lineEntry: ON })).toBe(true);
    expect(provisionalAllowedFor({ ...base, lineEntry: OFF })).toBe(false);
    expect(provisionalAllowedFor({ ...base })).toBe(false);
  });

  it("uses the panel member's own test, not the panel line", () => {
    const base = { hasMemberTest: true, isPanelLine: true };
    expect(provisionalAllowedFor({ ...base, memberEntry: ON })).toBe(true);
    expect(
      provisionalAllowedFor({ ...base, memberEntry: OFF, lineEntry: ON }),
    ).toBe(false);
  });

  it('a panel report with no member test never qualifies', () => {
    expect(
      provisionalAllowedFor({
        hasMemberTest: false,
        isPanelLine: true,
        lineEntry: ON,
      }),
    ).toBe(false);
  });

  it('the performing entry (report sent to another branch) wins over everything else', () => {
    expect(
      provisionalAllowedFor({
        performingEntry: OFF,
        memberEntry: ON,
        lineEntry: ON,
        hasMemberTest: false,
        isPanelLine: false,
      }),
    ).toBe(false);
    expect(
      provisionalAllowedFor({
        performingEntry: ON,
        lineEntry: OFF,
        hasMemberTest: false,
        isPanelLine: false,
      }),
    ).toBe(true);
  });
});
