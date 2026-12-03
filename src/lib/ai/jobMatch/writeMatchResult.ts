import "server-only";
import db from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { readMatchDataObject } from "./matchResult";

const MAX_WRITE_ATTEMPTS = 3;

export async function writeMatchResult(
  where: Prisma.JobWhereUniqueInput,
  matchScore: number,
  rawMatchData: string,
): Promise<boolean> {
  const incoming = readMatchDataObject(rawMatchData);
  if (!incoming) throw new Error("Invalid AI match data");

  // These fields are owned by discovery. Read their raw JSON so additions to
  // a stored assessment survive even on clients that cannot display them.
  const discoveryFields = ["eligibilityAssessment", "prerankScore", "prerankComponents"] as const;

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const current = await db.job.findFirst({ where, select: { matchData: true } });
    if (!current) return false;

    const stored = readMatchDataObject(current.matchData);
    const merged = { ...incoming };
    for (const field of discoveryFields) {
      delete merged[field];
      if (stored && Object.hasOwn(stored, field)) merged[field] = stored[field];
    }

    const result = await db.job.updateMany({
      where: { AND: [where, { matchData: current.matchData }] },
      data: { matchScore, matchData: JSON.stringify(merged) },
    });
    if (result.count === 1) return true;
  }
  throw new Error("Job match changed concurrently. Try again.");
}
