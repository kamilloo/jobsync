import { z } from "zod";
import type { FunnelStage } from "@/models/automation.model";
import { parseEligibilityDiagnostics } from "@/models/eligibilityDiagnostics";

const stageSchema = z.object({
  key: z.string(),
  label: z.string(),
  count: z.number(),
  eligibilityDiagnostics: z.unknown().optional(),
});

export function parseFunnel(raw: string | null): FunnelStage[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed.flatMap((item) => {
      const result = stageSchema.safeParse(item);
      if (!result.success) return [];
      const { key, label, count, eligibilityDiagnostics } = result.data;
      const diagnostics = key === "eligibility" ? parseEligibilityDiagnostics(eligibilityDiagnostics, count) : undefined;
      return [{ key, label, count, ...(diagnostics && { eligibilityDiagnostics: diagnostics }) }];
    });
  } catch {
    return [];
  }
}
