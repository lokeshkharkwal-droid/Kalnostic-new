import { AccountKind, Prisma } from '@prisma/client';

/**
 * Staff / patient account types for the platform identity tables.
 *
 * A phone number or email is unique PER ACCOUNT TYPE, not across both: no two staff accounts
 * share one, no two patient accounts share one, but one staff account and one patient account
 * may (partial unique indexes `persons_phone_staff_key`, `persons_phone_patient_key`, the same
 * pair for email, and four more on `person_credentials`: migration
 * `20261203120000_split_phone_email_uniqueness_by_account_kind`).
 *
 * Every lookup of a person or login by phone or email MUST say which side it means, using the
 * helpers here, or it can pick up the other type's account. The definitions mirror the index
 * predicates exactly:
 *
 * - **Person, staff side:** `is_staff OR NOT is_patient`
 * - **Person, patient side:** `is_patient`
 * - A person with BOTH flags (a legacy merged account) is on both sides.
 * - **Login row (`PersonCredentials`):** its own `accountKind`. A person has one login row;
 *   a person with both flags has a STAFF one.
 */

/** Where-fragment for the persons that count as staff accounts (staff, or neither flag). */
const STAFF_SIDE_OR: Prisma.PersonWhereInput[] = [
  { isStaff: true },
  { isPatient: false },
];

/**
 * Restrict a `Person` lookup to the STAFF side. `where` must not carry its own `OR`.
 * @param where the rest of the lookup (phone, email, id, `deletedAt`, ...)
 */
export function staffSidePersons(
  where: Omit<Prisma.PersonWhereInput, 'OR' | 'AND'> = {},
): Prisma.PersonWhereInput {
  return { ...where, OR: STAFF_SIDE_OR };
}

/**
 * Restrict a `Person` lookup to the PATIENT side (includes a legacy both-flags person).
 * @param where the rest of the lookup (phone, email, id, `deletedAt`, ...)
 */
export function patientSidePersons(
  where: Omit<Prisma.PersonWhereInput, 'OR' | 'AND'> = {},
): Prisma.PersonWhereInput {
  return { ...where, isPatient: true };
}

/**
 * The login kind a person's credentials row gets: PATIENT only for a patient-only person;
 * staff, a both-flags person and a person with neither flag get STAFF. Same rule as the
 * migration backfill and the database default trigger.
 * @param person the person's account flags
 */
export function accountKindOfPerson(person: {
  isStaff: boolean;
  isPatient: boolean;
}): AccountKind {
  return person.isPatient && !person.isStaff
    ? AccountKind.PATIENT
    : AccountKind.STAFF;
}
