import { z } from "zod";

// Bound stored attribution size while allowing future service codes.
// Codes are 1–128 characters and cannot be whitespace alone.
export const rejectionReasonCodeSchema = z.string().min(1).max(128)
  .refine((value) => value.trim().length > 0);

const eligibility = z.enum(["eligible", "review", "rejected"]);
const score = z.number().int().min(0).max(100);
const assessmentFields = z.object({
  key: z.string().min(1),
  eligibility,
  score,
  ai_transition_score: score,
  reasons: z.array(z.string()),
  concerns: z.array(z.string()),
  evidence: z.array(z.string()),
  ai_analyzed: z.boolean(),
  ai_backend: z.enum(["gemini", "agent"]).nullable(),
  primary_rejection_reason_code: rejectionReasonCodeSchema.optional(),
  eligibility_factors: z.object({ location: eligibility, remote: eligibility }),
});

export const eligibilityAssessmentSchema = assessmentFields.refine(
  (assessment) => assessment.eligibility === "rejected" || assessment.primary_rejection_reason_code === undefined,
  { path: ["primary_rejection_reason_code"], message: "Passing assessments cannot have a rejection code" },
);

export const storedEligibilityAssessmentSchema = assessmentFields.extend({
  eligibility: z.enum(["eligible", "review"]),
  assessedAt: z.iso.datetime(),
}).refine(
  (assessment) => assessment.primary_rejection_reason_code === undefined,
  { path: ["primary_rejection_reason_code"], message: "Passing assessments cannot have a rejection code" },
);

export type EligibilityAssessment = z.infer<typeof eligibilityAssessmentSchema>;
export type StoredEligibilityAssessment = z.infer<typeof storedEligibilityAssessmentSchema>;
