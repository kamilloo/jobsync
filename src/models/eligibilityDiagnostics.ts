import { z } from "zod";
import { rejectionReasonCodeSchema, type EligibilityAssessment } from "./eligibility.schema";

export const rejectionReasonLabels = {
  role_outside_target: "Role outside target profile",
  excluded_company: "Excluded company",
  excluded_specialty_or_frontend_role: "Excluded specialty or frontend role",
  explicit_location_restriction_or_hybrid_posting: "Location restriction or hybrid posting",
  location_excludes_poland: "Location excludes Poland",
  mandatory_office_or_nonremote: "Mandatory office or nonremote work",
} as const;

const missingCode = "missing_reason_code";
const knownCodes: readonly string[] = Object.keys(rejectionReasonLabels);
const countSchema = z.number().int().nonnegative();

// Only a service-supplied code identical to the missing bucket carries this flag.
const categorySchema = z.object({
  code: rejectionReasonCodeSchema,
  count: countSchema.positive(),
  serviceCode: z.literal(true).optional(),
}).refine(({ code, serviceCode }) => !serviceCode || code === missingCode);

const diagnosticsSchema = z.object({
  version: z.literal(1),
  // Present when discovery continued with only a subset of configured boards.
  partialBoards: z.literal(true).optional().catch(undefined),
  evaluated: countSchema,
  eligible: countSchema,
  review: countSchema,
  rejected: countSchema,
  passing: countSchema,
  rejectionRate: z.number().min(0).max(1).nullable(),
  rejectionCountsByReason: z.array(categorySchema),
}).refine((value) => {
  const { eligible, review, rejected, evaluated, passing, rejectionRate, rejectionCountsByReason } = value;
  const categories = new Set(rejectionCountsByReason.map(({ code, serviceCode }) => serviceCode ? null : code));
  return eligible + review === passing
    && passing + rejected === evaluated
    && rejectionRate === (evaluated === 0 ? null : rejected / evaluated)
    && categories.size === rejectionCountsByReason.length
    && rejectionCountsByReason.reduce((total, category) => total + category.count, 0) === rejected;
});

export type EligibilityDiagnostics = z.infer<typeof diagnosticsSchema>;
type Category = z.infer<typeof categorySchema>;

export function parseEligibilityDiagnostics(value: unknown, stageCount: number): EligibilityDiagnostics | undefined {
  const result = diagnosticsSchema.safeParse(value);
  if (result.success && result.data.passing === stageCount) return result.data;
}

export function rejectionCategoryLabel({ code, serviceCode }: Category): string {
  if (code === missingCode && !serviceCode) return "Reason unavailable from the eligibility service";
  if (Object.hasOwn(rejectionReasonLabels, code)) {
    return rejectionReasonLabels[code as keyof typeof rejectionReasonLabels];
  }
  return `Unrecognized eligibility reason (${code})`;
}

export function summarizeEligibility(assessments: readonly EligibilityAssessment[]): EligibilityDiagnostics {
  const counts = { eligible: 0, review: 0, rejected: 0 };
  const reasons = new Map<string | undefined, number>();
  for (const assessment of assessments) {
    counts[assessment.eligibility]++;
    if (assessment.eligibility === "rejected") {
      const code = assessment.primary_rejection_reason_code;
      reasons.set(code, (reasons.get(code) ?? 0) + 1);
    }
  }

  // Evaluator precedence, then unknown service codes in code-point order,
  // then the missing-attribution bucket.
  const unknownCodes = [...reasons.keys()].filter(
    (code): code is string => code !== undefined && !knownCodes.includes(code),
  ).sort();

  const rejectionCountsByReason: Category[] = [];
  for (const code of [...knownCodes, ...unknownCodes, undefined]) {
    const count = reasons.get(code);
    if (count === undefined) continue;
    rejectionCountsByReason.push({
      code: code ?? missingCode,
      count,
      ...(code === missingCode && { serviceCode: true }),
    });
  }

  const evaluated = assessments.length;
  return {
    version: 1,
    ...counts,
    evaluated,
    passing: counts.eligible + counts.review,
    rejectionRate: evaluated === 0 ? null : counts.rejected / evaluated,
    rejectionCountsByReason,
  };
}
