import type { Patient } from '@prisma/client';
import type { OrderAuditChange } from '../../order-audit-trail/entities/order-audit-trail.entity';
import {
  fieldChange,
  humanizeEnum,
} from '../../order-audit-trail/utils/order-audit-diff';

/**
 * Patient-detail changes of one patient edit, worded like the Create Patient form,
 * for the audit log (and, when the edit was saved from an order's Update Order,
 * that order's Audit Trail).
 */

/** Patient columns compared on an edit (key, label, how to show it). */
const PATIENT_AUDIT_FIELDS: Array<{
  key: keyof Patient;
  label: string;
  kind: 'text' | 'enum' | 'date' | 'boolean';
}> = [
  { key: 'salutation', label: 'Salutation', kind: 'enum' },
  { key: 'firstName', label: 'First Name', kind: 'text' },
  { key: 'middleName', label: 'Middle Name', kind: 'text' },
  { key: 'lastName', label: 'Last Name', kind: 'text' },
  { key: 'gender', label: 'Gender', kind: 'enum' },
  { key: 'dateOfBirth', label: 'Date of Birth', kind: 'date' },
  { key: 'bloodGroup', label: 'Blood Group', kind: 'enum' },
  { key: 'relationship', label: 'Relationship', kind: 'enum' },
  { key: 'maritalStatus', label: 'Marital Status', kind: 'enum' },
  { key: 'mobile', label: 'Mobile Number', kind: 'text' },
  { key: 'whatsappNumber', label: 'WhatsApp', kind: 'text' },
  { key: 'alternateMobileNumber', label: 'Alternate Mobile', kind: 'text' },
  { key: 'email', label: 'Email', kind: 'text' },
  { key: 'alternateEmail', label: 'Alternate Email', kind: 'text' },
  { key: 'addressLine1', label: 'Address Line 1', kind: 'text' },
  { key: 'addressLine2', label: 'Address Line 2', kind: 'text' },
  { key: 'area', label: 'Area', kind: 'text' },
  { key: 'city', label: 'City', kind: 'text' },
  { key: 'state', label: 'State', kind: 'text' },
  { key: 'country', label: 'Country', kind: 'text' },
  { key: 'pincode', label: 'Pincode', kind: 'text' },
  { key: 'umId', label: 'UM ID', kind: 'text' },
  { key: 'patientCategory', label: 'Patient Category', kind: 'enum' },
  { key: 'hasPrivilegeCard', label: 'Privilege Card', kind: 'boolean' },
  { key: 'privilegeNumber', label: 'Privilege Number', kind: 'text' },
  { key: 'aadhaarNumber', label: 'Aadhaar Card', kind: 'text' },
  { key: 'panNumber', label: 'PAN', kind: 'text' },
  { key: 'passportNumber', label: 'Passport', kind: 'text' },
  { key: 'guardianName', label: 'Guardian Name', kind: 'text' },
  { key: 'guardianRelationship', label: 'Guardian Relationship', kind: 'enum' },
  { key: 'guardianMobileNumber', label: 'Guardian Mobile', kind: 'text' },
  { key: 'guardianEmail', label: 'Guardian Email', kind: 'text' },
  { key: 'emergencyContactName', label: 'Emergency Name', kind: 'text' },
  {
    key: 'emergencyContactMobileNumber',
    label: 'Emergency Mobile',
    kind: 'text',
  },
  { key: 'status', label: 'Patient Status', kind: 'enum' },
];

/** `32 Years` (null when no age is stored). */
function ageText(p: Pick<Patient, 'age' | 'ageType'>): string | null {
  if (p.age === null || p.age === undefined) return null;
  return `${p.age} ${humanizeEnum(p.ageType ?? 'YEARS')}`;
}

/** One stored column value as audit text. */
function valueOf(
  p: Patient,
  key: keyof Patient,
  kind: 'text' | 'enum' | 'date' | 'boolean',
): string | boolean | null {
  const v = p[key];
  if (v === null || v === undefined) return kind === 'boolean' ? false : null;
  switch (kind) {
    case 'boolean':
      return v === true;
    case 'date':
      return v instanceof Date ? v.toISOString().slice(0, 10) : null;
    case 'enum':
      return humanizeEnum(typeof v === 'string' ? v : null);
    default:
      return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
  }
}

/**
 * Field-by-field changes between the patient before and after an edit.
 * @param before the stored patient before the edit
 * @param after the stored patient after the edit
 * @param ptCategoryNames PT Category id → name (for the before/after ids)
 */
export function patientAuditChanges(
  before: Patient,
  after: Patient,
  ptCategoryNames: Map<string, string> = new Map(),
): OrderAuditChange[] {
  const out: OrderAuditChange[] = [];
  const push = (c: OrderAuditChange | null) => {
    if (c) out.push(c);
  };
  for (const f of PATIENT_AUDIT_FIELDS) {
    push(
      fieldChange(
        'Patient Details',
        `patient.${String(f.key)}`,
        f.label,
        f.kind === 'boolean' ? 'boolean' : f.kind === 'date' ? 'date' : 'text',
        valueOf(before, f.key, f.kind),
        valueOf(after, f.key, f.kind),
      ),
    );
  }
  push(
    fieldChange(
      'Patient Details',
      'patient.age',
      'Age',
      'text',
      ageText(before),
      ageText(after),
    ),
  );
  const ptName = (id: string | null) =>
    id ? (ptCategoryNames.get(id) ?? id) : null;
  push(
    fieldChange(
      'Patient Details',
      'patient.ptCategory',
      'PT Category',
      'text',
      ptName(before.ptCategoryId),
      ptName(after.ptCategoryId),
    ),
  );
  push(
    fieldChange(
      'Patient Details',
      'patient.photo',
      'Photo',
      'text',
      before.photoUrl ? 'Uploaded' : null,
      after.photoUrl
        ? after.photoUrl === before.photoUrl
          ? 'Uploaded'
          : 'Uploaded (new)'
        : null,
    ),
  );
  return out;
}
