import type { StepDefinition } from "../types.js";
import {
  isParallelGroupStep,
  isForEachStep,
  isBranchStep,
} from "../types.js";
import type { DAG, DAGNode } from "./types.js";

/**
 * Build a DAG from the workflow step list.
 *
 * Steps are implicitly sequential — each top-level step depends on
 * the previous one. Parallel groups and for-each expand into sub-nodes
 * but the group itself is treated as a single node in the top-level chain.
 */
export function buildDAG(steps: StepDefinition[]): DAG {
  const nodes = new Map<string, DAGNode>();

  // Each top-level step depends on the previous top-level step
  let previousId: string | null = null;

  for (const step of steps) {
    const dependencies: string[] = previousId ? [previousId] : [];

    const node: DAGNode = {
      id: step.id,
      step,
      dependencies,
      dependents: [],
    };

    nodes.set(step.id, node);

    // Wire up reverse edges
    if (previousId) {
      const prevNode = nodes.get(previousId);
      if (prevNode) {
        prevNode.dependents.push(step.id);
      }
    }

    previousId = step.id;
  }

  // Build execution levels via topological sort
  const executionLevels = topologicalLevels(nodes);

  return { nodes, executionLevels };
}

/**
 * Compute execution levels: groups of nodes with all dependencies satisfied.
 * Each level can run in parallel; levels run sequentially.
 */
function topologicalLevels(nodes: Map<string, DAGNode>): string[][] {
  const levels: string[][] = [];
  const completed = new Set<string>();
  const remaining = new Set(nodes.keys());

  while (remaining.size > 0) {
    const level: string[] = [];

    for (const id of remaining) {
      const node = nodes.get(id)!;
      const depsResolved = node.dependencies.every((dep) =>
        completed.has(dep)
      );
      if (depsResolved) {
        level.push(id);
      }
    }

    if (level.length === 0) {
      // Circular dependency detected
      throw new Error(
        `Circular dependency detected among steps: ${[...remaining].join(", ")}`
      );
    }

    for (const id of level) {
      remaining.delete(id);
      completed.add(id);
    }

    levels.push(level);
  }

  return levels;
}
