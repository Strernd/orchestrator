import { describe, expect, it } from "vitest";
import { formatApprovalIdentity } from "../src/executor/approve.js";

describe("formatApprovalIdentity", () => {
  it("renders template step id without disambiguators", () => {
    const rendered = formatApprovalIdentity({
      templateStepId: "summarize",
      concreteStepId: "summarize",
    });

    expect(rendered).toBe("summarize");
  });

  it("renders for_each disambiguator", () => {
    const rendered = formatApprovalIdentity({
      templateStepId: "fanout",
      concreteStepId: "fanout-003",
      forEachIndex: 3,
    });

    expect(rendered).toBe("fanout (for_each.index=3)");
  });

  it("renders both for_each and loop disambiguators", () => {
    const rendered = formatApprovalIdentity({
      templateStepId: "analyze",
      concreteStepId: "analyze-001--loop-002",
      forEachIndex: 1,
      loopIteration: 2,
    });

    expect(rendered).toBe("analyze (for_each.index=1, loop.iteration=2)");
  });
});
