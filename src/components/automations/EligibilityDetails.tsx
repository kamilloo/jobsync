import { format } from "date-fns";
import { Badge } from "@/components/ui/badge";
import type { StoredEligibilityAssessment } from "@/models/eligibility.schema";

const labels = { eligible: "Eligible", review: "Review", rejected: "Rejected" };

export function EligibilityBadge({ status }: { status: StoredEligibilityAssessment["eligibility"] }) {
  return <Badge variant={status === "review" ? "outline" : "secondary"}>{labels[status]}</Badge>;
}

function AssessmentNotes({ label, notes }: { label: string; notes: string[] }) {
  if (!notes.length) return null;
  return (
    <div>
      <h5 className="font-medium">{label}</h5>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        {notes.map((note, index) => <li key={index}>{note}</li>)}
      </ul>
    </div>
  );
}

export function EligibilityDetails({ assessment }: { assessment: StoredEligibilityAssessment }) {
  const { eligibility, eligibility_factors: factors, assessedAt, reasons, concerns, score } = assessment;
  return (
    <section aria-label="Eligibility" className="space-y-3 rounded-lg border p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-medium">Eligibility</h4>
        <EligibilityBadge status={eligibility} />
      </div>
      <p>Deterministic fit · {score}/100</p>
      <AssessmentNotes label="Reasons" notes={reasons} />
      <AssessmentNotes label="Concerns" notes={concerns} />
      <dl className="grid gap-2 sm:grid-cols-3">
        <div><dt className="text-muted-foreground">Location</dt><dd>{labels[factors.location]}</dd></div>
        <div><dt className="text-muted-foreground">Remote</dt><dd>{labels[factors.remote]}</dd></div>
        <div>
          <dt className="text-muted-foreground">Assessed</dt>
          <dd><time dateTime={assessedAt}>{format(new Date(assessedAt), "MMM d, yyyy 'at' h:mm a")}</time></dd>
        </div>
      </dl>
    </section>
  );
}
