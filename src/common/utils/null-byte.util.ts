import type { NextFunction, Request, Response } from 'express';

/** Error code returned when a request carries a NUL character. */
export const NULL_BYTE_ERROR_CODE = 'INVALID_CHARACTER';

/**
 * Whether the text holds a NUL character (`\u0000`) or its URL-encoded form (`%00`, any case, also
 * double-encoded as `%2500`). PostgreSQL cannot store a NUL in text and Prisma then fails with an unexpected
 * error, which used to surface as a 500.
 *
 * @param text a raw URL, a decoded value or a string from a body
 * @returns true when a NUL is present
 */
export function hasNullByte(text: string): boolean {
  return text.includes('\u0000') || /%(25)*00/i.test(text);
}

/**
 * Whether any string inside a parsed JSON body (at any depth, keys included) holds a NUL character.
 * Walks at most `maxNodes` values so a hostile, huge body cannot make the check expensive.
 *
 * @param value the parsed body
 * @param maxNodes upper bound of values inspected
 * @returns true when a NUL is present
 */
export function bodyHasNullByte(value: unknown, maxNodes = 200_000): boolean {
  const stack: unknown[] = [value];
  let seen = 0;
  while (stack.length > 0 && seen < maxNodes) {
    const current = stack.pop();
    seen++;
    if (typeof current === 'string') {
      if (current.includes('\u0000')) return true;
    } else if (Array.isArray(current)) {
      stack.push(...(current as unknown[]));
    } else if (typeof current === 'object' && current !== null) {
      for (const [key, child] of Object.entries(current)) {
        if (key.includes('\u0000')) return true;
        stack.push(child);
      }
    }
  }
  return false;
}

/**
 * Express middleware: answers 400 (standard error envelope) to a request whose URL or JSON body holds a NUL
 * character, before it reaches the database. Raw text bodies (the EMI machine feed) are not inspected.
 *
 * @param req the request
 * @param res the response
 * @param next continues the chain
 */
export function rejectNullBytes(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const body: unknown = req.body;
  const badBody =
    typeof body === 'object' && body !== null && bodyHasNullByte(body);
  if (hasNullByte(req.url) || badBody) {
    res.status(400).json({
      success: false,
      error: {
        code: NULL_BYTE_ERROR_CODE,
        message: 'The request contains an invalid character (NUL).',
      },
    });
    return;
  }
  next();
}
