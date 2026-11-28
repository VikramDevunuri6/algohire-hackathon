import { z } from 'zod';

/**
 * Course qualifying rules are data, not code. The state office edits this document; every edit
 * becomes a new immutable rule version. Supported criteria cover the brief ("minimum attendance,
 * minimum marks, sometimes a practical") plus an optional aggregate threshold.
 */
export const assessmentComponentSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/, 'lowercase key, e.g. "theory"'),
  label: z.string().min(1).max(60),
  maxMarks: z.number().positive().max(1000),
  minMarks: z.number().min(0),
  /** A required component must be present and passed; an optional one is only checked if present. */
  required: z.boolean().default(true),
});

export const ruleSetSchema = z
  .object({
    minAttendancePct: z.number().min(0).max(100),
    components: z.array(assessmentComponentSchema).min(1).max(10),
    /** Optional: total of all components as % of total max marks. */
    minTotalPct: z.number().min(0).max(100).optional(),
  })
  .superRefine((r, ctx) => {
    const keys = new Set<string>();
    r.components.forEach((c, i) => {
      if (keys.has(c.key)) ctx.addIssue({ code: 'custom', path: ['components', i, 'key'], message: 'duplicate component key' });
      keys.add(c.key);
      if (c.minMarks > c.maxMarks) ctx.addIssue({ code: 'custom', path: ['components', i, 'minMarks'], message: 'minMarks exceeds maxMarks' });
    });
  });

export type RuleSet = z.infer<typeof ruleSetSchema>;

export interface CandidateScores {
  attendancePct: number;
  marks: Record<string, number | null>;
}

export interface CriterionResult {
  criterion: string;
  required: string;
  actual: string;
  passed: boolean;
}

export interface Evaluation {
  qualified: boolean;
  reasons: CriterionResult[];
}

/** Pure, deterministic evaluation: the same rules and scores always give the same answer. */
export function evaluate(rules: RuleSet, s: CandidateScores): Evaluation {
  const reasons: CriterionResult[] = [];
  reasons.push({
    criterion: 'attendance',
    required: `>= ${rules.minAttendancePct}%`,
    actual: `${s.attendancePct}%`,
    passed: s.attendancePct >= rules.minAttendancePct,
  });
  let total = 0;
  let totalMax = 0;
  for (const c of rules.components) {
    const v = s.marks[c.key];
    if (v === null || v === undefined) {
      if (c.required) reasons.push({ criterion: c.key, required: `>= ${c.minMarks}/${c.maxMarks}`, actual: 'missing', passed: false });
      continue;
    }
    total += v;
    totalMax += c.maxMarks;
    reasons.push({ criterion: c.key, required: `>= ${c.minMarks}/${c.maxMarks}`, actual: `${v}/${c.maxMarks}`, passed: v >= c.minMarks });
  }
  if (rules.minTotalPct !== undefined) {
    const pct = totalMax > 0 ? Math.round((total / totalMax) * 10000) / 100 : 0;
    reasons.push({ criterion: 'total', required: `>= ${rules.minTotalPct}%`, actual: `${pct}%`, passed: pct >= rules.minTotalPct });
  }
  return { qualified: reasons.every((r) => r.passed), reasons };
}
