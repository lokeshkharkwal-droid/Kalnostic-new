import { escapeLike, lowerCaseId } from './query-input.util';

describe('lowerCaseId', () => {
  it('lower-cases and trims a string id', () => {
    expect(lowerCaseId('  ABCDEF12-0000-4000-8000-ABCDEF123456 ')).toBe(
      'abcdef12-0000-4000-8000-abcdef123456',
    );
  });

  it('leaves anything that is not a string for the validator to refuse', () => {
    const array = ['A', 'B'];
    expect(lowerCaseId(array)).toBe(array);
    expect(lowerCaseId(undefined)).toBeUndefined();
    expect(lowerCaseId(null)).toBeNull();
    expect(lowerCaseId(42)).toBe(42);
  });
});

describe('escapeLike', () => {
  it('escapes the two SQL wildcards', () => {
    expect(escapeLike('50%')).toBe('50\\%');
    expect(escapeLike('Vitamin_D')).toBe('Vitamin\\_D');
    expect(escapeLike('%_%')).toBe('\\%\\_\\%');
  });

  it('escapes the escape character first, so it cannot undo the other escapes', () => {
    expect(escapeLike('a\\b')).toBe('a\\\\b');
    expect(escapeLike('\\%')).toBe('\\\\\\%');
  });

  it('leaves ordinary text, quotes and Unicode alone', () => {
    expect(escapeLike("O'Brien Müller 😀 ORD-1/2")).toBe(
      "O'Brien Müller 😀 ORD-1/2",
    );
    expect(escapeLike('')).toBe('');
  });
});
