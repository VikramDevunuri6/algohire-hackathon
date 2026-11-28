import { createHash } from 'node:crypto';
import type { Principal } from '@skillpass/shared';

export const STATE: Principal = { sub: 'u-state-1', role: 'STATE', name: 'State Officer' };
export const QUALITY: Principal = { sub: 'u-quality-1', role: 'QUALITY', name: 'Quality Reviewer' };
export const CENTRE_A: Principal = { sub: 'u-centre-a', role: 'CENTRE', name: 'Centre A', centreId: 'centre-a', districtId: 'district-1' };
export const CENTRE_B: Principal = { sub: 'u-centre-b', role: 'CENTRE', name: 'Centre B', centreId: 'centre-b', districtId: 'district-2' };
export const OFFICER_1: Principal = { sub: 'u-officer-1', role: 'DISTRICT_OFFICER', name: 'Officer One', districtId: 'district-1' };
export const OFFICER_2: Principal = { sub: 'u-officer-2', role: 'DISTRICT_OFFICER', name: 'Officer Two', districtId: 'district-1' };
export const OFFICER_3: Principal = { sub: 'u-officer-3', role: 'DISTRICT_OFFICER', name: 'Officer Three', districtId: 'district-1' };
export const OFFICER_OTHER: Principal = { sub: 'u-officer-9', role: 'DISTRICT_OFFICER', name: 'Other District', districtId: 'district-2' };

export const DEFAULT_RULES = {
  minAttendancePct: 75,
  components: [
    { key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40, required: true },
    { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 50, required: true },
  ],
};

const FIRST = ['Asha', 'Ravi', 'Meena', 'Arjun', 'Kavya', 'Suresh', 'Divya', 'Kiran', 'Lakshmi', 'Manoj'];
const LAST = ['Kumar', 'Sharma', 'Reddy', 'Nair', 'Patel', 'Singh', 'Das', 'Iyer', 'Rao', 'Gupta'];

/** Builds a valid CSV of `n` candidates; `fail` row indexes get failing marks. */
export function candidateCsv(n: number, opts: { seed?: string; fail?: number[] } = {}): string {
  const seed = opts.seed ?? Math.random().toString(36).slice(2, 8);
  const lines = ['id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical'];
  for (let i = 0; i < n; i++) {
    const fail = opts.fail?.includes(i);
    const name = `${FIRST[i % 10]} ${LAST[Math.floor(i / 10) % 10]}`;
    // Derived from the whole seed so different batches never share phone numbers.
    const base = parseInt(createHash('sha1').update(seed).digest('hex').slice(0, 8), 16);
    const phone = `9${String(100000000 + ((base + i * 7919) % 899999999)).padStart(9, '0')}`;
    lines.push(`ENROLMENT,${seed.toUpperCase()}${String(i).padStart(5, '0')},${name},${phone},2001-04-1${i % 10},${fail ? 60 : 90},${fail ? 20 : 70},80`);
  }
  return lines.join('\n');
}
