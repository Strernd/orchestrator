import { describe, it, expect } from "vitest";
import { buildDAG } from "../src/dag/build.js";
import { getReadySteps, getSkippedSteps, getStepsToSkip } from "../src/dag/resolve.js";
import type { StepDefinition, StepStatus } from "../src/types.js";

describe("buildDAG", () => {
  it("builds a simple sequential DAG", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
      { id: "c", run: "echo c > $ORCHESTRATOR_OUTPUT", output: "c.txt" },
    ];

    const dag = buildDAG(steps);
    expect(dag.nodes.size).toBe(3);
    expect(dag.executionLevels).toEqual([["a"], ["b"], ["c"]]);

    expect(dag.nodes.get("a")!.dependencies).toEqual([]);
    expect(dag.nodes.get("b")!.dependencies).toEqual(["a"]);
    expect(dag.nodes.get("c")!.dependencies).toEqual(["b"]);
  });

  it("wires up dependents correctly", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
    ];

    const dag = buildDAG(steps);
    expect(dag.nodes.get("a")!.dependents).toEqual(["b"]);
    expect(dag.nodes.get("b")!.dependents).toEqual([]);
  });
});

describe("getReadySteps", () => {
  it("returns first step when all are pending", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
    ];
    const dag = buildDAG(steps);
    const statuses = new Map<string, StepStatus>([
      ["a", "pending"],
      ["b", "pending"],
    ]);

    const ready = getReadySteps(dag, statuses);
    expect(ready).toEqual(["a"]);
  });

  it("returns next step after dependency completes", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
    ];
    const dag = buildDAG(steps);
    const statuses = new Map<string, StepStatus>([
      ["a", "completed"],
      ["b", "pending"],
    ]);

    const ready = getReadySteps(dag, statuses);
    expect(ready).toEqual(["b"]);
  });
});

describe("getSkippedSteps", () => {
  it("skips all dependents of a failed step", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
      { id: "c", run: "echo c > $ORCHESTRATOR_OUTPUT", output: "c.txt" },
    ];
    const dag = buildDAG(steps);
    const skipped = getSkippedSteps(dag, "a");
    expect(skipped).toEqual(["b", "c"]);
  });
});

describe("getStepsToSkip", () => {
  it("skips steps before the resume point", () => {
    const steps: StepDefinition[] = [
      { id: "a", run: "echo a > $ORCHESTRATOR_OUTPUT", output: "a.txt" },
      { id: "b", run: "echo b > $ORCHESTRATOR_OUTPUT", output: "b.txt" },
      { id: "c", run: "echo c > $ORCHESTRATOR_OUTPUT", output: "c.txt" },
    ];
    const dag = buildDAG(steps);
    const toSkip = getStepsToSkip(dag, "b");
    expect(toSkip).toEqual(["a"]);
  });
});
