import { ValidationPipe } from '@nestjs/common';
import { AccessionSettingsService } from './accession-settings.service';
import {
  DEFAULT_ACCESSION_SETTINGS,
  DEFAULT_ACCESSION_TYPED_SETTINGS,
} from './constants/accession-settings.default';
import { SaveAccessionSettingsDto } from './dto/save-accession-settings.dto';
import { STANDARD_SAMPLE_NAMES } from '../lab-test/utils/sample-name.util';
import { STANDARD_SAMPLE_TYPES } from './utils/sample-options.util';

/**
 * Accession Settings → Master Data → Sample Names / Sample Types: the single
 * source of Lab Master Data's Add/Edit Sample dropdowns. Lists are per branch
 * (inside `AccessionSetting.config`, defaults until a branch saves its own);
 * Business Admin's Tenant Master Data offers every branch's lists combined.
 */
describe('AccessionSettingsService sample lists', () => {
  const TENANT = 'tenant-1';

  type Row = { branchId: string; config: Record<string, unknown> };

  function setup(opts: { branches: string[]; rows?: Row[] }) {
    const prisma = {
      branch: {
        findMany: jest
          .fn()
          .mockResolvedValue(opts.branches.map((id) => ({ id }))),
      },
      accessionSetting: {
        findMany: jest.fn().mockResolvedValue(opts.rows ?? []),
      },
    };
    const svc = new AccessionSettingsService(prisma as never, null as never);
    return { svc, prisma };
  }

  describe('getTenantSampleLists (Tenant Master Data: all branches combined)', () => {
    it('reads only the tenant, live branches and live settings rows', async () => {
      const { svc, prisma } = setup({ branches: ['b1'] });
      await svc.getTenantSampleLists(TENANT);
      expect(prisma.branch.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: TENANT, deletedAt: null },
        }),
      );
      expect(prisma.accessionSetting.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: TENANT, deletedAt: null },
        }),
      );
    });

    it('offers the standard lists while no branch has saved its own', async () => {
      const { svc } = setup({ branches: ['b1', 'b2'] });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toEqual([...STANDARD_SAMPLE_NAMES]);
      expect(lists.MasterData_SampleTypes).toEqual([...STANDARD_SAMPLE_TYPES]);
    });

    it('offers the standard lists for a tenant with no branch yet', async () => {
      const { svc } = setup({ branches: [] });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toEqual(
        DEFAULT_ACCESSION_SETTINGS.MasterData_SampleNames,
      );
      expect(lists.MasterData_SampleTypes).toEqual(
        DEFAULT_ACCESSION_SETTINGS.MasterData_SampleTypes,
      );
    });

    it('includes a value added on one branch only', async () => {
      const { svc } = setup({
        branches: ['b1', 'b2'],
        rows: [
          {
            branchId: 'b1',
            config: {
              MasterData_SampleNames: ['Serum-Gel', 'Nasal Wash'],
              MasterData_SampleTypes: ['Serum', 'Wash Fluid'],
            },
          },
          {
            branchId: 'b2',
            config: {
              MasterData_SampleNames: ['Serum-Gel'],
              MasterData_SampleTypes: ['Serum'],
            },
          },
        ],
      });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toEqual(['Serum-Gel', 'Nasal Wash']);
      expect(lists.MasterData_SampleTypes).toEqual(['Serum', 'Wash Fluid']);
    });

    it('keeps a default removed on one branch while another branch still uses the defaults', async () => {
      const { svc } = setup({
        branches: ['b1', 'b2'],
        rows: [
          {
            branchId: 'b1',
            config: { MasterData_SampleNames: ['Only On B1'] },
          },
        ],
      });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toContain('Serum-Gel');
      expect(lists.MasterData_SampleNames).toContain('Only On B1');
      // b1 never saved its types, so it contributes the default types.
      expect(lists.MasterData_SampleTypes).toEqual([...STANDARD_SAMPLE_TYPES]);
    });

    it('drops a value once every branch has removed it', async () => {
      const { svc } = setup({
        branches: ['b1', 'b2'],
        rows: [
          { branchId: 'b1', config: { MasterData_SampleNames: ['Urine'] } },
          { branchId: 'b2', config: { MasterData_SampleNames: [] } },
        ],
      });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toEqual(['Urine']);
    });

    it('ignores settings rows of branches that are not live', async () => {
      const { svc } = setup({
        branches: ['b1'],
        rows: [
          { branchId: 'b1', config: { MasterData_SampleTypes: ['Serum'] } },
          {
            branchId: 'deleted-branch',
            config: { MasterData_SampleTypes: ['Ghost Type'] },
          },
        ],
      });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleTypes).toEqual(['Serum']);
    });

    it('lists a value once, in first-seen order, keeping distinct spellings apart', async () => {
      const { svc } = setup({
        branches: ['b1', 'b2'],
        rows: [
          { branchId: 'b1', config: { MasterData_SampleNames: ['B', 'A'] } },
          {
            branchId: 'b2',
            config: { MasterData_SampleNames: ['A', 'C', 'b'] },
          },
        ],
      });
      const lists = await svc.getTenantSampleLists(TENANT);
      expect(lists.MasterData_SampleNames).toEqual(['B', 'A', 'C', 'b']);
    });
  });

  describe('per-branch save + effective read', () => {
    function saveSetup(storedConfig: Record<string, unknown>) {
      const stored = {
        id: 'settings-b1',
        config: storedConfig,
        ...DEFAULT_ACCESSION_TYPED_SETTINGS,
      };
      const prisma = {
        tenantBarcodeCounter: { findMany: jest.fn().mockResolvedValue([]) },
        accessionSetting: {
          findFirst: jest.fn().mockResolvedValue(stored),
          upsert: jest.fn().mockResolvedValue(stored),
          update: jest.fn((args: { data: Record<string, unknown> }) =>
            Promise.resolve({ ...stored, ...args.data }),
          ),
        },
      };
      const branchService = { findById: jest.fn().mockResolvedValue({}) };
      const svc = new AccessionSettingsService(
        prisma as never,
        branchService as never,
      );
      return { svc, prisma };
    }

    it('a branch that never saved the lists reads the standard ones', async () => {
      const { svc } = saveSetup({});
      const res = await svc.getForBranch(TENANT, 'b1');
      expect(res.MasterData_SampleNames).toEqual([...STANDARD_SAMPLE_NAMES]);
      expect(res.MasterData_SampleTypes).toEqual([...STANDARD_SAMPLE_TYPES]);
    });

    it('persists the saved lists into config and returns them', async () => {
      const { svc, prisma } = saveSetup({});
      const res = await svc.saveForBranch(TENANT, 'b1', {
        MasterData_SampleNames: ['Serum-Gel', 'ZzE2E Name'],
        MasterData_SampleTypes: ['Serum'],
      });
      const data = prisma.accessionSetting.update.mock.calls[0]![0].data as {
        config: Record<string, unknown>;
      };
      expect(data.config.MasterData_SampleNames).toEqual([
        'Serum-Gel',
        'ZzE2E Name',
      ]);
      expect(data.config.MasterData_SampleTypes).toEqual(['Serum']);
      expect(res.MasterData_SampleNames).toEqual(['Serum-Gel', 'ZzE2E Name']);
      expect(res.MasterData_SampleTypes).toEqual(['Serum']);
    });

    it('an omitted list keeps its last-saved value', async () => {
      const { svc, prisma } = saveSetup({
        MasterData_SampleNames: ['Kept Name'],
        MasterData_SampleTypes: ['Kept Type'],
      });
      await svc.saveForBranch(TENANT, 'b1', {
        MasterData_SampleTypes: ['New Type'],
      });
      const data = prisma.accessionSetting.update.mock.calls[0]![0].data as {
        config: Record<string, unknown>;
      };
      expect(data.config.MasterData_SampleNames).toEqual(['Kept Name']);
      expect(data.config.MasterData_SampleTypes).toEqual(['New Type']);
    });
  });

  describe('SaveAccessionSettingsDto', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const run = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: SaveAccessionSettingsDto,
      });

    it.each(['MasterData_SampleNames', 'MasterData_SampleTypes'])(
      '%s accepts a list (and an empty one)',
      async (field) => {
        await expect(run({ [field]: ['Serum', 'Urine'] })).resolves.toEqual(
          expect.objectContaining({ [field]: ['Serum', 'Urine'] }),
        );
        await expect(run({ [field]: [] })).resolves.toBeDefined();
      },
    );

    it.each(['MasterData_SampleNames', 'MasterData_SampleTypes'])(
      '%s refuses an entry over 100 characters (a lab test sample could not store it)',
      async (field) => {
        await expect(
          run({ [field]: ['x'.repeat(100)] }),
        ).resolves.toBeDefined();
        await expect(run({ [field]: ['x'.repeat(101)] })).rejects.toThrow();
      },
    );

    it.each(['MasterData_SampleNames', 'MasterData_SampleTypes'])(
      '%s refuses a non-text entry',
      async (field) => {
        await expect(run({ [field]: [42] })).rejects.toThrow();
      },
    );
  });
});
