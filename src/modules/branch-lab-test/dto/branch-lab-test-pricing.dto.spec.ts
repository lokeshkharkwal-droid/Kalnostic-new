import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BulkEditBranchLabTestItemDto } from './bulk-edit-branch-lab-tests.dto';
import { UpdateBranchLabTestDto } from './update-branch-lab-test.dto';

/** Property names the global pipe settings would refuse. */
const refused = (
  cls: new () => object,
  body: Record<string, unknown>,
): string[] =>
  validateSync(plainToInstance(cls, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);

const ID = '3f0f9a1e-7f0e-4c55-9d0a-0d8a5f1f2b11';

describe.each([
  ['PUT /branch-lab-tests/:id', UpdateBranchLabTestDto, {}],
  ['PATCH /branch-lab-tests/bulk', BulkEditBranchLabTestItemDto, { id: ID }],
])('%s — pricing ownership', (_name, cls, base) => {
  it('accepts the prices and flags a branch may edit', () => {
    expect(
      refused(cls, {
        ...base,
        emergencyPrice: 500,
        emergencyPriceB2b: 0,
        isAllowDiscounts: false,
        isAllowPartialBilling: true,
      }),
    ).toEqual([]);
  });

  it('refuses the franchisee prices (Business Admin only)', () => {
    expect(
      refused(cls, { ...base, franchisePrice: 1, franchisePriceB2b: 1 }).sort(),
    ).toEqual(['franchisePrice', 'franchisePriceB2b']);
  });

  it('refuses a negative or non-integer Emergency Price – B2B', () => {
    expect(refused(cls, { ...base, emergencyPriceB2b: -1 })).toEqual([
      'emergencyPriceB2b',
    ]);
    expect(refused(cls, { ...base, emergencyPriceB2b: 1.5 })).toEqual([
      'emergencyPriceB2b',
    ]);
  });
});
