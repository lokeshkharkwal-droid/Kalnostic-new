import { VariantRow, pickNewDefaults } from './default-variant.util';

const row = (
  id: string,
  isDefault: boolean,
  listId: string | null = 'L1',
  sourceId: string | null = 'S1',
): VariantRow => ({ id, listId, sourceId, isDefault });

describe('pickNewDefaults', () => {
  it('promotes the first (oldest) remaining row of a group that lost its default', () => {
    expect(
      pickNewDefaults([row('a', true)], [row('b', false), row('c', false)]),
    ).toEqual(['b']);
  });

  it('never promotes a copy that lives in another list', () => {
    expect(
      pickNewDefaults([row('a', true, 'L1')], [row('b', false, 'L2')]),
    ).toEqual([]);
  });

  it('leaves a group alone when it still has a default, wherever it is in the order', () => {
    expect(
      pickNewDefaults(
        [row('a', true)],
        [row('b', false), row('c', true), row('d', false)],
      ),
    ).toEqual([]);
  });

  it('ignores deleted rows that were not the default', () => {
    expect(pickNewDefaults([row('a', false)], [row('b', false)])).toEqual([]);
  });

  it('ignores rows without a list or a source', () => {
    expect(
      pickNewDefaults(
        [row('a', true, null), row('b', true, 'L1', null)],
        [row('c', false, null), row('d', false, 'L1', null)],
      ),
    ).toEqual([]);
  });

  it('handles several groups at once', () => {
    expect(
      pickNewDefaults(
        [row('a', true, 'L1', 'S1'), row('b', true, 'L1', 'S2')],
        [row('c', false, 'L1', 'S2'), row('d', false, 'L1', 'S1')],
      ).sort(),
    ).toEqual(['c', 'd']);
  });
});
