import { eligibilityStage } from "../../../fixtures/eligibility";
import userEvent from "@testing-library/user-event";
import { render, screen, waitFor, act, within } from "@testing-library/react";
import { RunHistoryList } from "@/components/automations/RunHistoryList";
import type { AutomationRun } from "@/models/automation.model";

vi.mock("@/actions/automation.actions", () => ({
  deleteAutomationRun: vi.fn(),
}));

let intersectionCallback: IntersectionObserverCallback;
global.IntersectionObserver = class IntersectionObserver {
  constructor(callback: IntersectionObserverCallback) {
    intersectionCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
} as any;

function makeRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: "run-1",
    automationId: "automation-1",
    jobsSearched: 10,
    jobsDeduplicated: 8,
    jobsProcessed: 8,
    jobsMatched: 3,
    jobsSaved: 2,
    status: "completed",
    errorMessage: null,
    blockedReason: null,
    funnelStats: null,
    startedAt: new Date("2024-06-01T10:00:00"),
    completedAt: new Date("2024-06-01T10:05:00"),
    ...overrides,
  };
}

function renderList(
  overrides: Partial<React.ComponentProps<typeof RunHistoryList>> = {},
) {
  const onLoadMore = vi.fn();
  const onDelete = vi.fn();
  const props: React.ComponentProps<typeof RunHistoryList> = {
    runs: [makeRun()],
    totalRuns: 1,
    loadingMore: false,
    onLoadMore,
    onDelete,
    ...overrides,
  };
  const result = render(<RunHistoryList {...props} />);
  return { ...result, onLoadMore, onDelete };
}

describe("RunHistoryList", () => {
  it("renders runs and the records-count summary", () => {
    const { container } = renderList({
      runs: [makeRun(), makeRun({ id: "run-2" })],
      totalRuns: 5,
    });

    expect(screen.getAllByText("completed")).toHaveLength(2);
    expect(
      container.textContent?.replace(/\s+/g, " "),
    ).toContain("Showing 1 to 2 of 5 runs");
  });

  it("does not render the load-more sentinel once every run is loaded", () => {
    renderList({ runs: [makeRun()], totalRuns: 1 });

    expect(
      screen.queryByTestId("runs-load-more-sentinel"),
    ).not.toBeInTheDocument();
  });

  it("calls onLoadMore when the sentinel scrolls into view and more runs remain", async () => {
    const { onLoadMore } = renderList({
      runs: [makeRun()],
      totalRuns: 5,
      loadingMore: false,
    });

    expect(screen.getByTestId("runs-load-more-sentinel")).toBeInTheDocument();

    await act(async () => {
      intersectionCallback(
        [{ isIntersecting: true }] as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => {
      expect(onLoadMore).toHaveBeenCalledTimes(1);
    });
  });

  it("does not call onLoadMore while a page is already loading", async () => {
    const { onLoadMore } = renderList({
      runs: [makeRun()],
      totalRuns: 5,
      loadingMore: true,
    });

    expect(screen.getByTestId("runs-load-more-spinner")).toBeInTheDocument();

    await act(async () => {
      intersectionCallback(
        [{ isIntersecting: true }] as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      );
    });

    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("does not call onLoadMore when the sentinel is not intersecting", async () => {
    const { onLoadMore } = renderList({
      runs: [makeRun()],
      totalRuns: 5,
      loadingMore: false,
    });

    await act(async () => {
      intersectionCallback(
        [{ isIntersecting: false }] as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      );
    });

    expect(onLoadMore).not.toHaveBeenCalled();
  });
});

it.each([
  ["completed", null, undefined],
  ["completed_with_errors", "1 of 2 boards unreachable", true],
  ["cancelled", null, true],
  ["failed", "Ranking failed", true],
] as const)("shows completed diagnostics with terminal status %s", async (status, errorMessage, partialBoards) => {
  const stage = { ...eligibilityStage, eligibilityDiagnostics: { ...eligibilityStage.eligibilityDiagnostics, partialBoards } };
  renderList({ runs: [makeRun({ status, errorMessage, funnelStats: JSON.stringify([stage]) })] });
  expect(screen.getByText(status.replace("_", " "))).toBeInTheDocument();
  expect(screen.getByText(/Passed eligibility/)).toHaveTextContent("Passed eligibility 2");
  const section = within(screen.getByRole("region", { name: "Eligibility diagnostics" }));
  expect(section.getByText("Evaluated").nextElementSibling).toHaveTextContent("4");
  for (const label of ["Eligible", "Review", "Rejected", "Passing"]) {
    expect(section.getByText(label).nextElementSibling).toHaveTextContent(label === "Passing" || label === "Rejected" ? "2" : "1");
  }
  expect(section.getByText("Rejection rate").nextElementSibling).toHaveTextContent("50%");
  const disclosure = section.getByText("Primary rejection reasons");
  expect(disclosure.parentElement).not.toHaveAttribute("open");
  await userEvent.click(disclosure);
  expect(disclosure.parentElement).toHaveAttribute("open");
  expect(section.getByText(/Unrecognized eligibility reason/).nextElementSibling).toHaveTextContent("1");
  expect(section.getByText("Reason unavailable from the eligibility service").nextElementSibling).toHaveTextContent("1");
  expect(Boolean(section.queryByText(/reachable boards/))).toBe(Boolean(partialBoards));
  if (errorMessage) expect(screen.getByText(errorMessage)).toBeInTheDocument();
});

it("shows the reachable-board note for older diagnostics with a partial-board error message", () => {
  const run = makeRun({
    status: "completed_with_errors",
    errorMessage: "1 of 2 boards unreachable",
    funnelStats: JSON.stringify([eligibilityStage]),
  });
  renderList({ runs: [run] });
  const section = within(screen.getByRole("region", { name: "Eligibility diagnostics" }));
  expect(section.getByText(/reachable boards/)).toBeInTheDocument();
});

it("renders an empty complete evaluation without a percentage", () => {
  const stage = { ...eligibilityStage, count: 0, eligibilityDiagnostics: {
    version: 1, evaluated: 0, eligible: 0, review: 0, rejected: 0, passing: 0,
    rejectionRate: null, rejectionCountsByReason: [],
  } };
  renderList({ runs: [makeRun({ funnelStats: JSON.stringify([stage]) })] });
  expect(screen.getByText("No jobs evaluated")).toBeInTheDocument();
  expect(screen.queryByText("Rejection rate")).toBeNull();
});

it.each([undefined, { ...eligibilityStage.eligibilityDiagnostics, version: 2 }])(
  "keeps the existing funnel for historical or unsupported eligibility data", (eligibilityDiagnostics) => {
    renderList({ runs: [makeRun({ funnelStats: JSON.stringify([{ ...eligibilityStage, eligibilityDiagnostics }]) })] });
    expect(screen.getByText(/Passed eligibility/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Eligibility diagnostics" })).toBeNull();
  },
);

it("labels an eligibility failure while keeping the safe error code", () => {
  renderList({ runs: [makeRun({ status: "failed", errorMessage: "eligibility_http" })] });
  expect(screen.getByText(/Eligibility evaluation failed/)).toHaveTextContent("eligibility_http");
  expect(screen.queryByRole("region", { name: "Eligibility diagnostics" })).toBeNull();
});

it("omits eligibility UI for disabled runs", () => {
  renderList({ runs: [makeRun({ funnelStats: JSON.stringify([{ key: "fetched", label: "Fetched", count: 4 }]) })] });
  expect(screen.queryByText(/Passed eligibility/)).toBeNull();
  expect(screen.queryByRole("region", { name: "Eligibility diagnostics" })).toBeNull();
});
