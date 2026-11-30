import { isValidPhone, normalizePhone } from './phone.util';

/**
 * The phone key decides who a patient "is" across labs and what number a patient logs in
 * with, so its edge cases matter: formatting must never create a second identity, and an
 * odd input must never produce a believable-looking number.
 */
describe('normalizePhone', () => {
  it.each([
    ['9876543210', '9876543210'],
    ['98765 43210', '9876543210'],
    ['98765-43210', '9876543210'],
    ['(98765) 43210', '9876543210'],
    ['+91 98765 43210', '9876543210'],
    ['+919876543210', '9876543210'],
    ['0091 9876543210', '9876543210'],
    ['09876543210', '9876543210'], // trunk 0
    ['  9876543210  ', '9876543210'],
    ['98765.43210', '9876543210'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  it.each([null, undefined, '', '   ', 'abcd', '---'])(
    'no digits (%p) -> empty string',
    (raw) => {
      expect(normalizePhone(raw)).toBe('');
    },
  );

  it('keeps a short number as typed so isValidPhone can reject it', () => {
    expect(normalizePhone('12345')).toBe('12345');
    expect(normalizePhone('987654321')).toBe('987654321'); // 9 digits
  });

  it('keeps only the LAST 10 digits of anything longer (two different 11-digit numbers can share a key)', () => {
    // Documents the rule: the leading digit of an 11-digit number is dropped, not checked.
    expect(normalizePhone('98765432101')).toBe('8765432101');
    expect(normalizePhone('18765432101')).toBe('8765432101');
    expect(normalizePhone('98765432101')).toBe(normalizePhone('18765432101'));
  });

  it('ignores non-Latin digits instead of treating them as a number', () => {
    expect(normalizePhone('٩٨٧٦٥٤٣٢١٠')).toBe(''); // Arabic-Indic
    expect(normalizePhone('९८७६५४३२१०')).toBe(''); // Devanagari
  });

  it('survives a very long string without throwing', () => {
    expect(normalizePhone('9'.repeat(5000))).toBe('9999999999');
  });
});

describe('isValidPhone', () => {
  it.each(['6000000000', '7123456789', '8123456789', '9876543210'])(
    '%s is valid',
    (n) => {
      expect(isValidPhone(n)).toBe(true);
    },
  );

  it.each([
    '5876543210', // first digit must be 6-9
    '0876543210',
    '987654321', // 9 digits
    '98765432100', // 11 digits (must be normalised first)
    '',
    'abcdefghij',
    '98765 43210', // not normalised
    '+919876543210',
  ])('%p is NOT valid', (n) => {
    expect(isValidPhone(n)).toBe(false);
  });

  it('is only meant for normalised input: a formatted number fails until it is normalised', () => {
    expect(isValidPhone('+91 98765 43210')).toBe(false);
    expect(isValidPhone(normalizePhone('+91 98765 43210'))).toBe(true);
  });

  it('a number made only of an 11-digit prefix + valid tail becomes valid after normalising (FE allows 11 digits)', () => {
    expect(isValidPhone(normalizePhone('19876543210'))).toBe(true);
  });
});
