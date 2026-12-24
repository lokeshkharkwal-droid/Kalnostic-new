import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListLabReportsDto } from '../../modules/lab-report/dto/list-lab-reports.dto';
import { WorklistBranchQueryDto } from '../../modules/lab-report/dto/worklist-branch-query.dto';
import { isRealCalendarDay } from './is-real-calendar-date.validator';

describe('isRealCalendarDay', () => {
  it('accepts days that exist, including 29 February of a leap year', () => {
    expect(isRealCalendarDay('2026-12-08')).toBe(true);
    expect(isRealCalendarDay('2028-02-29')).toBe(true);
  });

  it('rejects days that do not exist (a Date would silently move them to the next month)', () => {
    expect(isRealCalendarDay('2026-02-30')).toBe(false);
    expect(isRealCalendarDay('2027-02-29')).toBe(false);
    expect(isRealCalendarDay('2026-04-31')).toBe(false);
    expect(isRealCalendarDay('2026-13-01')).toBe(false);
  });

  it('leaves a value that carries a time to IsDateString', () => {
    expect(isRealCalendarDay('2026-12-08T10:00:00.000Z')).toBe(true);
  });

  it('rejects a non-string', () => {
    expect(isRealCalendarDay(20261208)).toBe(false);
  });
});

describe('worklist query DTOs: dates and page size', () => {
  const errorsOf = async (dto: new () => object, plain: object) =>
    (await validate(plainToInstance(dto, plain))).map((e) => e.property);

  it('the Reporting list rejects an impossible day, either side', async () => {
    expect(
      await errorsOf(ListLabReportsDto, { dateFrom: '2026-02-30' }),
    ).toEqual(['dateFrom']);
    expect(await errorsOf(ListLabReportsDto, { dateTo: '2026-04-31' })).toEqual(
      ['dateTo'],
    );
  });

  it('the special worklists reject it too', async () => {
    expect(
      await errorsOf(WorklistBranchQueryDto, { dateFrom: '2026-02-30' }),
    ).toEqual(['dateFrom']);
  });

  it('a real range is fine', async () => {
    expect(
      await errorsOf(ListLabReportsDto, {
        dateFrom: '2026-12-01',
        dateTo: '2026-12-08',
      }),
    ).toEqual([]);
  });

  it('the Reporting list caps the page size (the screen asks for at most 200)', async () => {
    expect(await errorsOf(ListLabReportsDto, { limit: '200' })).toEqual([]);
    expect(await errorsOf(ListLabReportsDto, { limit: '201' })).toEqual([
      'limit',
    ]);
    expect(await errorsOf(ListLabReportsDto, { limit: '100000000' })).toEqual([
      'limit',
    ]);
  });
});
