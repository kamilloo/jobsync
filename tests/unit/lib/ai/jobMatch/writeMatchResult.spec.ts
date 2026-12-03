import db from "@/lib/db";
import { writeMatchResult } from "@/lib/ai/jobMatch/writeMatchResult";
import { reviewAssessment } from "../../../../fixtures/eligibility";

vi.mock("@/lib/db", () => ({
  default: { job: { findFirst: vi.fn(), updateMany: vi.fn() } },
}));

const find = vi.mocked(db.job.findFirst);
const update = vi.mocked(db.job.updateMany);

beforeEach(() => {
  find.mockReset();
  update.mockReset();
});
const where = { id: "job", userId: "owner", createdVia: { not: null } };
const assessment = { ...reviewAssessment, future: { evaluator: 2 } };
const ai = { analyzed: true, matchScore: 97, body: "AI result" };
const incoming = JSON.stringify({ ...ai, prerankScore: 1, eligibilityAssessment: { eligibility: "eligible" } });

it("rereads the authorized record on conflict and preserves current discovery metadata exactly", async () => {
  const previous = JSON.stringify({ prerankScore: 0.4, eligibilityAssessment: assessment });
  const current = JSON.stringify({ prerankScore: 0.6, eligibilityAssessment: assessment, body: "Concurrent AI result" });
  find.mockResolvedValueOnce({ matchData: previous } as never).mockResolvedValueOnce({ matchData: current } as never);
  update.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

  expect(await writeMatchResult(where, ai.matchScore, incoming)).toBe(true);
  expect(find.mock.calls).toEqual(Array(2).fill([{ where, select: { matchData: true } }]));
  expect(update.mock.calls.map(([args]) => args?.where)).toEqual([
    { AND: [where, { matchData: previous }] },
    { AND: [where, { matchData: current }] },
  ]);
  const data = update.mock.calls[1][0].data;
  expect(data.matchScore).toBe(97);
  expect(JSON.parse(String(data.matchData))).toEqual({ ...ai, prerankScore: 0.6, eligibilityAssessment: assessment });
});

it("stores AI results on legacy jobs without introducing incoming discovery metadata", async () => {
  find.mockResolvedValueOnce({ matchData: null } as never);
  update.mockResolvedValueOnce({ count: 1 });
  expect(await writeMatchResult(where, 97, incoming)).toBe(true);
  expect(update.mock.lastCall?.[0]).toEqual({
    where: { AND: [where, { matchData: null }] },
    data: { matchScore: 97, matchData: JSON.stringify(ai) },
  });
});

it("fails safely after three lost comparisons", async () => {
  find.mockResolvedValue({ matchData: "{}" } as never);
  update.mockResolvedValue({ count: 0 });
  await expect(writeMatchResult(where, 97, incoming)).rejects.toThrow("Job match changed concurrently");
  expect(find).toHaveBeenCalledTimes(3);
  expect(update).toHaveBeenCalledTimes(3);
});

it("stops if the job is no longer authorized after a conflicting write", async () => {
  find.mockResolvedValueOnce({ matchData: "{}" } as never).mockResolvedValueOnce(null);
  update.mockResolvedValueOnce({ count: 0 });
  await expect(writeMatchResult(where, 97, incoming)).resolves.toBe(false);
  expect(update).toHaveBeenCalledTimes(1);
});
