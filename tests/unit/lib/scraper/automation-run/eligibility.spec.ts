import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EligibilityError,
  evaluateEligibility,
  readEligibilityConfig,
  type EligibilityAssessment,
} from "@/lib/scraper/automation-run/eligibility";
import type { JobDetails } from "@/lib/scraper/types";

const apiUrl = "http://eligibility-api:8000";
const job: JobDetails = {
  title: "Backend Engineer",
  company: "Example",
  description: "Work with PHP and PostgreSQL.",
  location: "Remote - Poland",
  url: "https://example.com/jobs/123",
  isRemote: true,
};
const otherJob = { ...job, url: "https://example.com/jobs/456" };

function assessment(
  url: string,
  eligibility: EligibilityAssessment["eligibility"] = "review",
): EligibilityAssessment {
  return {
    key: `jobsync:default:${url}`,
    eligibility,
    score: 75,
    ai_transition_score: 38,
    reasons: ["Skill match"],
    concerns: ["Listing verification required"],
    evidence: ["PostgreSQL"],
    ai_analyzed: false,
    ai_backend: null,
    eligibility_factors: { location: "eligible", remote: "review" },
  };
}

function batch(...assessments: EligibilityAssessment[]) {
  return Response.json({ assessments });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("ELIGIBILITY_ENABLED", "true");
  vi.stubEnv("ELIGIBILITY_API_URL", apiUrl);
  vi.stubEnv("ELIGIBILITY_API_TIMEOUT_MS", undefined);
  vi.stubEnv("ELIGIBILITY_BATCH_SIZE", undefined);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("eligibility configuration", () => {
  it("defaults to disabled and ignores unused settings when disabled", async () => {
    expect(readEligibilityConfig({})).toEqual({ enabled: false });
    vi.stubEnv("ELIGIBILITY_ENABLED", "false");
    vi.stubEnv("ELIGIBILITY_API_URL", undefined);
    await expect(evaluateEligibility([job])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("defaults to 10 seconds and the service's default 100-job limit", () => {
    expect(readEligibilityConfig({
      ELIGIBILITY_ENABLED: "true",
      ELIGIBILITY_API_URL: `${apiUrl}/private/`,
    })).toEqual({
      enabled: true,
      endpoint: new URL(`${apiUrl}/private/v1/evaluate/batch`),
      timeoutMs: 10_000,
      batchSize: 100,
    });
  });

  it.each([
    ["ELIGIBILITY_ENABLED", "sometimes"],
    ["ELIGIBILITY_API_URL", undefined],
    ["ELIGIBILITY_API_URL", "ftp://example.com"],
    ["ELIGIBILITY_API_URL", "https://user:secret@example.com"],
    ["ELIGIBILITY_API_URL", "https://example.com?token=secret"],
    ["ELIGIBILITY_API_TIMEOUT_MS", "0"],
    ["ELIGIBILITY_API_TIMEOUT_MS", "2147483648"],
    ["ELIGIBILITY_BATCH_SIZE", "-1"],
    ["ELIGIBILITY_BATCH_SIZE", "1.5"],
  ])("rejects invalid %s (%s) before HTTP", async (name, value) => {
    vi.stubEnv(name, value);
    await expect(evaluateEligibility([job])).rejects.toMatchObject({
      code: "configuration",
      message: expect.not.stringContaining("secret"),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("evaluateEligibility", () => {
  it.each([
    "role_outside_target",
    "excluded_company",
    "excluded_specialty_or_frontend_role",
    "explicit_location_restriction_or_hybrid_posting",
    "location_excludes_poland",
    "mandatory_office_or_nonremote",
    "future_code",
    "a".repeat(128),
    undefined,
  ])("retains authoritative or omitted rejection attribution (%s)", async (code) => {
    const verdict = {
      ...assessment(job.url, "rejected"),
      ...(code !== undefined && { primary_rejection_reason_code: code }),
    };
    fetchMock.mockResolvedValueOnce(batch(verdict));
    await expect(evaluateEligibility([job])).resolves.toStrictEqual([verdict]);
  });

  it.each([null, 8, "", "   ", "a".repeat(129)])("rejects an invalid supplied reason code (%s)", async (code) => {
    fetchMock.mockResolvedValueOnce(Response.json({
      assessments: [{ ...assessment(job.url, "rejected"), primary_rejection_reason_code: code }],
    }));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each(["eligible", "review"] as const)("rejects an inconsistent code on a passing %s assessment", async (status) => {
    fetchMock.mockResolvedValueOnce(batch({
      ...assessment(job.url, status), primary_rejection_reason_code: "excluded_company",
    }));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("returns an empty result without HTTP or configuration validation", async () => {
    vi.stubEnv("ELIGIBILITY_API_URL", undefined);
    await expect(evaluateEligibility([])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns an empty result for a cancelled caller when disabled", async () => {
    vi.stubEnv("ELIGIBILITY_ENABLED", "false");
    const signal = AbortSignal.abort();
    await expect(evaluateEligibility([job], { signal })).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses a supplied enabled snapshot after environment configuration is disabled", async () => {
    const config = readEligibilityConfig();
    vi.stubEnv("ELIGIBILITY_ENABLED", "false");
    vi.stubEnv("ELIGIBILITY_API_URL", undefined);
    const verdict = assessment(job.url);
    fetchMock.mockResolvedValueOnce(batch(verdict));

    await expect(evaluateEligibility([job], { config })).resolves.toEqual([verdict]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      new URL(`${apiUrl}/v1/evaluate/batch`), expect.any(Object),
    );
  });

  it("maps supported fields only and does not infer listing verification", async () => {
    const posting = {
      ...job,
      postedDate: "2026-12-01",
      salary: "PLN 25000",
      employmentType: "full-time",
      workplaceType: "remote",
      provider: "greenhouse",
      verifiedLive: true,
      verified_live: true,
    };
    const verdict = assessment(job.url);
    fetchMock.mockResolvedValueOnce(batch(verdict));

    await expect(evaluateEligibility([posting])).resolves.toEqual([verdict]);
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${apiUrl}/v1/evaluate/batch`);
    expect(options).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
    expect(JSON.parse(String(options?.body))).toEqual({
      jobs: [{
        ...job,
        postedDate: posting.postedDate,
        salary: posting.salary,
        employmentType: posting.employmentType,
        workplaceType: posting.workplaceType,
      }],
    });
  });

  it("preserves order, duplicate URLs and all decisions across batches", async () => {
    vi.stubEnv("ELIGIBILITY_BATCH_SIZE", "2");
    const items = [
      assessment(job.url, "eligible"),
      assessment(job.url, "review"),
      assessment(otherJob.url, "rejected"),
    ];
    fetchMock.mockResolvedValueOnce(batch(...items.slice(0, 2)));
    fetchMock.mockResolvedValueOnce(batch(...items.slice(2)));
    await expect(evaluateEligibility([job, { ...job, title: "Duplicate" }, otherJob])).resolves.toEqual(items);
    expect(fetchMock.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).jobs.length)).toEqual([2, 1]);
  });

  it("normalizes the URL host, scheme and root path while retaining path case and trailing slashes", async () => {
    const jobs = [
      { ...job, url: "HTTPS://EXAMPLE.COM:443" },
      { ...job, url: "https://EXAMPLE.COM/Jobs/123/" },
    ];
    const results = [assessment("https://example.com/"), assessment("https://example.com/Jobs/123/")];
    fetchMock.mockResolvedValueOnce(batch(...results));
    await expect(evaluateEligibility(jobs)).resolves.toEqual(results);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).jobs.map((item: JobDetails) => item.url))
      .toEqual(["https://example.com/", "https://example.com/Jobs/123/"]);
  });

  it.each([
    ["missing URL", undefined],
    ["null URL", null],
    ["numeric URL", 42],
    ["URL object", new URL("https://example.com/private")],
    ["blank URL", " "],
    ["missing protocol", "example.com/private"],
    ["unsupported protocol", "file:///private"],
    ["invalid host", "https://[private"],
    ["embedded credentials", "https://user:private@example.com"],
  ] as const)("rejects a malformed runtime job URL (%s) before HTTP", async (_label, url) => {
    const invalidJob = { ...job, url } as JobDetails;
    const result = evaluateEligibility([job, invalidJob]);
    await expect(result).rejects.toBeInstanceOf(EligibilityError);
    await expect(result).rejects.toMatchObject({
      code: "invalid_job_url",
      message: "Eligibility job at index 1 must have an HTTP(S) URL without credentials.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([413, 422, 500, 503, 401])("reports HTTP %s without exposing the response body", async (status) => {
    fetchMock.mockResolvedValueOnce(new Response("private data", { status }));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({
      code: status === 413 ? "batch_limit_exceeded" : "http",
      status,
      message: expect.not.stringContaining("private data"),
    });
  });

  it("reports an unavailable service without exposing the fetch error", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("secret URL could not be resolved"));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({
      code: "network",
      message: expect.not.stringContaining("secret"),
    });
  });

  it("rejects malformed JSON", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{"));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "invalid_json" });
  });

  it.each([
    ["old results wrapper", { results: [assessment(job.url)] }],
    ["missing key", { assessments: [{ ...assessment(job.url), key: undefined }] }],
    ["invalid eligibility", { assessments: [{ ...assessment(job.url), eligibility: "unknown" }] }],
    ["score out of range", { assessments: [{ ...assessment(job.url), score: 101 }] }],
    ["fractional score", { assessments: [{ ...assessment(job.url), ai_transition_score: 0.5 }] }],
    ["invalid backend", { assessments: [{ ...assessment(job.url), ai_backend: "unknown" }] }],
    ["missing evidence", { assessments: [{ ...assessment(job.url), evidence: undefined }] }],
    ["incomplete factors", { assessments: [{ ...assessment(job.url), eligibility_factors: { remote: "review" } }] }],
  ])("rejects invalid response schema: %s", async (_label, payload) => {
    fetchMock.mockResolvedValueOnce(Response.json(payload));
    await expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each([[], [assessment(job.url), assessment(otherJob.url)]])(
    "rejects a wrong count",
    async (...entries) => {
      fetchMock.mockResolvedValueOnce(batch(...entries));
      await expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "count_mismatch" });
    },
  );

  it.each([
    [assessment(otherJob.url), assessment(job.url)],
    [assessment(job.url), assessment(job.url)],
    [assessment(`${job.url}/`), assessment(otherJob.url)],
  ])("rejects reordered, unexpected duplicated and mismatched keys", async (first, second) => {
    fetchMock.mockResolvedValueOnce(batch(first, second));
    await expect(evaluateEligibility([job, otherJob])).rejects.toMatchObject({ code: "identity_mismatch" });
  });

  it("fails the entire call when a later batch fails", async () => {
    vi.stubEnv("ELIGIBILITY_BATCH_SIZE", "1");
    fetchMock.mockResolvedValueOnce(batch(assessment(job.url)));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(evaluateEligibility([job, otherJob, job])).rejects.toMatchObject({ code: "http", status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  function mockAbortableFetch() {
    fetchMock.mockImplementationOnce((_input, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }));
  }

  it("propagates cancellation and does not disclose the abort reason", async () => {
    mockAbortableFetch();
    const controller = new AbortController();
    const result = evaluateEligibility([job], { signal: controller.signal });
    controller.abort("secret");
    await expect(result).rejects.toMatchObject({ code: "cancelled", message: expect.not.stringContaining("secret") });
    await expect(evaluateEligibility([job], { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("times out independently of caller cancellation", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ELIGIBILITY_API_TIMEOUT_MS", "12");
    mockAbortableFetch();
    const assertion = expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(12);
    await assertion;
  });

  it.each(["timeout first", "caller first"])(
    "reports caller cancellation when both signals abort before the failure is handled (%s)",
    async (order) => {
      vi.useFakeTimers();
      vi.stubEnv("ELIGIBILITY_API_TIMEOUT_MS", "12");
      const controller = new AbortController();
      fetchMock.mockImplementationOnce((_input, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          if (order === "timeout first") controller.abort("private reason");
          reject(options.signal?.reason);
        }, { once: true });
      }));

      const assertion = expect(evaluateEligibility([job], { signal: controller.signal }))
        .rejects.toMatchObject({ code: "cancelled", message: "Eligibility evaluation was cancelled." });
      if (order === "caller first") controller.abort("private reason");
      vi.advanceTimersByTime(12);
      await assertion;
    },
  );

  it("keeps the request timeout active while reading the body", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ELIGIBILITY_API_TIMEOUT_MS", "12");
    fetchMock.mockImplementationOnce(async (_input, options) => {
      const response = new Response(new ReadableStream({
        start(controller) {
          options?.signal?.addEventListener("abort", () => controller.error(options.signal?.reason), { once: true });
        },
      }));
      return response;
    });
    const assertion = expect(evaluateEligibility([job])).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(12);
    await assertion;
  });
});
