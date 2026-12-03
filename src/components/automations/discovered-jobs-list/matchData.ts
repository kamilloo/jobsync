import { isAnalyzedMatch } from "@/lib/ai/jobMatch/matchResult";
import type { DiscoveredJob } from "@/models/automation.model";

// A job is "un-analyzed" only when matchData explicitly marks it so (Greenhouse
// floor survivors). Legacy jobs have no flag but carry a real AI score, so they
// count as analyzed.
export function isAnalyzed(job: DiscoveredJob): boolean {
  return isAnalyzedMatch(job.matchData);
}
