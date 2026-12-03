import { buildPrerankMatchData, buildLlmMatchData } from "@/lib/ai/jobMatch/matchResult";
import type {
  Automation,
  FunnelStage,
} from "@/models/automation.model";
import type { AtsProvider } from "../ats/types";
import { filterAtsLocations, runAtsPipeline } from "../ats/pipeline";
import type { ScoredJob } from "../ats/pipeline";
import { dedupeJobs } from "../utils";
import { getExistingJobDedupeMap } from "@/lib/jobs/jobDedupe";
import { automationLogger } from "@/lib/automation-logger";
import { log } from "@/lib/telemetry";
import type { BoardFailure, RunnerResult, ResumeWithSections } from "./types";
import { getAutomationMatchLimit } from "./aiSettings";
import { resolveAiConfig } from "@/lib/ai/aiConfig";
import { parseAtsConfig } from "./config";
import { extractResumeSkills } from "./resumeText";
import { buildSkillTerms } from "./skillTags";
import { persistDiscoveredJob, scalePrerank } from "./persist";
import { matchJobToResume } from "./match";
import { finalizeRun } from "./finalize";
import {
  EligibilityError,
  evaluateEligibility,
  readEligibilityConfig,
  type EligibilityAssessment,
} from "./eligibility";
import type { JobDetails } from "../types";

export async function runAtsRun(
  automation: Automation,
  provider: AtsProvider,
  runId: string,
  resume: ResumeWithSections,
  signal?: AbortSignal,
): Promise<RunnerResult> {
  const label = `[${provider.label}]`;
  const config = parseAtsConfig(automation.sourceConfig, automation.jobBoard);

  let jobsSearched = 0;
  let jobsDeduplicated = 0;
  let boardErrors: BoardFailure[] = [];
  let evaluatingEligibility = false;

  try {
    signal?.throwIfAborted();
    if (!config || config.companies.length === 0) {
      automationLogger.log(
        automation.id,
        "error",
        `${label} No companies configured`,
      );
      automationLogger.endRun(automation.id);
      return await finalizeRun(runId, {
        status: "failed",
        errorMessage: "no_companies",
        jobsSearched: 0,
        jobsDeduplicated: 0,
        jobsProcessed: 0,
        jobsMatched: 0,
        jobsSaved: 0,
      });
    }

    automationLogger.log(
      automation.id,
      "info",
      `${label} Fetching ${config.companies.length} companies...`,
    );

    const { jobs, errors } = await provider.search(config.companies);

    for (const err of errors) {
      automationLogger.log(
        automation.id,
        "warning",
        `${label} Board '${err.token}' ${err.reason} — skipped`,
      );
    }

    const nameByToken = new Map(config.companies.map((c) => [c.token, c.name]));
    boardErrors = errors.map((e) => ({
      token: e.token,
      name: nameByToken.get(e.token) ?? e.token,
      reason: e.reason,
    }));
    const total = config.companies.length;
    jobsSearched = jobs.length;
    signal?.throwIfAborted();

    if (errors.length > 0 && errors.length === total) {
      const message = `All ${total} boards unreachable`;
      automationLogger.log(automation.id, "error", `${label} ${message}`);
      automationLogger.endRun(automation.id);
      return await finalizeRun(runId, {
        status: "failed",
        errorMessage: message,
        boardErrors,
        jobsSearched: 0,
        jobsDeduplicated: 0,
        jobsProcessed: 0,
        jobsMatched: 0,
        jobsSaved: 0,
      });
    }

    const boardNote =
      errors.length > 0 ? `${errors.length} of ${total} boards unreachable` : null;
    // One place decides the terminal status for every completed path below.
    const outcome = (aiError: string | null) => ({
      status: aiError || boardNote ? ("completed_with_errors" as const) : ("completed" as const),
      // Joined only for Run History; notifications read aiError directly.
      errorMessage: [aiError, boardNote].filter(Boolean).join("; ") || undefined,
      aiError: aiError ?? undefined,
      boardErrors,
    });

    automationLogger.log(
      automation.id,
      "success",
      `${label} Fetched ${jobsSearched} jobs across ${config.companies.length} boards`,
      { jobsSearched },
    );

    // Dedup against existing jobs and within this batch.
    const existingKeys = await getExistingJobDedupeMap(automation.userId);
    const dedupedJobs = dedupeJobs(jobs, existingKeys);
    jobsDeduplicated = dedupedJobs.length;

    automationLogger.log(
      automation.id,
      "info",
      `${label} ${jobsDeduplicated} new jobs after dedup`,
      { jobsDeduplicated },
    );

    signal?.throwIfAborted();
    evaluatingEligibility = true;
    const eligibilityConfig = readEligibilityConfig();
    evaluatingEligibility = eligibilityConfig.enabled;

    if (!eligibilityConfig.enabled && jobsDeduplicated === 0) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} All fetched jobs already saved — nothing new to process`,
      );
      signal?.throwIfAborted();
      automationLogger.endRun(automation.id);
      return await finalizeRun(runId, {
        ...outcome(null),
        jobsSearched,
        jobsDeduplicated: 0,
        jobsProcessed: 0,
        jobsMatched: 0,
        jobsSaved: 0,
      });
    }

    const approved = new Map<JobDetails, EligibilityAssessment>();
    let candidates = dedupedJobs;
    let afterLocation: { deduped: number; located: number | null } | undefined;

    if (eligibilityConfig.enabled) {
      const located = filterAtsLocations(dedupedJobs, config);
      const toEvaluate = located ?? dedupedJobs;
      afterLocation = { deduped: jobsDeduplicated, located: located?.length ?? null };

      if (located) {
        automationLogger.log(
          automation.id,
          "info",
          `${label} ${located.length} jobs remaining after strict location filter`,
        );
      }
      automationLogger.log(
        automation.id,
        "info",
        `${label} Sending ${toEvaluate.length} jobs for eligibility evaluation`,
      );
      signal?.throwIfAborted();
      const assessments = toEvaluate.length
        ? await evaluateEligibility(toEvaluate, { signal, config: eligibilityConfig })
        : [];
      signal?.throwIfAborted();

      if (assessments.length !== toEvaluate.length) {
        throw new EligibilityError("count_mismatch", "Eligibility returned an unexpected number of assessments.");
      }

      const counts = { eligible: 0, review: 0, rejected: 0 };
      // The client validates the count and ordered URL-based identity for
      // every chunk. Keep each complete assessment by job object for this run.
      assessments.forEach((assessment, index) => {
        counts[assessment.eligibility]++;
        if (assessment.eligibility !== "rejected") {
          approved.set(toEvaluate[index], assessment);
        }
      });
      candidates = [...approved.keys()];
      automationLogger.log(
        automation.id,
        "info",
        `${label} Eligibility evaluated ${toEvaluate.length} jobs: ${counts.eligible} eligible, ${counts.review} for review, ${counts.rejected} rejected, ${approved.size} passing`,
      );
    }
    evaluatingEligibility = false;

    const resumeSkills = extractResumeSkills(resume);
    const skillTerms = buildSkillTerms(resume);

    // The distinct pool scoreJob actually ranks against. Surfacing it makes a
    // thin search visible instead of showing up only as an unexplained zero.
    const termCount = new Set(
      [...config.keywords, ...resumeSkills]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ).size;
    if (candidates.length > 0) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} Ranking against ${termCount} search term(s) (${config.keywords.length} keyword(s) + ${resumeSkills.length} resume skill(s))`,
      );
    }

    const pipeline = runAtsPipeline(candidates, config, resumeSkills, {
      corpus: jobs,
      k: config.topK,
      afterLocation,
    });

    if (!afterLocation && pipeline.funnel.located !== null) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} ${pipeline.funnel.located} jobs remaining after strict location filter`,
      );
    }

    const capped =
      pipeline.funnel.floorSurvivors > pipeline.funnel.relevant
        ? ` (capped to ${pipeline.funnel.relevant})`
        : "";
    automationLogger.log(
      automation.id,
      "info",
      `${label} ${pipeline.funnel.floorSurvivors} jobs cleared the relevance floor${capped}`,
    );
    if (pipeline.funnel.scoreCut > 0) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} ${pipeline.funnel.scoreCut} of them too weakly related to analyze — skipped`,
      );
    }

    const buildFunnel = (analyzed: number, highlighted: number): string => {
      const stages: FunnelStage[] = [
        { key: "fetched", label: "Fetched", count: jobsSearched },
        { key: "dedup", label: "New", count: jobsDeduplicated },
      ];
      if (pipeline.funnel.located !== null) {
        stages.push({
          key: "located",
          label: "In location",
          count: pipeline.funnel.located,
        });
      }
      if (eligibilityConfig.enabled) {
        stages.push({ key: "eligibility", label: "Passed eligibility", count: approved.size });
      }
      stages.push({
        key: "floor",
        label: "Relevant",
        count: pipeline.funnel.relevant,
      });
      stages.push({ key: "analyzed", label: "Analyzed", count: analyzed });
      stages.push({
        key: "highlighted",
        label: "Strong match",
        count: highlighted,
      });
      return JSON.stringify(stages);
    };

    if (pipeline.funnel.relevant === 0) {
      const locationReason = `none of the ${jobsDeduplicated} new job(s) matched your location filter (${config.locations.join(", ")})`;
      let reason: string;
      if (eligibilityConfig.enabled) {
        if (jobsDeduplicated === 0) {
          reason = "no new jobs after deduplication";
        } else if (pipeline.funnel.located === 0) {
          reason = locationReason;
        } else if (approved.size === 0) {
          reason = "all evaluated jobs were rejected by eligibility";
        } else {
          reason = `none of the ${approved.size} job(s) passing eligibility cleared lexical relevance`;
        }
      } else {
        // Distinguish an exhausted board from a search with no lexical matches.
        const beforeDedup = runAtsPipeline(jobs, config, resumeSkills, {
          corpus: jobs,
          k: config.topK,
        });
        if (beforeDedup.funnel.relevant > 0) {
          reason = `all ${beforeDedup.funnel.relevant} matching job(s) on these boards are already in your list — no new postings since the last run`;
        } else if (pipeline.funnel.located === 0) {
          reason = locationReason;
        } else {
          const checked = pipeline.funnel.located ?? jobsDeduplicated;
          reason = `none of the ${checked} job(s) checked contained any of your ${termCount} search term(s)`;
        }
      }
      signal?.throwIfAborted();
      automationLogger.log(
        automation.id,
        "warning",
        `${label} No relevant jobs found — ${reason}. Run complete.`,
      );
      signal?.throwIfAborted();
      automationLogger.endRun(automation.id);
      return await finalizeRun(runId, {
        ...outcome(null),
        funnelStats: buildFunnel(0, 0),
        jobsSearched,
        jobsDeduplicated,
        jobsProcessed: 0,
        jobsMatched: 0,
        jobsSaved: 0,
      });
    }

    const { config: ai } = await resolveAiConfig(automation.userId, "automation_match");
    const limit = getAutomationMatchLimit(ai.provider);

    let jobsSaved = 0;
    let jobsTagged = 0;
    let analyzed = 0;
    let highlighted = 0;
    let belowThreshold = 0;
    let aiError: string | null = null;

    // Save the un-analyzed tier (floor survivors beyond the top-K).
    if (signal?.aborted) {
      automationLogger.log(
        automation.id,
        "warning",
        `${label} Run aborted by user`,
      );
    }
    if (config.saveUnanalyzed) {
      for (const scored of pipeline.toSaveUnanalyzed) {
        if (signal?.aborted) break;
        try {
          const { saved, tagsApplied } = await persistDiscoveredJob(
            automation,
            scored.job,
            scalePrerank(scored.score),
            buildPrerankMatchData({
              prerankScore: scored.score,
              prerankComponents: scored.components,
            }),
            skillTerms,
          );
          if (saved) {
            jobsSaved++;
            if (tagsApplied > 0) jobsTagged++;
          }
        } catch (err) {
          log.error("[ATS] Failed to save listing", {
            "automation.id": automation.id,
            provider: provider.label,
            error: String(err),
          });
        }
      }
    }

    // LLM-analyze the top-K.
    const totalToAnalyze = pipeline.toAnalyze.length;
    automationLogger.log(
      automation.id,
      "info",
      `${label} Running LLM analysis on top ${totalToAnalyze}...`,
    );

    const analyzeJob = async (scored: ScoredJob): Promise<void> => {
      // Queued tasks bail silently as slots free; the abort is logged once
      // after all dispatched tasks settle.
      if (signal?.aborted) return;

      const saveUnanalyzed = async () => {
        try {
          const { saved, tagsApplied } = await persistDiscoveredJob(
            automation,
            scored.job,
            scalePrerank(scored.score),
            buildPrerankMatchData({
              prerankScore: scored.score,
              prerankComponents: scored.components,
            }),
            skillTerms,
          );
          if (saved) {
            jobsSaved++;
            if (tagsApplied > 0) jobsTagged++;
          }
        } catch (err) {
          log.error("[ATS] Failed to save listing", {
            "automation.id": automation.id,
            provider: provider.label,
            error: String(err),
          });
        }
      };

      if (aiError) {
        await saveUnanalyzed();
        return;
      }

      automationLogger.log(
        automation.id,
        "info",
        `${label} Analyzing: ${scored.job.title} at ${scored.job.company}`,
      );

      const matchResult = await matchJobToResume(
        scored.job,
        resume,
        automation.jobBoard,
        ai,
        automation.userId,
        signal,
      );

      // Abort may have fired mid-call; bail before saving this job. This
      // check must come before the failure branch below, since an aborted
      // match resolves as a non-ai_unavailable failure and would otherwise
      // incorrectly saveUnanalyzed() a cancelled run's job.
      if (signal?.aborted) return;

      if (!matchResult.success) {
        if (matchResult.error === "ai_unavailable") {
          // Only the first concurrent task to fail logs; siblings stay quiet.
          if (!aiError) {
            aiError = `AI provider (${ai.provider}) is not available.`;
            automationLogger.log(automation.id, "error", aiError);
          }
        } else {
          automationLogger.log(
            automation.id,
            "warning",
            `${label} LLM match failed: ${matchResult.error}`,
          );
        }
        await saveUnanalyzed();
        return;
      }

      analyzed++;
      const isStrong = matchResult.score >= automation.matchThreshold;
      if (isStrong) highlighted++;
      else belowThreshold++;

      automationLogger.log(
        automation.id,
        isStrong ? "success" : "info",
        `${label} Analyzed ${analyzed}/${totalToAnalyze}: ${scored.job.title} — ${matchResult.score}%${isStrong ? "" : ` (below ${automation.matchThreshold}% threshold — not saved)`}`,
        { score: matchResult.score, threshold: automation.matchThreshold },
      );

      if (!isStrong) return;

      try {
        const { saved, tagsApplied } = await persistDiscoveredJob(
          automation,
          scored.job,
          matchResult.score,
          buildLlmMatchData({
            scores: matchResult.data,
            body: matchResult.data.body,
            resume,
            matchedAt: new Date(),
            provider: ai.provider,
            model: ai.modelName,
            prerank: { prerankScore: scored.score, prerankComponents: scored.components },
          }),
          skillTerms,
        );
        if (saved) {
          jobsSaved++;
          if (tagsApplied > 0) jobsTagged++;
        }
      } catch (err) {
        log.error("[ATS] Failed to save analyzed job", {
          "automation.id": automation.id,
          provider: provider.label,
          error: String(err),
        });
      }
    };

    await Promise.allSettled(
      pipeline.toAnalyze.map((scored) => limit(() => analyzeJob(scored))),
    );

    if (signal?.aborted) {
      automationLogger.log(
        automation.id,
        "warning",
        `${label} Run aborted by user`,
      );
    }

    automationLogger.log(
      automation.id,
      "success",
      `${label} LLM analysis complete (${analyzed}/${pipeline.toAnalyze.length} succeeded)`,
    );

    if (belowThreshold > 0) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} ${belowThreshold} analyzed job(s) scored below your ${automation.matchThreshold}% threshold and were not saved`,
      );
    }

    if (jobsSaved > 0) {
      automationLogger.log(
        automation.id,
        "info",
        `${label} Tagged ${jobsTagged} of ${jobsSaved} saved job(s) with skills from your resume`,
      );
    }

    automationLogger.endRun(automation.id);

    return await finalizeRun(runId, {
      ...(signal?.aborted ? { status: "cancelled" as const } : outcome(aiError)),
      funnelStats: buildFunnel(analyzed, highlighted),
      jobsSearched,
      jobsDeduplicated,
      jobsProcessed: analyzed,
      jobsMatched: highlighted,
      jobsSaved,
    });
  } catch (error) {
    const eligibilityCode = error instanceof EligibilityError ? error.code : undefined;
    if (
      signal?.aborted ||
      eligibilityCode === "cancelled" ||
      (!evaluatingEligibility && error instanceof Error && error.name === "AbortError")
    ) {
      automationLogger.log(automation.id, "warning", `${label} Run aborted by user`);
      automationLogger.endRun(automation.id);
      return await finalizeRun(runId, {
        status: "cancelled",
        boardErrors,
        jobsSearched,
        jobsDeduplicated,
        jobsProcessed: 0,
        jobsMatched: 0,
        jobsSaved: 0,
      });
    }

    const eligibilityFailure = evaluatingEligibility || eligibilityCode !== undefined;
    const message = eligibilityFailure
      ? `eligibility_${eligibilityCode ?? "unexpected"}`
      : error instanceof Error ? error.message : "Unknown error";
    automationLogger.log(
      automation.id,
      "error",
      `${label} Run failed: ${message}`,
    );
    automationLogger.endRun(automation.id);
    log.error("[ATS] Run failed", {
      "automation.id": automation.id,
      "run.id": runId,
      provider: provider.label,
      error: message,
    });
    return await finalizeRun(runId, {
      status: "failed",
      errorMessage: message,
      ...(eligibilityFailure && { boardErrors }),
      jobsSearched: eligibilityFailure ? jobsSearched : 0,
      jobsDeduplicated: eligibilityFailure ? jobsDeduplicated : 0,
      jobsProcessed: 0,
      jobsMatched: 0,
      jobsSaved: 0,
    });
  }
}
