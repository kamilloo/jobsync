import { rejectionCategoryLabel, type EligibilityDiagnostics } from "@/models/eligibilityDiagnostics";

const percentage = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

export function RunEligibilityDetails({
  diagnostics,
  partialBoards,
}: {
  diagnostics: EligibilityDiagnostics;
  partialBoards: boolean;
}) {
  const { evaluated, eligible, review, rejected, passing, rejectionRate, rejectionCountsByReason } = diagnostics;
  const stats = [
    ["Evaluated", evaluated], ["Eligible", eligible], ["Review", review],
    ["Rejected", rejected], ["Passing", passing],
    ["Rejection rate", rejectionRate === null ? "" : percentage.format(rejectionRate)],
  ];

  return (
    <section aria-label="Eligibility diagnostics" className="mt-3 max-w-[calc(100cqw-2rem)] space-y-2 whitespace-normal rounded-md border p-3 text-xs">
      <h4 className="font-medium">Eligibility</h4>
      {evaluated === 0 ? <p>No jobs evaluated</p> : (
        <dl className="flex flex-wrap gap-x-5 gap-y-2">
          {stats.map(([label, value]) => (
            <div key={label} className="flex gap-1">
              <dt className="text-muted-foreground">{label}</dt><dd className="font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {rejected > 0 && (
        <>
          <details>
            <summary className="w-fit cursor-pointer font-medium">Primary rejection reasons</summary>
            <dl className="mt-2 max-w-lg space-y-1">
              {rejectionCountsByReason.map((category) => (
                <div key={JSON.stringify([category.code, category.serviceCode])} className="flex justify-between gap-3">
                  <dt className="min-w-0 break-words">{rejectionCategoryLabel(category)}</dt>
                  <dd>{category.count}</dd>
                </div>
              ))}
            </dl>
          </details>
          <p className="text-muted-foreground">Rejected jobs were excluded before candidate ranking and AI matching.</p>
        </>
      )}
      {partialBoards && <p className="text-muted-foreground">These totals cover evaluated postings from reachable boards.</p>}
    </section>
  );
}
