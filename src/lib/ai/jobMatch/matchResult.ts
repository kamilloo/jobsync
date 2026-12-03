import { z } from "zod";
import { storedEligibilityAssessmentSchema, type StoredEligibilityAssessment } from "@/models/eligibility.schema";
import type { JobMatchData, JobMatchScores, PrerankComponents } from "@/models/ai.schemas";
import type { DescriptionCompleteness } from "@/models/job.model";

export const UNANALYZED_MATCH_MARKER = '"analyzed":false';
export const UNANALYZED_MATCH_FILTER = { matchData: { contains: UNANALYZED_MATCH_MARKER } };

type Prerank = { prerankScore: number; prerankComponents: PrerankComponents };

export function buildPrerankMatchData(prerank: Prerank, eligibilityAssessment?: StoredEligibilityAssessment): string {
  return JSON.stringify({ ...prerank, analyzed: false, eligibilityAssessment });
}

export function buildLlmMatchData(input: {
  scores: JobMatchScores;
  body: string;
  resume?: { id: string; title: string };
  provider?: string;
  model?: string;
  surface?: string;
  matchedAt: Date;
  prerank?: Prerank;
  eligibilityAssessment?: StoredEligibilityAssessment;
  descriptionCompleteness?: DescriptionCompleteness;
}): string {
  return JSON.stringify({
    matchScore: input.scores.matchScore,
    recommendation: input.scores.recommendation,
    body: input.body,
    resumeId: input.resume?.id,
    resumeTitle: input.resume?.title,
    matchedAt: input.matchedAt.toISOString(),
    provider: input.provider,
    model: input.model,
    surface: input.surface,
    ...input.prerank,
    descriptionCompleteness: input.descriptionCompleteness,
    analyzed: true,
    eligibilityAssessment: input.eligibilityAssessment,
  } satisfies JobMatchData);
}

function isMatchDataObject(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

export function readMatchDataObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const data: unknown = JSON.parse(raw);
    return isMatchDataObject(data) ? data : null;
  } catch {
    return null;
  }
}

const storedMatchSchema = z.object({
  analyzed: z.boolean().optional().catch(undefined),
  matchScore: z.number().optional().catch(undefined),
  recommendation: z.enum(["strong match", "good match", "partial match", "weak match"]).optional().catch(undefined),
  body: z.string().optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  resumeId: z.string().optional().catch(undefined),
  resumeTitle: z.string().optional().catch(undefined),
  matchedAt: z.string().optional().catch(undefined),
  provider: z.string().optional().catch(undefined),
  model: z.string().optional().catch(undefined),
  surface: z.string().optional().catch(undefined),
  descriptionCompleteness: z.enum(["title-only", "partial", "full"]).optional().catch(undefined),
  prerankScore: z.number().optional().catch(undefined),
  prerankComponents: z.object({
    titleScore: z.number(),
    keywordScore: z.number(),
    locScore: z.number(),
    titleHits: z.array(z.string()),
    keywordHits: z.array(z.string()),
  }).optional().catch(undefined),
  eligibilityAssessment: storedEligibilityAssessmentSchema.optional().catch(undefined),
});

export function parseMatchData(raw: string | null | undefined): JobMatchData | null {
  const result = storedMatchSchema.safeParse(readMatchDataObject(raw));
  return result.success ? result.data : null;
}

export function isAnalyzedMatch(raw: string | null | undefined): boolean {
  return readMatchDataObject(raw)?.analyzed !== false;
}
