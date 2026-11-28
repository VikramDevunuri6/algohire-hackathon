import { parse } from 'csv-parse/sync';
import { createHmac } from 'node:crypto';
import type { RuleSet } from './rules.js';

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_ROWS = 2_000;
export const ID_TYPES = ['AADHAAR', 'ENROLMENT', 'PASSPORT', 'VOTER_ID'] as const;

export interface RowError {
  row: number; // 1-based data row number (header is row 0)
  field: string;
  message: string;
}

export interface ParsedRow {
  rowNo: number;
  idType: string;
  idNumber: string;
  identityKey: string;
  name: string;
  phone: string;
  dateOfBirth: string;
  attendancePct: number;
  marks: Record<string, number | null>;
}

const FORMULA_PREFIX = /^[=+\-@\t\r]/;
const NAME_RE = /^[\p{L}][\p{L} .'-]{1,99}$/u;
const PHONE_RE = /^(\+?91)?[6-9]\d{9}$/;

/** Canonical identity: HMAC of the normalized government/enrolment ID. The raw ID is never stored. */
export function identityKey(pepper: string, idType: string, idNumber: string): string {
  const normalized = `${idType.toUpperCase()}:${idNumber.replace(/[\s-]/g, '').toUpperCase()}`;
  return createHmac('sha256', pepper).update(normalized).digest('hex');
}

export function normalizePhone(p: string): string {
  // Strip a country code only when present: "9123456789" is a valid 10-digit number starting with 91.
  const digits = p.replace(/[\s-]/g, '').replace(/^\+/, '');
  return `+91${digits.length > 10 ? digits.slice(-10) : digits}`;
}

/**
 * Parses and validates the whole file before anything is written. Either every row is valid and
 * the caller saves all of them in one transaction, or the caller gets every error and saves nothing.
 */
export function parseCandidateCsv(input: string, rules: RuleSet, pepper: string): { rows: ParsedRow[]; errors: RowError[] } {
  const errors: RowError[] = [];
  if (Buffer.byteLength(input) > MAX_UPLOAD_BYTES) return { rows: [], errors: [{ row: 0, field: 'file', message: `File exceeds ${MAX_UPLOAD_BYTES} bytes` }] };
  let records: string[][];
  try {
    records = parse(input.replace(/^\uFEFF/, ''), { skip_empty_lines: true, trim: true, relax_column_count: false, max_record_size: 4_096 });
  } catch (err) {
    return { rows: [], errors: [{ row: 0, field: 'file', message: `Not a valid CSV file: ${(err as Error).message.slice(0, 200)}` }] };
  }
  if (records.length === 0) return { rows: [], errors: [{ row: 0, field: 'file', message: 'File is empty' }] };
  const header = records[0]!.map((h) => h.toLowerCase());
  const required = ['id_type', 'id_number', 'name', 'phone', 'date_of_birth', 'attendance_pct'];
  for (const col of required) if (!header.includes(col)) errors.push({ row: 0, field: col, message: `Missing column "${col}"` });
  for (const c of rules.components) if (c.required && !header.includes(c.key)) errors.push({ row: 0, field: c.key, message: `Missing column "${c.key}" required by the course rules` });
  if (errors.length) return { rows: [], errors };
  const data = records.slice(1);
  if (data.length === 0) return { rows: [], errors: [{ row: 0, field: 'file', message: 'No candidate rows' }] };
  if (data.length > MAX_ROWS) return { rows: [], errors: [{ row: 0, field: 'file', message: `At most ${MAX_ROWS} rows per batch` }] };

  const col = (r: string[], name: string) => r[header.indexOf(name)] ?? '';
  const rows: ParsedRow[] = [];
  const seenIdentity = new Map<string, number>();

  data.forEach((r, i) => {
    const rowNo = i + 1;
    const err = (field: string, message: string) => errors.push({ row: rowNo, field, message });
    // Formula injection: a value starting with = + - @ would execute if the file is reopened in a spreadsheet.
    r.forEach((cell, ci) => {
      if (FORMULA_PREFIX.test(cell) && !/^-?\d+(\.\d+)?$/.test(cell)) err(header[ci] ?? `col${ci}`, 'Value must not start with = + - @ (spreadsheet formula)');
    });

    const idType = col(r, 'id_type').toUpperCase();
    if (!(ID_TYPES as readonly string[]).includes(idType)) err('id_type', `Must be one of ${ID_TYPES.join(', ')}`);
    const idNumber = col(r, 'id_number');
    if (!/^[A-Za-z0-9 -]{4,20}$/.test(idNumber)) err('id_number', 'Must be 4–20 letters/digits');

    const name = col(r, 'name').replace(/\s+/g, ' ');
    if (!NAME_RE.test(name)) err('name', 'Must be 2–100 letters, spaces, . \' -');

    const phoneRaw = col(r, 'phone');
    if (!PHONE_RE.test(phoneRaw.replace(/[\s-]/g, ''))) err('phone', 'Must be a valid Indian mobile number');

    const dob = col(r, 'date_of_birth');
    const dobDate = new Date(`${dob}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(dobDate.getTime())) err('date_of_birth', 'Must be YYYY-MM-DD');
    else {
      const age = (Date.now() - dobDate.getTime()) / (365.25 * 24 * 3600 * 1000);
      if (age < 14 || age > 80) err('date_of_birth', 'Candidate age must be between 14 and 80');
    }

    const att = Number(col(r, 'attendance_pct'));
    if (col(r, 'attendance_pct') === '' || !Number.isFinite(att) || att < 0 || att > 100) err('attendance_pct', 'Must be a number between 0 and 100');

    const marks: Record<string, number | null> = {};
    for (const c of rules.components) {
      const raw = header.includes(c.key) ? col(r, c.key) : '';
      if (raw === '' || raw.toUpperCase() === 'AB') {
        marks[c.key] = null; // absent; evaluation decides whether that fails a required component
        continue;
      }
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > c.maxMarks) err(c.key, `Must be a number between 0 and ${c.maxMarks} (or AB for absent)`);
      else marks[c.key] = v;
    }

    let key = '';
    if (ID_TYPES.includes(idType as (typeof ID_TYPES)[number]) && idNumber) {
      key = identityKey(pepper, idType, idNumber);
      const prev = seenIdentity.get(key);
      if (prev) err('id_number', `Same candidate as row ${prev}`);
      else seenIdentity.set(key, rowNo);
    }

    rows.push({ rowNo, idType, idNumber, identityKey: key, name, phone: PHONE_RE.test(phoneRaw.replace(/[\s-]/g, '')) ? normalizePhone(phoneRaw) : phoneRaw, dateOfBirth: dob, attendancePct: att, marks });
  });

  return errors.length ? { rows: [], errors } : { rows, errors };
}
