import { adoptRenamedGroups } from './group-selection.util';
import { overlayFrozenParams } from './frozen-content.util';

/** D-06: an empty parameter of a renamed group stays in the group the report was released with. */
const row = (paramId: string, frozen: string | null, live: string | null) => ({
  paramId,
  frozen,
  live,
});

describe('adoptRenamedGroups', () => {
  it('gives an empty parameter the released name of its renamed group', () => {
    const out = adoptRenamedGroups([
      row('a1', 'Group A', 'Group A'),
      row('b1', 'Group B', '48 Hour'),
      row('b2', null, '48 Hour'),
      row('a2', null, 'Group A'),
    ]);
    expect([...out]).toEqual([['b2', { from: 'Group B', certain: true }]]);
  });

  it('is uncertain when a renamed group was merged into one with results of its own', () => {
    const out = adoptRenamedGroups([
      row('a1', 'Group A', 'Group A'),
      row('b1', 'Group B', 'Group A'),
      row('b2', null, 'Group A'),
    ]);
    expect(out.get('b2')).toEqual({ from: 'Group B', certain: false });
  });

  it('adopts when the group name was removed from the parameters', () => {
    const out = adoptRenamedGroups([
      row('b1', 'Group B', null),
      row('b2', null, null),
    ]);
    expect(out.get('b2')).toEqual({ from: 'Group B', certain: true });
  });

  it('adopts nothing without a rename, or when a group was only added', () => {
    expect(
      adoptRenamedGroups([row('a1', 'A', 'A'), row('a2', null, 'A')]).size,
    ).toBe(0);
    expect(
      adoptRenamedGroups([row('a1', '', 'New'), row('a2', null, 'New')]).size,
    ).toBe(0);
  });
});

describe('overlayFrozenParams after a group rename', () => {
  const param = (id: string, groupName: string) => ({
    id,
    groupName,
    parameterName: id,
    sortOrder: 1,
    notes: null,
    createdAt: new Date(0),
  });
  const snapshot = (group: string) => ({
    v: 1,
    name: 'b1',
    group,
    order: 1,
    note: null,
    type: null,
    o1: { style: null, label: null, abnormal: false },
    o2: { style: null, label: null, abnormal: false },
  });

  it('shows the empty parameter under the released name, next to its neighbour', () => {
    const out = overlayFrozenParams(
      [param('b1', '48 Hour'), param('b2', '48 Hour')],
      [{ resultParamId: 'b1', printSnapshot: snapshot('Group B') }],
      { sortByFrozenOrder: false },
    );
    expect(out.map((p) => p.groupName)).toEqual(['Group B', 'Group B']);
  });
});
