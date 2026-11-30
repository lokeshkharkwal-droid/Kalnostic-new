import { ApprovedRow } from './patient-login-phone-repair.service';

/** The columns the approved list must have, in any order. Other columns are ignored. */
const REQUIRED = [
  'patientId',
  'tenantId',
  'confirmedNumber',
  'confirmedBy',
  'confirmedOn',
] as const;

/** Split one CSV line into trimmed cells, honouring double quotes (a doubled quote is a literal one). */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Read the approved list of the login-number repair from CSV text.
 *
 * The classifier writes the candidate list with `confirmedNumber`, `confirmedBy` and `confirmedOn`
 * left empty. A person who has spoken to the patient on the new number fills those three in. A
 * row whose `confirmedNumber` is still empty is "not confirmed yet" and is ignored. A row that has
 * a confirmed number but no `confirmedBy` or `confirmedOn` is rejected, and so is the whole file:
 * every change must say who confirmed it and when.
 * Quoted fields are understood (".."", a comma or a doubled quote inside them), because Excel and most
 * tools quote CSV fields when they save.
 * @param text the CSV text (a header line, then one row per account)
 * @returns the confirmed rows
 * @throws Error when a required column is missing or a confirmed row has no name or date
 */
export function parseApprovedCsv(text: string): ApprovedRow[] {
  // drop a byte-order mark (Excel adds one when it saves a CSV)
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    return [];
  }
  const header = splitCsvLine(lines[0]!);
  const col = (name: string): number => header.indexOf(name);
  for (const name of REQUIRED) {
    if (col(name) < 0) {
      throw new Error(`The approved list has no "${name}" column`);
    }
  }
  const rows: ApprovedRow[] = [];
  lines.slice(1).forEach((line, i) => {
    const cells = splitCsvLine(line);
    const get = (name: string): string => cells[col(name)] ?? '';
    if (get('confirmedNumber') === '') {
      return; // not confirmed yet
    }
    for (const name of [
      'confirmedBy',
      'confirmedOn',
      'patientId',
      'tenantId',
    ]) {
      if (get(name) === '') {
        throw new Error(
          `Row ${i + 2}: a confirmed number needs "${name}" (who confirmed it, and when)`,
        );
      }
    }
    rows.push({
      patientId: get('patientId'),
      tenantId: get('tenantId'),
      confirmedNumber: get('confirmedNumber'),
      confirmedBy: get('confirmedBy'),
      confirmedOn: get('confirmedOn'),
    });
  });
  return rows;
}
