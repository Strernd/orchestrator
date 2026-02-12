import type { DAG } from "./types.js";
import type { StepStatus } from "../types.js";

/**
 * Given a DAG and a set of completed/failed step statuses,
 * determine which steps are ready to run.
 */
export function getReadySteps(
  dag: DAG,
  statuses: Map<string, StepStatus>
): string[] {
  const ready: string[] = [];

  for (const [id, node] of dag.nodes) {
    const status = statuses.get(id);

    // Skip already completed, running, or failed
    if (status && status !== "pending") continue;

    // Check all dependencies are completed
    const depsComplete = node.dependencies.every(
      (dep) => statuses.get(dep) === "completed"
    );

    if (depsComplete) {
      ready.push(id);
    }
  }

  return ready;
}

/**
 * Get all step IDs that should be skipped because a dependency failed.
 */
export function getSkippedSteps(
  dag: DAG,
  failedId: string
): string[] {
  const skipped: string[] = [];
  const visited = new Set<string>();

  function walk(id: string) {
    const node = dag.nodes.get(id);
    if (!node) return;
    for (const dep of node.dependents) {
      if (!visited.has(dep)) {
        visited.add(dep);
        skipped.push(dep);
        walk(dep);
      }
    }
  }

  walk(failedId);
  return skipped;
}

/**
 * For --resume-from: determine which steps to skip (already completed).
 */
export function getStepsToSkip(
  dag: DAG,
  resumeFromId: string
): string[] {
  const toSkip: string[] = [];

  for (const level of dag.executionLevels) {
    if (level.includes(resumeFromId)) break;
    toSkip.push(...level);
  }

  return toSkip;
}
