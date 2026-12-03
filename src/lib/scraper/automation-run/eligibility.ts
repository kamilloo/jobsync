import "server-only";
import { z } from "zod";
import type { JobDetails } from "../types";

const eligibility = z.enum(["eligible", "review", "rejected"]);
const score = z.number().int().min(0).max(100);
const assessmentSchema = z.object({
  key: z.string().min(1),
  eligibility,
  score,
  ai_transition_score: score,
  reasons: z.array(z.string()),
  concerns: z.array(z.string()),
  evidence: z.array(z.string()),
  ai_analyzed: z.boolean(),
  ai_backend: z.enum(["gemini", "agent"]).nullable(),
  eligibility_factors: z.object({ location: eligibility, remote: eligibility }),
});
const batchResponseSchema = z.object({ assessments: z.array(assessmentSchema) });

export type EligibilityAssessment = z.infer<typeof assessmentSchema>;

export type EligibilityErrorCode =
  | "configuration"
  | "invalid_job_url"
  | "cancelled"
  | "timeout"
  | "network"
  | "batch_limit_exceeded"
  | "http"
  | "invalid_json"
  | "invalid_response"
  | "count_mismatch"
  | "identity_mismatch";

export class EligibilityError extends Error {
  constructor(
    public readonly code: EligibilityErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "EligibilityError";
  }
}

export type EligibilityConfig =
  | { enabled: false }
  | { enabled: true; endpoint: URL; timeoutMs: number; batchSize: number };

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const parsed = URL.parse(trimmed);
  if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
    return parsed;
  }
}

function positiveInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new EligibilityError("configuration", `${name} must be a positive integer no greater than ${max}.`);
  }
  return value;
}

export function readEligibilityConfig(
  env: Record<string, string | undefined> = process.env,
): EligibilityConfig {
  const enabled = env.ELIGIBILITY_ENABLED?.trim();
  if (enabled === undefined || enabled === "false") return { enabled: false };
  if (enabled !== "true") {
    throw new EligibilityError("configuration", "ELIGIBILITY_ENABLED must be true or false.");
  }

  const endpoint = httpUrl(env.ELIGIBILITY_API_URL);
  if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new EligibilityError("configuration", "ELIGIBILITY_API_URL must be an HTTP(S) base URL without credentials, query, or fragment.");
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/v1/evaluate/batch`;

  return {
    enabled: true,
    endpoint,
    timeoutMs: positiveInteger(env, "ELIGIBILITY_API_TIMEOUT_MS", 10_000, 2_147_483_647),
    batchSize: positiveInteger(env, "ELIGIBILITY_BATCH_SIZE", 100),
  };
}

function mapJob(job: JobDetails, index: number) {
  const url = httpUrl(job?.url);
  if (!url || url.username || url.password) {
    throw new EligibilityError("invalid_job_url", `Eligibility job at index ${index} must have an HTTP(S) URL without credentials.`);
  }
  return {
    title: job.title,
    company: job.company,
    location: job.location,
    description: job.description,
    url: url.href,
    isRemote: job.isRemote,
    postedDate: job.postedDate,
    salary: job.salary,
    employmentType: job.employmentType,
    workplaceType: job.workplaceType,
  };
}

function parseBatch(payload: unknown, jobs: ReturnType<typeof mapJob>[], offset: number) {
  const parsed = batchResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new EligibilityError("invalid_response", `Invalid eligibility response for batch starting at index ${offset}.`);
  }
  const { assessments } = parsed.data;
  if (assessments.length !== jobs.length) {
    throw new EligibilityError("count_mismatch", `Expected ${jobs.length} eligibility assessments, received ${assessments.length}, for batch starting at index ${offset}.`);
  }
  for (const [index, job] of jobs.entries()) {
    if (assessments[index].key !== `jobsync:default:${job.url}`) {
      throw new EligibilityError("identity_mismatch", `Unexpected eligibility assessment key at index ${offset + index}.`);
    }
  }
  return assessments;
}

function cancelled(): EligibilityError {
  return new EligibilityError("cancelled", "Eligibility evaluation was cancelled.");
}

async function requestBatch(
  config: Extract<EligibilityConfig, { enabled: true }>,
  jobs: ReturnType<typeof mapJob>[],
  offset: number,
  signal?: AbortSignal,
): Promise<EligibilityAssessment[]> {
  if (signal?.aborted) throw cancelled();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), config.timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let readingBody = false;

  try {
    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jobs }),
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) {
      throw new EligibilityError(
        response.status === 413 ? "batch_limit_exceeded" : "http",
        `Eligibility service returned HTTP ${response.status} for batch starting at index ${offset}.`,
        response.status,
      );
    }
    readingBody = true;
    const payload: unknown = await response.json();
    requestSignal.throwIfAborted();
    return parseBatch(payload, jobs, offset);
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (timeout.signal.aborted) {
      throw new EligibilityError("timeout", `Eligibility request timed out for batch starting at index ${offset}.`);
    }
    if (error instanceof EligibilityError) throw error;
    if (readingBody && error instanceof SyntaxError) {
      throw new EligibilityError("invalid_json", `Eligibility service returned invalid JSON for batch starting at index ${offset}.`);
    }
    throw new EligibilityError("network", `Eligibility request failed for batch starting at index ${offset}.`);
  } finally {
    clearTimeout(timer);
  }
}

export async function evaluateEligibility(
  jobs: readonly JobDetails[],
  options: { signal?: AbortSignal; config?: EligibilityConfig } = {},
): Promise<EligibilityAssessment[]> {
  if (jobs.length === 0) return [];
  const config = options.config ?? readEligibilityConfig();
  if (!config.enabled) return [];
  if (options.signal?.aborted) throw cancelled();

  const mappedJobs = jobs.map(mapJob);
  const assessments: EligibilityAssessment[] = [];
  for (let offset = 0; offset < mappedJobs.length; offset += config.batchSize) {
    const batch = mappedJobs.slice(offset, offset + config.batchSize);
    const results = await requestBatch(config, batch, offset, options.signal);
    for (const result of results) assessments.push(result);
  }
  if (options.signal?.aborted) throw cancelled();
  return assessments;
}
