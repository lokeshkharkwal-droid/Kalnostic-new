import {
  registerDecorator,
  type ValidationArguments,
  type ValidationOptions,
} from 'class-validator';

const DAY_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * True when `value` is not a plain `YYYY-MM-DD` day, or is one that exists on the calendar. `IsDateString` accepts
 * `2026-02-30`, which a JavaScript `Date` then silently turns into 2 March; this rejects it instead. A value that
 * carries a time is left to `IsDateString`.
 *
 * @param value the value to check
 */
export function isRealCalendarDay(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const m = DAY_ONLY.exec(value);
  if (!m) return true;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Property decorator: a plain `YYYY-MM-DD` value must be a day that exists (no `2026-02-30`). Use it together with
 * `@IsDateString()`.
 *
 * @param validationOptions standard class-validator options
 */
export function IsRealCalendarDate(validationOptions?: ValidationOptions) {
  return (object: object, propertyName: string): void => {
    registerDecorator({
      name: 'isRealCalendarDate',
      target: object.constructor,
      propertyName,
      options: {
        message: (args: ValidationArguments) =>
          `${args.property} is not a real calendar date`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown) => isRealCalendarDay(value),
      },
    });
  };
}
