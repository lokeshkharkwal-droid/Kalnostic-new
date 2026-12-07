import {
  CommunicationStatus,
  MessagingChannel,
  RecipientType,
} from '@prisma/client';
import { CommunicationService } from './communication.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ExchangeClient } from './exchange/exchange.client';
import { TemplateService } from '../template/template.service';
import { BranchService } from '../branch/branch.service';
import { NotificationTagsService } from './services/notification-tags.service';
import {
  ORDER_SHARE_IAM_VERBS,
  SHARE_IAM_VERBS,
} from './entities/communication-log.entity';

/**
 * The Communication page's channel cards and log table are counted / paged in the
 * database over EVERY row. Regression for the "counts break at 100" bug: the page
 * used to load the newest 100 rows and count them in the browser, so past 100 a
 * new SMS pushed an old Email out of the window (SMS +1, Email −1) or an old SMS
 * (SMS unchanged).
 */
const build = (prisma: Record<string, unknown>) =>
  new CommunicationService(
    prisma as unknown as PrismaService,
    {} as unknown as ExchangeClient,
    {} as unknown as TemplateService,
    {} as unknown as BranchService,
    {} as unknown as NotificationTagsService,
  );

describe('CommunicationService.summarize — channel cards', () => {
  const groupBy = jest.fn();
  const notificationCount = jest.fn();
  let service: CommunicationService;

  const group = (
    channel: MessagingChannel,
    status: CommunicationStatus,
    n: number,
  ) => ({ channel, status, _count: { _all: n } });

  beforeEach(() => {
    jest.clearAllMocks();
    service = build({
      communicationLog: { groupBy },
      notification: { count: notificationCount },
    });
  });

  it('counts every row of each channel separately, far past 100', async () => {
    groupBy.mockResolvedValue([
      group(MessagingChannel.SMS, CommunicationStatus.PENDING, 1450),
      group(MessagingChannel.SMS, CommunicationStatus.SENT, 50),
      group(MessagingChannel.SMS, CommunicationStatus.FAILED, 7),
      group(MessagingChannel.SMS, CommunicationStatus.CANCELLED, 2),
      group(MessagingChannel.EMAIL, CommunicationStatus.SENT, 201),
      group(MessagingChannel.WHATSAPP, CommunicationStatus.PENDING, 100),
      group(MessagingChannel.WHATSAPP, CommunicationStatus.SENT, 400),
      group(MessagingChannel.WHATSAPP, CommunicationStatus.FAILED, 1),
    ]);
    notificationCount.mockResolvedValue(1001);

    const res = await service.summarize('t-1');

    expect(res).toEqual({
      SMS: { total: 1509, sent: 50, queued: 1450, failed: 9 },
      EMAIL: { total: 201, sent: 201, queued: 0, failed: 0 },
      WHATSAPP: { total: 501, sent: 400, queued: 100, failed: 1 },
      IN_APP: { total: 1001, sent: 1001, queued: 0, failed: 0 },
    });
  });

  it('reads the whole tenant (no take / skip) and only live rows', async () => {
    groupBy.mockResolvedValue([]);
    notificationCount.mockResolvedValue(0);

    await service.summarize('t-1');

    expect(groupBy).toHaveBeenCalledWith({
      by: ['channel', 'status'],
      where: { tenantId: 't-1', deletedAt: null },
      _count: { _all: true },
    });
    const args = (groupBy.mock.calls as [Record<string, unknown>][])[0]![0];
    expect(args).not.toHaveProperty('take');
    expect(args).not.toHaveProperty('skip');
  });

  it('In-App counts every Share & Inform in-app share (Order Console + Billings + …)', async () => {
    groupBy.mockResolvedValue([]);
    notificationCount.mockResolvedValue(3);

    await service.summarize('t-1');

    expect(notificationCount).toHaveBeenCalledWith({
      where: {
        tenantId: 't-1',
        verb: { in: [...SHARE_IAM_VERBS] },
        deletedAt: null,
      },
    });
    expect(SHARE_IAM_VERBS).toEqual([
      'lab_report_shared',
      ORDER_SHARE_IAM_VERBS.bill,
      ORDER_SHARE_IAM_VERBS.quote,
      ORDER_SHARE_IAM_VERBS.appointment,
      ORDER_SHARE_IAM_VERBS.trf,
    ]);
  });

  it('no messages: every card is zero (no undefined)', async () => {
    groupBy.mockResolvedValue([]);
    notificationCount.mockResolvedValue(0);
    const zero = { total: 0, sent: 0, queued: 0, failed: 0 };
    expect(await service.summarize('t-1')).toEqual({
      EMAIL: zero,
      SMS: zero,
      WHATSAPP: zero,
      IN_APP: zero,
    });
  });

  it('ignores non-deliverable channels (never queued, but never mis-bucketed)', async () => {
    groupBy.mockResolvedValue([
      group(MessagingChannel.TEMPLATE, CommunicationStatus.SENT, 5),
      group(MessagingChannel.IAM, CommunicationStatus.SENT, 5),
      group(MessagingChannel.EMAIL, CommunicationStatus.SENT, 1),
    ]);
    notificationCount.mockResolvedValue(0);
    const res = await service.summarize('t-1');
    expect(res.EMAIL.total).toBe(1);
    expect(res.SMS.total).toBe(0);
    expect(res.WHATSAPP.total).toBe(0);
  });
});

describe('CommunicationService.findAllForTenant — server-side log table', () => {
  const findMany = jest.fn();
  const count = jest.fn();
  let service: CommunicationService;

  beforeEach(() => {
    jest.clearAllMocks();
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    service = build({ communicationLog: { findMany, count } });
  });

  const lastArgs = () =>
    (findMany.mock.calls as [{ where: object; orderBy: unknown }][])[0]![0];
  const lastWhere = () => lastArgs().where as Record<string, unknown>;

  it('pages in the database and returns the full total (beyond 100)', async () => {
    count.mockResolvedValue(1234);
    const res = await service.findAllForTenant('t-1', { page: 13, limit: 10 });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 't-1', deletedAt: null },
        skip: 120,
        take: 10,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    expect(count).toHaveBeenCalledWith({
      where: { tenantId: 't-1', deletedAt: null },
    });
    expect(res).toEqual({ data: [], total: 1234, page: 13, limit: 10 });
  });

  it('Sent → SENT; Failed → FAILED or CANCELLED', async () => {
    await service.findAllForTenant('t-1', { state: 'SENT' });
    expect(lastWhere().AND).toEqual([{ status: CommunicationStatus.SENT }]);

    findMany.mockClear();
    await service.findAllForTenant('t-1', { state: 'FAILED' });
    expect(lastWhere().AND).toEqual([
      {
        status: {
          in: [CommunicationStatus.FAILED, CommunicationStatus.CANCELLED],
        },
      },
    ]);
  });

  it('Queued = PENDING and due; Scheduled = PENDING with a future time', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-04T10:00:00Z'));
    try {
      const now = new Date('2026-12-04T10:00:00Z');
      await service.findAllForTenant('t-1', { state: 'QUEUED' });
      expect(lastWhere().AND).toEqual([
        {
          status: CommunicationStatus.PENDING,
          OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
        },
      ]);

      findMany.mockClear();
      await service.findAllForTenant('t-1', { state: 'SCHEDULED' });
      expect(lastWhere().AND).toEqual([
        { status: CommunicationStatus.PENDING, scheduledAt: { gt: now } },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('search covers name, address, subject AND body; dates use sentAt ?? createdAt', async () => {
    await service.findAllForTenant('t-1', {
      search: '  ravi ',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T23:59:59.999Z',
      channel: MessagingChannel.SMS,
      recipientType: RecipientType.PATIENT,
    });
    const range = {
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lte: new Date('2026-12-02T23:59:59.999Z'),
    };
    expect(lastWhere()).toEqual({
      tenantId: 't-1',
      deletedAt: null,
      channel: MessagingChannel.SMS,
      recipientType: RecipientType.PATIENT,
      AND: [
        {
          OR: [
            { recipientName: { contains: 'ravi', mode: 'insensitive' } },
            { toAddress: { contains: 'ravi', mode: 'insensitive' } },
            { subject: { contains: 'ravi', mode: 'insensitive' } },
            { body: { contains: 'ravi', mode: 'insensitive' } },
          ],
        },
        { OR: [{ sentAt: range }, { sentAt: null, createdAt: range }] },
      ],
    });
  });

  it('sorts in the database with a stable id tie-break', async () => {
    await service.findAllForTenant('t-1', {
      sortBy: 'channel',
      sortOrder: 'asc',
    });
    expect(lastArgs().orderBy).toEqual([
      { channel: 'asc' },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);

    findMany.mockClear();
    await service.findAllForTenant('t-1', {
      sortBy: 'recipientName',
      sortOrder: 'desc',
    });
    expect(lastArgs().orderBy).toEqual([
      { recipientName: { sort: 'desc', nulls: 'last' } },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);

    findMany.mockClear();
    await service.findAllForTenant('t-1', { sortOrder: 'asc' });
    expect(lastArgs().orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
  });
});
