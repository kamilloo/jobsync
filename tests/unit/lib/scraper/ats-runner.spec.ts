import { parseFunnel } from "@/lib/scraper/parseFunnel";
import { runAtsPipeline } from "@/lib/scraper/ats/pipeline";
import { log } from "@/lib/telemetry";
import { PrismaClient } from "@/generated/prisma/client";

const prisma = new PrismaClient({} as never);

vi.mock("@/generated/prisma/client", () => {
  const m = {
    automationRun: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    automation: { findUnique: vi.fn(), update: vi.fn() },
    resume: { findUnique: vi.fn() },
    userSettings: { findUnique: vi.fn() },
    job: { findMany: vi.fn(), create: vi.fn() },
    jobTitle: { findUnique: vi.fn(), create: vi.fn() },
    location: { findUnique: vi.fn(), create: vi.fn() },
    company: { findUnique: vi.fn(), create: vi.fn() },
    jobSource: { findUnique: vi.fn(), create: vi.fn() },
    jobStatus: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
    jobStage: { create: vi.fn() },
    jobStageType: {
      findUnique: vi.fn(),
      aggregate: vi.fn(),
      create: vi.fn(),
    },
  };
  return {
    PrismaClient: vi.fn(function () {
      return m;
    }),
  };
});

vi.mock("@/lib/scraper/greenhouse", () => ({
  searchGreenhouseJobs: vi.fn(),
}));

vi.mock("@/lib/scraper/lever", () => ({
  searchLeverJobs: vi.fn(),
}));

vi.mock("@/lib/api-key-resolver", () => ({
  resolveApiKey: vi.fn().mockResolvedValue("http://127.0.0.1:11434"),
}));

vi.mock("@/lib/ai/provider-registry.server", () => ({
  PROVIDER_VERIFIERS: { ollama: vi.fn().mockResolvedValue({ success: true }) },
}));

vi.mock("ai", () => ({ generateText: vi.fn() }));
vi.mock("@/lib/scraper/ats/rank", { spy: true });
vi.mock("@/lib/scraper/ats/pipeline", { spy: true });
vi.mock("@/lib/scraper/automation-run/eligibility", { spy: true });

vi.mock("@/lib/notifications/record", () => ({
  recordRunNotifications: vi.fn(),
}));

vi.mock("@/lib/ai", async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>);
  return { ...actual, getModel: vi.fn().mockResolvedValue({}) };
});

import { runAutomation } from "@/lib/scraper/runner";
import { searchGreenhouseJobs } from "@/lib/scraper/greenhouse";
import { searchLeverJobs } from "@/lib/scraper/lever";
import { generateText } from "ai";
import { recordRunNotifications } from "@/lib/notifications/record";
import { automationLogger } from "@/lib/automation-logger";
import { buildIdf, locationMatches, scoreJob } from "@/lib/scraper/ats/rank";
import {
  EligibilityError,
  evaluateEligibility,
  type EligibilityAssessment,
} from "@/lib/scraper/automation-run/eligibility";
import type { Automation } from "@/models/automation.model";

const eligibilityFetch = vi.fn<typeof fetch>();
function makeJob(title: string, description = "", extra = {}) {
  return {
    title,
    company: "Acme",
    location: "Remote",
    description,
    url: `https://jobs.lever.co/acme/${Math.random()}`,
    postedDate: "2026-06-01T00:00:00Z",
    ...extra,
  };
}

const leverAutomation: Automation = {
  id: "auto-lever",
  userId: "user1",
  name: "Lever",
  jobBoard: "lever",
  keywords: "",
  location: "",
  sourceConfig: JSON.stringify({
    lever: {
      companies: [{ name: "Acme", token: "acme", host: "eu" }],
      targetTitles: ["Frontend Engineer"],
      keywords: [],
      locations: [],
      strictLocation: false,
    },
  }),
  resumeId: "resume1",
  matchThreshold: 80,
  scheduleHour: 8,
  nextRunAt: null,
  lastRunAt: null,
  status: "active",
  createdAt: new Date(),
  updatedAt: new Date(),
};

function withLeverConfig(overrides: Record<string, unknown>): Automation {
  const { lever } = JSON.parse(leverAutomation.sourceConfig!);
  return {
    ...leverAutomation,
    sourceConfig: JSON.stringify({ lever: { ...lever, ...overrides } }),
  };
}

function assessment(
  job: { url: string },
  eligibility: EligibilityAssessment["eligibility"],
): EligibilityAssessment {
  return {
    key: `jobsync:default:${job.url}`,
    eligibility,
    score: 73,
    ai_transition_score: 38,
    reasons: ["reason"],
    concerns: ["concern"],
    evidence: ["evidence"],
    ai_analyzed: false,
    ai_backend: null,
    eligibility_factors: { location: eligibility, remote: eligibility },
  };
}

function mockAssessments(...assessments: EligibilityAssessment[]) {
  eligibilityFetch.mockResolvedValueOnce(Response.json({ assessments }));
}

function expectNoDownstreamCalls() {
  expect(scoreJob).not.toHaveBeenCalled();
  expect(generateText).not.toHaveBeenCalled();
  expect(prisma.job.create).not.toHaveBeenCalled();
}

function persistedFunnel() {
  const calls = vi.mocked(prisma.automationRun.update).mock.calls;
  const raw = calls.at(-1)?.[0].data.funnelStats;
  return parseFunnel(typeof raw === "string" ? raw : null);
}

function persistedDiagnostics() {
  return persistedFunnel().find(({ key }) => key === "eligibility")?.eligibilityDiagnostics;
}

function logs() {
  return automationLogger.getLogs(leverAutomation.id).map((entry) => entry.message).join("\n");
}

describe("runAutomation (lever)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ELIGIBILITY_ENABLED", "false");
    eligibilityFetch.mockReset();
    vi.stubGlobal("fetch", eligibilityFetch);

    (prisma.automationRun.create as any).mockResolvedValue({ id: "run1" });
    (prisma.automationRun.update as any).mockResolvedValue({
      id: "run1",
      automationId: "auto-lever",
    });
    (prisma.automation.findUnique as any).mockResolvedValue({ scheduleHour: 8 });
    (prisma.automation.update as any).mockResolvedValue({});
    (prisma.userSettings.findUnique as any).mockResolvedValue(null);
    (prisma.resume.findUnique as any).mockResolvedValue({
      id: "resume1",
      title: "My Resume",
      ContactInfo: null,
      ResumeSections: [],
    });
    (prisma.job.findMany as any).mockResolvedValue([]);
    (prisma.job.create as any).mockResolvedValue({});
    (prisma.jobTitle.findUnique as any).mockResolvedValue({ id: "jt" });
    (prisma.location.findUnique as any).mockResolvedValue({ id: "loc" });
    (prisma.company.findUnique as any).mockResolvedValue({ id: "co" });
    (prisma.jobSource.findUnique as any).mockResolvedValue({ id: "src" });
    (prisma.jobStatus.findFirst as any).mockResolvedValue({ id: "st" });
    // Every saved job now gets its first current stage, which resolves the
    // status-named stage type through the same Prisma mock.
    (prisma.jobStatus.findUnique as any).mockResolvedValue({
      id: "st",
      label: "New",
    });
    (prisma.jobStageType.findUnique as any).mockResolvedValue({
      id: "stage-type-new",
      label: "New",
    });
    (prisma.jobStage.create as any).mockResolvedValue({ id: "stage-1" });

    (generateText as any).mockResolvedValue({
      text: "SCORES: match=90 recommendation=strong match\n\n## Summary\nGreat fit",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("dispatches to the Lever provider (reads the lever config key), not Greenhouse", async () => {
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "React")],
      errors: [],
    });

    const result = await runAutomation(leverAutomation);

    expect(result.status).toBe("completed");
    expect((searchLeverJobs as any).mock.calls.length).toBe(1);
    expect((searchGreenhouseJobs as any).mock.calls.length).toBe(0);
    // The lever config's companies (with host) are passed through.
    expect((searchLeverJobs as any).mock.calls[0][0]).toEqual([
      { name: "Acme", token: "acme", host: "eu" },
    ]);
    expect(result.jobsSaved).toBe(1);
    expect(evaluateEligibility).not.toHaveBeenCalled();
    expect(eligibilityFetch).not.toHaveBeenCalled();
    expect(persistedDiagnostics()).toBeUndefined();
    expect(JSON.parse(String(vi.mocked(prisma.job.create).mock.calls[0][0].data.matchData)))
      .not.toHaveProperty("eligibilityAssessment");
    expect(result).toHaveProperty("funnelStats", JSON.stringify([
      { key: "fetched", label: "Fetched", count: 1 },
      { key: "dedup", label: "New", count: 1 },
      { key: "floor", label: "Relevant", count: 1 },
      { key: "analyzed", label: "Analyzed", count: 1 },
      { key: "highlighted", label: "Strong match", count: 1 },
    ]));
  });

  it("does not save an analyzed job scoring below the match threshold", async () => {
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "React")],
      errors: [],
    });
    (generateText as any).mockResolvedValue({
      text: "SCORES: match=40 recommendation=weak match\n\n## Summary\nThin fit",
    });

    const result = await runAutomation(leverAutomation);

    expect(result.status).toBe("completed");
    expect(result.jobsProcessed).toBe(1); // analyzed
    expect(result.jobsMatched).toBe(0);
    expect(result.jobsSaved).toBe(0);
    expect((prisma.job.create as any).mock.calls.length).toBe(0);
  });

  it("persists Lever's workplaceType through to the job record", async () => {
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "React", { workplaceType: "HYBRID" })],
      errors: [],
    });

    await runAutomation(leverAutomation);

    const createArg = (prisma.job.create as any).mock.calls[0][0];
    expect(createArg.data.workplaceType).toBe("HYBRID");
  });

  it("fails cleanly with no_companies when the lever config is empty", async () => {
    const auto = {
      ...leverAutomation,
      sourceConfig: JSON.stringify({ lever: { companies: [] } }),
    };

    const result = await runAutomation(auto);
    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBe("no_companies");
    expect((searchLeverJobs as any).mock.calls.length).toBe(0);
  });

  it("strips HTML and decodes entities from the resume before matching", async () => {
    (prisma.resume.findUnique as any).mockResolvedValue({
      id: "resume1",
      title: "My Resume",
      ContactInfo: null,
      ResumeSections: [
        {
          sectionType: "experience",
          workExperiences: [
            {
              description: "<p>Sales &amp; Marketing</p>",
              startDate: new Date("2020-01-01"),
              endDate: null,
              Company: { label: "Acme" },
              jobTitle: { label: "Engineer" },
              location: { label: "Remote" },
            },
          ],
        },
      ],
    });
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "React")],
      errors: [],
    });

    await runAutomation(leverAutomation);

    const prompt = (generateText as any).mock.calls[0][0].prompt as string;
    expect(prompt).toContain("Sales & Marketing");
    expect(prompt).not.toContain("&amp;");
    expect(prompt).not.toContain("<p>");
  });

  it("tags a saved job with the resume skills its posting mentions", async () => {
    (prisma.resume.findUnique as any).mockResolvedValue({
      id: "resume1",
      title: "My Resume",
      ContactInfo: null,
      ResumeSections: [
        {
          sectionType: "skills",
          skills: [
            { category: null, order: 0, Tag: { id: "tag-react", label: "React" } },
            { category: null, order: 1, Tag: { id: "tag-rust", label: "Rust" } },
          ],
        },
      ],
    });
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "We build with React every day")],
      errors: [],
    });

    await runAutomation(leverAutomation);

    const createArg = (prisma.job.create as any).mock.calls[0][0];
    expect(createArg.data.tags).toEqual({ connect: [{ id: "tag-react" }] });
  });

  it("omits tags when the resume has no skills section", async () => {
    (searchLeverJobs as any).mockResolvedValue({
      jobs: [makeJob("Frontend Engineer", "We build with React every day")],
      errors: [],
    });

    await runAutomation(leverAutomation);

    const createArg = (prisma.job.create as any).mock.calls[0][0];
    expect("tags" in createArg.data).toBe(false);
  });

  it("keeps the disabled zero-relevance diagnostic for already saved matches", async () => {
    const saved = makeJob("Frontend Engineer");
    const newJob = makeJob("Cook");
    vi.mocked(prisma.job.findMany).mockResolvedValue([{ jobUrl: saved.url }] as never);
    vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [saved, newJob], errors: [] });

    const result = await runAutomation(leverAutomation);

    expect(result).toMatchObject({ status: "completed", jobsDeduplicated: 1, jobsSaved: 0 });
    expect(logs()).toContain("all 1 matching job(s) on these boards are already in your list");
    expect(scoreJob).toHaveBeenCalledTimes(3);
    expect(eligibilityFetch).not.toHaveBeenCalled();
  });

  describe("eligibility gate", () => {
    beforeEach(() => {
      vi.stubEnv("ELIGIBILITY_ENABLED", "true");
      vi.stubEnv("ELIGIBILITY_API_URL", "https://eligibility.example");
      vi.stubEnv("ELIGIBILITY_BATCH_SIZE", "100");
      vi.stubEnv("ELIGIBILITY_API_TIMEOUT_MS", "5000");
    });

    it.each(["strong match", "failed match", "unavailable AI"] as const)(
      "ranks only passing jobs and saves only those jobs with %s",
      async (outcome) => {
        const rejected = makeJob("Frontend Engineer", "React rejected posting");
        const overflow = makeJob("Frontend Engineer", "Overflow posting");
        const review = makeJob("Frontend Engineer", "React review posting");
        const offLocation = makeJob("Frontend Engineer", "Off-location posting", { location: "Berlin" });
        const jobs = [rejected, overflow, review, offLocation, { ...review }];
        const automation = withLeverConfig({ topK: 1, strictLocation: true, locations: ["Remote"], keywords: ["react"] });
        vi.mocked(searchLeverJobs).mockResolvedValue({ jobs, errors: [] });
        const overflowAssessment = { ...assessment(overflow, "eligible"), reasons: ["Overflow reason"] };
        const topAssessment = { ...assessment(review, "review"), score: 51, evidence: ["React"] };
        mockAssessments(
          { ...assessment(rejected, "rejected"), primary_rejection_reason_code: "excluded_company" },
          overflowAssessment, topAssessment,
        );
        if (outcome === "failed match") {
          vi.mocked(generateText).mockRejectedValueOnce(new Error("match failed"));
        } else if (outcome === "unavailable AI") {
          vi.mocked(generateText).mockRejectedValueOnce(new Error("fetch failed"));
        }

        // A request signal is supplied by manual runs. Scheduled runs also
        // enter runAutomation, without a parent signal.
        const result = await runAutomation(
          automation,
          outcome === "strong match" ? new AbortController().signal : undefined,
        );

        expect(evaluateEligibility).toHaveBeenCalledExactlyOnceWith(
          [rejected, overflow, review],
          {
            signal: expect.any(AbortSignal),
            config: {
              enabled: true,
              endpoint: new URL("https://eligibility.example/v1/evaluate/batch"),
              timeoutMs: 5000,
              batchSize: 100,
            },
          },
        );
        expect(locationMatches).toHaveBeenCalledTimes(4);
        expect(buildIdf).toHaveBeenCalledExactlyOnceWith(jobs);
        expect(vi.mocked(scoreJob).mock.calls.map(([job]) => job)).toEqual([overflow, review]);
        expect(generateText).toHaveBeenCalledTimes(1);
        expect(vi.mocked(generateText).mock.calls[0][0].prompt).toContain("React review posting");
        expect(vi.mocked(prisma.job.create).mock.calls.map(([{ data }]) => data.jobUrl))
          .toEqual([overflow.url, review.url]);
        const savedMatches = vi.mocked(prisma.job.create).mock.calls.map(([{ data }]) =>
          JSON.parse(data.matchData as string),
        );
        expect(savedMatches.map(({ analyzed }) => analyzed))
          .toEqual([false, outcome === "strong match"]);
        const assessedAt = savedMatches[0].eligibilityAssessment.assessedAt;
        expect(new Date(assessedAt).toISOString()).toBe(assessedAt);
        expect(savedMatches[0].eligibilityAssessment).toEqual({ ...overflowAssessment, assessedAt });
        expect(savedMatches[1].eligibilityAssessment).toEqual({ ...topAssessment, assessedAt });
        expect(savedMatches[0].prerankScore).toBeLessThan(savedMatches[1].prerankScore);
        expect(savedMatches[1].matchScore).toBe(outcome === "strong match" ? 90 : undefined);
        expect(savedMatches[1]).not.toHaveProperty("eligibility");
        expect(savedMatches[1]).not.toHaveProperty("ai_transition_score");
        expect(result).toMatchObject({
          status: outcome === "unavailable AI" ? "completed_with_errors" : "completed",
          jobsSearched: 5, jobsDeduplicated: 4, jobsSaved: 2,
          jobsMatched: outcome === "strong match" ? 1 : 0,
        });
        expect(JSON.parse((result as { funnelStats?: string }).funnelStats ?? "[]")).toEqual([
          { key: "fetched", label: "Fetched", count: 5 },
          { key: "dedup", label: "New", count: 4 },
          { key: "located", label: "In location", count: 3 },
          {
            key: "eligibility", label: "Passed eligibility", count: 2,
            eligibilityDiagnostics: {
              version: 1, eligible: 1, review: 1, rejected: 1, passing: 2, evaluated: 3,
              rejectionRate: 1 / 3, rejectionCountsByReason: [{ code: "excluded_company", count: 1 }],
            },
          },
          { key: "floor", label: "Relevant", count: 2 },
          { key: "analyzed", label: "Analyzed", count: outcome === "strong match" ? 1 : 0 },
          { key: "highlighted", label: "Strong match", count: outcome === "strong match" ? 1 : 0 },
        ]);
        expect(logs()).toContain("3 jobs: 1 eligible, 1 for review, 1 rejected, 2 passing");
      },
    );

    it.each([false, true])("completes an all-rejected run with partial board failure=%s", async (partial) => {
      const job = makeJob("Frontend Engineer");
      const automation = withLeverConfig({
        companies: [{ name: "Acme", token: "acme" }, { name: "Globex", token: "globex" }],
      });
      const errors = partial ? [{ token: "globex", reason: "timed out" }] : [];
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors });
      mockAssessments(assessment(job, "rejected"));

      const result = await runAutomation(automation);

      expect(result).toMatchObject({
        status: partial ? "completed_with_errors" : "completed",
        jobsSearched: 1, jobsDeduplicated: 1, jobsProcessed: 0, jobsSaved: 0,
      });
      expect(result.errorMessage).toBe(partial ? "1 of 2 boards unreachable" : undefined);
      expect(recordRunNotifications).toHaveBeenCalledWith("run1", expect.objectContaining({
        boardErrors: partial ? [{ ...errors[0], name: "Globex" }] : [],
      }));
      expect(logs()).toContain("all evaluated jobs were rejected by eligibility");
      expect(persistedDiagnostics()).toEqual({
        version: 1, evaluated: 1, eligible: 0, review: 0, rejected: 1, passing: 0, rejectionRate: 1,
        ...(partial && { partialBoards: true }),
        rejectionCountsByReason: [{ code: "missing_reason_code", count: 1 }],
      });
      expectNoDownstreamCalls();
    });

    it("does not re-rank rejected or already saved jobs for a lexical zero result", async () => {
      const rejected = makeJob("Frontend Engineer");
      const review = makeJob("Cook");
      const saved = makeJob("Frontend Engineer");
      vi.mocked(prisma.job.findMany).mockResolvedValue([{ jobUrl: saved.url }] as never);
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [rejected, review, saved], errors: [] });
      mockAssessments(assessment(rejected, "rejected"), assessment(review, "review"));

      const result = await runAutomation(leverAutomation);

      expect(result).toMatchObject({ status: "completed", jobsSaved: 0 });
      expect(vi.mocked(scoreJob).mock.calls.map(([job]) => job)).toEqual([review]);
      expect(logs()).toContain("none of the 1 job(s) passing eligibility cleared lexical relevance");
      expect(logs()).not.toContain("already in your list");
    });

    it.each([
      ["location", "none of the 1 new job(s) matched your location filter"],
      ["deduplication", "no new jobs after deduplication"],
    ])("reports zero candidates after %s without evaluating", async (stage, message) => {
      const job = makeJob("Frontend Engineer");
      if (stage === "deduplication") {
        vi.mocked(prisma.job.findMany).mockResolvedValue([{ jobUrl: job.url }] as never);
      }
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors: [] });

      const result = await runAutomation(withLeverConfig({ strictLocation: true, locations: ["Berlin"] }));

      expect(result).toMatchObject({ status: "completed", jobsSaved: 0 });
      expect(logs()).toContain(message);
      expect(persistedDiagnostics()).toEqual({
        version: 1, evaluated: 0, eligible: 0, review: 0, rejected: 0, passing: 0,
        rejectionRate: null, rejectionCountsByReason: [],
      });
      expect(logs()).toContain("Eligibility evaluated 0 jobs: 0 eligible, 0 for review, 0 rejected, 0 passing");
      expect(evaluateEligibility).not.toHaveBeenCalled();
      expect(eligibilityFetch).not.toHaveBeenCalled();
      expectNoDownstreamCalls();
    });

    it.each([
      ["network", () => eligibilityFetch.mockRejectedValueOnce(new Error("sensitive exception"))],
      ["http", () => eligibilityFetch.mockResolvedValueOnce(new Response("sensitive exception", { status: 503 }))],
      ["count_mismatch", () => mockAssessments()],
      ["invalid_response", () => eligibilityFetch.mockResolvedValueOnce(Response.json({ assessments: [{}] }))],
      ["identity_mismatch", () => mockAssessments(assessment({ url: "https://wrong.example" }, "eligible"))],
      ["configuration", () => vi.stubEnv("ELIGIBILITY_API_URL", "https://user:password@eligibility.example")],
    ] as const)("fails closed with a safe %s category and discovery counts", async (code, configure) => {
      const job = makeJob("Frontend Engineer");
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job, { ...job }], errors: [] });
      configure();

      const result = await runAutomation(leverAutomation);

      expect(result).toMatchObject({
        status: "failed", errorMessage: `eligibility_${code}`,
        jobsSearched: 2, jobsDeduplicated: 1, jobsProcessed: 0, jobsSaved: 0,
      });
      expect(logs()).toContain(`eligibility_${code}`);
      expect(logs()).not.toMatch(/sensitive exception|password/);
      expect(persistedDiagnostics()).toBeUndefined();
      expectNoDownstreamCalls();
    });

    it.each([0, 1])("fails closed when the client unexpectedly returns %i of 2 assessments", async (count) => {
      const first = makeJob("Frontend Engineer");
      const second = makeJob("Frontend Engineer");
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [first, second], errors: [] });
      vi.mocked(evaluateEligibility).mockResolvedValueOnce([assessment(first, "eligible")].slice(0, count));

      const result = await runAutomation(leverAutomation);

      expect(result).toMatchObject({
        status: "failed", errorMessage: "eligibility_count_mismatch",
        jobsSearched: 2, jobsDeduplicated: 2, jobsSaved: 0,
      });
      expect(logs()).toContain("eligibility_count_mismatch");
      expect(persistedDiagnostics()).toBeUndefined();
      expectNoDownstreamCalls();
    });

    it("waits for the entire batch before ranking or saving when a later chunk fails", async () => {
      const first = makeJob("Frontend Engineer");
      const second = makeJob("Frontend Engineer");
      vi.stubEnv("ELIGIBILITY_BATCH_SIZE", "1");
      const automation = withLeverConfig({
        companies: [{ name: "Acme", token: "acme" }, { name: "Globex", token: "globex" }],
      });
      const failedBoard = { token: "globex", name: "Globex", reason: "timed out" };
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [first, second], errors: [failedBoard] });
      mockAssessments(assessment(first, "eligible"));
      eligibilityFetch.mockImplementationOnce(async () => {
        expect(persistedDiagnostics()).toBeUndefined();
        expectNoDownstreamCalls();
        return new Response(null, { status: 503 });
      });

      const result = await runAutomation(automation);

      expect(eligibilityFetch).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ status: "failed", errorMessage: "eligibility_http", jobsSaved: 0 });
      expect(persistedDiagnostics()).toBeUndefined();
      expect(recordRunNotifications).toHaveBeenCalledWith("run1", expect.objectContaining({
        status: "failed", errorMessage: "eligibility_http", boardErrors: [failedBoard],
      }));
      expectNoDownstreamCalls();
    });

    it.each([false, true])("cancels before or during evaluation (during=%s)", async (during) => {
      const controller = new AbortController();
      const job = makeJob("Frontend Engineer");
      vi.mocked(searchLeverJobs).mockImplementationOnce(async () => {
        if (!during) controller.abort();
        return { jobs: [job], errors: [] };
      });
      if (during) {
        eligibilityFetch.mockImplementationOnce(async (_url, init) => {
          controller.abort();
          init?.signal?.throwIfAborted();
          throw new Error("Expected the request signal to abort");
        });
      }

      const result = await runAutomation(leverAutomation, controller.signal);

      expect(result).toMatchObject({
        status: "cancelled", jobsSearched: 1, jobsDeduplicated: during ? 1 : 0, jobsSaved: 0,
      });
      expect(result.errorMessage).toBeUndefined();
      expect(eligibilityFetch).toHaveBeenCalledTimes(during ? 1 : 0);
      expect(persistedDiagnostics()).toBeUndefined();
      expectNoDownstreamCalls();
    });

    it("omits diagnostics when every ATS board fails", async () => {
      vi.mocked(searchLeverJobs).mockResolvedValue({
        jobs: [], errors: [{ token: "acme", reason: "timed out" }],
      });
      const result = await runAutomation(leverAutomation);
      expect(result.status).toBe("failed");
      expect(persistedDiagnostics()).toBeUndefined();
      expect(evaluateEligibility).not.toHaveBeenCalled();
    });

    it.each(["failed", "cancelled"] as const)("persists the measured prefix when ranking leaves the run %s", async (status) => {
      const job = makeJob("Frontend Engineer");
      const controller = new AbortController();
      const automation = withLeverConfig({
        companies: [{ name: "Acme", token: "acme" }, { name: "Globex", token: "globex" }],
      });
      const failedBoard = { token: "globex", name: "Globex", reason: "timed out" };
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors: [failedBoard] });
      mockAssessments(assessment(job, "review"));
      vi.mocked(runAtsPipeline).mockImplementationOnce(() => {
        if (status === "cancelled") controller.abort();
        throw new Error("Unable to rank");
      });

      const result = await runAutomation(automation, controller.signal);
      const errorMessage = status === "failed" ? "Unable to rank" : undefined;
      expect(result.status).toBe(status);
      expect(result.errorMessage).toBe(errorMessage);
      expect(recordRunNotifications).toHaveBeenCalledWith("run1", expect.objectContaining({
        status, boardErrors: [failedBoard],
      }));
      expect(persistedFunnel().map(({ key }) => key)).toEqual(["fetched", "dedup", "eligibility"]);
      expect(persistedDiagnostics()).toEqual({
        version: 1, partialBoards: true, evaluated: 1, eligible: 0, review: 1,
        passing: 1, rejected: 0, rejectionRate: 0, rejectionCountsByReason: [],
      });
      expectNoDownstreamCalls();
    });

    it("keeps complete diagnostics after cancellation during AI analysis", async () => {
      const job = makeJob("Frontend Engineer");
      const controller = new AbortController();
      const automation = withLeverConfig({
        companies: [{ name: "Acme", token: "acme" }, { name: "Globex", token: "globex" }],
      });
      const failedBoard = { token: "globex", name: "Globex", reason: "timed out" };
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors: [failedBoard] });
      mockAssessments(assessment(job, "review"));
      vi.mocked(generateText).mockImplementationOnce(async () => {
        controller.abort();
        throw new Error("Aborted");
      });

      const result = await runAutomation(automation, controller.signal);
      expect(result).toMatchObject({ status: "cancelled", jobsSaved: 0 });
      expect(result.errorMessage).toBeUndefined();
      expect(persistedDiagnostics()).toEqual({
        version: 1, partialBoards: true, evaluated: 1, eligible: 0, review: 1,
        passing: 1, rejected: 0, rejectionRate: 0, rejectionCountsByReason: [],
      });
      expect(prisma.job.create).not.toHaveBeenCalled();
    });

    it("reports and refuses to save a ranked candidate without its validated assessment", async () => {
      const job = makeJob("Frontend Engineer");
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors: [] });
      mockAssessments(assessment(job, "review"));
      const actual = await vi.importActual<typeof import("@/lib/scraper/ats/pipeline")>("@/lib/scraper/ats/pipeline");
      vi.mocked(runAtsPipeline).mockImplementationOnce((...args) => {
        const pipeline = actual.runAtsPipeline(...args);
        return {
          ...pipeline,
          toAnalyze: pipeline.toAnalyze.map((candidate) => ({ ...candidate, job: { ...candidate.job } })),
        };
      });
      const report = vi.spyOn(log, "error");
      try {
        const result = await runAutomation(leverAutomation);
        expect(result.jobsSaved).toBe(0);
        expect(prisma.job.create).not.toHaveBeenCalled();
        expect(report).toHaveBeenCalledWith("[ATS] Failed to save listing", expect.objectContaining({
          error: "Error: Missing validated eligibility assessment for ATS save",
        }));
        expect(persistedDiagnostics()).toMatchObject({ evaluated: 1, passing: 1 });
      } finally {
        report.mockRestore();
      }
    });

    it("checks runner cancellation even if evaluation returns successfully", async () => {
      const controller = new AbortController();
      const job = makeJob("Frontend Engineer");
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [job], errors: [] });
      vi.mocked(evaluateEligibility).mockImplementationOnce(async () => {
        controller.abort();
        return [assessment(job, "rejected")];
      });

      const result = await runAutomation(leverAutomation, controller.signal);

      expect(result).toMatchObject({ status: "cancelled", jobsDeduplicated: 1, jobsSaved: 0 });
      expect(persistedDiagnostics()).toBeUndefined();
      expectNoDownstreamCalls();
    });

    it("treats a client cancellation as cancelled even without a parent abort", async () => {
      vi.mocked(searchLeverJobs).mockResolvedValue({ jobs: [makeJob("Frontend Engineer")], errors: [] });
      vi.mocked(evaluateEligibility).mockRejectedValueOnce(new EligibilityError("cancelled", "cancelled"));

      const result = await runAutomation(leverAutomation);

      expect(result).toMatchObject({ status: "cancelled", jobsDeduplicated: 1, jobsSaved: 0 });
      expect(persistedDiagnostics()).toBeUndefined();
      expectNoDownstreamCalls();
    });
  });

  describe("board failures", () => {
    const twoBoards: Automation = {
      ...leverAutomation,
      sourceConfig: JSON.stringify({
        lever: {
          companies: [
            { name: "Acme", token: "acme" },
            { name: "Globex", token: "globex" },
          ],
          targetTitles: ["Frontend Engineer"],
          keywords: [],
          locations: [],
          strictLocation: false,
        },
      }),
    };

    it("fails the run when every board errored", async () => {
      (searchLeverJobs as any).mockResolvedValue({
        jobs: [],
        errors: [
          { token: "acme", reason: "Board 'acme' returned 404" },
          { token: "globex", reason: "Board 'globex' timed out" },
        ],
      });

      const result = await runAutomation(twoBoards);

      expect(result.status).toBe("failed");
      expect(result.errorMessage).toBe("All 2 boards unreachable");
      const finalizeData = (recordRunNotifications as any).mock.calls[0][1];
      expect(finalizeData.boardErrors).toEqual([
        { token: "acme", name: "Acme", reason: "Board 'acme' returned 404" },
        { token: "globex", name: "Globex", reason: "Board 'globex' timed out" },
      ]);
    });

    it("completes with errors when only some boards errored", async () => {
      (searchLeverJobs as any).mockResolvedValue({
        jobs: [],
        errors: [{ token: "acme", reason: "Board 'acme' returned 404" }],
      });

      const result = await runAutomation(twoBoards);

      // Takes the "nothing new" early return, which must still carry it.
      expect(result.status).toBe("completed_with_errors");
      expect(result.errorMessage).toBe("1 of 2 boards unreachable");
      const finalizeData = (recordRunNotifications as any).mock.calls[0][1];
      expect(finalizeData.boardErrors).toHaveLength(1);
    });

    it("stays completed when no board errored", async () => {
      (searchLeverJobs as any).mockResolvedValue({ jobs: [], errors: [] });
      const result = await runAutomation(twoBoards);
      expect(result.status).toBe("completed");
      expect(result.errorMessage).toBeUndefined();
    });
  });
});
