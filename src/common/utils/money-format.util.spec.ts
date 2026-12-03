import { formatMoney } from './money-format.util';

describe('formatMoney', () => {
  it('formats with two decimals and a thousands separator', () => {
    expect(formatMoney(3250)).toBe('3,250.00');
    expect(formatMoney(80)).toBe('80.00');
    expect(formatMoney(80.5)).toBe('80.50');
  });

  it('uses Indian digit grouping above one lakh', () => {
    expect(formatMoney(100000)).toBe('1,00,000.00');
    expect(formatMoney(1234567.891)).toBe('12,34,567.89');
  });

  it('accepts numeric strings (Prisma Decimal values)', () => {
    expect(formatMoney('150')).toBe('150.00');
    expect(formatMoney('0.1')).toBe('0.10');
  });

  it('prints 0.00 for empty, null, undefined, NaN and Infinity', () => {
    expect(formatMoney(null)).toBe('0.00');
    expect(formatMoney(undefined)).toBe('0.00');
    expect(formatMoney('')).toBe('0.00');
    expect(formatMoney('abc')).toBe('0.00');
    expect(formatMoney(NaN)).toBe('0.00');
    expect(formatMoney(Infinity)).toBe('0.00');
  });

  it('never prints a negative zero', () => {
    expect(formatMoney(-0)).toBe('0.00');
    expect(formatMoney(-0.001)).toBe('0.00');
  });

  it('keeps the sign of a real negative amount', () => {
    expect(formatMoney(-1250.5)).toBe('-1,250.50');
  });

  it('rounds to the nearest paisa', () => {
    expect(formatMoney(10.005)).toBe('10.01');
    expect(formatMoney(10.004)).toBe('10.00');
  });
});
