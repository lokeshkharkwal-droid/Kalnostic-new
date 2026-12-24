import { AgeType, Gender } from '@prisma/client';

/**
 * The raw identity details shown under the patient's name in the portal
 * sidebar. The screen formats them the same way as the staff Patient Detail
 * header (`formatPatientAge` + `genderToLabel`): "26 Y / Male  9876543210".
 * Every field is `null` when not known (the screen shows "—").
 */
export interface PatientPortalProfile {
  /** The age recorded on the patient's record (a plain integer in `ageType` units). */
  age: number | null;
  /** The unit of `age`; `null` reads as years. */
  ageType: AgeType | null;
  /** `YYYY-MM-DD`: the age is derived from it only when no age is recorded. */
  dateOfBirth: string | null;
  gender: Gender | null;
  /** The login number, else the lab's record. */
  mobile: string | null;
  /** The patient photo for the avatar circle: the lab's record, else the person's. */
  photoUrl: string | null;
}
