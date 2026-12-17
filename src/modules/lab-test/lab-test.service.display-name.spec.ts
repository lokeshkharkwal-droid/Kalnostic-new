import { mirroredDisplayName } from './lab-test.service';

describe('mirroredDisplayName', () => {
  const mirror = {
    testName: 'Blood Culture',
    testDisplayName: 'Blood Culture',
  };
  it('follows a rename when the display name only mirrored the name', () => {
    expect(
      mirroredDisplayName(mirror, {
        testName: 'Blood Culture 34',
        testDisplayName: 'Blood Culture',
      }),
    ).toBe('Blood Culture 34');
    expect(mirroredDisplayName(mirror, { testName: 'Blood Culture 34' })).toBe(
      'Blood Culture 34',
    );
  });
  it('keeps a customised display name', () => {
    expect(
      mirroredDisplayName(
        { testName: 'A', testDisplayName: 'Custom' },
        { testName: 'B', testDisplayName: 'Custom' },
      ),
    ).toBeUndefined();
  });
  it('respects an explicit display-name change', () => {
    expect(
      mirroredDisplayName(mirror, { testName: 'X', testDisplayName: 'Chosen' }),
    ).toBeUndefined();
  });
  it('does nothing when the name is unchanged or the display name is empty', () => {
    expect(
      mirroredDisplayName(mirror, { testName: 'blood culture' }),
    ).toBeUndefined();
    expect(
      mirroredDisplayName(
        { testName: 'A', testDisplayName: null },
        { testName: 'B' },
      ),
    ).toBeUndefined();
  });
});
