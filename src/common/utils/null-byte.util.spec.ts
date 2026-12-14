import type { Request, Response } from 'express';
import {
  bodyHasNullByte,
  hasNullByte,
  NULL_BYTE_ERROR_CODE,
  rejectNullBytes,
} from './null-byte.util';

function run(req: Partial<Request>) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const next = jest.fn();
  rejectNullBytes(req as Request, { status } as unknown as Response, next);
  return { json, status, next };
}

describe('null-byte util', () => {
  it.each([
    '%00',
    'a%00b',
    '%2500',
    '%2525 00'.replace(' ', ''),
    'x\u0000y',
    '%00'.toUpperCase(),
  ])('detects a NUL in %j', (text) => expect(hasNullByte(text)).toBe(true));

  it.each(['', 'abc', '%0', '%0a', '%20', '100%', '%2f00', 'a00'])(
    'does not flag %j',
    (text) => expect(hasNullByte(text)).toBe(false),
  );

  it('finds a NUL deep in a body, in arrays and in keys', () => {
    expect(bodyHasNullByte({ a: { b: ['ok', 'x\u0000'] } })).toBe(true);
    expect(bodyHasNullByte({ 'k\u0000': 1 })).toBe(true);
    expect(bodyHasNullByte({ a: [1, null, true, { b: 'fine' }] })).toBe(false);
    expect(bodyHasNullByte(null)).toBe(false);
  });

  it('rejects a NUL in the URL with 400 and the standard envelope', () => {
    const { status, json, next } = run({ url: '/api/v1/lab-reports/%00/x' });
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: NULL_BYTE_ERROR_CODE,
        message: 'The request contains an invalid character (NUL).',
      },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a NUL in a JSON body, passes a clean request and a raw text body', () => {
    expect(
      run({ url: '/x', body: { note: 'a\u0000b' } }).status,
    ).toHaveBeenCalledWith(400);
    expect(
      run({ url: '/x?q=hello', body: { note: 'fine' } }).next,
    ).toHaveBeenCalled();
    expect(
      run({ url: '/emi/submitResult', body: 'raw\u0000text' }).next,
    ).toHaveBeenCalled();
    expect(run({ url: '/x' }).next).toHaveBeenCalled();
  });
});
