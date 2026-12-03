import type { StoredEligibilityAssessment } from "@/models/eligibility.schema";
import type { FunnelStage } from "@/models/automation.model";

export const reviewAssessment = {
  assessedAt: "2026-12-03T17:45:00.000Z",
  key: "jobsync:default:https://example.com/jobs/123",
  eligibility: "review",
  score: 51,
  ai_transition_score: 85,
  reasons: ["Relevant backend engineering experience", "Python"],
  concerns: ["Live official application endpoint not yet verified"],
  evidence: ["Python"],
  ai_analyzed: false,
  ai_backend: null,
  eligibility_factors: { location: "eligible", remote: "review" },
} satisfies StoredEligibilityAssessment;

export const eligibilityStage = {
  key: "eligibility",
  label: "Passed eligibility",
  count: 2,
  eligibilityDiagnostics: {
    version: 1,
    evaluated: 4,
    eligible: 1,
    review: 1,
    rejected: 2,
    passing: 2,
    rejectionRate: 0.5,
    rejectionCountsByReason: [
      { code: "future_reason", count: 1 },
      { code: "missing_reason_code", count: 1 },
    ],
  },
} satisfies FunnelStage;
