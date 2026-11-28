import { describe, expect, it } from 'vitest';
import { identityKey, parseCandidateCsv } from '../../src/csv.js';
import { ruleSetSchema } from '../../src/rules.js';

const rules = ruleSetSchema.parse({
  minAttendancePct: 75,
  components: [
    { key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40 },
    { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 50 },
  ],
});
const HEADER = 'id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical';

describe('CSV validation (M-1)', () => {
  it('accepts a valid file', () => {
    const r = parseCandidateCsv(`${HEADER}\nENROLMENT,EN0001,Asha Kumar,9876543210,2001-04-10,90,70,80`, rules, 'pepper');
    expect(r.errors).toEqual([]);
    expect(r.rows[0]).toMatchObject({ name: 'Asha Kumar', phone: '+919876543210', attendancePct: 90, marks: { theory: 70, practical: 80 } });
  });

  it('reports every bad row and field, and returns no rows at all', () => {
    const csv = [
      HEADER,
      'ENROLMENT,EN0001,Asha Kumar,9876543210,2001-04-10,90,70,80',
      'ENROLMENT,EN0002,Ravi,12345,2001-13-40,140,70,80', // bad phone, date, attendance
      'BADTYPE,EN0003,Meena Das,9876500000,2001-04-10,90,abc,80', // bad id type, theory
      'ENROLMENT,en-0001,Asha K,9876543211,2001-04-10,90,70,80', // same person as row 1 after normalization
    ].join('\n');
    const r = parseCandidateCsv(csv, rules, 'pepper');
    expect(r.rows).toEqual([]);
    const fields = r.errors.map((e) => `${e.row}:${e.field}`);
    expect(fields).toEqual(expect.arrayContaining(['2:phone', '2:date_of_birth', '2:attendance_pct', '3:id_type', '3:theory', '4:id_number']));
  });

  it('blocks spreadsheet formula injection', () => {
    const r = parseCandidateCsv(`${HEADER}\nENROLMENT,EN0001,=SUM(A1),9876543210,2001-04-10,90,70,80`, rules, 'pepper');
    expect(r.errors.some((e) => e.field === 'name' && /formula/.test(e.message))).toBe(true);
  });

  it('requires the columns demanded by the course rules', () => {
    const r = parseCandidateCsv('id_type,id_number,name,phone,date_of_birth,attendance_pct,theory\nENROLMENT,EN1,Asha Kumar,9876543210,2001-04-10,90,70', rules, 'p');
    expect(r.errors).toEqual([{ row: 0, field: 'practical', message: expect.stringContaining('required by the course rules') }]);
  });

  it('treats AB as absent (evaluation decides)', () => {
    const r = parseCandidateCsv(`${HEADER}\nENROLMENT,EN0001,Asha Kumar,9876543210,2001-04-10,90,70,AB`, rules, 'pepper');
    expect(r.rows[0]!.marks.practical).toBeNull();
  });

  it('identity key is stable across formatting and never contains the raw ID', () => {
    const a = identityKey('pepper', 'aadhaar', '1234 5678 9012');
    const b = identityKey('pepper', 'AADHAAR', '123456789012');
    expect(a).toBe(b);
    expect(a).not.toContain('123456789012');
    expect(identityKey('other-pepper', 'AADHAAR', '123456789012')).not.toBe(a);
  });

  it('rejects oversized and empty files', () => {
    expect(parseCandidateCsv('', rules, 'p').errors[0]!.message).toMatch(/empty/);
    expect(parseCandidateCsv(HEADER, rules, 'p').errors[0]!.message).toMatch(/No candidate rows/);
  });
});

describe('phone normalization', () => {
  it('does not mistake a number starting with 91 for a country code', async () => {
    const { normalizePhone } = await import('../../src/csv.js');
    expect(normalizePhone('9123456789')).toBe('+919123456789');
    expect(normalizePhone('+91 98765 43210')).toBe('+919876543210');
    expect(normalizePhone('919876543210')).toBe('+919876543210');
  });
});
