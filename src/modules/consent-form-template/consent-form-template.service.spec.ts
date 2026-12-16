import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ConsentFormTemplateService } from './consent-form-template.service';
import {
  ConsentFormTemplateContentEmptyException,
  ConsentFormTemplateNameConflictException,
  ConsentFormTemplateNotFoundException,
} from './exceptions/consent-form-template.exceptions';

/**
 * Business Admin › Templates › Consent Forms: tenant-scoped CRUD over the
 * consent form TEXT templates a patient's "Add Form" starts from.
 */
describe('ConsentFormTemplateService', () => {
  let prisma: {
    consentFormTemplate: {
      create: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
    };
  };
  let service: ConsentFormTemplateService;
  const row = {
    id: 'tpl-1',
    tenantId: 't1',
    name: 'General',
    content: '<p>I, {display_name}</p>',
    isActive: true,
  };

  beforeEach(() => {
    prisma = {
      consentFormTemplate: {
        create: jest
          .fn()
          .mockImplementation(
            ({ data }: { data: Record<string, unknown> }) => ({
              id: 'new',
              ...data,
            }),
          ),
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([row]),
        count: jest.fn().mockResolvedValue(1),
        update: jest.fn().mockResolvedValue(row),
      },
    };
    service = new ConsentFormTemplateService(
      prisma as unknown as PrismaService,
    );
  });

  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
    });

  it('creates in the caller tenant, trims the name, defaults to active and records the actor', async () => {
    await service.create(
      't1',
      { name: '  General  ', content: '<p>Text</p>' },
      'person-1',
    );
    expect(prisma.consentFormTemplate.create).toHaveBeenCalledWith({
      data: {
        name: 'General',
        content: '<p>Text</p>',
        isActive: true,
        tenantId: 't1',
        createdBy: 'person-1',
        updatedBy: 'person-1',
      },
    });
  });

  it('refuses content with no visible text', async () => {
    await expect(
      service.create('t1', { name: 'X', content: '<p>&nbsp;</p><p><br></p>' }),
    ).rejects.toBeInstanceOf(ConsentFormTemplateContentEmptyException);
    expect(prisma.consentFormTemplate.create).not.toHaveBeenCalled();
  });

  it('maps a duplicate active name (P2002) to 409 on create and update', async () => {
    prisma.consentFormTemplate.create.mockRejectedValueOnce(p2002());
    await expect(
      service.create('t1', { name: 'General', content: '<p>a</p>' }),
    ).rejects.toBeInstanceOf(ConsentFormTemplateNameConflictException);
    prisma.consentFormTemplate.update.mockRejectedValueOnce(p2002());
    await expect(
      service.update('tpl-1', 't1', { name: 'Other' }),
    ).rejects.toBeInstanceOf(ConsentFormTemplateNameConflictException);
  });

  it('reads one template scoped by tenant and not deleted', async () => {
    await service.findById('tpl-1', 't1');
    expect(prisma.consentFormTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'tpl-1', tenantId: 't1', deletedAt: null },
    });
    prisma.consentFormTemplate.findFirst.mockResolvedValueOnce(null);
    await expect(service.findById('x', 't1')).rejects.toBeInstanceOf(
      ConsentFormTemplateNotFoundException,
    );
  });

  it('lists by tenant with the active filter and a case-insensitive name search', async () => {
    const res = await service.findAll('t1', {
      page: 2,
      limit: 5,
      isActive: true,
      search: ' gen ',
    });
    const where = {
      tenantId: 't1',
      deletedAt: null,
      isActive: true,
      name: { contains: 'gen', mode: 'insensitive' },
    };
    expect(prisma.consentFormTemplate.findMany).toHaveBeenCalledWith({
      where,
      skip: 5,
      take: 5,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    expect(prisma.consentFormTemplate.count).toHaveBeenCalledWith({ where });
    expect(res).toEqual({ data: [row], total: 1, page: 2, limit: 5 });
  });

  it('updates only the sent fields and refuses blank content', async () => {
    await service.update('tpl-1', 't1', { isActive: false }, 'p2');
    expect(prisma.consentFormTemplate.update).toHaveBeenCalledWith({
      where: { id: 'tpl-1' },
      data: { isActive: false, updatedBy: 'p2' },
    });
    await expect(
      service.update('tpl-1', 't1', { content: '<p> </p>' }),
    ).rejects.toBeInstanceOf(ConsentFormTemplateContentEmptyException);
  });

  it('soft-deletes after checking the tenant', async () => {
    await service.remove('tpl-1', 't1');
    expect(prisma.consentFormTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'tpl-1', tenantId: 't1', deletedAt: null },
    });
    expect(prisma.consentFormTemplate.update).toHaveBeenCalledWith({
      where: { id: 'tpl-1' },
      data: { deletedAt: expect.any(Date) as unknown },
    });
  });
});
