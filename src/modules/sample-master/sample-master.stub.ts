import { SampleMasterKind } from '@prisma/client';
import { sampleKey } from './sample-key.util';
import type {
  SampleMasterIndex,
  SampleMasterService,
  SampleValues,
} from './sample-master.service';

/**
 * Test double of `SampleMasterService` for the specs of the services that write lab tests: every value is accepted as it is.
 * @param lists the Sample Names / Types the Excel import finds on the tenant's lists (prefix a name with "!" = disabled)
 */
export function sampleMasterStub(
  lists: { names?: string[]; types?: string[] } = {},
): SampleMasterService {
  const entries = (kind: SampleMasterKind, names: string[] = []) =>
    names.map((raw): [string, unknown] => {
      const name = raw.replace(/^!/, '');
      return [
        `${kind}\u0000${sampleKey(name)}`,
        {
          id: `${kind}:${name}`,
          kind,
          name,
          normalizedKey: sampleKey(name),
          isActive: name === raw,
        },
      ];
    });
  return {
    resolveSamplesInTx: (_tx: unknown, _tenant: string, rows: SampleValues[]) =>
      Promise.resolve(
        rows.map((s) => ({ ...s, sampleNameId: null, sampleTypeId: null })),
      ),
    loadIndex: () =>
      Promise.resolve(
        new Map([
          ...entries(SampleMasterKind.SAMPLE_NAME, lists.names),
          ...entries(SampleMasterKind.SAMPLE_TYPE, lists.types),
        ]) as unknown as SampleMasterIndex,
      ),
    seedStandardInTx: () => Promise.resolve(),
  } as unknown as SampleMasterService;
}
