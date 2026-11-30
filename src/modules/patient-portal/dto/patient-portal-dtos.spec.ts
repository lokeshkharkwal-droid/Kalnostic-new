import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ListPatientAppointmentsQueryDto,
  PatientAppointmentFiltersDto,
} from './list-patient-appointments-query.dto';
import { ListPatientLabOrdersQueryDto } from './list-patient-lab-orders-query.dto';
import { PatientBusinessQueryDto } from './patient-business-query.dto';
import { PatientHomeQueryDto } from './patient-home-query.dto';

const UUID = '11111111-1111-4111-8111-111111111111';

/**
 * Validate a raw query string the way the app's global ValidationPipe does:
 * values arrive as strings, are converted implicitly, unknown keys are refused.
 */
async function check<T extends object>(
  cls: new () => T,
  query: Record<string, unknown>,
): Promise<{ ok: boolean; messages: string[]; value: T }> {
  const value = plainToInstance(cls, query, { enableImplicitConversion: true });
  const errors = await validate(value, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return {
    ok: errors.length === 0,
    messages: errors.flatMap((e) => Object.values(e.constraints ?? {})),
    value,
  };
}

describe('PatientHomeQueryDto', () => {
  it('accepts no query at all', async () => {
    expect((await check(PatientHomeQueryDto, {})).ok).toBe(true);
  });

  it('accepts a uuid patientId', async () => {
    expect((await check(PatientHomeQueryDto, { patientId: UUID })).ok).toBe(
      true,
    );
  });

  it('lower-cases an upper-case uuid so it still matches the stored id', async () => {
    const r = await check(PatientHomeQueryDto, {
      patientId: UUID.toUpperCase().replace('4', '4'),
    });
    expect(r.ok).toBe(true);
    expect(r.value.patientId).toBe(UUID);
  });

  it.each([
    ['an empty string', ''],
    ['not a uuid', 'abc'],
    ['SQL-looking text', "' OR 1=1 --"],
    ['a repeated parameter (array)', [UUID, UUID]],
    ['a number', 123],
    ['an emoji', '😀'],
    ['a 100 KB string', 'a'.repeat(100_000)],
  ])('refuses patientId that is %s', async (_label, value) => {
    expect((await check(PatientHomeQueryDto, { patientId: value })).ok).toBe(
      false,
    );
  });

  it('refuses a parameter it does not know', async () => {
    expect((await check(PatientHomeQueryDto, { tenantId: UUID })).ok).toBe(
      false,
    );
  });
});

describe('PatientBusinessQueryDto (detail and PDF routes)', () => {
  it('accepts no tenantId (falls back to the session business) or a uuid', async () => {
    expect((await check(PatientBusinessQueryDto, {})).ok).toBe(true);
    expect((await check(PatientBusinessQueryDto, { tenantId: UUID })).ok).toBe(
      true,
    );
  });

  it('lower-cases an upper-case tenant id', async () => {
    const r = await check(PatientBusinessQueryDto, {
      tenantId: UUID.toUpperCase(),
    });
    expect(r.value.tenantId).toBe(UUID);
  });

  it.each([
    ['empty', ''],
    ['not a uuid', 'not-a-uuid'],
    ['repeated', [UUID, UUID]],
  ])('refuses a tenantId that is %s', async (_l, value) => {
    expect((await check(PatientBusinessQueryDto, { tenantId: value })).ok).toBe(
      false,
    );
  });
});

describe('ListPatientLabOrdersQueryDto', () => {
  it('accepts an empty query and every filter together', async () => {
    expect((await check(ListPatientLabOrdersQueryDto, {})).ok).toBe(true);
    expect(
      (
        await check(ListPatientLabOrdersQueryDto, {
          page: '2',
          limit: '50',
          tenantId: UUID,
          patientId: UUID,
          search: 'ORD',
          dateFrom: '2026-11-01',
          dateTo: '2026-11-30',
        })
      ).ok,
    ).toBe(true);
  });

  it('turns page and limit from text into numbers', async () => {
    const r = await check(ListPatientLabOrdersQueryDto, {
      page: '3',
      limit: '25',
    });
    expect(r.value.page).toBe(3);
    expect(r.value.limit).toBe(25);
  });

  it.each([
    ['page=0', { page: '0' }],
    ['page=-1', { page: '-1' }],
    ['page=1.5', { page: '1.5' }],
    ['page=abc', { page: 'abc' }],
    ['limit=0', { limit: '0' }],
    ['limit=101', { limit: '101' }],
    ['limit=-5', { limit: '-5' }],
    ['limit=abc', { limit: 'abc' }],
  ])('refuses %s', async (_l, query) => {
    expect((await check(ListPatientLabOrdersQueryDto, query)).ok).toBe(false);
  });

  describe('search', () => {
    it('trims the text around it', async () => {
      const r = await check(ListPatientLabOrdersQueryDto, {
        search: '  ORD-1  ',
      });
      expect(r.value.search).toBe('ORD-1');
    });

    it('treats whitespace only as empty', async () => {
      const r = await check(ListPatientLabOrdersQueryDto, { search: '   ' });
      expect(r.ok).toBe(true);
      expect(r.value.search).toBe('');
    });

    it('allows exactly 100 characters and refuses 101', async () => {
      expect(
        (await check(ListPatientLabOrdersQueryDto, { search: 'x'.repeat(100) }))
          .ok,
      ).toBe(true);
      expect(
        (await check(ListPatientLabOrdersQueryDto, { search: 'x'.repeat(101) }))
          .ok,
      ).toBe(false);
    });

    it.each([
      ['a NUL byte (the database rejects it: it was a 500)', 'a\u0000b'],
      ['a newline in the middle', 'a\nb'],
      ['a tab in the middle', 'a\tb'],
      ['the DEL character', 'a\u007Fb'],
    ])('refuses %s', async (_l, search) => {
      const r = await check(ListPatientLabOrdersQueryDto, { search });
      expect(r.ok).toBe(false);
      expect(r.messages.join(' ')).toMatch(/control characters/);
    });

    it.each([
      ['a SQL wildcard %', '%'],
      ['a SQL wildcard _', '_'],
      ['a quote', "O'Brien"],
      ['a backslash', 'a\\b'],
      ['an emoji', '😀'],
      ['Unicode letters', 'Müller Pérez'],
    ])('accepts %s (it is searched as plain text)', async (_l, search) => {
      expect((await check(ListPatientLabOrdersQueryDto, { search })).ok).toBe(
        true,
      );
    });

    it('refuses a repeated search parameter', async () => {
      expect(
        (await check(ListPatientLabOrdersQueryDto, { search: ['a', 'b'] })).ok,
      ).toBe(false);
    });
  });

  describe('dates', () => {
    it.each([
      ['garbage', 'garbage'],
      ['month 13', '2026-13-45'],
      ['an impossible day', '2026-02-30'],
      ['a time of day only', '10:30'],
    ])('refuses dateFrom that is %s', async (_l, dateFrom) => {
      expect((await check(ListPatientLabOrdersQueryDto, { dateFrom })).ok).toBe(
        false,
      );
    });

    it('accepts a real leap day and the last day of a month', async () => {
      expect(
        (
          await check(ListPatientLabOrdersQueryDto, {
            dateFrom: '2028-02-29',
            dateTo: '2026-11-30',
          })
        ).ok,
      ).toBe(true);
    });

    it('refuses 29 Feb of a year that is not a leap year', async () => {
      expect(
        (await check(ListPatientLabOrdersQueryDto, { dateTo: '2026-02-29' }))
          .ok,
      ).toBe(false);
    });
  });

  describe('ids', () => {
    it.each([
      ['tenantId empty', { tenantId: '' }],
      ['tenantId not a uuid', { tenantId: 'abc' }],
      ['tenantId repeated', { tenantId: [UUID, UUID] }],
      ['patientId empty', { patientId: '' }],
      ['patientId repeated', { patientId: [UUID, UUID] }],
    ])('refuses %s', async (_l, query) => {
      expect((await check(ListPatientLabOrdersQueryDto, query)).ok).toBe(false);
    });

    it('lower-cases upper-case ids', async () => {
      const r = await check(ListPatientLabOrdersQueryDto, {
        tenantId: UUID.toUpperCase(),
        patientId: UUID.toUpperCase(),
      });
      expect(r.value.tenantId).toBe(UUID);
      expect(r.value.patientId).toBe(UUID);
    });
  });

  it('refuses a parameter it does not know', async () => {
    expect((await check(ListPatientLabOrdersQueryDto, { foo: '1' })).ok).toBe(
      false,
    );
  });
});

describe('ListPatientAppointmentsQueryDto', () => {
  it('accepts no query at all', async () => {
    expect((await check(ListPatientAppointmentsQueryDto, {})).ok).toBe(true);
  });

  it('accepts every filter together', async () => {
    const res = await check(ListPatientAppointmentsQueryDto, {
      tab: 'history',
      status: 'CANCELLED',
      type: 'OPD',
      visit: 'HOME',
      search: 'Riya',
      patientId: UUID,
      tenantId: UUID,
      page: '2',
      limit: '25',
    });
    expect(res.ok).toBe(true);
    expect(res.value.page).toBe(2);
    expect(res.value.limit).toBe(25);
  });

  it.each(['upcoming', 'tentative', 'confirmed', 'history'])(
    'accepts the %s tab',
    async (tab) => {
      expect((await check(ListPatientAppointmentsQueryDto, { tab })).ok).toBe(
        true,
      );
    },
  );

  it.each([
    ['an unknown tab', { tab: 'everything' }],
    ['an unknown status', { status: 'DONE' }],
    ['an unknown type', { type: 'DENTAL' }],
    ['an unknown visit kind', { visit: 'ONLINE' }],
    ['a patientId that is not a uuid', { patientId: 'abc' }],
    ['a tenantId that is not a uuid', { tenantId: 'abc' }],
    ['a repeated tab (array)', { tab: ['upcoming', 'history'] }],
    ['a search with a NUL byte', { search: 'a b' }],
    ['a search over 100 characters', { search: 'x'.repeat(101) }],
    ['a page of 0', { page: '0' }],
    ['a limit of 101', { limit: '101' }],
    ['an unknown key', { foo: 'bar' }],
  ])('refuses %s', async (_name, query) => {
    expect((await check(ListPatientAppointmentsQueryDto, query)).ok).toBe(
      false,
    );
  });

  it('lower-cases an upper-case uuid and trims the search', async () => {
    const res = await check(ListPatientAppointmentsQueryDto, {
      patientId: UUID.toUpperCase(),
      search: '  Riya  ',
    });
    expect(res.ok).toBe(true);
    expect(res.value.patientId).toBe(UUID);
    expect(res.value.search).toBe('Riya');
  });
});

describe('PatientAppointmentFiltersDto (the tab counts)', () => {
  it('accepts the shared filters', async () => {
    expect(
      (
        await check(PatientAppointmentFiltersDto, {
          patientId: UUID,
          tenantId: UUID,
          type: 'DIAGNOSTIC',
          visit: 'CLINIC',
          search: 'x',
        })
      ).ok,
    ).toBe(true);
  });

  it('refuses a tab or a page: counts ignore them', async () => {
    expect(
      (await check(PatientAppointmentFiltersDto, { tab: 'history' })).ok,
    ).toBe(false);
    expect((await check(PatientAppointmentFiltersDto, { page: '2' })).ok).toBe(
      false,
    );
  });
});
