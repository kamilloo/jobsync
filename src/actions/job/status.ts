"use server";
import { writeMatchResult } from "@/lib/ai/jobMatch/writeMatchResult";
import { handleError } from "@/lib/utils";
import { JobStatus } from "@/models/job.model";
import { revalidatePath } from "next/cache";
import { requireUser } from "../shared";
import { changeJobStatus } from "@/lib/jobs/timeline";

export const updateJobStatus = async (
  jobId: string,
  status: JobStatus,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    const job = await changeJobStatus({
      jobId,
      userId: user.id,
      statusId: status.id,
    });

    revalidatePath("/dashboard");
    return { job, success: true };
  } catch (error) {
    const msg = "Failed to update job status.";
    return handleError(error, msg);
  }
};

export const saveJobMatchResult = async (
  jobId: string,
  matchScore: number,
  matchData: string,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    if (!await writeMatchResult({ id: jobId, userId: user.id }, matchScore, matchData)) {
      throw new Error("Job not found");
    }

    return { success: true };
  } catch (error) {
    const msg = "Failed to save match result.";
    return handleError(error, msg);
  }
};
