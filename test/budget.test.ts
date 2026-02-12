import { describe, it, expect } from "vitest";
import { BudgetTracker } from "../src/budget/tracker.js";

describe("BudgetTracker", () => {
  it("tracks cumulative spend", () => {
    const tracker = new BudgetTracker();
    tracker.record("step-1", 0.5);
    tracker.record("step-2", 0.3);
    expect(tracker.getTotalSpent()).toBe(0.8);
  });

  it("tracks per-step spend", () => {
    const tracker = new BudgetTracker();
    tracker.record("step-1", 0.5);
    tracker.record("step-1", 0.2); // retry
    expect(tracker.getStepSpend("step-1")).toBe(0.7);
  });

  it("reports budget exceeded", () => {
    const tracker = new BudgetTracker({ max_total_usd: 1.0 });
    const r1 = tracker.record("step-1", 0.5);
    expect(r1.exceeded).toBe(false);
    const r2 = tracker.record("step-2", 0.6);
    expect(r2.exceeded).toBe(true);
  });

  it("does not exceed budget at exactly the threshold", () => {
    const tracker = new BudgetTracker({ max_total_usd: 1.0 });
    const r1 = tracker.record("step-1", 1.0);
    expect(r1.exceeded).toBe(false);
  });

  it("reports budget warning", () => {
    const tracker = new BudgetTracker({
      max_total_usd: 10.0,
      warn_at_usd: 5.0,
    });
    const r1 = tracker.record("step-1", 3.0);
    expect(r1.warning).toBe(false);
    const r2 = tracker.record("step-2", 3.0);
    expect(r2.warning).toBe(true);
    // Warning only fires once
    const r3 = tracker.record("step-3", 1.0);
    expect(r3.warning).toBe(false);
  });

  it("does not warn at exactly the warning threshold", () => {
    const tracker = new BudgetTracker({ warn_at_usd: 5.0 });
    const r1 = tracker.record("step-1", 5.0);
    expect(r1.warning).toBe(false);
    const r2 = tracker.record("step-2", 0.01);
    expect(r2.warning).toBe(true);
  });

  it("reports remaining budget", () => {
    const tracker = new BudgetTracker({ max_total_usd: 10.0 });
    tracker.record("step-1", 3.0);
    expect(tracker.getRemainingBudget()).toBe(7.0);
  });

  it("returns undefined remaining when no budget set", () => {
    const tracker = new BudgetTracker();
    expect(tracker.getRemainingBudget()).toBeUndefined();
  });
});
