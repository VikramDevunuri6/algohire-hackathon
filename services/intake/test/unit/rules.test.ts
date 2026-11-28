import { describe, expect, it } from 'vitest';
import { evaluate, ruleSetSchema } from '../../src/rules.js';

const rules = ruleSetSchema.parse({
  minAttendancePct: 75,
  components: [
    { key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40 },
    { key: 'practical', label: 'Practical', maxMarks: 50, minMarks: 25, required: true },
  ],
  minTotalPct: 50,
});

describe('rule evaluation', () => {
  it('qualifies a candidate meeting every criterion and explains each', () => {
    const r = evaluate(rules, { attendancePct: 80, marks: { theory: 60, practical: 30 } });
    expect(r.qualified).toBe(true);
    expect(r.reasons.map((x) => x.criterion)).toEqual(['attendance', 'theory', 'practical', 'total']);
  });

  it('fails on attendance alone and says why', () => {
    const r = evaluate(rules, { attendancePct: 74.9, marks: { theory: 90, practical: 50 } });
    expect(r.qualified).toBe(false);
    expect(r.reasons.find((x) => !x.passed)?.criterion).toBe('attendance');
  });

  it('a missing required practical fails', () => {
    const r = evaluate(rules, { attendancePct: 90, marks: { theory: 90, practical: null } });
    expect(r.qualified).toBe(false);
    expect(r.reasons.find((x) => x.criterion === 'practical')?.actual).toBe('missing');
  });

  it('applies the aggregate threshold', () => {
    const r = evaluate(rules, { attendancePct: 90, marks: { theory: 40, practical: 25 } }); // 65/150 = 43%
    expect(r.qualified).toBe(false);
    expect(r.reasons.find((x) => x.criterion === 'total')?.passed).toBe(false);
  });

  it('rejects malformed rule documents (rules are data, so they are validated like input)', () => {
    expect(() => ruleSetSchema.parse({ minAttendancePct: 120, components: [] })).toThrow();
    expect(() =>
      ruleSetSchema.parse({ minAttendancePct: 50, components: [{ key: 'theory', label: 'T', maxMarks: 10, minMarks: 20 }] }),
    ).toThrow(/minMarks exceeds maxMarks/);
  });
});
