import { MessagingChannel } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ExchangeClient,
  ExchangeNotificationItemsResponse,
} from '../communication/exchange/exchange.client';
import { ExchangeRegistrationService } from '../communication/exchange/exchange-registration.service';
import { ExchangeTenantIdMissingException } from '../communication/exchange/exceptions/exchange-registration.exceptions';
import {
  MATCH_TOLERANCE_MS,
  MessagingReportService,
  gatewayDaysAround,
  isGatewayItem,
  legacyDateRange,
  normaliseGatewayTimestamp,
  recipientKey,
} from './messaging-report.service';
import {
  MessageNotFoundException,
  MessagingGatewayNotConfiguredException,
  MessagingGatewayUnavailableException,
  MessagingReportInvalidDateRangeException,
  MessagingTenantNotRegisteredException,
} from './exceptions/messaging-report.exceptions';

/**
 * The reports read the Exchange gateway (same source as the legacy
 * `subscription/business/whatsAppReport` / `smsReport` screens). The fixture
 * rows follow the legacy contract: `context_id` = recipient, `n_status` code,
 * provider `status`, naive IST timestamps, and a JSON `response` column.
 */
describe('MessagingReportService', () => {
  const TENANT = 'tenant-uuid';
  const EXCHANGE_TENANT_ID = 4321;
  const peer = { tenantId: String(EXCHANGE_TENANT_ID), tenantInfo: 'Lab' };

  // Real isReportOk / isConfigured logic on a mocked transport.
  const realClient = new ExchangeClient({
    get: () => undefined,
  } as unknown as ConfigService);

  let exchange: {
    isConfigured: jest.Mock;
    isReportOk: (r: Parameters<ExchangeClient['isReportOk']>[0]) => boolean;
    listNotificationItems: jest.Mock;
    getNotificationItemDetail: jest.Mock;
  };
  let resolvePeer: jest.Mock;
  let findMany: jest.Mock;
  let service: MessagingReportService;

  const legacyWhatsappRow = {
    id: 51234,
    context_id: '919800000001',
    n_status: 200,
    status: 'Pending',
    created_at: '2026-11-21 20:55:00',
    updated_at: '2026-11-21 20:56:30',
    response: JSON.stringify({
      template_id: 'Lab create order, Inform Patient',
      msg: 'Dear Patient, your order is booked.',
    }),
  };

  const itemsResponse = (
    rows: unknown[],
    extra: Partial<ExchangeNotificationItemsResponse> = {},
  ): ExchangeNotificationItemsResponse =>
    ({
      s: '200',
      data: { data: rows, total: 1563, per_page: 50, current_page: 1 },
      ...extra,
    }) as ExchangeNotificationItemsResponse;

  beforeEach(() => {
    exchange = {
      isConfigured: jest.fn().mockReturnValue(true),
      isReportOk: (r) => realClient.isReportOk(r),
      listNotificationItems: jest.fn(),
      getNotificationItemDetail: jest.fn(),
    };
    resolvePeer = jest
      .fn()
      .mockResolvedValue({ exchangeTenantId: EXCHANGE_TENANT_ID, peer });
    findMany = jest.fn().mockResolvedValue([]);
    service = new MessagingReportService(
      { communicationLog: { findMany } } as unknown as PrismaService,
      exchange as unknown as ExchangeClient,
      { resolvePeer } as unknown as ExchangeRegistrationService,
    );
  });

  describe('list', () => {
    it('asks the gateway for whole local days of the caller’s own tenant', async () => {
      exchange.listNotificationItems.mockResolvedValue(itemsResponse([]));
      await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-01-01',
        dateTo: '2026-11-23',
        page: 3,
        status: 'failed',
      });
      expect(resolvePeer).toHaveBeenCalledWith(TENANT);
      expect(exchange.listNotificationItems).toHaveBeenCalledWith(peer, {
        contextType: 'whatsapp',
        page: 3,
        periodFrom: '2026-01-01 00:00:00',
        periodTo: '2026-11-23 23:59:59',
        dateRange: '1 Jan 2026 - 23 Nov 2026',
        status: 'failed',
      });
    });

    it('defaults to page 1 and sends no status for All; one day is one legacy date', async () => {
      exchange.listNotificationItems.mockResolvedValue(itemsResponse([]));
      await service.list(TENANT, 'sms', {
        dateFrom: '2026-11-21',
        dateTo: '2026-11-21',
      });
      expect(exchange.listNotificationItems).toHaveBeenCalledWith(
        peer,
        expect.objectContaining({
          contextType: 'sms',
          page: 1,
          periodFrom: '2026-11-21 00:00:00',
          periodTo: '2026-11-21 23:59:59',
          dateRange: '21 Nov 2026',
          status: undefined,
        }),
      );
    });

    it('maps a legacy WhatsApp row and lifts total / page size', async () => {
      exchange.listNotificationItems.mockResolvedValue(
        itemsResponse([legacyWhatsappRow]),
      );
      const page = await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-11-21',
        dateTo: '2026-11-21',
        page: 1,
      });
      expect(page).toEqual({
        data: [
          {
            id: 51234,
            to: '919800000001',
            template: 'Lab create order, Inform Patient',
            notificationStatus: 'Success',
            deliveryStatus: 'Pending',
            smsParts: null,
            createdAt: '2026-11-21T15:25:00.000Z',
            updatedAt: '2026-11-21T15:26:30.000Z',
          },
        ],
        total: 1563,
        page: 1,
        limit: 50,
      });
      expect(page).not.toHaveProperty('smsPartsCount');
    });

    it('maps every n_status code and keeps unknown ones raw', async () => {
      exchange.listNotificationItems.mockResolvedValue(
        itemsResponse(
          ['100', 200, '300', 400, 999, null].map((n, i) => ({
            ...legacyWhatsappRow,
            id: i + 1,
            n_status: n,
          })),
        ),
      );
      const page = await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-11-21',
        dateTo: '2026-11-21',
      });
      expect(page.data.map((r) => r.notificationStatus)).toEqual([
        'Pending',
        'Success',
        'Retry',
        'Error',
        '999',
        null,
      ]);
    });

    it('SMS: parts per row and the filtered parts total (top level or under data)', async () => {
      const smsRow = (id: number, part: unknown, status = 'Undelivered') => ({
        id,
        context_id: '919800000002',
        n_status: 200,
        status,
        created_at: '2026-11-18 09:45:00',
        updated_at: '2026-11-18 09:45:00',
        response: JSON.stringify({ msg: 'Hi', response: { part } }),
      });
      exchange.listNotificationItems.mockResolvedValueOnce(
        itemsResponse(
          [smsRow(1, 3), smsRow(2, '2', 'NOT-SENT'), smsRow(3, undefined)],
          { contextPartCount: { sms_count: 559 } },
        ),
      );
      const top = await service.list(TENANT, 'sms', {
        dateFrom: '2026-01-01',
        dateTo: '2026-11-23',
      });
      expect(top.data.map((r) => r.smsParts)).toEqual([3, 2, null]);
      expect(top.data.map((r) => r.deliveryStatus)).toEqual([
        'Undelivered',
        'NOT-SENT',
        'Undelivered',
      ]);
      expect(top.data.every((r) => r.template === null)).toBe(true);
      expect(top.smsPartsCount).toBe(559);

      exchange.listNotificationItems.mockResolvedValueOnce({
        s: 200,
        data: {
          data: [],
          total: '0',
          per_page: '50',
          contextPartCount: { sms_count: '0' },
        },
      });
      const nested = await service.list(TENANT, 'sms', {
        dateFrom: '2026-01-01',
        dateTo: '2026-01-01',
      });
      expect(nested).toEqual({
        data: [],
        total: 0,
        page: 1,
        limit: 50,
        smsPartsCount: 0,
      });

      exchange.listNotificationItems.mockResolvedValueOnce(itemsResponse([]));
      const missing = await service.list(TENANT, 'sms', {
        dateFrom: '2026-01-01',
        dateTo: '2026-01-01',
      });
      expect(missing.smsPartsCount).toBeNull();
    });

    it('a bad response JSON never breaks the row', async () => {
      exchange.listNotificationItems.mockResolvedValue(
        itemsResponse([{ ...legacyWhatsappRow, response: '{not json' }]),
      );
      const page = await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-11-21',
        dateTo: '2026-11-21',
      });
      expect(page.data[0]).toMatchObject({ template: null, smsParts: null });
    });

    it('falls back to the local log for a non-phone recipient and a feature label', async () => {
      const logId = '6f2c8a0e-6a3e-4f5e-9d61-0f6d7f0a1b2c';
      exchange.listNotificationItems.mockResolvedValue(
        itemsResponse([
          {
            id: 77,
            context_id: logId,
            n_status: 200,
            status: 'delivered',
            created_at: '2026-11-22 10:00:00',
            updated_at: '2026-11-22 10:01:00',
            response: JSON.stringify({ template_id: '0' }),
          },
        ]),
      );
      findMany.mockResolvedValue([
        {
          exchangeId: '77',
          toAddress: '+919800000003',
          feature: 'lab_report_as_attachment',
          body: 'Your report is attached.',
        },
      ]);
      const page = await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-11-22',
        dateTo: '2026-11-22',
      });
      expect(findMany).toHaveBeenCalledWith({
        where: {
          tenantId: TENANT,
          channel: MessagingChannel.WHATSAPP,
          exchangeId: { in: ['77'] },
          deletedAt: null,
        },
        select: {
          exchangeId: true,
          toAddress: true,
          feature: true,
          body: true,
        },
      });
      expect(page.data[0]).toMatchObject({
        to: '+919800000003',
        template: 'Lab Report as Attachment',
      });
    });

    it('skips the local lookup when the page is empty', async () => {
      exchange.listNotificationItems.mockResolvedValue(itemsResponse([]));
      await service.list(TENANT, 'whatsapp', {
        dateFrom: '2026-11-22',
        dateTo: '2026-11-22',
      });
      expect(findMany).not.toHaveBeenCalled();
    });

    it('rejects a reversed range before calling the gateway', async () => {
      await expect(
        service.list(TENANT, 'whatsapp', {
          dateFrom: '2026-11-23',
          dateTo: '2026-11-01',
        }),
      ).rejects.toBeInstanceOf(MessagingReportInvalidDateRangeException);
      expect(exchange.listNotificationItems).not.toHaveBeenCalled();
    });

    it('503 when the gateway is not configured', async () => {
      exchange.isConfigured.mockReturnValue(false);
      await expect(
        service.list(TENANT, 'sms', {
          dateFrom: '2026-11-23',
          dateTo: '2026-11-23',
        }),
      ).rejects.toBeInstanceOf(MessagingGatewayNotConfiguredException);
      expect(resolvePeer).not.toHaveBeenCalled();
    });

    it('propagates a missing Exchange id', async () => {
      resolvePeer.mockRejectedValue(
        new ExchangeTenantIdMissingException(TENANT),
      );
      await expect(
        service.list(TENANT, 'whatsapp', {
          dateFrom: '2026-11-23',
          dateTo: '2026-11-23',
        }),
      ).rejects.toBeInstanceOf(ExchangeTenantIdMissingException);
    });

    it.each([
      ['no answer', null],
      ['an error status', { s: '500', m: 'boom' }],
    ])('502 when the gateway gives %s', async (_label, response) => {
      exchange.listNotificationItems.mockResolvedValue(response);
      await expect(
        service.list(TENANT, 'whatsapp', {
          dateFrom: '2026-11-23',
          dateTo: '2026-11-23',
        }),
      ).rejects.toBeInstanceOf(MessagingGatewayUnavailableException);
    });
  });

  describe('tenant not registered with the gateway', () => {
    const notFound = { s: '403', m: 'client not found!' };

    it('list → 409 MESSAGING_TENANT_NOT_REGISTERED, not a generic 502', async () => {
      exchange.listNotificationItems.mockResolvedValue(notFound);
      await expect(
        service.list(TENANT, 'whatsapp', {
          dateFrom: '2026-11-23',
          dateTo: '2026-11-23',
        }),
      ).rejects.toBeInstanceOf(MessagingTenantNotRegisteredException);
    });

    it('detail → the same', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue(notFound);
      await expect(service.detail(TENANT, 'sms', 1)).rejects.toBeInstanceOf(
        MessagingTenantNotRegisteredException,
      );
    });
  });

  describe('detail', () => {
    it('returns recipient, created time and the message', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue({
        s: '200',
        data: { ...legacyWhatsappRow, peer_tenant_id: EXCHANGE_TENANT_ID },
      });
      await expect(service.detail(TENANT, 'whatsapp', 51234)).resolves.toEqual({
        id: 51234,
        to: '919800000001',
        createdAt: '2026-11-21T15:25:00.000Z',
        message: 'Dear Patient, your order is booked.',
      });
      expect(exchange.getNotificationItemDetail).toHaveBeenCalledWith(
        peer,
        51234,
      );
    });

    it('falls back to the local log body when the gateway has no message', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue({
        s: '200',
        data: { ...legacyWhatsappRow, response: null },
      });
      findMany.mockResolvedValue([
        {
          exchangeId: '51234',
          toAddress: '919800000001',
          feature: null,
          body: 'Local body',
        },
      ]);
      const detail = await service.detail(TENANT, 'whatsapp', 51234);
      expect(detail.message).toBe('Local body');
    });

    it('404 for a message owned by another tenant', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue({
        s: '200',
        data: { ...legacyWhatsappRow, peer_tenant_id: 9999 },
      });
      await expect(
        service.detail(TENANT, 'whatsapp', 51234),
      ).rejects.toBeInstanceOf(MessageNotFoundException);
    });

    it('404 for a message of the other channel', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue({
        s: '200',
        data: { ...legacyWhatsappRow, context_type: 'sms' },
      });
      await expect(
        service.detail(TENANT, 'whatsapp', 51234),
      ).rejects.toBeInstanceOf(MessageNotFoundException);
    });

    it('a non-channel context_type (e.g. communication_log) is not treated as a mismatch', async () => {
      exchange.getNotificationItemDetail.mockResolvedValue({
        s: '200',
        data: { ...legacyWhatsappRow, context_type: 'communication_log' },
      });
      await expect(
        service.detail(TENANT, 'whatsapp', 51234),
      ).resolves.toMatchObject({ id: 51234 });
    });

    it('404 for the empty record the gateway answers an unknown id with (s 200)', async () => {
      // Staging: itemDetail(42588) — a send-request id, not a message id.
      for (const data of [[], {}, { id: 42588 }]) {
        exchange.getNotificationItemDetail.mockResolvedValueOnce({
          s: '200',
          data,
        });
        await expect(
          service.detail(TENANT, 'sms', 42588),
        ).rejects.toBeInstanceOf(MessageNotFoundException);
      }
    });

    it('404 when the gateway does not have it; 502 when it does not answer', async () => {
      exchange.getNotificationItemDetail.mockResolvedValueOnce({
        s: '404',
        data: null,
      });
      await expect(service.detail(TENANT, 'sms', 1)).rejects.toBeInstanceOf(
        MessageNotFoundException,
      );
      exchange.getNotificationItemDetail.mockResolvedValueOnce(null);
      await expect(service.detail(TENANT, 'sms', 1)).rejects.toBeInstanceOf(
        MessagingGatewayUnavailableException,
      );
    });
  });

  describe('deliveryForLogs (Communication log columns)', () => {
    const CREATED = new Date('2026-12-02T10:54:43.086Z');
    const UPDATED = new Date('2026-12-02T10:55:01.950Z');
    const SENT = new Date('2026-12-02T10:55:01.912Z');
    const BODY = 'Dear Patient, your report is ready.';
    /** UTC instant → the gateway's naive IST wall clock (`YYYY-MM-DD HH:mm:ss`). */
    const ist = (utc: string | number): string =>
      new Date(new Date(utc).getTime() + 330 * 60_000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');
    const log = (over: Record<string, unknown>) => ({
      channel: MessagingChannel.SMS,
      status: 'SENT',
      retry: 0,
      feature: 'console_lab_report_as_attachment',
      exchangeId: '42588',
      toAddress: '+919898989898',
      body: BODY,
      sentAt: SENT,
      createdAt: CREATED,
      updatedAt: UPDATED,
      ...over,
    });
    /** A gateway message as `/notifications/items` lists it (staging shape). */
    const item = (over: Record<string, unknown>) => ({
      id: 28959,
      peer_tenant_id: EXCHANGE_TENANT_ID,
      context_type: 'sms',
      context_id: '919898989898',
      n_status: 200,
      status: 'pending',
      created_at: ist('2026-12-02T10:55:02.000Z'),
      updated_at: ist('2026-12-02T10:55:02.000Z'),
      response: JSON.stringify({
        template_id: 'PLACEHOLDER_DLT_TEMPLATE_ID',
        msg: BODY,
        response: { part: 1 },
      }),
      ...over,
    });
    /** Serve `/notifications/items` from `channel|YYYY-MM-DD` → messages (newest first). */
    const gatewayList = (
      byChannelDay: Record<string, unknown[]>,
      perPage = 50,
    ) =>
      exchange.listNotificationItems.mockImplementation(
        (
          _peer: unknown,
          f: { contextType: string; page: number; periodFrom: string },
        ) => {
          const all =
            byChannelDay[`${f.contextType}|${f.periodFrom.slice(0, 10)}`] ?? [];
          return Promise.resolve({
            s: '200',
            data: {
              data: all.slice((f.page - 1) * perPage, f.page * perPage),
              total: all.length,
              per_page: perPage,
              current_page: f.page,
            },
          });
        },
      );

    it('matches a log to its gateway message by recipient + send time — exchange_id is the send-request id, not the message id', async () => {
      // Staging, 2026-12-02: logs 42588 (SMS) / 42589 (WhatsApp) are messages 28959 / 28960.
      findMany.mockResolvedValue([
        log({ id: 'sms-1' }),
        log({
          id: 'wa-1',
          channel: MessagingChannel.WHATSAPP,
          exchangeId: '42589',
          toAddress: '+919988006633',
          sentAt: new Date('2026-12-02T10:55:02.232Z'),
        }),
      ]);
      gatewayList({
        'sms|2026-12-02': [item({})],
        'whatsapp|2026-12-02': [
          item({
            id: 28960,
            context_type: 'whatsapp',
            context_id: '919988006633',
            status: 'read',
            updated_at: ist('2026-12-02T10:55:05.000Z'),
            response: JSON.stringify({
              template_id: 'send_report_as_attachment',
              msg: BODY,
            }),
          }),
        ],
      });

      const rows = await service.deliveryForLogs(TENANT, ['sms-1', 'wa-1']);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: TENANT,
            id: { in: ['sms-1', 'wa-1'] },
            deletedAt: null,
          },
        }),
      );
      // The same list the SMS / WhatsApp reports read, for the day of the send.
      expect(exchange.listNotificationItems).toHaveBeenCalledWith(peer, {
        contextType: 'sms',
        page: 1,
        periodFrom: '2026-12-02 00:00:00',
        periodTo: '2026-12-02 23:59:59',
        dateRange: '2 Dec 2026',
      });
      expect(exchange.getNotificationItemDetail).not.toHaveBeenCalled();
      expect(rows).toEqual([
        {
          id: 'sms-1',
          source: 'gateway',
          // The log's own event, not the gateway's DLT placeholder.
          template: 'Console — Lab Report as Attachment',
          notificationStatus: 'Success',
          deliveryStatus: 'pending',
          smsParts: 1,
          createdAt: '2026-12-02T10:55:02.000Z',
          updatedAt: '2026-12-02T10:55:02.000Z',
        },
        {
          id: 'wa-1',
          source: 'gateway',
          template: 'Console — Lab Report as Attachment',
          notificationStatus: 'Success',
          deliveryStatus: 'read',
          smsParts: null,
          createdAt: '2026-12-02T10:55:02.000Z',
          updatedAt: '2026-12-02T10:55:05.000Z',
        },
      ]);
    });

    it('reads every gateway status as the reports do: n_status label, raw provider status, SMS parts', async () => {
      const cases: [number | string, string, number | null, string][] = [
        [100, 'pending', 1, 'Pending'],
        [200, 'sent', 2, 'Success'],
        [200, 'delivered', 3, 'Success'],
        [300, 'Undelivered', 1, 'Retry'],
        [400, 'NOT-SENT', 2, 'Error'],
        [400, 'failed', null, 'Error'],
        ['500', 'queued', 1, '500'],
      ];
      findMany.mockResolvedValue(
        cases.map((_c, i) =>
          log({ id: `s${i}`, toAddress: `+91900000000${i}` }),
        ),
      );
      gatewayList({
        'sms|2026-12-02': cases.map(([n, status, part], i) =>
          item({
            id: 100 + i,
            context_id: `91900000000${i}`,
            n_status: n,
            status,
            response: JSON.stringify({
              msg: BODY,
              ...(part == null ? {} : { response: { part } }),
            }),
          }),
        ),
      });
      const rows = await service.deliveryForLogs(
        TENANT,
        cases.map((_c, i) => `s${i}`),
      );
      expect(
        rows.map((r) => [r.notificationStatus, r.deliveryStatus, r.smsParts]),
      ).toEqual(cases.map(([, status, part, label]) => [label, status, part]));
    });

    it('two sends to one number in the same second get one message each — body first, then time', async () => {
      findMany.mockResolvedValue([
        log({ id: 'a', body: 'Message A' }),
        log({
          id: 'b',
          body: 'Message B',
          sentAt: new Date(SENT.getTime() + 300),
        }),
        log({
          id: 'c',
          body: 'Same',
          sentAt: new Date('2026-12-02T11:00:00.100Z'),
        }),
        log({
          id: 'd',
          body: 'Same',
          sentAt: new Date('2026-12-02T11:00:00.900Z'),
        }),
      ]);
      const msg = (m: string) =>
        JSON.stringify({ msg: m, response: { part: 1 } });
      gatewayList({
        'sms|2026-12-02': [
          // B's message is the closer one in time to A — the body still decides.
          item({
            id: 2,
            response: msg('Message B'),
            created_at: ist('2026-12-02T10:55:01.000Z'),
          }),
          item({
            id: 1,
            response: msg('Message A'),
            created_at: ist('2026-12-02T10:55:03.000Z'),
          }),
          item({
            id: 4,
            response: msg('Same'),
            created_at: ist('2026-12-02T11:00:01.000Z'),
          }),
          item({
            id: 3,
            response: msg('Same'),
            created_at: ist('2026-12-02T11:00:00.000Z'),
          }),
        ].map((x) => ({ ...x, status: `item-${x.id}` })),
      });
      const rows = await service.deliveryForLogs(TENANT, ['a', 'b', 'c', 'd']);
      expect(rows.map((r) => [r.id, r.deliveryStatus])).toEqual([
        ['a', 'item-1'],
        ['b', 'item-2'],
        ['c', 'item-3'],
        ['d', 'item-4'],
      ]);
    });

    it('never pairs a message with another recipient or one sent outside the tolerance', async () => {
      findMany.mockResolvedValue([
        log({ id: 'other-number' }),
        log({ id: 'too-late', toAddress: '9898900000' }),
      ]);
      gatewayList({
        'sms|2026-12-02': [
          item({ id: 1, context_id: '919811111111' }),
          item({
            id: 2,
            context_id: '919898900000',
            created_at: ist(SENT.getTime() + MATCH_TOLERANCE_MS + 1000),
          }),
        ],
      });
      const rows = await service.deliveryForLogs(TENANT, [
        'other-number',
        'too-late',
      ]);
      expect(rows.map((r) => [r.id, r.source, r.notificationStatus])).toEqual([
        ['other-number', 'local', 'Success'],
        ['too-late', 'local', 'Success'],
      ]);
    });

    it('a send near midnight (IST) also reads the next day', async () => {
      const lateSend = new Date('2026-12-02T18:29:30.000Z'); // 23:59:30 IST
      findMany.mockResolvedValue([log({ id: 'late', sentAt: lateSend })]);
      gatewayList({
        'sms|2026-12-03': [item({ id: 9, created_at: '2026-12-03 00:00:40' })],
      });
      const [row] = await service.deliveryForLogs(TENANT, ['late']);
      expect(row).toMatchObject({
        source: 'gateway',
        notificationStatus: 'Success',
      });
      const days = exchange.listNotificationItems.mock.calls.map(
        (c: [unknown, { periodFrom: string }]) => c[1].periodFrom.slice(0, 10),
      );
      expect(days.sort()).toEqual(['2026-12-02', '2026-12-03']);
    });

    it('Email logs read the gateway’s email messages (context_type email), matched on the address', async () => {
      findMany.mockResolvedValue([
        log({
          id: 'mail',
          channel: MessagingChannel.EMAIL,
          toAddress: 'Patient@Example.com',
          exchangeId: '42587',
        }),
      ]);
      gatewayList({
        'email|2026-12-02': [
          item({
            id: 77,
            context_type: 'email',
            context_id: 'patient@example.com',
            status: 'delivered',
          }),
        ],
      });
      const [row] = await service.deliveryForLogs(TENANT, ['mail']);
      expect(row).toMatchObject({
        source: 'gateway',
        notificationStatus: 'Success',
        deliveryStatus: 'delivered',
        smsParts: null, // parts are SMS-only
      });
      expect(exchange.listNotificationItems).toHaveBeenCalledWith(
        peer,
        expect.objectContaining({ contextType: 'email' }),
      );
    });

    it('an empty record, another tenant’s or another channel’s message is never a match', async () => {
      findMany.mockResolvedValue([log({ id: 's' })]);
      gatewayList({
        'sms|2026-12-02': [
          [],
          {},
          { id: 5 },
          item({ id: 6, peer_tenant_id: 9999 }),
          item({ id: 7, context_type: 'whatsapp' }),
        ],
      });
      const [row] = await service.deliveryForLogs(TENANT, ['s']);
      expect(row).toMatchObject({
        source: 'local',
        notificationStatus: 'Success',
      });
    });

    it('rows that never reached the gateway carry the local queue status, without asking it', async () => {
      findMany.mockResolvedValue([
        log({ id: 'p', status: 'PENDING', exchangeId: null, sentAt: null }),
        log({
          id: 'r',
          status: 'PENDING',
          retry: 1,
          exchangeId: null,
          sentAt: null,
        }),
        log({
          id: 'f',
          status: 'FAILED',
          retry: 3,
          feature: null,
          exchangeId: null,
          sentAt: null,
        }),
        log({
          id: 'c',
          status: 'CANCELLED',
          channel: MessagingChannel.IAM,
          exchangeId: null,
        }),
        log({ id: 'i', channel: MessagingChannel.IAM, exchangeId: '1' }),
      ]);
      const rows = await service.deliveryForLogs(TENANT, [
        'p',
        'r',
        'f',
        'c',
        'i',
      ]);
      expect(rows.map((r) => [r.id, r.source, r.notificationStatus])).toEqual([
        ['p', 'local', 'Pending'],
        ['r', 'local', 'Retry'],
        ['f', 'local', 'Error'],
        ['c', 'local', 'Cancelled'],
        ['i', 'local', 'Success'],
      ]);
      expect(rows[0]).toEqual({
        id: 'p',
        source: 'local',
        template: 'Console — Lab Report as Attachment',
        notificationStatus: 'Pending',
        deliveryStatus: null,
        smsParts: null,
        createdAt: CREATED.toISOString(),
        updatedAt: UPDATED.toISOString(),
      });
      expect(rows[2]!.template).toBeNull();
      expect(resolvePeer).not.toHaveBeenCalled();
      expect(exchange.listNotificationItems).not.toHaveBeenCalled();
    });

    it('a sent row the gateway has no message for (older sends) shows the local Success', async () => {
      findMany.mockResolvedValue([
        log({ id: 'old', sentAt: new Date('2026-09-01T09:43:00.000Z') }),
      ]);
      gatewayList({});
      await expect(service.deliveryForLogs(TENANT, ['old'])).resolves.toEqual([
        {
          id: 'old',
          source: 'local',
          template: 'Console — Lab Report as Attachment',
          notificationStatus: 'Success',
          deliveryStatus: null,
          smsParts: null,
          createdAt: CREATED.toISOString(),
          updatedAt: UPDATED.toISOString(),
        },
      ]);
    });

    it('a refused, silent or failing gateway leaves only that channel-day on local values', async () => {
      findMany.mockResolvedValue([
        log({ id: 'sms' }),
        log({
          id: 'wa',
          channel: MessagingChannel.WHATSAPP,
          toAddress: '+919988006633',
        }),
        log({
          id: 'mail',
          channel: MessagingChannel.EMAIL,
          toAddress: 'a@b.co',
        }),
        log({ id: 'sms-ok', sentAt: new Date('2026-12-04T09:00:00.000Z') }),
      ]);
      exchange.listNotificationItems.mockImplementation(
        (_p: unknown, f: { contextType: string; periodFrom: string }) => {
          if (f.periodFrom.startsWith('2026-12-04')) {
            return Promise.resolve({
              s: '200',
              data: {
                data: [
                  item({ id: 1, created_at: ist('2026-12-04T09:00:00.500Z') }),
                ],
                total: 1,
                per_page: 50,
              },
            });
          }
          if (f.contextType === 'sms')
            return Promise.resolve({ s: '403', m: 'client not found!' });
          if (f.contextType === 'whatsapp') return Promise.resolve(null);
          return Promise.reject(new Error('socket hang up'));
        },
      );
      const rows = await service.deliveryForLogs(TENANT, [
        'sms',
        'wa',
        'mail',
        'sms-ok',
      ]);
      expect(rows.map((r) => [r.id, r.source])).toEqual([
        ['sms', 'local'],
        ['wa', 'local'],
        ['mail', 'local'],
        ['sms-ok', 'gateway'],
      ]);
    });

    it('pages until the list passes the earliest send, and never past the page cap', async () => {
      findMany.mockResolvedValue([
        log({ id: 's', sentAt: new Date('2026-12-02T06:00:00.000Z') }),
      ]);
      // Newest first, one message a minute from 18:00Z down; the match sits on page 4 of 2-per-page.
      const minute = 60_000;
      const start = new Date('2026-12-02T06:06:00.000Z').getTime();
      const day = Array.from({ length: 40 }, (_v, i) =>
        item({
          id: 1000 - i,
          context_id: i === 6 ? '919898989898' : `9190000${1000 + i}`,
          created_at: ist(start - i * minute),
        }),
      );
      gatewayList({ 'sms|2026-12-02': day }, 2);
      const [row] = await service.deliveryForLogs(TENANT, ['s']);
      expect(row!.source).toBe('gateway');
      // Page 5 holds 05:58 / 05:57 — older than 06:00 − 2 min → stop there.
      expect(exchange.listNotificationItems).toHaveBeenCalledTimes(5);

      exchange.listNotificationItems.mockClear();
      gatewayList(
        {
          'sms|2026-12-02': Array.from({ length: 1000 }, (_v, i) =>
            item({
              id: 5000 - i,
              context_id: `9190000${i}`,
              created_at: ist('2026-12-02T23:00:00.000Z'),
            }),
          ),
        },
        2,
      );
      await service.deliveryForLogs(TENANT, ['s']);
      expect(exchange.listNotificationItems).toHaveBeenCalledTimes(10);
    });

    it('a log with no feature (ad-hoc) shows the gateway template name, never a numeric provider id', async () => {
      findMany.mockResolvedValue([
        log({ id: 'named', feature: null }),
        log({ id: 'numeric', feature: null, toAddress: '+919811111111' }),
      ]);
      gatewayList({
        'sms|2026-12-02': [
          item({
            id: 1,
            response: JSON.stringify({
              template_id: 'Lab create order, Inform Patient',
              msg: BODY,
            }),
          }),
          item({
            id: 2,
            context_id: '919811111111',
            response: JSON.stringify({
              template_id: '1107161234567890',
              msg: BODY,
            }),
          }),
        ],
      });
      const rows = await service.deliveryForLogs(TENANT, ['named', 'numeric']);
      expect(rows.map((r) => r.template)).toEqual([
        'Lab create order, Inform Patient',
        null,
      ]);
    });

    it('a gateway message without timestamps keeps the log’s own', async () => {
      findMany.mockResolvedValue([log({ id: 's' })]);
      // Matched on time, so give it one, then drop updated_at.
      gatewayList({ 'sms|2026-12-02': [item({ updated_at: null })] });
      const [row] = await service.deliveryForLogs(TENANT, ['s']);
      expect(row!.updatedAt).toBe(UPDATED.toISOString());
    });

    it('falls back to local values when the gateway is not configured or the tenant has no Exchange id', async () => {
      findMany.mockResolvedValue([log({ id: 's' })]);
      exchange.isConfigured.mockReturnValue(false);
      await expect(service.deliveryForLogs(TENANT, ['s'])).resolves.toEqual([
        expect.objectContaining({
          id: 's',
          source: 'local',
          notificationStatus: 'Success',
        }),
      ]);
      expect(resolvePeer).not.toHaveBeenCalled();

      exchange.isConfigured.mockReturnValue(true);
      resolvePeer.mockRejectedValueOnce(
        new ExchangeTenantIdMissingException(TENANT),
      );
      await expect(service.deliveryForLogs(TENANT, ['s'])).resolves.toEqual([
        expect.objectContaining({ id: 's', source: 'local' }),
      ]);
      expect(exchange.listNotificationItems).not.toHaveBeenCalled();
    });

    it('keeps the asked order, drops unknown / foreign ids and duplicates, and skips the DB for none', async () => {
      findMany.mockResolvedValue([
        log({ id: 'b', exchangeId: null }),
        log({ id: 'a', exchangeId: null }),
      ]);
      const rows = await service.deliveryForLogs(TENANT, ['a', 'x', 'b', 'a']);
      expect(rows.map((r) => r.id)).toEqual(['a', 'b']);

      findMany.mockClear();
      await expect(service.deliveryForLogs(TENANT, [])).resolves.toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    });
  });

  describe('helpers', () => {
    it('normaliseGatewayTimestamp reads naive strings as IST and keeps zoned ones', () => {
      expect(normaliseGatewayTimestamp('2026-11-21 20:55:00')).toBe(
        '2026-11-21T15:25:00.000Z',
      );
      expect(normaliseGatewayTimestamp('2026-11-21T00:10')).toBe(
        '2026-11-20T18:40:00.000Z',
      );
      expect(normaliseGatewayTimestamp('2026-11-21T15:25:00Z')).toBe(
        '2026-11-21T15:25:00.000Z',
      );
      expect(normaliseGatewayTimestamp('2026-11-21T20:55:00+05:30')).toBe(
        '2026-11-21T15:25:00.000Z',
      );
      expect(normaliseGatewayTimestamp('')).toBeNull();
      expect(normaliseGatewayTimestamp('yesterday')).toBeNull();
      expect(normaliseGatewayTimestamp(null)).toBeNull();
    });

    it('legacyDateRange matches the old screen’s date_range text', () => {
      expect(legacyDateRange('2026-01-01', '2026-11-23')).toBe(
        '1 Jan 2026 - 23 Nov 2026',
      );
      expect(legacyDateRange('2026-10-31', '2026-10-31')).toBe('31 Oct 2026');
    });

    it('recipientKey compares phones on their last 10 digits and emails case-blind', () => {
      expect(recipientKey('sms', '+919898989898')).toBe('9898989898');
      expect(recipientKey('whatsapp', '919898989898')).toBe('9898989898');
      expect(recipientKey('sms', '9898989898')).toBe('9898989898');
      expect(recipientKey('sms', 919898989898)).toBe('9898989898');
      expect(recipientKey('email', ' Patient@Example.COM ')).toBe(
        'patient@example.com',
      );
      expect(recipientKey('sms', '')).toBeNull();
      expect(recipientKey('sms', null)).toBeNull();
      expect(recipientKey('sms', '12')).toBeNull();
    });

    it('gatewayDaysAround gives the IST day, and both days near midnight', () => {
      expect(gatewayDaysAround(Date.parse('2026-12-02T10:55:01Z'))).toEqual([
        '2026-12-02',
      ]);
      // 23:59:30 IST
      expect(gatewayDaysAround(Date.parse('2026-12-02T18:29:30Z'))).toEqual([
        '2026-12-02',
        '2026-12-03',
      ]);
      // 00:00:30 IST
      expect(gatewayDaysAround(Date.parse('2026-12-02T18:30:30Z'))).toEqual([
        '2026-12-02',
        '2026-12-03',
      ]);
    });

    it('isGatewayItem rejects the empty records the gateway answers unknown ids with', () => {
      expect(isGatewayItem([])).toBe(false);
      expect(isGatewayItem({})).toBe(false);
      expect(isGatewayItem(null)).toBe(false);
      expect(isGatewayItem({ id: 5 })).toBe(false);
      expect(isGatewayItem({ n_status: 200 })).toBe(false);
      expect(isGatewayItem({ id: 5, n_status: 200 })).toBe(true);
      expect(isGatewayItem({ id: 5, created_at: '2026-12-02 16:25:02' })).toBe(
        true,
      );
    });
  });
});
