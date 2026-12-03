import { parseFunnel } from "@/lib/scraper/parseFunnel";
import { rejectionCategoryLabel, summarizeEligibility } from "@/models/eligibilityDiagnostics";
import { eligibilityStage, reviewAssessment } from "../../fixtures/eligibility";

const orderedCodes = [
  "role_outside_target",
  "excluded_company",
  "excluded_specialty_or_frontend_role",
  "explicit_location_restriction_or_hybrid_posting",
  "location_excludes_poland",
  "mandatory_office_or_nonremote",
];

it("counts each rejection once, with ordered known codes, unknown codes and separate missing attribution", () => {
  const rejected = [
    "z_future", undefined, "missing_reason_code", "a_future", ...[...orderedCodes].reverse(), "excluded_company",
  ].map((primary_rejection_reason_code) => ({
    ...reviewAssessment, eligibility: "rejected" as const, primary_rejection_reason_code,
  }));
  const diagnostics = summarizeEligibility([
    ...rejected, reviewAssessment, { ...reviewAssessment, eligibility: "eligible" },
  ]);
  expect(diagnostics).toMatchObject({
    evaluated: 13, eligible: 1, review: 1, rejected: 11, passing: 2, rejectionRate: 11 / 13,
  });
  const expected = [
    ...orderedCodes.map((code) => ({ code, count: code === "excluded_company" ? 2 : 1 })),
    { code: "a_future", count: 1 },
    { code: "missing_reason_code", count: 1, serviceCode: true },
    { code: "z_future", count: 1 },
    { code: "missing_reason_code", count: 1 },
  ];
  expect(diagnostics.rejectionCountsByReason).toEqual(expected);
  expect(expected.reduce((sum, { count }) => sum + count, 0)).toBe(diagnostics.rejected);
  expect(rejectionCategoryLabel(diagnostics.rejectionCountsByReason[7])).toContain("Unrecognized");
  expect(rejectionCategoryLabel(diagnostics.rejectionCountsByReason[9])).toContain("Reason unavailable");
  expect(parseFunnel(JSON.stringify([{ ...eligibilityStage, eligibilityDiagnostics: diagnostics }])))
    .toEqual([{ ...eligibilityStage, eligibilityDiagnostics: diagnostics }]);
});

it.each([
  { version: 2 },
  { evaluated: 5 },
  { eligible: -1 },
  { passing: 3 },
  { rejected: 1.5 },
  { rejectionRate: null },
  { rejectionCountsByReason: [] },
  { rejectionCountsByReason: [{ code: "future_reason", count: 1 }, { code: "future_reason", count: 1 }] },
  { rejectionCountsByReason: [{ code: "future_reason", count: 2, serviceCode: true }] },
])("keeps historical stages readable with invalid diagnostics (%j)", (override) => {
  const { eligibilityDiagnostics, ...stage } = eligibilityStage;
  const fetched = { key: "fetched", label: "Fetched", count: 8 };
  expect(parseFunnel(JSON.stringify([
    fetched, { ...stage, eligibilityDiagnostics: { ...eligibilityDiagnostics, ...override } },
  ]))).toEqual([fetched, stage]);
  expect(parseFunnel(JSON.stringify([{ ...eligibilityStage, count: 1 }])))
    .toEqual([{ ...stage, count: 1 }]);
});
