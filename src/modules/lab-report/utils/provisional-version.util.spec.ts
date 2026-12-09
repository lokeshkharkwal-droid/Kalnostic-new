import {
  RESULT_AWAITED_TEXT,
  VERSION_FROZEN_VARIABLES,
  buildVersionSnapshot,
  markAwaitedResults,
  parseVersionSnapshot,
  provisionalAllowedFor,
  provisionalBlockMarking,
  provisionalMarkingRows,
  provisionalStatusLine,
  reportPreparedAt,
  resolveEntrySwitch,
  supersedesRow,
  supersedesText,
  withoutSignatures,
  wrapProvisionalBlock,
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

  it('puts the red box, "Next update expected" and the note first', () => {
    const rows = provisionalMarkingRows(MARK);
    expect(rows.map((r) => r.parameter_name)).toEqual([
      'PROVISIONAL, NOT FINAL',
      'Next update expected',
      'Provisional note',
    ]);
    expect(String(rows[0]?.observed1)).toContain('Update #2');
    expect(String(rows[0]?.observed1)).toContain('border:2px solid');
    expect(rows[2]?.observed1).toBe('Culture still growing');
  });

  it('leaves out "Next update expected" when none was given', () => {
    const rows = provisionalMarkingRows({ ...MARK, nextUpdateText: '  ' });
    expect(rows.map((r) => r.parameter_name)).toEqual([
      'PROVISIONAL, NOT FINAL',
      'Provisional note',
    ]);
  });

  it('escapes the user-typed text', () => {
    const rows = provisionalMarkingRows({
      ...MARK,
      note: '<script>x</script>',
      releasedByName: '<b>Dr</b>',
    });
    expect(JSON.stringify(rows)).not.toContain('<script>');
    expect(String(rows[0]?.observed1)).not.toContain('<b>Dr</b>');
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

describe('wrapProvisionalBlock', () => {
  const BLOCK = '<div class="report">LFT rows</div>';

  it('puts the banner in a table header and the disclaimer in a table footer, so both repeat on every page of the block', () => {
    const html = wrapProvisionalBlock(BLOCK);
    expect(html).toMatch(/<thead>.*PROVISIONAL REPORT — NOT FINAL.*<\/thead>/s);
    expect(html).toMatch(/<tfoot>.*This is a provisional report.*<\/tfoot>/s);
    expect(html).toContain(BLOCK);
    // the block itself sits in the body between them
    expect(html.indexOf('</thead>')).toBeLessThan(html.indexOf(BLOCK));
    expect(html.indexOf(BLOCK)).toBeLessThan(html.indexOf('<tfoot>'));
  });

  it('draws the PROVISIONAL watermark as a tiled background of the block', () => {
    const html = wrapProvisionalBlock(BLOCK);
    expect(html).toContain('repeat-y');
    expect(html).toContain('print-color-adjust:exact');
    // the SVG is URL-encoded inside the style, so its "PROVISIONAL</text>" appears encoded
    expect(html).toContain('PROVISIONAL%3C%2Ftext%3E');
  });

  it('sets its own font size, because the cell around a test block can have font size 0', () => {
    const html = wrapProvisionalBlock(BLOCK);
    expect(html).toContain('font-size:9pt');
    expect(html).toContain('font-size:8pt');
  });

  it('leaves an empty block alone', () => {
    expect(wrapProvisionalBlock('')).toBe('');
    expect(wrapProvisionalBlock('  ')).toBe('  ');
  });

  it('can leave out the banner or the disclaimer, and keeps the watermark either way', () => {
    const noBanner = wrapProvisionalBlock(BLOCK, {
      banner: false,
      disclaimer: true,
    });
    expect(noBanner).not.toContain('<thead>');
    expect(noBanner).not.toContain('PROVISIONAL REPORT');
    expect(noBanner).toContain('This is a provisional report');
    expect(noBanner).toContain('repeat-y');
    const noDisclaimer = wrapProvisionalBlock(BLOCK, {
      banner: true,
      disclaimer: false,
    });
    expect(noDisclaimer).toContain('PROVISIONAL REPORT');
    expect(noDisclaimer).not.toContain('<tfoot>');
    expect(noDisclaimer).not.toContain('This is a provisional report');
    expect(noDisclaimer).toContain('repeat-y');
  });
});

describe('provisionalBlockMarking', () => {
  const P = (panelKey = '', printable = true) => ({
    printable,
    provisional: true,
    panelKey,
  });
  const F = (panelKey = '', printable = true) => ({
    printable,
    provisional: false,
    panelKey,
  });
  const BOTH = { banner: true, disclaimer: true };

  it('a standalone provisional test carries both marks', () => {
    expect(provisionalBlockMarking([P()])).toEqual([BOTH]);
    expect(provisionalBlockMarking([F(), P(), F()])[1]).toEqual(BOTH);
  });

  it('two provisional members of one panel: banner on the first, disclaimer on the last', () => {
    const m = provisionalBlockMarking([P('LP|Lipid'), P('LP|Lipid')]);
    expect(m[0]).toEqual({ banner: true, disclaimer: false });
    expect(m[1]).toEqual({ banner: false, disclaimer: true });
  });

  it('three provisional members: the middle one carries neither', () => {
    const m = provisionalBlockMarking([
      P('LP|Lipid'),
      P('LP|Lipid'),
      P('LP|Lipid'),
    ]);
    expect(m[1]).toEqual({ banner: false, disclaimer: false });
  });

  it('provisional then final in one panel: the provisional block keeps both marks', () => {
    const m = provisionalBlockMarking([P('LP|Lipid'), F('LP|Lipid')]);
    expect(m[0]).toEqual(BOTH);
  });

  it('provisional members of different panels each carry both marks', () => {
    const m = provisionalBlockMarking([P('A|Panel A'), P('B|Panel B')]);
    expect(m).toEqual([BOTH, BOTH]);
  });

  it('final, provisional, final in one panel: the provisional block keeps both marks', () => {
    const m = provisionalBlockMarking([
      F('LP|Lipid'),
      P('LP|Lipid'),
      F('LP|Lipid'),
    ]);
    expect(m[1]).toEqual(BOTH);
  });

  it('a report the template does not print does not break the neighbours (it is skipped, like the template does)', () => {
    const m = provisionalBlockMarking([
      P('LP|Lipid'),
      P('LP|Lipid', false),
      P('LP|Lipid'),
    ]);
    expect(m[0]).toEqual({ banner: true, disclaimer: false });
    expect(m[2]).toEqual({ banner: false, disclaimer: true });
  });

  it('a printed test between two members splits them into two groups', () => {
    const m = provisionalBlockMarking([P('LP|Lipid'), F(), P('LP|Lipid')]);
    expect(m[0]).toEqual(BOTH);
    expect(m[2]).toEqual(BOTH);
  });

  it('a provisional test that is not in a panel never shares marks, even next to another one', () => {
    expect(provisionalBlockMarking([P(), P()])).toEqual([BOTH, BOTH]);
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
