import type { StepDefinition } from "../types.js";

export interface DAGNode {
  id: string;
  step: StepDefinition;
  /** IDs of steps that must complete before this node can run */
  dependencies: string[];
  /** IDs of steps that depend on this node */
  dependents: string[];
}

export interface DAG {
  nodes: Map<string, DAGNode>;
  /** Execution order — groups of node IDs that can run in parallel */
  executionLevels: string[][];
}
